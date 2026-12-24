import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prefetchRoute, resetPrefetchForTests } from '../src/prefetch';

/**
 * 意图预取只覆盖「点进去一定慢」的大分片（文章详情连带 markdown 渲染器）。
 * 全站预取等于把拆包的收益原样还回去，所以这些「不该预取」的用例和会预取的一样重要。
 */
describe('重分片的意图预取', () => {
  // 本地测试命令用 `--no-isolate` 跑，模块状态在文件之间是共享的：别的文件先悬停过
  // 文章链接，这里的「第一次应该真预取」就会假红。前后都清。
  beforeEach(() => resetPrefetchForTests());
  afterEach(() => {
    resetPrefetchForTests();
    vi.unstubAllGlobals();
  });

  it('文章详情会在悬停时先取，同一个分片只取一次', () => {
    expect(prefetchRoute('/posts/p1')).toBe(true);
    // 同一个分片已经取过，再悬停别的文章不重复发起。
    expect(prefetchRoute('/posts/p2')).toBe(false);
  });

  it('轻页面和编辑页不预取', () => {
    expect(prefetchRoute('/posts/p1/edit')).toBe(false);
    expect(prefetchRoute('/models')).toBe(false);
    expect(prefetchRoute('/stations/yunzhan')).toBe(false);
    expect(prefetchRoute('/')).toBe(false);
  });

  it('省流模式下一个都不预取', () => {
    vi.stubGlobal('navigator', { connection: { saveData: true } });
    expect(prefetchRoute('/posts/p1')).toBe(false);
  });
});
