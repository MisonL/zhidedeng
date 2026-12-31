import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';
import type { Env } from 'hono/types';
import type { Store } from './database.ts';
import { injectMeta, pageMeta, robotsTxt, rssXml, sitemapXml } from './seo.ts';
// 反代后面请求自身的 origin 是内网地址。用 X-Forwarded-* 修正时必须先确认
// 直连方是可信代理，否则任何人都能伪造 host 把 canonical/sitemap 写成别的域。
import { isTrustedProxy } from './app.ts';
import type { Context } from 'hono';

/**
 * 安全响应头。nginx 模板里给前端配了一整套，但容器直映射（docker-compose 里
 * 只有 `ports: 8788:8787`，前面没有 nginx）时一条都不会下发——那正是现在的部署方式。
 * 策略与 nginx 模板保持一致：只允许同源脚本、禁止被 iframe 嵌套、禁止 MIME 嗅探。
 * style-src 保留 'unsafe-inline' 是因为 React 的 style 属性会被转成内联样式。
 */
const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"],
  ['x-content-type-options', 'nosniff'],
  ['x-frame-options', 'DENY'],
  // 与 nginx 模板的 strict-origin-when-cross-origin 一致（原来写 same-origin，
  // 而上面的注释承诺过「与 nginx 模板保持一致」）。同源请求照常带完整路径，
  // 跨站只给 origin。注意：内网地址直接用 IP/主机名访问时，跨站链接会带出该地址
  // （https→http 不发）；这是 strict-origin 的既有语义，与 nginx 一致即无分歧。
  ['referrer-policy', 'strict-origin-when-cross-origin'],
];

const NO_CACHE = 'no-cache';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const SHORT = 'public, max-age=3600';

/**
 * 托管 web/dist：assets 带内容哈希可以长缓存，index.html 不缓存，其他路径回退到 SPA。
 * API 的 404 不受影响。
 *
 * 回退到 SPA 时**改写 index.html 的 head**：单页应用的每个详情页在搜索引擎和社交
 * 预览里都只能是同一句「什么值得蹬」，等于把 2 万个页面压成 1 个。所以这里按路径
 * 注入 title/description/canonical/OG。只有真实内容进索引，演示与未核实内容带 noindex。
 */
export function mountWeb<E extends Env>(
  app: Hono<E>, webRoot: string, store: Store, publicOrigin?: string, trustedProxies = '',
) {
  const file = serveStatic({ root: webRoot });
  const notFound = async () => {};
  // 读一次缓存起来：index.html 只有一个，且只在构建时变；每次请求都同步读盘
  // 等于给每个 SPA 详情页加一次阻塞 IO（单进程下会顶住整个事件循环）。
  // 构建产物更新会重启/重建容器，缓存不需要失效机制。
  let shellCache: string | undefined;
  const shell = () => shellCache ??= readFileSync(join(webRoot, 'index.html'), 'utf8');
  const originAt = (c: Context) => requestOrigin(
    c.req.url, publicOrigin,
    // 仓库里的 nginx 模板只透传 Host 与 X-Forwarded-Proto（没有 X-Forwarded-Host），
    // 所以 Host 必须作为兜底：反代会把 Host 改写成对外域名，这才是访问者看到的域名。
    {
      proto: c.req.header('x-forwarded-proto'),
      host: c.req.header('x-forwarded-host') ?? c.req.header('host'),
    },
    (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress,
    trustedProxies,
  );

  // 引擎入口。放在静态文件之前，否则 `/sitemap.xml` 会先被 serveStatic 找一遍再回退成 SPA。
  app.get('/sitemap.xml', c => {
    const body = sitemapXml(store, originAt(c));
    return c.body(body, 200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': SHORT });
  });
  app.get('/rss.xml', c => {
    const body = rssXml(store, originAt(c));
    return c.body(body, 200, { 'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': SHORT });
  });
  app.get('/robots.txt', c => c.body(robotsTxt(originAt(c)), 200, {
    'content-type': 'text/plain; charset=utf-8', 'cache-control': SHORT,
  }));

  app.on(['GET', 'HEAD'], '*', async (c, next) => {
    const { path } = c.req;
    if (path === '/api' || path.startsWith('/api/')) return next();

    // 首页与 /index.html 直接走注入分支，**绝不能先交给 serveStatic**：
    // 它会按磁盘上那份 index.html 设好 content-length，我们随后把正文换成
    // 注入了 meta 的更长版本，浏览器就会按旧长度截断（实测声明 1188、实发 1652，
    // 页面被切在半截）。所以先判 shell，再查静态文件。
    const isShell = path === '/' || path === '/index.html';
    if (!isShell) {
      const found = await file(c, notFound);
      if (found) {
        const cache = path.startsWith('/assets/') ? IMMUTABLE : SHORT;
        found.headers.set('cache-control', cache);
        for (const [name, value] of SECURITY_HEADERS) found.headers.set(name, value);
        return found;
      }
      // 带扩展名的路径是「文件请求」，不是 SPA 路由：给它回一个 200 的
      // HTML 壳子只会造成软 404（浏览器拿 HTML 当图片/脚本解析，搜索引擎
      // 把不存在的地址当成一个可索引页面）。直接交给 Hono 回 404。
      const last = path.split('/').at(-1) ?? '';
      if (last.includes('.') || path.startsWith('/assets/')) return next();
    }

    // 回退到 SPA（或首页壳子），带上这条路径对应的 meta。
    const meta = pageMeta(store, path);
    const html = injectMeta(shell(), meta, originAt(c));
    const headers: Record<string, string> = { 'content-type': 'text/html; charset=utf-8', 'cache-control': NO_CACHE };
    for (const [name, value] of SECURITY_HEADERS) headers[name] = value;
    // HEAD 不需要正文，但 Hono 的 body 类型不收 null：给空串。
    // content-length 由 c.body 按实际字符串重新算（不要手动设）。
    // 状态码跟着 meta 走：不存在的地址要回 404，否则搜索引擎会把一堆打错的
    // URL 当成「和首页一样的可索引页面」（软 404）。正文仍是 SPA 壳子，
    // 用户看到的依旧是站内的「页面不存在」。
    return c.body(c.req.method === 'HEAD' ? '' : html, meta.status ?? 200, headers);
  });
}

/**
 * 绝对 URL 的 origin。
 *
 * 域名还没定，所以不写死：优先 PUBLIC_ORIGIN（反代后面请求自身的 origin 是
 * 内网地址，写进 sitemap 就是错的），没配时退回请求的 origin，本地开发可用。
 */
function originOf(requestUrl: string, configured?: string): string {
  if (configured) return configured.replace(/\/$/, '');
  return new URL(requestUrl).origin;
}

/**
 * 请求对外可见的 origin。
 *
 * 优先级：PUBLIC_ORIGIN → 可信代理转发的 X-Forwarded-Proto/Host → 请求自身 origin。
 * 中间那一层是给「照 nginx 模板部署、但忘了配 PUBLIC_ORIGIN」的部署兜底的：
 * 缺了它 sitemap 与 canonical 会写成 `http://内网地址`，搜索引擎拿到一堆死链。
 * 只在直连方是可信代理时采信转发头，否则外部请求可以自带 header 冒充域名。
 */
function requestOrigin(
  requestUrl: string, configured: string | undefined,
  forwarded: { proto?: string; host?: string } | undefined, remote: string | undefined, trustedProxies: string,
): string {
  const direct = originOf(requestUrl, configured);
  if (configured) return direct;
  if (!forwarded || !isTrustedProxy(remote, trustedProxies)) return direct;
  const proto = forwarded.proto?.split(',')[0]?.trim().toLowerCase();
  const host = forwarded.host?.split(',')[0]?.trim();
  if ((proto !== 'http' && proto !== 'https') || !host) return direct;
  // host 必须是合法 host[:port]，不接受带路径/协议的值——那是拼进 canonical 的
  // 字符串，放行就等于让代理头决定链接长什么样。
  if (!/^[a-z0-9.-]+(:[0-9]{1,5})?$/i.test(host)) return direct;
  return `${proto}://${host}`;
}
