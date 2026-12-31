import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 首屏字体子集的字符覆盖守卫。
 *
 * 子集是按「当前首屏渲染点」枚举出来的（fonts.css 头注释里有清单），以后新增
 * 首屏组件用到别的字母会静默回退系统等宽——体积守卫抓不到，只能按字符表钉住。
 * 这里核对两件事：子集文件存在且 @font-face / --font-num 指向一致；注释里声明的
 * 字符集覆盖每个首屏渲染点用到的字符。它不解析 woff2 的真实 cmap（测试环境没有
 * fontTools），所以是「注释清单 vs 渲染点」的一致性——重新生成子集时那份 --text
 * 才是权威来源，改渲染点要同步注释、注释要同步 --text，见 fonts.css 头注释。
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

  it('注释里声明的字符集覆盖每个首屏渲染点用到的字符', () => {
    // 声明清单：fonts.css 头注释「子集字符集：…」那一行，截到全角括号前
    // （括号里是给渲染点的说明，含 TOP 等字母，不能算进清单，否则删了清单里的
    // O P T 也能被括号里的字蒙过去）。
    const line = /子集字符集：([^\n]+)/.exec(css)?.[1] ?? '';
    expect(line, 'fonts.css 头注释里没有字符集清单').toBeTruthy();
    const declaredRaw = line.split('（')[0];
    // 按空白切成 token 再解析：注释本身用空格分隔字符，所以不能把整行当字符串
    // 直接 includes——那样分隔用的空白会让「空格」永远蒙混过关。每个 token 要么
    // 是区间（0-9、a-z）、要么是中文「空格」（还原成真空格）、要么是单/多字符。
    const declared = new Set<string>();
    for (const token of declaredRaw.trim().split(/\s+/)) {
      if (token === '空格') { declared.add(' '); continue; }
      const range = /^([0-9a-z])-([0-9a-z])$/i.exec(token);
      if (range) {
        for (let c = range[1].charCodeAt(0); c <= range[2].charCodeAt(0); c++) {
          declared.add(String.fromCharCode(c));
        }
        continue;
      }
      for (const ch of token) declared.add(ch);
    }
    // 渲染点保留空白：空格是子集里真实需要的字符（cover-meter 的 `首 token 420 ms`）。
    const renderPoints: ReadonlyArray<readonly [string, string]> = [
      ['日期 en-CA', '2026-11-03'],
      ['倍率', '0.46x'],
      ['可用率', '98.1%'],
      ['首 token 延迟', 'token 420 ms'],
      ['排行榜徽章', 'TOP 1'],
    ];
    for (const [name, text] of renderPoints) {
      const missing = [...new Set(text)].filter((ch) => !declared.has(ch));
      expect(missing, `${name} 用到的字符不在注释清单里：${missing.join('')}`).toEqual([]);
    }
  });
});
