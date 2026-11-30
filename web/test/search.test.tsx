import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { makePost, station, vendors } from './fixtures';
import { callsTo, renderApp, stubApi } from './helpers';

const results = { models: vendors[0].models, stations: [station], posts: [makePost('s1', { title: '搜到的文章' })] };

describe('搜索命中总数', () => {
  it('标题显示命中总数而不是返回条数，超过展示条数时给「查看全部」', async () => {
    // 回归：原来标题用的是数组长度（每组最多 10 条），命中 40 个时用户
    // 看到「模型 10」会以为全站就这么多，也没有任何去完整列表的入口。
    stubApi({
      'GET /api/search': {
        models: vendors[0].models,
        stations: [station],
        posts: [makePost('s1')],
        totals: { models: 40, stations: 1, posts: 40 },
      },
    });
    renderApp('/search?q=DeepSeek');
    const models = await screen.findByRole('region', { name: /模型/ });
    expect(within(models).getByText('40')).toBeInTheDocument();
    expect(within(models).getByRole('link', { name: '查看全部' })).toHaveAttribute('href', '/models?q=DeepSeek');
    // 文章组没有独立列表页：用文字说明还有更多，不摆一条死链。
    const posts = screen.getByRole('region', { name: /文章/ });
    expect(within(posts).getByText('40')).toBeInTheDocument();
    expect(within(posts).getByText('（仅显示前 1 篇）')).toBeInTheDocument();
    // 没超过展示条数的组不给入口（点了也只是同一批内容）。
    const stations = screen.getByRole('region', { name: /中转站/ });
    expect(within(stations).queryByRole('link', { name: '查看全部' })).toBeNull();
  });
});

describe('搜索', () => {
  it('提交搜索框跳到 /search?q= 并分组展示', async () => {
    const fetchMock = stubApi({ 'GET /api/search': results });
    renderApp('/business');

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' Claude 4 ' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));

    expect(await screen.findByRole('heading', { name: /搜索结果/ })).toBeInTheDocument();
    await waitFor(() => expect(callsTo(fetchMock, 'GET', '/api/search')[0].url.searchParams.get('q')).toBe('Claude 4'));

    const models = await screen.findByRole('region', { name: /模型/ });
    expect(within(models).getByRole('link', { name: /DeepSeek V4/ })).toHaveAttribute('href', '/models/deepseek-v4');
    expect(within(screen.getByRole('region', { name: /中转站/ })).getByRole('link', { name: /云栈/ })).toHaveAttribute('href', '/stations/yunzhan');
    expect(within(screen.getByRole('region', { name: /文章/ })).getByRole('link', { name: '搜到的文章' })).toHaveAttribute('href', '/posts/s1');
  });

  it('空白关键词不跳转', async () => {
    const fetchMock = stubApi({ 'GET /api/search': results });
    renderApp('/business');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(screen.getByRole('heading', { name: '商务合作' })).toBeInTheDocument();
    expect(callsTo(fetchMock, 'GET', '/api/search')).toHaveLength(0);
  });

  it('热门搜索点击跳转，搜索框同步关键词', async () => {
    const fetchMock = stubApi({ 'GET /api/search': results });
    renderApp('/business');

    fireEvent.click(await screen.findByRole('link', { name: 'DeepSeek' }));
    await waitFor(() => expect(callsTo(fetchMock, 'GET', '/api/search')[0].url.searchParams.get('q')).toBe('DeepSeek'));
    expect(screen.getByRole('searchbox')).toHaveValue('DeepSeek');
  });

  it('无结果显示空态', async () => {
    stubApi({ 'GET /api/search': { models: [], stations: [], posts: [] } });
    renderApp('/search?q=nothing');
    expect(await screen.findByText(/没有找到/)).toBeInTheDocument();
  });
});
