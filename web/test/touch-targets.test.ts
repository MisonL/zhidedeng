import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 触屏点击区域守卫。
 *
 * 手机实测（390x844、pointer:coarse）：头部「登录」命中盒只有 28x22，而它是未登录
 * 访客唯一的前进按钮；热词最窄的「API」20x33；搜索框 36 高。项目自己的移动端规范
 * 写的是触控目标 44x44（WCAG 2.5.8 的 24x24 有间距例外，那几个位置勉强算合规，
 * 但别拿例外当达标）。base.css 里原本那组 @media (pointer: coarse) 只覆盖了正文区
 * 的小按钮（投票/收藏/标签），头部这三处一直漏着。
 *
 * 守的是三件事：小控件有 44 的点击区域；热词宽度靠 padding 配等值负 margin（位置不动）；
 * 热词不许用伪元素扩边（它离下面的粘性导航只有 2px，往下扩会盖住「首页/模型/社区」的
 * 顶边，点导航变成点热词）。
 *
 * 为什么是读 CSS 源文件而不是量计算样式：jsdom 不解析 `@media (pointer: coarse)`，
 * 拿不到算好的盒高，仓库也没有 Playwright/真浏览器那一层。所以这条只能算「规则还在不在、
 * 写法对不对」的守卫，删掉规则会红；具体像素是否真到 44 靠浏览器实测（见 docs/spec.md
 * 与提交记录）。也正因为它解析的是文本，下面刻意写成阈值与配对判断，不做精确值比对——
 * 有人把 8px 调成 10px（更好）不该把用例弄红。
 */
describe('触屏点击区域', () => {
  const stylesDir = join(process.cwd(), 'src/styles');
  const css = ['base.css', 'chrome.css']
    .map((file) => readFileSync(join(stylesDir, file), 'utf8'))
    .join('\n');

  // 注释要先摘掉：规则前面的说明块会被当成选择器的一部分（`/* … */ .hot-searches a`），
  // 那样按选择器匹配就永远匹配不上，守卫形同不存在。
  // media 头允许 `(pointer: coarse)` 与其它条件复合（`(pointer: coarse) and (hover: none)`），
  // 闭合花括号允许缩进。
  const coarse = [...css.matchAll(/@media\s*\([^{)]*pointer:\s*coarse[^{)]*\)[^{]*\{([\s\S]*?)\n\s*\}/g)]
    .map((match) => (match[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, ''))
    .join('\n');
  const rules = [...coarse.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: (match[1] ?? '').split(',').map((selector) => selector.trim()).filter(Boolean),
    body: match[2] ?? '',
  }));

  const ruleFor = (selector: string) =>
    rules.filter((rule) => rule.selectors.includes(selector));
  const px = (body: string, property: string) => {
    const match = new RegExp(`(?:^|[;\\s])${property}:\\s*(-?[\\d.]+)px`).exec(body);
    return match ? Number(match[1]) : null;
  };
  /** 盒高真的到了 44：只认 min-height/height/min-block-size，别把 max-height、
   *  line-height 这种「不产生点击盒」的属性算成达标。 */
  const sized = (selector: string) =>
    ruleFor(selector).some((rule) =>
      /(?:^|[;{\s])(?:min-height|min-block-size|height):\s*(?:(?:4[4-9]|[5-9]\d)px|(?:2\.[7-9]|[3-9](?:\.\d+)?)rem)/.test(rule.body));

  it('粗指针下小控件的点击区域至少 44px', () => {
    const stretch = (body: string) => {
      // `inset: -11px -8px` 与 `inset: -11px -8px -11px -8px` 两种写法都认。
      const match = /inset:\s*(-?[\d.]+)px\s*(-?[\d.]+)px(?:\s*(-?[\d.]+)px\s*(-?[\d.]+)px)?/.exec(body);
      if (!match) return false;
      const vertical = -Number(match[1]);
      const horizontal = -Number(match[2]);
      return vertical >= 11 && horizontal >= 8;
    };
    const registry = [
      '.meta-btn', '.btn-small', '.text-btn', '.text-toggle', '.tab', '.chip', 'a.tag',
      '.hot-searches a', '.search-form',
    ];
    const missing = registry.filter((selector) => !sized(selector));
    expect(missing, '这些控件在粗指针下没有 44px 的点击区域').toEqual([]);
    expect(rules.some((rule) => rule.selectors.includes('.nav-auth .nav-link::after') && stretch(rule.body)),
      '登录/注册没有用伪元素把命中区扩到 44（纵向要 >=11px、横向 >=8px）').toBe(true);
  });

  it('热词宽度靠 padding 配等值负 margin，位置不动', () => {
    const chip = ruleFor('.hot-searches a');
    expect(chip.length, '粗指针块里没有 .hot-searches a').toBeGreaterThan(0);
    const paired = chip.some((rule) => {
      const padding = px(rule.body, 'padding-inline');
      const margin = px(rule.body, 'margin-inline');
      return padding !== null && padding >= 8 && margin === -padding;
    });
    expect(paired, '.hot-searches a 的 padding-inline 没有配等值负 margin-inline').toBe(true);
  });

  it('热词不许用伪元素扩边（会盖住粘性导航的顶边）', () => {
    const offenders = rules
      .flatMap((rule) => rule.selectors)
      .filter((selector) => /^\.hot-searches(\s[^{}]*)?::(before|after)$/.test(selector));
    expect(offenders, '热词又冒出伪元素扩边了').toEqual([]);
  });

  it('守卫里列的类在组件代码里真的在用，不是守着一堆死选择器', () => {
    // 只扫 ts/tsx：CSS 本身写着这些类名，连样式一起扫的话这条永远为真。
    const sources = readdirSync(join(process.cwd(), 'src'), { recursive: true })
      .filter((file): file is string => typeof file === 'string' && /\.(tsx?|jsx?)$/.test(file))
      .map((file) => readFileSync(join(process.cwd(), 'src', file), 'utf8'))
      .join('\n');
    for (const cls of ['nav-auth', 'hot-searches', 'search-form', 'meta-btn', 'btn-small', 'chip']) {
      expect(sources, `组件代码里找不到 .${cls}`).toContain(cls);
    }
  });
});
