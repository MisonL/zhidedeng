/**
 * 守卫：前端产物里不能出现 zod。
 *
 * 背景：schemas 通过 @zhidedeng/shared/submission 子路径导出，zod 一旦
 * 进了浏览器包，产物会从 521,690 涨到 606,000 字节以上。web 不需要运行时
 * 校验，只 import 类型就够了。
 *
 * 这里跑一次真实的 Vite 构建，直接检查产物。此前试过六版源码静态扫描，
 * 每一版都被实测打回：
 *
 * - 注释前缀、常量拼接、无空白 import、正则字符类里的双斜杠
 * - import(变量)、import('前缀' + 变量)、模板插值
 * - 字符串里的 // 让剥注释的正则吞掉同一行真实的导入
 *
 * 静态匹配要同时处理注释、字符串、正则、模板、运算符优先级，写对一次
 * 比写错七次难。构建产物没有这个问题——它就是要防的东西本身。
 *
 * 构建在临时目录里跑，不碰仓库的 src 和 dist。
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const webRoot = process.cwd();
const checker = join(webRoot, 'test/bundle-check.mjs');

interface BundleResult {
  ok: boolean;
  files: number;
  bytes: number;
  markers: number;
  /** 产物 CSS 的字节数（未压缩）。 */
  cssBytes?: number;
  /** 产物 CSS 里 @font-face 的条数（内联成 data URI 的也算）。 */
  fontFaces?: number;
  /** 被 Vite 内联进 CSS 的字体数（小于 4KB 的子集会走这条）。 */
  inlinedFonts?: number;
  /** 按文件名命中的 Noto SC 分片数。 */
  cjkFonts?: number;
  /** 整个 dist 递归下来的字体文件数。 */
  fonts?: number;
  /** 那些字体文件的字节数之和。 */
  fontBytes?: number;
  /** 构建后 index.html 的 description，用来验证它就是 SITE_NOTICE。 */
  description?: string | null;
  /** 入口分片的文件名。 */
  entry?: string | null;
  /** 首屏里入口 script 的个数（正常是 1，解析漏了就是 0）。 */
  entryFiles?: number;
  /** 首屏里 modulepreload 的个数（正常是 7，解析漏了就是 0）。 */
  preloadFiles?: number;
  /** 首屏要下的 JS 分片数：入口 script + 它声明的 modulepreload。 */
  firstScreenFiles?: number;
  /** 首屏 JS 的未压缩字节数之和。 */
  firstScreenBytes?: number;
  /** 首屏 JS 逐个 gzip 后相加（本地估算值，不含响应头，不等于线上实测）。 */
  firstScreenGzip?: number;
  /** 首屏里除入口外最大的那个分片。 */
  firstScreenLargest?: number;
  /** 首屏 CSS（head 里那条渲染阻塞的样式表）的字节数。 */
  firstScreenCssBytes?: number;
  firstScreenCssGzip?: number;
  /** 首屏分片文件名，失败时用来定位。 */
  firstScreenNames?: string[];
  /** 首屏 JS 文本里 markdown 相关字面量的命中数（应该恒为 0）。 */
  firstScreenMarkdown?: number;
  /** 首屏 JS 文本里「管理密钥」的命中数（审核台专属文案，应该恒为 0）。 */
  firstScreenAdmin?: number;
  error?: string;
}

/** 构建并返回产物信息。inject 会被追加到 main.tsx 末尾，用来验证检查器本身。 */
function build(inject?: string): BundleResult {
  const args = [checker, webRoot];
  if (inject !== undefined) args.push(Buffer.from(inject, 'utf8').toString('base64'));
  const stdout = execFileSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(stdout) as BundleResult;
}

/**
 * 不带注入的那次构建对下面所有用例都是同一份产物，缓存一次。
 * 一次 vite build 实测约 19 秒，5 个用例各跑一遍就是把 CI 拉长一分半。
 */
let plain: BundleResult | null = null;
function buildPlain(): BundleResult {
  plain ??= build();
  return plain;
}

describe('前端产物不含 zod', () => {
  it('真实构建的产物里没有 zod', () => {
    const result = buildPlain();
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.files).toBeGreaterThan(0);
    // 基线是 521,690 字节；批次 1（举报/头像选择器）涨约 5K，批次 2（对比页、
    // 作者主页、一句话反馈）再涨约 6K；批次 4（Token 商店/通知/文章编辑/
    // 审核台新增处置动作与「/docs 补全接口清单」）再涨约 4K，实测 595,364。
    // 批次 8（被拒稿重投入口 + 审核台自动通过常驻横幅）再涨约 1K，实测 600,286。
    // 之后几批（提交表单字段级报错、密码显示开关、凭证吊销二次确认）再涨约 12K，
    // 实测 611,784。
    //
    // 批次 39 把路由拆成分片后，这个数**不再是首屏体积**：拆包会让共用模块在多个
    // 分片里各留一份，总量从 614,799 变成 626,771（+12K），而首屏从 615K 掉到 334K。
    // 所以这里只当「别失控」的粗线，首屏另立一条（见下一组用例）。
    // 780K：一个正常的新页面连带共用模块约 25–35K，660K 只够一次迭代，红线会先于
    // 首屏线变红，逼着要么继续拆（多 RTT）要么抬数字（守卫失效）——都不是想要的结果。
    expect(result.bytes).toBeLessThan(780_000);
    expect(result.markers, '产物里出现了 zod 的内部标识').toBe(0);
  }, 300_000);

  it('首屏 JS 只有路由拆出来的那一份，重的东西都在分片里', () => {
    // 批次 39 之前路由全是静态 import，首页要下 614,799 字节（本地 gzip 估算约 185K）：
    // 审核台、个人中心、Markdown 渲染器（react-markdown + remark-gfm，162KB）
    // 全都在首屏包里，谁也没在首页用到它们。「加载慢」的大头就是这一个包。
    //
    // 现在首屏 = 入口 script + 它声明的 modulepreload，实测 333,926 字节 /
    // 107,904 gzip（8 个文件：入口 + 7 个预载），加上 head 里那条渲染阻塞的 CSS
    // （65,334 / 16,441）一共约 124K gzip。测量命令：node web/test/bundle-check.mjs web
    //
    // 阈值定在 380K / 125K：这条守卫真正要抓的是「Markdown 或审核台被拽回主包」这种
    // 160K 级的回潮，不是 20K 级的正常增长——余量留 12%（首屏）和 16%（gzip），
    // 加一个首页区块不会红，把 162K 的渲染器塞回来必红（实测 615,192 越线）。
    const result = buildPlain();
    expect(result.error).toBeUndefined();
    // 下界与上界一起上：只写上界时，index.html 解析漏掉一部分（Vite 改了属性顺序、
    // 关了 modulePreload）会让体积「变小」从而白绿。实测入口 249,765 + 预载 83,xxx。
    expect(result.entryFiles, '没从 index.html 找到入口 script').toBe(1);
    expect(result.preloadFiles, '没从 index.html 找到 modulepreload').toBeGreaterThan(0);
    expect(result.firstScreenBytes, `首屏 JS 回潮：${result.firstScreenBytes}`).toBeGreaterThan(300_000);
    expect(result.firstScreenBytes, `首屏 JS 回潮：${result.firstScreenBytes}`).toBeLessThan(380_000);
    expect(result.firstScreenGzip, `首屏 JS（gzip）回潮：${result.firstScreenGzip}`).toBeLessThan(125_000);
    // CSS 在 head 里是渲染阻塞的，跟 JS 一起构成首屏真正的下载量。
    // 实测 60,982 / gzip 13,397。上界防回潮；下界只要「存在且非空」——
    // 按路由拆 CSS 之后主 CSS 还会变小，那是对的方向，不该被红线挡住。
    expect(result.firstScreenCssBytes, `首屏 CSS 体积：${result.firstScreenCssBytes}`).toBeGreaterThan(0);
    expect(result.firstScreenCssGzip, `首屏 CSS（gzip）回潮：${result.firstScreenCssGzip}`).toBeLessThan(20_000);
    expect(
      (result.firstScreenGzip ?? 0) + (result.firstScreenCssGzip ?? 0),
      `首屏传输（JS + CSS，gzip 估算）回潮：${(result.firstScreenGzip ?? 0) + (result.firstScreenCssGzip ?? 0)}`,
    ).toBeLessThan(140_000);
    // 入口之外的首屏分片不该有大块头（当前最大是 react-router 的 37,655）：
    // 这条抓「某个新依赖被打进预载」，体积总量可能只涨一点，但都是阻塞首屏的代码。
    expect(result.firstScreenLargest, `首屏出现大分片：${result.firstScreenLargest}`).toBeLessThan(50_000);
    // 至少入口 + 1 个预载：只匹配到入口就说明 HTML 解析漏了，那样体积会被少算。
    expect(result.firstScreenFiles, `首屏分片数：${result.firstScreenFiles}`).toBeGreaterThanOrEqual(2);
    // 单包时 == 1。这条抓「整体撤掉 lazy」，和上面两条互为兜底。
    expect(result.files, `产物分片数：${result.files}`).toBeGreaterThanOrEqual(5);
    expect(result.firstScreenFiles, `首屏分片数：${result.firstScreenFiles}`).toBeLessThan(result.files);
    // 体积线管不了「这块代码是被谁带进来的」：把 Markdown 依赖塞回某个首屏组件，
    // 只要总量没破线就能混过去。这两条按产物里的字面量数，直接钉住「不该在首屏」。
    // markdown 命中的是 micromark/mdast 的内部字面量，审核台命中的是「管理密钥」。
    expect(result.firstScreenMarkdown, '首屏分片里出现了 markdown 渲染器的代码').toBe(0);
    expect(result.firstScreenAdmin, '首屏分片里出现了审核台的代码').toBe(0);
  }, 300_000);

  it('构建产物里的 description 就是 SITE_NOTICE，不是另一份手抄的文案', () => {
    // 这句话原来在 index.html 和 format.ts 各写一遍，改一处漏一处，
    // 出现过「页脚说三种来源、meta 只说两种」。现在源码里只有一份，
    // 这里锁住「注入确实发生了」——占位符没被替换时产物里会留着 %SITE_NOTICE%。
    const result = buildPlain();
    expect(result.description).toBeTruthy();
    expect(result.description).not.toContain('%SITE_NOTICE%');
    const source = readFileSync(join(webRoot, 'src/format.ts'), 'utf8');
    const notice = /export const SITE_NOTICE = '([^']+)'/.exec(source)?.[1];
    expect(result.description).toBe(notice);
  }, 300_000);

  it('robots.txt 在清演示数据之前是全站禁止，而不是放开抓取', () => {
    // 计划文档三处都写「robots.txt 保持 Disallow: /」，实际文件一度是
    // Allow: /——文档和代码各说一套。虚构内容被索引后不可撤回，这条必须钉死。
    const robots = readFileSync(join(webRoot, 'public/robots.txt'), 'utf8');
    const directives = robots.split('\n').filter(line => /^\s*(Allow|Disallow):/.test(line)).map(line => line.trim());
    expect(directives).toContain('Disallow: /');
    // 不能同时出现 Allow: /（后者会把全站放行，等于白写）。
    expect(directives).not.toContain('Allow: /');
  });

  it('检查器本身能发现真正把 zod 带进产物的写法', () => {
    // 养一条能抓人的狗。这段是审查实测能绕过静态扫描的写法：
    // 字符串里的 // 曾让剥注释的正则吞掉同一行真实的导入。
    // 如果构建也报「没有 zod」，说明检查器失效了，上一条的绿灯毫无意义。
    const result = build(
      `const text2 = '//';\nexport const result2 = import('@zhidedeng/shared/' + 'submission');`,
    );
    expect(result.error).toBeUndefined();
    expect(result.markers, '检查器失效：注入 schema 后产物里竟然没有 zod').toBeGreaterThan(0);
  }, 300_000);

  it('只引类型时不把 zod 带进产物', () => {
    const result = build(
      `import type { StationPayload } from '@zhidedeng/shared/submission';\nexport const typed: StationPayload | null = null;`,
    );
    expect(result.error).toBeUndefined();
    expect(result.markers).toBe(0);
  }, 300_000);
});

describe('首屏不带中文 webfont', () => {
  // 旧版基线：Noto Sans/Serif SC 被 Fontsource 按 unicode-range 切成 202 个分片，
  // 容器形态（Node 直出 HTTP/1.1、同域 6 并发）下首页一次要拉 29–35 个、约 1.7MB，
  // 把 JS/CSS/图片挤到队尾——单个分片服务端 7–14ms，浏览器里要等 970ms 以上。
  // 中文因此改用系统字体栈，只留 JetBrains Mono 给数字。
  // 这组守卫防的是有人为了「品牌一致」把 import 加回来：加回来的是 1.7MB 和三十个
  // 请求，不是几十 KB。三个断言分开写，红的时候能直接看出是哪一类回潮。
  it('产物里没有 Noto SC 分片', () => {
    const result = buildPlain();
    expect(result.error).toBeUndefined();
    expect(result.cjkFonts, '产物里出现了 Noto SC 分片，中文 webfont 回潮了').toBe(0);
  }, 300_000);

  it('@font-face 只剩 JetBrains Mono 那几条，字体总量没涨回来', () => {
    const result = buildPlain();
    // 第 40 批起是两份：首屏子集（public/fonts，11.8KB，数字与倍率字符）+
    // 完整 latin（40.4KB，跟着 Markdown 分片的 CSS，进文章页才下载）。
    // 引回中文 webfont 是 208 条、25 个文件起步，任何一条绕法都顶不住这个数。
    expect(result.fontFaces, `@font-face 条数超出预期：${result.fontFaces}`).toBeLessThanOrEqual(8);
    // 两份都是落盘文件；子集要是被 Vite 内联成 data URI，就说明有人把它挪进 CSS 了，
    // public/fonts 的缓存策略（3600s）会退化成跟着 CSS 走。
    expect(result.inlinedFonts, `内联字体数：${result.inlinedFonts}`).toBe(0);
    expect(result.fonts, `产物里的字体文件数超出预期：${result.fonts}`).toBeLessThanOrEqual(8);
    // 实测 52,240（子集 11,836 + latin 40,404）。上限 65K：把完整版搬回首屏（+40K）
    // 或者引回任何一个语种子集都会越线；正常加字体（再子集一个几 KB 的）不会。
    expect(result.fontBytes, `字体总量回潮：${result.fontBytes}`).toBeLessThan(65_000);
  }, 300_000);

  it('CSS 停在几十 KB', () => {
    const result = buildPlain();
    // 实测 60,982 字节（第 40 批把 JetBrains Mono 的 @font-face 从 fontsource 的
    // index.css 换成自管子集后降了 4K；再早从 272,082 降下来是去中文 webfont）。
    // 120K 这条线既容得下正常的样式增长，又放不过字体回潮——@font-face 一多，
    // cssBytes 与 fontFaces 会一起红，两边互相印证。
    // 注意这里量的是**未压缩**的 CSS 文本，gzip 后 13.4KB。没有下界：将来按路由
    // 拆 CSS（懒页面样式各自成片）会让这个数变小，那是收益不是回潮。
    expect(result.cssBytes, `CSS 体积回潮：${result.cssBytes}`).toBeGreaterThan(0);
    expect(result.cssBytes, `CSS 体积回潮：${result.cssBytes}`).toBeLessThan(120_000);
  }, 300_000);
});
