/**
 * 发版窗口的一次性自救。
 *
 * 路由分包之后，页面是按需去取分片的。`deploy.sh` 是整目录替换 `release/`，旧构建的
 * 哈希分片随即消失，而 assets 的缓存头是一年 immutable——所以「开着旧页面、又赶上发版、
 * 点了一个还没访问过的路由」这个组合会拿到 404，`React.lazy` reject，用户直接掉进
 * 「这个页面出错了」。拆包之前这些页面都在首屏包里，同样场景不会挂。
 *
 * Vite 在动态 import 预载失败时会派发 `vite:preloadError`。这里拦下来整页刷一次，
 * 让用户拿到新入口。用 sessionStorage 打标防死循环：断网时刷新也一样失败，不能让页面
 * 无限自刷——标记只在这一轮生效，页面正常起来（load 事件）就清掉，下次发版还能救。
 */
const FLAG = 'zdd:chunk-reload';

/** 返回卸载函数，方便测试。重复安装是幂等的（同一个 window 上只挂一次）。 */
export function installChunkReload(
  win: Window = window,
  reload: () => void = () => win.location.reload(),
): () => void {
  const onError = () => {
    // 刻意**不** preventDefault：Vite 在 defaultPrevented 时不再把异常抛出去，
    // 那个动态 import 会 resolve 成 undefined——React.lazy 拿到一个非组件，报错
    // 位置离真因更远。刷新照发，异常照常冒到 ErrorBoundary 兜底。
    if (win.sessionStorage.getItem(FLAG) === '1') return;
    win.sessionStorage.setItem(FLAG, '1');
    reload();
  };
  const onLoad = () => win.sessionStorage.removeItem(FLAG);
  win.addEventListener('vite:preloadError', onError);
  win.addEventListener('load', onLoad);
  return () => {
    win.removeEventListener('vite:preloadError', onError);
    win.removeEventListener('load', onLoad);
  };
}
