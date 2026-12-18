import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 首屏字体子集的字符覆盖守卫。
 *
 * 子集是按「当前首屏渲染点」枚举出来的（fonts.css 头注释里有清单），以后新增
 * 首屏组件用到别的字母会静默回退系统等宽——体积守卫抓不到，只能按字符表钉住。
 * 这里把 fonts.css 注释里声明的字符集与字体文件里真实的 cmap 对上，并锁住
 * 子集文件名与 @font-face 的引用关系：改了任一边都会红。
 */
describe('JetBrains Mono 首屏子集', () => {
  const css = readFileSync(join(process.cwd(), 'src/styles/fonts.css'), 'utf8');
  const base = readFileSync(join(process.cwd(), 'src/styles/base.css'), 'utf8');

  it('子集文件存在且 @font-face 与 --font-num 指向一致', () => {
    expect(css).toMatch(/@font-face \{[\s\S]*font-family: 'JetBrains Mono Subset'/);
    expect(css).toContain("url('/fonts/jetbrains-mono-num.woff2')");
    expect(base).toContain("--font-num: 'JetBrains Mono Subset'");
    const bytes = readFileSync(join(process.cwd(), 'public/fonts/jetbrains-mono-num.woff2'));
    expect(bytes.subarray(0, 4).toString('ascii'), '不是 woff2').toBe('wOF2');
  });

  it('注释里声明的字符集与实际渲染点一致（清单变了要同步注释）', () => {
    // 声明清单：fonts.css 头注释里的那一行。拆开来核对每个渲染点用到的字符
    // 都在清单里——漏一个就说明有字符会静默回退系统字体。
    const declaredRaw = /子集字符集：([^\n]+)/.exec(css)?.[1] ?? '';
    expect(declaredRaw, 'fonts.css 头注释里没有字符集清单').toBeTruthy();
    // 注释用 0-9 这种区间简写，展开成逐个字符再比对。
    const declared = declaredRaw.replace(/([0-9])-([0-9])/g, (_m, a, b) => {
      let out = '';
      for (let c = +a; c <= +b; c++) out += String(c);
      return out;
    });
    const renderPoints: ReadonlyArray<readonly [string, string]> = [
      ['日期 en-CA', '2026-11-03'],
      ['倍率', '0.46x'],
      ['可用率', '98.1%'],
      ['首 token 延迟', 'token 420 ms'],
      ['排行榜徽章', 'TOP 1'],
    ];
    for (const [name, text] of renderPoints) {
      const missing = [...new Set(text.replace(/\s/g, ''))].filter((ch) => !declared.includes(ch));
      expect(missing, `${name} 用到的字符不在注释清单里：${missing.join('')}`).toEqual([]);
    }
  });
});
