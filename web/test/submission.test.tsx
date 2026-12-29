import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Station, StationDetail } from '@zhidedeng/shared';
import PostCard from '../src/components/PostCard';
import StationCard from '../src/components/StationCard';
import { makePost, me, page, station } from './fixtures';
import { renderApp, renderWithProviders, stubApi } from './helpers';

const submitted: Station = {
  ...station, slug: 'sub-example-com', name: '群友站', url: 'https://example.com/', source: 'submission',
  uptime: null, firstTokenLatencyMs: null, foundedAt: null, status: null, rechargeThreshold: null, paymentMethods: [], score: null,
};
const detail: StationDetail = { ...submitted, offers: [] };

const LABEL = '群友提交，未经平台核实';

describe('群友提交的内容要标明来源', () => {
  it('站点卡片和文章卡片带标签，演示内容不带', () => {
    stubApi();
    renderWithProviders(
      <>
        <StationCard station={submitted} />
        <PostCard post={makePost('s', { source: 'submission', title: '群友文章' })} />
      </>,
    );
    expect(screen.getAllByText(LABEL)).toHaveLength(2);
  });

  it('演示卡片不带群友标签', () => {
    stubApi();
    renderWithProviders(<StationCard station={station} />);
    expect(screen.queryByText(LABEL)).not.toBeInTheDocument();
  });

  it('站点详情顶部声明未核实，给出外链且不把来路带给对方', async () => {
    stubApi({ 'GET /api/stations/sub-example-com': detail, 'GET /api/posts': page([]) });
    renderApp('/stations/sub-example-com');
    expect(await within(screen.getByRole('main')).findByRole('note')).toHaveTextContent(LABEL);
    const link = await screen.findByRole('link', { name: 'https://example.com/' });
    expect(link).toHaveAttribute('href', 'https://example.com/');
    expect(link).toHaveAttribute('rel', 'nofollow noopener noreferrer');
  });

  it('演示站点详情不显示外链行，声明仍是演示数据', async () => {
    stubApi({ 'GET /api/stations/yunzhan': { ...station, offers: [] }, 'GET /api/posts': page([]) });
    renderApp('/stations/yunzhan');
    // 演示来源现在有统一标签（sourceLabel 的 demo 分支），不再靠 name 里的「虚构」二字区分。
    expect(await within(screen.getByRole('main')).findByRole('note')).toHaveTextContent('演示数据');
    expect(screen.queryByText('站点网址')).not.toBeInTheDocument();
  });

  it('群友文章正文按纯文本显示：Markdown 链接、图片和 HTML 都不生效', async () => {
    const body = '第一行 [点我](https://evil.example/x)\n![跟踪](https://evil.example/p.png)\n<img src=x onerror=alert(1)>\n# 不是标题';
    stubApi({ 'GET /api/posts/feishu-r1': makePost('feishu-r1', { source: 'submission', body, stationSlug: null, modelSlug: null }) });
    const { container } = renderApp('/posts/feishu-r1');
    expect(await within(screen.getByRole('main')).findByRole('note')).toHaveTextContent(LABEL);
    const article = container.querySelector('.article')!;
    expect(article.querySelector('.article-plain')!.textContent).toBe(body);
    expect(article.querySelector('.markdown')).toBeNull();
    expect(article.querySelector('.article-plain a, .article-plain img, .article-plain h1')).toBeNull();
  });

  it('其他文章照常渲染 Markdown', async () => {
    stubApi({ 'GET /api/posts/p1': makePost('p1', { body: '# 标题' }) });
    renderApp('/posts/p1');
    expect(await screen.findByRole('heading', { name: '标题' })).toBeInTheDocument();
  });

  it('页脚同时说清演示数据和群友提交', async () => {
    stubApi();
    renderApp('/');
    const footer = within(screen.getByRole('contentinfo'));
    expect(footer.getByText(/演示数据.*群友提交.*未经平台核实.*不构成消费建议/)).toBeInTheDocument();
    await screen.findAllByText('云栈');
  });
});

describe('AI 采集的内容要标明来源', () => {
  const agentStation = { ...submitted, source: 'agent' as const };
  const label = 'AI 采集，未经平台核实';

  it('站点和文章卡片显示 AI 来源标签', () => {
    stubApi();
    renderWithProviders(
      <>
        <StationCard station={agentStation} />
        <PostCard post={makePost('agent-post', { source: 'agent' })} />
      </>,
    );
    expect(screen.getAllByText(label)).toHaveLength(2);
  });

  it('站点详情声明 AI 来源', async () => {
    stubApi({ 'GET /api/stations/sub-example-com': { ...agentStation, offers: [] }, 'GET /api/posts': page([]) });
    renderApp('/stations/sub-example-com');
    expect(await within(screen.getByRole('main')).findByRole('note')).toHaveTextContent(label);
  });

  it('模型比价表显示站点的 AI 来源', async () => {
    const model = { slug: 'gpt-5', vendor: 'openai', name: 'GPT-5', description: '通用旗舰', tags: [] };
    stubApi({ 'GET /api/models/gpt-5': { ...model, offers: [{ stationSlug: agentStation.slug, modelSlug: 'gpt-5', rate: 0.5, station: agentStation }] } });
    renderApp('/models/gpt-5');
    const row = (await screen.findByRole('link', { name: '群友站' })).closest('tr')!;
    expect(within(row).getByText(label)).toBeInTheDocument();
  });

  it('文章详情声明 AI 来源，正文保持纯文本', async () => {
    const body = '[链接](https://example.com/)\n![图片](https://example.com/a.png)\n<img src=x onerror=alert(1)>';
    stubApi({ 'GET /api/posts/agent-post': makePost('agent-post', { source: 'agent', body, stationSlug: null, modelSlug: null }) });
    const { container } = renderApp('/posts/agent-post');
    expect(await within(screen.getByRole('main')).findByRole('note')).toHaveTextContent(label);
    const article = container.querySelector('.article')!;
    expect(article.querySelector('.article-plain')!.textContent).toBe(body);
    expect(article.querySelector('.markdown, .article-plain a, .article-plain img')).toBeNull();
  });

  it('web 来源站点声明用户投稿，避免显示成演示数据', async () => {
    stubApi({ 'GET /api/stations/sub-example-com': { ...submitted, source: 'user', offers: [] }, 'GET /api/posts': page([]) });
    renderApp('/stations/sub-example-com');
    const notice = await within(screen.getByRole('main')).findByRole('note');
    expect(notice).toHaveTextContent('用户投稿，未经平台核实');
    expect(notice).not.toHaveTextContent('演示数据');
  });

  it('用户投稿文章仍渲染 Markdown', async () => {
    stubApi({ 'GET /api/posts/user-post': makePost('user-post', { source: 'user', body: '# 用户正文' }) });
    renderApp('/posts/user-post');
    expect(await screen.findByRole('heading', { name: '用户正文' })).toBeInTheDocument();
    expect(within(screen.getByRole('main')).queryByText(label)).not.toBeInTheDocument();
  });
});

describe('没有测量数据时显示暂无', () => {
  it('站点卡片不出现 null 也不编造数字', () => {
    stubApi();
    const { container } = renderWithProviders(<StationCard station={submitted} />);
    expect(screen.getByText('可用率 暂无')).toBeInTheDocument();
    expect(screen.getByText('首 token 暂无')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/null|NaN|undefined/);
  });

  it('评测封面的仪表显示暂无，不画进度', async () => {
    stubApi({ 'GET /api/stations': page([submitted]) });
    const post = makePost('r', { kind: 'review', stationSlug: submitted.slug, modelSlug: null });
    const { container } = renderWithProviders(<PostCard post={post} />);
    await waitFor(() => expect(container.querySelector('.cover-review .cover-value')).toHaveAttribute('data-value', '暂无'));
    expect(container.querySelector('.cover-review .cover-value')).not.toHaveAttribute('data-unit');
    expect(container.querySelector('.cover-review .cover-meter')).toHaveAttribute('data-value', '首 token 暂无');
    expect((container.querySelector('.cover-gauge') as HTMLElement).style.getPropertyValue('--p')).toBe('0');
    expect(screen.getByText('可用率 暂无')).toBeInTheDocument();
  });

  it('站点详情的全部指标显示暂无', async () => {
    stubApi({ 'GET /api/stations/sub-example-com': detail, 'GET /api/posts': page([]), 'GET /api/comments': page([]) });
    renderApp('/stations/sub-example-com');
    const dl = (await screen.findByText('综合得分')).closest('dl')!;
    for (const label of ['可用率', '首 token 延迟', '充值门槛', '支付方式', '成立时间', '运行状态', '综合得分']) {
      expect(within(dl).getByText(label).nextElementSibling).toHaveTextContent('暂无');
    }
  });

  it('模型比价表把可用率、延迟和状态都显示为暂无', async () => {
    const model = { slug: 'gpt-5', vendor: 'openai', name: 'GPT-5', description: '通用旗舰', tags: [] };
    stubApi({ 'GET /api/models/gpt-5': { ...model, offers: [{ stationSlug: submitted.slug, modelSlug: 'gpt-5', rate: 0.5, station: submitted }] } });
    renderApp('/models/gpt-5');
    const row = (await screen.findByRole('link', { name: '群友站' })).closest('tr')!;
    expect(within(row).getAllByText('暂无')).toHaveLength(3);
  });
});

describe('演示来源也有标签', () => {
  it('演示站点卡片带「演示数据」标签，不再只靠名称里的「虚构」二字', () => {
    // 原先 sourceLabel 对 demo 返回 null，注释说靠名称里的「虚构」区分。
    // 那个约定只在种子数据的命名里成立：任何新入口（对比表、sitemap、导出）
    // 只要忘了拼「虚构」二字，虚构内容就和真实内容长得一样。
    renderWithProviders(<StationCard station={{ ...station, name: '某个中转站' }} />);
    expect(screen.getByText('演示数据')).toBeInTheDocument();
  });

  it('演示文章卡片同样带标签', () => {
    renderWithProviders(<PostCard post={makePost('demo-post-1')} />);
    expect(screen.getByText('演示数据')).toBeInTheDocument();
  });

  it('演示正文仍按 Markdown 渲染，不因为有了标签就退化成纯文本', () => {
    // 标签是给读者看的，信任判定是给渲染器用的。混成一个函数时，
    // demo 一拿到标签就被误判成「不可信内容」，标题会变成纯文本。
    stubApi({ 'GET /api/posts/p2': makePost('p2', { source: 'demo', body: '# 演示标题' }) });
    renderApp('/posts/p2');
    return screen.findByRole('heading', { name: '演示标题' }).then((heading) => {
      expect(heading).toBeInTheDocument();
    });
  });
});
describe('投稿门槛要在填表之前就说明', () => {
  const QUEUE = '待审核的投稿太多了，请等审核后再提交';
  const RATE = '投稿太频繁了，请稍后再试';

  it('队列满时提示原文并禁用提交，同时给出去向', async () => {
    // 服务端只在点提交后才回 429；用户得先填完整篇才知道被限。
    // 队列满不会在这一轮会话里自己恢复，所以这里真的拦住入口。
    stubApi({ 'GET /api/me': { ...me, submitQueueBlocked: QUEUE, submitRateHint: null } });
    renderApp('/submit');
    expect(await screen.findByText(QUEUE, { exact: false })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '提交审核' })).toBeDisabled();
    expect(screen.getByRole('link', { name: '看我的投稿' })).toHaveAttribute('href', '/me?tab=submissions');
  });

  it('小时窗口用满只提示，按钮仍可点', async () => {
    // 这条会随时间自愈：禁用按钮等于告诉人已无出路。
    stubApi({ 'GET /api/me': { ...me, submitQueueBlocked: null, submitRateHint: RATE } });
    renderApp('/submit');
    expect(await screen.findByText(RATE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '提交审核' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '提交审核' })).not.toBeDisabled();
  });

  it('没有门槛时不出现任何提示', async () => {
    stubApi({ 'GET /api/me': me });
    renderApp('/submit');
    await screen.findByRole('button', { name: '提交审核' });
    expect(screen.queryByText(QUEUE, { exact: false })).toBeNull();
    expect(screen.queryByText(RATE)).toBeNull();
    expect(screen.getByRole('button', { name: '提交审核' })).toBeEnabled();
  });
});
