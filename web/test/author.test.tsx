import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { apiError, renderApp, stubApi, callsTo } from './helpers';
import { makePost, page } from './fixtures';

const profile = {
  handle: 'alice', nickname: '爱丽丝', avatar: '', bio: '只写真实的',
  shareCount: 2, upCount: 7, joinedAt: '2026-01-02T00:00:00.000Z',
};

describe('作者主页', () => {
  it('展示公开资料与 TA 的文章，并按作者过滤请求', async () => {
    const fetchMock = stubApi({
      'GET /api/users/alice': profile,
      'GET /api/posts': page([
        makePost('a1', { title: '爱丽丝写的第一篇', author: { handle: 'alice', nickname: '爱丽丝', avatar: '' } }),
      ]),
    });
    renderApp('/u/alice');

    expect(await screen.findByRole('heading', { name: '爱丽丝' })).toBeInTheDocument();
    expect(screen.getByText('只写真实的')).toBeInTheDocument();
    // 页头统计里同时有篇数和赞数，按文案定位避免撞到文章卡上的数字。
    expect(screen.getByText(/个赞/).textContent).toContain('7');
    expect(await screen.findByText('爱丽丝写的第一篇')).toBeInTheDocument();
    // 过滤条件必须真的带上，否则这个页面会把全站文章当成 TA 的。
    expect(callsTo(fetchMock, 'GET', '/api/posts').at(-1)!.url.searchParams.get('author')).toBe('alice');
  });

  it('没有这个作者时说明白，而不是给一个空白主页', async () => {
    stubApi({
      'GET /api/users/nobody': { error: { code: 'NOT_FOUND', message: '没有这个作者' } },
      'GET /api/posts': page([]),
    });
    // 上面那个桩返回的是数据体，这里换成真正的 404 响应。
    const { apiError } = await import('./helpers');
    stubApi({
      'GET /api/users/nobody': apiError(404, 'NOT_FOUND', '没有这个作者'),
      'GET /api/posts': page([]),
    });
    renderApp('/u/nobody');
    expect(await screen.findByText('没有这个作者')).toBeInTheDocument();
    // 作者 404 的两种真实来源是 handle 拼错/账号注销,不是「内容下架」——
    // 共享 hint 会读出「人还在、内容被下架」的相反暗示,必须用作者专属措辞。
    expect(screen.getByText('地址可能拼错了，或者这个账号已注销。')).toBeInTheDocument();
    // 404 不是网络抖动:不给「重试」,给出口(与 PostDetail/Stations 的 missing 口径一致),
    // 且分享区整块收起——别让人分不清「没这个人」和「有这个人但没内容」。
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: '去社区看看' })).toHaveAttribute('href', '/community');
    expect(screen.queryByText('TA 的分享')).not.toBeInTheDocument();
    expect(screen.queryByText('还没有公开的分享')).not.toBeInTheDocument();
  });

  it('服务抖动（非 404）仍给「重试」且分享区在，不冒充作者不存在', async () => {
    stubApi({
      'GET /api/users/flaky': apiError(500, 'INTERNAL', '服务开小差了'),
      'GET /api/posts': page([]),
    });
    renderApp('/u/flaky');
    expect(await screen.findByRole('button', { name: '重试' })).toBeInTheDocument();
    // 分享区只在 404 时收起;抖动时骨架/内容照常,页面结构不塌。
    expect(screen.getByText('TA 的分享')).toBeInTheDocument();
  });

  it('导入/匿名来源的作者不出链接，避免点进去 404', async () => {
    stubApi({
      'GET /api/posts': page([
        makePost('p1', { title: '飞书同步的', stationSlug: null, author: { handle: 'feishu-submission', nickname: '群友', avatar: '' } }),
        makePost('p2', { title: '匿名投稿的', stationSlug: null, author: { handle: 'anonymous-submission', nickname: '匿名', avatar: '' } }),
        makePost('p3', { title: '已注销的', stationSlug: null, author: { handle: 'gone', nickname: '已注销用户·gone', avatar: '' } }),
        makePost('p4', { title: 'Agent 采集的', stationSlug: null, author: { handle: 'agent-submission', nickname: 'AI 采集', avatar: '' } }),
        makePost('p5', { title: '来源不明的', stationSlug: null, author: { handle: 'unknown', nickname: '未知', avatar: '' } }),
      ]),
    });
    renderApp('/community');
    // 五条都必须真的渲染出来，否则「没有链接」可能只是因为根本没渲染。
    for (const name of ['群友', '匿名', '已注销用户·gone', 'AI 采集', '未知']) {
      expect(await screen.findByText(name)).toBeInTheDocument();
      expect(screen.queryByRole('link', { name })).not.toBeInTheDocument();
    }
  });

  it('文章卡片的作者名指向作者主页', async () => {
    // stationSlug 为 null 时卡片才显示作者名（有站点时显示的是站点）。
    stubApi({
      'GET /api/posts': page([makePost('p1', {
        title: '某篇', stationSlug: null,
        author: { handle: 'bob', nickname: '鲍勃', avatar: '' },
      })]),
    });
    renderApp('/community');
    const link = await screen.findByRole('link', { name: '鲍勃' });
    expect(link).toHaveAttribute('href', '/u/bob');
  });
});
