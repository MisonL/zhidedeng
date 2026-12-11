/**
 * 重分片的意图预取。
 *
 * 拆包之后点进文章详情要多拿一次分片：PostDetail 4.7KB + Markdown 渲染器
 * （react-markdown + remark-gfm）161.6KB，一次往返加约 48KB gzip。这是拆包唯一
 * 「点下去变慢」的地方，所以在用户**表达意图**时（鼠标悬停、键盘聚焦到链接）就先取。
 *
 * 为什么不做全站预取：全部 29 个分片加起来 625KB / 203KB gzip，全预取等于把拆包的
 * 收益原样还回去，HTTP/1.1 下还会和首屏抢那 6 个连接。所以只覆盖「点进去一定慢」
 * 的大分片，其余留给点击时正常加载。
 *
 * 失败不抛出：预取只是提前量，真点下去 React.lazy 会再取一次。
 */
import { withoutReload } from './chunk-reload';
import { routeLoaders } from './routes';

interface SaveDataNavigator extends Navigator { connection?: { saveData?: boolean } }

const heavy: ReadonlyArray<readonly [RegExp, () => Promise<unknown>]> = [
  // 文章详情：连带 markdown 渲染器，是唯一一个「>40KB gzip」的目标页。
  // 加载器与 App 的路由表共用一份，不会出现「预取的这个、真正加载的是另一个」。
  [/^\/posts\/[^/]+$/, routeLoaders.postDetail],
];

const started = new Set<number>();

/** 返回是否真的发起了预取，方便测试；重复调用、非重分片、省流模式下都返回 false。 */
export function prefetchRoute(pathname: string): boolean {
  if (pathname.endsWith('/edit')) return false;
  if ((navigator as SaveDataNavigator).connection?.saveData) return false;
  for (const [index, entry] of heavy.entries()) {
    const [pattern, load] = entry;
    if (!pattern.test(pathname)) continue;
    if (started.has(index)) return false;
    started.add(index);
    // 用 withoutReload 包住：悬停只是后台预取，它失败时不能触发整页刷新
    // （用户还没导航，可能正在填表），也不能把异常冒到 ErrorBoundary。
    void withoutReload(load).catch(() => {});
    return true;
  }
  return false;
}

/** 只给测试用：清掉「已经预取过」的记忆。 */
export function resetPrefetchForTests(): void {
  started.clear();
}

/** 只给测试用：已经预取过的分片数。 */
export function prefetchedCount(): number {
  return started.size;
}
