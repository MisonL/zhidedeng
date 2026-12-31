import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/node-app.ts';
import type { GetMyTokensResponse, GetTokenLedgerResponse, RedeemTokensResponse } from '@zhidedeng/shared';

const PASSWORD = 'correct-horse-battery';
const json = { 'content-type': 'application/json' };
const TOKEN = 'admin-token-for-tests-0123456789abcdef';
const bearer = { ...json, authorization: `Bearer ${TOKEN}` };

let clock: Date;
let server: ReturnType<typeof createApp>;
beforeEach(() => {
  // 定在月中，避免「昨天是上个月」这类跨月把配额断言搅乱。
  clock = new Date('2026-11-15T04:00:00Z');
  server = createApp({ dbPath: ':memory:', now: () => clock, syncToken: TOKEN });
});
afterEach(() => server.db.close());

async function account(username: string) {
  const response = await server.app.request('/api/auth/register', {
    method: 'POST', headers: json, body: JSON.stringify({ username, password: PASSWORD, nickname: username }),
  });
  expect(response.status).toBe(200);
  const cookie = (response.headers.get('set-cookie') ?? '').split(';')[0];
  return {
    cookie,
    call: (method: string, path: string, body?: unknown) => server.app.request(path, {
      method, headers: { ...json, cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    // 每次兑换前把时钟推 61 秒：路由层按账号限流 6 次/分钟，测试里连点会被
    // 限流挡住，而那测的是限流器、不是兑换规则。真实用户也不会在同一秒连兑 20 次。
    redeem: (itemKey: string, targetId?: string, idempotencyKey = `key-${itemKey}-${Math.random().toString(36).slice(2, 10)}`) => {
      clock = new Date(clock.getTime() + 61_000);
      return server.app.request('/api/me/tokens/redeem', {
        method: 'POST', headers: { ...json, cookie },
        body: JSON.stringify({ itemKey, idempotencyKey, ...(targetId ? { targetId } : {}) }),
      });
    },
  };
}
type Caller = Awaited<ReturnType<typeof account>>;

const shop = async (who: Caller) => await (await who.call('GET', '/api/me/tokens')).json() as GetMyTokensResponse;
const ledger = async (who: Caller) => (await (await who.call('GET', '/api/me/tokens/ledger?pageSize=50')).json() as GetTokenLedgerResponse).items;

async function publishedPost(who: Caller, title = '待送花的文章') {
  const created = await who.call('POST', '/api/posts', { kind: 'community', title, summary: 's', body: 'b' });
  const id = (await created.json() as { id: string }).id;
  await server.app.request(`/api/admin/posts/${id}/review`, {
    method: 'POST', headers: bearer, body: JSON.stringify({ status: 'approved' }),
  });
  return id;
}

describe('Token 账本', () => {
  it('注册赠币进流水，余额等于流水累加', async () => {
    const alice = await account('alice');
    expect((await shop(alice)).balance).toBe(120);
    const entries = await ledger(alice);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ delta: 120, balanceAfter: 120, reason: 'signup' });
  });

  it('签到记一笔流水，余额随之上涨；同一天不会重复入账', async () => {
    const alice = await account('alice');
    const checked = await alice.call('POST', '/api/me/checkin', {});
    expect(checked.status).toBe(200);
    const body = await checked.json() as { tokens: number; tokensAwarded: number };
    expect(body.tokens).toBe(120 + body.tokensAwarded);
    expect((await shop(alice)).balance).toBe(120 + body.tokensAwarded);

    // 重复签到被业务层挡住（409），账本不该多一条。
    expect((await alice.call('POST', '/api/me/checkin', {})).status).toBe(409);
    expect(await ledger(alice)).toHaveLength(2);
    // 签到流水必须带幂等键：这是并发下「同一件事只记一次」的最后一道保险，
    // 只靠「先读 checkedInToday 再写」挡不住两个事务同时进到写之前。
    expect(server.db.prepare("SELECT onceKey FROM token_ledger WHERE handle = 'alice' AND reason = 'checkin'").get())
      .toMatchObject({ onceKey: expect.stringMatching(/^checkin:\d{4}-\d{2}-\d{2}$/) });
  });

  it('送花扣 5，一篇一人一朵，作者收到通知', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    const id = await publishedPost(bob);

    const sent = await alice.redeem('flower', id);
    expect(sent.status).toBe(200);
    const result = await sent.json() as RedeemTokensResponse;
    expect(result.balance).toBe(115);
    expect(result.order).toMatchObject({ itemKey: 'flower', cost: 5, targetType: 'post', targetId: id });

    // 账本必须对上，而不是只看响应里的余额。
    expect(await ledger(alice)).toContainEqual(expect.objectContaining({ delta: -5, balanceAfter: 115, reason: 'redeem' }));
    expect(server.db.prepare("SELECT count(*) AS c FROM token_ledger WHERE handle = 'alice'").get()).toEqual({ c: 2 });

    // 同一篇再送一次：挡住。只查响应余额的话，这里可能被静默扣第二次。
    const again = await alice.redeem('flower', id);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'ALREADY_TIPPED' } });
    expect((await shop(alice)).balance).toBe(115);

    const notices = await (await bob.call('GET', '/api/me/notifications?pageSize=20')).json() as
      { items: Array<{ title: string }> };
    expect(notices.items.some(item => item.title.includes('花'))).toBe(true);
  });

  it('不能给自己送花，也不能送给没上线的文章', async () => {
    const alice = await account('alice');
    const mine = await publishedPost(alice, '我自己的文章');
    expect((await alice.redeem('flower', mine)).status).toBe(409);

    const draft = await alice.call('POST', '/api/posts', { kind: 'community', title: '还没审的', summary: 's', body: 'b' });
    const draftId = (await draft.json() as { id: string }).id;
    expect((await alice.redeem('flower', draftId)).status).toBe(404);
  });

  it('余额不足时拒绝，且不留下兑换单', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    const id = await publishedPost(bob);
    const second = await publishedPost(bob, '第二篇');
    // 把余额压到 3：一朵花要 5。
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 3 WHERE handle = 'alice'").run();

    const poor = await alice.redeem('flower', id);
    expect(poor.status).toBe(409);
    expect(await poor.json()).toMatchObject({ error: { code: 'INSUFFICIENT_TOKENS' } });
    // 兑换单不能留下：不然重试会因为「已经送过」被挡，用户永远送不出这朵花。
    expect(server.db.prepare("SELECT count(*) AS c FROM redemptions WHERE handle = 'alice'").get()).toEqual({ c: 0 });
    expect(server.db.prepare("SELECT count(*) AS c FROM token_ledger WHERE handle = 'alice' AND reason = 'redeem'").get()).toEqual({ c: 0 });
    // 补足之后同一篇还能送：证明上面那次失败没有留下任何痕迹。
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 100 WHERE handle = 'alice'").run();
    expect((await alice.redeem('flower', id)).status).toBe(200);
    expect((await alice.redeem('flower', second)).status).toBe(200);
  });

  it('同一个请求编号重放：返回原单，不重复扣费；换个项目才算冲突', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    const id = await publishedPost(bob);

    const first = await alice.redeem('flower', id, 'stable-key-0001');
    expect(first.status).toBe(200);
    const firstBody = await first.json() as RedeemTokensResponse;

    const replay = await alice.redeem('flower', id, 'stable-key-0001');
    expect(replay.status).toBe(200);
    const replayBody = await replay.json() as RedeemTokensResponse;
    expect(replayBody.order.id).toBe(firstBody.order.id);
    // 只扣了一次。
    expect(replayBody.balance).toBe(firstBody.balance);
    expect(server.db.prepare("SELECT count(*) AS c FROM token_ledger WHERE handle = 'alice' AND reason = 'redeem'").get()).toEqual({ c: 1 });

    const conflict = await alice.redeem('export', undefined, 'stable-key-0001');
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
  });

  it('送花每月最多 20 朵（含不同文章）', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    // 给足余额，专测配额。
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 5000 WHERE handle = 'alice'").run();
    // 21 篇直接写库：站内投稿限流 10 篇/小时，用接口造就先被投稿限流挡住了，
    // 而这里要测的是「送花每月 20 朵」、不是投稿配额。
    const ids: string[] = [];
    for (let index = 0; index < 21; index += 1) {
      const id = `bulk-${index}`;
      server.store.put('post', id, {
        id, kind: 'community', title: `第 ${index} 篇`, summary: 's', body: 'b',
        authorHandle: 'bob', stationSlug: null, modelSlug: null, cover: null,
        publishedAt: clock.toISOString(), status: 'approved', source: 'user',
      });
      ids.push(id);
    }

    for (let index = 0; index < 20; index += 1) {
      expect((await alice.redeem('flower', ids[index])).status).toBe(200);
    }
    const over = await alice.redeem('flower', ids[20]);
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({ error: { code: 'MONTHLY_LIMIT' } });

    // 到下个月额度恢复。
    clock = new Date('2026-12-02T04:00:00Z');
    expect((await alice.redeem('flower', ids[20])).status).toBe(200);
  });

  it('徽章：注册满 3 天才能买，买了只能有一枚，永久有效', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();

    const tooEarly = await alice.redeem('badge');
    expect(tooEarly.status).toBe(403);
    expect(await tooEarly.json()).toMatchObject({ error: { code: 'ACCOUNT_TOO_NEW' } });

    clock = new Date(clock.getTime() + 4 * 86_400_000);
    const bought = await alice.redeem('badge');
    expect(bought.status).toBe(200);
    expect((await shop(alice)).entitlements).toEqual(['supporter']);

    // 当月再买：被「每月 1 次」挡住。
    const sameMonth = await alice.redeem('badge');
    expect(sameMonth.status).toBe(429);
    expect(await sameMonth.json()).toMatchObject({ error: { code: 'MONTHLY_LIMIT' } });
    expect((await shop(alice)).usedThisMonth.badge).toBe(1);

    // 跨月之后月配额恢复了，但徽章已经在名下——靠权益表挡住，而不是靠月配额。
    // 两条判据缺一条：只留月配额的话，等一个月就能花 240 买一个不存在的第二枚。
    clock = new Date('2026-12-02T04:00:00Z');
    const nextMonth = await alice.redeem('badge');
    expect(nextMonth.status).toBe(409);
    expect(await nextMonth.json()).toMatchObject({ error: { code: 'ALREADY_OWNED' } });
  });

  it('导出：只含自己的内容，每月 2 次', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    const mine = await publishedPost(alice, '我的导出文章');
    await alice.call('POST', '/api/comments', { targetType: 'post', targetId: mine, content: '我的评论' });
    // 别人的评论不该出现。
    const bob = await account('bob');
    await bob.call('POST', '/api/comments', { targetType: 'post', targetId: mine, content: '别人的评论' });

    const exported = await alice.redeem('export');
    expect(exported.status).toBe(200);
    const body = await exported.json() as RedeemTokensResponse;
    const payload = body.order.payload as { posts: Array<{ title: string }>; comments: Array<{ content: string }> };
    expect(payload.posts.map(post => post.title)).toContain('我的导出文章');
    expect(payload.comments.map(comment => comment.content)).toEqual(['我的评论']);

    expect((await alice.redeem('export')).status).toBe(200);
    const third = await alice.redeem('export');
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ error: { code: 'MONTHLY_LIMIT' } });
  });

  it('补签卡：只补昨天、只补真漏的、不补 Token、接不上连续就拒绝', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();

    // 前天签了、昨天漏了 → 可以补。
    const twoDaysAgo = '2026-11-13';
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', twoDaysAgo, 13, 3);
    const before = (await shop(alice)).balance;
    const filled = await alice.redeem('makeup', '2026-11-14');
    expect(filled.status).toBe(200);
    const day = server.db.prepare("SELECT tokensAwarded, streak FROM checkins WHERE userHandle = 'alice' AND date = '2026-11-14'").get() as
      { tokensAwarded: number; streak: number };
    // 不补 Token：漏签那天本来就没挣到，补了又发币等于签到可以花钱买。
    expect(day.tokensAwarded).toBe(0);
    expect(day.streak).toBe(4);
    expect((await shop(alice)).balance).toBe(before - 30);

    // 当月再补：被「每月 1 次」挡住。
    const sameMonth = await alice.redeem('makeup', '2026-11-14');
    expect(sameMonth.status).toBe(429);
    expect(await sameMonth.json()).toMatchObject({ error: { code: 'MONTHLY_LIMIT' } });

    // 跨月后月配额恢复，但昨天真的已经签过了 -> 靠「已签到」挡住，不再扣钱。
    // 先造出那天的签到记录，否则命中的会是「连续断了」那条更早的判据。
    clock = new Date('2026-12-02T04:00:00Z');
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', '2026-12-01', 13, 6);
    const balanceBefore = (await shop(alice)).balance;
    const nextMonth = await alice.redeem('makeup', '2026-12-01');
    expect(nextMonth.status).toBe(409);
    expect(await nextMonth.json()).toMatchObject({ error: { code: 'ALREADY_CHECKED_IN' } });
    // 没扣钱：被挡下的兑换不能留下任何痕迹。
    expect((await shop(alice)).balance).toBe(balanceBefore);
  });

  it('补签卡不能补前天，也补不了已经断掉的连续', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    expect((await alice.redeem('makeup', '2026-11-12')).status).toBe(400);
    // 一条签到都没有 → 连续记录断了，补也接不上。
    const noStreak = await alice.redeem('makeup', '2026-11-14');
    expect(noStreak.status).toBe(409);
    expect(await noStreak.json()).toMatchObject({ error: { code: 'STREAK_UNRECOVERABLE' } });
  });

  it('商店条目提前说出「现在为什么买不了」：badge 未满 3 天、makeup 接不上连续', async () => {
    const alice = await account('alice');
    const items = (await shop(alice)).items;
    const badgeHint = items.find(i => i.key === 'badge')?.blockedReason;
    const makeupHint = items.find(i => i.key === 'makeup')?.blockedReason;
    expect(badgeHint).toBe('注册满 3 天才能购买徽章');
    // 一条签到都没有：补签卡接不上连续,别让人白花 30 Token。
    expect(makeupHint).toBe('再往前一天也没签到，连续天数已经断了，补不回来');
    expect(items.find(i => i.key === 'export')?.blockedReason).toBeNull();
    // 提示必须与服务端真正拒绝时的消息同句（前端拿它替代按钮,漂了就成两套话）。
    const badgeDenied = await alice.redeem('badge');
    expect(await badgeDenied.json()).toMatchObject({ error: { code: 'ACCOUNT_TOO_NEW', message: badgeHint } });
    const makeupDenied = await alice.redeem('makeup');
    expect(await makeupDenied.json()).toMatchObject({ error: { code: 'STREAK_UNRECOVERABLE', message: makeupHint } });

    // 前天签了、昨天漏了 → 没有门槛,按钮该出现。
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', '2026-11-13', 13, 3);
    expect((await shop(alice)).items.find(i => i.key === 'makeup')?.blockedReason).toBeNull();
    // 昨天也补上之后 → 提前说「已经签过」。
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', '2026-11-14', 13, 4);
    expect((await shop(alice)).items.find(i => i.key === 'makeup')?.blockedReason).toBe('昨天已经签到过了，不需要补签');

    // 账号满 3 天后徽章门槛解除。
    clock = new Date(clock.getTime() + 4 * 86_400_000);
    expect((await shop(alice)).items.find(i => i.key === 'badge')?.blockedReason).toBeNull();
    // 已拥有的徽章不再重复报门槛（前端按 entitlements 显示「已拥有」）。
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    expect((await alice.redeem('badge')).status).toBe(200);
    const after = (await shop(alice)).items.find(i => i.key === 'badge');
    expect(after?.blockedReason).toBeNull();
    expect((await shop(alice)).entitlements).toEqual(['supporter']);
  });

  it('同一个来源事件只能入账一次（onceKey 幂等）', async () => {
    // 业务层已经挡住了重复签到，但那是「先读后写」；这条是防止并发或将来
    // 别的调用方把同一件事记两遍。要单独测这一层，否则删掉 onceKey 也照样绿。
    const alice = await account('alice');
    const { appendLedger, balanceOf } = await import('../src/tokens.ts');
    const store = server.store;
    const at = clock.toISOString();
    server.store.transaction(() => {
      appendLedger(store, { handle: 'alice', delta: 10, reason: 'checkin', onceKey: 'checkin:2026-11-15', at });
      appendLedger(store, { handle: 'alice', delta: 10, reason: 'checkin', onceKey: 'checkin:2026-11-15', at });
    });
    // 只数签到那些行：注册赠币本身也带 onceKey。
    expect(server.db.prepare("SELECT count(*) AS c FROM token_ledger WHERE handle = 'alice' AND onceKey LIKE 'checkin:%'").get()).toEqual({ c: 1 });
    expect(balanceOf(store, 'alice')).toBe(130);
    // 不同 onceKey 才另记一笔。
    server.store.transaction(() => {
      appendLedger(store, { handle: 'alice', delta: 10, reason: 'checkin', onceKey: 'checkin:2026-11-16', at });
    });
    expect(balanceOf(store, 'alice')).toBe(140);
    void alice;
  });

  it('月配额按上海时区算：UTC 月末的兑换算进上海那个月', async () => {
    const { shanghaiMonthRange } = await import('../src/tokens.ts');
    // 2026-11-01 04:00 上海 = 2026-10-31 20:00 UTC。按字符串比月份会算成 10 月，
    // 于是上海的月初要多等 8 小时才恢复额度，而用户完全看不出为什么。
    const range = shanghaiMonthRange(new Date('2026-10-31T20:00:00Z'));
    expect(range.start).toBe('2026-10-31T16:00:00.000Z');
    expect(range.end).toBe('2026-11-30T16:00:00.000Z');

    const alice = await account('alice');
    const bob = await account('bob');
    const id = await publishedPost(bob);
    // 把时钟拨到「上海 11 月 1 日 04:00」，此时 UTC 还是 10 月 31 日。
    clock = new Date('2026-10-31T20:00:00Z');
    expect((await alice.redeem('flower', id)).status).toBe(200);
    const used = server.db.prepare("SELECT createdAt FROM redemptions WHERE handle = 'alice'").get() as { createdAt: string };
    // 记的是 UTC 时间，但归属上海 11 月，所以本月用量是 1、而不是 0。
    // helper 每次兑换会推 61 秒以避开路由限流，所以这里是 20:01:01（仍是 UTC 10 月）。
    expect(used.createdAt).toBe('2026-10-31T20:01:01.000Z');
    expect((await shop(alice)).usedThisMonth.flower).toBe(1);

    // 12 月 1 日（上海）额度恢复。跨月跨度超过会话 30 天，重新注册一个更稳。
    void clock;
  });

  it('送花流水里写的是文章标题，不是一串 id', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    const id = await publishedPost(bob, '值得送花的那篇');
    expect((await alice.redeem('flower', id)).status).toBe(200);
    const ledger = await (await alice.call('GET', '/api/me/tokens/ledger?pageSize=10')).json() as
      { items: Array<{ memo: string | null }> };
    const redeeem = ledger.items.find(item => item.memo?.includes('Token'));
    // 流水是用户唯一能自己对账的地方：页面显示一串 uuid 等于对不上账。
    expect(redeeem?.memo).toContain('《值得送花的那篇》');
    expect(redeeem?.memo).not.toContain(id);
  });

  it('补签流水写的是补的那一天，不是一串内部 id', async () => {
    const alice = await account('alice');
    // 补签要求「前天签过」，漏的是昨天。直接写 checkins 造出这个形状。
    server.db.prepare('INSERT INTO checkins (userHandle, date, tokensAwarded, streak) VALUES (?,?,?,?)')
      .run('alice', '2026-11-13', 10, 3);
    expect((await alice.redeem('makeup', '2026-11-14')).status).toBe(200);
    const ledger = await (await alice.call('GET', '/api/me/tokens/ledger?pageSize=10')).json() as
      { items: Array<{ memo: string | null }> };
    // 补签的目标是一天；只写「补签卡（30 Token）」的话，用户看不出补的是哪天。
    expect(ledger.items.find(item => item.memo?.includes('补签'))?.memo).toContain('2026-11-14');
  });

  it('签到失败（今天已签）不消耗限流额度：误点几下不会把自己锁在 429 里', async () => {
    const alice = await account('alice');
    const first = await alice.call('POST', '/api/me/checkin');
    expect(first.status).toBe(200);
    // 限流是 5 次/小时，一天只成功一次：把「今天已签」也算进去的话，
    // 用户点错几下当天就再也看不到「已签到」的提示，只看到 429。
    for (let attempt = 0; attempt < 6; attempt += 1) {
      expect((await alice.call('POST', '/api/me/checkin')).status).toBe(409);
    }
    const last = await alice.call('POST', '/api/me/checkin');
    expect(last.status).toBe(409);
    expect(((await last.json()) as { error: { code: string } }).error.code).toBe('ALREADY_CHECKED_IN');
  });

  it('兑换额度放宽到 20 次/分钟：正常的失败重试不会被自己的 429 拦住', async () => {
    const alice = await account('alice');
    // 用户填错日期重试几次是常事。额度只有 6 次/分钟时，边改边试很容易撞 429，
    // 而错误提示还是「兑换太频繁」，与「日期不对」完全不是一回事。
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const response = await server.app.request('/api/me/tokens/redeem', {
        method: 'POST', headers: { ...json, cookie: alice.cookie },
        body: JSON.stringify({ itemKey: 'makeup', targetId: '2026-01-01', idempotencyKey: `quota-attempt-${attempt}` }),
      });
      expect(response.status).toBe(400);
    }
    // 仍然限流：失败也计数，否则循环打点就成了免费 DoS。
    let limited = 0;
    for (let attempt = 12; attempt < 30; attempt += 1) {
      const response = await server.app.request('/api/me/tokens/redeem', {
        method: 'POST', headers: { ...json, cookie: alice.cookie },
        body: JSON.stringify({ itemKey: 'makeup', targetId: '2026-01-01', idempotencyKey: `quota-attempt-${attempt}` }),
      });
      if (response.status === 429) limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
  });

  it('作者注销后不再接受送花（花了 Token 也没人收到）', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    const id = await publishedPost(bob, '作者会注销的文章');
    await bob.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    const blocked = await alice.redeem('flower', id);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: 'AUTHOR_GONE' } });
    // 没扣钱、没下单。
    expect((await shop(alice)).balance).toBe(120);
    expect(server.db.prepare("SELECT count(*) AS c FROM redemptions WHERE itemKey = 'flower'").get()).toEqual({ c: 0 });
  });

  it('每天收花上限按**作者**算：换文章也绕不开', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 5000 WHERE handle = 'alice'").run();

    // 51 篇 bob 的文章（直接写库，避开投稿限流）。
    const ids: string[] = [];
    for (let index = 0; index < 51; index += 1) {
      const id = `cap-${index}`;
      server.store.put('post', id, {
        id, kind: 'community', title: `第 ${index} 篇`, summary: 's', body: 'b',
        authorHandle: 'bob', stationSlug: null, modelSlug: null, cover: null,
        publishedAt: clock.toISOString(), status: 'approved', source: 'user',
      });
      ids.push(id);
    }
    // 前 50 朵来自别的账号、分别落在 50 篇**不同**的文章上：按文章算的话第 51 朵
    // 落在新文章上不会被挡，只有按作者算才会挡——这正是要证明的。
    server.store.transaction(() => {
      for (let index = 0; index < 50; index += 1) {
        server.db.prepare(
          'INSERT INTO redemptions (id,handle,itemKey,idempotencyKey,cost,targetType,targetId,payload,createdAt) VALUES (?,?,?,?,?,?,?,?,?)',
        ).run(`seed-${index}`, `sender-${index}`, 'flower', `seed-key-${index}`, 5, 'post', ids[index], null, clock.toISOString());
      }
    });

    const blocked = await alice.redeem('flower', ids[50]);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ error: { code: 'RECIPIENT_LIMIT' } });
    expect(server.db.prepare("SELECT count(*) AS c FROM redemptions WHERE itemKey = 'flower'").get()).toEqual({ c: 50 });

    // 第二天额度恢复。
    clock = new Date(clock.getTime() + 86_400_000);
    expect((await alice.redeem('flower', ids[50])).status).toBe(200);
  });

  it('恢复账号后余额与账本一致，不会显示 0', async () => {
    const alice = await account('alice');
    const checked = await alice.call('POST', '/api/me/checkin', {});
    const expected = (await checked.json() as { tokens: number }).tokens;
    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    expect((await server.app.request('/api/admin/accounts/alice/restore', { method: 'POST', headers: bearer })).status).toBe(200);

    const login = await server.app.request('/api/auth/login', {
      method: 'POST', headers: json, body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    // /api/me 的 tokens 与 Token 页的 balance 必须一致：恢复时写 0 的话，
    // 一个显示 0 一个显示真实余额，送花还会被判「不够」。
    const me = await login.json() as { tokens: number; handle: string };
    expect(me.tokens).toBe(expected);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    const shopAfter = await (await server.app.request('/api/me/tokens', { headers: { cookie } })).json() as GetMyTokensResponse;
    expect(shopAfter.balance).toBe(expected);
  });

  it('账本才是「今天签过没有」的判据：恢复账号后同一天再签到被挡', async () => {
    const alice = await account('alice');
    const first = await (await alice.call('POST', '/api/me/checkin', {})).json() as { tokens: number };
    // 注销会删掉 checkins 行，但账本留着（审计记录）。恢复后同一天再签到，
    // 如果只信 checkins 就会再发一次币——账本里的 onceKey 才是最终判据。
    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    expect((await server.app.request('/api/admin/accounts/alice/restore', { method: 'POST', headers: bearer })).status).toBe(200);
    const login = await server.app.request('/api/auth/login', {
      method: 'POST', headers: json, body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    const again = await server.app.request('/api/me/checkin', { method: 'POST', headers: { ...json, cookie }, body: '{}' });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'ALREADY_CHECKED_IN' } });
    expect(server.db.prepare("SELECT count(*) AS c FROM token_ledger WHERE handle = 'alice' AND reason = 'checkin'").get()).toEqual({ c: 1 });
    // /api/me 与 Token 页必须一致。
    const me = await (await server.app.request('/api/me', { headers: { cookie } })).json() as { tokens: number };
    const shopAfter = await (await server.app.request('/api/me/tokens', { headers: { cookie } })).json() as GetMyTokensResponse;
    expect(me.tokens).toBe(first.tokens);
    expect(shopAfter.balance).toBe(first.tokens);
  });

  it('同一来源同一金额重放：只记一次、返回账本上的余额、缓存也拉回来', async () => {
    const alice = await account('alice');
    const { appendLedger, balanceOf } = await import('../src/tokens.ts');
    const store = server.store;
    const at = clock.toISOString();
    // 缓存被人为改脏，模拟「有别的写入方绕过账本直接写了 user.tokens」。
    const dirty = store.get('user', 'alice')!;
    store.put('user', 'alice', { ...dirty, tokens: 999 });
    const first = appendLedger(store, { handle: 'alice', delta: 10, reason: 'checkin', onceKey: 'checkin:2026-11-15', at });
    const replay = appendLedger(store, { handle: 'alice', delta: 10, reason: 'checkin', onceKey: 'checkin:2026-11-15', at });
    // 不能返回「旧余额 + 本次 delta」这个没落库的幻影值。
    expect(first.balanceAfter).toBe(130);
    expect(replay.balanceAfter).toBe(130);
    expect(server.db.prepare("SELECT count(*) AS c FROM token_ledger WHERE handle = 'alice' AND onceKey LIKE 'checkin:%'").get()).toEqual({ c: 1 });
    // 冲突分支跳过了缓存写入，必须在这里把缓存拉回账本，否则 /api/me 停在 999。
    expect(balanceOf(store, 'alice')).toBe(130);
    expect(store.get('user', 'alice')!.tokens).toBe(130);
  });

  it('同一来源但金额不同：拒绝入账，不假装发放成功', async () => {
    const alice = await account('alice');
    const { appendLedger } = await import('../src/tokens.ts');
    const at = clock.toISOString();
    appendLedger(server.store, { handle: 'alice', delta: 13, reason: 'checkin', onceKey: 'checkin:2026-11-15', at });
    expect(() => appendLedger(server.store, { handle: 'alice', delta: 11, reason: 'checkin', onceKey: 'checkin:2026-11-15', at }))
      .toThrowError(/拒绝重复入账/);
    expect(server.db.prepare("SELECT delta FROM token_ledger WHERE handle = 'alice' AND onceKey = 'checkin:2026-11-15'").get())
      .toEqual({ delta: 13 });
  });

  it('同一个请求编号换了文章也算冲突，不能拿旧单假装送到了新文章', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    const first = await publishedPost(bob, '第一篇');
    const second = await publishedPost(bob, '第二篇');
    expect((await alice.redeem('flower', first, 'same-key-0001')).status).toBe(200);
    const conflict = await alice.redeem('flower', second, 'same-key-0001');
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
    // 第二篇确实没有收到花。
    expect(server.db.prepare("SELECT count(*) AS c FROM redemptions WHERE targetId = ?").get(second)).toEqual({ c: 0 });
  });

  it('导出落库只存摘要，正文只在响应里给一次', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    await publishedPost(alice, '会被导出的文章');
    const exported = await alice.redeem('export');
    const body = await exported.json() as RedeemTokensResponse;
    expect((body.order.payload as { posts: Array<{ title: string; status: string }> }).posts[0])
      .toMatchObject({ title: '会被导出的文章', status: 'approved' });

    // 库里只有摘要：兑换单是长期保留的审计记录，把整份内容抄进去等于再存一份
    // 用户内容（还包含已删评论的墓碑）。
    const stored = server.db.prepare("SELECT payload FROM redemptions WHERE handle = 'alice' AND itemKey = 'export'").get() as { payload: string };
    expect(JSON.parse(stored.payload)).toMatchObject({ postCount: 1, commentCount: 0, feedbackCount: 0 });
    expect(stored.payload).not.toContain('会被导出的文章');
  });

  it('重启时会自动给老库补期初流水（不靠人工调函数）', async () => {
    const { openDatabase } = await import('../src/node-app.ts');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'zhidedeng-legacy-'));
    const file = join(dir, 'legacy.db');
    try {
      // 造一个「账本上线前」的库：只有 user 行里的 tokens，没有流水。
      const legacy = openDatabase(file);
      legacy.prepare("INSERT INTO entities (kind, id, data) VALUES ('user', 'old-timer', ?)")
        .run(JSON.stringify({ handle: 'old-timer', nickname: '老用户', avatar: '', bio: '', tokens: 375 }));
      legacy.close();

      // 重新打开 = 服务重启：迁移必须自己跑起来，而不是等谁手动调一下。
      const reopened = openDatabase(file);
      expect(reopened.prepare("SELECT delta, balanceAfter FROM token_ledger WHERE handle = 'old-timer'").get())
        .toEqual({ delta: 375, balanceAfter: 375 });
      // 再开一次不会翻倍。
      reopened.close();
      const again = openDatabase(file);
      expect(again.prepare("SELECT count(*) AS c FROM token_ledger WHERE handle = 'old-timer'").get()).toEqual({ c: 1 });
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('老库迁移：user.tokens 里已有的余额补成账本首条流水', async () => {
    // 账本上线前的库只有 user 行里的 tokens。不补这一条，升级后余额会变成 0，
    // 第一次签到还会把缓存写成「0 + 奖励」，看着像凭空被清空。
    const { seedTokenLedger } = await import('../src/tokens.ts');
    server.store.put('user', 'legacy', { handle: 'legacy', nickname: '老用户', avatar: '', bio: '', tokens: 307 });
    // 演示账号（seed 出来的）也带 tokens，所以这里可能补不止一条；只关心 legacy。
    expect(seedTokenLedger(server.store, clock).seeded).toBeGreaterThanOrEqual(1);
    expect(server.db.prepare("SELECT delta, balanceAfter, reason FROM token_ledger WHERE handle = 'legacy'").get())
      .toEqual({ delta: 307, balanceAfter: 307, reason: 'admin_grant' });
    // 幂等：再跑一次什么都不做（否则每次重启余额翻倍）。
    expect(seedTokenLedger(server.store, clock).seeded).toBe(0);
    expect(server.db.prepare("SELECT count(*) AS c FROM token_ledger WHERE handle = 'legacy'").get()).toEqual({ c: 1 });
    // 已经有流水的账号（注册用户）不会被重复补。
    await account('alice');
    expect(seedTokenLedger(server.store, clock).seeded).toBe(0);
  });

  it('缓存与账本不一致时把差额补进流水：用户看到的余额不会被静默改小', async () => {
    await account('alice');
    const { balanceOf, seedTokenLedger } = await import('../src/tokens.ts');
    const user = server.store.get('user', 'alice')!;
    const ledger = balanceOf(server.store, 'alice');

    // 回滚到旧版本期间余额只写进 user.tokens、不写账本：两个方向都要能对账。
    // ① 缓存比账本多（旧版本发过奖励）：补一条入账，用户的余额不被抹掉。
    server.store.put('user', 'alice', { ...user, tokens: ledger + 37 });
    expect(seedTokenLedger(server.store, clock).reconciled).toBe(1);
    expect(balanceOf(server.store, 'alice')).toBe(ledger + 37);
    const granted = server.db.prepare('SELECT delta, balanceAfter, reason, memo FROM token_ledger WHERE handle = ? ORDER BY rowid DESC LIMIT 1').get('alice') as { delta: number; balanceAfter: number; reason: string; memo: string };
    expect(granted).toMatchObject({ delta: 37, balanceAfter: ledger + 37, reason: 'admin_grant' });
    expect(granted.memo).toContain('启动对账');

    // ② 缓存比账本少（旧版本扣过费）：差额记一笔扣回，而不是留着对不上。
    server.store.put('user', 'alice', { ...user, tokens: ledger - 12 });
    expect(seedTokenLedger(server.store, clock).reconciled).toBe(1);
    const deducted = server.db.prepare('SELECT delta, reason FROM token_ledger WHERE handle = ? ORDER BY rowid DESC LIMIT 1').get('alice') as { delta: number; reason: string };
    expect(deducted).toMatchObject({ delta: -49, reason: 'admin_deduct' });
    expect(balanceOf(server.store, 'alice')).toBe(ledger - 12);
    // 流水是唯一可对账的地方：静默改缓存等于让差额无迹可查。
    expect(server.store.get('user', 'alice')?.tokens).toBe(ledger - 12);
  });

  it('收花上限不跨作者串账：另一位作者照常能收到', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    const carol = await account('carol');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 5000 WHERE handle = 'alice'").run();
    const bobPost = await publishedPost(bob, 'bob 的文章');
    const carolPost = await publishedPost(carol, 'carol 的文章');
    expect((await alice.redeem('flower', bobPost)).status).toBe(200);
    // bob 收到一朵不影响 carol 的额度。
    expect((await alice.redeem('flower', carolPost)).status).toBe(200);
    expect(server.db.prepare("SELECT count(*) AS c FROM redemptions WHERE itemKey = 'flower'").get()).toEqual({ c: 2 });
  });

  it('导出重放不扣钱，并且给的是重新生成的内容而不是摘要', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    await publishedPost(alice, '重放也要看得到');
    const first = await alice.redeem('export', undefined, 'export-replay-01');
    const firstBody = await first.json() as RedeemTokensResponse;
    const balanceAfterFirst = firstBody.balance;

    // 期间又写了一篇：重放拿到的应该是「现在」的全量，不是上次那份摘要。
    await publishedPost(alice, '后来又写了一篇');
    const replay = await alice.redeem('export', undefined, 'export-replay-01');
    expect(replay.status).toBe(200);
    const replayBody = await replay.json() as RedeemTokensResponse;
    expect(replayBody.balance).toBe(balanceAfterFirst);
    const payload = replayBody.order.payload as { posts: Array<{ title: string }> };
    expect(payload.posts.map(post => post.title)).toContain('后来又写了一篇');
    expect(server.db.prepare("SELECT count(*) AS c FROM redemptions WHERE handle = 'alice' AND itemKey = 'export'").get()).toEqual({ c: 1 });
  });

  it('补签不带目标、重放同一个请求编号：返回原单而不是「串号冲突」', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    const key = (offset: number) => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(clock.getTime() - offset * 86_400_000));
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', key(2), 13, 3);
    const first = await alice.redeem('makeup', undefined, 'makeup-replay-01');
    expect(first.status).toBe(200);
    const replay = await alice.redeem('makeup', undefined, 'makeup-replay-01');
    // 不带 targetId 时归一成「昨天」再比幂等键，否则重放会被判成串号。
    expect(replay.status).toBe(200);
    expect((await replay.json() as RedeemTokensResponse).order.id).toBe((await first.json() as RedeemTokensResponse).order.id);
    expect(server.db.prepare("SELECT count(*) AS c FROM redemptions WHERE handle = 'alice' AND itemKey = 'makeup'").get()).toEqual({ c: 1 });
  });

  it('花通知不露登录名：发送者注销后只显示「已注销用户」', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    const id = await publishedPost(bob, '被送花的文章');
    expect((await alice.redeem('flower', id)).status).toBe(200);
    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    const notices = await (await bob.call('GET', '/api/me/notifications?pageSize=20')).json() as
      { items: Array<{ title: string }> };
    const flower = notices.items.find(item => item.title.includes('送了一朵花'));
    expect(flower?.title).toContain('已注销用户');
    expect(flower?.title).not.toContain('alice');
  });

  it('买过徽章后注销再恢复：权益按兑换单重建，不用再花 240', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    clock = new Date(clock.getTime() + 4 * 86_400_000);
    expect((await alice.redeem('badge')).status).toBe(200);
    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    expect(server.db.prepare("SELECT count(*) AS c FROM entitlements WHERE handle = 'alice'").get()).toEqual({ c: 0 });

    expect((await server.app.request('/api/admin/accounts/alice/restore', { method: 'POST', headers: bearer })).status).toBe(200);
    // 注销时清了权益，恢复必须按包单重建：不然 240 Token 买的东西凭空消失，
    // 而当月兑换记录还在，重买会先撞月配额（永久失去且当月自愈不了）。
    expect(server.db.prepare("SELECT key FROM entitlements WHERE handle = 'alice'").get()).toEqual({ key: 'supporter' });
  });

  it('注销后恢复：当天已签到不会被显示成「没签到」', async () => {
    const alice = await account('alice');
    await alice.call('POST', '/api/me/checkin', {});
    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    await server.app.request('/api/admin/accounts/alice/restore', { method: 'POST', headers: bearer });
    const login = await server.app.request('/api/auth/login', {
      method: 'POST', headers: json, body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    const me = await (await server.app.request('/api/me', { headers: { cookie } })).json() as
      { checkedInToday: boolean; streak: number };
    // 注销删了 checkins 行、账本留着：只看 checkins 会让签到按钮整天亮着，
    // 点一次失败一次。
    expect(me.checkedInToday).toBe(true);
  });

  it('注销后恢复：连续天数从账本还原', async () => {
    // 回归：getMe 读 checkins 最后一行；注销会删 checkins 行而账本留着，
    // 恢复账号后连续天数恒 0（实打实签过很多天的人看到「连续 0 天」）。
    const alice = await account('alice');
    server.db.prepare("INSERT INTO token_ledger (id, handle, delta, balanceAfter, reason, memo, onceKey, at) VALUES ('l-mk-1','alice',10,1010,'checkin','昨天','checkin:2026-11-14','2026-11-14T02:00:00.000Z')").run();
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', '2026-11-14', 10, 1);

    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    await server.app.request('/api/admin/accounts/alice/restore', { method: 'POST', headers: bearer });
    const login = await server.app.request('/api/auth/login', {
      method: 'POST', headers: json, body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    const me = await (await server.app.request('/api/me', { headers: { cookie } })).json() as { streak: number };
    expect(me.streak).toBe(1);
  });

  it('注销后恢复：补签卡的锚点从账本还原，不再误判「连续断了」', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    // 前天签过、昨天漏了：账本留着这条，checkins 行会被注销删掉。
    server.db.prepare("INSERT INTO token_ledger (id, handle, delta, balanceAfter, reason, memo, onceKey, at) VALUES ('l-mk-2','alice',10,1010,'checkin','前天','checkin:2026-11-13','2026-11-13T02:00:00.000Z')").run();
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', '2026-11-13', 10, 1);

    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    await server.app.request('/api/admin/accounts/alice/restore', { method: 'POST', headers: bearer });
    const login = await server.app.request('/api/auth/login', {
      method: 'POST', headers: json, body: JSON.stringify({ username: 'alice', password: PASSWORD }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    const redeem = await server.app.request('/api/me/tokens/redeem', {
      method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ itemKey: 'makeup', idempotencyKey: 'makeup-restored-1' }),
    });
    expect(redeem.status).toBe(200);
    const row = server.db.prepare("SELECT streak FROM checkins WHERE userHandle='alice' AND date='2026-11-14'").get() as { streak: number };
    expect(row.streak).toBe(2);
  });

  it('给作者下架文章送的花不出现在通知里，恢复后才出现', async () => {
    const alice = await account('alice');
    const bob = await account('bob');
    const id = await publishedPost(bob, '会下架的文章');
    expect((await alice.redeem('flower', id)).status).toBe(200);
    server.store.markRemoved('post', id, clock.toISOString());
    const hidden = await (await bob.call('GET', '/api/me/notifications?pageSize=20')).json() as
      { items: Array<{ title: string }> };
    // 下架后通知消失：否则点进去就是 404。
    expect(hidden.items.some(item => item.title.includes('送了一朵花'))).toBe(false);
    server.store.restore('post', id);
    const back = await (await bob.call('GET', '/api/me/notifications?pageSize=20')).json() as
      { items: Array<{ title: string }> };
    expect(back.items.some(item => item.title.includes('送了一朵花'))).toBe(true);

    // 改判未通过（没有下架）也要消失：判据是「文章此刻能不能点开」，不是「有没有下架」。
    expect((await server.app.request(`/api/admin/posts/${id}/review`, {
      method: 'POST', headers: bearer, body: JSON.stringify({ status: 'rejected', reason: '内容不合规' }),
    })).status).toBe(200);
    const rejected = await (await bob.call('GET', '/api/me/notifications?pageSize=20')).json() as
      { items: Array<{ title: string }> };
    expect(rejected.items.some(item => item.title.includes('送了一朵花'))).toBe(false);
  });

  it('未登录拿不到余额也兑换不了', async () => {
    expect((await server.app.request('/api/me/tokens')).status).toBe(401);
    expect((await server.app.request('/api/me/tokens/ledger')).status).toBe(401);
    const redeem = await server.app.request('/api/me/tokens/redeem', {
      method: 'POST', headers: json, body: JSON.stringify({ itemKey: 'export', idempotencyKey: 'anon-key-0001' }),
    });
    expect(redeem.status).toBe(401);
  });

  it('不存在的兑换项直接拒绝', async () => {
    const alice = await account('alice');
    const response = await alice.redeem('rank-boost');
    expect(response.status).toBe(400);
  });

  it('今天已经签到过也能补昨天，并把今天的连续天数接上', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    // 前天签过（streak 8），昨天漏了，今天签到时 streak 只能从 1 开始。
    const day = (offset: number) => new Date(clock.getTime() - offset * 86_400_000);
    const key = (offset: number) => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(day(offset));
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', key(2), 13, 8);
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', key(0), 11, 1);

    const filled = await alice.redeem('makeup', key(1));
    expect(filled.status).toBe(200);
    const rows = server.db.prepare('SELECT date, tokensAwarded, streak FROM checkins WHERE userHandle = ? ORDER BY date').all('alice') as
      Array<{ date: string; tokensAwarded: number; streak: number }>;
    // 昨天补在中间，今天从 1 接成 10（8 + 昨天 + 今天）。
    expect(rows.map(row => row.streak)).toEqual([8, 9, 10]);
    // 补的那天不发币。
    expect(rows.find(row => row.date === key(1))?.tokensAwarded).toBe(0);
  });

  it('今天的连续天数不是 1 时不去动它（不制造脏数据）', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    const key = (offset: number) => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(clock.getTime() - offset * 86_400_000));
    // 前天连续 8，今天记的是 4（历史遗留/手工修过）。
    // 宽松条件（today <= anchor + 2，即 4 <= 10）会把今天强行改成 10，
    // 凭空造出一条 8/9/10 的假记录；严格条件只认「今天从 1 重新开始」。
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', key(2), 13, 8);
    server.db.prepare('INSERT INTO checkins (userHandle,date,tokensAwarded,streak) VALUES (?,?,?,?)').run('alice', key(0), 11, 4);
    expect((await alice.redeem('makeup', key(1))).status).toBe(200);
    const today = server.db.prepare('SELECT streak FROM checkins WHERE userHandle = ? AND date = ?').get('alice', key(0)) as { streak: number };
    expect(today.streak).toBe(4);
  });

  it('注销后徽章被清掉，同名重注册也继承不到 Token', async () => {
    const alice = await account('alice');
    server.db.prepare("UPDATE token_ledger SET balanceAfter = 1000 WHERE handle = 'alice'").run();
    clock = new Date(clock.getTime() + 4 * 86_400_000);
    expect((await alice.redeem('badge')).status).toBe(200);
    const balanceBefore = (await shop(alice)).balance;
    expect(balanceBefore).toBeGreaterThan(700);

    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    // 徽章是挂主页的装饰，账号没了不该还占着一枚。
    expect(server.db.prepare("SELECT count(*) AS c FROM entitlements WHERE handle = 'alice'").get()).toEqual({ c: 0 });
    // 账本留着（审计记录），但没人能登进去看；同名也注册不回来。
    const again = await server.app.request('/api/auth/register', {
      method: 'POST', headers: json, body: JSON.stringify({ username: 'alice', password: PASSWORD, nickname: 'alice' }),
    });
    expect(again.status).toBe(409);
    // 换一个用户名注册：余额从自己的流水算，不会继承前一个人的。
    const bob = await account('bobby');
    expect((await shop(bob)).balance).toBe(120);
    expect((await shop(bob)).entitlements).toEqual([]);
  });

  it('管理员可以直接加减 Token，流水里留下理由', async () => {
    const alice = await account('alice');
    const granted = await server.app.request('/api/admin/accounts/alice/tokens', {
      method: 'POST', headers: bearer, body: JSON.stringify({ delta: 200, memo: '补偿上次抽奖' }),
    });
    expect(granted.status).toBe(200);
    expect((await shop(alice)).balance).toBe(320);
    expect(await ledger(alice)).toContainEqual(expect.objectContaining({ delta: 200, reason: 'admin_grant', memo: '补偿上次抽奖' }));

    const deducted = await server.app.request('/api/admin/accounts/alice/tokens', {
      method: 'POST', headers: bearer, body: JSON.stringify({ delta: -1000, memo: '扣回' }),
    });
    // 不能扣成负数：余额是余额，不是信用额度。
    expect(deducted.status).toBe(409);
    expect((await shop(alice)).balance).toBe(320);

    // 没有理由不许改：流水就是审计日志，一条没有理由的负数让人无从解释。
    const noMemo = await server.app.request('/api/admin/accounts/alice/tokens', {
      method: 'POST', headers: bearer, body: JSON.stringify({ delta: 10 }),
    });
    expect(noMemo.status).toBe(400);
  });
});
