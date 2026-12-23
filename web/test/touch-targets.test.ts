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
 * 这条守卫锁两件事：
 * 1. 头部与正文区的小控件在粗指针下都有 >=44 的点击区域（min-height 或 ::after 扩边）；
 * 2. 热词不能用 ::after 扩边——它离下面的粘性导航只有 2px，往下扩 10px 会盖住
 *    「首页/模型/社区」的顶边，点导航变成点热词。热词走真实行高。
 */
describe('触屏点击区域', () => {
  const stylesDir = join(process.cwd(), 'src/styles');
  const css = ['base.css', 'chrome.css']
    .map((file) => readFileSync(join(stylesDir, file), 'utf8'))
    .join('\n');
  // 先把注释摘掉：规则前面的说明块会被当成选择器的一部分（`/* … */ .hot-searches a`），
  // 那样按选择器精确匹配就永远匹配不上，守卫形同不存在。
  const coarse = [...css.matchAll(/@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/g)]
    .map((match) => (match[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, ''))
    .join('\n');
  const rules = [...coarse.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: (match[1] ?? '').split(',').map((selector) => selector.trim()).filter(Boolean),
    body: match[2] ?? '',
  }));

  const ruleFor = (selector: string) =>
    rules.filter((rule) => rule.selectors.includes(selector));
  const sized = (selector: string) =>
    ruleFor(selector).some((rule) => /(?:min-height|height):\s*(?:4[4-9]|[5-9]\d)px/.test(rule.body));

  it('粗指针下小控件的点击区域至少 44px', () => {
    const registry = [
      '.meta-btn', '.btn-small', '.text-btn', '.text-toggle', '.tab', '.chip', 'a.tag',
      '.nav-auth .nav-link::after', '.hot-searches a', '.search-form',
    ];
    const missing = registry.filter((selector) => {
      if (selector === '.nav-auth .nav-link::after') {
        return !ruleFor(selector).some((rule) => /inset:\s*-11px\s+-8px/.test(rule.body));
      }
      return !sized(selector);
    });
    expect(missing, '这些控件在粗指针下没有 44px 的点击区域').toEqual([]);
  });

  it('热词靠 padding 吃满列间距，而不是叠一个 ::after 盖住邻居', () => {
    const chip = ruleFor('.hot-searches a');
    expect(chip.length, '粗指针块里没有 .hot-searches a').toBeGreaterThan(0);
    // min-height 给高度，padding-inline + 等值负 margin 给宽度（位置不动）。
    expect(chip.some((rule) => /padding-inline:\s*8px/.test(rule.body) && /margin-inline:\s*-8px/.test(rule.body)),
      '.hot-searches a 缺少 padding-inline/margin-inline 配对').toBe(true);
  });

  it('热词不用 ::after 往下扩边（会盖住粘性导航的顶边）', () => {
    expect(ruleFor('.hot-searches a::after')).toEqual([]);
  });

  it('守卫里列的类在源码里真的存在，不是守着一堆死选择器', () => {
    const sources = [
      ...readdirSync(join(process.cwd(), 'src'), { recursive: true })
        .filter((file) => typeof file === 'string' && /\.(tsx?|css)$/.test(file))
        .map((file) => readFileSync(join(process.cwd(), 'src', file as string), 'utf8')),
    ].join('\n');
    for (const cls of ['nav-auth', 'hot-searches', 'search-form', 'meta-btn', 'btn-small', 'chip']) {
      expect(sources, `源码里找不到 .${cls}`).toContain(cls);
    }
  });
});
