import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import BannerCarousel from '../src/components/BannerCarousel';
import { banners } from './fixtures';
import { Providers } from '../src/state';
import { renderWithProviders, stubApi } from './helpers';

const heading = (name: string) => screen.queryByRole('heading', { name });

describe('Banner 轮播', () => {
  it('左右箭头循环切换，圆点直达', () => {
    stubApi();
    renderWithProviders(<BannerCarousel banners={banners} />);
    expect(heading('鲸鱼新版评测')).toBeInTheDocument();
    expect(heading('蹬车省钱指南')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '下一张' }));
    expect(heading('蹬车省钱指南')).toBeInTheDocument();
    expect(heading('鲸鱼新版评测')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '上一张' }));
    fireEvent.click(screen.getByRole('button', { name: '上一张' }));
    expect(heading('罗盘选站手册')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '第 1 张' }));
    expect(heading('鲸鱼新版评测')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '第 1 张' })).toHaveAttribute('aria-current', 'true');
  });

  it('自动播放，悬停暂停，移开继续', () => {
    vi.useFakeTimers();
    stubApi();
    renderWithProviders(<BannerCarousel banners={banners} />);

    act(() => { vi.advanceTimersByTime(5000); });
    expect(heading('蹬车省钱指南')).toBeInTheDocument();

    const region = screen.getByRole('region', { name: '首页推荐' });
    fireEvent.mouseEnter(region);
    act(() => { vi.advanceTimersByTime(20000); });
    expect(heading('蹬车省钱指南')).toBeInTheDocument();

    fireEvent.mouseLeave(region);
    act(() => { vi.advanceTimersByTime(5000); });
    expect(heading('罗盘选站手册')).toBeInTheDocument();
  });

  it('用户偏好减少动效时不自动播放', () => {
    vi.useFakeTimers();
    stubApi();
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query }));
    renderWithProviders(<BannerCarousel banners={banners} />);
    act(() => { vi.advanceTimersByTime(20000); });
    expect(heading('鲸鱼新版评测')).toBeInTheDocument();
  });

  it('列表变短后基数够但缺索引时也要补齐（覆盖判据而非基数）', () => {
    // 构造 loaded={0,2}（size 2）但 total 变成 2 且需要索引 1 的状态：
    // 旧判据 prev.size >= total 会误短路，漏预取那张。第 43 批改覆盖判据后必补。
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    stubApi();
    const ui = (list: typeof banners) => (
      <MemoryRouter initialEntries={['/']}><Providers><BannerCarousel banners={list} /></Providers></MemoryRouter>
    );
    const view = render(ui(banners));
    // 直达第 3 张：index 的 effect 只把 2 记进 loaded，跳过 1。
    fireEvent.click(screen.getByRole('button', { name: '第 3 张' }));
    // 列表缩成 2 张（b1、b2）：total=2，loaded={0,2} 基数够但缺 1。
    view.rerender(ui(banners.slice(0, 2)));
    const srcs = () => Array.from(document.querySelectorAll('img.banner-image')).map(el => el.getAttribute('src'));
    expect(srcs()).toEqual(['/banners/whale.webp']);

    fireEvent.pointerDown(screen.getByRole('region', { name: '首页推荐' }));
    expect(srcs()).toEqual(['/banners/whale.webp', '/banners/pedal.webp']);
  });

  it('文字由 HTML 叠加，图片靠右裁切并链接到目标', () => {
    stubApi();
    renderWithProviders(<BannerCarousel banners={banners} />);
    expect(screen.getByRole('link', { name: /立即查看/ })).toHaveAttribute('href', '/reviews');
    expect(document.querySelector('img[src="/banners/whale.webp"]')).toHaveClass('banner-image');
  });

  it('首屏只加载第一张插画，其余等空闲再补', () => {
    // 三张插画共 279,270 字节，首屏只显示第一张。这里显式把 requestIdleCallback 定为
    // 不可用，钉死走 1500ms 兜底那条路——不依赖 jsdom 有没有实现它。
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    stubApi();
    renderWithProviders(<BannerCarousel banners={banners} />);
    const srcs = () => Array.from(document.querySelectorAll('img.banner-image')).map(el => el.getAttribute('src'));
    expect(srcs()).toEqual(['/banners/whale.webp']);

    act(() => { vi.advanceTimersByTime(1500); });
    expect(srcs()).toEqual(['/banners/whale.webp', '/banners/pedal.webp', '/banners/compass.webp']);
  });

  it('浏览器支持时排到空闲回调，并给了不晚于轮播的时间上限', () => {
    // 空闲回调本身可能一直等不到空闲，所以必须带 timeout；3000ms 早于自动播放
    // 的 5000ms，保证轮到第二张时插画已经在路上了。
    let callback: (() => void) | null = null;
    let options: { timeout?: number } | undefined;
    const cancelled: number[] = [];
    vi.stubGlobal('requestIdleCallback', (fn: () => void, opts?: { timeout?: number }) => {
      callback = fn;
      options = opts;
      return 1;
    });
    vi.stubGlobal('cancelIdleCallback', (handle: number) => { cancelled.push(handle); });
    stubApi();
    const { unmount } = renderWithProviders(<BannerCarousel banners={banners} />);

    expect(callback, '没有排 requestIdleCallback，兜底路径被当成了主路径').not.toBeNull();
    // 钉的是「上限早于自动播放的 5000ms」这个不变量，不是 3000 这个数。
    expect(options?.timeout ?? 0).toBeGreaterThan(0);
    expect(options?.timeout ?? 0).toBeLessThan(5000);
    expect(document.querySelectorAll('img.banner-image')).toHaveLength(1);

    act(() => { callback?.(); });
    expect(document.querySelectorAll('img.banner-image')).toHaveLength(3);
    // 句柄必须回收：卸载后再跑回调就是给已卸载的组件 setState。
    unmount();
    expect(cancelled).toEqual([1]);
  });

  it('横幅列表变了也不重排空闲回调，否则预加载能被无限推后', () => {
    let scheduled = 0;
    vi.stubGlobal('requestIdleCallback', () => { scheduled += 1; return scheduled; });
    vi.stubGlobal('cancelIdleCallback', () => {});
    stubApi();
    // 父组件每次渲染都给一个新数组（引用变了、内容没变）是常态。effect 不能因此
    // 取消再重排：3s 计时器会被清零，忙页面上预加载永远轮不到。
    let bump: (() => void) | null = null;
    function Parent() {
      const [, setTick] = useState(0);
      bump = () => setTick(tick => tick + 1);
      return <BannerCarousel banners={[...banners]} />;
    }
    renderWithProviders(<Parent />);
    expect(scheduled).toBe(1);

    act(() => { bump?.(); });
    act(() => { bump?.(); });
    expect(scheduled, 'banners 引用一变就重排，预加载能被无限推后').toBe(1);
  });

  it('切到哪张就一定有那张的插画，不靠空闲回调兜时序', () => {
    // 一次普通点击既不触发 pointerdown 也不触发 focus，等于「index 变了但四个补齐
    // 信号一个都没来」——和自动播放对 index 做的事一样。切过去的那张必须已经在
    // DOM 里，否则隐藏标签页（空闲回调被冻结）就会停在一张没有插画的横幅上。
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    stubApi();
    renderWithProviders(<BannerCarousel banners={banners} />);
    expect(document.querySelectorAll('img.banner-image')).toHaveLength(1);

    // 用键盘 Enter 点箭头：不触发 pointerdown，也没到 1500ms 兜底。
    fireEvent.click(screen.getByRole('button', { name: '下一张' }));
    const srcs = Array.from(document.querySelectorAll('img.banner-image')).map(el => el.getAttribute('src'));
    expect(srcs).toEqual(['/banners/whale.webp', '/banners/pedal.webp']);
  });

  it('首张插画下载完就开始补剩下的，不等定时器', () => {
    // onLoad 是「带宽确实空出来了」的直接信号，比猜 1500ms/3s 准。
    stubApi();
    renderWithProviders(<BannerCarousel banners={banners} />);
    const first = document.querySelector('img.banner-image') as HTMLImageElement;
    expect(document.querySelectorAll('img.banner-image')).toHaveLength(1);

    fireEvent.load(first);
    expect(document.querySelectorAll('img.banner-image')).toHaveLength(3);
  });

  it('按住轮播时立刻补齐剩下的插画，不等空闲回调', () => {
    stubApi();
    renderWithProviders(<BannerCarousel banners={banners} />);
    expect(document.querySelectorAll('img.banner-image')).toHaveLength(1);

    fireEvent.pointerDown(screen.getByRole('button', { name: '下一张' }));
    expect(document.querySelectorAll('img.banner-image')).toHaveLength(3);
  });

  it('看过的插画切走也不卸载，别把在途请求丢掉', () => {
    // 补齐信号还一个都没到（不到 1500ms、没 pointerdown）就连点两次：第 1 张既不
    // active 也没进 loaded 时会被卸载，浏览器把在途请求丢掉，回头再切回去要从零
    // 重下 92KB——和这批「省字节」的目的正好相反。
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    stubApi();
    renderWithProviders(<BannerCarousel banners={banners} />);
    fireEvent.click(screen.getByRole('button', { name: '下一张' }));
    fireEvent.click(screen.getByRole('button', { name: '下一张' }));

    const srcs = Array.from(document.querySelectorAll('img.banner-image')).map(el => el.getAttribute('src'));
    expect(srcs).toEqual(['/banners/whale.webp', '/banners/pedal.webp', '/banners/compass.webp']);
  });
});

describe('横幅 Ken Burns 缓推', () => {
  // 首张的 is-active 与挂载同时发生，transition 没有「上一值」可过渡——缓推必须用
  // CSS animation 才在首张上成立（第 43 批）。这条断言的是 home.css 的结构：
  // 有人把 animation 改回 transform transition，首张缓推就又没了（jsdom 测不了
  // 动画播放，只能钉样式写法）。
  const css = readFileSync(join(process.cwd(), 'src/styles/home.css'), 'utf8');

  it('激活张用 animation 缓推，退场由基础 transition 兜底', () => {
    // 激活：animation 接管 transform（首张也能缓推，不依赖「上一值」）。
    expect(css).toMatch(/\.banner-slide\.is-active \.banner-image \{[^}]*animation: kenburns/);
    expect(css).toMatch(/@keyframes kenburns \{ from \{ transform: scale\(1\.04\); \} to \{ transform: scale\(1\); \} \}/);
    // 退场：撤掉 is-active 后 animation 消失，靠 .banner-image 基础的 transform
    // transition 平滑回到 scale(1)，不会从途中值瞬间跳回（第 43 批复审补）。
    expect(css).toMatch(/\.banner-image \{[\s\S]*?transform: scale\(1\); transition: transform/);
  });
});
