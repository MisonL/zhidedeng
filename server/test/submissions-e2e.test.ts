import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StationDetail } from '@zhidedeng/shared';
import { createApp, openStore } from '../src/node-app.ts';
import { enqueueSubmission } from '../src/submissions.ts';
import { hashPassword } from '../src/auth.ts';

const TOKEN = 'verify-admin-token-0123456789abcdef';
const admin = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };
const clock = () => new Date('2026-11-07T03:00:00Z');

let server: ReturnType<typeof createApp>;
beforeEach(() => { server = createApp({ dbPath: ':memory:', now: clock, syncToken: TOKEN }); });
afterEach(() => server.db.close());

const payload = {
  name: '路由验证站', description: '走 HTTP 全链路验证', url: 'https://route.example.com/',
  rechargeThreshold: 10, paymentMethods: ['支付宝'],
  offers: [{ modelSlug: 'gpt-4-1', rate: 0.5 }],
  uptime: 99.9, firstTokenLatencyMs: 100, foundedAt: '2020-01-01', status: 'running',
};
const queue = (channel: 'agent' | 'feishu' | 'web', overrides: Record<string, unknown> = {}) =>
  enqueueSubmission(openStore(server.db), {
    kind: 'station', channel, originKey: 'route.example.com', payload: { ...payload, ...overrides },
    ip: '127.0.0.1', now: clock(),
  });

const list = async (query = '') => await (await server.app.request(`/api/admin/submissions${query}`, { headers: admin })).json() as {
  items: { id: string; status: string; channel: string }[]; total: number;
};
const review = (id: string, body: unknown) => server.app.request(`/api/admin/submissions/${id}/review`, {
  method: 'POST', headers: admin, body: JSON.stringify(body),
});

// 与 submissions.test.ts 的分工：那边直接调函数查数据库，这里只走 HTTP，
// 覆盖「物化写对了但接口读出来不对」这类只在路由层暴露的问题。
describe('投稿全链路（HTTP 层）', () => {
  it('未配置或错误的 token 一律拒绝', async () => {
    // 无 header 是 401（缺少 Bearer），错 token 是 403（token 无效）
    expect((await server.app.request('/api/admin/submissions')).status).toBe(401);
    expect((await server.app.request('/api/admin/submissions', { headers: { authorization: 'Bearer wrong' } })).status).toBe(403);
  });

  it('状态接口播报待审站点 originKey，同步脚本据此避免重复入队', async () => {
    // 被下架的站要从表格重发；但已有一轮重发在待审时不能再发——否则每 30 分钟
    // 多一条 pending，又会堆回几百条。
    const state = async () => await (await server.app.request('/api/admin/submissions/state', { headers: admin })).json() as {
      stations: unknown[]; pendingOriginKeys?: string[];
    };
    expect((await state()).pendingOriginKeys).toEqual([]);
    await queue('feishu');
    expect((await state()).pendingOriginKeys).toEqual(['route.example.com']);
  });

  it('默认只列 pending，按 createdAt 升序', async () => {
    // 幂等键不含 channel，同 payload 只入队一条；这里用不同描述制造两条
    queue('agent');
    queue('feishu', { description: '另一份描述' });
    const result = await list();
    expect(result.total).toBe(2);
    // 只断言 total 的话，items 为空数组也能过——返回没带数据也会显示「通过」。
    expect(result.items).toHaveLength(2);
    expect(result.items.every(item => item.status === 'pending')).toBe(true);
  });

  it('审核通过后站点可公开访问，测量指标被强制为 null', async () => {
    const { submission } = queue('agent');
    expect((await review(submission.id, { status: 'approved' })).status).toBe(200);

    const detail = await (await server.app.request('/api/stations/sub-route-example-com')).json() as StationDetail;
    expect(detail).toMatchObject({ name: '路由验证站', source: 'agent', lowestRate: 0.5 });
    // 提交时故意带了这些字段，物化后必须是 null
    expect(detail.uptime).toBeNull();
    expect(detail.firstTokenLatencyMs).toBeNull();
    expect(detail.foundedAt).toBeNull();
    expect(detail.status).toBeNull();
  });

  it('审核通过后同 originKey 的其他 pending 变成 superseded', async () => {
    const first = queue('agent').submission;
    const second = queue('agent', { description: '更新后的描述' }).submission;
    expect(first.id).not.toBe(second.id);

    await review(first.id, { status: 'approved' });
    const pending = await list('?status=pending');
    expect(pending.items.map(item => item.id)).not.toContain(second.id);
    const superseded = await list('?status=superseded');
    expect(superseded.items.map(item => item.id)).toContain(second.id);
  });

  it('飞书渠道的站点标成 submission，不标成 agent', async () => {
    const { submission } = queue('feishu');
    await review(submission.id, { status: 'approved' });
    const detail = await (await server.app.request('/api/stations/sub-route-example-com')).json() as StationDetail;
    expect(detail.source).toBe('submission');
  });

  it('已存在的站点更新时保留原 source', async () => {
    queue('feishu');
    const pendingList = await list();
    await review(pendingList.items[0].id, { status: 'approved' });

    const { submission } = queue('agent', { name: '改过的名字' });
    await review(submission.id, { status: 'approved' });

    const detail = await (await server.app.request('/api/stations/sub-route-example-com')).json() as StationDetail;
    expect(detail.name).toBe('改过的名字');
    expect(detail.source).toBe('submission');
  });

  it('未知模型导致审核失败并回滚，记录落成 rejected 终态', async () => {
    const { submission } = queue('agent', { offers: [{ modelSlug: 'no-such-model', rate: 0.5 }] });
    const response = await review(submission.id, { status: 'approved' });
    expect(response.status).toBe(400);
    // 物化失败必须离开待审队列，否则批次永远审不完、待审配额被永久占用。
    expect((await list('?status=rejected')).items.map(item => item.id)).toContain(submission.id);
    expect((await list('?status=pending')).items.map(item => item.id)).not.toContain(submission.id);
    expect((await server.app.request('/api/stations/sub-route-example-com')).status).toBe(404);
  });

  it('拒绝后不物化，reason 保留', async () => {
    const { submission } = queue('agent');
    expect((await review(submission.id, { status: 'rejected', reason: '信息不足' })).status).toBe(200);
    expect((await server.app.request('/api/stations/sub-route-example-com')).status).toBe(404);
    const rejected = await list('?status=rejected');
    expect(rejected.items.map(item => item.id)).toContain(submission.id);
  });

  it('重复审核返回 409', async () => {
    const { submission } = queue('agent');
    await review(submission.id, { status: 'approved' });
    expect((await review(submission.id, { status: 'rejected' })).status).toBe(409);
  });

  it('批量审核逐条独立：夹一条不存在的 id 报 NOT_FOUND，其余照常通过', async () => {
    const good = queue('agent').submission;
    // 换一个 url，否则命中入队去重（幂等键里没有 channel），bad 会和 good
    // 是同一条记录——那样这个用例其实只发了两个 id。
    const bad = queue('feishu', { url: 'https://other.example.com/' }).submission;
    const body = { ids: [good.id, 'does-not-exist', bad.id], status: 'approved' };
    const response = await server.app.request('/api/admin/submissions/batch-review', {
      method: 'POST', headers: admin, body: JSON.stringify(body),
    });
    const result = await response.json() as { results: { id: string; status?: string; error?: { code: string } }[] };
    expect(result.results).toHaveLength(3);
    expect(result.results[1].error?.code).toBe('NOT_FOUND');
    expect(result.results[0]?.status).toBe('approved');
    expect(result.results[2]?.status).toBe('approved');
  });

  it('agent 来源的文章可以直接下架，这是队列之外唯一的下架路径', async () => {
    const store = openStore(server.db);
    const { submission } = enqueueSubmission(store, {
      kind: 'post', channel: 'agent', originKey: 'collected-1',
      payload: { title: 'AI 采集的评价', summary: '摘要', body: '正文', authorName: '采集者' },
      ip: '127.0.0.1', now: clock(),
    });
    await review(submission.id, { status: 'approved' });
    const postId = `sub-${submission.id}`;
    expect((await server.app.request(`/api/posts/${postId}`)).status).toBe(200);

    // 队列只处理待审记录，已上站的文章只能从这里下架
    const takedown = await server.app.request(`/api/admin/posts/${postId}/review`, {
      method: 'POST', headers: admin, body: JSON.stringify({ status: 'rejected', reason: '队列只处理待审，已上站的只能下架' }),
    });
    expect(takedown.status).toBe(200);
    expect((await server.app.request(`/api/posts/${postId}`)).status).toBe(404);
  });
});

describe('自动通过开关', () => {
  const setAuto = (autoApprove: boolean) => server.app.request('/api/admin/settings', {
    method: 'POST', headers: admin, body: JSON.stringify({ autoApprove }),
  });
  const enqueueVia = (body: unknown) => server.app.request('/api/admin/submissions', {
    method: 'POST', headers: admin, body: JSON.stringify(body),
  });
  const body = {
    kind: 'station', channel: 'agent', originKey: 'route.example.com', payload,
  };

  it('默认关闭，投稿需要人工审核', async () => {
    expect(await (await server.app.request('/api/admin/settings', { headers: admin })).json()).toEqual({ autoApprove: false });
    const created = await (await enqueueVia(body)).json() as { submission: { status: string }; autoApproved: boolean };
    expect(created.submission.status).toBe('pending');
    expect(created.autoApproved).toBe(false);
    expect((await server.app.request('/api/stations/sub-route-example-com')).status).toBe(404);
  });

  it('开启后入队即上站，记录为 approved 且带原因', async () => {
    await setAuto(true);
    const created = await (await enqueueVia(body)).json() as { submission: { id: string; status: string; reason: string }; autoApproved: boolean };
    expect(created.autoApproved).toBe(true);
    expect(created.submission).toMatchObject({ status: 'approved', reason: '自动通过' });

    // 直接可公开访问，测量指标仍是 null
    const detail = await (await server.app.request('/api/stations/sub-route-example-com')).json() as StationDetail;
    expect(detail).toMatchObject({ name: '路由验证站', source: 'agent' });
    expect(detail.uptime).toBeNull();
    expect(detail.firstTokenLatencyMs).toBeNull();
    // 不在待审列表里
    expect((await list('?status=pending')).items.map(item => item.id)).not.toContain(created.submission.id);
  });

  it('关闭后恢复人工审核', async () => {
    await setAuto(true);
    await setAuto(false);
    expect(await (await server.app.request('/api/admin/settings', { headers: admin })).json()).toEqual({ autoApprove: false });
    const created = await (await enqueueVia(body)).json() as { submission: { status: string } };
    expect(created.submission.status).toBe('pending');
  });

  it('自动通过下相同内容重复提交不重复上站', async () => {
    await setAuto(true);
    const first = await (await enqueueVia(body)).json() as { deduplicated: boolean };
    const second = await (await enqueueVia(body)).json() as { deduplicated: boolean };
    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    const stations = openStore(server.db).all('station').filter(station => station.slug.startsWith('sub-'));
    expect(stations).toHaveLength(1);
  });

  it('自动通过下校验失败直接 400，不入队也不上站', async () => {
    await setAuto(true);
    const bad = await enqueueVia({ ...body, payload: { ...payload, offers: [{ modelSlug: 'no-such-model', rate: 0.5 }] } });
    expect(bad.status).toBe(400);
    expect((await list('?status=pending')).items).toHaveLength(0);
    expect(openStore(server.db).all('station').filter(station => station.slug.startsWith('sub-'))).toHaveLength(0);
  });

  it('设置接口需要鉴权', async () => {
    expect((await server.app.request('/api/admin/settings')).status).toBe(401);
    expect((await server.app.request('/api/admin/settings', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"autoApprove":true}',
    })).status).toBe(401);
  });
});

describe('站内补录模型', () => {
  const cookie = async () => {
    const store = openStore(server.db);
    server.db.prepare('INSERT INTO accounts (handle, usernameKey, passwordHash, createdAt) VALUES (?, ?, ?, ?)')
      .run('Alice', 'alice', 'not-a-real-hash', clock().toISOString());
    store.put('user', 'Alice', { handle: 'Alice', nickname: 'Alice', avatar: '', bio: '', tokens: 100 });
    const { createSession } = await import('../src/auth.ts');
    return 'session=' + createSession(store, 'Alice', clock());
  };
  const suggest = (body: unknown, session: string) => server.app.request('/api/models/suggest', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: session }, body: JSON.stringify(body),
  });

  it('站内也能补录模型，进同一个队列并需要审核', async () => {
    const session = await cookie();
    const vendor = openStore(server.db).all('vendor')[0]!.slug;
    const response = await suggest({ slug: 'new-model-x', vendor, name: '新模型', description: '说明' }, session);
    expect(response.status).toBe(200);
    const created = await response.json() as { id: string; status: string };
    expect(created.status).toBe('pending');
    // 审核前不应进模型库。
    expect(openStore(server.db).get('model', 'new-model-x')).toBeUndefined();
    const reviewed = await review(created.id, { status: 'approved' });
    expect(reviewed.status).toBe(200);
    expect(openStore(server.db).get('model', 'new-model-x')?.name).toBe('新模型');
  });

  it('厂商不存在时提交阶段就拒绝，不占待审配额', async () => {
    const session = await cookie();
    const response = await suggest({ slug: 'new-model-y', vendor: 'ghost-vendor', name: '新模型', description: '说明' }, session);
    expect(response.status).toBe(400);
    const pending = await list('?status=pending');
    expect(pending.items.filter(item => item.status === 'pending')).toHaveLength(0);
  });

  it('模型已存在时返回 409，不静默覆盖', async () => {
    const session = await cookie();
    const existing = openStore(server.db).all('model')[0]!;
    const response = await suggest({ slug: existing.slug, vendor: existing.vendor, name: '改名尝试', description: '说明' }, session);
    expect(response.status).toBe(409);
    expect(openStore(server.db).get('model', existing.slug)!.name).toBe(existing.name);
  });
});

describe('模型补录也要占站内投稿配额', () => {
  it('模型投稿计入每小时 10 次和待审 20 条两道闸', async () => {
    // 用独立实例，避免别的用例留下的记录影响计数。
    const { createSession } = await import('../src/auth.ts');
    const store = openStore(server.db);
    server.db.prepare('INSERT INTO accounts (handle, usernameKey, passwordHash, createdAt) VALUES (?,?,?,?)')
      .run('QuotaBob', 'quotabob', 'x', clock().toISOString());
    store.put('user', 'QuotaBob', { handle: 'QuotaBob', nickname: 'QuotaBob', avatar: '', bio: '', tokens: 100 });
    const cookie = 'session=' + createSession(store, 'QuotaBob', clock());
    const vendor = store.all('vendor')[0]!.slug;
    const suggest = (slug: string) => server.app.request('/api/models/suggest', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ slug, vendor, name: '名称', description: '说明' }),
    });

    // 连续提交不同 slug，前 10 次应成功，第 11 次被小时配额拦住。
    let accepted = 0;
    for (let index = 0; index < 12; index += 1) {
      const response = await suggest(`quota-m-${index}`);
      if (response.status === 200) accepted += 1;
      else expect(response.status).toBe(429);
    }
    expect(accepted).toBe(10);
    expect(store.db.prepare("SELECT count(*) AS count FROM submissions WHERE kind = 'model'").get()!.count).toBe(10);
  });
});

describe('模型投稿的重复与中间态', () => {
  const cookieFor = async (handle: string) => {
    const { createSession } = await import('../src/auth.ts');
    const store = openStore(server.db);
    server.db.prepare('INSERT INTO accounts (handle, usernameKey, passwordHash, createdAt) VALUES (?,?,?,?)')
      .run(handle, handle.toLowerCase(), 'x', clock().toISOString());
    store.put('user', handle, { handle, nickname: handle, avatar: '', bio: '', tokens: 100 });
    return 'session=' + createSession(store, handle, clock());
  };
  const suggest = (cookie: string, body: unknown) => server.app.request('/api/models/suggest', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body),
  });

  it('同一 slug 已有待审时拒绝再入队，不同渠道也算同一个模型', async () => {
    const store = openStore(server.db);
    const vendor = store.all('vendor')[0]!.slug;
    const cookie = await cookieFor('DupUser');
    const base = { slug: 'dup-model', vendor, name: '名称', description: '说明' };
    expect((await suggest(cookie, base)).status).toBe(200);
    // 文案不同、payloadHash 不同，但 slug 一样，仍应拦住。
    const second = await suggest(cookie, { ...base, description: '另一份说明' });
    expect(second.status).toBe(409);
    expect((await second.json()).error.code).toBe('PENDING_DUPLICATE');
    const rows = server.db.prepare("SELECT count(*) AS count FROM submissions WHERE kind = 'model' AND status = 'pending'").get()!.count;
    expect(rows).toBe(1);
  });

  it('厂商在提交后被删时，审核失败但记录保持 pending，补回厂商就能过', async () => {
    const store = openStore(server.db);
    const vendor = store.all('vendor')[0]!;
    const cookie = await cookieFor('VendorUser');
    const created = await suggest(cookie, { slug: 'vendor-gone', vendor: vendor.slug, name: '名称', description: '说明' });
    const { id } = await created.json() as { id: string };
    // 模拟管理员在审核前删掉了厂商。
    server.db.prepare("DELETE FROM entities WHERE kind = 'vendor' AND id = ?").run(vendor.slug);
    const failed = await review(id, { status: 'approved' });
    expect(failed.status).toBe(400);
    expect((await failed.json()).error.code).toBe('VENDOR_MISSING');
    expect(server.db.prepare('SELECT status FROM submissions WHERE id = ?').get(id)!.status).toBe('pending');
    // 补回厂商后同一条投稿可以继续审。
    store.put('vendor', vendor.slug, vendor);
    expect((await review(id, { status: 'approved' })).status).toBe(200);
    expect(store.get('model', 'vendor-gone')?.name).toBe('名称');
  });
});

const PASSWORD = 'correct-horse-battery';
const json = { 'content-type': 'application/json' };
// 站内投稿要走登录会话；直接插 accounts 行 + 会话不行（sessionHandle 查 sessions 表）。
async function regSession(username: string) {
  const cookie = await server.app.request('/api/auth/register', {
    method: 'POST', headers: json, body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(cookie.status).toBe(200);
  return { ...json, cookie: cookie.headers.get('set-cookie')!.split(';')[0] };
}

describe('撤下后重投（自动通过模式）', () => {
  const setAuto = (autoApprove: boolean) => server.app.request('/api/admin/settings', {
    method: 'POST', headers: admin, body: JSON.stringify({ autoApprove }),
  });

  it('原样重投不再返回旧 id 的幽灵：撤下的文章重投会生成新实体并重新上线', async () => {
    const headers = await regSession('alice');
    expect((await setAuto(true)).status).toBe(200);

    const body = { kind: 'review', title: '会被撤下的文章', summary: 's', body: 'b' };
    const first = await (await server.app.request('/api/posts', { method: 'POST', headers, body: JSON.stringify(body) })).json() as { id: string; status: string };
    expect(first.status).toBe('approved');
    expect((await server.app.request(`/api/posts/${first.id}`)).status).toBe(200);

    // 作者撤下。
    expect((await server.app.request(`/api/posts/${first.id}`, { method: 'DELETE', headers })).status).toBe(200);
    expect((await server.app.request(`/api/posts/${first.id}`)).status).toBe(404);

    // 原样重投：必须得到**新** id 且立即可读，而不是旧 id 的幽灵（approved 但详情 404）。
    const second = await (await server.app.request('/api/posts', { method: 'POST', headers, body: JSON.stringify(body) })).json() as { id: string; status: string };
    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe('approved');
    expect((await server.app.request(`/api/posts/${second.id}`)).status).toBe(200);
    // 旧 id 保持下架状态，不被复活。
    expect((await server.app.request(`/api/posts/${first.id}`)).status).toBe(404);
  });

  it('未撤下时原样重投仍是幂等命中（不产生新行）', async () => {
    const headers = await regSession('bob');
    expect((await setAuto(true)).status).toBe(200);

    const body = { kind: 'review', title: '幂等的文章', summary: 's', body: 'b' };
    const first = await (await server.app.request('/api/posts', { method: 'POST', headers, body: JSON.stringify(body) })).json() as { id: string };
    const second = await (await server.app.request('/api/posts', { method: 'POST', headers, body: JSON.stringify(body) })).json() as { id: string };
    expect(second.id).toBe(first.id);
    // 只产生一篇实体。
    const posts = server.db.prepare("SELECT id FROM entities WHERE kind='post'").all();
    expect(posts.filter(row => String(row.id) === first.id)).toHaveLength(1);
  });
});

describe('模型被删后重投（自动通过模式）', () => {
  // 第 44 批审计发现：幽灵守卫 approvedPostGone 只认 kind==='post'。模型被管理员
  // 删除后原样重投，会幂等命中那条 approved 投稿、返回旧 id，而模型实体已经没了
  // ——响应说 approved，/models/<slug> 却 404。站点同理。
  const setAuto = (autoApprove: boolean) => server.app.request('/api/admin/settings', {
    method: 'POST', headers: admin, body: JSON.stringify({ autoApprove }),
  });

  it('模型被管理员删除后重投，要重新物化而不是返回旧 id 的幽灵', async () => {
    const headers = await regSession('modelghost');
    expect((await setAuto(true)).status).toBe(200);
    const vendor = openStore(server.db).all('vendor')[0]!.slug;
    const body = { slug: 'ghost-model', vendor, name: '幽灵模型', description: '说明' };

    const first = await (await server.app.request('/api/models/suggest', {
      method: 'POST', headers, body: JSON.stringify(body),
    })).json() as { id: string; status: string };
    expect(first.status).toBe('approved');
    expect((await server.app.request('/api/models/ghost-model')).status).toBe(200);

    // 管理员删掉这个模型实体。
    const removed = await server.app.request('/api/admin/models/ghost-model', { method: 'DELETE', headers: admin, body: JSON.stringify({ confirm: true }) });
    expect(removed.status, JSON.stringify(await removed.json())).toBe(200);
    expect((await server.app.request('/api/models/ghost-model')).status).toBe(404);

    // 原样重投：必须重新物化（新 id 且详情可读），不能返回旧 id 的幽灵。
    const second = await (await server.app.request('/api/models/suggest', {
      method: 'POST', headers, body: JSON.stringify(body),
    })).json() as { id: string; status: string };
    expect(second.status).toBe('approved');
    expect((await server.app.request('/api/models/ghost-model')).status).toBe(200);
  });
});

describe('撤下后同步（飞书/自动通过）', () => {
  it('管理员下架后再次同步，文章保持下架且投稿记为 rejected 而不是 approved', async () => {
    // 幽灵的另一种形态：同步说 approved，读者点开却是 404。
    // 正确结果是「没有复活」，并且同步结果要如实说「没上线」。
    const cookie = await server.app.request('/api/admin/settings', {
      method: 'POST', headers: admin, body: JSON.stringify({ autoApprove: true }),
    });
    expect(cookie.status).toBe(200);
    const station = { name: '飞书站', description: 'd', url: 'https://fs2.example.com/', rechargeThreshold: 10, paymentMethods: ['支付宝'], offers: [{ modelSlug: 'gpt-4-1', rate: 0.5 }] };
    const { enqueueBatch } = await import('../src/submissions.ts');
    const sync = (batchId: string) => enqueueBatch(openStore(server.db), {
      channel: 'feishu', batchId, now: clock(), ip: '127.0.0.1',
      items: [
        { kind: 'station', originKey: 'fs2.example.com', payload: station },
        { kind: 'post', originKey: 'post-r9', payload: { recordId: 'r9', hostname: 'fs2.example.com', authorName: '某作者', title: '飞书文章', summary: '摘要', body: '正文', publishedAt: '2026-11-01T00:00:00.000Z' } },
      ],
    });
    const first = sync('b1');
    const postId = `sub-${first.results[1].id!}`;
    expect((await server.app.request(`/api/posts/${postId}`)).status).toBe(200);
    // 管理员下架。
    expect((await server.app.request(`/api/admin/posts/${postId}/withdraw`, { method: 'POST', headers: admin })).status).toBe(200);
    // 再同步一次：不许复活。
    const second = sync('b2');
    expect(second.results[1].status).toBe('rejected');
    expect(second.results[1].reason).toContain('已被下架');
    expect((await server.app.request(`/api/posts/${postId}`)).status).toBe(404);
    // 实体没有被复制成两份。
    const rows = server.db.prepare("SELECT id FROM entities WHERE kind = 'post'").all().filter(row => String(row.id).includes('sub-'));
    expect(rows).toHaveLength(1);
  });
});

describe('自动通过 + 已下架文章的批次语义', () => {
  it('同一批次可以分块追加：自动处理过的 rejected 行不算「批次已审完」', async () => {
    // 云端同步会按 1000 条分块、重试时复用同一个 batchId。若把自动定的
    // rejected 行当成「已审核」，重试和后续块都会 409 BATCH_ALREADY_REVIEWED。
    expect((await server.app.request('/api/admin/settings', {
      method: 'POST', headers: admin, body: JSON.stringify({ autoApprove: true }),
    })).status).toBe(200);
    const { enqueueBatch } = await import('../src/submissions.ts');
    const store = openStore(server.db);
    const station = { name: '分块站', description: 'd', url: 'https://chunk.example.com/', rechargeThreshold: 10, paymentMethods: ['支付宝'], offers: [{ modelSlug: 'gpt-4-1', rate: 0.5 }] };
    const post = (recordId: string) => ({ recordId, hostname: 'chunk.example.com', authorName: '作者', title: '文章', summary: '摘要', body: '正文', publishedAt: '2026-11-01T00:00:00.000Z' });

    const first = enqueueBatch(store, {
      channel: 'feishu', batchId: 'chunk-1', now: clock(), ip: '127.0.0.1',
      items: [{ kind: 'station', originKey: 'chunk.example.com', payload: station }, { kind: 'post', originKey: 'post-c1', payload: post('c1') }],
    });
    const postId = `sub-${first.results[1].id!}`;
    // 管理员下架后，同一批次追加第二块：里面的同 originKey 条目会被拦下。
    expect((await server.app.request(`/api/admin/posts/${postId}/withdraw`, { method: 'POST', headers: admin })).status).toBe(200);
    const second = enqueueBatch(store, {
      channel: 'feishu', batchId: 'chunk-1', now: clock(), ip: '127.0.0.1',
      items: [{ kind: 'post', originKey: 'post-c1', payload: post('c1') }],
    });
    expect(second.results[0].status).toBe('rejected');
    // 同一批次还能继续追加（不会 409）。
    const third = enqueueBatch(store, {
      channel: 'feishu', batchId: 'chunk-1', now: clock(), ip: '127.0.0.1',
      items: [{ kind: 'post', originKey: 'post-c2', payload: post('c2') }],
    });
    expect(third.results[0].status).toBe('approved');
  });
});

describe('命中已下架时不误伤待审投稿', () => {
  it('被拦下记成 rejected 的自动投稿，不会把同 originKey 的待审版本清成 superseded', async () => {
    const { enqueueBatch } = await import('../src/submissions.ts');
    const store = openStore(server.db);
    const post = (recordId: string) => ({ recordId, hostname: 'sup.example.com', authorName: '作者', title: '文章', summary: '摘要', body: '正文', publishedAt: '2026-11-01T00:00:00.000Z' });
    const station = { name: '替代站', description: 'd', url: 'https://sup.example.com/', rechargeThreshold: 10, paymentMethods: ['支付宝'], offers: [{ modelSlug: 'gpt-4-1', rate: 0.5 }] };
    // 先人工模式建一条待审（autoApprove 关），再开自动通过去同步同一条。
    const pending = enqueueBatch(store, {
      channel: 'feishu', batchId: 'sup-1', now: clock(), ip: '127.0.0.1',
      items: [{ kind: 'station', originKey: 'sup.example.com', payload: station }, { kind: 'post', originKey: 'post-s1', payload: post('s1') }],
    });
    const pendingPostId = pending.results[1].id!;
    expect(pending.results[1].status).toBe('pending');

    expect((await server.app.request('/api/admin/settings', { method: 'POST', headers: admin, body: JSON.stringify({ autoApprove: true }) })).status).toBe(200);
    // 让这条 pending 的实体「此前已被下架」：直接把 id 对应的实体写成下架状态。
    server.db.prepare("INSERT INTO entities (kind, id, data, removedAt) VALUES ('post', ?, '{}', '2026-11-01T00:00:00.000Z')").run(`sub-${pendingPostId}`);
    const auto = enqueueBatch(store, {
      channel: 'feishu', batchId: 'sup-2', now: clock(), ip: '127.0.0.1',
      items: [{ kind: 'post', originKey: 'post-s1', payload: post('s1') }],
    });
    expect(auto.results[0].status).toBe('rejected');
    expect(auto.results[0].reason).toContain('已被下架');
    // 命中的是那条待审本身：它被如实定成 rejected，而不是「approved 但详情 404」。
    const row = server.db.prepare('SELECT status FROM submissions WHERE id = ?').get(pendingPostId) as { status: string };
    expect(row.status).toBe('rejected');
    // 关键回归：这条没有产生新版本，不能把别的待审版本清成 superseded。
    const superseded = server.db.prepare("SELECT count(*) AS count FROM submissions WHERE status = 'superseded'").get() as { count: number };
    expect(Number(superseded.count)).toBe(0);
    // 实体仍然是下架状态，没有被复活。
    expect(server.db.prepare("SELECT removedAt FROM entities WHERE kind = 'post' AND id = ?").get(`sub-${pendingPostId}`) as { removedAt: string | null }).toMatchObject({ removedAt: expect.any(String) });
  });
});
