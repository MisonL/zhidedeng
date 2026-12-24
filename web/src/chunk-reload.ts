/**
 * 发版窗口的一次性自救。
 *
 * 路由分包之后，页面是按需去取分片的。`deploy.sh` 是整目录替换 `release/`，旧构建的
 * 哈希分片随即消失，而 assets 的缓存头是一年 immutable——所以「开着旧页面、又赶上发版、
 * 点了一个还没访问过的路由」这个组合会拿到 404，`React.lazy` reject，用户直接掉进
 * 「这个页面出错了」。拆包之前这些页面都在首屏包里，同样场景不会挂。
 *
 * Vite 在动态 import 预载失败时会派发 `vite:preloadError`。这里拦下来整页刷一次，
 * 让用户拿到新入口。两个防呆：
 *
 * 1. **10 秒冷却**：不用 load 事件清标记。深链到一个本身就坏掉的分片时，load 可能
 * 早于分片失败发生；按 load 清标会变成「坏分片 → 刷新 → 又坏 → 再刷」的死循环。
  * 冷却期内不再刷，让 ErrorBoundary 给用户看错误页。
 * 2. **预取豁免**：`prefetch.ts` 在悬停时提前取重分片，那是后台行为，用户还没导航。
  * 它失败时不能刷新——用户可能正在填表，没点任何东西就丢掉输入。
 */
const FLAG = 'zdd:chunk-reload';
const COOLDOWN_MS = 10_000;
/** 一个页面会话里最多自动刷几次。失败的是坏分片而不是发版窗口时，别无限救。 */
const MAX_RELOADS = 2;

/** 预取期间为 true，chunk-reload 的事件处理器会跳过这段时间的失败。 */
let prefetching = false;

/** 预取专用的包装：期间发生的 preloadError 不算「用户正在导航时分片没了」。 */
export function withoutReload<T>(load: () => Promise<T>): Promise<T> {
  prefetching = true;
  return load().finally(() => { prefetching = false; });
}

/** 返回卸载函数，方便测试。重复安装是幂等的（同一个 window 上只挂一次）。 */
export function installChunkReload(
  win: Window = window,
  reload: () => void = () => win.location.reload(),
): () => void {
  const onError = () => {
    // 刻意**不** preventDefault：Vite 在 defaultPrevented 时不再把异常抛出去，
    // 那个动态 import 会 resolve 成 undefined——React.lazy 拿到一个非组件，报错
    // 位置离真因更远。刷新照发，异常照常冒到 ErrorBoundary 兜底。
    if (prefetching) return;
    const last = Number(win.sessionStorage.getItem(FLAG) ?? 0);
    const now = Date.now();
    // 两道闸：10s 冷却挡住「连着失败」，会话次数上限挡住「每隔 10s 失败一次」。
    // 超了就停在 ErrorBoundary——再刷也救不了，只会反复打断用户。
    if (now - last < COOLDOWN_MS) return;
    const used = Number(win.sessionStorage.getItem(`${FLAG}:count`) ?? 0);
    if (used >= MAX_RELOADS) return;
    win.sessionStorage.setItem(FLAG, String(now));
    win.sessionStorage.setItem(`${FLAG}:count`, String(used + 1));
    reload();
  };
  win.addEventListener('vite:preloadError', onError);
  return () => win.removeEventListener('vite:preloadError', onError);
}
