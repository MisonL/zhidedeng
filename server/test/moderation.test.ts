import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Comment, CurrentUser, GetMyFavoritesResponse, GetPostsResponse, GetRankingsResponse, Post, SearchResponse, StationDetail } from '@zhidedeng/shared';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureCommentColumns } from '../src/database.ts';
import { createApp, openStore } from '../src/node-app.ts';

/** 测试口令用常量：username/password 相邻字面量会被 GitGuardian 当成硬编码凭据（已误报三次）。 */
const PASSWORD = 'correct-horse-battery';

const json = { 'content-type': 'application/json' };
const TOKEN = 'admin-token-for-tests-0123456789abcdef';
const bearer = { ...json, authorization: `Bearer ${TOKEN}` };

let clock: Date;
let server: ReturnType<typeof createApp>;
beforeEach(() => {
  clock = new Date('2026-11-06T01:00:00Z');
  server = createApp({ dbPath: ':memory:', now: () => clock, syncToken: TOKEN });
});
afterEach(() => server.db.close());

async function account(username: string) {
  const registered = await server.app.request('/api/auth/register', { method: 'POST', headers: json, body: JSON.stringify({ username, password: PASSWORD }) });
  expect(registered.status).toBe(200);
  const headers = { ...json, cookie: registered.headers.get('set-cookie')!.split(';')[0] };
  return {
    call: (method: string, path: string, body?: unknown) => server.app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    get: async <T,>(path: string) => await (await server.app.request(path, { headers })).json() as T,
  };
}

const anonymous = {
  call: (method: string, path: string, body?: unknown) => server.app.request(path, { method, headers: json, body: body === undefined ? undefined : JSON.stringify(body) }),
  get: async <T,>(path: string) => await (await server.app.request(path)).json() as T,
};

const admin = (path: string, body?: unknown, method = 'POST') => server.app.request(path, { method, headers: bearer, body: body === undefined ? undefined : JSON.stringify(body) });

const newPost = (title: string, extra: object = {}) => ({ kind: 'community', title, summary: `${title}摘要`, body: `${title}正文`, stationSlug: 'whale-demo', modelSlug: 'gpt-4-1', ...extra });

async function submit(author: Awaited<ReturnType<typeof account>>, title: string) {
  const response = await author.call('POST', '/api/posts', newPost(title));
  expect(response.status).toBe(200);
  return await response.json() as Post;
}

describe('投稿审核', () => {
  it('新投稿是 pending，作者在我的分享里看得到，详情也能看', async () => {
    const a = await account('alice');
    const post = await submit(a, '待审帖');
    expect(post.status).toBe('pending');
    const mine = await a.get<GetPostsResponse>('/api/me/posts');
    expect(mine.items.map(p => [p.id, p.status])).toEqual([[post.id, 'pending']]);
    expect((await a.call('GET', `/api/posts/${post.id}`)).status).toBe(200);
    expect((await a.get<CurrentUser>('/api/me')).shareCount).toBe(1);
  });

  it('种子和群友提交视为 approved', async () => {
    expect((await anonymous.get<Post>('/api/posts/post-1')).status).toBe('approved');
    const { items } = await anonymous.get<GetPostsResponse>('/api/posts?pageSize=50');
    // every 对空数组恒为真——没有条目时这个断言等于什么都没测。
    expect(items.length).toBeGreaterThan(0);
    expect(items.every(p => p.status === 'approved')).toBe(true);
  });

  it('他人的 pending 内容在任何读接口都不泄露', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await submit(a, '秘密待审帖');
    const before = await anonymous.get<GetPostsResponse>('/api/posts?pageSize=50');
    const expertBefore = await anonymous.get<GetRankingsResponse>('/api/rankings?tab=expert&pageSize=50');

    for (const reader of [b, anonymous]) {
      expect((await reader.call('GET', `/api/posts/${post.id}`)).status).toBe(404);
      expect((await reader.call('GET', `/api/comments?targetType=post&targetId=${post.id}`)).status).toBe(404);
      for (const path of [
        '/api/posts?pageSize=50', '/api/posts?sort=hot&pageSize=50', '/api/posts?kind=community&pageSize=50',
        '/api/posts?station=whale-demo&pageSize=50', '/api/posts?model=gpt-4-1&pageSize=50', '/api/posts?vendor=openai&pageSize=50',
        `/api/posts?q=${encodeURIComponent('秘密待审帖')}`, `/api/search?q=${encodeURIComponent('秘密待审帖')}`,
        '/api/rankings?tab=community&pageSize=50', '/api/rankings?tab=expert&pageSize=50',
      ]) {
        const text = JSON.stringify(await reader.get(path));
        expect(text, path).not.toContain('秘密待审帖');
        expect(text, path).not.toContain(post.id);
      }
    }
    expect((await anonymous.get<GetPostsResponse>('/api/posts?pageSize=50')).total).toBe(before.total);
    expect(await anonymous.get<GetRankingsResponse>('/api/rankings?tab=expert&pageSize=50')).toEqual(expertBefore);
    const searched = await b.get<SearchResponse>(`/api/search?q=${encodeURIComponent('秘密待审帖')}`);
    expect(searched.posts).toEqual([]);
  });

  it('作者自己的公开列表、搜索和榜单里也不出现 pending，只在我的分享里', async () => {
    const a = await account('alice');
    await submit(a, '秘密待审帖');
    for (const path of ['/api/posts?pageSize=50', `/api/search?q=${encodeURIComponent('秘密待审帖')}`, '/api/rankings?tab=community&pageSize=50']) {
      expect(JSON.stringify(await a.get(path)), path).not.toContain('秘密待审帖');
    }
  });

  it('他人不能对 pending 投票、收藏、评论', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await submit(a, '待审帖');
    const target = { targetType: 'post', targetId: post.id };
    expect((await b.call('PUT', '/api/votes', { ...target, value: 'up' })).status).toBe(404);
    expect((await b.call('PUT', '/api/favorites', { ...target, favorited: true })).status).toBe(404);
    expect((await b.call('POST', '/api/comments', { ...target, content: '越权' })).status).toBe(404);
  });

  it('通过后对所有人公开，榜单和搜索都有', async () => {
    const a = await account('alice');
    const post = await submit(a, '已通过的帖子');
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' })).status).toBe(200);
    expect(await anonymous.get<Post>(`/api/posts/${post.id}`)).toMatchObject({ status: 'approved', author: { handle: 'alice' }, source: 'user' });
    expect((await anonymous.get<GetPostsResponse>(`/api/posts?q=${encodeURIComponent('已通过的帖子')}`)).total).toBe(1);
    const expert = await anonymous.get<GetRankingsResponse>('/api/rankings?tab=expert&pageSize=50');
    expect(JSON.stringify(expert)).toContain('alice');
  });

  it('拒绝后只有作者可见，我的分享标 rejected', async () => {
    const a = await account('alice');
    const post = await submit(a, '被拒帖');
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'rejected', reason: '缺少站点信息' })).status).toBe(200);
    expect((await anonymous.call('GET', `/api/posts/${post.id}`)).status).toBe(404);
    expect((await a.get<GetPostsResponse>('/api/me/posts')).items[0].status).toBe('rejected');
  });

  it('撤下已公开的帖子后，别人的收藏列表不崩也不计数', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await submit(a, '会被撤下的帖子');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    await b.call('PUT', '/api/favorites', { targetType: 'post', targetId: post.id, favorited: true });
    expect((await b.get<CurrentUser>('/api/me')).favoriteCount).toBe(1);
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'rejected', reason: '缺少站点信息' });
    const favorites = await b.call('GET', '/api/me/favorites');
    expect(favorites.status).toBe(200);
    expect((await favorites.json() as GetMyFavoritesResponse).total).toBe(0);
    expect((await b.get<CurrentUser>('/api/me')).favoriteCount).toBe(0);
  });

  it('管理接口能列出待审投稿', async () => {
    const a = await account('alice');
    const post = await submit(a, '待审帖');
    const response = await admin('/api/admin/posts?status=pending', undefined, 'GET');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: [{ id: post.id, title: '待审帖', authorHandle: 'alice', status: 'pending' }] });
  });
});

describe('评论', () => {
  it('登录后发布即公开，别的账号和匿名都看得到，可以互相回复', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const target = { targetType: 'post', targetId: 'post-1' };
    const comment = await (await a.call('POST', '/api/comments', { ...target, content: 'A 的评论' })).json() as Comment;
    const reply = await b.call('POST', '/api/comments', { ...target, parentId: comment.id, content: 'B 回复 A' });
    expect(reply.status).toBe(200);
    const list = await anonymous.get<{ items: Comment[] }>('/api/comments?targetType=post&targetId=post-1');
    const found = list.items.find(c => c.id === comment.id)!;
    expect(found.author.handle).toBe('alice');
    expect(found.replies.map(r => r.content)).toEqual(['B 回复 A']);
  });

  it('每账号每分钟最多 5 条，超过返回 429，下一分钟恢复，不影响别的账号', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const send = (who: typeof a) => who.call('POST', '/api/comments', { targetType: 'post', targetId: 'post-1', content: '刷屏' });
    for (let index = 0; index < 5; index++) expect((await send(a)).status).toBe(200);
    const limited = await send(a);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect((await send(b)).status).toBe(200);
    clock = new Date(clock.getTime() + 61_000);
    expect((await send(a)).status).toBe(200);
  });

  it('管理接口隐藏评论后：列表、计数都没有，回复随之消失，不能再回复；可以恢复', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const target = { targetType: 'station', targetId: 'whale-demo' };
    const before = (await anonymous.get<StationDetail>('/api/stations/whale-demo')).commentCount;
    const comment = await (await a.call('POST', '/api/comments', { ...target, content: '违规内容' })).json() as Comment;
    await b.call('POST', '/api/comments', { ...target, parentId: comment.id, content: '回复违规内容' });
    expect((await anonymous.get<StationDetail>('/api/stations/whale-demo')).commentCount).toBe(before + 2);

    expect((await admin(`/api/admin/comments/${comment.id}/hide`, { hidden: true })).status).toBe(200);

    const text = JSON.stringify(await anonymous.get('/api/comments?targetType=station&targetId=whale-demo'));
    expect(text).not.toContain('违规内容');
    expect((await anonymous.get<StationDetail>('/api/stations/whale-demo')).commentCount).toBe(before);
    expect((await b.call('POST', '/api/comments', { ...target, parentId: comment.id, content: '再回复' })).status).toBe(400);

    expect((await admin(`/api/admin/comments/${comment.id}/hide`, { hidden: false })).status).toBe(200);
    expect(JSON.stringify(await anonymous.get('/api/comments?targetType=station&targetId=whale-demo'))).toContain('违规内容');
  });

  it('隐藏回复只影响那条回复', async () => {
    const a = await account('alice');
    const target = { targetType: 'station', targetId: 'whale-demo' };
    const comment = await (await a.call('POST', '/api/comments', { ...target, content: '主评论' })).json() as Comment;
    const reply = await (await a.call('POST', '/api/comments', { ...target, parentId: comment.id, content: '违规回复' })).json() as Comment;
    await admin(`/api/admin/comments/${reply.id}/hide`, { hidden: true });
    const text = JSON.stringify(await anonymous.get('/api/comments?targetType=station&targetId=whale-demo'));
    expect(text).toContain('主评论');
    expect(text).not.toContain('违规回复');
  });
});

describe('管理接口鉴权', () => {
  const routes: [string, string, unknown][] = [
    ['POST', '/api/admin/import', { stations: [], posts: [] }],
    ['GET', '/api/admin/posts?status=pending', undefined],
    ['POST', '/api/admin/posts/post-1/review', { status: 'rejected', reason: '测试拒绝' }],
    ['POST', '/api/admin/comments/x/hide', { hidden: true }],
  ];

  it.each(routes)('%s %s：无 token 401，错 token 403，普通登录用户也不行', async (method, path, body) => {
    const send = (headers: Record<string, string>) => server.app.request(path, { method, headers: { ...json, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    expect((await send({})).status).toBe(401);
    expect((await send({ authorization: 'Bearer wrong' })).status).toBe(403);
    const a = await account('alice');
    expect((await a.call(method, path, body)).status).toBe(401);
    expect((await anonymous.get<Post>('/api/posts/post-1')).status).toBe('approved');
  });

  it('未配置 SYNC_TOKEN 时一律拒绝', async () => {
    const closed = createApp({ dbPath: ':memory:', syncToken: '' });
    try {
      const response = await closed.app.request('/api/admin/import', { method: 'POST', headers: bearer, body: '{"stations":[],"posts":[]}' });
      expect(response.status).toBe(403);
    } finally {
      closed.db.close();
    }
  });

  it('审核不存在的对象返回 404，非法状态返回 400', async () => {
    expect((await admin('/api/admin/posts/missing/review', { status: 'approved' })).status).toBe(404);
    expect((await admin('/api/admin/comments/missing/hide', { hidden: true })).status).toBe(404);
    expect((await admin('/api/admin/posts/post-1/review', { status: 'whatever' })).status).toBe(400);
  });

  it('普通写路径不能写入站点数据', async () => {
    const a = await account('alice');
    const before = (await anonymous.get<GetPostsResponse>('/api/posts?pageSize=50')).total;
    await a.call('POST', '/api/posts', newPost('普通投稿'));
    expect((await anonymous.get<GetPostsResponse>('/api/posts?pageSize=50')).total).toBe(before);
    expect((await anonymous.call('GET', '/api/stations/sub-a-com')).status).toBe(404);
  });
});

describe('送花与举报状态回显', () => {
  it('送过花、报过举报之后刷新详情，状态不再回到「未操作」', async () => {
    // 原来这两个状态只活在按钮组件的 useState 里：刷新页面又变回
    // 「送一朵花（5 Token）」和「举报」，用户再点一次才被 409 告知已经做过。
    const alice = await account('alice');
    const bob = await account('bob');
    const created = await alice.call('POST', '/api/posts', { kind: 'community', title: '送花测试', summary: 's', body: 'b' });
    const id = ((await created.json()) as { id: string }).id;
    await server.app.request(`/api/admin/posts/${id}/review`, {
      method: 'POST', headers: bearer, body: JSON.stringify({ status: 'approved' }),
    });
    // bob 签到攒够 5 Token，再给 alice 的文章送花。
    await bob.call('POST', '/api/me/checkin');
    const sent = await bob.call('POST', '/api/me/tokens/redeem', { itemKey: 'flower', targetId: id, idempotencyKey: 'flower-state-1' });
    expect(sent.status).toBe(200);

    const detail = await (await bob.call('GET', `/api/posts/${id}`)).json() as
      { viewerHasFlowered: boolean; flowerCount: number; viewerReportStatus: string | null };
    expect(detail).toMatchObject({ viewerHasFlowered: true, flowerCount: 1, viewerReportStatus: null });

    // 另一篇没送过的文章仍然是 false，别把状态串到别的对象上。
    const second = await alice.call('POST', '/api/posts', { kind: 'community', title: '没送花的', summary: 's', body: 'b' });
    const secondId = ((await second.json()) as { id: string }).id;
    await server.app.request(`/api/admin/posts/${secondId}/review`, {
      method: 'POST', headers: bearer, body: JSON.stringify({ status: 'approved' }),
    });
    const other = await (await bob.call('GET', `/api/posts/${secondId}`)).json() as { viewerHasFlowered: boolean };
    expect(other.viewerHasFlowered).toBe(false);

    // 举报之后状态跟着 DTO 走。
    await bob.call('POST', '/api/reports', { targetType: 'post', targetId: id, reason: '内容不实或夸大' });
    const after = await (await bob.call('GET', `/api/posts/${id}`)).json() as { viewerReportStatus: string | null };
    expect(after.viewerReportStatus).toBe('open');
    // 未登录读者看不到「我的」状态。
    const anonymousDetail = await (await server.app.request(`/api/posts/${id}`)).json() as
      { viewerHasFlowered?: boolean; viewerReportStatus?: string | null };
    expect(anonymousDetail.viewerHasFlowered).toBe(false);
    expect(anonymousDetail.viewerReportStatus).toBeNull();
  });
});

describe('管理动作审计', () => {
  it('单条提交审核、模型增删改、建/吊销邀请码、站点恢复、举报处置都落审计', async () => {
    // 原来只有批量审核和文章审核有记录：漏审、误拒、误删模型之后查不出是谁做的。
    const store = openStore(server.db);
    const vendor = store.all('vendor')[0]!.slug;
    const origin = { ...bearer, 'x-operator': encodeURIComponent('值班-小李') };
    const call = (path: string, body?: unknown, method = 'POST') =>
      server.app.request(path, { method, headers: origin, body: body === undefined ? undefined : JSON.stringify(body) });

    // 单条提交审核。
    const enqueued = await call('/api/admin/submissions', {
      kind: 'model', channel: 'web', originKey: 'audit-model',
      payload: { slug: 'audit-model', vendor, name: '审计模型', description: '说明' },
    });
    const submissionId = ((await enqueued.json()) as { submission: { id: string } }).submission.id;
    expect((await call(`/api/admin/submissions/${submissionId}/review`, { status: 'approved' })).status).toBe(200);
    // 模型增改删。
    expect((await call('/api/admin/models', { slug: 'audit-model-2', vendor, name: '第二个', description: '说明' })).status).toBe(200);
    expect((await call('/api/admin/models/audit-model-2', { vendor, name: '改名', description: '说明' }, 'PATCH')).status).toBe(200);
    expect((await call('/api/admin/models/audit-model-2', { confirm: true }, 'DELETE')).status).toBe(200);
    // 邀请码：明文绝不能进审计。
    const created = await call('/api/admin/invite-codes', { note: '审计用例', maxUses: 3 });
    const invite = await created.json() as { code: string; inviteCode: { id: string } };
    expect((await call(`/api/admin/invite-codes/${invite.inviteCode.id}/revoke`)).status).toBe(200);
    // 站点恢复：先把它下架，恢复才有意义（在线时接口回 409 ALREADY_ONLINE）。
    store.markRemoved('station', 'whale-demo', clock.toISOString());
    expect((await call('/api/admin/stations/whale-demo/restore')).status).toBe(200);
    // 新建厂商。
    expect((await call('/api/admin/vendors', { slug: 'audit-vendor', name: '审计厂商' })).status).toBe(200);
    // 举报处置：不能依赖种子里碰巧有举报——没有就整段跳过，等于这条审计没人验。
    // 自己在用例里造一条：先发一篇社区文章、过审，再由另一个账号举报。
    const author = await account('auditwriter');
    const reporter = await account('auditreport');
    const drafted = await author.call('POST', '/api/posts', { kind: 'community', title: '被举报的', summary: 's', body: 'b' });
    const postId = ((await drafted.json()) as { id: string }).id;
    expect((await call(`/api/admin/posts/${postId}/review`, { status: 'approved' })).status).toBe(200);
    expect((await reporter.call('POST', '/api/reports', { targetType: 'post', targetId: postId, reason: '内容不实或夸大' })).status).toBe(200);
    const report = store.db.prepare('SELECT id FROM reports ORDER BY createdAt DESC LIMIT 1').get() as { id: string };
    expect((await call(`/api/admin/reports/${report.id}/resolve`, { status: 'resolved' })).status).toBe(200);

    const audit = await (await server.app.request('/api/admin/audit?pageSize=100', { headers: bearer })).json() as
      { items: Array<{ action: string; target: string; detail: unknown }> };
    const actions = audit.items.map(item => item.action);
    for (const expected of [
      'submission.review', 'model.create', 'model.update', 'model.delete',
      'vendor.create', 'invite.create', 'invite.revoke', 'station.restore', 'report.resolve',
    ]) {
      expect(actions, `缺少审计动作 ${expected}`).toContain(expected);
    }
    // 邀请码明文不能出现在任何一条 detail 里。
    expect(JSON.stringify(audit.items)).not.toContain(invite.code);
    // 反过来要断言 detail 真带了前缀和额度：字段名写错时 JSON.stringify 会静默丢键，
    // 只断言「明文不在」是抓不到的。
    const inviteDetail = audit.items.find(item => item.action === 'invite.create')?.detail as { prefix?: string; maxUses?: number };
    expect(inviteDetail.prefix).toBe(invite.code.slice(0, 10) + '\u2026');
    expect(inviteDetail.maxUses).toBe(3);
    // 删模型前抄下的身份也在。
    const deleted = audit.items.find(item => item.action === 'model.delete')?.detail as { vendor?: string; name?: string };
    expect(deleted.vendor).toBe(vendor);
    expect(deleted.name).toBe('改名');
  });

  it('超长 detail 不会截成残缺 JSON 把整个审计列表打成 400', async () => {
    // 原来写侧是 `JSON.stringify(...).slice(0, 2000)`，reason 允许 1000 字、
    // 转义后很容易超，截断点落在字符串中间就留下非法 JSON；读侧无条件 JSON.parse，
    // SyntaxError 又被 onError 当 INVALID_INPUT，于是整个列表 400——而且那一行常驻首页。
    const store = openStore(server.db);
    const from = store.all('vendor')[0]!.slug;
    const origin = { ...bearer, 'x-operator': 'audit-json' };
    const reason = '"'.repeat(1000);
    const enqueued = await server.app.request('/api/admin/submissions', {
      method: 'POST', headers: origin,
      body: JSON.stringify({
        kind: 'model', channel: 'web', originKey: 'audit-json',
        payload: { slug: 'audit-json', vendor: from, name: '超长理由', description: '说明' },
      }),
    });
    const id = ((await enqueued.json()) as { submission: { id: string } }).submission.id;
    const rejected = await server.app.request(`/api/admin/submissions/${id}/review`, {
      method: 'POST', headers: origin, body: JSON.stringify({ status: 'rejected', reason }),
    });
    expect(rejected.status).toBe(200);

    const listed = await server.app.request('/api/admin/audit?pageSize=100', { headers: bearer });
    expect(listed.status).toBe(200);
    const detail = ((await listed.json()) as { items: Array<{ action: string; detail: unknown }> })
      .items.find(item => item.action === 'submission.review')?.detail as { truncated?: boolean; size?: number; preview?: string };
    expect(detail.truncated).toBe(true);
    expect(detail.size).toBeGreaterThan(2000);
    expect(detail.preview?.length).toBeGreaterThan(0);
  });

  it('审计写不进去时业务照样成功，不诱导重试', async () => {
    // 审计是旁路记录。写失败就 5xx 的话，调用方以为业务没成功而去重试，而业务其实
    // 已经提交了——吊销邀请码重试会多生成一张有效码，比少一条审计更糟。
    const origin = { ...bearer, 'x-operator': 'audit-down' };
    const store = openStore(server.db);
    store.db.exec('ALTER TABLE admin_audit RENAME TO admin_audit_hidden');
    try {
      const created = await server.app.request('/api/admin/invite-codes', {
        method: 'POST', headers: origin, body: JSON.stringify({ note: '审计坏了', maxUses: 1 }),
      });
      expect(created.status).toBe(200);
      // 业务真的落了库：码在、审计不在。
      const body = await created.json() as { inviteCode: { id: string } };
      const row = store.db.prepare('SELECT id FROM invite_codes WHERE id = ?').get(body.inviteCode.id);
      expect(row).toBeTruthy();
    } finally {
      store.db.exec('ALTER TABLE admin_audit_hidden RENAME TO admin_audit');
    }
  });

  it('审核、加减 Token、下架、自动通过开关都会留下操作人与动作', async () => {
    // 全站共用一把 Bearer：没有这张表时，误批、扣错钱之后完全无法追责。
    const alice = await account('alice');
    const created = await alice.call('POST', '/api/posts', { kind: 'community', title: '待审', summary: 's', body: 'b' });
    const id = ((await created.json()) as { id: string }).id;
    // 头只能是 Latin-1：中文署名要百分号编码（前端也是这么发的）。
    const operator = { ...bearer, 'x-operator': encodeURIComponent('值班-小王') };
    await server.app.request(`/api/admin/posts/${id}/review`, {
      method: 'POST', headers: operator, body: JSON.stringify({ status: 'approved' }),
    });
    await server.app.request('/api/admin/accounts/alice/tokens', {
      method: 'POST', headers: operator, body: JSON.stringify({ delta: 50, memo: '补偿' }),
    });
    await server.app.request(`/api/admin/posts/${id}/withdraw`, { method: 'POST', headers: operator });
    await server.app.request('/api/admin/settings', {
      method: 'POST', headers: operator, body: JSON.stringify({ autoApprove: true }),
    });

    const audit = await (await server.app.request('/api/admin/audit', { headers: bearer })).json() as
      { items: Array<{ actor: string; action: string; target: string; detail: unknown }> };
    const actions = audit.items.map(item => item.action);
    expect(actions).toContain('post.review');
    expect(actions).toContain('account.tokens');
    expect(actions).toContain('post.withdraw');
    expect(actions).toContain('settings.auto-approve');
    // 请求头里的署名要落库；没带时记 admin。
    expect(audit.items.find(item => item.action === 'account.tokens')).toMatchObject({ actor: '值班-小王', target: 'alice' });
    // 资金类动作连金额与理由一起留痕，否则「谁扣了 50」还是查不出来。
    expect(JSON.stringify(audit.items.find(item => item.action === 'account.tokens')?.detail)).toContain('补偿');
  });

  it('未带署名时记为 admin，且审计只有读接口', async () => {
    await account('alice');
    await server.app.request('/api/admin/accounts/alice/tokens', {
      method: 'POST', headers: bearer, body: JSON.stringify({ delta: -1, memo: '测试' }),
    });
    const audit = await (await server.app.request('/api/admin/audit', { headers: bearer })).json() as
      { items: Array<{ actor: string; action: string }> };
    expect(audit.items[0]).toMatchObject({ actor: 'admin', action: 'account.tokens' });
    // 只有 GET：写入路径不存在，审计记录不能被删改。
    const del = await server.app.request('/api/admin/audit/anything', { method: 'DELETE', headers: bearer });
    expect(del.status).toBe(404);
  });
});

describe('导入接口', () => {
  const submission = {
    stations: [{ slug: 'sub-a-com', name: '示例站', description: 'd', url: 'https://a.com/', rechargeThreshold: null, paymentMethods: [], offers: [{ modelSlug: 'o3', rate: 0.5 }] }],
    posts: [{ recordId: 'rec1', stationSlug: 'sub-a-com', title: 't', summary: 's', body: 'b', authorName: '群友', publishedAt: '2026-11-04T08:00:00.000Z' }],
  };

  it('导入后所有人可见；不碰账号、投票、评论、投稿；撤销后消失，收藏隐藏，重新通过后恢复', async () => {
    const a = await account('alice');
    await a.call('PATCH', '/api/me', { nickname: 'A' });
    await a.call('POST', '/api/me/checkin', {});
    const own = await submit(a, '我的投稿');
    await a.call('POST', '/api/comments', { targetType: 'station', targetId: 'whale-demo', content: 'A 的评论' });
    await a.call('PUT', '/api/votes', { targetType: 'station', targetId: 'whale-demo', value: 'down' });
    const me = await a.get<CurrentUser>('/api/me');

    expect((await admin('/api/admin/import', submission)).status).toBe(200);
    expect(await anonymous.get<StationDetail>('/api/stations/sub-a-com')).toMatchObject({ lowestRate: 0.5, source: 'submission' });
    expect(await a.get<CurrentUser>('/api/me')).toEqual(me);
    expect((await a.call('GET', `/api/posts/${own.id}`)).status).toBe(200);
    expect((await a.get<StationDetail>('/api/stations/whale-demo')).currentUserVote).toBe('down');

    await a.call('PUT', '/api/favorites', { targetType: 'station', targetId: 'sub-a-com', favorited: true });
    await a.call('PUT', '/api/favorites', { targetType: 'post', targetId: 'feishu-rec1', favorited: true });
    await a.call('POST', '/api/comments', { targetType: 'station', targetId: 'sub-a-com', content: 'B 站评论' });

    expect(await (await admin('/api/admin/import', submission)).json()).toMatchObject({ changed: false });
    expect((await anonymous.get<GetPostsResponse>('/api/posts?station=sub-a-com')).total).toBe(1);

    // 清空线上内容现在必须显式 allowShrink：默认会因「空导入」被 409 挡下
    // （误删闸门），这条用例要测的是「导入清空后前台怎么变」，所以显式放行。
    expect((await admin('/api/admin/import', { stations: [], posts: [], allowShrink: true })).status).toBe(200);
    expect((await anonymous.call('GET', '/api/stations/sub-a-com')).status).toBe(404);
    expect((await anonymous.call('GET', '/api/posts/feishu-rec1')).status).toBe(404);
    const favorites = await a.call('GET', '/api/me/favorites');
    expect(favorites.status).toBe(200);
    expect((await favorites.json() as GetMyFavoritesResponse).total).toBe(0);
    expect((await a.get<CurrentUser>('/api/me')).favoriteCount).toBe(0);

    await admin('/api/admin/import', submission);
    expect((await a.get<StationDetail>('/api/stations/sub-a-com')).favorited).toBe(true);
    expect((await a.get<CurrentUser>('/api/me')).favoriteCount).toBe(2);
    expect(JSON.stringify(await anonymous.get('/api/comments?targetType=station&targetId=sub-a-com'))).toContain('B 站评论');
  });

  it('导入请求体过大返回 413，普通接口上限更小', async () => {
    const big = 'x'.repeat(9 * 1024 * 1024);
    expect((await server.app.request('/api/admin/import', { method: 'POST', headers: { ...bearer, 'content-length': String(big.length) }, body: big })).status).toBe(413);
    const a = await account('alice');
    const large = 'x'.repeat(600 * 1024);
    const response = await a.call('POST', '/api/posts', { ...newPost('t'), body: large });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
  });
});

describe('GET /api/site', () => {
  it('没配 OPERATOR_CONTACT 时 contact 为 null，配了就原样返回', async () => {
    const before = process.env.OPERATOR_CONTACT;
    try {
      delete process.env.OPERATOR_CONTACT;
      const empty = await server.app.request('/api/site');
      expect(empty.status).toBe(200);
      // 没配就说没有：编一个地址比「暂未开通」更糟。
      expect(await empty.json()).toEqual({ contact: null });
      // 与其它公开 GET 一致禁缓存：联系方式改完要立刻生效，缓存住会显示旧值。
      expect(empty.headers.get('cache-control')).toBe('no-store');

      process.env.OPERATOR_CONTACT = '  ops@example.com  ';
      const configured = await server.app.request('/api/site');
      expect(await configured.json()).toEqual({ contact: 'ops@example.com' });

      // 空白串也算没配（运维写了空值不该被当成联系方式）。
      process.env.OPERATOR_CONTACT = '   ';
      expect(await (await server.app.request('/api/site')).json()).toEqual({ contact: null });
    } finally {
      if (before === undefined) delete process.env.OPERATOR_CONTACT; else process.env.OPERATOR_CONTACT = before;
    }
  });
});

describe('昵称 key 的规则升级', () => {
  it('规则变版本号后重算旧 key，老账号不会被新写法绕过去', async () => {
    // 老库的 nicknameKey 是按旧规则（剥掉 ZWNJ）算的。规则升级后若只补 NULL，
    // 老 key 继续留着：别人用新写法查重撞不上，同一账号两种 key 并存。
    const dir = mkdtempSync(join(tmpdir(), 'zdd-nickkey-'));
    const dbFile = join(dir, 'data.db');
    const withZwnj = 'می\u200Cرزا';
    const first = createApp({ dbPath: dbFile, now: () => clock, syncToken: TOKEN });
    const registered = await first.app.request('/api/auth/register', {
      method: 'POST', headers: json, body: JSON.stringify({ username: 'migra1', password: PASSWORD }),
    });
    expect(registered.status).toBe(200);
    // 模拟旧规则留下的 key：注册后的 key 是 handle，直接改成剥掉 ZWNJ 的昵称。
    first.db.prepare("UPDATE entities SET data = ? WHERE kind = 'user' AND id = ?")
      .run(JSON.stringify({ handle: 'migra1', nickname: withZwnj, avatar: '', bio: '', tokens: 120, createdAt: clock.toISOString() }), 'migra1');
    first.db.prepare('UPDATE accounts SET nicknameKey = ? WHERE handle = ?').run('میرزا', 'migra1');
    first.db.prepare("INSERT INTO settings (key, value, updatedAt) VALUES ('nicknameKey:version', '1', ?) ON CONFLICT(key) DO UPDATE SET value='1'")
      .run(clock.toISOString());
    expect(first.db.prepare('SELECT nicknameKey FROM accounts WHERE handle = ?').get('migra1')).toEqual({ nicknameKey: 'میرزا' });
    // 再造一个「没法重算」的账号：账号行在、entities 行不存在。版本号推进之后
    // 只会扫 NULL 行，这种行若还留着旧的非 NULL key，就永远不会被重算，
    // 查重口径会一直停在旧规则上。必须插在同一个老库实例里（且关库之前），
    // 否则下一次 createApp 会先把版本号推到 2、把这次重建机会用掉。
    first.db.prepare("INSERT INTO accounts (handle, usernameKey, passwordHash, createdAt, nicknameKey) VALUES (?, ?, ?, ?, ?)")
      .run('migra2', 'migra2', 'x', clock.toISOString(), '旧key');
    first.db.close();

    const restarted = createApp({ dbPath: dbFile, now: () => clock, syncToken: TOKEN });
    // 重算后 key 必须是新规则（保留 ZWNJ），版本号也推进到 2。
    expect(restarted.db.prepare('SELECT nicknameKey FROM accounts WHERE handle = ?').get('migra1')).toEqual({ nicknameKey: withZwnj });
    expect(restarted.db.prepare("SELECT value FROM settings WHERE key = 'nicknameKey:version'").get()).toEqual({ value: '2' });
    // 坏数据的 key 必须清成 NULL，而不是留着旧值。
    expect(restarted.db.prepare('SELECT nicknameKey FROM accounts WHERE handle = ?').get('migra2')).toEqual({ nicknameKey: null });
    restarted.db.close();
  });
});

describe('昵称查重走索引', () => {
  it('改昵称能挡住归一化后重名，也能改回自己原来的昵称', async () => {
    // 查重从「全表扫 + 逐个 normalize」改成 accounts.nicknameKey 索引，
    // 语义必须完全不变：零宽字符、全角、大小写都算同一个昵称。
    const alice = await account('alice3');
    const bob = await account('bob3');
    await alice.call('PATCH', '/api/me', { nickname: '独家报道' });

    const dup = await bob.call('PATCH', '/api/me', { nickname: '独家\u200B报道' });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ error: { code: 'NICKNAME_TAKEN' } });

    // 改成自己当前的名字不该被判重（排除自身）。
    expect((await alice.call('PATCH', '/api/me', { nickname: '独家报道' })).status).toBe(200);
    // 保留身份照旧被挡。
    const reserved = await bob.call('PATCH', '/api/me', { nickname: '管理员' });
    expect(reserved.status).toBe(400);
  });

  it('不可见字符与空白字形拼在保留身份后面也改不成昵称', async () => {
    // 只挡零宽那一撮不够：NUL、U+2065、韩文填充符 U+3164、盲文空白 U+2800
    // 渲染出来都看不见，拼在「管理员」后面就是一个同名账号。
    const sneaky = [
      '管理员\u0000',
      '管理员\u2065',
      '管理员\u3164',
      '管理员\u2800',
      '管理员\u180E',
      '管\u200B理员',
      '管理员\u00A0',
      '管 理 员',
      'AD MIN',
      '管理员\uFEFF',
    ];
    // 一个账号就够：这十条断言看的都是「改昵称被不被挡」，跟是谁在改没关系。
    // 原来每条各注册一个新账号，注册要算一次口令散列（实测每次 ~430ms），
    // 11 次就是 4.7s，而 vitest 默认单测超时正好 5s——机器一忙（本机 load 675
    // 时实测就翻车过）这条用例直接超时红掉，看起来像功能坏了。
    const who = await account('sneaky0');
    for (const nickname of sneaky) {
      const response = await who.call('PATCH', '/api/me', { nickname });
      expect(response.status, `昵称 ${JSON.stringify(nickname)} 应被拒绝`).toBe(400);
    }
    // 正常昵称不能被误伤：带空格的普通英文名是合法的。
    expect((await who.call('PATCH', '/api/me', { nickname: 'John Smith' })).status).toBe(200);
  });

  it('波斯语/乌尔都语昵称里的 ZWNJ 是正字法字符，不能与无 ZWNJ 写法判重名', async () => {
    // ZWNJ（U+200C）决定词素边界，是波斯语输入法的标准输出，不是隐藏字符。
    // 一并剥掉会让两个**不同**的名字撞 key，第二个用户注册/改名直接失败。
    const plain = 'میرزا';
    const withZwnj = 'می\u200Cرزا';
    expect((await (await account('fa1')).call('PATCH', '/api/me', { nickname: plain })).status).toBe(200);
    expect((await (await account('fa2')).call('PATCH', '/api/me', { nickname: withZwnj })).status).toBe(200);
    // 但拼在保留词中间时必须仍被挡下（保留身份判定另一层剥 ZWNJ）。
    expect((await (await account('fa3')).call('PATCH', '/api/me', { nickname: '管\u200C理员' })).status).toBe(400);
  });

  it('恢复账号时若 handle 已被别人当昵称占用，直接拒绝并说明原因', async () => {
    // 注销释放了昵称；期间别人把它注册成昵称，恢复后的展示名也是这个字符串。
    // 直接写回索引会造出两个同名活跃账号，页面上分不清谁是谁。
    const alice = await account('alice5');
    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    const thief = await account('thief5');
    expect((await thief.call('PATCH', '/api/me', { nickname: 'alice5' })).status).toBe(200);
    const restore = await server.app.request('/api/admin/accounts/alice5/restore', { method: 'POST', headers: bearer });
    expect(restore.status).toBe(409);
    expect(await restore.json()).toMatchObject({ error: { code: 'NICKNAME_TAKEN' } });
  });

  it('注销后旧昵称重新可被使用，恢复后昵称索引回落到 handle', async () => {
    // 索引化之前昵称查重看的是在线 user 行：注销删行，旧昵称自然就空出来了。
    // 索引化之后必须显式清 key，否则那个名字被一个已注销的账号永远占着。
    const alice = await account('alice4');
    const bob = await account('bob4');
    await alice.call('PATCH', '/api/me', { nickname: '抢手昵称' });
    await alice.call('POST', '/api/me/delete', { password: PASSWORD, confirm: '注销' });
    expect((await bob.call('PATCH', '/api/me', { nickname: '抢手昵称' })).status).toBe(200);

    // 恢复该账号：展示名回落到 handle，索引也要跟着变，否则别人用 handle
    // 当昵称不会被判重，页面上会出现两个同名账号。
    await server.app.request('/api/admin/accounts/alice4/restore', { method: 'POST', headers: bearer });
    const third = await account('carol4');
    expect((await third.call('PATCH', '/api/me', { nickname: 'alice4' })).status).toBe(409);
    const key = server.db.prepare("SELECT nicknameKey FROM accounts WHERE handle = 'alice4'").get() as { nicknameKey: string };
    expect(key.nicknameKey).toBe('alice4');
  });
});

describe('GET /api/health', () => {
  it('不需要登录，也不写库', async () => {
    const response = await server.app.request('/api/health');
    expect(response.status).toBe(200);
    // checks 里会逐项列出检查了什么，方便排障时判断是哪一层坏了。
    // mode 也一并返回：运维不翻环境变量就能确认这个环境是演示还是生产。
    // 测试环境 NODE_ENV=test，按「非生产即 demo」的默认规则落到 demo。
    // 公开探活只回 status/checks/mode：审核积压数与同步心跳属于运营内部数据，
    // 不应让任何人无鉴权轮询。
    const body = await response.json() as Record<string, unknown>;
    expect(body).toEqual({ status: 'ok', checks: { database: 'ok' }, mode: 'demo' });
    expect(body).not.toHaveProperty('queue');

    // 带管理 token 才给队列与同步心跳：只看「数据库能查」发现不了
    // 「同步停了三天」——站点看着正常，内容早就旧了。
    const detailed = await (await server.app.request('/api/health', { headers: bearer })).json() as Record<string, unknown>;
    expect(detailed.queue).toMatchObject({ pending: expect.any(Number), feishuLimit: expect.any(Number) });
    expect(detailed).toHaveProperty('lastFeishuSyncAt');
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('同步脚本读一次线上状态就写一次心跳，健康检查据此判断同步时效', async () => {
    // 内容级去重后「内容没变就不入队」，拿最新一条飞书投稿时间当同步时间会
    // 把健康站点误报成「同步停了」。心跳来自同步脚本每轮的状态查询。
    expect(await (await server.app.request('/api/health', { headers: bearer })).json()).toMatchObject({ lastFeishuSyncAt: null });
    await server.app.request('/api/admin/submissions/state', { headers: bearer });
    const after = await (await server.app.request('/api/health', { headers: bearer })).json() as { lastFeishuSyncAt: string };
    expect(Date.parse(after.lastFeishuSyncAt)).toBeGreaterThan(0);
    // 公开探活仍然不暴露这些运营数据。
    const publicBody = await (await server.app.request('/api/health')).json() as Record<string, unknown>;
    expect(publicBody).not.toHaveProperty('lastFeishuSyncAt');
  });
});

describe('GET /api/health 的静态资源检查', () => {
  it('前端入口缺失时返回 503，不再谎报健康', async () => {
    // 容器里只查 SELECT 1 的话，前端没挂上时健康检查照样通过，
    // deploy.sh 会报「部署完成」，用户打开却是白屏。
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'health-'));
    try {
      const bare = createApp({ dbPath: ':memory:', webRoot: dir });
      const response = await bare.app.request('/api/health');
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ status: 'degraded', checks: { frontend: 'missing' } });
      bare.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('文章驳回理由', () => {
  it('拒绝文章必须给理由，否则 400', async () => {
    // 唯一一位真实投稿人被拒后只看到「未通过」两个字，改不了也不知道该不该重投。
    const a = await account('alice');
    const post = await submit(a, '会被拒的帖子');
    const response = await admin(`/api/admin/posts/${post.id}/review`, { status: 'rejected' });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'REASON_REQUIRED' } });
    // 没被拒成，文章还在待审。
    expect((await a.get<GetPostsResponse>('/api/me/posts')).items[0].status).toBe('pending');
  });

  it('理由随文章存下，作者在「我的分享」和详情页都看得到', async () => {
    const a = await account('alice');
    const post = await submit(a, '理由要能看到');
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'rejected', reason: '缺少费用截图' })).status).toBe(200);
    expect((await a.get<GetPostsResponse>('/api/me/posts')).items[0])
      .toMatchObject({ status: 'rejected', reviewReason: '缺少费用截图' });
    expect(await a.get<Post>(`/api/posts/${post.id}`)).toMatchObject({ status: 'rejected', reviewReason: '缺少费用截图' });
  });

  it('理由只有作者看得到，别人连文章都读不到', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await submit(a, '别人不该看到理由');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'rejected', reason: '仅作者可见的备注' });
    expect((await b.call('GET', `/api/posts/${post.id}`)).status).toBe(404);
    expect(JSON.stringify((await b.get<GetPostsResponse>('/api/me/posts')))).not.toContain('仅作者可见的备注');
  });

  it('先拒后过审时清掉旧的驳回理由', async () => {
    // 走 reviewPost 的「已物化文章」分支：队列里的记录被拒后是终态（再审返回 404），
    // 只有已经落成实体的文章才可能被拒了再通过（飞书/Agent 物化出来的那类）。
    // 不清理由的话，作者会在过审的文章上同时看到「已通过」和「未通过原因」。
    const a = await account('alice');
    const post = await submit(a, '先过审再被拒再通过');
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' })).status).toBe(200);
    // 过审即物化成实体，之后这条走的是 reviewPost 的直接改状态分支。
    expect(await anonymous.get<Post>(`/api/posts/${post.id}`)).toMatchObject({ status: 'approved' });
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'rejected', reason: '先拒' })).status).toBe(200);
    expect(await a.get<Post>(`/api/posts/${post.id}`)).toMatchObject({ status: 'rejected', reviewReason: '先拒' });
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' })).status).toBe(200);
    const approved = await anonymous.get<Post>(`/api/posts/${post.id}`);
    expect(approved.status).toBe('approved');
    expect(approved.reviewReason ?? null).toBeNull();
  });

  it('审核写到一半失败要整体回滚，不能只改了实体状态', async () => {
    // reviewPost 有三处写：实体状态、submissions 终态、待审修改作废。原来三处
    // 各自自动提交，中间那步失败（BUSY、进程被杀）会留下「entities=rejected、
    // submissions=approved」这种两边口径不一致的中间态：作者在「我的投稿」里
    // 还看到已通过，详情页却是未通过。
    const a = await account('alice');
    const post = await submit(a, '审核中途会失败的文章');
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' })).status).toBe(200);

    // 让「同步 submissions 终态」那一步抛错。
    const original = server.db.prepare.bind(server.db);
    const spy = vi.spyOn(server.db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('UPDATE submissions SET status')) throw new Error('注入的失败');
      return original(sql);
    }) as never);
    const failed = await admin(`/api/admin/posts/${post.id}/review`, { status: 'rejected', reason: '改判未通过' });
    spy.mockRestore();

    expect(failed.status).toBe(500);
    // 这次审核没生效：实体还是 approved，理由也没写上。
    const after = await anonymous.get<Post>(`/api/posts/${post.id}`);
    expect(after.status).toBe('approved');
    expect(after.reviewReason ?? null).toBeNull();
  });

  it('队列里的投稿被拒后是终态，不能靠再点一次通过把它救回来', async () => {
    // 记录这条既有语义，免得日后有人为了「支持改完重投」把终态放开：
    // 被拒的作者要重新投稿，而不是等管理员翻回去点通过。
    const a = await account('alice');
    const post = await submit(a, '被拒了');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'rejected', reason: '不合格' });
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' })).status).toBe(404);
  });
});

describe('作者实体缺失时的韧性', () => {
  it('删掉一个用户的实体后，公开列表不崩，作者显示「已注销用户」', async () => {
    // 这一条守的是「一个坏行打挂全站」：author() 原来是 store.get(...)!，
    // 解构 undefined 会抛 TypeError，而被它打挂的是所有包含该文章的列表。
    const a = await account('ghost');
    const post = await submit(a, '作者会消失');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    server.db.prepare("DELETE FROM entities WHERE kind = 'user' AND id = 'ghost'").run();

    const feed = await anonymous.get<GetPostsResponse>('/api/posts?pageSize=50');
    expect(feed.items.map(item => item.id)).toContain(post.id);
    expect(feed.items.find(item => item.id === post.id)!.author)
      // 后缀是 handle 的短哈希，不是 handle 本身：handle 就是登录名，
      // 挂在公开内容上等于公开「谁注销了」。
      .toMatchObject({ handle: expect.stringMatching(/^anon-[0-9a-f]{4}$/), nickname: expect.stringMatching(/^已注销用户·[0-9a-f]{4}$/) });
    // 详情与评论也走同一条 author()，一并确认。
    const byline = (await anonymous.get<Post>(`/api/posts/${post.id}`)).author.nickname;
    expect(byline).toMatch(/^已注销用户·[0-9a-f]{4}$/);
    // 不能把登录名带出去。
    expect(byline).not.toContain('ghost');
    // 连 handle 字段也不能带登录名（前端拿它做链接 key，公开 API 同样会读到）。
    expect((await anonymous.get<Post>(`/api/posts/${post.id}`)).author.handle).toMatch(/^anon-[0-9a-f]{4}$/);
  });

  it('会话有效但资料行丢失时，个人接口自动重建资料而不是返回半个对象', async () => {
    // 原来这里期望 401，但审查发现那是死路：登录接口本身也读 user 实体，
    // 返回 401 的同时又已下发有效 cookie，用户「重新登录」永远失败。
    // 现在改成自动重建：资料以 handle 为昵称（不伪造身份），tokens 取初始值。
    const a = await account('half');
    const before = await a.get<CurrentUser>('/api/me');
    expect(before.nickname).toBe('half');
    server.db.prepare("DELETE FROM entities WHERE kind = 'user' AND id = 'half'").run();
    const after = await a.get<CurrentUser>('/api/me');
    expect(after).toMatchObject({ handle: 'half', nickname: 'half', tokens: before.tokens, bio: '', avatar: '' });
    expect((await a.call('POST', '/api/me/checkin')).status).toBe(200);
    expect((await a.call('PATCH', '/api/me', { nickname: '新名字' })).status).toBe(200);
    expect((await a.get<CurrentUser>('/api/me')).nickname).toBe('新名字');
  });

  it('「已注销用户」占位昵称不能被活用户注册或改名占用', async () => {
    const register = await server.app.request('/api/auth/register', {
      method: 'POST', headers: json,
      body: JSON.stringify({ username: 'imposter', password: PASSWORD, nickname: '已注销用户' }),
    });
    expect(register.status).toBe(400);
    const a = await account('normal');
    expect((await a.call('PATCH', '/api/me', { nickname: '已注销用户·ghost' })).status).toBe(400);
  });
});

describe('审核入口的闭环约束', () => {
  it('通过投稿页签拒绝站内文章也必须填理由（两个入口不能一个必填一个可选）', async () => {
    // 站内文章同时出现在「待审文章」和「我的投稿」两个页签，分别打
    // /api/admin/posts/:id/review 与 /api/admin/submissions/:id/review。
    // 只在一个入口强制理由，等于给用户留了一个「被拒但没有原因」的后门。
    const a = await account('alice');
    const post = await submit(a, '从投稿页签拒绝');
    const without = await admin(`/api/admin/submissions/${post.id}/review`, { status: 'rejected' });
    expect(without.status).toBe(400);
    expect(await without.json()).toMatchObject({ error: { code: 'REASON_REQUIRED' } });
    expect((await a.get<GetPostsResponse>('/api/me/posts')).items[0].status).toBe('pending');
  });

  it('群友文章驳回后理由随记录保留，恢复后仍可读', async () => {
    // reviewPost 对群友稿走 withdrawPost。之前只写下架标记不写理由，
    // 管理台强制填的理由成了一次性废纸，管理员自己也看不到。
    // 先导入一篇群友稿（import 生成的 id 是 feishu-<recordId>）。
    expect((await admin('/api/admin/import', {
      stations: [{
        slug: 'sub-reviewcase-com', name: '案例站', description: 'd', url: 'https://reviewcase.example.com/',
        rechargeThreshold: null, paymentMethods: [], offers: [],
      }],
      posts: [{
        recordId: 'reviewcase', stationSlug: 'sub-reviewcase-com', title: '群友稿', summary: 's', body: 'b',
        authorName: '群友', publishedAt: '2026-11-04T08:00:00.000Z',
      }],
    })).status).toBe(200);
    const response = await admin('/api/admin/posts/feishu-reviewcase/review', { status: 'rejected', reason: '证据不足' });
    expect(response.status).toBe(200);
    const removed = await server.app.request('/api/admin/posts/removed', { headers: bearer });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ items: [{ id: 'feishu-reviewcase' }] });
    const raw = server.db.prepare("SELECT data FROM entities WHERE kind='post' AND id='feishu-reviewcase'").get() as { data: string };
    expect(JSON.parse(raw.data)).toMatchObject({ reviewReason: '证据不足' });
  });

  it('已物化文章再审核时同步 submissions，两个页签不再互相打脸', async () => {
    const a = await account('alice');
    const post = await submit(a, '两个页签同一口径');
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' })).status).toBe(200);
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'rejected', reason: '复核不通过' })).status).toBe(200);
    expect((await a.get<GetPostsResponse>('/api/me/posts')).items[0]).toMatchObject({ status: 'rejected', reviewReason: '复核不通过' });
    const subs = await a.get<{ items: Array<{ id: string; status: string; reason: string | null }> }>('/api/me/submissions');
    expect(subs.items.find(item => item.id === post.id)).toMatchObject({ status: 'rejected', reason: '复核不通过' });
  });

  it('review 不接受 pending：那会产生前台 404、下架列表也没有的第三种不在线状态', async () => {
    const a = await account('alice');
    const post = await submit(a, 'pending 不该是审核终态');
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'pending' })).status).toBe(400);
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved', reason: 'x' })).status).toBe(200);
    expect((await admin(`/api/admin/posts/${post.id}/review`, { status: 'pending' })).status).toBe(400);
  });

  it('非对象的空 body 不再被展开成 {}，校验语义不放松', async () => {
    const a = await account('alice');
    const cookie = server.db.prepare("SELECT handle FROM accounts WHERE handle = 'alice'").get();
    expect(cookie).toBeDefined();
    const response = await a.call('POST', '/api/me/checkin', null);
    // 旧代码 `JSON.parse(body || '{}')` 拿 null 交给 strictObject 会 400；
    // 合并 path 参数时若写成 `{...null}` 就悄悄变成 {} 让请求通过。
    expect(response.status).toBe(400);
  });
});

describe('评论自删', () => {
  const target = { targetType: 'post' as const, targetId: 'post-1' };
  async function comment(who: Awaited<ReturnType<typeof account>>, content: string, parentId?: string) {
    const response = await who.call('POST', '/api/comments', { ...target, content, ...(parentId ? { parentId } : {}) });
    expect(response.status).toBe(200);
    return await response.json() as { id: string };
  }

  it('没有回复的评论直接物理删除，不在列表里留空壳', async () => {
    const a = await account('alice');
    const created = await comment(a, '只有我一条');
    const removed = await a.call('DELETE', `/api/comments/${created.id}`);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ id: created.id, deleted: 'removed' });
    const list = await a.get<{ items: Array<{ id: string }> }>('/api/comments?targetType=post&targetId=post-1');
    expect(list.items.map(item => item.id)).not.toContain(created.id);
  });

  it('有别人回复时留墓碑：正文清空、回复仍在', async () => {
    // 物理删会连带删掉别人写的话，而且 PRAGMA foreign_keys=ON 会对 parentId 生效。
    const a = await account('alice');
    const b = await account('bobby');
    const parent = await comment(a, '会被删的父评论');
    await comment(b, '别人的回复', parent.id);
    expect((await a.call('DELETE', `/api/comments/${parent.id}`)).status).toBe(200);

    const list = await a.get<{ items: Array<{ id: string; content: string; deleted?: boolean; replies: Array<{ content: string }> }> }>(
      '/api/comments?targetType=post&targetId=post-1',
    );
    const tomb = list.items.find(item => item.id === parent.id)!;
    // 正文在库里保留（举报处理要看原文），接口侧必须是空串：
    // 作者删掉的话不该还能被任何人读到。
    expect(tomb).toMatchObject({ deleted: true, content: '' });
    expect(tomb.replies.map(reply => reply.content)).toEqual(['别人的回复']);
  });

  it('隐藏的回复也算「有子行」：外键不看 hidden，按可见回复判断会撞约束', async () => {
    // rs-tech 的原方案是「按可见子回复判断能否物理删」，这条专门锁住那个漏洞。
    const a = await account('alice');
    const b = await account('bobby');
    const parent = await comment(a, '父评论');
    const reply = await comment(b, '会被管理员隐藏的回复', parent.id);
    expect((await admin(`/api/admin/comments/${reply.id}/hide`, { hidden: true })).status).toBe(200);
    const removed = await a.call('DELETE', `/api/comments/${parent.id}`);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ deleted: 'tombstoned' });
    // 墓碑没有可见回复，按设计不出现在列表里，但行还在库里（外键要它）。
    const row = server.db.prepare('SELECT deletedAt, content FROM comments WHERE id = ?').get(parent.id) as { deletedAt: string | null; content: string };
    expect(row.deletedAt).not.toBeNull();
    // 正文留在库里（举报处理要看原文），但对外接口一律读不到。
    expect(row.content).toBe('父评论');
  });

  it('删别人的评论回 404，不泄露该 id 是否存在', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const created = await comment(a, 'alice 的评论');
    expect((await b.call('DELETE', `/api/comments/${created.id}`)).status).toBe(404);
    expect((await b.call('DELETE', '/api/comments/never-existed')).status).toBe(404);
    // 两条路径的状态码一致：403 等于承认「存在但不是你的」。
    expect((await a.get<{ items: Array<{ id: string }> }>('/api/comments?targetType=post&targetId=post-1')).items.map(i => i.id)).toContain(created.id);
  });

  it('墓碑不计入评论数，也不能再被回复', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const parent = await comment(a, '父评论');
    await comment(b, '回复');
    const before = (await a.get<Post>('/api/posts/post-1')).commentCount;
    await a.call('DELETE', `/api/comments/${parent.id}`);
    expect((await a.get<Post>('/api/posts/post-1')).commentCount).toBe(before - 1);
    expect((await b.call('POST', '/api/comments', { ...target, content: '回复墓碑', parentId: parent.id })).status).toBe(400);
  });

  it('回复没有子行，永远物理删；重复删只报一次 404', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const parent = await comment(a, '父评论');
    const reply = await comment(b, 'bobby 的回复', parent.id);
    expect(await (await b.call('DELETE', `/api/comments/${reply.id}`)).json()).toMatchObject({ deleted: 'removed' });
    expect((await b.call('DELETE', `/api/comments/${reply.id}`)).status).toBe(404);
    // 父评论现在没有子行，再删就是物理删。
    expect(await (await a.call('DELETE', `/api/comments/${parent.id}`)).json()).toMatchObject({ deleted: 'removed' });
  });
});

describe('作者撤下自己的文章', () => {
  async function published(who: Awaited<ReturnType<typeof account>>, title: string) {
    const post = await submit(who, title);
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    return post;
  }

  it('作者能撤下已发布文章，撤下后公开读不到、管理员仍可恢复', async () => {
    const a = await account('alice');
    const post = await published(a, '我想撤下的文章');
    expect((await anonymous.get<Post>(`/api/posts/${post.id}`)).status).toBe('approved');

    const removed = await a.call('DELETE', `/api/posts/${post.id}`);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ id: post.id, removed: true });
    expect((await anonymous.call('GET', `/api/posts/${post.id}`)).status).toBe(404);
    // 正文没被删，管理员能恢复回来。
    expect((await admin(`/api/admin/posts/${post.id}/restore`)).status).toBe(200);
    expect((await anonymous.get<Post>(`/api/posts/${post.id}`)).status).toBe('approved');
  });

  it('撤不掉别人的文章，也撤不掉不存在的文章（都是 404）', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await published(a, 'alice 的文章');
    expect((await b.call('DELETE', `/api/posts/${post.id}`)).status).toBe(404);
    expect((await b.call('DELETE', '/api/posts/never-existed')).status).toBe(404);
    expect((await anonymous.get<Post>(`/api/posts/${post.id}`)).status).toBe('approved');
  });

  it('待审与被拒的文章不能撤下：它们还没上线', async () => {
    const a = await account('alice');
    const post = await submit(a, '还在待审');
    const response = await a.call('DELETE', `/api/posts/${post.id}`);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'POST_NOT_PUBLISHED' } });
  });

  it('重复撤下报「已撤下」而不是「不存在」', async () => {
    const a = await account('alice');
    const post = await published(a, '撤两次');
    expect((await a.call('DELETE', `/api/posts/${post.id}`)).status).toBe(200);
    const again = await a.call('DELETE', `/api/posts/${post.id}`);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'ALREADY_REMOVED' } });
  });

  it('撤下后收藏与评论数不再计入，恢复后回到原样', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await published(a, '会被撤下的');
    await b.call('PUT', '/api/favorites', { targetType: 'post', targetId: post.id, favorited: true });
    expect((await b.get<CurrentUser>('/api/me')).favoriteCount).toBe(1);
    await a.call('DELETE', `/api/posts/${post.id}`);
    expect((await b.get<CurrentUser>('/api/me')).favoriteCount).toBe(0);
    expect((await b.get<GetPostsResponse>('/api/me/favorites')).total).toBe(0);
  });
});

describe('举报最小闭环', () => {
  async function approvedPost(who: Awaited<ReturnType<typeof account>>, title: string) {
    const post = await submit(who, title);
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    return post;
  }

  it('登录用户能举报已公开文章，重复举报 409', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await approvedPost(a, '会被举报的文章');
    expect((await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '内容不实或夸大' })).status).toBe(200);
    const again = await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '再报一次' });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'ALREADY_REPORTED' } });
  });

  it('不能举报自己的内容，也不能举报不存在的内容', async () => {
    const a = await account('alice');
    const post = await approvedPost(a, '自己的文章');
    expect((await a.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: 'x' })).status).toBe(400);
    expect((await a.call('POST', '/api/reports', { targetType: 'post', targetId: 'never', reason: 'x' })).status).toBe(404);
    expect((await a.call('POST', '/api/reports', { targetType: 'station', targetId: 'whale-demo', reason: 'x' })).status).toBe(400);
    // 未登录不能举报：没有可追责的对象。
    expect((await anonymous.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: 'x' })).status).toBe(401);
  });

  it('评论举报带 targetHidden：隐藏后变 true，取消隐藏变回 false', async () => {
    // 界面上「取消隐藏」入口靠这个字段：隐藏之后不标出来，同一举报会被重复处置。
    const a = await account('alice');
    const b = await account('bobby');
    const target = { targetType: 'station', targetId: 'whale-demo' };
    const comment = await (await a.call('POST', '/api/comments', { ...target, content: '被举报的评论' })).json() as Comment;
    // 不能举报自己的评论：举报人得是另一个人。
    const created = await b.call('POST', '/api/reports', { targetType: 'comment', targetId: comment.id, reason: '辱骂' });
    expect(created.status).toBe(200);
    const { id: reportId } = await created.json() as { id: string };
    type Row = { id: string; targetHidden: boolean | null; targetAlive: boolean };
    const read = async () => {
      const list = await (await server.app.request('/api/admin/reports', { headers: bearer })).json() as { items: Row[] };
      return list.items.find(item => item.id === reportId)!;
    };
    expect((await read()).targetHidden).toBe(false);
    expect((await read()).targetAlive).toBe(true);

    await admin(`/api/admin/comments/${comment.id}/hide`, { hidden: true });
    expect((await read()).targetHidden).toBe(true);
    expect((await read()).targetAlive).toBe(false);

    await admin(`/api/admin/comments/${comment.id}/hide`, { hidden: false });
    expect((await read()).targetHidden).toBe(false);
    expect((await read()).targetAlive).toBe(true);
  });

  it('已隐藏评论列表：隐藏后出现并带 hiddenAt，取消隐藏即消失；删除的评论不出现', async () => {
    // 取消隐藏的入口靠这个列表：举报处置掉之后，误伤的评论仍要能从这里救回。
    const a = await account('alice');
    const target = { targetType: 'station', targetId: 'whale-demo' };
    const comment = await (await a.call('POST', '/api/comments', { ...target, content: '被误伤的评论' })).json() as Comment;
    const gone = await (await a.call('POST', '/api/comments', { ...target, content: '作者自删的评论' })).json() as Comment;
    expect((await admin(`/api/admin/comments/${gone.id}/hide`, { hidden: true })).status).toBe(200);
    await a.call('DELETE', `/api/comments/${gone.id}`);
    expect((await admin(`/api/admin/comments/${comment.id}/hide`, { hidden: true })).status).toBe(200);

    const list = await (await server.app.request('/api/admin/comments/hidden', { headers: bearer })).json() as { items: Array<{ id: string; targetType: string; targetId: string; targetLabel: string; content: string; hiddenAt: string }>; total: number };
    expect(list.total).toBe(1);
    expect(list.items[0]).toMatchObject({ id: comment.id, targetType: 'station', targetId: 'whale-demo', targetLabel: '虚构·大肥鱼试验站', content: '被误伤的评论' });
    expect(list.items[0].hiddenAt).toBeTruthy();

    expect((await admin(`/api/admin/comments/${comment.id}/hide`, { hidden: false })).status).toBe(200);
    const after = await (await server.app.request('/api/admin/comments/hidden', { headers: bearer })).json() as { items: unknown[]; total: number };
    expect(after.total).toBe(0);
    expect(after.items).toHaveLength(0);
  });

  it('升级前已隐藏的行（hiddenAt 为 NULL）在补列时回填创建时间，列表能取到', async () => {
    // 老库的 hidden 行 hiddenAt 全是 NULL；不回填的话游标分页永远翻不到它们。
    const a = await account('alice');
    const target = { targetType: 'station', targetId: 'whale-demo' };
    const comment = await (await a.call('POST', '/api/comments', { ...target, content: '升级前的旧隐藏' })).json() as Comment;
    expect((await admin(`/api/admin/comments/${comment.id}/hide`, { hidden: true })).status).toBe(200);
    // 模拟升级前状态：隐藏了但 hiddenAt 为空（新列还没补）。
    const store = openStore(server.db);
    store.db.prepare('UPDATE comments SET hiddenAt = NULL WHERE id = ?').run(comment.id);
    ensureCommentColumns(store);
    const list = await (await server.app.request('/api/admin/comments/hidden', { headers: bearer })).json() as { items: Array<{ id: string; hiddenAt: string }> };
    const row = list.items.find(item => item.id === comment.id)!;
    expect(row).toBeTruthy();
    expect(row.hiddenAt).toBeTruthy();
  });

  it('操作记录按动作前缀与操作人筛选：前缀带出同类动作，LIKE 通配符不逃逸', async () => {
    // 操作记录攒多了以后，审核员要找「谁动过这条评论」——全量翻页找不到人。
    const a = await account('alice');
    const target = { targetType: 'station', targetId: 'whale-demo' };
    const comment = await (await a.call('POST', '/api/comments', { ...target, content: '要被隐藏的评论' })).json() as Comment;
    const opWang = { ...bearer, 'x-operator': encodeURIComponent('值班-小王') };
    await server.app.request(`/api/admin/comments/${comment.id}/hide`, { method: 'POST', headers: opWang, body: JSON.stringify({ hidden: true }) });
    await server.app.request('/api/admin/invite-codes', { method: 'POST', headers: bearer, body: JSON.stringify({ note: '给小李的码' }) });

    const read = async (query: string) => await (await server.app.request(`/api/admin/audit?pageSize=50${query}`, { headers: bearer })).json() as { items: Array<{ action: string; actor: string }> };

    // 动作前缀：comment. 只带出评论类动作（operator 头会 URL 编码后落库，这里只看动作种类）。
    const byAction = await read('&action=comment.');
    expect(byAction.items.length).toBeGreaterThan(0);
    expect(byAction.items.every(item => item.action.startsWith('comment.'))).toBe(true);

    // 操作人精确：值班-小王 的动作里没有 invite 类。
    const byActor = await read(`&actor=${encodeURIComponent('值班-小王')}`);
    expect(byActor.items.length).toBeGreaterThan(0);
    expect(byActor.items.every(item => item.actor === '值班-小王')).toBe(true);
    expect(byActor.items.some(item => item.action.startsWith('invite.'))).toBe(false);

    // 组合筛选：评论动作 × 值班-小王。
    const both = await read(`&action=comment.&actor=${encodeURIComponent('值班-小王')}`);
    expect(both.items.length).toBeGreaterThan(0);
    expect(both.items.every(item => item.action.startsWith('comment.') && item.actor === '值班-小王')).toBe(true);

    // LIKE 通配符不逃逸：action=% 不等于「全部」，而是字面前缀 %（一条都匹配不上）。
    const wildcard = await read('&action=%25');
    expect(wildcard.items).toHaveLength(0);
  });

  it('管理台看到举报列表，处置后从 open 里消失', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await approvedPost(a, '待处置的文章');
    const created = await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '含广告', detail: '第二段推荐了购买渠道' });
    expect(created.status).toBe(200);
    const { id } = await created.json() as { id: string };

    const list = await (await server.app.request('/api/admin/reports', { headers: bearer })).json() as { items: Array<{ id: string; reason: string; detail: string | null; targetLabel: string; targetAlive: boolean }> };
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ id, reason: '含广告', detail: '第二段推荐了购买渠道', targetLabel: '待处置的文章', targetAlive: true });

    expect((await admin(`/api/admin/reports/${id}/resolve`, { status: 'resolved' })).status).toBe(200);
    const after = await (await server.app.request('/api/admin/reports', { headers: bearer })).json() as { items: unknown[] };
    expect(after.items).toHaveLength(0);
    // 处置不自动动内容：文章还在线。
    expect((await anonymous.get<Post>(`/api/posts/${post.id}`)).status).toBe('approved');
  });

  it('被举报内容已下架时列表标记「已不在线」，处置不报错', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await approvedPost(a, '先被举报再被下架');
    await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: 'x' });
    await a.call('DELETE', `/api/posts/${post.id}`);
    const list = await (await server.app.request('/api/admin/reports', { headers: bearer })).json() as { items: Array<{ targetAlive: boolean }> };
    expect(list.items[0].targetAlive).toBe(false);
  });

  it('举报评论：不能举报自己的评论，看不到的（隐藏的/删除的）也不能举报', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    // 不能挂在演示文章下面：演示数据一律拒绝举报（没有处置出口）。
    const post = await approvedPost(a, '评论挂靠的文章');
    const comment = await (async () => {
      const response = await b.call('POST', '/api/comments', { targetType: 'post', targetId: post.id, content: '一条可举报的评论' });
      return await response.json() as { id: string };
    })();
    expect((await a.call('POST', '/api/reports', { targetType: 'comment', targetId: comment.id, reason: '人身攻击' })).status).toBe(200);
    expect((await b.call('POST', '/api/reports', { targetType: 'comment', targetId: comment.id, reason: 'x' })).status).toBe(400);
    expect((await anonymous.call('POST', '/api/reports', { targetType: 'comment', targetId: comment.id, reason: 'x' })).status).toBe(401);
  });
});

describe('预设头像', () => {
  it('PATCH /api/me 可设置预设头像，服务器只认预设集合', async () => {
    const a = await account('alice');
    expect((await a.call('PATCH', '/api/me', { avatar: '🦊' })).status).toBe(200);
    expect((await a.get<CurrentUser>('/api/me')).avatar).toBe('🦊');
    const invalid = await a.call('PATCH', '/api/me', { avatar: 'https://evil.example/x.png' });
    expect(invalid.status).toBe(400);
    expect((await a.get<CurrentUser>('/api/me')).avatar).toBe('🦊');
  });

  it('设置头像不影响昵称去重与保留身份', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    expect((await a.call('PATCH', '/api/me', { avatar: '🐼', nickname: '管理员' })).status).toBe(400);
    expect((await a.call('PATCH', '/api/me', { avatar: '🐼', nickname: 'bobby' })).status).toBe(409);
    // 只有头像的更新能成功。
    expect((await a.call('PATCH', '/api/me', { avatar: '🐼' })).status).toBe(200);
    expect((await b.get<CurrentUser>('/api/me')).nickname).toBe('bobby');
  });
});

describe('审查修复：举报与删除的证据边界', () => {
  it('墓碑评论不能举报，已撤下文章下的评论也不能举报', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await submit(a, '评论挂靠');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    const comment = await (await b.call('POST', '/api/comments', { targetType: 'post', targetId: post.id, content: '会变成墓碑的评论' })).json() as { id: string };
    await b.call('DELETE', `/api/comments/${comment.id}`);
    // 墓碑：读者看不到，允许举报等于把评论 id 变成存在性探针。
    expect((await a.call('POST', '/api/reports', { targetType: 'comment', targetId: comment.id, reason: 'x' })).status).toBe(404);

    const comment2 = await (await b.call('POST', '/api/comments', { targetType: 'post', targetId: post.id, content: '文章撤下前写的' })).json() as { id: string };
    await a.call('DELETE', `/api/posts/${post.id}`);
    // 第三人视角：文章已撤下，评论在详情里读不到，举报它同样没有处置出口。
    const c = await account('charlie');
    expect((await c.call('POST', '/api/reports', { targetType: 'comment', targetId: comment2.id, reason: 'x' })).status).toBe(404);
  });

  it('管理员隐藏的评论被作者删除时留墓碑，不销毁审核证据', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const comment = await (await b.call('POST', '/api/comments', { targetType: 'post', targetId: 'post-1', content: '被管理员隐藏的话' })).json() as { id: string };
    await admin(`/api/admin/comments/${comment.id}/hide`, { hidden: true });
    const removed = await b.call('DELETE', `/api/comments/${comment.id}`);
    expect(await removed.json()).toMatchObject({ deleted: 'tombstoned' });
    // 行还在，正文还在——举报/审核处理时还要看原文。
    const row = server.db.prepare('SELECT content, deletedAt FROM comments WHERE id = ?').get(comment.id) as { content: string; deletedAt: string | null };
    expect(row.content).toBe('被管理员隐藏的话');
    expect(row.deletedAt).not.toBeNull();
  });

  it('举报处置完、评论也没被隐藏之后，作者再删就是物理删（墓碑只为留住证据）', async () => {
    // 留墓碑的理由只有两个：管理员隐藏过（审核要看原文）、举报还在处理中
    // （reports 只存 id，物理删就再也不知道被举报的是什么）。两个都不成立时
    // 继续拦着作者删自己的话没有道理。这条用例把「墓碑是临时的」钉住，
    // 免得以后有人把 mustKeep 改成一看到 deletedAt 就永久保留。
    const author = await account('deleter');
    const reporter = await account('reporter');
    const comment = await (await author.call('POST', '/api/comments', { targetType: 'post', targetId: 'post-1', content: '会被举报的话' })).json() as { id: string };
    expect((await reporter.call('POST', '/api/reports', { targetType: 'comment', targetId: comment.id, reason: '内容不实或夸大' })).status).toBe(200);
    // 举报还在处理中：留墓碑。
    expect(await (await author.call('DELETE', `/api/comments/${comment.id}`)).json()).toMatchObject({ deleted: 'tombstoned' });
    const report = server.db.prepare("SELECT id FROM reports WHERE targetType = 'comment' AND targetId = ?").get(comment.id) as { id: string };
    expect((await admin(`/api/admin/reports/${report.id}/resolve`, { status: 'dismissed' })).status).toBe(200);
    // 处置完了（判不成立，评论没被隐藏）、也没有子回复：作者再删就该真的删掉。
    expect(await (await author.call('DELETE', `/api/comments/${comment.id}`)).json()).toMatchObject({ deleted: 'removed' });
    expect(server.db.prepare('SELECT 1 FROM comments WHERE id = ?').get(comment.id)).toBeUndefined();
  });

  it('撤下文章后 shareCount 跟着减，不会出现「分享 3、列表 2」', async () => {
    const a = await account('alice');
    const post = await submit(a, '会撤下的分享');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    expect((await a.get<CurrentUser>('/api/me')).shareCount).toBe(1);
    await a.call('DELETE', `/api/posts/${post.id}`);
    expect((await a.get<CurrentUser>('/api/me')).shareCount).toBe(0);
  });

  it('演示文章不能举报：下架接口对 demo 是 409，举报了也没有出口', async () => {
    const a = await account('alice');
    const response = await a.call('POST', '/api/reports', { targetType: 'post', targetId: 'post-1', reason: 'x' });
    expect(response.status).toBe(400);
  });
});

describe('举报频控', () => {
  it('一小时内举报超过 20 条会被限流，不会把审核台淹掉', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const post = await submit(a, '被反复举报的对象');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    // 同一对象有「重复举报 409」的部分唯一索引，同一作者发帖也有一小时 10 篇的配额，
    // 所以刷满举报配额要靠多个作者的多条评论。
    const commentIds: string[] = [];
    for (let u = 0; u < 5; u++) {
      const author = await account(`commenter${u}`);
      for (let i = 0; i < 5; i++) {
        const created = await author.call('POST', '/api/comments', { targetType: 'post', targetId: post.id, content: `${u}-${i} 号评论` });
        expect(created.status).toBe(200);
        commentIds.push((await created.json() as { id: string }).id);
      }
    }
    for (let i = 0; i < 20; i++) {
      const response = await b.call('POST', '/api/reports', { targetType: 'comment', targetId: commentIds[i], reason: `第 ${i} 次` });
      expect(response.status).toBe(200);
    }
    const blocked = await b.call('POST', '/api/reports', { targetType: 'comment', targetId: commentIds[20], reason: '第 21 次' });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    // 别人不受影响：限流按人算。
    expect((await a.call('POST', '/api/reports', { targetType: 'comment', targetId: commentIds[0], reason: 'x' })).status).toBe(200);
  });
});

describe('演示站点下的真实评论', () => {
  it('可以举报，且管理员能隐藏它——虚构的是站，不是这条评论', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    // post-1 是演示文章，但评论是真实用户写的。
    const comment = await (await b.call('POST', '/api/comments', { targetType: 'post', targetId: 'post-1', content: '真实用户写的评论' })).json() as { id: string };
    const created = await a.call('POST', '/api/reports', { targetType: 'comment', targetId: comment.id, reason: '人身攻击或辱骂' });
    expect(created.status).toBe(200);
    // 有处置出口：隐藏这条评论。
    const hide = await admin(`/api/admin/comments/${comment.id}/hide`, { hidden: true });
    expect(hide.status).toBe(200);
    const list = await a.get<{ items: Array<{ id: string }> }>('/api/comments?targetType=post&targetId=post-1');
    expect(list.items.some(item => item.id === comment.id)).toBe(false);
  });
});

describe('举报列表分页', () => {
  it('游标翻页不重不漏，翻页期间插入新举报也不影响已有位置', async () => {
    const a = await account('alice');
    const post = await submit(a, '被多人举报的文章');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    // 直接写库造量：注册接口有按 IP 的每小时上限，25 个账号会把测试自己限流掉。
    const insert = server.db.prepare(
      "INSERT INTO reports (id,targetType,targetId,reporterHandle,reason,status,createdAt) VALUES (?,?,?,?,?,'open',?)",
    );
    for (let i = 0; i < 25; i++) {
      insert.run(`r-${String(i).padStart(2, '0')}`, 'post', post.id, `reporter${i}`, `第 ${i} 条举报`,
        `2026-11-2${Math.floor(i / 10)}T0${i % 10}:00:00.000Z`);
    }
    const get = async (query: string) => await (await server.app.request(`/api/admin/reports?${query}`, { headers: bearer })).json() as
      { items: Array<{ id: string }>; total: number; pageSize: number; nextCursor: string | null };

    const first = await get('pageSize=10');
    expect(first.total).toBe(25);
    expect(first.items).toHaveLength(10);
    expect(first.nextCursor).not.toBeNull();

    // 翻到一半时插入一条**最新**的举报：offset 分页会让后续页重复/漏条。
    insert.run('r-new', 'post', post.id, 'late-reporter', '翻页期间插进来的', '2026-11-29T00:00:00.000Z');

    const seen = new Set(first.items.map(item => item.id));
    let cursor = first.nextCursor;
    let guard = 0;
    while (cursor !== null && guard++ < 10) {
      const next = await get(`pageSize=10&cursor=${encodeURIComponent(cursor)}`);
      for (const item of next.items) {
        expect(seen.has(item.id)).toBe(false); // 不重
        seen.add(item.id);
      }
      cursor = next.nextCursor;
    }
    // 不重且不漏：原来的 25 条一条不少（新插入那条因为排在游标之前，本来就不该出现在后面的页）。
    expect(seen.size).toBe(25);
    // pageSize 有上限。
    expect((await get('pageSize=9999')).items.length).toBeLessThanOrEqual(50);
    // 参数写错必须是「按默认/上限处理」，不能 500：
    // Infinity 曾是 truthy 直接进 LIMIT，小数进 LIMIT/OFFSET 会抛异常。
    // cursor 是用户可控字符串，畸形输入必须退化成「从头开始/空页」，不能 500。
    for (const bad of ['pageSize=Infinity', 'pageSize=1.5', 'pageSize=0', 'pageSize=abc', 'pageSize=10&cursor=garbage', 'pageSize=10&cursor=', 'pageSize=10&cursor=%7C', 'pageSize=10&cursor=abc%7C1', `pageSize=10&cursor=${'9'.repeat(500)}`]) {
      const response = await server.app.request(`/api/admin/reports?${bad}`, { headers: bearer });
      expect(response.status, bad).toBe(200);
      const body = await response.json() as { items: unknown[]; pageSize: number };
      expect(body.items.length, bad).toBeLessThanOrEqual(50);
      expect(Number.isInteger(body.pageSize), bad).toBe(true);
    }
  });
});

describe('举报列表的查询次数', () => {
  it('一页无论多少条不同目标，查询次数都不随条数增长', async () => {
    const a = await account('alice');
    const post = await submit(a, '被测查询次数的文章');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    const insert = server.db.prepare(
      "INSERT INTO reports (id,targetType,targetId,reporterHandle,reason,status,createdAt) VALUES (?,?,?,?,?,'open',?)",
    );
    // 20 条举报指向 20 个**不同**的文章 id：旧实现对每条各查两次。
    for (let i = 0; i < 20; i++) {
      insert.run(`q-${i}`, 'post', `fake-post-${i}`, `reporter${i}`, `理由 ${i}`, `2026-11-25T0${i % 10}:00:00.000Z`);
    }
    let statements = 0;
    const originalPrepare = server.db.prepare.bind(server.db);
    (server.db as unknown as { prepare: typeof server.db.prepare }).prepare = ((sql: string) => {
      statements += 1;
      return originalPrepare(sql);
    }) as typeof server.db.prepare;
    try {
      statements = 0;
      const body = await (await server.app.request('/api/admin/reports?pageSize=20', { headers: bearer })).json() as
        { items: Array<{ targetAlive: boolean; targetLabel: string }> };
      expect(body.items).toHaveLength(20);
      // 目标都不存在 → 全部「不在线」，标签回落到 id（与旧版语义一致）。
      expect(body.items.every(item => item.targetAlive === false)).toBe(true);
      // 倒序：i=9 与 i=19 都是 T09，靠 rowid DESC 让后插入的 i=19 排在最前。
      expect(body.items[0].targetLabel).toBe('fake-post-19');
      // 3 次：count、分页 SELECT、entities IN。评论为空所以没有第四条。
      expect(statements).toBeLessThanOrEqual(4);
    } finally {
      (server.db as unknown as { prepare: typeof server.db.prepare }).prepare = originalPrepare as typeof server.db.prepare;
    }
  });
});

describe('唯一约束冲突的判定', () => {
  it('重复举报回 409，且不依赖错误文案（结构化 errcode 同样识别）', async () => {
    const a = await account('alice');
    const post = await submit(a, '会被重复举报的文章');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    const b = await account('bobby');
    const first = await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '内容不实' });
    expect(first.status).toBe(200);
    const again = await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '内容不实' });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: 'ALREADY_REPORTED' } });
  });
});

describe('举报被驳回后不能反复再报', () => {
  // 上一个 describe 里的同名 helper 作用域不跨越这里。
  async function livePost(who: Awaited<ReturnType<typeof account>>, title: string) {
    const post = await submit(who, title);
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    return post;
  }

  it('判定「不成立」之后，同一个人对同一条内容的再次举报被拒绝', async () => {
    const a = await account('alice');
    const post = await livePost(a, '会被反复举报的文章');
    const b = await account('bobby');
    const first = await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '内容不实或夸大' });
    expect(first.status).toBe(200);
    const { id } = await first.json() as { id: string };
    // 管理员判定不成立。
    expect((await admin(`/api/admin/reports/${id}/resolve`, { status: 'dismissed', note: '已核对' })).status).toBe(200);

    const again = await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '内容不实或夸大' });
    expect(again.status).toBe(409);
    // 整句钉死:锁的是服务端消息(改 service.ts 文案→本用例红)。它与前端
    // ReportButton 的 dismissed 终态文案必须保持同串,交叉一致靠两处字面量
    // 此刻相同维持;改一侧时需同步核对另一侧(web 侧 pages.test 锁定组件文案),
    // 并非任一侧改动另一侧用例自动变红。
    expect(await again.json()).toMatchObject({ error: { code: 'ALREADY_DISMISSED', message: '你举报过这条内容，管理员已判定不成立；如果情况有变，请站内联系管理员' } });
    // 队列里不该多出一条重复的待办。
    const open = await (await server.app.request('/api/admin/reports?status=open', { headers: bearer })).json() as { total: number };
    expect(open.total).toBe(0);
  });

  it('评论列表带上「我报过没有」：报过的人看到 open/dismissed，没报过和匿名看到 null', async () => {
    const a = await account('alice');
    const b = await account('bobby');
    const comment = await (await a.call('POST', '/api/comments', { targetType: 'post', targetId: 'post-1', content: '被举报的评论' })).json() as Comment;
    const report = await b.call('POST', '/api/reports', { targetType: 'comment', targetId: comment.id, reason: '含广告或推广' });
    expect(report.status).toBe(200);
    const listed = async (who: typeof b | typeof anonymous) =>
      (await who.get<{ items: Comment[] }>('/api/comments?targetType=post&targetId=post-1')).items.find(c => c.id === comment.id)!;
    expect(await listed(b).then(c => c.viewerReportStatus)).toBe('open');
    expect((await listed(a)).viewerReportStatus).toBeNull();
    expect((await listed(anonymous)).viewerReportStatus).toBeNull();
    const { id } = await report.json() as { id: string };
    expect((await admin(`/api/admin/reports/${id}/resolve`, { status: 'dismissed', note: '已核对' })).status).toBe(200);
    // 终态也要跟出来：前端据此把按钮换成结论，不再让人白填一遍表单撞 409。
    expect((await listed(b)).viewerReportStatus).toBe('dismissed');
  });

  it('别人举报同一条内容不受影响；「已处理」也不封后续举报', async () => {
    const a = await account('alice');
    const post = await livePost(a, '被两个人先后举报的文章');
    const b = await account('bobby');
    const c = await account('cathy');
    const byB = await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '内容不实或夸大' });
    const { id: bid } = await byB.json() as { id: string };
    await admin(`/api/admin/reports/${bid}/resolve`, { status: 'dismissed', note: '已核对' });

    // 另一个人照样可以报。
    expect((await c.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '内容不实或夸大' })).status).toBe(200);
    // 而 bobby 换一种原因也不行：判定不成立是针对这条内容的。
    expect((await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '存在安全风险' })).status).toBe(409);
  });

  it('「已处理」的举报不封后续举报：问题解决了也可能再犯', async () => {
    const a = await account('alice');
    const post = await livePost(a, '处理过还会再犯的文章');
    const b = await account('bobby');
    const first = await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '内容不实或夸大' });
    const { id } = await first.json() as { id: string };
    await admin(`/api/admin/reports/${id}/resolve`, { status: 'resolved', note: '已处理' });
    expect((await b.call('POST', '/api/reports', { targetType: 'post', targetId: post.id, reason: '内容不实或夸大' })).status).toBe(200);
  });
});

describe('评论限流不能被「发完就删」绕过', () => {
  it('发 5 条全删掉，第 6 条仍然被限流（删评论不退每分钟额度）', async () => {
    const a = await account('alice');
    const post = await submit(a, '限流测试帖');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });

    const created: string[] = [];
    for (let index = 0; index < 5; index++) {
      const response = await a.call('POST', '/api/comments', { targetType: 'post', targetId: post.id, content: `第 ${index} 条` });
      expect(response.status).toBe(200);
      created.push((await response.json() as { id: string }).id);
    }
    // 全部删掉（没有子行时是物理删除）。
    for (const id of created) expect((await a.call('DELETE', `/api/comments/${id}`)).status).toBe(200);

    const sixth = await a.call('POST', '/api/comments', { targetType: 'post', targetId: post.id, content: '第 6 条' });
    expect(sixth.status).toBe(429);
    expect(await sixth.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  });
});

describe('评论写入流水的边界', () => {
  it('一天以前的流水会被清掉，表不会只增不减', async () => {
    const a = await account('alice');
    const post = await submit(a, '流水清理测试');
    await admin(`/api/admin/posts/${post.id}/review`, { status: 'approved' });
    expect((await a.call('POST', '/api/comments', { targetType: 'post', targetId: post.id, content: '第一条' })).status).toBe(200);

    // 手工塞一条两天前的旧流水，再发一条评论触发清理。
    const old = new Date(clock.getTime() - 2 * 86_400_000).toISOString();
    server.store.db.prepare('INSERT INTO comment_writes (userHandle, createdAt) VALUES (?, ?)').run('alice', old);
    expect(Number(server.store.db.prepare('SELECT count(*) AS c FROM comment_writes WHERE createdAt = ?').get(old)!.c)).toBe(1);

    expect((await a.call('POST', '/api/comments', { targetType: 'post', targetId: post.id, content: '第二条' })).status).toBe(200);
    expect(Number(server.store.db.prepare('SELECT count(*) AS c FROM comment_writes WHERE createdAt = ?').get(old)!.c)).toBe(0);
  });
});
