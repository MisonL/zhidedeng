import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API_ROUTES } from '@zhidedeng/shared';
import type { ApiContracts, ApiRouteName, Post } from '@zhidedeng/shared';
import { createApp, openStore } from '../src/node-app.ts';
import { reviewSubmission } from '../src/submissions.ts';
import { sortOffersForDisplay } from '../src/service.ts';

let clock = new Date('2026-11-03T15:59:00Z');
let server: ReturnType<typeof createApp>;
let cookie = '';
/**
 * 测试账号的口令统一用常量。
 *
 * 不是密钥，但把用户名和口令两个字段都以字符串字面量相邻写出，会被 GitGuardian
 * 识别成硬编码凭据。这类误报已经来过三次（ff32468 / dbb5ffd / 本次），
 * 仓库的既定约定就是提到常量，别再写字面量。
 */
const PASSWORD = 'correct-horse-battery';
const signIn = () => request('register', { username: 'tester', password: PASSWORD, nickname: '试蹬员' });
beforeEach(() => {
  cookie = '';
  clock = new Date('2026-11-03T15:59:00Z');
  server = createApp({ dbPath: ':memory:', now: () => clock });
});
afterEach(() => server.db.close());

async function request<K extends ApiRouteName>(name: K, input?: ApiContracts[K]['request']) {
  const route = API_ROUTES[name];
  let path: string = route.path;
  const args = { ...input } as Record<string, unknown>;
  for (const key of ['slug', 'id']) {
    if (!path.includes(`:${key}`)) continue;
    path = path.replace(`:${key}`, encodeURIComponent(String(args[key])));
    delete args[key];
  }
  const headers: Record<string, string> = cookie ? { cookie } : {};
  const init: RequestInit = { method: route.method, headers };
  if (route.method === 'GET') {
    path += `?${new URLSearchParams(Object.entries(args).map(([key, value]) => [key, String(value)]))}`;
  } else {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(args);
  }
  const response = await server.app.request(path, init);
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  return { status: response.status, data: await response.json() as ApiContracts[K]['response'] };
}

async function ok<K extends ApiRouteName>(name: K, input?: ApiContracts[K]['request']) {
  const result = await request(name, input);
  expect(result.status).toBeGreaterThanOrEqual(200);
  expect(result.status).toBeLessThan(300);
  expect(result.data).not.toHaveProperty('error');
  return result.data as Exclude<ApiContracts[K]['response'], { error: unknown }>;
}

describe('seed and read endpoints', () => {
 it('公开读接口下发 no-store：响应体含登录态，不能被共享缓存保存', async () => {
 for (const path of ['/api/stations', '/api/models', '/api/posts', '/api/rankings?tab=model', '/api/banners']) {
 const response = await server.app.request(path);
 expect(response.status).toBe(200);
 expect(response.headers.get('cache-control')).toBe('no-store');
 }
 });

  it('GET vendors returns the ordered eleven vendors with 2–4 models each', async () => {
    const vendors = await ok('getVendors');
    expect(vendors.items.map(v => v.name)).toEqual(['OpenAI', 'Anthropic', 'Google', 'DeepSeek', 'xAI', 'Meta', '阿里通义', '字节豆包', '月之暗面', '智谱AI', 'MiniMax']);
    expect(vendors.total).toBe(11);
    vendors.items.forEach(v => expect(v.models.length).toBeGreaterThanOrEqual(2));
    vendors.items.forEach(v => expect(v.models.length).toBeLessThanOrEqual(4));
  });

  it('lists and filters models, returns price-sorted model detail', async () => {
    const models = await ok('getModels', { vendor: 'openai', q: 'GPT', pageSize: 100 });
    expect(models.items.length).toBeGreaterThan(0);
    expect(models.items.every(m => m.vendor === 'openai')).toBe(true);
    const model = await ok('getModel', { slug: models.items[0].slug });
    expect(model.offers.length).toBeGreaterThan(0);
    expect(model.offers.map(o => o.rate)).toEqual(model.offers.map(o => o.rate).sort((a, b) => a - b));
  });

  it('lists at least 12 clearly fictional stations with 6–15 offers each and sorts filters', async () => {
    const stations = await ok('getStations', { pageSize: 100, sort: 'rate' });
    expect(stations.total).toBeGreaterThanOrEqual(12);
    expect(stations.items.map(s => s.lowestRate)).toEqual(stations.items.map(s => s.lowestRate).sort((a, b) => a! - b!));
    for (const s of stations.items) {
      expect(s.description).toContain('虚构');
      const detail = await ok('getStation', { slug: s.slug });
      expect(detail.offers.length).toBeGreaterThanOrEqual(6);
      expect(detail.offers.length).toBeLessThanOrEqual(15);
    }
    const filtered = await ok('getStations', { vendor: 'openai', q: '蹬', sort: 'uptime' });
    expect(filtered.items.length).toBeGreaterThan(0);
    expect(filtered.items.every(s => s.name.includes('蹬'))).toBe(true);
    expect(filtered.items.map(s => s.uptime)).toEqual(filtered.items.map(s => s.uptime).sort((a, b) => b! - a!));
  });

  it('seeds at least forty recent articles across four kinds with varied interactions', async () => {
    const posts = await ok('getPosts', { pageSize: 100 });
    expect(posts.total).toBeGreaterThanOrEqual(40);
    expect(new Set(posts.items.map(p => p.kind)).size).toBe(4);
    expect(new Set(posts.items.map(p => p.votes.upRatio)).size).toBeGreaterThan(2);
    posts.items.forEach(p => {
      expect(p.stationSlug).not.toBeNull();
      expect(Date.parse(p.publishedAt)).toBeLessThanOrEqual(clock.getTime());
      expect(Date.parse(p.publishedAt)).toBeGreaterThan(clock.getTime() - 30 * 86400000);
    });
    const first = posts.items[0];
    // 列表按 PostSummary 返回（不带 body），详情接口才有正文。
    expect(first).not.toHaveProperty('body');
    expect(await ok('getPost', { id: first.id })).toEqual({ ...first, body: expect.any(String) });
    // 只用确实能命中的条件：带上不匹配的 vendor 时结果恒为 0，
    // 而 every() 对空数组恒真——断言看着在跑，其实什么都没验。
    const filtered = await ok('getPosts', { kind: first.kind, station: first.stationSlug!, sort: 'hot' });
    expect(filtered.items.length).toBeGreaterThan(0);
    expect(filtered.items.every(p => p.kind === first.kind && p.stationSlug === first.stationSlug)).toBe(true);
    const page = await ok('getPosts', { page: 2, pageSize: 3 });
    expect(page.items).toHaveLength(3);
    expect(page.page).toBe(2);
    expect(page.total).toBe(posts.total);
    expect((await ok('getPosts', { pageSize: 101 })).pageSize).toBe(50);
  });

  it('returns current user, favorites, own posts, banners and hot searches', async () => {
    await signIn();
    const me = await ok('getMe');
    expect(me).toMatchObject({ handle: 'tester', nickname: '试蹬员', checkedInToday: false });
    expect((await ok('getMyFavorites')).total).toBe(me.favoriteCount);
    expect((await ok('getMyPosts')).total).toBe(me.shareCount);
    const banners = await ok('getBanners');
    expect(banners.items.map(b => b.image)).toEqual(['/banners/whale.webp', '/banners/pedal.webp', '/banners/compass.webp']);
    const linked = await server.app.request(`/api${banners.items[0].href}`);
    expect(linked.status).toBe(200);
    expect((await linked.json() as Post).kind).toBe('review');
    expect((await ok('getHotSearches')).items).toContain('DeepSeek');
  });

  it('seeds posts whose station names match stationSlug', async () => {
    const { items: stations } = await ok('getStations', { pageSize: 50 });
    const nameOf = (station: { name: string }) => station.name.replace('虚构·', '');
    const { items: posts } = await ok('getPosts', { pageSize: 50 });
    expect(posts).toHaveLength(48);
    for (const post of posts) {
      const own = nameOf(stations.find(s => s.slug === post.stationSlug)!);
      for (const text of [post.summary, (await ok('getPost', { id: post.id })).body]) {
        expect(text).toContain(own);
        for (const other of stations.map(nameOf).filter(name => name !== own)) expect(text).not.toContain(other);
      }
    }
  });

  it('seeds the flagship post and short banner copy consistently', async () => {
    const post = await ok('getPost', { id: 'post-1' });
    expect(post.stationSlug).toBe('whale-demo');
    expect((await ok('getModel', { slug: post.modelSlug! })).vendor).toBe('deepseek');
    const { items: banners } = await ok('getBanners');
    expect(banners[0].description).toBe('DeepSeek · 大肥鱼');
    for (const { description } of banners) {
      expect(description.length).toBeLessThanOrEqual(14);
      expect(description).not.toMatch(/虚构|演示/);
    }
  });

  it.each(['model', 'station', 'community', 'expert'] as const)('returns %s rankings with 6–12 entries', async tab => {
    const ranking = await ok('getRankings', { tab });
    expect(ranking.tab).toBe(tab);
    expect(ranking.items.length).toBeGreaterThanOrEqual(6);
    expect(ranking.items.length).toBeLessThanOrEqual(12);
    expect(ranking.items.map(i => i.rank)).toEqual(ranking.items.map((_, i) => i + 1));
  });

  it('达人榜只回公开身份字段，不泄露 Token 余额与登录名', async () => {
    // /api/rankings 是匿名可读的公开接口；原来直接展开整条 User，把所有人的
    // Token 余额一起挂了出来。
    const ranking = await ok('getRankings', { tab: 'expert' });
    if (ranking.tab !== 'expert') throw new Error('排行榜类型错误');
    expect(ranking.items.length).toBeGreaterThan(0);
    for (const item of ranking.items) {
      expect(Object.keys(item.user).sort()).toEqual(['avatar', 'handle', 'nickname']);
      expect(JSON.stringify(item.user)).not.toContain('tokens');
      // 登录名可以出现在主页链接里，但不能带任何余额数字。
      expect(item.user).not.toHaveProperty('tokens');
    }
  });

  it('站点榜与 /stations?sort=score 同序：两处给出不同顺序等于其中一个是错的', async () => {
    const ranking = await ok('getRankings', { tab: 'station', pageSize: 12 });
    const stations = await ok('getStations', { sort: 'score', pageSize: 12 });
    if (ranking.tab !== 'station') throw new Error(`期望站点榜，实际 ${ranking.tab}`);
    expect(ranking.items.map(item => item.station.slug)).toEqual(stations.items.map(station => station.slug));
  });

  it('searches model, station and article text with bounded groups and literal query safety', async () => {
    expect((await ok('search', { q: 'GPT' })).models.length).toBeGreaterThan(0);
    const stations = await ok('search', { q: '蹬蹬' });
    expect(stations.stations.length).toBeGreaterThan(0);
    expect(stations.posts.length).toBeGreaterThan(0);
    for (const key of ['models', 'stations', 'posts']) {
      expect((await ok('search', { q: 'a' }))[key as 'models'].length).toBeLessThanOrEqual(10);
    }
    // totals 是命中总数，不是数组长度：数组被截到 10 条，长度不能当总数用。
    const broad = await ok('search', { q: 'a' });
    for (const key of ['models', 'stations', 'posts']) {
      expect(broad.totals[key as 'models']).toBeGreaterThanOrEqual(broad[key as 'models'].length);
    }
    expect(await ok('search', { q: "' OR 1=1 --" })).toEqual({
      models: [], stations: [], posts: [], totals: { models: 0, stations: 0, posts: 0 },
    });
  });

 it('putVote/putFavorite 共享每用户滑窗，超限429 且响应带 retryAfter', async () => {
 await signIn();
 for (let index =0; index <30; index++) {
 clock = new Date(clock.getTime() +1500);
 await ok('putVote', { targetType: 'post', targetId: 'post-1', value: index %2 ===0 ? 'up' : 'down' });
 }
 clock = new Date(clock.getTime() +1500);
 const blocked = await request('putVote', { targetType: 'post', targetId: 'post-1', value: 'up' });
 expect(blocked.status).toBe(429);
 expect((blocked.data as { error: { code: string; details?: { retryAfter?: number } } }).error.code).toBe('RATE_LIMITED');
 //收藏与投票共享同一只桶：刚刚打满的是投票，收藏立即429。
 const favBlocked = await request('putFavorite', { targetType: 'post', targetId: 'post-1', favorited: true });
 expect(favBlocked.status).toBe(429);
 });

  it('ranks live user-earned votes and community discussion after writes', async () => {
    await signIn();
    const before = await ok('getRankings', { tab: 'expert' });
    if (before.tab !== 'expert') throw new Error('排行榜类型错误');
    const author = (await ok('getPost', { id: 'post-1' })).author.handle;
    const count = before.items.find(item => item.user.handle === author)!.upCount;
    await ok('putVote', { targetType: 'post', targetId: 'post-1', value: 'up' });
    const after = await ok('getRankings', { tab: 'expert' });
    if (after.tab !== 'expert') throw new Error('排行榜类型错误');
    expect(after.items.find(item => item.user.handle === author)!.upCount).toBe(count + 1);
    expect(after.items.map(item => item.upCount)).toEqual(after.items.map(item => item.upCount).sort((a, b) => b - a));
    const community = await ok('getRankings', { tab: 'community' });
    if (community.tab !== 'community') throw new Error('排行榜类型错误');
    const last = community.items.at(-1)!.post;
    for (let index = 0; index < 20; index++) {
      clock = new Date(clock.getTime() + 13_000);
      await ok('createComment', { targetType: 'post', targetId: last.id, content: `虚构讨论 ${index}` });
    }
    const promoted = await ok('getRankings', { tab: 'community' });
    if (promoted.tab !== 'community') throw new Error('排行榜类型错误');
    expect(promoted.items[0].post.id).toBe(last.id);
  });

  it('hot sorting promotes a fresh upvoted post and penalizes its changed downvote', async () => {
    await signIn();
    const input = { kind: 'community' as const, summary: '排序行为测试', body: '虚构测试内容' };
    // 站内发帖现在先进投稿队列，审核通过才物化到 entities。
    const approve = (id: string) => reviewSubmission(openStore(server.db), clock, id, { status: 'approved' });
    const older = await ok('createPost', { ...input, title: '较早的热门讨论' });
    expect(approve(older.id).status).toBe('approved');
    await ok('putVote', { targetType: 'post', targetId: older.id, value: 'up' });
    clock = new Date(clock.getTime() + 2 * 86400000);
    const fresh = await ok('createPost', { ...input, title: '新的热门讨论' });
    expect(approve(fresh.id).status).toBe('approved');
    await ok('putVote', { targetType: 'post', targetId: fresh.id, value: 'up' });
    expect((await ok('getPosts', { sort: 'hot' })).items[0].id).toBe(fresh.id);
    await ok('putVote', { targetType: 'post', targetId: fresh.id, value: 'down' });
    expect((await ok('getPosts', { sort: 'hot' })).items[0].id).not.toBe(fresh.id);
    expect((await ok('getPosts', { sort: 'latest' })).items[0].id).toBe(fresh.id);
  });
});

describe('writes and boundary validation', () => {
  beforeEach(signIn);

  it('updates only current user profile', async () => {
    const me = await ok('updateMe', { nickname: '试蹬员', bio: '先小额试用' });
    expect(me).toMatchObject({ handle: 'tester', nickname: '试蹬员', bio: '先小额试用' });
    expect(await ok('getMe')).toEqual(me);
  });

  it('creates posts preserving the exact markdown and updates my shares', async () => {
    const count = (await ok('getMyPosts')).total;
    const body = '  # 小额试用\n\n<script>alert(1)</script>\n**原样**  ';
    const post = await ok('createPost', { kind: 'review', title: '蹬蹬云试用记录', summary: '纯虚构演示', body, stationSlug: 'dengdeng-demo', modelSlug: 'gpt-4-1' });
    expect(post.body).toBe(body);
    expect(post.author.handle).toBe('tester');
    expect((await ok('getPost', { id: post.id })).body).toBe(body);
    expect((await ok('getMyPosts')).total).toBe(count + 1);
  });

  it.each(['post', 'station'] as const)('supports %s votes, changes and withdrawals without duplicates', async targetType => {
    const targetId = targetType === 'post' ? 'post-1' : 'dengdeng-demo';
    const base = await ok('putVote', { targetType, targetId, value: null });
    const up = await ok('putVote', { targetType, targetId, value: 'up' });
    expect(up.votes.up).toBe(base.votes.up + 1);
    expect((await ok('putVote', { targetType, targetId, value: 'up' })).votes).toEqual(up.votes);
    const down = await ok('putVote', { targetType, targetId, value: 'down' });
    expect(down.votes).toMatchObject({ up: base.votes.up, down: base.votes.down + 1 });
    expect((await ok('putVote', { targetType, targetId, value: null })).votes).toEqual(base.votes);
  });

  it('站内用户可以推荐新站点，审核通过后自动建站', async () => {
    // 回归：网页投稿只有文章和补录模型两条路，站点只能由飞书同步或 Agent 送来。
    // 读者发现一个新站，页面上根本没有地方提交。
    await signIn();
    const queued = await ok('suggestStation', { name: '新发现的站', url: 'https://brand-new.example.com/' });
    expect(queued).toMatchObject({ status: 'pending', deduplicated: false });
    // 还没审核，站点不该存在
    expect(server.db.prepare("SELECT id FROM entities WHERE kind = 'station' AND json_extract(data,'$.url') = 'https://brand-new.example.com/'").get()).toBeUndefined();

    // 进的是同一个审核队列（管理端能看到），渠道记为 web
    const row = server.db.prepare("SELECT channel, status, kind FROM submissions WHERE id = ?").get(queued.id);
    expect(row).toMatchObject({ channel: 'web', status: 'pending', kind: 'station' });
  });

  it.each([
    ['缺少协议头', 't.me/somewhere'],
    ['带推广参数', 'https://promo.example.com/?ref=abc'],
    ['带锚点', 'https://promo.example.com/#pricing'],
    ['内网地址', 'http://192.168.1.10/'],
    ['本机地址', 'http://localhost:8080/'],
    // WHATWG URL 会把下面几种写法规范化成 127.0.0.1：手写正则漏掉它们时，
    // 网页通道放行、Agent 通道拒绝，同一条地址两个结论。
    ['十进制 IP', 'http://2130706433/'],
    ['十六进制 IP', 'http://0x7f000001/'],
    ['少段 IP', 'http://127.1/'],
    ['八进制段', 'http://0177.0.0.1/'],
    ['运营商级 NAT', 'http://100.64.1.1/'],
  ])('推荐新站时地址%s当场 400，不落一条注定审不过的记录', async (_label, url) => {
    // 原来只挡「非空」：这些地址都能「提交成功」，用户等审核，最后在
    // 「我的投稿」里看到「审核时无法物化：url: Invalid input」，白占一次额度。
    await signIn();
    const result = await request('suggestStation', { name: '坏地址站', url });
    expect(result.status).toBe(400);
    expect(server.db.prepare("SELECT count(*) AS c FROM submissions WHERE channel = 'web' AND kind = 'station'").get()).toEqual({ c: 0 });
  });

  it('推荐新站时模型写错立刻报错，不会变成停在 pending 的坏记录', async () => {
    await signIn();
    const result = await request('suggestStation', {
      name: '某站', url: 'https://bad-model.example.com/', offers: [{ modelSlug: 'no-such-model', rate: 0.5 }],
    });
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.data)).toContain('未知模型');
    // 坏记录没有落库：否则它会一直占着 pending 配额，审核者也修不了
    expect(server.db.prepare("SELECT count(*) AS c FROM submissions WHERE channel = 'web' AND kind = 'station'").get()).toEqual({ c: 0 });
  });

 it('推荐站的倍率越界当场 400，不进 pending 等人工发现', async () => {
 await signIn();
 // 放行 99999 的话这条会通过路由校验、在物化时被 stationSchema 拒掉，
 // 整条记录停在 pending，审核台只看到一条「改不了也审不过」的坏行。
 for (const rate of [99999, -5]) {
 const result = await request('suggestStation', {
 name: '越界站', url: 'https://out-of-range.example.com/', offers: [{ modelSlug: 'gpt-4-1', rate }],
 });
 expect(result.status).toBe(400);
 }
 expect(server.db.prepare("SELECT count(*) AS c FROM submissions WHERE channel = 'web' AND kind = 'station'").get()).toEqual({ c: 0 });
 });

  it('报价带计价口径与来源时间，缺省按综合倍率读', async () => {
    // 回归：rate 只说「相对官方价多少」，不说这个数字怎么来的。输入按量、
    // 输出按量、打包价、综合四种口径下同一个数字含义完全不同，而榜单把
    // 「数字越小越便宜」当成普适结论——那条结论只有在同一口径内成立。
    await signIn();
    // 演示种子已经给这几个模型挂了综合口径报价，不先清掉就测不出「只算综合口径」
    // ——那样断言即使代码没改对也会通过。
    server.db.prepare("DELETE FROM offers WHERE modelSlug IN ('deepseek-chat','deepseek-reasoner','deepseek-coder')").run();
    await request('suggestStation', {
      name: '口径测试站', url: 'https://basis.example.com/',
      offers: [
        { modelSlug: 'deepseek-chat', rate: 0.3, basis: 'input' },
        { modelSlug: 'deepseek-reasoner', rate: 0.45, basis: 'output', quotedAt: '2026-11-01T00:00:00.000Z' },
        { modelSlug: 'deepseek-coder', rate: 0.6 },
      ],
    });
    // 这个文件建 app 时没配 syncToken，管理接口用不了。直接查库拿投稿 id。
    const pending = server.db.prepare("SELECT id FROM submissions WHERE kind = 'station' AND status = 'pending' ORDER BY rowid DESC LIMIT 1").get() as { id: string };
    reviewSubmission(openStore(server.db), clock, pending.id, { status: 'approved' });

    const detail = await (await server.app.request('/api/stations/sub-basis-example-com')).json() as {
      lowestRate: number | null;
      offers: { modelSlug: string; rate: number; basis: string; quotedAt: string | null }[];
    };
    const byModel = new Map(detail.offers.map(offer => [offer.modelSlug, offer]));
    expect(byModel.get('deepseek-chat')).toMatchObject({ basis: 'input', quotedAt: null });
    expect(byModel.get('deepseek-reasoner')).toMatchObject({ basis: 'output', quotedAt: '2026-11-01T00:00:00.000Z' });
    // 不给 basis 的老写法必须落到 blended，而不是变成 undefined 让前端崩
    expect(byModel.get('deepseek-coder')).toMatchObject({ basis: 'blended', quotedAt: null });
    // 「低至 x」只认综合口径。三条报价里最低的是按输入的 0.3，但那个数只对
    // 输入 token 成立；拿它当整站最低价挂到卡片上，是把局部价冒充成整体价。
    expect(detail.lowestRate).toBe(0.6);
    // 详情页的报价表也得先按口径分组：只按 rate 排的话第一行是按输入的 0.3，
    // 读者第一眼看到的是个不可比的局部价。
    expect(detail.offers.map(offer => offer.basis)).toEqual(['blended', 'input', 'output']);
  });

  it('认不出的口径排在最后，不会占住第一行被标成最便宜', () => {
    // 老库的 ALTER 补不上 basis 的 CHECK，手工 UPDATE 进去的脏值确实可能存在。
    // `BASIS_ORDER.indexOf('garbage')` 返回 -1，用它排序会把这个谁也不认识的口径
    // 排到第一行；而前端把第一行标成「最便宜」。等于拿脏数据给站点背书。
    //
    // 新库有 CHECK，脏值写不进库——这正好说明为什么在排序函数这一层测：
    // 约束挡不住「已经是脏数据的库」，而排序逻辑要能扛住它。
    const dirty = { rate: 0.2, basis: 'garbage' };
    const blended = { rate: 0.9, basis: 'blended' };
    expect(sortOffersForDisplay([dirty, blended])).toEqual([blended, dirty]);
    // 也不能只排到 blended 后面却抢在其它合法口径前面
    expect(sortOffersForDisplay([dirty, { rate: 0.5, basis: 'package' }, { rate: 0.7, basis: 'output' }, { rate: 0.6, basis: 'input' }])
      .map(offer => offer.basis)).toEqual(['input', 'output', 'package', 'garbage']);
  });

  it('只有非综合口径报价时，最低倍率显示「暂无」而不是拿别的口径冒充', async () => {
    await signIn();
    await request('suggestStation', {
      name: '纯输入价站', url: 'https://input-only.example.com/',
      offers: [{ modelSlug: 'deepseek-chat', rate: 0.2, basis: 'input' }],
    });
    const pending = server.db.prepare("SELECT id FROM submissions WHERE kind = 'station' AND status = 'pending' ORDER BY rowid DESC LIMIT 1").get() as { id: string };
    reviewSubmission(openStore(server.db), clock, pending.id, { status: 'approved' });
    const detail = await (await server.app.request('/api/stations/sub-input-only-example-com')).json() as { lowestRate: number | null };
    expect(detail.lowestRate).toBeNull();
  });

  it('我的投稿覆盖文章、模型、站点三类，都带状态和驳回理由', async () => {
    // 回归：「我的分享」只查文章。作者补录了模型或推荐了站点之后，
    // 那两条通道照样审核、照样写驳回理由，但提交人在站内查不到任何结果。
    await signIn();
    await ok('createPost', { kind: 'review', title: '我的评测', summary: 's', body: 'b' });
    await ok('suggestModel', { slug: 'my-model-x', vendor: 'openai', name: '我的模型', description: 'd' });
    await ok('suggestStation', { name: '我的站', url: 'https://mine-ms.example.com/' });
    const list = await ok('getMySubmissions', { pageSize: 20 });
    expect(list.total).toBe(3);
    expect(list.items.map(item => item.kind).sort()).toEqual(['model', 'post', 'station']);
    // 待审时还没有实体，不该给链接
    expect(list.items.every(item => item.status === 'pending' && item.targetSlug === null)).toBe(true);
  });

  it('我的投稿只包含本人 web 渠道的记录，不泄漏飞书与 Agent 的内部 originKey', async () => {
    await signIn();
    await ok('createPost', { kind: 'review', title: '我的评测', summary: 's', body: 'b' });
    // 另外塞一条 agent 渠道的记录，同一个 actorHandle
    server.db.prepare(
      "INSERT INTO submissions (id, kind, channel, originKey, action, payload, payloadHash, actorHandle, ip, status, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).run('agent-row', 'station', 'agent', 'internal-origin-key', 'upsert', JSON.stringify({ name: '别人送的站' }), 'h', 'tester', '1.1.1.1', 'pending', new Date().toISOString());
    const list = await ok('getMySubmissions', { pageSize: 20 });
    expect(list.items.some(item => item.id === 'agent-row')).toBe(false);
    expect(JSON.stringify(list)).not.toContain('internal-origin-key');
  });

  it('已通过的投稿给出能打开的详情链接', async () => {
    await signIn();
    const approvedPost = await ok('createPost', { kind: 'review', title: '我的评测', summary: 's', body: 'b' });
    await ok('suggestStation', { name: '我的站', url: 'https://link-ok.example.com/' });
    const ids = (server.db.prepare("SELECT id FROM submissions WHERE channel = 'web'").all() as { id: string }[]).map(row => row.id);
    for (const id of ids) reviewSubmission(openStore(server.db), clock, id, { status: 'approved' });

    const list = await ok('getMySubmissions', { pageSize: 20 });
    const post = list.items.find(entry => entry.id === approvedPost.id)!;
    const station = list.items.find(entry => entry.kind === 'station')!;
    // 文章物化后 id 就是投稿 id；站点 slug 由 hostname 决定，不是 originKey
    expect(post.targetSlug).toBe(approvedPost.id);
    expect(station.targetSlug).toBe('sub-link-ok-example-com');
    // 两个链接都要真的能打开，别给出 404
    expect((await server.app.request(`/api/posts/${post.targetSlug}`, { headers: { cookie } })).status).toBe(200);
    expect((await server.app.request(`/api/stations/${station.targetSlug}`, { headers: { cookie } })).status).toBe(200);
  });

  it('被驳回的投稿带出审核理由，且只有作者本人看得到', async () => {
    // 回归：服务端把理由写进了 submissions.reason，却没有任何接口把它送出来。
    // 「我的分享」只显示 status=rejected，作者不知道哪里不合格，也没法据此重投。
    await signIn();
    const mine = await ok('createPost', { kind: 'review', title: '我的评测', summary: 's', body: 'b' });
    server.db.prepare("UPDATE submissions SET status = 'rejected', reason = ? WHERE id = ?")
      .run('缺少站点信息，请补充后重投', mine.id);
    const list = await ok('getMyPosts', { pageSize: 10 });
    expect(list.items[0]).toMatchObject({ status: 'rejected', reviewReason: '缺少站点信息，请补充后重投' });
    // 已公开的文章不该带这个字段
    expect(list.items.every(item => item.status !== 'rejected' || item.reviewReason)).toBe(true);
    return mine;
  });

  it('未经审核的投稿理由不会泄漏给其他账号', async () => {
    await signIn();
    await ok('createPost', { kind: 'review', title: '甲的文章', summary: 's', body: 'b' });
    const row = server.db.prepare("SELECT id FROM submissions WHERE channel = 'web' ORDER BY rowid DESC LIMIT 1").get() as { id: string };
    server.db.prepare("UPDATE submissions SET status = 'rejected', reason = ? WHERE id = ?").run('内部审核备注', row.id);
    await request('register', { username: 'observer', password: PASSWORD, nickname: '旁观者' });
    const others = await ok('getMyPosts', { pageSize: 10 });
    expect(others.items.some(item => item.reviewReason === '内部审核备注')).toBe(false);
  });

  it('我的投稿只含自己的、未下架的，且与分享数一致', async () => {
    // 回归：getMyPosts 曾用 store.all('post') 全量反序列化再在 JS 里按作者过滤
    // （2 万篇时 280~650ms）。改成把 authorHandle 下推给 SQLite 后，
    // 「只看自己」「排除已下架」这两条语义必须与原来完全一致。
    await signIn();
    const mine = await ok('createPost', { kind: 'review', title: '我的第一篇', summary: 's', body: 'b' });
    const mineList = await ok('getMyPosts', { pageSize: 100 });
    expect(mineList.items.map(item => item.id)).toContain(mine.id);
    // 分享数与列表必须一致（两者共用同一套「只看自己 + 排除已下架」的判定）
    expect(mineList.total).toBe((await ok('getMe')).shareCount);

    // 换一个账号：看不到别人的
    await request('register', { username: 'another', password: PASSWORD, nickname: '另一个' });
    const another = await ok('getMyPosts', { pageSize: 100 });
    expect(another.items.map(item => item.id)).not.toContain(mine.id);
    expect(another.total).toBe((await ok('getMe')).shareCount);
  });

  it('收藏数不计「目标已不存在」的条目，也不漏「还没物化的自己的待审稿」', async () => {
    // 两个方向都要盯住，它们各自把人往相反方向带偏：
    //  - 目标被删/被撤下后仍计入 → 收藏数虚高，用户点进去是 404；
    //  - 自己刚提交、还只在 submissions 里的待审稿被漏掉 → 收藏数比列表少。
    // 后者是真实出现过的：改成分页后 total 与列表走了两套实现，一度漂移。
    const created = await ok('createPost', { kind: 'review', title: '还没上线的一篇', summary: '待审', body: '正文' });
    await ok('putFavorite', { targetType: 'post', targetId: created.id, favorited: true });
    const withQueued = await ok('getMyFavorites', { pageSize: 100 });
    expect(withQueued.total).toBe(withQueued.items.length);
    expect(withQueued.items.some(item => item.targetId === created.id)).toBe(true);
    expect((await ok('getMe')).favoriteCount).toBe(withQueued.total);

    // 目标被删除后收藏行会留下（下架是软删除、导入会把行删掉），
    // 接口层 requireTarget 会挡住新收藏，所以这里直接写库模拟遗留数据。
    server.db.prepare('INSERT INTO favorites (userHandle,targetType,targetId,createdAt) VALUES (?,?,?,?)')
      .run('tester', 'post', 'no-such-post', clock.toISOString());
    const afterGhost = await ok('getMyFavorites', { pageSize: 100 });
    expect(afterGhost.items.some(item => item.targetId === 'no-such-post')).toBe(false);
    expect(afterGhost.total).toBe(withQueued.total);
    expect((await ok('getMe')).favoriteCount).toBe(withQueued.total);
  });

  it('收藏列表先分页再组装，翻页不重不漏且总数一致', async () => {
    // 这条盯住「先在 SQL 里分页、只组装本页」的改造：如果退回「全量组装后
    // slice」，页数与条数仍然对得上，但每条都要多跑几条 SQL；如果分页算错，
    // 这里会看到重复或漏项。
    const all = await ok('getMyFavorites', { pageSize: 100 });
    const pageSize = 3;
    const collected: string[] = [];
    for (let page = 1; page <= Math.ceil(all.total / pageSize); page++) {
      const chunk = await ok('getMyFavorites', { page, pageSize });
      expect(chunk.page).toBe(page);
      expect(chunk.pageSize).toBe(pageSize);
      collected.push(...chunk.items.map(item => `${item.targetType}:${item.targetId}`));
    }
    const straight = all.items.map(item => `${item.targetType}:${item.targetId}`);
    expect(collected).toEqual(straight.slice(0, collected.length));
    expect(new Set(collected).size).toBe(collected.length);
  });

  it.each(['post', 'station'] as const)('sets and unsets %s favorites idempotently', async targetType => {
    const targetId = targetType === 'post' ? 'post-1' : 'dengdeng-demo';
    const base = await ok('putFavorite', { targetType, targetId, favorited: false });
    const on = await ok('putFavorite', { targetType, targetId, favorited: true });
    expect(on.favoriteCount).toBe(base.favoriteCount + 1);
    expect(await ok('putFavorite', { targetType, targetId, favorited: true })).toEqual(on);
    const favorites = await ok('getMyFavorites', { pageSize: 100 });
    expect(favorites.items.some(f => f.targetType === targetType && f.targetId === targetId)).toBe(true);
    expect((await ok('putFavorite', { targetType, targetId, favorited: false })).favoriteCount).toBe(base.favoriteCount);
  });

  it('待审的新投稿作者能收藏并计入总数，改稿投稿收不了也不计数', async () => {
    // 收藏可见性里「待审投稿只有作者本人看得到」那条 EXISTS 有两个口子要堵：
    // 1) 改稿投稿（targetPostId 非空）不是一篇文章，它的 id 不该被收藏；
    // 2) 那条分支要限定 targetType='post'，否则同 id 的站点收藏会被误算进总数。
    const created = await ok('createPost', { kind: 'community', title: '待审也能收藏', summary: '摘要', body: '正文' });
    const before = await ok('getMyFavorites', { pageSize: 100 });
    const favorited = await ok('putFavorite', { targetType: 'post', targetId: created.id, favorited: true });
    expect(favorited.favoriteCount).toBe(1);
    const listed = await ok('getMyFavorites', { pageSize: 100 });
    expect(listed.total).toBe(before.total + 1);
    expect(listed.items.some(item => item.targetId === created.id)).toBe(true);

    // 已上线文章交一次改稿：那条 submissions 的 id 不是文章 id。
    await reviewSubmission(openStore(server.db), clock, created.id, { status: 'approved' });
    const revision = await ok('submitRevision', {
      id: created.id, kind: 'community', title: '改稿标题', summary: '摘要', body: '正文 v2', baseVersion: 1,
    });
    const rejected = await request('putFavorite', { targetType: 'post', targetId: revision.submissionId, favorited: true });
    expect(rejected.status).toBe(404);
    // 待审时收藏的这篇，审批通过后仍要在列表和总数里——物化后走的是
    // 「实体存在且可见」那条分支，不是待审分支。只认 pending 就会在过审那一刻消失。
    expect((await ok('getMyFavorites', { pageSize: 100 })).items.some(item => item.targetId === created.id)).toBe(true);
    // 接口挡住了，但统计口径要防的是「库里本来就有这种行」——老数据、绕过接口
    // 写进去的行、以后有人放宽校验。直接写两行脏数据，看计数会不会被带偏：
    // 1) 指向改稿投稿的收藏（targetPostId 非空，不是一篇文章）
    // 2) 指向同一个 id 的站点收藏（跨 kind 同 id）
    const insert = server.db.prepare('INSERT INTO favorites (userHandle,targetType,targetId,createdAt) VALUES (?,?,?,?)');
    insert.run('tester', 'post', revision.submissionId, clock.toISOString());
    insert.run('tester', 'station', revision.submissionId, clock.toISOString());
    // 3) 站点收藏指向一条**还在待审、尚未物化**的新投稿 id。这条只有
    //    targetType='post' 能挡住：它在 EXISTS 里是匹配的，而物化前没有
    //    entities 行，另一条「实体存在且可见」的分支根本不成立。
    const pendingOnly = await ok('createPost', { kind: 'community', title: '只待审不通过', summary: '摘要', body: '正文' });
    insert.run('tester', 'station', pendingOnly.id, clock.toISOString());
    // 两条都不该算进可见收藏：总数还是「待审那篇」一条。
    expect((await ok('getMyFavorites', { pageSize: 100 })).total).toBe(before.total + 1);
  });

  it('creates comments and one-level replies scoped to their target', async () => {
    const target = { targetType: 'post' as const, targetId: 'post-1' };
    const comment = await ok('createComment', { ...target, content: '建议先验证流式响应' });
    expect(comment.parentId).toBeNull();
    const reply = await ok('createComment', { ...target, parentId: comment.id, content: '赞同，记得看晚高峰' });
    expect(reply.parentId).toBe(comment.id);
    const list = await ok('getComments', target);
    expect(list.items.find(c => c.id === comment.id)?.replies).toContainEqual(reply);
    expect((await request('createComment', { ...target, parentId: reply.id, content: '不允许第三层' })).status).toBe(400);
    expect((await request('createComment', { targetType: 'station', targetId: 'dengdeng-demo', parentId: comment.id, content: '不能跨对象回复' })).status).toBe(400);
    expect((await ok('createComment', { targetType: 'station', targetId: 'dengdeng-demo', content: '虚构体验' })).parentId).toBeNull();
  });

  it('checks in once per Shanghai day, continues across midnight and resets after a gap', async () => {
    const initial = (await ok('getMe')).tokens;
    expect(await ok('checkIn')).toMatchObject({ date: '2026-11-03', streak: 1, tokensAwarded: 11, tokens: initial + 11 });
    expect(await request('checkIn')).toMatchObject({ status: 409, data: { error: { code: 'ALREADY_CHECKED_IN' } } });
    clock = new Date('2026-11-03T16:01:00Z');
    expect(await ok('getMe')).toMatchObject({ checkedInToday: false, streak: 1 });
    expect(await ok('checkIn')).toMatchObject({ date: '2026-11-04', streak: 2, tokensAwarded: 12 });
    for (let day = 5; day <= 11; day++) {
      clock = new Date(`2026-11-${day.toString().padStart(2, '0')}T01:00:00Z`);
      expect((await ok('checkIn')).tokensAwarded).toBe(10 + Math.min(day - 2, 7));
    }
    clock = new Date('2026-11-14T00:00:00Z');
    expect((await ok('getMe')).streak).toBe(0);
    expect(await ok('checkIn')).toMatchObject({ streak: 1, tokensAwarded: 11 });
  });

  it.each([
    ['PATCH', '/api/me', { nickname: '' }],
    ['PATCH', '/api/me', { tokens: 999999 }],
    ['POST', '/api/posts', { kind: 'invalid', title: '', body: '', summary: '' }],
    ['POST', '/api/posts', { kind: 'deal', title: 'test', summary: 'test', body: 'test', modelSlug: 'missing' }],
    ['PUT', '/api/votes', { targetType: 'post', targetId: 'post-1', value: 1 }],
    ['PUT', '/api/votes', { targetType: 'post', targetId: '   ', value: 'up' }],
    ['PUT', '/api/favorites', { targetType: 'post', targetId: 'post-1', favorited: 'true' }],
    ['POST', '/api/comments', { targetType: 'post', targetId: 'post-1', content: 'a'.repeat(2001) }],
    ['POST', '/api/comments', { targetType: 'post', targetId: 'post-1', content: '   ' }],
    ['POST', '/api/me/checkin', { tokens: 999 }],
    ['GET', '/api/posts?kind=wrong'], ['GET', '/api/posts?page=0'],
    ['GET', '/api/stations?sort=wrong'], ['GET', '/api/rankings?tab=wrong'], ['GET', '/api/comments?targetType=other&targetId=x'],
  ])('rejects invalid input %s %s with a uniform 400 error', async (method, path, body?: unknown) => {
    const response = await server.app.request(path, { method, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_INPUT', message: expect.any(String) } });
  });

  it('accepts check-in with no JSON body', async () => {
    const response = await server.app.request('/api/me/checkin', { method: 'POST', headers: { 'content-type': 'application/json', cookie } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ streak: 1, tokensAwarded: 11 });
  });

  it('rejects malformed JSON and returns uniform 404 for absent resources and targets', async () => {
    const malformed = await server.app.request('/api/posts', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{broken' });
    expect(malformed.status).toBe(400);
    for (const path of ['/api/models/missing', '/api/stations/missing', '/api/posts/missing', '/api/missing']) {
      const response = await server.app.request(path);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
    }
    expect((await request('putVote', { targetType: 'post', targetId: 'missing', value: 'up' })).status).toBe(404);
    expect((await request('putFavorite', { targetType: 'station', targetId: 'missing', favorited: true })).status).toBe(404);
    expect((await request('getComments', { targetType: 'post', targetId: 'missing' })).status).toBe(404);
    expect((await request('createComment', { targetType: 'post', targetId: 'missing', content: '目标不存在' })).status).toBe(404);
  });
});
