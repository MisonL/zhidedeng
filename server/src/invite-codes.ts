import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Store } from './database.ts';
import { ApiError } from './errors.ts';

/** 邀请码明文只在签发那一刻返回一次；库里只留哈希与前缀。 */
const codeHash = (code: string) => createHash('sha256').update(code).digest('hex');

export interface InviteCodeRecord {
  id: string;
  codePrefix: string;
  note: string | null;
  maxUses: number | null;
  usedCount: number;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface InviteCodeInput {
  note?: string;
  /** 最多可用次数。不填表示不限次数，但仍受吊销与有效期约束。 */
  maxUses?: number | null;
  expiresAt?: string | null;
}

const MAX_NOTE = 100;
const MAX_USES_LIMIT = 10_000;

export function createInviteCode(store: Store, input: InviteCodeInput, now: Date): { code: string; record: InviteCodeRecord } {
  const note = input.note?.trim() ?? '';
  if (note.length > MAX_NOTE) throw new ApiError(400, 'INVALID_INPUT', `备注最多 ${MAX_NOTE} 个字符`);
  const maxUses = input.maxUses ?? null;
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_USES_LIMIT)) {
    throw new ApiError(400, 'INVALID_INPUT', `可用次数必须是 1～${MAX_USES_LIMIT} 的整数`);
  }
  const expiresAt = input.expiresAt ?? null;
  if (expiresAt !== null) {
    const parsed = Date.parse(expiresAt);
    if (Number.isNaN(parsed)) throw new ApiError(400, 'INVALID_INPUT', '有效期不是合法时间');
    if (parsed <= now.getTime()) throw new ApiError(400, 'INVALID_INPUT', '有效期必须晚于当前时间');
  }
  // 32 字节随机数的 base64url，足够防止猜测。
  const code = 'zdi_' + randomBytes(32).toString('base64url');
  const record: InviteCodeRecord = {
    id: randomUUID(), codePrefix: code.slice(0, 10) + '\u2026', note: note || null,
    maxUses, usedCount: 0, createdAt: now.toISOString(),
    expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(), revokedAt: null,
  };
  store.db.prepare('INSERT INTO invite_codes (id, codeHash, codePrefix, note, maxUses, usedCount, createdAt, expiresAt, revokedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(record.id, codeHash(code), record.codePrefix, record.note, record.maxUses, record.usedCount, record.createdAt, record.expiresAt, record.revokedAt);
  return { code, record };
}

/** 一次最多签发的张数：明文会一并返回，别把响应撑爆。 */
export const MAX_INVITE_BATCH = 20;

/**
 * 批量签发。复用单张的全部校验（备注长度、次数上限、有效期），逐张独立随机码；
 * 一次失败整体抛错、不写半批——调用方在单个 SQLite 事务里执行。
 */
export function createInviteCodes(store: Store, input: InviteCodeInput, now: Date, count: number): Array<{ code: string; record: InviteCodeRecord }> {
  if (!Number.isInteger(count) || count < 1 || count > MAX_INVITE_BATCH) {
    throw new ApiError(400, 'INVALID_INPUT', `一次最多签发 ${MAX_INVITE_BATCH} 张`);
  }
  const created: Array<{ code: string; record: InviteCodeRecord }> = [];
  for (let i = 0; i < count; i += 1) {
    // 备注加序号后缀，让批量签出的每张码在列表里能区分（总长仍受 MAX_NOTE 约束）。
    // 没写备注就保持为空：给无备注的码编上 #1、#2 反而像人为造出来的署名。
    const base = input.note?.trim() ?? '';
    const numbered = base === '' || count === 1 ? input.note : `${base} #${i + 1}`;
    created.push(createInviteCode(store, { ...input, note: numbered }, now));
  }
  return created;
}

/** 默认返回最近的多少张：邀请码会被批量签发，全表返回等于让审核台一次渲染到底。 */
export const INVITE_LIST_LIMIT = 200;

export function listInviteCodes(
  store: Store, limit = INVITE_LIST_LIMIT, offset = 0,
): { items: InviteCodeRecord[]; total: number } {
  const total = (store.db.prepare('SELECT count(*) AS n FROM invite_codes').get() as { n: number }).n;
  const items = store.db.prepare(
    'SELECT id, codePrefix, note, maxUses, usedCount, createdAt, expiresAt, revokedAt FROM invite_codes ORDER BY createdAt DESC, rowid DESC LIMIT ? OFFSET ?',
  ).all(limit, offset) as unknown as InviteCodeRecord[];
  return { items, total };
}

export function revokeInviteCode(store: Store, id: string, now: Date): InviteCodeRecord {
  const row = store.db.prepare('SELECT id, codePrefix, note, maxUses, usedCount, createdAt, expiresAt, revokedAt FROM invite_codes WHERE id = ?').get(id) as InviteCodeRecord | undefined;
  if (!row) throw new ApiError(404, 'NOT_FOUND', '邀请码不存在');
  // 幂等：重复吊销不该报错，保留第一次吊销的时间。
  if (row.revokedAt === null) {
    store.db.prepare('UPDATE invite_codes SET revokedAt = ? WHERE id = ?').run(now.toISOString(), id);
    row.revokedAt = now.toISOString();
  }
  return row;
}

/** 这个账号是否已经用这个码核销过。用过就说明准入资格成立，不该因为码后来用完/吊销而被拒。 */
export function inviteCodeRedeemedBy(store: Store, code: string, handle: string): boolean {
  const row = store.db.prepare('SELECT id FROM invite_codes WHERE codeHash = ?').get(codeHash(code)) as { id: string } | undefined;
  if (!row) return false;
  return Boolean(store.db.prepare('SELECT 1 FROM invite_code_uses WHERE codeId = ? AND handle = ?').get(row.id, handle));
}

/** 邀请码当前是否还能用。不能用时返回原因，供报错文案区分。 */
export function inviteCodeProblem(store: Store, code: string, now: Date): 'not-found' | 'revoked' | 'expired' | 'exhausted' | null {
  const row = store.db.prepare('SELECT id, maxUses, usedCount, expiresAt, revokedAt FROM invite_codes WHERE codeHash = ?').get(codeHash(code));
  if (!row) return 'not-found';
  if (row.revokedAt !== null) return 'revoked';
  if (row.expiresAt !== null && (row.expiresAt as string) <= now.toISOString()) return 'expired';
  if (row.maxUses !== null && Number(row.usedCount) >= Number(row.maxUses)) return 'exhausted';
  return null;
}

/**
 * 核销一次。同一账号对同一个码只算一次——重复填写不该把次数耗光。
 * 返回 false 表示这个账号之前已经用过这个码。
 */
export function redeemInviteCode(store: Store, code: string, handle: string, now: Date): boolean {
  // 不自己开事务：调用方（createAgentToken）已经在事务里，SQLite 不允许嵌套，
  // 而且核销必须和签发凭证同一个事务——签发失败时不能把次数扣掉。
  const row = store.db.prepare('SELECT id FROM invite_codes WHERE codeHash = ?').get(codeHash(code)) as { id: string } | undefined;
  if (!row) return false;
  const already = store.db.prepare('SELECT 1 FROM invite_code_uses WHERE codeId = ? AND handle = ?').get(row.id, handle);
  if (already) return false;
  store.db.prepare('INSERT INTO invite_code_uses (codeId, handle, usedAt) VALUES (?, ?, ?)').run(row.id, handle, now.toISOString());
  store.db.prepare('UPDATE invite_codes SET usedCount = usedCount + 1 WHERE id = ?').run(row.id);
  return true;
}

/**
 * 文案刻意统一：区分「无效/已吊销/已过期/已用完」等于给外部一个
 * 「这个码存在吗」的预言机，可被用来暴力枚举。列出具体原因是为了
 * 运营自己判断，这里不需要——统一成一句即可。
 */
export function inviteCodeError(): ApiError {
  return new ApiError(403, 'ELIGIBILITY_REQUIRED', '邀请码无效或已不可用，请向发放者确认，或等待注册满 7 天、完成至少一篇审核通过的投稿');
}
