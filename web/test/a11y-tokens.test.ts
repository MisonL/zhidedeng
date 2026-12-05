import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 颜色 token 的对比度守卫。
 *
 * 为什么要有：品牌红原来是 #e62828，与纯白只有 4.46:1——差 0.04 不到 WCAG AA
 * 的 4.5，肉眼完全看不出，但正文、tab、报价里的红字全都因此不达标（axe 实测
 * 21 处节点）。这类问题改一次 token 就可能复发，而且没人会手工去算，所以把
 * 关键组合的比值钉死在测试里。
 */
const root = join(import.meta.dirname, '..');
const base = readFileSync(join(root, 'src/styles/base.css'), 'utf8');
const pages = readFileSync(join(root, 'src/styles/pages.css'), 'utf8');

function token(css: string, name: string): string {
  // 允许 #666 这种三位简写，展开成六位再算。
  const match = new RegExp(`--${name}:\\s*#([0-9a-f]{3}|[0-9a-f]{6})\\b`, 'i').exec(css);
  if (!match) throw new Error(`找不到 token --${name}`);
  const digits = match[1]!;
  return '#' + (digits.length === 3 ? [...digits].map((c) => c + c).join('') : digits);
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const channel = parseInt(hex.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** 两个颜色的对比度（1:1 ~ 21:1）。 */
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x! + 0.05) / (y! + 0.05);
}

const WHITE = '#ffffff';

describe('颜色 token 满足 WCAG AA（正文 4.5:1）', () => {
  it('品牌红：红字压白底、白字压红底都达标', () => {
    const red = token(base, 'red');
    expect(contrast(red, WHITE)).toBeGreaterThanOrEqual(4.5);
    // 主按钮是白字压在红底上，方向反过来同样要算。
    expect(contrast(WHITE, red)).toBeGreaterThanOrEqual(4.5);
  });

  it('次要文字（hint、举报/删除/回复入口）达标', () => {
    expect(contrast(token(base, 'text-3'), WHITE)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token(base, 'text-2'), WHITE)).toBeGreaterThanOrEqual(4.5);
  });

  it('按钮渐变的浅端也够深：白字要落在两端的较小值上', () => {
    const gradient = /--red-gradient-text:\s*linear-gradient\([^)]*\)/.exec(base)?.[0] ?? '';
    const stops = [...gradient.matchAll(/#[0-9a-f]{6}/gi)].map((m) => m[0]);
    expect(stops.length).toBeGreaterThanOrEqual(2);
    for (const stop of stops) expect(contrast(WHITE, stop)).toBeGreaterThanOrEqual(4.5);
  });

  it('接口方法徽章（PUT/POST/GET…）上的白字达标', () => {
    for (const rule of pages.matchAll(/\.method-\w+\s*\{[^}]*background:\s*(#[0-9a-f]{6})/gi)) {
      expect(contrast(WHITE, rule[1]!)).toBeGreaterThanOrEqual(4.5);
    }
    // 至少检查到 PUT（原来 #d9722b 只有 3.29:1，是真实漏网的一处）。
    expect(pages).toMatch(/\.method-put\s*\{[^}]*#ad5a1a/i);
  });
});
