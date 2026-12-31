import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PostCard from '../src/components/PostCard';
import { Skeleton } from '../src/components/AsyncView';
import UserCard from '../src/components/UserCard';
import { formatDate } from '../src/format';
import { makePost, me, page, station } from './fixtures';
import { apiError, callsTo, deferred, json, renderApp, renderWithProviders, stubApi } from './helpers';
import type { StubRequest } from './helpers';

const stat = (label: string) => screen.getByText(label, { selector: 'dt' }).parentElement!;

describe('内容不存在时的出口', () => {
  it('详情页 404 给「回列表」而不是「重试」：对象不存在，重试永远没有结果', async () => {
    stubApi({
      'GET /api/stations/nope': () => apiError(404, 'NOT_FOUND', '中转站不存在'),
      'GET /api/posts': page([]),
    });
    renderApp('/stations/nope');
    expect(await screen.findByText('中转站不存在')).toBeInTheDocument();
    expect(screen.getByText(/地址可能拼错了/)).toBeInTheDocument();
    // 关键：不能再出现「重试」——它暗示「再点一次可能就好了」。
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '回中转站库' })).toHaveAttribute('href', '/stations');
  });

  it('网络类错误仍然给「重试」', async () => {
    stubApi({
      'GET /api/stations/flaky': () => apiError(503, 'BUSY', '数据库繁忙，请重试'),
      'GET /api/posts': page([]),
    });
    renderApp('/stations/flaky');
    expect(await screen.findByText('数据库繁忙，请重试')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '回中转站库' })).not.toBeInTheDocument();
  });
});

describe('首屏布局稳定性（CLS）', () => {
  it('骨架能按指定高度占位：内容到货时页脚不会被推出视口', () => {
    // 详情/列表页原来只有 3 行 16px 骨架（约 72px），内容到货后整页从 184px
    // 撑到 665px，页脚被推走 400px 以上，实测 CLS 0.82。
    const { container } = renderWithProviders(<Skeleton height={520} />);
    const block = container.querySelector('.skeleton-block') as HTMLElement;
    expect(block).toBeTruthy();
    expect(block.style.height).toBe('520px');
    // 传了 height 就不该再渲染三行细条（两者同时出现等于高度翻倍）。
    expect(container.querySelectorAll('.skeleton-row')).toHaveLength(0);
  });

  it('登录态还没回来时，导航右组先占住「登录 | 注册」的宽度', async () => {
    // 否则这组链接突然出现，右组宽度从 73px 跳到 161px，整排导航横移。
    const pending = deferred<unknown>();
    stubApi({ 'GET /api/me': () => pending.promise });
    const { container } = renderApp('/');
    const placeholder = container.querySelector('.nav-auth-pending');
    expect(placeholder).toBeTruthy();
    expect(placeholder).toHaveAttribute('aria-hidden', 'true');
    // 占位里不该有可聚焦的链接（读屏和 Tab 都不该看到它）。
    expect(placeholder!.querySelectorAll('a')).toHaveLength(0);
    await act(async () => { pending.resolve(me); });
    await waitFor(() => expect(container.querySelector('.nav-auth-pending')).toBeNull());
  });
});

describe('投稿类型跟随 URL', () => {
  function fillAndPublish() {
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '标题' } });
    fireEvent.change(screen.getByLabelText('摘要'), { target: { value: '摘要' } });
    fireEvent.change(screen.getByLabelText(/^正文/), { target: { value: '正文' } });
    fireEvent.click(screen.getByRole('button', { name: '提交审核' }));
  }

  it('在投稿页点导航切换类型后，单选框和提交的类型都更新，已填内容保留', async () => {
    const created = makePost('new1');
    const fetchMock = stubApi({ 'POST /api/posts': created, 'GET /api/posts/new1': created });
    renderApp('/submit?kind=deal');
    // 投稿页现在是按需加载的分片：第一次渲染先是骨架，表单要等分片到达。
    fireEvent.change(await screen.findByLabelText('标题'), { target: { value: '写了一半' } });

    fireEvent.click(screen.getByRole('link', { name: '写评测' }));
    expect(await screen.findByRole('radio', { name: '写评测' })).toBeChecked();
    expect(screen.getByLabelText('标题')).toHaveValue('写了一半');

    fillAndPublish();
    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/posts')[0].body).toMatchObject({ kind: 'review' }));
  });

  it('手动选择单选框生效，非法类型回落到爆料', async () => {
    const created = makePost('new1');
    const fetchMock = stubApi({ 'POST /api/posts': created, 'GET /api/posts/new1': created });
    renderApp('/submit?kind=foo');
    expect(await screen.findByRole('radio', { name: '发爆料' })).toBeChecked();

    fireEvent.click(screen.getByRole('radio', { name: '写指南' }));
    expect(await screen.findByRole('radio', { name: '写指南' })).toBeChecked();

    fillAndPublish();
    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/posts')[0].body).toMatchObject({ kind: 'guide' }));
  });
});

describe('评论去重', () => {
  const author = { handle: 'demo-pedal', nickname: '虚构踏板', avatar: '' };
  const comment = (id: string, content: string, replies: unknown[] = []) => ({
    id, targetType: 'post', targetId: 'p1', author, content, parentId: null, createdAt: '2026-11-03T08:00:00.000Z', replies,
  });
  const contents = (text: string) => screen.queryAllByText(text, { selector: '.comment-content' });
  const publish = async (text: string) => {
    fireEvent.change(screen.getByLabelText('写评论'), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: '发表评论' }));
    await waitFor(() => expect(contents(text)).toHaveLength(1));
  };

  it('发表后加载更多因分页偏移拿到重复项时只显示一次，本地回复不重复', async () => {
    const reply = { id: 'r1', targetType: 'post', targetId: 'p1', author, content: '本地回复', parentId: 'c1', createdAt: '2026-11-03T08:00:00.000Z' };
    stubApi({
      'GET /api/posts/p1': makePost('p1'),
      'GET /api/comments': ({ url }: StubRequest) => (url.searchParams.get('page') === '1'
        ? page([comment('c1', '第一页末条')], 3)
        : page([comment('c1', '第一页末条', [reply]), comment('c2', '第二页')], 3, 2)),
      'POST /api/comments': ({ body }: StubRequest) => ((body as { parentId?: string }).parentId ? reply : comment('c0', '新评论')),
    });
    renderApp('/posts/p1');
    await screen.findByText('第一页末条', { selector: '.comment-content' });
    await publish('新评论');

    fireEvent.click(screen.getAllByRole('button', { name: '回复' }).at(-1)!);
    fireEvent.change(screen.getByLabelText(/^回复 /), { target: { value: '本地回复' } });
    fireEvent.click(screen.getByRole('button', { name: '发表回复' }));
    await waitFor(() => expect(contents('本地回复')).toHaveLength(1));

    const errorLog = vi.spyOn(console, 'error');
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await screen.findByText('第二页', { selector: '.comment-content' });
    expect(contents('第一页末条')).toHaveLength(1);
    expect(contents('本地回复')).toHaveLength(1);
    expect(errorLog).not.toHaveBeenCalled();
    errorLog.mockRestore();
  });

  it('首屏失败后发表再重试，新评论只显示一次', async () => {
    let attempts = 0;
    stubApi({
      'GET /api/posts/p1': makePost('p1'),
      'GET /api/comments': () => (++attempts === 1 ? apiError(500, 'INTERNAL', '评论服务异常') : page([comment('c0', '新评论')])),
      'POST /api/comments': comment('c0', '新评论'),
    });
    renderApp('/posts/p1');
    await screen.findByText('评论服务异常');
    fireEvent.change(screen.getByLabelText('写评论'), { target: { value: '新评论' } });
    fireEvent.click(screen.getByRole('button', { name: '发表评论' }));
    await waitFor(() => expect(screen.getByLabelText('写评论')).toHaveValue(''));

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(contents('新评论').length).toBeGreaterThan(0));
    expect(contents('新评论')).toHaveLength(1);
  });
});

describe('操作成功后刷新当前用户', () => {
  const favorites = page([{
    userHandle: 'demo-pedal', targetType: 'post', targetId: 'p1', createdAt: '2026-11-03T08:00:00.000Z', post: makePost('p1'),
  }]);

  it('收藏成功后 /me 收藏数更新，刷新期间不闪回骨架屏', async () => {
    const refreshed = deferred<Response>();
    let reads = 0;
    stubApi({
      'GET /api/me': () => (++reads === 1 ? me : refreshed.promise),
      'GET /api/me/favorites': favorites,
      'PUT /api/favorites': { targetType: 'post', targetId: 'p1', favorited: true, favoriteCount: 8 },
    });
    renderApp('/me');
    const favorite = await screen.findByRole('button', { name: '收藏' });
    expect(within(stat('收藏')).getByText('2')).toBeInTheDocument();

    fireEvent.click(favorite);
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.getByRole('heading', { name: '虚构踏板' })).toBeInTheDocument();
    expect(favorite).toBeInTheDocument();

    await act(async () => {
      refreshed.resolve(json({ ...me, favoriteCount: 3 }));
      await refreshed.promise;
    });
    await waitFor(() => expect(within(stat('收藏')).getByText('3')).toBeInTheDocument());
    expect(favorite).toBeInTheDocument();
  });

  it('刷新失败时保留已有数据并提示，收藏结果不回滚', async () => {
    let reads = 0;
    stubApi({
      'GET /api/me': () => (++reads === 1 ? me : apiError(500, 'INTERNAL', '用户服务异常')),
      'GET /api/me/favorites': favorites,
      'PUT /api/favorites': { targetType: 'post', targetId: 'p1', favorited: true, favoriteCount: 8 },
    });
    renderApp('/me');
    fireEvent.click(await screen.findByRole('button', { name: '收藏' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('用户服务异常');
    expect(within(stat('收藏')).getByText('2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收藏' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('投稿成功后 /me 分享数更新', async () => {
    const created = makePost('new1');
    let published = false;
    stubApi({
      'GET /api/me': () => ({ ...me, shareCount: published ? 2 : 1 }),
      'POST /api/posts': () => { published = true; return created; },
      'GET /api/posts/new1': created,
    });
    renderApp('/submit');
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '标题' } });
    fireEvent.change(screen.getByLabelText('摘要'), { target: { value: '摘要' } });
    fireEvent.change(screen.getByLabelText(/^正文/), { target: { value: '正文' } });
    fireEvent.click(screen.getByRole('button', { name: '提交审核' }));
    await waitFor(() => expect(within(stat('分享')).getByText('2')).toBeInTheDocument());
  });
});

describe('日期按 Asia/Shanghai 显示', () => {
  it('formatDate 在上海零点切换日期', () => {
    expect(formatDate('2026-11-03T15:59:59.999Z')).toBe('2026-11-03');
    expect(formatDate('2026-11-03T16:00:00.000Z')).toBe('2026-11-04');
    expect(formatDate('2026-12-31T16:00:00.000Z')).toBe('2027-01-01');
  });

  it('PostCard 显示上海日期的月-日', async () => {
    stubApi();
    renderWithProviders(<PostCard post={makePost('p1', { publishedAt: '2026-12-31T16:00:00.000Z' })} />);
    expect(await screen.findByText('01-01')).toBeInTheDocument();
  });
});

describe('签到失败回到一致状态', () => {
  let rejections: unknown[];
  const record = (reason: unknown) => { rejections.push(reason); };
  beforeEach(() => {
    rejections = [];
    process.on('unhandledRejection', record);
  });
  afterEach(() => { process.off('unhandledRejection', record); });

  it('409 后同步用户失败：回滚乐观更新并提示，无未处理 rejection', async () => {
    let reads = 0;
    stubApi({
      'GET /api/me': () => (++reads === 1 ? me : apiError(500, 'INTERNAL', '用户服务异常')),
      'POST /api/me/checkin': () => apiError(409, 'ALREADY_CHECKED_IN', '今天已经签到过了'),
    });
    renderWithProviders(<UserCard />);

    fireEvent.click(await screen.findByRole('button', { name: '签到领Token' }));
    expect(await screen.findByRole('button', { name: '签到领Token' })).toBeEnabled();
    await screen.findByText('用户服务异常');
    expect(screen.getByText('今天已经签到过了')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve));
    expect(rejections).toEqual([]);
  });
});

describe('中转站列表', () => {
  const sortOf = (req: StubRequest) => req.url.searchParams.get('sort');
  const stations = (rows: Record<string, (req: StubRequest, pageNo: number) => unknown>) => ({
    'GET /api/stations': (req: StubRequest) => {
      if (req.url.searchParams.get('pageSize') === '50') return page([station]);
      const pageNo = Number(req.url.searchParams.get('page'));
      return pageNo === 1 ? page([station], 2) : rows[sortOf(req)!](req, pageNo);
    },
  });

  it('筛选变化后不显示旧列表的加载错误，新列表自身的错误照常显示', async () => {
    stubApi(stations({
      score: () => apiError(500, 'INTERNAL', '旧列表失败'),
      rate: () => apiError(500, 'INTERNAL', '新列表失败'),
    }));
    renderApp('/stations');
    fireEvent.click(await screen.findByRole('button', { name: '加载更多' }));
    expect(await screen.findByText('旧列表失败')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '倍率' }));
    const more = await screen.findByRole('button', { name: '加载更多' });
    expect(screen.queryByText('旧列表失败')).not.toBeInTheDocument();

    fireEvent.click(more);
    expect(await screen.findByText('新列表失败')).toBeInTheDocument();
  });

  it('筛选变化后才返回的旧请求错误不落到新列表', async () => {
    const stale = deferred<Response>();
    stubApi(stations({ score: () => stale.promise, rate: () => page([], 2, 2) }));
    renderApp('/stations');
    fireEvent.click(await screen.findByRole('button', { name: '加载更多' }));
    fireEvent.click(screen.getByRole('button', { name: '倍率' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '倍率' })).toHaveAttribute('aria-pressed', 'true'));
    await screen.findByText('云栈');

    await act(async () => {
      stale.resolve(apiError(500, 'INTERNAL', '旧列表失败'));
      await stale.promise;
    });
    await screen.findByRole('button', { name: '加载更多' });
    expect(screen.queryByText('旧列表失败')).not.toBeInTheDocument();
  });

  it('非法 sort 回落到综合，不把非法值发给后端', async () => {
    const fetchMock = stubApi({
      'GET /api/stations': (req: StubRequest) => {
        const sort = sortOf(req);
        return sort && !['score', 'rate', 'uptime'].includes(sort) ? apiError(400, 'VALIDATION', 'sort 非法') : page([station]);
      },
    });
    renderApp('/stations?sort=foo');
    expect(await screen.findByRole('heading', { name: '云栈' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '综合' })).toHaveAttribute('aria-pressed', 'true');
    expect(callsTo(fetchMock, 'GET', '/api/stations').map(({ url }) => url.searchParams.get('sort'))).not.toContain('foo');
  });
});

describe('分页「加载更多」必须收敛', () => {
  it('服务端报的 total 大于实际可取条数时，空页之后不再显示「加载更多」', async () => {
    // 回归：hasMore 原来只看 `data.length < total`。只要服务端报的 total 比实际
    // 能取到的多（跳过不可读目标、翻页期间有新写入），length 永远追不上 total，
    // 按钮一直可点、每点一次发一个空请求。实测第 2、3 页都是空，hasMore 仍为 true。
    const items = [makePost('p1'), makePost('p2')];
    const fetchMock = stubApi({
      // total 谎报成 10，但第 2 页起都是空
      'GET /api/posts': ({ url }: StubRequest) => json(page(url.searchParams.get('page') === '1' ? items : [], 10)),
    });
    renderApp('/');
    const more = await screen.findByRole('button', { name: '加载更多' });
    expect(more).toBeTruthy();

    fireEvent.click(more);
    // 第 2 页返回空 → 到底了，按钮应当消失。
    // 用固定等待而不是 waitFor：这里断言的是「消失」，waitFor 在变异版本下
    // 可能因为初始渲染时序提前通过，反而抓不住回归。
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
  });
});
