import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { admin, adminToken } from '../src/admin';
import { apiError, callsTo, deferred, renderApp, stubApi, type StubRequest } from './helpers';

const submission = {
  id: 'sub-1', kind: 'station', channel: 'feishu', originKey: 'a.example.com', batchId: 'batch-1',
  action: 'upsert', payload: { name: '示例站', url: 'https://a.example.com/', description: '描述' },
  actorHandle: null, status: 'pending', reason: null,
  createdAt: '2026-11-10T02:00:00.000Z', reviewedAt: null,
};

const post = {
  id: 'post-1', kind: 'review', title: '待审文章标题', summary: '摘要', authorHandle: 'alice',
  stationSlug: null, modelSlug: null, publishedAt: '2026-11-10T03:00:00.000Z', status: 'pending',
};

const removed = {
  slug: 'gone-example-com', removedAt: '2026-11-10T04:00:00.000Z',
  name: '已下架的示例站', url: 'https://gone.example.com/', hasRevert: false,
};

const hiddenRow = { id: 'c-7', targetType: 'station', targetId: 'whale-demo', targetLabel: '大肥鱼试验站', content: '被误伤的评论', hiddenAt: '2026-11-21T00:00:00.000Z' };

const auditRow = { id: 'a1', actor: '值班-小王', ip: '127.0.0.1', action: 'account.tokens', target: 'alice', detail: { delta: 50 }, at: '2026-11-10T03:00:00.000Z' };

/** 每个用例都要先输密钥，这里统一封装。 */
async function unlock() {
  renderApp('/admin');
  fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
  fireEvent.click(screen.getByRole('button', { name: '进入' }));
  await screen.findByRole('heading', { name: '审核台' });
}

beforeEach(() => {
  sessionStorage.clear();
});

/**
 * 「全部通过」是不可撤销操作，现在走 ConfirmButton：点一次只是展开追问，
 * 必须再点「确认全部通过」才真的提交。所有走批量审核的用例都从这里进。
 */
async function confirmApproveAll() {
  // 按钮文案现在带条数（「全部通过（N 条新增/更新）」），并把下架请求拆到另一个按钮。
  fireEvent.click(await screen.findByRole('button', { name: /^全部通过/ }));
  fireEvent.click(await screen.findByRole('button', { name: '确认全部通过' }));
}

describe('审核台', () => {
  it('没有密钥时只显示入口，不请求任何管理接口', async () => {
    const fetchMock = stubApi({});
    renderApp('/admin');
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    // 密钥是管理接口的唯一凭据，没填就不该发出请求。
    expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith('/api/admin'))).toBe(false);
  });

  it('填了密钥后用 Bearer 头请求待审投稿，并列出内容摘要', async () => {
    const fetchMock = stubApi({ 'GET /api/admin/submissions': { items: [submission], total: 1 } });
    await unlock();
    expect(await screen.findByText('示例站 · https://a.example.com/')).toBeInTheDocument();
    expect(screen.getByText('飞书')).toBeInTheDocument();
    expect(screen.getByText('a.example.com')).toBeInTheDocument();
    const sent = fetchMock.mock.calls.find(([input]) => String(input).startsWith('/api/admin/submissions'))!;
    expect((sent[1]?.headers as Record<string, string>).authorization).toBe(`Bearer ${'x'.repeat(32)}`);
  });

  it('单条通过会调用审核接口并刷新列表', async () => {
    let items = [submission];
    const fetchMock = stubApi({
      'GET /api/admin/submissions': () => ({ items, total: items.length }),
      'POST /api/admin/submissions/sub-1/review': () => { items = []; return { ...submission, status: 'approved' }; },
    });
    await unlock();
    // 单条「通过」和「全部通过」一样不可撤销（站点 upsert 是整包替换），要二次确认。
    fireEvent.click(await screen.findByRole('button', { name: '通过' }));
    expect(await screen.findByText(/通过后这个站的内容与报价会被整包替换/)).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/submissions/sub-1/review')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '确认通过' }));
    expect(await screen.findByText('已通过')).toBeInTheDocument();
    const review = callsTo(fetchMock, 'POST', '/api/admin/submissions/sub-1/review');
    expect(review[0].body).toEqual({ status: 'approved' });
    expect(await screen.findByText('没有待审投稿')).toBeInTheDocument();
  });

  it('全部通过把当前列表的 id 一起提交给批量审核', async () => {
    const second = { ...submission, id: 'sub-2', originKey: 'b.example.com', payload: { name: '第二站', url: 'https://b.example.com/' } };
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [submission, second], total: 2 },
      'POST /api/admin/submissions/batch-review': {
        // 契约只回 {id, status, reason}，不回整条记录（500 条时是 295KB 无用载荷）。
        results: [{ id: 'sub-1', status: 'approved', reason: null },
          { id: 'sub-2', status: 'approved', reason: null }],
      },
    });
    await unlock();
    await confirmApproveAll();
    expect(await screen.findByText('已通过 2 条')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/submissions/batch-review')[0].body)
      .toEqual({ ids: ['sub-1', 'sub-2'], status: 'approved' });
  });

  it('切到文章页签取待审文章，并能通过', async () => {
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts': { items: [post], total: 1 },
      'POST /api/admin/posts/post-1/review': { id: 'post-1', status: 'approved' },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /待审文章/ }));
    expect(await screen.findByText('待审文章标题')).toBeInTheDocument();
    // 两步确认:第一击只展开确认,不能已经把修订替换到线上。
    // 夹具是无 editOf 的新稿：文案说「将立即公开」,不是「线上内容会被替换」——
    // 新稿还没上过线，没有可被替换的东西。
    fireEvent.click(screen.getByRole('button', { name: '通过' }));
    expect(await screen.findByText(/将立即公开/)).toBeInTheDocument();
    expect(screen.queryByText(/线上内容会被替换/)).not.toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/posts/post-1/review')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '确认通过' }));
    expect(await screen.findByText('已通过')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/posts/post-1/review')[0].body).toEqual({ status: 'approved' });
  });

  it('待审文章「加载更多」真的往后翻一页，不会被重新拉第一页顶掉', async () => {
    // 回归：原先这里走 act()，而 act 结尾的 load(tab) 总是重取第一页——刚追加的
    // 第二页立刻被替换回去，「加载更多」点了等于没点，后面的文章永远翻不到。
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts': ({ url }: StubRequest) =>
        url.searchParams.get('page') === '2'
          ? { items: [{ ...post, id: 'post-2', title: '第二页的文章' }, { ...post, id: 'post-3', title: '第三页方向的文章' }], total: 3, page: 2, pageSize: 20 }
          : { items: [post], total: 3, page: 1, pageSize: 20 },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /待审文章/ }));
    expect(await screen.findByText('待审文章标题')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '加载更多（还有 2 条）' }));
    expect(await screen.findByText('第二页的文章')).toBeInTheDocument();
    // 第一页那条不能被换掉，页码推进到第二页后按钮收起。
    expect(screen.getByText('待审文章标题')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull();
    expect(callsTo(fetchMock, 'GET', '/api/admin/posts').some(c => c.url.searchParams.get('page') === '2')).toBe(true);
  });

  it('翻页遇到空页时收起按钮，不再报「已载入第 N 页」', async () => {
    // 并发把待审列表整页挤位后，这一页可能一条新的都没有：页码不推进、total 对齐
    // 已加载条数，按钮当场收起——否则「还有 N 条」永远算不没，每下都谎报成功。
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts': ({ url }: StubRequest) =>
        url.searchParams.get('page') === '2'
          // total 保持与第一页一致（虚高）：早退段把计数对齐到已加载条数才收起按钮，
          // 少了那段就会留下「还有 1 条」——这条断言因此独立判别，不靠文案兜。
          ? { items: [], total: 2, page: 2, pageSize: 20 }
          : { items: [post], total: 2, page: 1, pageSize: 20 },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /待审文章/ }));
    fireEvent.click(await screen.findByRole('button', { name: '加载更多（还有 1 条）' }));
    expect(await screen.findByText('后面的文章已经读完了')).toBeInTheDocument();
    expect(screen.queryByText('已载入第 2 页')).toBeNull();
    expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull();
    expect(screen.getByText('待审文章标题')).toBeInTheDocument();
  });

  it('已上线文章同样往后追加，不回到第一页', async () => {
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts': ({ url }: StubRequest) =>
        url.searchParams.get('status') === 'approved'
          ? url.searchParams.get('page') === '2'
            ? { items: [{ ...post, id: 'live-2', title: '已上线第二页' }], total: 2, page: 2, pageSize: 20 }
            : { items: [{ ...post, id: 'live-1', title: '已上线第一页' }], total: 2, page: 1, pageSize: 20 }
          : { items: [], total: 0, page: 1, pageSize: 20 },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /已上线文章/ }));
    expect(await screen.findByText('已上线第一页')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '加载更多（还有 1 条）' }));
    expect(await screen.findByText('已上线第二页')).toBeInTheDocument();
    expect(screen.getByText('已上线第一页')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull();
  });

  it('整页都是重复时不谎报读完，页码继续往后推进', async () => {
    // 新提交排在最前会把 offset 顶偏：这一页返回的都是已看过的条目，但后面的页
    // 还有没见过的。此时收起按钮 + 说「已经读完」等于在同一会话里永久翻不到。
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts': ({ url }: StubRequest) => {
        const page = url.searchParams.get('page');
        if (page === '3') return { items: [{ ...post, id: 'post-9', title: '第三页才出现的文章' }], total: 3, page: 3, pageSize: 20 };
        if (page === '2') return { items: [post], total: 3, page: 2, pageSize: 20 };
        return { items: [post], total: 3, page: 1, pageSize: 20 };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /待审文章/ }));
    fireEvent.click(await screen.findByRole('button', { name: '加载更多（还有 2 条）' }));
    expect(await screen.findByText('这一页没有新增内容，可能正在被并发调整')).toBeInTheDocument();
    expect(screen.queryByText('后面的文章已经读完了')).toBeNull();
    // 按钮必须留着，而且下一次点要请求第 3 页而不是重复要第 2 页。
    const again = screen.getByRole('button', { name: '加载更多（还有 2 条）' });
    expect(again).toBeEnabled();
    fireEvent.click(again);
    expect(await screen.findByText('第三页才出现的文章')).toBeInTheDocument();
  });

  it('翻页在途时退出，重进后按钮不会被永久禁用', async () => {
    // 在途响应的 finally 按会话代次设闸后不再动状态，busy 只能由退出清；
    // 漏掉这一步，重进后整片按钮都是禁用且没有任何解释，只能刷新页面恢复。
    const pending = deferred<unknown>();
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts': ({ url }: StubRequest) => (
        url.searchParams.get('page') === '2' ? pending.promise : { items: [post], total: 3, page: 1, pageSize: 20 }
      ),
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /待审文章/ }));
    fireEvent.click(await screen.findByRole('button', { name: '加载更多（还有 2 条）' }));
    // 用同一个按钮看 busy：签发按钮在「邀请码」页签里，当前停在待审文章，根本不在 DOM。
    await waitFor(() => expect(screen.getByRole('button', { name: '加载更多（还有 2 条）' })).toBeDisabled(), { timeout: 8000, interval: 100 });
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    // 重进不能再调 unlock()：它会再 renderApp 一次，页面上就有两个「进入」按钮了。
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    fireEvent.click(screen.getByRole('tab', { name: /待审文章/ }));
    expect(await screen.findByRole('button', { name: '加载更多（还有 2 条）' })).toBeEnabled();
    pending.resolve({ items: [], total: 3, page: 2, pageSize: 20 });
  });

  it('修订稿的通过确认说的是「线上内容会被替换」，新稿说「将立即公开」', async () => {
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts': { items: [{ ...post, editOf: 'post-1', targetTitle: '原稿标题', changedFields: ['body'] }], total: 1 },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /待审文章/ }));
    expect(await screen.findByText('待审文章标题')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '通过' }));
    expect(await screen.findByText(/线上内容会被替换并立即公开/)).toBeInTheDocument();
  });

  it('已下架站点两步确认后恢复', async () => {
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/stations/removed': { items: [removed] },
      'POST /api/admin/stations/gone-example-com/restore': { slug: removed.slug, restored: true },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /已下架站点/ }));
    // 列表按站名认人，slug 退到副行（只给 slug 时误下架后认不出是哪个站）。
    expect(await screen.findByText('已下架的示例站')).toBeInTheDocument();
    expect(screen.getByText(/gone\.example\.com/)).toBeInTheDocument();
    // 下架时间是排障信息，必须显示出来。
    expect(screen.getByText(/下架于/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '恢复' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认恢复' }));
    expect(await screen.findByText('已恢复')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/stations/gone-example-com/restore')).toHaveLength(1);
  });

  it('可回退站点：在线站也能退回上一版（误批最常见的就是在线站）', async () => {
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/stations/revertible': {
        items: [{ slug: 'online-shop', name: '在线示例站', url: 'https://online.example.com/', removedAt: null, snapshotAt: '2026-11-10T03:00:00.000Z' }],
      },
      'POST /api/admin/stations/online-shop/revert': { slug: 'online-shop', restoredName: '上一版', offerCount: 2 },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /可回退站点/ }));
    expect(await screen.findByText('在线示例站')).toBeInTheDocument();
    // 状态要写清楚：这个列表不分上下架（在线站也可能有快照）。
    expect(screen.getByText(/^在线/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '退回上次投稿前' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认退回' }));
    expect(await screen.findByText('已退回上次投稿前')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/stations/online-shop/revert')).toHaveLength(1);
  });

  it('没有快照的站不显示「退回上次投稿前」', async () => {
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/stations/removed': { items: [removed] },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /已下架站点/ }));
    await screen.findByText('已下架的示例站');
    // fixture 的 hasRevert 是 false：目录导入写进来的站没有快照，按钮不该出现。
    expect(screen.queryByRole('button', { name: '退回上次投稿前' })).not.toBeInTheDocument();
  });

  it('已下架文章两步确认后恢复', async () => {
    // 已发布内容必须能撤回。群友来源的文章原先只能「去飞书撤销通过」，
    // 而那条路走不通——撤销后记录直接不在批次里，生成不了下架请求。
    const withdrawn = { id: 'feishu-rec1', removedAt: '2026-11-10T05:00:00.000Z' };
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts/removed': { items: [withdrawn] },
      'POST /api/admin/posts/feishu-rec1/restore': { id: withdrawn.id, restored: true },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /已下架文章/ }));
    expect(await screen.findByText('feishu-rec1')).toBeInTheDocument();
    // 下架时间是排障信息：要能判断是哪次误操作。
    expect(screen.getByText(/下架于/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '恢复' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认恢复' }));
    expect(await screen.findByText('已恢复')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/posts/feishu-rec1/restore')).toHaveLength(1);
  });

  it('已上线文章可以下架，下架后跳到「已下架文章」', async () => {
    // 撤回入口只能放在已上线列表：待审的还没物化，实体不存在，
    // 在那里放「下架」点下去只会 404，但作者会以为稿子没了。
    const live = { ...post, id: 'post-1', status: 'approved' as const };
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts': { items: [live], total: 1 },
      'GET /api/admin/posts/removed': { items: [] },
      'POST /api/admin/posts/post-1/withdraw': { id: 'post-1', removed: true },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /已上线文章/ }));
    expect(await screen.findByText('待审文章标题')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '下架' }));
    // 一键下架会让文章立即从前台消失，和单条「通过」一样要二次确认。
    fireEvent.click(await screen.findByRole('button', { name: '确认下架' }));
    expect(await screen.findByText(/已下架，可在/)).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/posts/post-1/withdraw')).toHaveLength(1);
    // 操作完自动切到已下架列表，管理员能立刻确认结果
    expect(await screen.findByText('没有已下架的文章')).toBeInTheDocument();
  });

  it('已下架站点再次投稿时，审核卡片明确告警「通过会重新上线」', async () => {
    // 已下架的站不在公开目录里，impact 会把它当成「新建站点」；
    // 一次普通审核就把人工下架的决定覆盖掉，而审核员完全不知情。
    const downed = { slug: 'downed-1', name: '已下线的示例站', url: 'https://downed.example.com/', removedAt: '2026-11-01T00:00:00.000Z', hasRevert: false };
    stubApi({
      'GET /api/admin/submissions': {
        items: [{
          ...submission,
          payload: { ...(submission.payload as object), url: 'https://downed.example.com/' },
        }],
        total: 1,
      },
      'GET /api/admin/stations/removed': { items: [downed] },
    });
    await unlock();
    expect(await screen.findByText(/该站当前已下架：通过审核会把它重新上线/)).toBeInTheDocument();
  });

  it('待审文章列表不提供下架按钮', async () => {
    // 待审稿还没物化。这里给「下架」会渲染成一个必然 404 的按钮，
    // 而作者会以为投稿被删了——撤回只对已上线内容有意义。
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/posts': { items: [post], total: 1 },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /待审文章/ }));
    expect(await screen.findByText('待审文章标题')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '下架' })).toBeNull();
  });

  it('密钥被服务端拒绝时退回入口，不把无效密钥留在会话里', async () => {
    stubApi({ 'GET /api/admin/submissions': () => new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: '密钥无效' } }), { status: 403 }) });
    await unlock();
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    expect(sessionStorage.getItem('zdd.adminToken')).toBeNull();
  });

  it('单条操作失败时显示原因，列表保持可见', async () => {
    stubApi({
      'GET /api/admin/submissions': { items: [submission], total: 1 },
      'POST /api/admin/submissions/sub-1/review': () =>
        new Response(JSON.stringify({ error: { code: 'MODEL_EXISTS', message: '模型已存在' } }), { status: 409 }),
    });
    await unlock();
    fireEvent.click(await screen.findByRole('button', { name: '通过' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认通过' }));
    expect(await screen.findByText('模型已存在')).toBeInTheDocument();
    // 失败不该把已经取到的内容清空。
    expect(within(screen.getByRole('list')).getByText('示例站 · https://a.example.com/')).toBeInTheDocument();
  });
});

describe('审核台的批量语义', () => {
  it('批量审核部分失败时必须报出来，不能显示全部成功', async () => {
    const second = { ...submission, id: 'sub-2', originKey: 'b.example.com', payload: { name: '第二站', url: 'https://b.example.com/' } };
    stubApi({
      'GET /api/admin/submissions': { items: [submission, second], total: 2 },
      // 后端逐条独立事务：单条失败仍是 HTTP 200，错误只在 results[].error 里。
      'POST /api/admin/submissions/batch-review': {
        results: [{ id: 'sub-1', status: 'approved', reason: null },
          { id: 'sub-2', error: { status: 409, code: 'MODEL_EXISTS', message: '模型 m 已存在' } }],
      },
    });
    await unlock();
    await confirmApproveAll();
    expect(await screen.findByText('1 条未通过：模型 m 已存在')).toBeInTheDocument();
  });

  it('撞上数据库繁忙时合并同因提示，并把未处理条数说清楚', async () => {
    // 撞锁时每条错误都是同一句「数据库繁忙，请重试」。逐条拼起来会变成一条
    // 几百字的长横幅；而且库已经锁上了，后面还能发下一块吗——不能，
    // 继续发只会把前面几块的结果埋掉。
    const second = { ...submission, id: 'sub-2', originKey: 'b.example.com', payload: { name: '第二站', url: 'https://b.example.com/' } };
    stubApi({
      'GET /api/admin/submissions': { items: [submission, second], total: 2 },
      'POST /api/admin/submissions/batch-review': {
        results: [
          { id: 'sub-1', error: { status: 503, code: 'BUSY', message: '数据库繁忙，请重试' } },
          { id: 'sub-2', error: { status: 503, code: 'BUSY', message: '数据库繁忙，请重试' } },
        ],
      },
    });
    await unlock();
    await confirmApproveAll();
    expect(await screen.findByText('2 条未通过：数据库繁忙，请重试（2 条）')).toBeInTheDocument();
  });

  it('撞锁后停止后续分块，并把「未发出」的条数说清楚', async () => {
    // 150 条要发两块（上限 100）。第一块整块撞锁：库已经锁上了，第二块不该再发，
    // 而且要告诉审核员还剩 50 条没发出去——只报「100 条未通过」会让人以为都试过了。
    const page = (from: number) => Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${from + index}`, originKey: `s${from + index}.example.com`,
      payload: { name: `站 ${from + index}`, url: `https://s${from + index}.example.com/` },
    }));
    const pages: Record<string, unknown> = {};
    for (const [index, from] of [0, 50, 100].entries()) pages[`${index + 1}`] = { items: page(from), total: 150 };
    const fetchMock = stubApi({
      'GET /api/admin/submissions': ({ url }: StubRequest) => pages[url.searchParams.get('page') ?? '1'] ?? { items: [], total: 150 },
      'POST /api/admin/submissions/batch-review': ({ body }: StubRequest) => ({
        results: (body as { ids: string[] }).ids.map(id => ({ id, error: { status: 503, code: 'BUSY', message: '数据库繁忙，请重试' } })),
      }),
    });
    await unlock();
    await confirmApproveAll();
    expect(await screen.findByText('100 条未通过：数据库繁忙，请重试（100 条）；另有 50 条未发出')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/submissions/batch-review')).toHaveLength(1);
  });

  it('第二块直接 503 时，说出前一块已经做到哪了', async () => {
    // 第一块正常（100 条已通过），第二块整个请求 503。原来 catch 里只剩服务端
    // 那句「数据库繁忙」，results 声明在 try 里拿不到，管理员不知道自己这几十条
    // 是成了还是没成，只能整批重试——而重试会把已通过的报成「已审核」。
    const page = (from: number) => Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${from + index}`, originKey: `s${from + index}.example.com`,
      payload: { name: `站 ${from + index}`, url: `https://s${from + index}.example.com/` },
    }));
    const pages: Record<string, unknown> = {};
    for (const [index, from] of [0, 50, 100].entries()) pages[`${index + 1}`] = { items: page(from), total: 150 };
    let call = 0;
    stubApi({
      'GET /api/admin/submissions': ({ url }: StubRequest) => pages[url.searchParams.get('page') ?? '1'] ?? { items: [], total: 150 },
      'POST /api/admin/submissions/batch-review': ({ body }: StubRequest) => {
        call += 1;
        // 服务端对每个收到的 id 都回一条，第一块就是 100 条。
        if (call === 1) return { results: (body as { ids: string[] }).ids.map(id => ({ id, status: 'approved' })) };
        return apiError(503, 'BUSY', '数据库繁忙，请重试');
      },
    });
    await unlock();
    await confirmApproveAll();
    // 第一块 100 条都算已通过（不含被替代的），第二块 50 条发出去了但没拿到结果。
    // 文本可能被拆成多个文本节点，用 textContent 匹配整个容器。
    const alert = await screen.findByText((_, node) => node?.tagName === 'P' && (node.textContent ?? '').includes('已发出 150 条'));
    expect(alert.textContent).toContain('数据库繁忙，请重试');
    // 分多条断言，不要整串匹配：横幅里还有拒绝数等可变片段。
    expect(alert.textContent).toContain('已发出 150 条，其中已通过 100 条');
    expect(alert.textContent).toContain('未通过 0 条');
    // 第二块 50 条已经发出、一个结果都没拿回来。既不在「已通过」也不在
    // 「未发出」，不报出来就是凭空少了 50 条。
    expect(alert.textContent).toContain('50 条未拿到结果（可重试）');
  });

  it('被后端自动拒绝的行不混进「已通过」，并带上拒绝原因', async () => {
    // rejected 是后端写下的结论（这里是改稿基线已作废），不是审核员点通过的
    // 那几条。原来「已通过」= 无错误条目数 − superseded，把 rejected 一并算成
    // 通过，管理员以为内容上线了，其实被拒了。
    // reason 用真实的作废文案：「站点已不存在，视为已下架」其实是 approved+reason
    // （submissions.ts 的 materialize 分支），拿它当 rejected 的 fixture 是假的。
    const stale = '文章已更新到第 3 版，这次修改基于第 2 版，已作废';
    const second = { ...submission, id: 'sub-2', originKey: 'b.example.com', payload: { name: '第二站', url: 'https://b.example.com/' } };
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [submission, second], total: 2 },
      'POST /api/admin/submissions/batch-review': {
        results: [{ id: 'sub-1', status: 'approved', reason: null }, { id: 'sub-2', status: 'rejected', reason: stale }],
      },
    });
    await unlock();
    await confirmApproveAll();
    // 桩要与请求自洽：列表里两条，发出去就得是这两个 id，否则「已拒绝 1 条」
    // 是凭空造的响应，ids↔results 的映射根本没验到。
    expect(callsTo(fetchMock, 'POST', '/api/admin/submissions/batch-review')[0].body)
      .toMatchObject({ ids: ['sub-1', 'sub-2'] });
    // 结论词「已作废」必须在横幅里——本批的立论就是说清为什么被拒。
    expect(await screen.findByText(`已通过 1 条，已拒绝 1 条（${stale}）`)).toBeInTheDocument();
  });

  it('第一块就 503 时也报得出已发出，不因结果空着而闭口', async () => {
    // 进度原来按 results.length > 0 判断：第一块整个请求 503 时 results 是空的，
    // 这句就被整个省掉，「一条都没落地」被读成「还没开始发」。
    // 「未拿到结果」那段同理不能按「前一块有结果」算。
    const items = Array.from({ length: 120 }, (_, index) => ({
      ...submission, id: `sub-${index}`, originKey: `s${index}.example.com`,
      payload: { name: `站 ${index}`, url: `https://s${index}.example.com/` },
    }));
    stubApi({
      'GET /api/admin/submissions': ({ url }: StubRequest) => (url.searchParams.get('page') === '2'
        ? { items: items.slice(100, 120), total: 120 }
        : { items: items.slice(0, 100), total: 120 }),
      'POST /api/admin/submissions/batch-review': () => apiError(503, 'BUSY', '数据库繁忙，请重试'),
    });
    await unlock();
    await confirmApproveAll();
    const alert = await screen.findByText((_, node) => node?.tagName === 'P' && (node.textContent ?? '').includes('已发出 100 条'));
    expect(alert.textContent).toContain('已通过 0 条');
    expect(alert.textContent).toContain('100 条未拿到结果（可重试）');
    expect(alert.textContent).toContain('另有 20 条未发出');
  });

  it('拒绝原因过长时截断，不把横幅撑成一段论文', async () => {
    const long = '文章已更新到第 9 版，这次修改基于第 1 版，审核期间又连续改了七次所以这一版整体作废，请重新对照最新正文再提交一次';
    stubApi({
      'GET /api/admin/submissions': { items: [submission], total: 1 },
      'POST /api/admin/submissions/batch-review': {
        results: [{ id: 'sub-1', status: 'rejected', reason: long }],
      },
    });
    await unlock();
    await confirmApproveAll();
    const banner = await screen.findByText(/已拒绝 1 条（/);
    // 59 字的长因要截：横幅里应该头尾都在、中间用省略号，总长度压住。
    // （真实的服务端作废文案是 27 字，在阈值内整句保留——那条由下面
    // 「多条同因」用例断言「已作废」完整出现。）
    expect((banner.textContent ?? '').length).toBeLessThan(70);
    expect(banner.textContent).toContain('…');
    expect(banner.textContent).toContain('文章已更新到第 9 版');
    expect(banner.textContent).not.toContain('审核期间又连续改了七次');
  });

  it('翻页之间有人在审核时，重叠的那条不数两遍也不提前收工', async () => {
    // 页与页重叠是真实会发生的：第 1 页取完之后有人通过了一条，后面的行往前挤，
    // 第 2 页的首条就是第 1 页的末条。原来直接 concat：按钮显示「(101)」，
    // 而 all.length 也比真实条数先够到 total，可能提前停手漏掉最后一页。
    const page = (from: number) => Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${from + index}`, originKey: `s${from + index}.example.com`,
      payload: { name: `站 ${from + index}`, url: `https://s${from + index}.example.com/` },
    }));
    const first = page(0);
    // 取完第 1 页后有人通过了一条，后面的行整体前移：第 2 页首条与第 1 页末条
    // 重复，且只剩 49 条（没装满 = 到页尾了）。
    const second = [...first.slice(-1), ...page(50).slice(0, 48)];
    const fetchMock = stubApi({
      'GET /api/admin/submissions': ({ url }: StubRequest) => (url.searchParams.get('page') === '2'
        ? { items: second, total: 99 }
        : { items: first, total: 100 }),
      'POST /api/admin/submissions/batch-review': ({ body }: StubRequest) => ({
        results: (body as { ids: string[] }).ids.map(id => ({ id, status: 'approved', reason: null })),
      }),
    });
    await unlock();
    // 99 条而不是 100：重复那条只数一遍。
    expect(await screen.findByRole('tab', { name: '待审投稿 (98)' })).toBeInTheDocument();
    await confirmApproveAll();
    const sent = callsTo(fetchMock, 'POST', '/api/admin/submissions/batch-review')[0].body as { ids: string[] };
    // 98 = 50 + 48：重复那条只数一遍，页尾按「没装满」判定而不是凑 total。
    expect(sent.ids).toHaveLength(98);
    expect(new Set(sent.ids).size).toBe(98);
    expect(sent.ids).toContain('sub-49');
    expect(sent.ids).toContain('sub-97');
    // 第 3 页不该再发：第 2 页只有 49 条，已经说明后面没有行了。
    expect(callsTo(fetchMock, 'GET', '/api/admin/submissions')).toHaveLength(2);
  });

  it('多条同因与被拒但没给原因的条目分别说清', async () => {
    // rejected 里允许有条目没有 reason（驳回不填理由），不点明就会被读成
    // 「三条同一个原因」；同因重复时要合并计数，别把横幅写成三遍同样的话。
    const stale = '文章已更新到第 3 版，这次修改基于第 2 版，已作废';
    const rows = [0, 1, 2].map(index => ({
      ...submission, id: `sub-${index + 1}`, originKey: `s${index}.example.com`,
      payload: { name: `站 ${index}`, url: `https://s${index}.example.com/` },
    }));
    stubApi({
      'GET /api/admin/submissions': { items: rows, total: 3 },
      'POST /api/admin/submissions/batch-review': {
        results: [
          { id: 'sub-1', status: 'rejected', reason: stale },
          { id: 'sub-2', status: 'rejected', reason: stale },
          { id: 'sub-3', status: 'rejected', reason: null },
        ],
      },
    });
    await unlock();
    await confirmApproveAll();
    expect(await screen.findByText(`已拒绝 3 条（${stale}×2，另 1 条未给原因）`)).toBeInTheDocument();
  });

  it('1000 条整页的边界：20 个满页取满即返回，不需要空页探针，也不反过来报错', async () => {
    // total 恰好是 pageSize 的整数倍（1000 = 20 个满页）时没有短页可探。
    // 循环走完由 `all.length >= maxTotal` 兜底正常返回——这条用例钉住两件事：
    // 只发 20 次 GET（不额外探空页），且不会在取满之后反而抛「条数过多」。
    const page = (from: number) => Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${from + index}`, originKey: `s${from + index}.example.com`,
      payload: { name: `站 ${from + index}`, url: `https://s${from + index}.example.com/` },
    }));
    const fetchMock = stubApi({
      'GET /api/admin/submissions': ({ url }: StubRequest) => {
        const number = Number(url.searchParams.get('page'));
        return number <= 20 ? { items: page((number - 1) * 50), total: 1000 } : { items: [], total: 1000 };
      },
    });
    await unlock();
    expect(await screen.findByRole('tab', { name: '待审投稿 (1000)' })).toBeInTheDocument();
    // 20 个满页就够：不再多发一页空页去探，取满由循环外的 all.length >= maxTotal 兜底。
    expect(callsTo(fetchMock, 'GET', '/api/admin/submissions')).toHaveLength(20);
  });

  it('每页只挤出一条新行（窗口慢漂移）时翻到上限，报出已取与总数两个数', async () => {
    // 每页 49 条旧行 + 1 条新行：stalePages 永远归零，会一路翻到上限。这时
    // 手里的条数远没到 total，「待审条目过多（超过 70 条），请先分批处理」
    // 是误导——真因是窗口在漂，重新加载才对。
    const first = Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${index}`, originKey: `s${index}.example.com`,
      payload: { name: `站 ${index}`, url: `https://s${index}.example.com/` },
    }));
    stubApi({
      'GET /api/admin/submissions': ({ url }: StubRequest) => {
        const number = Number(url.searchParams.get('page'));
        const fresh = { ...submission, id: `fresh-${number}`, originKey: `fresh-${number}.example.com`,
          payload: { name: `新站 ${number}`, url: `https://fresh-${number}.example.com/` } };
        return { items: [fresh, ...first.slice(1)], total: 1000 };
      },
    });
    await unlock();
    // 每页都有 1 条新行 → 不会触发「连续三页零新增」的停滞判定，会一路翻到
    // 页数上限；报的是「翻到页数上限，已取 N 条，服务端共 M 条」，不再拿
    // all.length 去猜是超量还是停滞（那个判断会随重叠量在 2049/2050 间抖动）。
    // 20 页：首屏 50 条新 + 后 19 页各 1 条新 = 69 条。
    expect(await screen.findByText(/翻到页数上限：已取 69 条，翻页时服务端最多报过 1000 条/)).toBeInTheDocument();
  });

  it('待审恰好等于封顶条数（2050）时，41 页都装满也算取全，不能反过来报条数过多', async () => {
    // 2050 = 41 个满页：没有短页可探，循环会正常走完。此时 all.length 已经
    // 等于 maxTotal，必须正常返回；否则会把一个刚好 2050 条的队列判成超量。
    const page = (from: number) => Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${from + index}`, originKey: `s${from + index}.example.com`,
      payload: { name: `站 ${from + index}`, url: `https://s${from + index}.example.com/` },
    }));
    stubApi({
      'GET /api/admin/submissions': ({ url }: StubRequest) => {
        const number = Number(url.searchParams.get('page'));
        return { items: page((number - 1) * 50), total: 2050 };
      },
    });
    await unlock();
    expect(await screen.findByRole('tab', { name: '待审投稿 (2050)' })).toBeInTheDocument();
    expect(screen.queryByText(/翻到页数上限/)).not.toBeInTheDocument();
  });

  it('服务端报出天文数字的 total 时按绝对页数封顶，不会串行发几千个请求', async () => {
    // maxPages 会跟着 total 长，而 total 是服务端说的。真给一个 100000 的
    // 响应，光算页数就会发 2001 个串行请求、渲染 10 万行——用户等死、服务端
    // 被打爆。封顶到 41 页后直接报「条数过多」，让管理员走分批。
    // 混合批：2050 条里掺 1 条下架请求。两个弹窗的分项都要能加回已加载数，
    // 下架弹窗同样得带封顶说明——下架请求也可能在后面没加载的那段。
    const page = (from: number) => Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${from + index}`, originKey: `s${from + index}.example.com`,
      action: from === 0 && index === 0 ? 'remove' : 'upsert',
      // 下架投稿的真实 payload 长这样（summarize 读 payload.slug），别拿站点
      // 新增的 {name,url} 凑数——那样「下架 」后面是空的，用例却照样绿。
      payload: from === 0 && index === 0
        ? { slug: 's0-example-com', submissionId: 'sub-0' }
        : { name: `站 ${from + index}`, url: `https://s${from + index}.example.com/` },
    }));
    const fetchMock = stubApi({
      'GET /api/admin/submissions': ({ url }: StubRequest) => {
        const number = Number(url.searchParams.get('page'));
        return { items: page((number - 1) * 50), total: 100000 };
      },
    });
    await unlock();
    // 报错要说清两个数，并且把已经取到的 2050 条摆出来——只报错的话管理员
    // 既看不到也审不了，2000 条以上直接变成死路。
    // 写死 41：这是产品上的封顶值（admin.ts 里 MAX_PAGES 不含它），导出常量来
    // 推数字的话，有人把封顶改成 400 用例也照样绿——那正是这条用例要拦的。
    const cap = 2050;
    expect(await screen.findByText(new RegExp(`已取 ${cap} 条，翻页时服务端最多报过 100000 条`))).toBeInTheDocument();
    // 页签要显示「已加载/总数」：只显示 (2050) 会被读成待审一共就这么多。
    expect(await screen.findByRole('tab', { name: `待审投稿 (${cap}/100000)` })).toBeInTheDocument();
    expect(callsTo(fetchMock, 'GET', '/api/admin/submissions')).toHaveLength(41);
    // 「全部通过」四个字容易被读成「把全部待审都审掉」，确认弹窗必须写明只处理
    // 已加载的这批、还有多少没加载，分项（新增/更新 2049、下架 1）还要能加回 2050。
    const capped = `注意：目前只加载了前 ${cap} 条（服务端报过待审共 100000 条；新增/更新 ${cap - 1}、下架 1），其余 ${100000 - cap} 条未加载。`;
    fireEvent.click(await screen.findByRole('button', { name: /^全部通过/ }));
    expect(await screen.findByText(new RegExp(`确认通过 ${cap - 1} 条新增/更新投稿？${capped}此操作不可撤销。`))).toBeInTheDocument();
    // 下架弹窗也要同一句边界说明：删掉它的话下面这条断言会红。
    fireEvent.click(await screen.findByRole('button', { name: /^批准下架/ }));
    expect(await screen.findByText(new RegExp(`确认批准 1 条下架请求？站点会立刻从线上消失，可在「已下架」里恢复。${capped}`))).toBeInTheDocument();
    // 下架条目的摘要按 slug 显示，fixture 得用真实 payload 才测得到。
    expect(screen.getByText('下架 s0-example-com')).toBeInTheDocument();
  });

  it('审核进行中切到别的页签，返回的封顶提示不会挂在别的页签上', async () => {
    // 批量审核进行中页签没禁用，用户能切走；approveAll 末尾调的 load 用的是点击时
    // 的旧 tab 值，等它返回并设上 cappedNotice 时，切页 effect 早就跑完了——提示
    // 会挂在「待审文章」页签上。所以渲染层要按当前页签挡住。
    // 这里走「连续三页零新增」那条停滞路径：它同样返回 partial 并设 cappedNotice，
    // 但只有 50 行。用 41 页 2050 行的封顶路径测同一件事，光重渲染就要 20 秒
    // （每张投稿卡都带二次确认按钮，busy 一变整列重画），整条用例实测 45s 超时。
    const first = Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${index}`, originKey: `s${index}.example.com`,
      payload: { name: `站 ${index}`, url: `https://s${index}.example.com/` },
    }));
    const review = deferred<unknown>();
    stubApi({
      'GET /api/admin/submissions': { items: first, total: 100 },
      'GET /api/admin/posts': { items: [], total: 0 },
      'POST /api/admin/submissions/batch-review': () => review.promise,
    });
    await unlock();
    await screen.findByText(/待审列表翻页停滞/);
    fireEvent.click(screen.getByRole('button', { name: /^全部通过/ }));
    fireEvent.click(await screen.findByRole('button', { name: '确认全部通过' }));
    // 请求还挂着，先切走。
    fireEvent.click(await screen.findByRole('tab', { name: /待审文章/ }));
    await screen.findByText('没有待审文章');
    review.resolve({ results: [] });
    // 顺序要紧：先等第二轮真把状态写进来，再断言提示不存在。反过来写的话，请求刚
    // 发出、setCappedNotice 还没落盘，那条「不存在」就是空断言（变异能红只是抢到了
    // act flush 的时序，不是构造保证）。
    // 页签重新显示「待审投稿 (50/100)」即状态已写的证据：切页 effect 会把它清成裸
    // 「待审投稿」，而带 /总数 只可能来自停滞或封顶分支——那两个分支与 cappedNotice
    // 在同一处一起 set，所以提示是被页签守卫挡住的，不是没设。
    expect(await screen.findByRole('tab', { name: '待审投稿 (50/100)' })).toBeInTheDocument();
    expect(screen.queryByText(/翻页停滞|翻到页数上限/)).not.toBeInTheDocument();
  });

  it('服务端翻页原地打转时报错，既不拿半截列表冒充取全也不空转到上限', async () => {
    // 每页都返回同样的 50 条、total 说 100：窗口卡住或服务端分页有 bug。
    // 这时静默返回 50 条的话，管理员点「全部通过」只过了 50 条，界面还显示
    // 「已通过 50 条」像一切正常——漏掉的那 50 条没人知道。
    const first = Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${index}`, originKey: `s${index}.example.com`,
      payload: { name: `站 ${index}`, url: `https://s${index}.example.com/` },
    }));
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: first, total: 100 },
      'POST /api/admin/submissions/batch-review': { results: [] },
    });
    await unlock();
    expect(await screen.findByText(/待审列表翻页停滞/)).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/submissions/batch-review')).toHaveLength(0);
    // 停滞判定要早于页数上限生效：否则每次都要空头发满 20 个请求才报错，
    // 既拖慢界面也把同一份列表反复压给服务端。
    expect(callsTo(fetchMock, 'GET', '/api/admin/submissions')).toHaveLength(4);
    // 停滞也要把已取到的行摆出来（partial）：只报错就又回到「既看不到也审不了」
    // 的死路，那是上一批刚修掉的东西。
    expect(await screen.findByRole('tab', { name: '待审投稿 (50/100)' })).toBeInTheDocument();
  });

  it('待审超过一页时翻页取全，而不是只看第一页 50 条', async () => {
    const page = (from: number) => Array.from({ length: 50 }, (_, index) => ({
      ...submission, id: `sub-${from + index}`, originKey: `s${from + index}.example.com`,
      payload: { name: `站 ${from + index}`, url: `https://s${from + index}.example.com/` },
    }));
    const first = page(0);
    const second = page(50);
    const fetchMock = stubApi({
      // 第 3 页越界返回空：判停认的是「这一页没装满」，不是「凑够了 total」。
      'GET /api/admin/submissions': ({ url }: StubRequest) => (url.searchParams.get('page') === '2'
        ? { items: second, total: 100 }
        : url.searchParams.get('page') === '3'
          ? { items: [], total: 100 }
          : { items: first, total: 100 }),
    });
    await unlock();
    expect(await screen.findByRole('tab', { name: '待审投稿 (100)' })).toBeInTheDocument();
    const pages = callsTo(fetchMock, 'GET', '/api/admin/submissions').map(call => call.url.searchParams.get('page'));
    expect(pages).toContain('2');
  });

  it('取消二次确认时不发批量请求', async () => {
    const fetchMock = stubApi({ 'GET /api/admin/submissions': { items: [submission], total: 1 } });
    await unlock();
    // 按钮文案现在带条数（「全部通过（N 条新增/更新）」），并把下架请求拆到另一个按钮。
    fireEvent.click(await screen.findByRole('button', { name: /^全部通过/ }));
    // 展开后点「取消」：不该发出任何批量请求。
    expect(screen.getByText(/确认通过 1 条新增\/更新投稿/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(callsTo(fetchMock, 'POST', '/api/admin/submissions/batch-review')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: '确认全部通过' })).not.toBeInTheDocument();
  });

  it('退出后已隐藏的评论小节一并清空，不留残留正文', async () => {
    // hiddenComments 是管理台上唯一带着评论正文的列表：退出不清的话，
    // 下一位审核员登录后、新数据落地前，上一位看到的正文还会先渲染出来。
    const fetch1 = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [], total: 0, pageSize: 20, nextCursor: null },
      'GET /api/admin/comments/hidden': { items: [{ id: 'c-7', targetType: 'station', targetId: 'whale-demo', targetLabel: '大肥鱼试验站', content: '被误伤的评论', hiddenAt: '2026-11-21T00:00:00.000Z' }], total: 1, pageSize: 20, nextCursor: null },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    expect(await screen.findByText('被误伤的评论')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    expect(screen.queryByText('被误伤的评论')).not.toBeInTheDocument();
    expect(screen.queryByText(/已隐藏的评论/)).not.toBeInTheDocument();
    // 不能再调 unlock()：它会再 renderApp 一次，页面上就有两个「进入」按钮了。
    // 第二个会话的桩返回空列表，且必须装在点「进入」之前——否则重登的
    // load('reports') 会拿旧桩把同一条数据重新灌进来，测试就分不清
    // 「驻留的旧 state」和「新数据」了。
    const fetch2 = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [], total: 0, pageSize: 20, nextCursor: null },
      'GET /api/admin/comments/hidden': { items: [], total: 0, pageSize: 20, nextCursor: null },
    });
    fireEvent.change(screen.getByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    // 重进后页签带计数徽标（如「举报 (0)」），用正则匹配前缀。
    fireEvent.click(await screen.findByRole('tab', { name: /^举报/ }));
    expect(screen.queryByText('被误伤的评论')).not.toBeInTheDocument();
  });

  it('退出后清空内存里的列表，不留残留数据', async () => {
    stubApi({ 'GET /api/admin/submissions': { items: [submission], total: 1 } });
    await unlock();
    await screen.findByText('示例站 · https://a.example.com/');
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    // 回到入口态，旧列表不再渲染。
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    expect(screen.queryByText('示例站 · https://a.example.com/')).not.toBeInTheDocument();
  });
  it('superseded 单独披露，不混进「已通过」', async () => {
    // 被同站新版本替代的行线上是另一版；笼统算进「已通过」会让审核员
    // 以为这批内容都按自己看到的版本上线了。
    stubApi({ 'GET /api/admin/submissions': { items: [submission], total: 1 },
      'POST /api/admin/submissions/batch-review': { results: [
        { id: 'sub-1', status: 'superseded', reason: null },
      ] } });
    await unlock();
    await confirmApproveAll();
    expect(await screen.findByText(/已被同站新版本替代/)).toBeInTheDocument();
    expect(screen.queryByText(/^已通过 1 条$/)).not.toBeInTheDocument();
  });

  it('账号运维页可以禁用账号、恢复账号、重置密码（不再只能手打 curl）', async () => {
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'POST /api/admin/users/alice/disable': { handle: 'alice', disabled: true },
      'POST /api/admin/accounts/reset-password': { ok: true, handle: 'alice', revokedSessions: 2, revokedAgentTokens: 1 },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '账号' }));
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'alice' } });

    // 禁用是破坏性操作：二次确认，且确认前不发请求。
    fireEvent.click(screen.getByRole('button', { name: '禁用账号' }));
    expect(callsTo(fetchMock, 'POST', '/api/admin/users/alice/disable')).toHaveLength(0);
    fireEvent.click(await screen.findByRole('button', { name: '确认禁用' }));
    expect(await screen.findByText('已禁用 alice')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/users/alice/disable')[0].body).toEqual({ disabled: true });

    fireEvent.click(screen.getByRole('button', { name: '恢复账号' }));
    expect(await screen.findByText('已恢复 alice')).toBeInTheDocument();

    // 重置密码：结果里带回吊销数量，管理员能确认「旧会话真的失效了」。
    fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'a-strong-password-42' } });
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认重置' }));
    expect(await screen.findByText(/吊销 2 个会话、1 个 Agent 凭证/)).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/accounts/reset-password')[0].body).toEqual({ username: 'alice', newPassword: 'a-strong-password-42' });
  });

  it('操作记录页签列出「谁、什么动作、对什么」，并支持署名', async () => {
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/audit': {
        items: [{ id: 'a1', actor: '值班-小王', ip: '127.0.0.1', action: 'account.tokens', target: 'alice', detail: { delta: 50, memo: '补偿' }, at: '2026-11-10T03:00:00.000Z' }],
        nextCursor: null,
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '操作记录' }));
    expect(await screen.findByText('值班-小王')).toBeInTheDocument();
    expect(screen.getByText('account.tokens')).toBeInTheDocument();
    expect(screen.getByText('alice')).toBeInTheDocument();
    // 资金类动作要连金额与理由一起看得见。
    expect(screen.getByText(/"memo":"补偿"/)).toBeInTheDocument();
    // 署名输入框：写进后续请求头（百分号编码，HTTP 头只能是 Latin-1）。
    const input = screen.getByLabelText(/操作人署名/);
    fireEvent.change(input, { target: { value: '张三' } });
    expect(localStorage.getItem('zhidedeng.admin.operator')).toBe('张三');
  });

  it('页签有 tablist/tab 语义，「退出」不冒充页签', async () => {
    stubApi({ 'GET /api/admin/submissions': { items: [submission], total: 1 } });
    await unlock();
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    const tabs = screen.getAllByRole('tab');
    // 待审投稿 / 待审文章 / 已上线文章 / 已下架站点 / 已下架文章 / 可回退站点 / 举报 / 账号 / 邀请码 / 操作记录
    expect(tabs.map(tab => tab.textContent?.trim().split(' ')[0])).toEqual(['待审投稿', '待审文章', '已上线文章', '已下架站点', '已下架文章', '可回退站点', '举报', '账号', '邀请码', '操作记录']);
    expect(tabs.some(tab => tab.textContent?.includes('退出'))).toBe(false);
    expect(screen.getByRole('tab', { name: /待审投稿/ })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('拒绝理由与时间兜底', () => {
  it('拒绝时可以填理由，理由随请求一起提交，作者能在 /me 看到', async () => {
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [submission], total: 1 },
      'POST /api/admin/submissions/sub-1/review': { ...submission, status: 'rejected', reason: '链接打不开' },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('button', { name: '拒绝' }));
    // 先展开理由输入，再确认，避免误点直接驳回。
    fireEvent.change(screen.getByLabelText('驳回理由（可选）'), { target: { value: ' 链接打不开 ' } });
    fireEvent.click(screen.getByRole('button', { name: '确认拒绝' }));
    expect(await screen.findByText('已拒绝')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/submissions/sub-1/review')[0].body)
      .toEqual({ status: 'rejected', reason: '链接打不开' });
  });

  it('理由留空时不传 reason 字段', async () => {
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [submission], total: 1 },
      'POST /api/admin/submissions/sub-1/review': { ...submission, status: 'rejected' },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('button', { name: '拒绝' }));
    fireEvent.click(screen.getByRole('button', { name: '确认拒绝' }));
    await screen.findByText('已拒绝');
    expect(callsTo(fetchMock, 'POST', '/api/admin/submissions/sub-1/review')[0].body).toEqual({ status: 'rejected' });
  });

  it('下架时间不合法时显示「时间未知」，不渲染 Invalid Date', async () => {
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/stations/removed': { items: [{ slug: 'bad-time', removedAt: 'not-a-date', name: '坏时间站', url: null, hasRevert: false }] },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /已下架站点/ }));
    expect(await screen.findByText(/时间未知/)).toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });
});

describe('管理接口被反代挡住时的提示', () => {
  it('404 解释成「未对公网开放」而不是「请求失败」', async () => {
    // nginx 模板对 /api/admin/ 直接 return 404。不解释的话，运维只会看到
    // 「请求失败（404）」然后去翻后端日志，而后端根本没收到请求。
    adminToken.set('k'.repeat(32));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
    await expect(admin.listSubmissions('pending')).rejects.toThrow(/未对公网开放/);
  });
});

describe('管理密钥被拒时的反馈', () => {
  it('密钥无效时退回输入态并说明原因，而不是静默清空', async () => {
    adminToken.set('k'.repeat(32));
    // 键是「方法 路径」；返回体用 apiError 拼成标准错误形状。
    stubApi({ 'GET /api/admin/submissions': apiError(403, 'FORBIDDEN', 'token 无效') });
    renderApp('/admin');
    // 退回输入态：输入框重新出现
    expect(await screen.findByLabelText(/管理密钥/)).toBeTruthy();
    // 且必须给出原因，否则用户以为按钮没反应
    expect(await screen.findByText(/管理密钥无效/)).toBeTruthy();
    // 失效的密钥不应该留在存储里
    expect(sessionStorage.getItem('zdd.adminToken')).toBeNull();
  });
});

describe('待审卡片的变更提示', () => {
  const stationItem = (slug: string, url: string, lowestRate: number) => ({
    slug, name: slug, url, description: '现在的描述', lowestRate,
  });
  const pendingStation = (url: string, channel = 'feishu') => ({
    ...submission, channel,
    payload: {
      name: '示例站', url, description: '被换掉的描述',
      rechargeThreshold: null, paymentMethods: [], offers: [{ modelSlug: 'claude-sonnet', rate: 0.3 }],
    },
  });

  it('站点地址是 FQDN 尾点写法时，也认出「已有站点」而不是「新建」', async () => {
    // 归一不一致时，尾点站会被当成新站，审核员看不到「这一通过会覆盖什么」。
    stubApi({
      'GET /api/admin/submissions': { items: [pendingStation('https://dotui.example.com/')], total: 1 },
      'GET /api/stations': { items: [stationItem('sub-dotui-example-com', 'https://dotui.example.com./', 0.9)], total: 1 },
    });
    await unlock();
    expect(await screen.findByText(/更新已有站点/)).toBeInTheDocument();
    expect(screen.queryByText(/新建站点/)).not.toBeInTheDocument();
  });

  it('agent 渠道且站点地址带尾点时，仍认作更新（这一层没有分组兜底）', async () => {
    // 非飞书渠道不分组，不存在「分组兜底」替它兜住尾点差异，所以这条专门钉精确层：
    // 少一次去尾点，审核员就会看到「新建站点」，而实际是覆盖已有站。
    stubApi({
      'GET /api/admin/submissions': { items: [pendingStation('https://dotagent2.example.com/', 'agent')], total: 1 },
      'GET /api/stations': { items: [stationItem('sub-dotagent2', 'https://dotagent2.example.com./', 0.9)], total: 1 },
    });
    await unlock();
    expect(await screen.findByText(/更新已有站点/)).toBeInTheDocument();
    expect(screen.queryByText(/新建站点/)).not.toBeInTheDocument();
  });

  it('www 与裸域各有一条站时，按精确 hostname 命中，不取错的那条', async () => {
    // 服务端认领是「精确优先」。只按飞书分组键找会取到另一条，倍率提示就指错了站。
    stubApi({
      'GET /api/admin/submissions': { items: [pendingStation('https://twin.example.com/')], total: 1 },
      'GET /api/stations': {
        items: [
          stationItem('sub-twin', 'https://twin.example.com/', 0.9),
          stationItem('sub-www-twin', 'https://www.twin.example.com/', 0.5),
        ],
        total: 2,
      },
    });
    await unlock();
    // 投稿是裸域 → 必须拿裸域那条的 0.9x
    expect(await screen.findByText(/最低倍率 0\.9x → 0\.3x/)).toBeInTheDocument();
  });

  it('web/agent 渠道不套用飞书分组：只会新建站时如实提示「新建站点」', async () => {
    // 服务端只对 channel==='feishu' 分组；web/agent 投 www 写法会另建一条站。
    // 审核台若照飞书口径分组，会误报「更新已有站点」，审核员以为在覆盖。
    stubApi({
      'GET /api/admin/submissions': { items: [pendingStation('https://www.solo.example.com/', 'agent')], total: 1 },
      'GET /api/stations': { items: [stationItem('sub-solo', 'https://solo.example.com/', 0.9)], total: 1 },
    });
    await unlock();
    expect(await screen.findByText(/新建站点/)).toBeInTheDocument();
    expect(screen.queryByText(/更新已有站点/)).not.toBeInTheDocument();
  });

  it('飞书渠道仍然按分组兜底：www 写法更新裸域那条站', async () => {
    stubApi({
      'GET /api/admin/submissions': { items: [pendingStation('https://www.solo.example.com/', 'feishu')], total: 1 },
      'GET /api/stations': { items: [stationItem('sub-solo', 'https://solo.example.com/', 0.9)], total: 1 },
    });
    await unlock();
    expect(await screen.findByText(/更新已有站点/)).toBeInTheDocument();
  });

  it('站点更新时提示报价将被整包替换，并给出最低倍率变化', async () => {
    // 线上已有该站点（catalog 带 lowestRate），投稿会把报价整包替换掉
    stubApi({
      'GET /api/admin/submissions': {
        items: [{
          ...submission, channel: 'agent', actorHandle: 'someone',
          payload: {
            slug: 'sub-a-example-com', name: '示例站', url: 'https://a.example.com/', description: '被换掉的描述',
            rechargeThreshold: null, paymentMethods: [], offers: [{ modelSlug: 'claude-sonnet', rate: 0.3 }],
          },
        }],
        total: 1,
      },
      'GET /api/stations': {
        // url 必须给：审核台按 hostname 反查当前站点（payload 里没有 slug）。
        items: [{ slug: 'sub-a-example-com', name: '示例站', url: 'https://a.example.com/', description: '现在的描述', lowestRate: 0.9 }],
        total: 1,
      },
    });
    await unlock();
    // 审核员必须看到「这一通过会替换报价」以及倍率会变成多少
    expect(await screen.findByText(/报价将被整包替换为 1 条/)).toBeInTheDocument();
    expect(await screen.findByText(/最低倍率 0\.9x → 0\.3x/)).toBeInTheDocument();
  });
});

describe('Hook顺序', () => {
 it('锁定态和解锁态渲染的 hook数量一致，不触发 React的 Hooks警告', async () => {
 // 回归：`useCatalog()` 曾经被放在 `if (!token) return ...` 之后。锁定态渲染到
 // useEffect 就结束，解锁态多出一个 useContext，React 直接报
 // 「change in the order of Hooks」——这是硬性规则，不是可以忽略的警告。
 const errors: string[] = [];
 const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
 errors.push(args.map(String).join(' '));
 });
 try {
 await unlock();
 await screen.findByRole('heading', { name: '审核台' });
 expect(errors.filter(line => /order of Hooks/.test(line))).toEqual([]);
 } finally {
 spy.mockRestore();
 }
 });
});

describe('举报页签分页', () => {
  const makeReport = (id: string) => ({
    id, targetType: 'comment' as const, targetId: `c-${id}`, reporterHandle: 'demo-pedal',
    reason: `理由 ${id}`, detail: null, status: 'open' as const,
    createdAt: '2026-11-20T00:00:00.000Z', handledAt: null, targetAlive: true, targetLabel: `评论 ${id}`,
  });

  it('首次请求不带游标，「加载更多」带上一页返回的游标并追加', async () => {
    const fetchMock = stubApi({
      'GET /api/admin/reports': ({ url }: { url: URL }) => (
        url.searchParams.get('cursor') === null
          ? { items: [makeReport('a'), makeReport('b')], total: 3, pageSize: 20, nextCursor: '2026-11-20T00:00:00.000Z|7' }
          : { items: [makeReport('c')], total: 3, pageSize: 20, nextCursor: null }
      ),
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /举报/ }));
    expect(await screen.findByText('理由 a')).toBeInTheDocument();
    const first = callsTo(fetchMock, 'GET', '/api/admin/reports').at(-1)!;
    expect(first.url.searchParams.get('cursor')).toBeNull();
    expect(first.url.searchParams.get('pageSize')).toBe('20');

    fireEvent.click(screen.getByRole('button', { name: /加载更多（共 3 条）/ }));
    expect(await screen.findByText('理由 c')).toBeInTheDocument();
    // 追加：前两条还在。
    expect(screen.getByText('理由 a')).toBeInTheDocument();
    expect(screen.getByText('理由 b')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'GET', '/api/admin/reports').at(-1)!.url.searchParams.get('cursor')).toBe('2026-11-20T00:00:00.000Z|7');
    // nextCursor 为 null 后按钮消失，不会一直显示「还有 N 条」。
    expect(screen.queryByRole('button', { name: /加载更多/ })).not.toBeInTheDocument();
  });

  it('翻页期间有新举报插入时，游标不会把同一条返回两次', async () => {
    // 复刻状态机：第 2 页原本会重复 a 并漏掉 c（offset 的典型错位）。
    // 用游标后，第 2 页从「a 之后」继续，返回的是 c。
    const errors: unknown[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args[0]); };
    try {
      stubApi({
        'GET /api/admin/reports': ({ url }: { url: URL }) => (
          url.searchParams.get('cursor') === null
            ? { items: [makeReport('a'), makeReport('b')], total: 3, pageSize: 20, nextCursor: 'cur-1' }
            : { items: [makeReport('c')], total: 3, pageSize: 20, nextCursor: null }
        ),
      });
      await unlock();
      fireEvent.click(await screen.findByRole('tab', { name: /举报/ }));
      await screen.findByText('理由 a');
      fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));
      expect(await screen.findByText('理由 c')).toBeInTheDocument();
      expect(screen.getAllByText('理由 a')).toHaveLength(1);
      expect(errors.filter(e => String(e).includes('same key'))).toEqual([]);
    } finally {
      console.error = originalError;
    }
  });
});

describe('举报翻页的会话隔离', () => {
  const makeReport = (id: string, total: number, nextCursor: string | null = null) => ({
    id, targetType: 'comment' as const, targetId: `c-${id}`, reporterHandle: 'demo-pedal',
    reason: `理由 ${id}`, detail: null, status: 'open' as const,
    createdAt: '2026-11-20T00:00:00.000Z', handledAt: null, targetAlive: true, targetLabel: `评论 ${id}`,
    total, nextCursor,
  });

  it('退出重进后，上一次会话迟到的翻页响应不会混进新列表', async () => {
    let resolveLate: ((value: unknown) => void) | undefined;
    const fetchMock = stubApi({
      'GET /api/admin/reports': ({ url }: { url: URL }) => {
        if (url.searchParams.get('cursor') === null) {
          return { items: [makeReport('new-a', 2)], total: 2, pageSize: 20, nextCursor: 'cur-new' };
        }
        // 第一次翻页：挂住，等测试放行；放行后返回「旧会话」的 9 条总数。
        if (!resolveLate) {
          return new Promise((resolve) => { resolveLate = resolve; });
        }
        return { items: [makeReport('new-b', 2)], total: 2, pageSize: 20, nextCursor: null };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /举报/ }));
    await screen.findByText('理由 new-a');

    // 管理员点了「加载更多」，但响应还没回来就退出并换了密钥。
    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    // 同一个 renderApp 里重新登录：不能再 render 一次，会多出一棵树。
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'y'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    fireEvent.click(await screen.findByRole('tab', { name: /举报/ }));
    await screen.findByText('理由 new-a');

    // 旧会话那条翻页响应现在才到（总数 9、混着旧数据）。
    resolveLate?.({ items: [makeReport('stale', 9)], total: 9, pageSize: 20, nextCursor: null });
    await new Promise((r) => setTimeout(r, 50));

    // 新列表不能被污染：不应出现 stale，页签数字也不能变成 9。
    expect(screen.queryByText('理由 stale')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /举报/ }).textContent).toContain('(2)');
    expect(callsTo(fetchMock, 'GET', '/api/admin/reports').length).toBeGreaterThan(0);
  });

  it('举报翻页的迟到 401 不许把新会话踢回输入态', async () => {
    // loadMoreReports 的 401 分支原先不判代次就 reset：共享单凭据下，旧会话
    // 在途翻页的迟到 401 会把刚进来的新会话一起踢回解锁表单。
    const page2 = deferred<Response>();
    stubApi({
      'GET /api/admin/reports': ({ url }: StubRequest) => (
        url.searchParams.get('cursor') ? page2.promise
          : { items: [{ id: 'rep-1', targetType: 'comment', targetId: 'c-1', reporterHandle: 'demo-pedal', reason: '理由 rep-1', detail: null, status: 'open', createdAt: '2026-11-20T00:00:00.000Z', handledAt: null, targetAlive: true, targetLabel: '评论 rep-1' }], total: 1, pageSize: 20, nextCursor: 'r2' }
      ),
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    fireEvent.click(await screen.findByRole('button', { name: /加载更多/ }));
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    await act(async () => {
      page2.resolve(apiError(401, 'UNAUTHENTICATED', '请先登录'));
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    expect(screen.getByRole('heading', { name: '审核台' })).toBeInTheDocument();
    expect(screen.queryByLabelText('管理密钥')).toBeNull();
    expect(screen.queryByText('管理密钥无效，请重新输入')).toBeNull();
  });

});

describe('退出后用同一密钥重进', () => {
  it('旧会话的翻页响应仍不能落进新列表', async () => {
    // 用密钥字符串当代际挡不住这种情况：退出→同一密钥重进，字符串没变。
    let resolveLate: ((value: unknown) => void) | undefined;
    const report = (id: string) => ({
      id, targetType: 'comment' as const, targetId: `c-${id}`, reporterHandle: 'demo-pedal',
      reason: `理由 ${id}`, detail: null, status: 'open' as const,
      createdAt: '2026-11-20T00:00:00.000Z', handledAt: null, targetAlive: true, targetLabel: `评论 ${id}`,
    });
    stubApi({
      'GET /api/admin/reports': ({ url }: { url: URL }) => {
        if (url.searchParams.get('cursor') === null) {
          return { items: [report('n1')], total: 25, pageSize: 20, nextCursor: 'cur-1' };
        }
        if (!resolveLate) return new Promise((resolve) => { resolveLate = resolve; });
        return { items: [report('n2')], total: 45, pageSize: 20, nextCursor: null };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /举报/ }));
    await screen.findByText('理由 n1');
    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));

    // 退出，再用**同一个**密钥进来。
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    fireEvent.click(await screen.findByRole('tab', { name: /举报/ }));
    await screen.findByText('理由 n1');

    resolveLate?.({ items: [report('stale')], total: 45, pageSize: 20, nextCursor: null });
    await new Promise((r) => setTimeout(r, 50));

    expect(screen.queryByText('理由 stale')).not.toBeInTheDocument();
    // 新会话仍是 1 条、总数 25，没有被旧响应改成 2 条 / 45。
    expect(screen.getAllByText(/^理由 n/)).toHaveLength(1);
    expect(screen.getByRole('tab', { name: /举报/ }).textContent).toContain('(25)');
  });
});

describe('翻页途中密钥失效', () => {
  it('翻页请求 401 时退回输入态，而不是留着旧列表', async () => {
    stubApi({
      'GET /api/admin/reports': ({ url }: { url: URL }) => {
        if (url.searchParams.get('cursor') === null) {
          return {
            items: [{
              id: 'a', targetType: 'comment' as const, targetId: 'c-a', reporterHandle: 'demo-pedal',
              reason: '理由 a', detail: null, status: 'open' as const,
              createdAt: '2026-11-20T00:00:00.000Z', handledAt: null, targetAlive: true, targetLabel: '评论 a',
            }],
            total: 2, pageSize: 20, nextCursor: 'cur-1',
          };
        }
        // 翻页时密钥已经在服务端失效。
        return apiError(401, 'UNAUTHORIZED', '管理密钥无效');
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /举报/ }));
    await screen.findByText('理由 a');
    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));

    // 退回输入态并说明原因。
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    expect(screen.getByText('管理密钥无效，请重新输入')).toBeInTheDocument();
    // 旧列表不能还留在屏幕上。
    expect(screen.queryByText('理由 a')).not.toBeInTheDocument();
  });
});

describe('举报处置不跳页', () => {
  it('翻到第 2 页处置一条后，前一条还在，也不会重取第一页', async () => {
    const report = (id: string) => ({
      id, targetType: 'comment' as const, targetId: `c-${id}`, reporterHandle: 'demo-pedal',
      reason: `理由 ${id}`, detail: null, status: 'open' as const,
      createdAt: '2026-11-20T00:00:00.000Z', handledAt: null, targetAlive: true, targetLabel: `评论 ${id}`,
    });
    const fetchMock = stubApi({
      'GET /api/admin/reports': ({ url }: { url: URL }) => (
        url.searchParams.get('cursor') === null
          ? { items: [report('a')], total: 2, pageSize: 20, nextCursor: 'cur-1' }
          : { items: [report('b')], total: 2, pageSize: 20, nextCursor: null }
      ),
      'POST /api/admin/reports/b/resolve': { id: 'b', status: 'resolved' },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /举报/ }));
    await screen.findByText('理由 a');
    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));
    await screen.findByText('理由 b');

    const listCalls = () => callsTo(fetchMock, 'GET', '/api/admin/reports').length;
    const before = listCalls();
    // 处置第 2 页那条：先展开它自己的「处理…」，再点它下面的「不成立」。
    fireEvent.click(screen.getAllByRole('button', { name: '处理…' })[1]);
    const notes = await screen.findAllByLabelText('处理备注（可选）');
    expect(notes).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '不成立' }));

    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/admin/reports/b/resolve')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText('理由 b')).not.toBeInTheDocument());
    // 第 1 页那条还在，而且没有重新拉列表（重新拉会把位置弹回第一页）。
    expect(screen.getByText('理由 a')).toBeInTheDocument();
    expect(listCalls()).toBe(before);
  });
});

describe('邀请码页签', () => {
  const invite = {
    id: 'inv-1', codePrefix: 'zdi_abcd123…', note: '内测群', maxUses: 5, usedCount: 2,
    createdAt: '2026-11-20T04:00:00.000Z', expiresAt: null, revokedAt: null,
  };

  it('列出邀请码元数据：前缀、用量、备注、状态，明文不落列表', async () => {
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': { items: [invite], total: 1 },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    expect(await screen.findByText('zdi_abcd123…')).toBeInTheDocument();
    expect(screen.getByText(/2\/5 次已用/)).toBeInTheDocument();
    expect(screen.getByText(/内测群/)).toBeInTheDocument();
    expect(screen.getByText('有效')).toBeInTheDocument();
  });

  it('签发后明文只展示这一次、表单清空、列表刷新', async () => {
    let items: (typeof invite)[] = [];
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': () => ({ items, total: items.length }),
      'POST /api/admin/invite-codes': () => {
        items = [{ ...invite, id: 'inv-2', codePrefix: 'zdi_new00000…', note: '新码', maxUses: 3, usedCount: 0 }];
        return { code: 'zdi_SECRET_PLAINTEXT', inviteCode: items[0] };
      },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    expect(await screen.findByText('还没有签发过邀请码。')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/备注/), { target: { value: ' 新码 ' } });
    fireEvent.change(screen.getByLabelText(/可用次数/), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: '签发邀请码' }));
    expect(await screen.findByDisplayValue('zdi_SECRET_PLAINTEXT')).toBeInTheDocument();
    // 明文只存在于只读框里，方便全选复制。
    expect((screen.getByLabelText(/明文/) as HTMLTextAreaElement).readOnly).toBe(true);
    expect(callsTo(fetchMock, 'POST', '/api/admin/invite-codes')[0].body).toEqual({ note: '新码', maxUses: 3 });
    expect(await screen.findByText('zdi_new00000…')).toBeInTheDocument();
    // 表单清空：残留上一张的次数/备注是常见的误签发来源。
    expect((screen.getByLabelText(/备注/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/可用次数/) as HTMLInputElement).value).toBe('');
  });

  it('批量签发多张：一次请求带 count，明文逐行列出，表单与张数回到初始态', async () => {
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'POST /api/admin/invite-codes': {
        codes: ['zdi_AAA', 'zdi_BBB', 'zdi_CCC'],
        inviteCodes: [
          { ...invite, id: 'inv-a', codePrefix: 'zdi_AAA…', note: '内测群 #1' },
          { ...invite, id: 'inv-b', codePrefix: 'zdi_BBB…', note: '内测群 #2' },
          { ...invite, id: 'inv-c', codePrefix: 'zdi_CCC…', note: '内测群 #3' },
        ],
      },
      'GET /api/admin/invite-codes': { items: [{ ...invite, id: 'inv-a', note: '内测群 #1' }], total: 1 },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    fireEvent.change(screen.getByLabelText(/备注/), { target: { value: '内测群' } });
    fireEvent.change(screen.getByLabelText(/签发张数/), { target: { value: '3' } });
    fireEvent.click(await screen.findByRole('button', { name: '批量签发 3 张' }));
    // 批量明文：一个只读框、一行一张（整段复制分发，而不是十几张各配一个框）。
    // getByDisplayValue 只归一化 DOM 侧、不归一化期望串，含换行的值必然匹配不上，
    // 这里改成按 label 取 value 再断言行序。
    const plains = await waitFor(() => {
      const el = screen.getByLabelText(/批量明文/) as HTMLTextAreaElement;
      expect(el.value).toContain('zdi_BBB');
      return el;
    });
    expect(plains.value.split('\n')).toEqual(['zdi_AAA', 'zdi_BBB', 'zdi_CCC']);
    expect(plains.readOnly).toBe(true);
    expect(screen.getByLabelText(/批量明文/)).toBeInTheDocument();
    const calls = callsTo(fetchMock, 'POST', '/api/admin/invite-codes');
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ note: '内测群', count: 3 });
    // 表单清空 + 张数回 1，避免顺手再点一次又批量签发。
    expect((screen.getByLabelText(/签发张数/) as HTMLInputElement).value).toBe('1');
    expect(screen.getByRole('button', { name: '签发邀请码' })).toBeInTheDocument();
    // 「收起」隐藏批量明文。
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.queryByLabelText(/批量明文/)).toBeNull();
  });

  it('批量签发张数越界：前端挡住，不发请求', async () => {
    const fetchMock = stubApi({ 'GET /api/admin/submissions': { items: [], total: 0 } });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    fireEvent.change(screen.getByLabelText(/签发张数/), { target: { value: '21' } });
    fireEvent.click(await screen.findByRole('button', { name: '批量签发 21 张' }));
    expect(await screen.findByText('签发张数必须是 1～20 的整数')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/invite-codes')).toHaveLength(0);
  });

  it('列表被截断时说明只显示最近 N 张，并给「加载更早的」按 offset 追加', async () => {
    const older = { ...invite, id: 'inv-0', codePrefix: 'zdi_older00…', note: '更早的码' };
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': ({ url }: { url: URL }) =>
        url.searchParams.get('offset') === '1'
          ? { items: [older], total: 2 }
          : { items: [invite], total: 2 },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    expect(await screen.findByText('已显示最近 1 张，共 2 张。')).toBeInTheDocument();
    expect(screen.queryByText('zdi_older00…')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '加载更早的邀请码' }));
    expect(await screen.findByText('zdi_older00…')).toBeInTheDocument();
    // 追加而不是替换：第一页那条还在。
    expect(screen.getByText('zdi_abcd123…')).toBeInTheDocument();
    // 全部加载后提示与按钮都收起。
    expect(screen.queryByText(/已显示最近/)).toBeNull();
    expect(callsTo(fetchMock, 'GET', '/api/admin/invite-codes').some(call => call.url.searchParams.get('offset') === '1')).toBe(true);
  });

  it('没被截断时不显示「只显示最近」提示', async () => {
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': { items: [invite], total: 1 },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    expect(await screen.findByText('zdi_abcd123…')).toBeInTheDocument();
    expect(screen.queryByText(/已显示最近/)).toBeNull();
  });

  it('吊销两步确认；成功后行内转「已吊销」、按钮收起、写明吊销时间', async () => {
    // 列表桩可变：吊销成功后服务端会回 revokedAt,刷新后的行必须能看到状态翻转。
    // 之前只断 findByText('已吊销')——命中的其实是 toast,行内标签/按钮收起/时间
    // 这条分支根本没被锁。
    let revoked = false;
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': () => ({ items: [revoked ? { ...invite, revokedAt: '2026-12-27T00:00:00.000Z' } : invite], total: 1 }),
      'POST /api/admin/invite-codes/inv-1/revoke': () => { revoked = true; return { inviteCode: { ...invite, revokedAt: '2026-12-27T00:00:00.000Z' } }; },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    fireEvent.click(await screen.findByRole('button', { name: '吊销' }));
    expect(await screen.findByText(/不能再拿「zdi_abcd123…」换凭证/)).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/invite-codes/inv-1/revoke')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '确认吊销' }));
    const row = within(screen.getByText('zdi_abcd123…').closest('li') as HTMLElement);
    await waitFor(() => expect(row.getByText('已吊销')).toBeInTheDocument(), { timeout: 8000, interval: 100 });
    expect(row.getByText(/已于 2026\/12\/27/)).toBeInTheDocument();
    expect(row.queryByRole('button', { name: '吊销' })).toBeNull();
    expect(callsTo(fetchMock, 'POST', '/api/admin/invite-codes/inv-1/revoke')).toHaveLength(1);
  });

  it('吊销进行中时，签发按钮不冒充「签发中…」', async () => {
    // 两个动作共用页级 busy 时,吊销的忙碌态会把签发按钮写成「签发中…」,
    // 可并没有在签发——文案必须跟真实动作走。
    const pending = deferred<unknown>();
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': { items: [invite], total: 1 },
      'POST /api/admin/invite-codes/inv-1/revoke': () => pending.promise,
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    fireEvent.click(await screen.findByRole('button', { name: '吊销' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认吊销' }));
    await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/admin/invite-codes/inv-1/revoke')).toHaveLength(1));
    const issueButton = screen.getByRole('button', { name: '签发邀请码' });
    expect(issueButton).toBeDisabled();
    expect(screen.queryByRole('button', { name: '签发中…' })).toBeNull();
    pending.resolve({ inviteCode: { ...invite, revokedAt: '2026-12-27T00:00:00.000Z' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '签发邀请码' })).not.toBeDisabled(), { timeout: 8000, interval: 100 });
  });

  it('翻页返回与第一页重复的条目时按 id 去重，不产生重复行', async () => {
    // 新签发的码排在最前，以「已加载条数」为 offset 翻页会让同一张码第二次出现。
    // 重复的 key 会让 React 直接报错，必须按 id 挡掉。
    const older = { ...invite, id: 'inv-9', codePrefix: 'zdi_older99…', note: '更早的码' };
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': ({ url }: { url: URL }) =>
        url.searchParams.get('offset')
          ? { items: [invite, older], total: 3 }
          : { items: [invite], total: 3 },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    fireEvent.click(await screen.findByRole('button', { name: '加载更早的邀请码' }));
    expect(await screen.findByText('zdi_older99…')).toBeInTheDocument();
    expect(screen.getAllByText('zdi_abcd123…')).toHaveLength(1);
  });

  it('翻页的在途响应落在新会话上时不追加（会话代次校验）', async () => {
    // 退出后用同一个密钥重进：代次已经 +1，上一代的在途响应不能落进新列表，
    // 否则新审核员会看到一份混进来的旧页数据（total 也会被旧响应改写）。
    const pending = deferred<unknown>();
    const stale = { ...invite, id: 'inv-8', codePrefix: 'zdi_gone008…', note: '过期响应' };
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': ({ url }: StubRequest) =>
        url.searchParams.get('offset') ? pending.promise : { items: [invite], total: 3 },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    fireEvent.click(await screen.findByRole('button', { name: '加载更早的邀请码' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '加载中…' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    expect(await screen.findByText('zdi_abcd123…')).toBeInTheDocument();
    await act(async () => {
      pending.resolve({ items: [stale], total: 7 });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(screen.queryByText('zdi_gone008…')).toBeNull();
    expect(screen.getByText('已显示最近 1 张，共 3 张。')).toBeInTheDocument();
  });

  it('翻页期间列表被整表替换（签发）时，丢弃窗口对不上的那一批', async () => {
    // 新码插在最前，会让旧 offset 的窗口错位：直接追加不是重复，而是把中间那段
    // 码永久跳过，还会把较小的旧 total 写回去、把「加载更早的」按钮压没。
    const pending = deferred<unknown>();
    const dropped = { ...invite, id: 'inv-lost', codePrefix: 'zdi_lost00…', note: '窗口错位的响应' };
    const secondPage = { ...invite, id: 'inv-2', codePrefix: 'zdi_second…', note: '第二页' };
    let reloaded = false;
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': ({ url }: StubRequest) =>
        url.searchParams.get('offset')
          ? pending.promise
          : reloaded
            ? { items: [invite, secondPage], total: 4 }
            : { items: [invite], total: 3 },
      'POST /api/admin/invite-codes': () => {
        reloaded = true;
        return { code: 'zdi_plain_new', inviteCode: secondPage };
      },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    expect(await screen.findByText('已显示最近 1 张，共 3 张。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '加载更早的邀请码' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '加载中…' })).toBeInTheDocument());
    // 签发会让 load() 整表替换第一页：窗口（offset=1）不再紧接当前列表。
    fireEvent.click(screen.getByRole('button', { name: '签发邀请码' }));
    expect(await screen.findByText('已显示最近 2 张，共 4 张。')).toBeInTheDocument();
    await act(async () => {
      pending.resolve({ items: [dropped], total: 2 });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    // 丢弃而非追加：错位响应里的码不出现，total 也没被旧值改小。
    expect(screen.queryByText('zdi_lost00…')).toBeNull();
    expect(screen.getByText('已显示最近 2 张，共 4 张。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '加载更早的邀请码' })).toBeEnabled();
  });

  it('退出后重进，上一位审核员拿到的明文不残留', async () => {
    // 明文（issuedInvite）只在签发那一刻返回一次。退出时 reset() 要把它连同列表
    // 一起清掉（rev-b115 观察到当时只清在 effect 里，reset 漏了这组）：重进之后
    // 不该还能看见上一位刚拿到的明文。这条用例锁的是这个**行为**：effect 与 reset
    // 两处互为兜底——单删任一处仍绿（另一处兜住），两处同时退化才红（已验红）。
    // 因此它是行为锁，不是「某条路径被锁住」的路径锁。
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': () => ({ items: [invite], total: 1 }),
      'POST /api/admin/invite-codes': () => ({ code: 'zdi_SECRET_ONCE', inviteCode: { ...invite, id: 'inv-new' } }),
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    fireEvent.click(await screen.findByRole('button', { name: '签发邀请码' }));
    expect(await screen.findByDisplayValue('zdi_SECRET_ONCE')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    expect(await screen.findByRole('tab', { name: '邀请码' })).toBeInTheDocument();
    expect(screen.queryByDisplayValue('zdi_SECRET_ONCE')).toBeNull();
  });

  it('批量签发后退出重进，上一位的整批明文不残留', async () => {
    // 与上面那条单张用例同体例：effect 与 reset 两处互为兜底，单删任一处仍绿
    // （另一处兜住），两处同时退化才红——所以这是行为锁，不是路径锁。第 147 批按
    // rev-b149 的 P2 把 reset 漏掉的那行补上，与单张的处理由保持一致。
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': () => ({ items: [invite], total: 1 }),
      'POST /api/admin/invite-codes': () => ({
        codes: ['zdi_BATCH_ONE', 'zdi_BATCH_TWO'],
        inviteCodes: [{ ...invite, id: 'inv-b1', codePrefix: 'zdi_BATCH_ONE…' }, { ...invite, id: 'inv-b2', codePrefix: 'zdi_BATCH_TWO…' }],
      }),
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    fireEvent.change(screen.getByLabelText(/签发张数/), { target: { value: '2' } });
    fireEvent.click(await screen.findByRole('button', { name: '批量签发 2 张' }));
    const plains = await waitFor(() => {
      const el = screen.getByLabelText(/批量明文/) as HTMLTextAreaElement;
      expect(el.value).toContain('zdi_BATCH_TWO');
      return el;
    });
    expect(plains.value).toContain('zdi_BATCH_ONE');
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    expect(await screen.findByRole('tab', { name: '邀请码' })).toBeInTheDocument();
    expect(screen.queryByLabelText(/批量明文/)).toBeNull();
  });
  it('退出重进后，上一位没落地的签发不再把明文写回界面', async () => {
    // 签发比其它动作更敏感：过期响应若还写 issuedInvite，等于把上一位那次签发的
    // 明文贴到新审核员的屏幕上（明文只该出现一次，且只给点签发的那个人）。
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    let mode: 'first' | 'second' = 'first';
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': () => ({ items: [invite], total: 1 }),
      'POST /api/admin/invite-codes': () => (
        mode === 'first'
          ? first.promise
          : second.promise
      ),
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '邀请码' }));
    fireEvent.click(await screen.findByRole('button', { name: '签发邀请码' }));
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    mode = 'second';
    fireEvent.click(await screen.findByRole('tab', { name: '邀请码' }));
    fireEvent.click(await screen.findByRole('button', { name: '签发邀请码' }));
    await act(async () => {
      first.resolve({ code: 'zdi_STALE_ONCE', inviteCode: { ...invite, id: 'inv-stale' } });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(screen.queryByDisplayValue('zdi_STALE_ONCE')).toBeNull();
    await act(async () => {
      second.resolve({ code: 'zdi_FRESH_ONCE', inviteCode: { ...invite, id: 'inv-fresh' } });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(await screen.findByDisplayValue('zdi_FRESH_ONCE')).toBeInTheDocument();
  });
  it('次数不合法时前端先拦住，不发请求', async () => {
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/invite-codes': { items: [], total: 0 },
    });
    await unlock();
    fireEvent.click(screen.getByRole('tab', { name: '邀请码' }));
    await screen.findByText('还没有签发过邀请码。');
    fireEvent.change(screen.getByLabelText(/可用次数/), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: '签发邀请码' }));
    expect(await screen.findByText(/必须是 1～10000 的整数/)).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/invite-codes')).toHaveLength(0);
  });
});

describe('已隐藏评论的救回与翻页', () => {

  it('已隐藏的评论在举报页签下单独列出，可两步救回', async () => {
    // 举报处置掉之后，误隐藏的评论没有别的出口——这个列表就是救回入口。
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [], total: 0, pageSize: 20, nextCursor: null },
      'GET /api/admin/comments/hidden': { items: [{ id: 'c-7', targetType: 'station', targetId: 'whale-demo', targetLabel: '大肥鱼试验站', content: '被误伤的评论', hiddenAt: '2026-11-21T00:00:00.000Z' }], total: 1, pageSize: 20, nextCursor: null },
      'POST /api/admin/comments/c-7/hide': { id: 'c-7', hidden: false },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    // 空举报时空态在位：与上一条一起钉住「三选一」的分支语义。
    expect(await screen.findByText('没有待处理的举报')).toBeInTheDocument();
    expect(await screen.findByText('已隐藏的评论（共 1）')).toBeInTheDocument();
    expect(screen.getByText('被误伤的评论')).toBeInTheDocument();
    // displayTime 按 Asia/Shanghai 渲染，形如 2026/11/21 08:00（00:00Z 即当地 08:00）。
    expect(screen.getByText(/隐藏于 2026\/11\/21 08:00/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消隐藏评论（c-7）' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认取消隐藏' }));
    expect(await screen.findByText('已取消隐藏')).toBeInTheDocument();
    const calls = callsTo(fetchMock, 'POST', '/api/admin/comments/c-7/hide');
    expect(calls[0].body).toEqual({ hidden: false });
    // 成功后本地移除：列表标题与该行都消失。
    await waitFor(() => expect(screen.queryByText('已隐藏的评论（共 1）')).toBeNull());
    expect(screen.queryByText('被误伤的评论')).toBeNull();
  });

  it('隐藏评论按游标翻页：第二次请求带上 cursor，翻到底后按钮与进度提示一起收起', async () => {
    const row7 = { id: 'c-7', targetType: 'station', targetId: 'whale-demo', targetLabel: '大肥鱼试验站', content: '被误伤的评论', hiddenAt: '2026-11-21T00:00:00.000Z' };
    const row6 = { ...row7, id: 'c-6', content: '更早的评论', hiddenAt: '2026-11-20T00:00:00.000Z' };
    const seenCursors: Array<string | null> = [];
    const seenPageSizes: string[] = [];
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [], total: 0, pageSize: 20, nextCursor: null },
      'GET /api/admin/comments/hidden': ({ url }: StubRequest) => {
        const cursor = url.searchParams.get('cursor');
        seenCursors.push(cursor);
        seenPageSizes.push(url.searchParams.get('pageSize') ?? 'absent');
        // 每页一条：第一页给 nextCursor，第二页给 null（翻到底）。
        return cursor === 'cur-2'
          ? { items: [row6], total: 2, pageSize: 1, nextCursor: null }
          : { items: [row7], total: 2, pageSize: 1, nextCursor: 'cur-2' };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    expect(await screen.findByText('已隐藏的评论（共 2）')).toBeInTheDocument();
    // 没翻完时说明「已显示多少、共多少」，而不是把人支去走管理接口。
    expect(screen.getByText('已显示最近 1 条，共 2 条。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '加载更早的隐藏评论' }));
    expect(await screen.findByText('更早的评论')).toBeInTheDocument();
    expect(seenCursors).toEqual([null, 'cur-2']);
    // 页大小必须显式带服务端上限 50：漏传就退回默认 20，管理员看到的「共 N」与
    // 实际取数会不一致，而提示文案写的是每页 50 条。
    expect(seenPageSizes).toEqual(['50', '50']);
    // 游标耗尽：按钮收起，进度提示随「已全部显示」一起消失。
    expect(screen.queryByRole('button', { name: '加载更早的隐藏评论' })).toBeNull();
    expect(screen.queryByText('已显示最近 1 条，共 2 条。')).toBeNull();
  });

  it('翻页去重只认 id：错键、整表替换、倒序插入、游标不推进都在这条用例里锁住', async () => {
    // rev-b151 的 P2：上一版这份 fixture 里 row7Again 与 row7 逐字段同值，按 id 去重与按
    // hiddenAt 去重输出完全一样，那条变异根本没被区分开（我报的「红」来自一个只改了
    // seen 取值、没改 seen.has 的畸形变异体）。这一版把形状摆全；rev-b152 又指出上一版
    // 标题写「三种」而注释列「四种」、且把「游标不推进」算进本用例（它其实由另一条用例
    // 锁），所以把顺序锁与游标锁都搬进本用例，清单与标题按实际断言条数写：
    //   按 hiddenAt 去重 → 同 id 换排序键的那条重复出现（同名正文 3 处）
    //   按正文去重     → 同正文不同 id 的 c-8 被误删（同名正文 1 处）
    //   整表替换        → 第一页独有的 c-9 消失
    //   倒序插入        → 顺序变成 c-8、c-7、c-9 而不是 c-7、c-9、c-8
    //   游标不推进     → 到底后「加载更早的隐藏评论」不收起
    const row7 = { id: 'c-7', targetType: 'station', targetId: 'whale-demo', targetLabel: '大肥鱼试验站', content: '被误伤的评论', hiddenAt: '2026-11-21T00:00:00.000Z' };
    const row9 = { ...row7, id: 'c-9', content: '第一页独有的评论', hiddenAt: '2026-11-20T00:00:00.000Z' };
    // 同一条（id 相同）但排序键变了：重叠时服务端确实会给这种形状。
    const row7Again = { ...row7, hiddenAt: '2026-11-21T00:00:09.000Z' };
    // 另一条（id 不同）但正文与 c-7 一模一样。
    const row8 = { ...row7, id: 'c-8', hiddenAt: '2026-11-19T00:00:00.000Z' };
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [], total: 0, pageSize: 20, nextCursor: null },
      'GET /api/admin/comments/hidden': ({ url }: StubRequest) =>
        url.searchParams.get('cursor')
          ? { items: [row7Again, row8], total: 6, pageSize: 2, nextCursor: null }
          : { items: [row7, row9], total: 3, pageSize: 2, nextCursor: 'cur-2' },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    await screen.findByText('第一页独有的评论');
    fireEvent.click(screen.getByRole('button', { name: '加载更早的隐藏评论' }));
    // 三条：c-7（重叠只留一份）、c-9（第一页独有）、c-8（同正文的另一条）。
    await waitFor(() => expect(screen.queryAllByText('被误伤的评论')).toHaveLength(2));
    expect(screen.getByText('第一页独有的评论')).toBeInTheDocument();
    // 总数随翻页同步刷新（3 → 6），标题与进度提示都跟着变。
    expect(await screen.findByText('已隐藏的评论（共 6）')).toBeInTheDocument();
    expect(screen.getByText('已显示最近 3 条，共 6 条。')).toBeInTheDocument();
    // 顺序锁：第一页的两条在前、第二页新增的一条在后（倒序插入会把它顶到最前）。
    expect(screen.getAllByText(/被误伤的评论|第一页独有的评论/, { selector: 'p' }).map(el => el.textContent))
      .toEqual(['被误伤的评论', '第一页独有的评论', '被误伤的评论']);
    // 游标锁：第二页 nextCursor 为 null，到底后按钮必须收起。
    expect(screen.queryByRole('button', { name: '加载更早的隐藏评论' })).toBeNull();
  });

  it('隐藏评论翻页在途时退出重进，按钮不停在「加载中…」禁用态', async () => {
    // moreHidden 只靠 finally 的代次判断归位是不够的：在途时退出（reset 推进代次）
    // 那次 finally 会跳过，标记就永久停在 true——重进后按钮显示「加载中…」且禁用，
    // 只能刷新页面。与 moreAudit/moreInvites 同法：reset 里显式清。
    const row7 = { id: 'c-7', targetType: 'station', targetId: 'whale-demo', targetLabel: '大肥鱼试验站', content: '被误伤的评论', hiddenAt: '2026-11-21T00:00:00.000Z' };
    const hanging = deferred<unknown>();
    let mode = 'first';
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': ({ url }: StubRequest) => (url.searchParams.get('cursor') ? hanging.promise : { items: [], total: 0, pageSize: 20, nextCursor: null }),
      'GET /api/admin/comments/hidden': ({ url }: StubRequest) => {
        if (url.searchParams.get('cursor') && mode === 'first') {
          mode = 'hanging';
          return hanging.promise;
        }
        return { items: [row7], total: 9, pageSize: 1, nextCursor: 'cur-2' };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    fireEvent.click(await screen.findByRole('button', { name: '加载更早的隐藏评论' }));
    // 在途：按钮禁用并显示「加载中…」。
    expect(await screen.findByRole('button', { name: '加载中…' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    hanging.resolve({ items: [row7], total: 9, pageSize: 1, nextCursor: 'cur-2' });
    fireEvent.click(await screen.findByRole('tab', { name: /^举报/ }));
    const again = await screen.findByRole('button', { name: '加载更早的隐藏评论' });
    expect(again).toBeEnabled();
    expect(screen.queryByRole('button', { name: '加载中…' })).toBeNull();
  });

  it('隐藏评论翻页的尾巴落不到新会话上：过期响应不覆写列表也不覆写总数', async () => {
    // 与操作记录侧同形（那里已有用例锁住），隐藏评论这条路径此前没锁：
    // 去掉 handler 里的代次判断后，上一位会话的在途翻页回包会写进新会话——
    // 列表被塞进一条不属于当前筛选窗口的评论，标题的「共 N」也被旧响应覆写。
    const row7 = { id: 'c-7', targetType: 'station', targetId: 'whale-demo', targetLabel: '大肥鱼试验站', content: '被误伤的评论', hiddenAt: '2026-11-21T00:00:00.000Z' };
    const staleRow = { ...row7, id: 'c-99', content: '过期页的评论', hiddenAt: '2026-11-18T00:00:00.000Z' };
    const freshRow = { ...row7, id: 'c-50', content: '新会话的评论', hiddenAt: '2026-11-17T00:00:00.000Z' };
    const hanging = deferred<unknown>();
    let session = 1;
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [], total: 0, pageSize: 20, nextCursor: null },
      'GET /api/admin/comments/hidden': ({ url }: StubRequest) => {
        if (url.searchParams.get('cursor')) {
          // 第二页挂在途，等退出重进之后才被兑现。
          return hanging.promise;
        }
        // 第二会话也要给游标：否则「按钮仍在」这条断言根本没有落点。
        return session === 1
          ? { items: [row7], total: 9, pageSize: 1, nextCursor: 'cur-2' }
          : { items: [freshRow], total: 1, pageSize: 1, nextCursor: 'cur-2' };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    await screen.findByText('被误伤的评论');
    fireEvent.click(screen.getByRole('button', { name: '加载更早的隐藏评论' }));
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    session = 2;
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    fireEvent.click(await screen.findByRole('tab', { name: /^举报/ }));
    expect(await screen.findByText('新会话的评论')).toBeInTheDocument();
    // 迟到的旧响应此时才回来：代次不符，既不能追加条目也不能覆写总数。
    hanging.resolve({ items: [staleRow], total: 42, pageSize: 1, nextCursor: null });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(screen.queryByText('过期页的评论')).toBeNull();
    expect(screen.getByText('已隐藏的评论（共 1）')).toBeInTheDocument();
    // 新会话自己还有下一页：过期回包也不许把游标推到底（否则按钮凭空消失，
    // 与审计侧同形——那里用 toBeEnabled 锁过）。
    expect(screen.getByRole('button', { name: '加载更早的隐藏评论' })).toBeEnabled();
  });

  it('隐藏评论翻页回包 401：退回输入态并带原因句，不把旧列表留在屏上', async () => {
    // 举报侧与操作记录侧都有这条锁，隐藏评论侧此前没有：401 之后必须整页退出，
    // 而不是停在半截列表上等下一次请求才把人踢回去。
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [], total: 0, pageSize: 20, nextCursor: null },
      'GET /api/admin/comments/hidden': ({ url }: StubRequest) =>
        url.searchParams.get('cursor')
          ? apiError(401, 'UNAUTHORIZED', '管理密钥无效')
          : { items: [hiddenRow], total: 9, pageSize: 1, nextCursor: 'cur-2' },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    await screen.findByText('被误伤的评论');
    fireEvent.click(screen.getByRole('button', { name: '加载更早的隐藏评论' }));
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    expect(await screen.findByText('管理密钥无效，请重新输入')).toBeInTheDocument();
    expect(screen.queryByText('被误伤的评论')).toBeNull();
  });

  it('取消隐藏失败时本地不移除：救回列表不撒谎', async () => {
    // 服务端还在隐藏态时把行删掉，审核员会以为已经救回——act 的布尔返回值要接住。
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [], total: 0, pageSize: 20, nextCursor: null },
      'GET /api/admin/comments/hidden': { items: [{ id: 'c-7', targetType: 'station', targetId: 'whale-demo', targetLabel: '大肥鱼试验站', content: '被误伤的评论', hiddenAt: '2026-11-21T00:00:00.000Z' }], total: 1, pageSize: 20, nextCursor: null },
      'POST /api/admin/comments/c-7/hide': apiError(500, 'INTERNAL', '服务端忙，请稍后再试'),
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    fireEvent.click(await screen.findByRole('button', { name: '取消隐藏评论（c-7）' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认取消隐藏' }));
    expect(await screen.findByText('服务端忙，请稍后再试')).toBeInTheDocument();
    // 失败：行还在，标题计数不变。
    expect(screen.getByText('被误伤的评论')).toBeInTheDocument();
    expect(screen.getByText('已隐藏的评论（共 1）')).toBeInTheDocument();
  });

  it('已隐藏的评论在举报上标出来，可两步取消隐藏', async () => {
    // 隐藏之后没有任何可见状态的话，审核员会把同一举报再处置一遍；
    // 「取消隐藏」让误隐藏可从界面救回（公开内容重新可见，两步确认）。
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [{ id: 'rep-8', targetType: 'comment', targetId: 'c-9', reporterHandle: 'demo-pedal', reason: '理由 rep-8', detail: null, status: 'open', createdAt: '2026-11-20T00:00:00.000Z', handledAt: null, targetAlive: false, targetHidden: true, targetLabel: '被误伤的评论' }], total: 1, pageSize: 20, nextCursor: null },
      'POST /api/admin/comments/c-9/hide': { id: 'c-9', hidden: false },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    // P0 锁定：三元被 fragment 当文本的话，空态 p 会无条件渲染（有举报也在）。
    expect(await screen.findByText('已隐藏')).toBeInTheDocument();
    expect(screen.queryByText('没有待处理的举报')).toBeNull();
    // 已隐藏的不再给「隐藏」。
    expect(screen.queryByRole('button', { name: '隐藏举报的评论（c-9）' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: '取消隐藏举报的评论（c-9）' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认取消隐藏' }));
    expect(await screen.findByText('已取消隐藏')).toBeInTheDocument();
    const calls = callsTo(fetchMock, 'POST', '/api/admin/comments/c-9/hide');
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ hidden: false });
  });

  it('隐藏评论走两步确认：第一击不发请求，取消不隐藏', async () => {
    // 隐藏评论让公开内容立刻消失，这种动作不能是单击（取消隐藏的入口见
    // 「已隐藏的评论在举报上标出来」用例：公开内容重新可见同样两步确认）。
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/reports': { items: [{ id: 'rep-9', targetType: 'comment', targetId: 'c-42', reporterHandle: 'demo-pedal', reason: '理由 rep-9', detail: null, status: 'open', createdAt: '2026-11-20T00:00:00.000Z', handledAt: null, targetAlive: true, targetLabel: '评论 rep-9' }], total: 1, pageSize: 20, nextCursor: null },
      'POST /api/admin/comments/c-42/hide': { id: 'c-42', hidden: true },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '举报' }));
    const trigger = await screen.findByRole('button', { name: '隐藏举报的评论（c-42）' });
    fireEvent.click(trigger);
    expect(await screen.findByRole('button', { name: '确认隐藏' })).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/comments/c-42/hide')).toHaveLength(0);
    // 取消：不隐藏，回退到未展开态。
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('button', { name: '确认隐藏' })).toBeNull();
    expect(callsTo(fetchMock, 'POST', '/api/admin/comments/c-42/hide')).toHaveLength(0);
    // 再展开，确认后才发请求。
    fireEvent.click(screen.getByRole('button', { name: '隐藏举报的评论（c-42）' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认隐藏' }));
    expect(await screen.findByText('已隐藏这条评论')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/admin/comments/c-42/hide')).toHaveLength(1);
  });

});

describe('操作记录的筛选与翻页', () => {

  it('密钥失效后应用筛选：踢回输入态且带原因句；被中止的旧请求不落假错误条', async () => {
    // reloadAudit 的两个失败路径：401 要像 load 一样补回原因句（否则像按钮坏了）；
    // 被自己 abort 的在途请求不是错误，落了就是「请求已取消」盖在正确结果上。
    let calls = 0;
    let inflight: AbortSignal | undefined;
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/audit': ({ url, signal: stubSignal }: StubRequest) => {
        calls += 1;
        // 401 只挂在流程 B（calls≥4，见下）的那次筛选上；流程 A 的在途请求
        // 挂起并在 signal 中止时拒绝——模拟真 fetch 对 abort 的响应。
        if (url.searchParams.get('action') && calls >= 4) return apiError(401, 'UNAUTHORIZED', '管理密钥无效');
        if (calls === 2) {
          inflight = stubSignal;
          return new Promise((_, reject) => {
            // jsdom 的 DOMException 不继承 Error：request() 的 instanceof 判定
            // 会失败、中止被落成「网络连接失败」（name 本身恒为 'AbortError'）。
            // 直接造真 Error 让映射走「请求已取消」分支，与真浏览器一致。
            inflight?.addEventListener('abort', () => {
              const aborted = new Error('Aborted');
              aborted.name = 'AbortError';
              reject(aborted);
            });
          });
        }
        return { items: [auditRow], nextCursor: null };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '操作记录' }));
    await screen.findByText('值班-小王');
    // 流程 A：第一次应用挂起在途，紧接着清除会中止它——被中止的请求不落
    // 「请求已取消」假错误条，清除后的数据照常落地。
    fireEvent.change(screen.getByLabelText('按动作前缀筛选（如 comment. 带出全部评论类动作）'), { target: { value: 'comment.' } });
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));
    // 先等清除后的数据落地（同时把被中止请求的 catch 冲刷掉），再断言假错误条没出现。
    expect(await screen.findByText('值班-小王')).toBeInTheDocument();
    // 中止请求的正确映射是「请求已取消」；守卫缺失时它会被落进错误条。
    expect(screen.queryByText('请求已取消')).toBeNull();
    expect(screen.queryByText('网络连接失败，请稍后再试')).toBeNull();
    // 流程 B：筛选请求 401 → 踢回输入态且原因句在位（与 load 同法补回，别像按钮坏了）。
    fireEvent.change(screen.getByLabelText('按动作前缀筛选（如 comment. 带出全部评论类动作）'), { target: { value: 'comment.' } });
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    expect(await screen.findByText('管理密钥无效，请重新输入')).toBeInTheDocument();
  });

  it('操作记录按动作前缀与操作人筛选：应用后整页重取，清除后回到全量', async () => {
    // 服务端按 action 前缀/actor 精确过滤；这里钉住「筛选确实改了请求」与
    // 「筛选态下加载更多仍带同一组参数」两件事。
    const seen: string[] = [];
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/audit': ({ url }: StubRequest) => {
        seen.push(`${url.searchParams.get('action') ?? '-'}|${url.searchParams.get('actor') ?? '-'}|${url.searchParams.get('cursor') ?? '-'}`);
        const action = url.searchParams.get('action');
        const items = action ? [auditRow] : [auditRow, { ...auditRow, id: 'a-2', action: 'invite.create', actor: 'admin' }];
        return { items, nextCursor: action ? null : 'c2' };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '操作记录' }));
    expect(await screen.findByText('invite.create')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('按动作前缀筛选（如 comment. 带出全部评论类动作）'), { target: { value: 'comment.' } });
    fireEvent.change(screen.getByLabelText('按操作人筛选（精确匹配署名）'), { target: { value: '值班-小王' } });
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    // 应用后整页重取：请求带上了两个筛选参数，列表只剩筛选结果，提示行在位。
    await waitFor(() => expect(seen.some(entry => entry.startsWith('comment.|值班-小王|-'))).toBe(true));
    expect(await screen.findByText(/正在筛选：动作前缀 comment\./)).toBeInTheDocument();
    expect(screen.queryByText('invite.create')).toBeNull();
    // 清除后回到全量（不带参数），草稿输入也一并清掉。
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    await waitFor(() => expect(seen.some(entry => entry.startsWith('-|-|-'))).toBe(true));
    expect(await screen.findByText('invite.create')).toBeInTheDocument();
    expect(screen.queryByText(/正在筛选/)).toBeNull();
    expect(screen.getByLabelText('按动作前缀筛选（如 comment. 带出全部评论类动作）')).toHaveValue('');
    // 再应用一次并切走切回：页签 effect 的重取也要带上已应用筛选
    // （否则「筛选后去别的页签看一眼再回来」会看到全量，筛选像失灵了一样）。
    fireEvent.change(screen.getByLabelText('按动作前缀筛选（如 comment. 带出全部评论类动作）'), { target: { value: 'comment.' } });
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    await waitFor(() => expect(seen.filter(entry => entry.startsWith('comment.')).length).toBe(2));
    fireEvent.click(await screen.findByRole('tab', { name: /^账号/ }));
    fireEvent.click(await screen.findByRole('tab', { name: '操作记录' }));
    await waitFor(() => expect(seen.filter(entry => entry.startsWith('comment.')).length).toBe(3));
  });

  it('筛选态下加载更多仍带同一组筛选参数与游标', async () => {
    const seen: string[] = [];
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/audit': ({ url }: StubRequest) => {
        seen.push(`${url.searchParams.get('action') ?? '-'}|${url.searchParams.get('cursor') ?? '-'}`);
        return { items: [auditRow], nextCursor: url.searchParams.get('cursor') ? null : 'c2' };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '操作记录' }));
    fireEvent.change(await screen.findByLabelText('按动作前缀筛选（如 comment. 带出全部评论类动作）'), { target: { value: 'comment.' } });
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    fireEvent.click(await screen.findByRole('button', { name: '加载更早的记录' }));
    await waitFor(() => expect(seen.some(entry => entry.startsWith('comment.|c2'))).toBe(true));
  });

  it('操作记录翻页的尾巴不落在新会话上', async () => {
    // 这条原先整个 handler 都没设闸：旧响应会把上一位看到的记录追加进新列表，
    // 并把游标推到下一位还没看过的位置（再点「加载更早的」就跳过了中间那段）。
    const page2 = deferred<unknown>();
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/audit': ({ url }: StubRequest) => (
        url.searchParams.get('cursor') ? page2.promise
          : { items: [auditRow], nextCursor: 'c2' }
      ),
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '操作记录' }));
    fireEvent.click(await screen.findByRole('button', { name: '加载更早的记录' }));
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    fireEvent.click(screen.getByRole('tab', { name: '操作记录' }));
    await act(async () => {
      page2.resolve({ items: [{ ...auditRow, id: 'a-stale', actor: '过期尾巴' }], nextCursor: null });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(await screen.findByText('值班-小王')).toBeInTheDocument();
    expect(screen.queryByText('过期尾巴')).toBeNull();
    expect(screen.getByRole('button', { name: '加载更早的记录' })).toBeEnabled();
  });

  it('应用筛选后退出重进：上一位的筛选条件不带进新会话', async () => {
    // 第 150 批作者自查项（rev-b151 登记为备查）：reset 清了列表却没清 auditFilter
    // 与两个草稿，而 effect 取数带着 auditFilter——重进后第一次就是别人留下的筛选，
    // 新审核员看到的是「莫名少了一截」的记录。
    const seenQueries: string[] = [];
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/audit': ({ url }: StubRequest) => {
        seenQueries.push(url.searchParams.get('action') ?? 'none');
        return { items: [auditRow], nextCursor: null };
      },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: '操作记录' }));
    fireEvent.change(screen.getByLabelText('按动作前缀筛选（如 comment. 带出全部评论类动作）'), { target: { value: 'comment.' } });
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    await waitFor(() => expect(seenQueries[seenQueries.length - 1]).toBe('comment.'));
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    expect(await screen.findByLabelText('管理密钥')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    fireEvent.click(await screen.findByRole('tab', { name: '操作记录' }));
    // 新会话的第一次取数不带筛选，筛选表单也是空的。
    await waitFor(() => expect(seenQueries[seenQueries.length - 1]).toBe('none'));
    expect((screen.getByLabelText('按动作前缀筛选（如 comment. 带出全部评论类动作）') as HTMLInputElement).value).toBe('');
    expect(screen.queryByText(/正在筛选/)).toBeNull();
  });
});

describe('会话代次与动作尾巴', () => {

  it('在途动作的尾巴落不到新会话上（act 的代次闸）', async () => {
    // 没有代次闸时：旧响应回来会写 message、按旧 tab 重取列表、把 busy 清掉——
    // 于是新会话里正在进行的动作被上一个审核员的尾巴搅乱（短暂可重复提交）。
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    let mode: 'first' | 'second' = 'first';
    stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/stations/removed': { items: [removed] },
      'POST /api/admin/stations/gone-example-com/restore': () => (mode === 'first' ? first.promise : second.promise),
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /已下架站点/ }));
    fireEvent.click(await screen.findByRole('button', { name: '恢复' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认恢复' }));
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    fireEvent.click(screen.getByRole('tab', { name: /已下架站点/ }));
    mode = 'second';
    fireEvent.click(await screen.findByRole('button', { name: '恢复' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认恢复' }));
    // busy 判定要落在确认钮上：ConfirmButton 的触发钮 disabled={busy||open}，
    // 展开期间它本来就禁用，判不出「busy 被旧尾巴清掉」。确认钮在 busy 时
    // 显示「处理中…」并禁用；旧尾巴若把 busy 清了，它会变回「确认恢复」可点。
    await waitFor(() => expect(screen.getByRole('button', { name: '处理中…' })).toBeDisabled(), { timeout: 8000, interval: 100 });
    // 上一个会话的响应现在才回来
    await act(async () => {
      first.resolve({ slug: removed.slug, restored: true });
      // 给旧尾巴足够的时钟数：它的 setBusy(false) 要走完整条 promise 链才会落，
      // 一拍 0ms 不够的话这条断言会假绿。
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    // 新动作还在途：busy 不能被旧 finally 清掉，旧文案也不能冒出来
    expect(screen.getByRole('button', { name: '处理中…' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '确认恢复' })).toBeNull();
    expect(screen.queryByText('已恢复')).toBeNull();
    await act(async () => {
      second.resolve({ slug: removed.slug, restored: true });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(await screen.findByText('已恢复')).toBeInTheDocument();
  });

  it('批量审核在途时退出，进度横幅不落在新会话上', async () => {
    // 没有尾巴的代次闸时：上一批的「已通过 N 条」会写进新审核员的屏幕，
    // 还会用旧闭包的 tab 无 signal 重取整表，把新会话刚翻到的页码顶回去。
    const batch = deferred<unknown>();
    stubApi({
      'GET /api/admin/submissions': { items: [submission], total: 1 },
      'POST /api/admin/submissions/batch-review': () => batch.promise,
    });
    await unlock();
    confirmApproveAll();
    await waitFor(() => expect(screen.getByRole('button', { name: /^全部通过/ })).toBeDisabled(), { timeout: 8000, interval: 100 });
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    await act(async () => {
      batch.resolve({ results: [{ id: submission.id, status: 'approved' }] });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(screen.queryByText(/已通过 1 条/)).toBeNull();
  });

  it('批量审核撞 401 后重进，会话正常结束且界面可用', async () => {
    // 401 分支改成 reset() 与其余动作同法（rev-b123 P3-4 订正：这不算修 bug——客户端
    // request() 在 401 时已清 token，紧随其后的 load 会经 NO_TOKEN 分支自己 reset()，
    // 旧写法两条症状都不可达）。这条锁的是合起来的行为：单看 401 分支那行，换回旧
    // 写法它同样绿——单点变异不红，已在 PR 正文如实登记。
    stubApi({
      'GET /api/admin/submissions': { items: [submission], total: 1 },
      'POST /api/admin/submissions/batch-review': apiError(401, 'UNAUTHENTICATED', '请先登录'),
    });
    await unlock();
    confirmApproveAll();
    await screen.findByText('管理密钥无效，请重新输入');
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    expect(await screen.findByRole('button', { name: /^全部通过/ })).toBeEnabled();
  });

  it('目录缓存失效不受会话闸管：过期动作也要让公开页重取', async () => {
    // 动作在服务端已经生效，缓存失效与「是不是上一个会话点的」无关。把它一起闸掉，
    // 公开页会一直显示旧站点集，直到下一次成功动作或刷新页面。
    const restore = deferred<unknown>();
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [], total: 0 },
      'GET /api/admin/stations/removed': { items: [removed] },
      'POST /api/admin/stations/gone-example-com/restore': () => restore.promise,
    });
    await unlock();
    fireEvent.click(await screen.findByRole('tab', { name: /已下架站点/ }));
    fireEvent.click(await screen.findByRole('button', { name: '恢复' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认恢复' }));
    const before = callsTo(fetchMock, 'GET', '/api/stations').length;
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    await act(async () => {
      restore.resolve({ slug: removed.slug, restored: true });
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    // 重进本身不会重取目录（Provider 没卸载），所以这里的增量只能来自 reloadCatalog。
    expect(callsTo(fetchMock, 'GET', '/api/stations').length).toBeGreaterThan(before);
  });

  it('动作尾巴里的整表重取随退出中止，过期数据不落新会话', async () => {
    // 代次闸挡得住「发起」，挡不住已经在途的那次 load——它不带 signal 时照样把
    // 过期数据写进新会话。尾巴重取现在带随退出中止的 AbortSignal。
    let submissionCalls = 0;
    const tailLoad = deferred<unknown>();
    stubApi({
      'GET /api/admin/submissions': () => {
        submissionCalls += 1;
        // 第 1 次是进面板的 effect load；第 2 次是动作尾巴；第 3 次起是重进后的新会话。
        if (submissionCalls === 2) return tailLoad.promise;
        return { items: [submission], total: 1 };
      },
      [`POST /api/admin/submissions/${submission.id}/review`]: { id: submission.id, status: 'approved' },
    });
    await unlock();
    fireEvent.click(await screen.findByRole('button', { name: '通过' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认通过' }));
    await waitFor(() => expect(submissionCalls).toBe(2), { timeout: 8000, interval: 100 });
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    expect(submissionCalls).toBeGreaterThanOrEqual(3);
    await act(async () => {
      tailLoad.resolve({
        items: [{ ...submission, id: 'stale-tail', payload: { ...submission.payload, name: '过期尾巴重取' } }],
        total: 2,
      });
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    // 新会话自己的重取（第 3 次）落地的是原始列表；被中止的那次不许再写。
    expect(await screen.findByText('示例站 · https://a.example.com/')).toBeInTheDocument();
    expect(screen.queryByText(/过期尾巴重取/)).toBeNull();
  });

  it('旧会话在途分块的迟到 401 不许把新会话踢回输入态', async () => {
    // 共享单凭据下，request() 撞 401 会把当前密钥从 sessionStorage 一并清掉——
    // 新会话正在用的也是这把钥匙。过期尾巴若不判代次就 reset()，刚进来的人
    // 会莫名被踢回解锁表单。
    const batch = deferred<Response>();
    stubApi({
      'GET /api/admin/submissions': { items: [submission], total: 1 },
      'POST /api/admin/submissions/batch-review': () => batch.promise,
    });
    await unlock();
    await confirmApproveAll();
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    // 必须重进之后再让 401 落地：先拒绝的话，踢回输入态发生在重进之前，
    // 重进照样成功，这条就测不出「新会话被过期尾巴踢走」。
    await act(async () => {
      // resolve 一个带状态码的 Response，而不是 reject：reject 走 fetch 异常路径，
      // 会被包装成「网络连接失败」，401 的分支根本不会触发。
      batch.resolve(apiError(401, 'UNAUTHENTICATED', '请先登录'));
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    // 新会话还站在审核台上；解锁表单与「密钥无效」都不许出现。
    expect(screen.getByRole('heading', { name: '审核台' })).toBeInTheDocument();
    expect(screen.queryByText('管理密钥无效，请重新输入')).toBeNull();
    expect(screen.queryByLabelText('管理密钥')).toBeNull();
  });

  it('过期动作尾巴的重取拿不到新会话的信号', async () => {
    // tailSignal 按代次发放：过期尾巴直接领一只已中止的信号，既写不进状态，
    // 也不会把新建的 controller 占住（不然下一个动作要跟它共用）。
    // 用 500 而不是 401 触发尾巴：401 会先被客户端清掉 token，尾巴的 load 死在
    // NO_TOKEN，根本发不出网络请求，信号闸就无从考验收不收。
    // 判别口径数「活信号的 GET」：进面板一次、重进一次，共两次；过期尾巴若是
    // 变异稿那样领到活信号，就会多出第三次。
    let liveCalls = 0;
    const batch = deferred<Response>();
    stubApi({
      'GET /api/admin/submissions': ({ signal }: StubRequest) => {
        if (signal?.aborted) return { items: [submission], total: 1 };
        liveCalls += 1;
        return { items: [submission], total: 1 };
      },
      'POST /api/admin/submissions/batch-review': () => batch.promise,
    });
    await unlock();
    await confirmApproveAll();
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    await act(async () => {
      batch.resolve(apiError(500, 'INTERNAL', '服务器开小差了'));
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    expect(liveCalls).toBe(2);
  });

  it('批量审核的目录失效也不受会话闸管', async () => {
    // 批量里有内容上线，公开页的站点集就脏了——与单条动作同法，退出后补的
    // reloadCatalog() 不能被代次闸一起闸掉。
    const batch = deferred<unknown>();
    const fetchMock = stubApi({
      'GET /api/admin/submissions': { items: [submission], total: 1 },
      'POST /api/admin/submissions/batch-review': () => batch.promise,
    });
    await unlock();
    // 必须等确认弹层真正展开再往下走：不 await 的话，后面几行会在弹层出现前
    // 就把会话切走，批量请求根本没发出去。
    await confirmApproveAll();
    const before = callsTo(fetchMock, 'GET', '/api/stations').length;
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    fireEvent.change(await screen.findByLabelText('管理密钥'), { target: { value: 'x'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: '进入' }));
    await screen.findByRole('heading', { name: '审核台' });
    await act(async () => {
      batch.resolve({ results: [{ id: submission.id, status: 'approved' }] });
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    // 重进本身不重取目录（Provider 常驻），增量只能来自批量审核的失效调用。
    expect(callsTo(fetchMock, 'GET', '/api/stations').length).toBeGreaterThan(before);
  });
});
