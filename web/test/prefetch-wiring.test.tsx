import { fireEvent, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { prefetchedCount, resetPrefetchForTests } from '../src/prefetch';
import { renderApp, stubApi } from './helpers';

/**
 * Layout 把「用户表达意图」的事件接到预取上。走真实模块而不是 mock：
 * 本地测试命令用 `--no-isolate` 跑，模块注册表跨文件共享，给 Layout 已经引过的模块
 * 再挂一层 vi.mock 并不生效（实测过，断言会假红）。
 */
async function firstPostLink(): Promise<HTMLAnchorElement> {
  let link: HTMLAnchorElement | null = null;
  await waitFor(() => {
    link = document.querySelector<HTMLAnchorElement>('a[href^="/posts/"]');
    expect(link).not.toBeNull();
  });
  return link!;
}

describe('意图预取的接线', () => {
  beforeEach(() => resetPrefetchForTests());

  it('鼠标悬停到文章链接上就预取', async () => {
    stubApi();
    renderApp('/');
    const link = await firstPostLink();
    expect(prefetchedCount()).toBe(0);
    fireEvent.pointerOver(link);
    expect(prefetchedCount()).toBe(1);
  });

  it('键盘聚焦到文章链接上也预取（不只有鼠标能用）', async () => {
    stubApi();
    renderApp('/');
    fireEvent.focusIn(await firstPostLink());
    expect(prefetchedCount()).toBe(1);
  });

  it('站内非重分片的链接不预取，站外链接也不预取', async () => {
    stubApi();
    renderApp('/');
    const link = await firstPostLink();
    link.setAttribute('href', '/models');
    fireEvent.pointerOver(link);
    expect(prefetchedCount()).toBe(0);
    link.setAttribute('href', 'https://example.com/posts/x');
    fireEvent.pointerOver(link);
    expect(prefetchedCount()).toBe(0);
  });
});
