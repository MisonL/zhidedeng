/**
 * 在临时目录里跑一次真实 Vite 构建，检查产物里有没有 zod。
 *
 * 不碰仓库里的 src 和 dist：整个 web 复制到临时目录再构建。
 * 参数 base64 传入要注入 main.tsx 的代码，用来验证检查器本身有效。
 */
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';

const webRoot = process.argv[2];
const inject = process.argv[3] ? Buffer.from(process.argv[3], 'base64').toString('utf8') : null;
const work = mkdtempSync(join(tmpdir(), 'zd-webcheck-'));

try {
  for (const entry of readdirSync(webRoot)) {
    if (['src', 'public', 'index.html', 'vite.config.ts', 'package.json'].includes(entry)) {
      cpSync(join(webRoot, entry), join(work, entry), { recursive: true });
    }
  }
  symlinkSync(join(webRoot, 'node_modules'), join(work, 'node_modules'));
  if (inject) writeFileSync(join(work, 'src/main.tsx'), `\n${inject}\n`, { flag: 'a' });

  // 用仓库里的 vite 可执行文件，不走 `npx`：
  // npx 在 PATH 里找不到二进制时会**去 registry 下载一个**（曾经装到 vite 8.4，
  // 与项目锁定的版本不同，报错还指向无关的 plugin-react 解析失败）。
  // 临时目录里的 node_modules 是软链，npx 不一定跟进；直接给出绝对路径最稳。
  const viteBin = join(webRoot, 'node_modules', '.bin', 'vite');
  if (!existsSync(viteBin)) throw new Error(`找不到 ${viteBin}，先跑 pnpm install`);
  execFileSync(viteBin, ['build'], { cwd: work, stdio: 'pipe', env: { ...process.env, NODE_ENV: '' } });

  const assets = join(work, 'dist/assets');
  const js = readdirSync(assets).filter((f) => f.endsWith('.js'));
  const css = readdirSync(assets).filter((f) => f.endsWith('.css'));
  // 字体要按整个 dist 递归数，只看 assets 会漏掉放进 public/ 的副本（那类文件被
  // 原样复制到 dist 根，不带哈希，正是最容易悄悄回潮的一条路）。
  const fontFiles = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(woff2?|ttf|otf)$/.test(entry.name)) fontFiles.push(full);
    }
  };
  walk(join(work, 'dist'));
  let bytes = 0;
  let markers = 0;
  for (const file of js) {
    const full = join(assets, file);
    bytes += statSync(full).size;
    const text = readFileSync(full, 'utf8');
    // 用 zod 内部独有的标识，避免匹配到正常代码里的常见词
    markers += (text.match(/ZodError|_zod|invalid_type|unrecognized_keys|invalid_union/g) ?? []).length;
  }
  // 首屏体积的两条硬线：CSS（曾经 272,082 字节，比现在多的那 207KB 就是 202 个
  // 中文分片的 @font-face）和字体本身。中文 webfont 一旦被重新引回来，@font-face
  // 的条数与字体字节数都会跳，下面的守卫就红——比只数 assets 目录里的文件名更稳，
  // 因为改名、放 public、被 Vite 内联成 data URI 这三种绕法都会落到这两个数上。
  let cssBytes = 0;
  let fontFaces = 0;
  let inlinedFonts = 0;
  for (const file of css) {
    const full = join(assets, file);
    cssBytes += statSync(full).size;
    const text = readFileSync(full, 'utf8');
    fontFaces += (text.match(/@font-face/g) ?? []).length;
    inlinedFonts += (text.match(/url\(data:font\//g) ?? []).length;
  }
  const fontBytes = fontFiles.reduce((sum, full) => sum + statSync(full).size, 0);
  const cjkFonts = fontFiles.filter((full) => /^noto-(sans|serif)-sc/.test(basename(full))).length;
  // 首屏 JS：index.html 里的入口 script 加上它声明的 modulepreload。
  // 只有入口 script 是不够的——入口静态 import 的共享分片会被浏览器一起抓，
  // 漏算它们等于自欺（实测入口 251KB，连预载一起 333KB）。
  //
  // 这里先把标签切出来再逐条读属性，不写「属性顺序固定」的大正则：将来 Vite 换了
  // 引号或顺序，正则会静默漏匹配——漏匹配是少算，守卫会白绿，比红更糟。
  const html = readFileSync(join(work, 'dist/index.html'), 'utf8');
  const assetName = (url) => url.replace(/^https?:\/\/[^/]+/, '').replace(/^\//, '').replace(/^assets\//, '');
  const jsUrls = new Set();
  let entryFile = null;
  let entryFiles = 0;
  let preloadFiles = 0;
  let firstScreenCss = null;
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/g) ?? []) {
    const attr = (name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
    if (tag.startsWith('<link')) {
      const rel = attr('rel');
      const href = attr('href') ?? '';
      if (rel === 'modulepreload' && href.endsWith('.js')) { preloadFiles += 1; jsUrls.add(assetName(href)); }
      if (rel === 'stylesheet' && href.endsWith('.css')) firstScreenCss = assetName(href);
    } else {
      const src = attr('src') ?? '';
      if (!src.endsWith('.js')) continue;
      entryFile ??= assetName(src);
      entryFiles += 1;
      jsUrls.add(assetName(src));
    }
  }
  const firstScreen = [...jsUrls];
  let firstScreenBytes = 0;
  let firstScreenGzip = 0;
  let firstScreenLargest = 0;
  let firstScreenText = '';
  for (const file of firstScreen) {
    const buf = readFileSync(join(assets, file));
    const gz = gzipSync(buf, { level: 9 }).length;
    firstScreenBytes += buf.length;
    // 逐个文件压缩再相加：这是「本地 gzip 估算」，不含响应头、不等于线上实测；
    // level 9 比线上 compress() 的默认级别略好（同一份产物差约 0.2%）。
    firstScreenGzip += gz;
    if (file !== entryFile) firstScreenLargest = Math.max(firstScreenLargest, buf.length);
    firstScreenText += buf.toString('utf8');
  }
  // CSS 也在首屏关键路径上（head 里渲染阻塞），只数 JS 会把这条线让出去一半。
  const cssBuf = firstScreenCss ? readFileSync(join(assets, firstScreenCss)) : Buffer.alloc(0);
  const firstScreenCssBytes = cssBuf.length;
  const firstScreenCssGzip = gzipSync(cssBuf, { level: 9 }).length;
  // 两个「绝对不该在首屏」的东西，按产物里的字面量数：体积线只管大小，
  // 管不了「这块代码被谁带进来的」。中文 webfont 那组守卫是同一个思路。
  const firstScreenMarkdown = (firstScreenText.match(/characterEscape|micromark|mdast/g) ?? []).length;
  const firstScreenAdmin = (firstScreenText.match(/管理密钥/g) ?? []).length;
  // 顺手把 index.html 里注入后的 description 带出来：它是 SITE_NOTICE 常量的
  // 唯一副本，靠「页脚和 meta 说同一件事」这件事本身是有测试兜底的。
  const description = /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? null;
  process.stdout.write(JSON.stringify({
    ok: true, files: js.length, bytes, markers, cssBytes, fontFaces, inlinedFonts,
    cjkFonts, fonts: fontFiles.length, fontBytes, description,
    entry: entryFile, entryFiles, preloadFiles,
    firstScreenFiles: firstScreen.length, firstScreenBytes, firstScreenGzip,
    firstScreenLargest, firstScreenCssBytes, firstScreenCssGzip, firstScreenNames: firstScreen,
    firstScreenMarkdown, firstScreenAdmin,
  }));
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error).slice(0, 500) }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
