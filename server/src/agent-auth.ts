import { createHash } from 'node:crypto';
import type { Store } from './database.ts';
import { ApiError } from './errors.ts';

const unauthenticated = () => new ApiError(401, 'UNAUTHENTICATED', 'Agent 凭证无效，请重新签发或检查 Authorization 头');

export function agentTokenHash(header: string | undefined): string {
  const token = header?.match(/^Bearer[ \t]+(\S+)$/i)?.[1];
  if (!token) throw unauthenticated();
  return createHash('sha256').update(token).digest('hex');
}

/** 只按唯一 tokenHash 查库；账号禁用和凭证吊销使用同一个拒绝响应。 */
export function activeAgentHandle(store: Store, tokenHash: string, now: Date = new Date()): string {
  const row = store.db.prepare(`SELECT agent_tokens.handle, agent_tokens.expiresAt FROM agent_tokens
    JOIN accounts ON accounts.handle = agent_tokens.handle
    WHERE agent_tokens.tokenHash = ? AND agent_tokens.revokedAt IS NULL AND accounts.disabledAt IS NULL AND accounts.deletedAt IS NULL`).get(tokenHash);
  if (!row) throw unauthenticated();
  // 过期的凭证与吊销同样拒绝：长期 bearer 泄漏后不能永久可用。
  // 老库迁移时按迁移时间回填 90 天，不会在升级瞬间把人踢下线。
  const expiresAt = row.expiresAt as string | null;
  if (expiresAt !== null && Date.parse(expiresAt) <= now.getTime()) {
    throw new ApiError(401, 'TOKEN_EXPIRED', 'Agent 凭证已过期（有效期 90 天），请在「Agent 凭证」页重新签发');
  }
  return row.handle as string;
}

export function agentHandle(store: Store, header: string | undefined, now: Date): string {
  const tokenHash = agentTokenHash(header);
  return store.transaction(() => {
    const handle = activeAgentHandle(store, tokenHash, now);
    store.db.prepare('UPDATE agent_tokens SET lastUsedAt = ?, useCount = useCount + 1 WHERE tokenHash = ?')
      .run(now.toISOString(), tokenHash);
    return handle;
  });
}
