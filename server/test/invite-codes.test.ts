import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createSession, hashPassword, INITIAL_TOKENS } from '../src/auth.ts';
import { inviteCodeProblem } from '../src/invite-codes.ts';
import { createApp, openStore } from '../src/node-app.ts';

const START = '2026-11-08T04:00:00.000Z';
const DAY_MS = 86_400_000;
const json = { 'content-type': 'application/json' };
const ADMIN = 'invite-test-admin-0123456789abcdef';
let clock: Date;
let server: ReturnType<typeof createApp>;
let passwordHash: string;

beforeAll(async () => { passwordHash = await hashPassword('invite-tests-correct-horse'); });
beforeEach(() => {
  clock = new Date(START);
  // 环境变量那套保留兼容，这里清空以确认走的是库里的码。
  vi.stubEnv('INVITE_CODES', '');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  server = createApp({ dbPath: ':memory:', now: () => clock });
});
afterEach(() => {
  server.db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** 新号：注册不满 7 天、没有通过投稿，只能靠邀请码。 */
function freshAccount(handle: string) {
  const store = openStore(server.db);
  server.db.prepare('INSERT INTO accounts (handle, usernameKey, passwordHash, createdAt) VALUES (?, ?, ?, ?)')
    .run(handle, handle.toLowerCase(), passwordHash, new Date(clock.getTime() - DAY_MS).toISOString());
  store.put('user', handle, { handle, nickname: handle, avatar: '', bio: '', tokens: INITIAL_TOKENS });
  return 'session=' + createSession(store, handle, clock);
}

const admin = () => buildApp(openStore(server.db), () => clock, { syncToken: ADMIN });

async function issueCode(body: Record<string, unknown> = {}) {
  const response = await admin().request('/api/admin/invite-codes', {
    method: 'POST', headers: { ...json, authorization: 'Bearer ' + ADMIN }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as { code?: string; inviteCode?: { id: string; maxUses: number | null; usedCount: number } } };
}

async function issueToken(cookie: string, inviteCode?: string) {
  const response = await server.app.request('/api/account/agent-tokens', {
    method: 'POST', headers: { ...json, cookie },
    body: JSON.stringify({ label: 'cli', ...(inviteCode === undefined ? {} : { inviteCode }) }),
  });
  return { status: response.status, body: await response.json() as { error?: { code: string; message: string } } };
}

  it('批量签发：一次性返回 N 张不同明文，备注带序号，单张响应形状不变', async () => {
    // 一次签发几十张内测码：逐张点签发太慢，且明文只在签发那刻返回。
    const response = await admin().request('/api/admin/invite-codes', {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + ADMIN },
      body: JSON.stringify({ note: '内测群', maxUses: 3, count: 4 }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as {
      codes: string[]; inviteCodes: Array<{ id: string; codePrefix: string; note: string | null; maxUses: number | null; usedCount: number }>;
    };
    expect(body.codes).toHaveLength(4);
    expect(new Set(body.codes).size).toBe(4);
    expect(body.inviteCodes).toHaveLength(4);
    expect(new Set(body.inviteCodes.map(item => item.id)).size).toBe(4);
    expect(body.inviteCodes.map(item => item.note)).toEqual(['内测群 #1', '内测群 #2', '内测群 #3', '内测群 #4']);
    expect(body.inviteCodes.every(item => item.maxUses === 3 && item.usedCount === 0)).toBe(true);
    expect(body.inviteCodes.every(item => item.codePrefix === body.codes[body.inviteCodes.indexOf(item)].slice(0, 10) + '…')).toBe(true);

    // 每张明文都能核销：库里存的是各自不同的哈希。
    for (const code of body.codes) {
      expect(inviteCodeProblem(openStore(server.db), code, clock)).toBeNull();
    }

    // count=1 与原单张响应完全同形（不破坏旧调用方）。
    const single = await issueCode({ count: 1 });
    expect(single.status).toBe(200);
    expect(single.body.code).toBeTruthy();
    expect(single.body.inviteCode).toBeTruthy();
  });

  it('批量签发：没写备注就留空，每张各记一条 invite.create 审计', async () => {
    const response = await admin().request('/api/admin/invite-codes', {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + ADMIN },
      body: JSON.stringify({ count: 3, maxUses: 1 }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { codes: string[]; inviteCodes: Array<{ id: string; codePrefix: string; note: string | null }> };
    // 无备注的批量码不该被编上 #1、#2 这种人为署名。
    expect(body.inviteCodes.map(item => item.note)).toEqual([null, null, null]);

    // 审计逐张记录：一次批量签发不能只留一条「签了 3 张」的汇总，
    // 否则事后按 target 查不到具体是哪几张码被谁签出。
    const rows = openStore(server.db).db
      .prepare("select target, detail from admin_audit where action = 'invite.create' order by rowid")
      .all() as Array<{ target: string; detail: string }>;
    expect(rows.map(row => row.target).sort()).toEqual(body.inviteCodes.map(item => item.id).sort());
    expect(rows.every((row, index) => row.detail.includes(body.inviteCodes[index].codePrefix.slice(0, 10)))).toBe(true);
  });

  it('批量签发越界与备注过长整体拒绝，不写半批', async () => {
    const before = (await admin().request('/api/admin/invite-codes', { headers: { authorization: 'Bearer ' + ADMIN } })).json();
    const bad = await admin().request('/api/admin/invite-codes', {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + ADMIN },
      body: JSON.stringify({ count: 21 }),
    });
    expect(bad.status).toBe(400);
    // 97 字备注：前 9 张加上 #1…#9 仍在 100 字内，第 10 张带 #10 才越界——
    // 没有事务就会先写进去 9 张（半批残留），有事务才是一张都不留。
    const longNote = await admin().request('/api/admin/invite-codes', {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + ADMIN },
      body: JSON.stringify({ count: 10, note: 'x'.repeat(97) }),
    });
    expect(longNote.status).toBe(400);
    const after = (await admin().request('/api/admin/invite-codes', { headers: { authorization: 'Bearer ' + ADMIN } })).json();
    expect((await after).total).toBe((await before).total);
  });

describe('邀请码管理', () => {
  it('创建后返回明文，列表里只有前缀', async () => {
    const created = await issueCode({ note: '给运营', maxUses: 2 });
    expect(created.status).toBe(200);
    expect(created.body.code).toMatch(/^zdi_/);
    const listed = await admin().request('/api/admin/invite-codes', { headers: { authorization: 'Bearer ' + ADMIN } });
    const body = await listed.json() as { items: { codePrefix: string; note: string; maxUses: number }[] };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]!.note).toBe('给运营');
    expect(body.items[0]!.maxUses).toBe(2);
    // 明文不该出现在列表里。
    expect(JSON.stringify(body)).not.toContain(created.body.code!);
  });

  it('列表返回总数并支持 limit/offset 翻页：越界与非法 limit 回默认', async () => {
    for (let i = 0; i < 3; i += 1) await issueCode({ note: `第 ${i} 张` });
    const get = async (query = '') => {
      const res = await admin().request('/api/admin/invite-codes' + query, { headers: { authorization: 'Bearer ' + ADMIN } });
      return { status: res.status, body: await res.json() as { items: { note: string }[]; total: number } };
    };
    const full = await get();
    expect(full.body.items).toHaveLength(3);
    expect(full.body.total).toBe(3);
    // 最近签发的在前：默认排序是 createdAt DESC, rowid DESC（固定时钟下 rowid 决定）。
    expect(full.body.items.map(item => item.note)).toEqual(['第 2 张', '第 1 张', '第 0 张']);
    const capped = await get('?limit=2');
    expect(capped.body.items.map(item => item.note)).toEqual(['第 2 张', '第 1 张']);
    expect(capped.body.total).toBe(3);
    // offset 翻到更早的那张，追加时不会与第一页重。
    const second = await get('?limit=2&offset=2');
    expect(second.body.items.map(item => item.note)).toEqual(['第 0 张']);
    expect(second.body.total).toBe(3);
    // 非法值回默认 200，不报错也不给全表（items 必须仍是 3 张——只断 status 挡不住 LIMIT 0）。
    for (const bad of ['?limit=0', '?limit=501', '?limit=abc', '?offset=-1', '?offset=abc', '?offset=1000001', '?offset=1e21', '?limit=1&offset=99']) {
      const res = await get(bad);
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(3);
      if (bad.includes('limit=1&offset=99')) expect(res.body.items).toHaveLength(0);
      else expect(res.body.items).toHaveLength(3);
    }
  });

  it('没有管理密钥时拒绝', async () => {
    // 这个实例没配 syncToken，管理接口整体关闭，返回 403 而不是 401。
    const response = await server.app.request('/api/admin/invite-codes', {
      method: 'POST', headers: json, body: JSON.stringify({}),
    });
    expect(response.status).toBe(403);
  });

  it('次数与有效期参数会被校验', async () => {
    expect((await issueCode({ maxUses: 0 })).status).toBe(400);
    expect((await issueCode({ maxUses: 1.5 })).status).toBe(400);
    expect((await issueCode({ expiresAt: '不是时间' })).status).toBe(400);
    expect((await issueCode({ expiresAt: '2020-01-01T00:00:00.000Z' })).status).toBe(400);
  });
});

describe('用邀请码满足准入', () => {
  it('有效邀请码能签发凭证', async () => {
    const { body } = await issueCode({ maxUses: 1 });
    const cookie = freshAccount('Newbie');
    expect((await issueToken(cookie)).status).toBe(403);
    expect((await issueToken(cookie, body.code!)).status).toBe(200);
  });

  it('次数用完后拒绝', async () => {
    const { body } = await issueCode({ maxUses: 1 });
    expect((await issueToken(freshAccount('First'), body.code!)).status).toBe(200);
    const second = await issueToken(freshAccount('Second'), body.code!);
    expect(second.status).toBe(403);
    expect(second.body.error!.code).toBe('ELIGIBILITY_REQUIRED');
  });

  it('四种失败原因的文案完全一致，不泄漏码是否存在', async () => {
    // 区分「无效/吊销/过期/用完」等于给外部一个存在性预言机，可用来暴力枚举。
    const messages = new Set<string>();
    const revoked = await issueCode({ maxUses: 5 });
    await admin().request('/api/admin/invite-codes/' + revoked.body.inviteCode!.id + '/revoke', {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + ADMIN }, body: '{}',
    });
    messages.add((await issueToken(freshAccount('M1'), revoked.body.code!)).body.error!.message);

    const expiring = await issueCode({ expiresAt: new Date(clock.getTime() + DAY_MS).toISOString() });
    clock = new Date(clock.getTime() + 2 * DAY_MS);
    messages.add((await issueToken(freshAccount('M2'), expiring.body.code!)).body.error!.message);

    const used = await issueCode({ maxUses: 1 });
    await issueToken(freshAccount('M3'), used.body.code!);
    messages.add((await issueToken(freshAccount('M4'), used.body.code!)).body.error!.message);

    messages.add((await issueToken(freshAccount('M5'), 'zdi_nonexistent')).body.error!.message);
    expect(messages.size).toBe(1);
  });

  it('同一账号重复用同一个码不会把次数耗光', async () => {
    const { body } = await issueCode({ maxUses: 2 });
    const cookie = freshAccount('Repeater');
    expect((await issueToken(cookie, body.code!)).status).toBe(200);
    // 再签一次（吊销后重签的场景）：码已核销过，仍应放行且不再扣次数。
    expect((await issueToken(cookie, body.code!)).status).toBe(200);
    const listed = await admin().request('/api/admin/invite-codes', { headers: { authorization: 'Bearer ' + ADMIN } });
    const items = (await listed.json() as { items: { usedCount: number }[] }).items;
    expect(items[0]!.usedCount).toBe(1);
  });

  it('吊销后拒绝', async () => {
    const { body } = await issueCode({ maxUses: 5 });
    await admin().request('/api/admin/invite-codes/' + body.inviteCode!.id + '/revoke', {
      method: 'POST', headers: { ...json, authorization: 'Bearer ' + ADMIN }, body: '{}',
    });
    const result = await issueToken(freshAccount('AfterRevoke'), body.code!);
    expect(result.status).toBe(403);
    expect(result.body.error!.code).toBe('ELIGIBILITY_REQUIRED');
  });

  it('过期后拒绝', async () => {
    const { body } = await issueCode({ expiresAt: new Date(clock.getTime() + DAY_MS).toISOString() });
    clock = new Date(clock.getTime() + 2 * DAY_MS);
    const result = await issueToken(freshAccount('AfterExpiry'), body.code!);
    expect(result.status).toBe(403);
    expect(result.body.error!.code).toBe('ELIGIBILITY_REQUIRED');
  });

  it('不存在的码报无效', async () => {
    const result = await issueToken(freshAccount('Bogus'), 'zdi_not-a-real-code');
    expect(result.status).toBe(403);
    expect(result.body.error!.code).toBe('ELIGIBILITY_REQUIRED');
  });

  it('签发失败不消耗次数', async () => {
    const { body } = await issueCode({ maxUses: 1 });
    const cookie = freshAccount('Quota');
    // 先把 5 个活跃凭证占满，让签发在核销之前失败。
    for (let index = 0; index < 5; index += 1) expect((await issueToken(cookie, body.code!)).status).toBe(200);
    const blocked = await issueToken(cookie, body.code!);
    expect(blocked.status).toBe(409);
    const listed = await admin().request('/api/admin/invite-codes', { headers: { authorization: 'Bearer ' + ADMIN } });
    const items = (await listed.json() as { items: { usedCount: number }[] }).items;
    // 同一账号只核销一次，所以这里仍是 1。
    expect(items[0]!.usedCount).toBe(1);
  });
});
