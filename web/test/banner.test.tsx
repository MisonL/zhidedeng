import { useState } from 'react';
import { act, fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import BannerCarousel from '../src/components/BannerCarousel';
import { banners } from './fixtures';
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

  it('文字由 HTML 叠加，图片靠右裁切并链接到目标', () => {
    stubApi();
    renderWithProviders(<BannerCarousel banners={banners} />);
    expect(screen.getByRole('link', { name: /立即查看/ })).toHaveAttribute('href', '/reviews');
    expect(document.querySelector('img[src="/banners/whale.webp"]')).toHaveClass('banner-image');
  });

  it('首屏只加载第一张插画，其余等空闲再补', () => {
    // 三张插画共 278KB，首屏只显示第一张。这里显式把 requestIdleCallback 定为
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
    expect(options?.timeout).toBe(3000);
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
    // 后台标签页会把 requestIdleCallback/setTimeout 冻结掉，而自动播放的
    // setInterval 还在推进 index：只靠空闲就会切到一张没有插画的横幅。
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
});
