import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * pages/<Page>.css 的类归属守卫。
 *
 * 拆分规则（scripts/split-pages-css.py）：只被一个页面用的规则才拆到该页。
 * 判定口径是规则的**首个类**（`.danger-zone .hint` 按 danger-zone 算）：
 * 它是这条规则作用对象的前缀，其他页面的 tsx 里出现同名的首类，就说明这条
 * 规则的样式会被别的页面命中——第 41 批把 .page-sub a 错拆进 Me.css、把
 * 独立的 .page-title 媒体查询带进 NotFound.css，都是这条要抓的形态。
 *
 * 组件的样式（如 .markdown）由组件自己 import 自己的 CSS（Markdown.css），
 * 不在 pages/ 目录里，不受这条管。
 */
describe('pages/<Page>.css 类归属', () => {
  const pagesDir = join(process.cwd(), 'src/styles/pages');
  const pageFiles = readdirSync(pagesDir).filter((f) => f.endsWith('.css'));
  const pageSources = new Map(
    readdirSync(join(process.cwd(), 'src/pages'))
      .filter((f) => f.endsWith('.tsx'))
      .map((f) => [f, readFileSync(join(process.cwd(), 'src/pages', f), 'utf8')]),
  );

  /** 一条规则的头部（{ 之前），返回首个类名。@media 外壳块已被逐条展开，不会出现。 */
  const firstClass = (ruleHead: string): string | null => {
    const m = /\.([a-zA-Z][\w-]*)/.exec(ruleHead);
    return m ? m[1] : null;
  };

  it.each(pageFiles.map((f) => [f]))('%s 的规则首类不出现在其他页面', (file) => {
    const css = readFileSync(join(pagesDir, file), 'utf8');
    const heads = css.split('{').slice(0, -1).map((s) => s.split('\n').pop()!.trim());
    const firsts = [...new Set(heads.map(firstClass).filter(Boolean))] as string[];
    expect(firsts.length, `${file} 里找不到类`).toBeGreaterThan(0);

    const host = file.replace('.css', '');
    const offenders: string[] = [];
    for (const cls of firsts) {
      for (const [f, src] of pageSources) {
        if (f === `${host}.tsx`) continue;
        if (new RegExp(`\\b${cls}\\b`).test(src)) offenders.push(`${cls} 也出现在 ${f}`);
      }
    }
    expect(offenders, `${file} 有被别的页面命中的规则（应挪回 pages.css 或组件 CSS）`).toEqual([]);
  });
});
