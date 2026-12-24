import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 横幅插画资产守卫。
 *
 * 第 42 批起横幅走 <picture> 双格式：浏览器支持 AVIF 时请求 `.webp` 同名的
 * `.avif`——**source 404 时浏览器不会回退 img**（实测），横幅空白、首图 onLoad
 * 不触发，运行时虽有 onError 降级，但那是兜底不是 excuse。这条守卫让
 * 「加横幅忘了生成 AVIF」在构建时就红，而不是线上出现一次空横幅。
 */
describe('横幅插画资产', () => {
  it('每个 .webp 横幅都有同名 .avif', () => {
    const dir = join(process.cwd(), 'public/banners');
    // whale-avatar.webp 是第 41 批的专用小头像，不是横幅，没有也不需要 AVIF 版。
    const webps = readdirSync(dir).filter((f) => f.endsWith('.webp') && f !== 'whale-avatar.webp');
    expect(webps.length, '横幅目录里没有 webp').toBeGreaterThan(0);
    const missing = webps.filter((f) => !existsSync(join(dir, f.replace('.webp', '.avif'))));
    expect(missing, `缺 AVIF 版本：${missing.join(', ')}`).toEqual([]);
  });

  it('seed 里的横幅路径都以 .webp 结尾（派生逻辑的前提）', () => {
    const src = readFileSync(join(process.cwd(), '../server/src/seed.ts'), 'utf8');
    const images = [...src.matchAll(/image: '([^']+)'/g)].map((m) => m[1]);
    expect(images.length).toBeGreaterThan(0);
    const nonWebp = images.filter((u) => !u.endsWith('.webp'));
    expect(nonWebp, `派生逻辑只认 .webp，这些横幅路径不符合：${nonWebp.join(', ')}`).toEqual([]);
  });
});
