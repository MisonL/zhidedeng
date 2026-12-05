import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentToken, CreateAgentTokenRequest, CreateAgentTokenResponse, RevokeAgentTokenResponse } from '@zhidedeng/shared';
import { AGENT_TOKEN_TTL_MS, type Store } from './database.ts';
import { ApiError } from './errors.ts';
import { inviteCodeError, inviteCodeProblem, inviteCodeRedeemedBy, redeemInviteCode } from './invite-codes.ts';

const MIN_ACCOUNT_AGE_MS = 7 * 86_400_000;
const MAX_ACTIVE_TOKENS = 5;

export const agentTokenSchema: z.ZodType<CreateAgentTokenRequest> = z.strictObject({
  label: z.string().trim().min(1).max(100),
  inviteCode: z.string().trim().min(1).max(200).optional(),
});

function requireEligibility(store: Store, handle: string, now: Date, inviteCode: string | undefined, inviteCodes: readonly string[]) {
  // 占位作者名不是真账号，不能用来满足准入。
  if (handle === 'anonymous-submission') throw new ApiError(403, 'ELIGIBILITY_REQUIRED', '这个账号不能申请 Agent 凭证');
  const account = store.db.prepare('SELECT createdAt, disabledAt FROM accounts WHERE handle = ?').get(handle);
  if (!account || account.disabledAt !== null) throw new ApiError(401, 'UNAUTHENTICATED', '请先登录');
  const createdAt = typeof account.createdAt === 'string' ? Date.parse(account.createdAt) : NaN;
  if (now.getTime() - createdAt >= MIN_ACCOUNT_AGE_MS) return;
  // 只认站内投稿：只有它的 authorHandle 来自登录会话，无法伪造。
  // agent 和 feishu 通道的 authorHandle 取自 payload，任何能写这两个通道的人都能
  // 冒用别人的名字挂一篇 approved 投稿，从而绕过整个准入。
  // 普通站内投稿不写 source，读取时视为 user。
  const approved = store.db.prepare("SELECT 1 FROM entities WHERE kind = 'post' AND json_extract(data, '$.authorHandle') = ? AND json_extract(data, '$.status') = 'approved' AND COALESCE(json_extract(data, '$.source'), 'user') = 'user' LIMIT 1").get(handle);
  if (approved) return;
  if (inviteCode !== undefined) {
    // 优先认库里的码；环境变量那套保留给还没建码的老部署，避免升级后所有人被拒。
    if (inviteCodes.includes(inviteCode)) return;
    // 已经用这个码核销过的账号继续放行：码后来用完或吊销，不该把已获准的人踢回去。
    if (inviteCodeRedeemedBy(store, inviteCode, handle)) return;
    const problem = inviteCodeProblem(store, inviteCode, now);
    if (problem === null) return;
    throw inviteCodeError();
  }
  throw new ApiError(403, 'ELIGIBILITY_REQUIRED', '账号注册未满 7 天或缺少有效注册时间，且没有通过的非演示投稿；请等待注册满 7 天、完成至少一篇审核通过的投稿，或填写有效邀请码');
}

export function createAgentToken(store: Store, input: CreateAgentTokenRequest & {
  handle: string;
  now: Date;
  inviteCodes?: readonly string[];
}): CreateAgentTokenResponse {
  const issued = store.transaction(() => {
    requireEligibility(store, input.handle, input.now, input.inviteCode, input.inviteCodes ?? []);
    // 只数「还能用」的：过期凭证不算配额，否则 90 天后用户必须先手动吊销旧凭证
    // 才能签发新的，而界面上它已经显示成「已过期」。
    const active = Number(store.db.prepare(
      'SELECT count(*) AS count FROM agent_tokens WHERE handle = ? AND revokedAt IS NULL AND (expiresAt IS NULL OR expiresAt > ?)',
    ).get(input.handle, input.now.toISOString())!.count);
    if (active >= MAX_ACTIVE_TOKENS) throw new ApiError(409, 'TOKEN_LIMIT', '每个账号最多保留 5 个活跃凭证，请先吊销不再使用的凭证');
    const token = 'zd_' + randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    // 哈希无法还原展示前缀，只保存前八个字符，不保存完整明文。
    const record = {
      id: randomUUID(), tokenPrefix: token.slice(0, 8) + '\u2026', label: input.label,
      createdAt: input.now.toISOString(),
      // 90 天后自动失效：凭证是长期 bearer，泄漏后不可能靠用户手动吊销兜住。
      expiresAt: new Date(input.now.getTime() + AGENT_TOKEN_TTL_MS).toISOString(),
    };
    store.db.prepare('INSERT INTO agent_tokens (id, handle, tokenHash, label, tokenPrefix, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(record.id, input.handle, tokenHash, record.label, record.tokenPrefix, record.createdAt, record.expiresAt);
    // 凭证真的签出去了才核销邀请码：前面任何一步抛错都不该消耗次数。
    if (input.inviteCode !== undefined) redeemInviteCode(store, input.inviteCode, input.handle, input.now);
    return { ...record, token };
  });
  // 成功提交后再审计，失败的事务不能留下成功日志；不记录标签、邀请码或密码学材料。
  console.info(JSON.stringify({ action: 'agent_token.issued', handle: input.handle, tokenId: issued.id, at: issued.createdAt }));
  return issued;
}

export function listAgentTokens(store: Store, handle: string, now: Date = new Date()): AgentToken[] {
  const rows = store.db.prepare('SELECT id, label, tokenPrefix, createdAt, lastUsedAt, revokedAt, expiresAt, useCount FROM agent_tokens WHERE handle = ? ORDER BY createdAt DESC, rowid DESC').all(handle);
  const nowMs = now.getTime();
  return rows.map(row => {
    const expiresAt = row.expiresAt as string | null;
    // 过期与吊销分开显示：吊销是主动收回，过期是到点失效，用户该做的事一样
    // （重新签发），但「为什么不能用了」不同。
    const expired = expiresAt !== null && Date.parse(expiresAt) <= nowMs;
    return {
      id: row.id as string, label: row.label as string, tokenPrefix: row.tokenPrefix as string,
      createdAt: row.createdAt as string, lastUsedAt: row.lastUsedAt as string | null,
      revokedAt: row.revokedAt as string | null, expiresAt, useCount: Number(row.useCount),
      status: row.revokedAt !== null ? 'revoked' as const : expired ? 'expired' as const : 'active' as const,
    };
  });
}

export function revokeAgentToken(store: Store, handle: string, id: string, now: Date): RevokeAgentTokenResponse {
  const result = store.transaction(() => {
    const row = store.db.prepare('SELECT revokedAt FROM agent_tokens WHERE id = ? AND handle = ?').get(id, handle);
    if (!row) throw new ApiError(404, 'NOT_FOUND', '凭证不存在');
    if (row.revokedAt !== null) return { response: { id, revokedAt: row.revokedAt as string }, changed: false };
    const revokedAt = now.toISOString();
    store.db.prepare('UPDATE agent_tokens SET revokedAt = ? WHERE id = ? AND handle = ? AND revokedAt IS NULL').run(revokedAt, id, handle);
    return { response: { id, revokedAt }, changed: true };
  });
  if (result.changed) console.info(JSON.stringify({ action: 'agent_token.revoked', handle, tokenId: id, at: result.response.revokedAt }));
  return result.response;
}
