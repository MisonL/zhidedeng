import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { Banner } from '@zhidedeng/shared';
import { useCarousel } from '../hooks';
import { useCatalog } from '../state';
import Icon from './Icon';
import { VendorIcon } from './visuals';

export default function BannerCarousel({ banners }: { banners: Banner[] }) {
  const { index, goTo, next, prev, hoverProps } = useCarousel(banners.length, 5000);
  const { data: catalog } = useCatalog();

  // 三张插画共 279,270 字节，首屏只显示第一张，所以只有「正在看的那张」和已经补
  // 过的张挂 src：首屏少两个请求、少 203KB（pedal 91,816 + compass 111,148）。
  // 剩下的等两个信号补齐——首张图 onLoad（说明带宽真有空）或主线程空闲（带 3s
  // 上限），谁先到算谁；点箭头/圆点、键盘聚焦也会立刻补。
  // 「正在看的一定做 src」是下面 `(active || loaded.has(slide))` 直接保证的，不依赖
  // 任何时序：隐藏标签页里 requestIdleCallback 与 setTimeout 会被冻结或强节流，而
  // 自动播放的 setInterval 还在推进 index，只靠空闲就会切到一张没有插画的横幅。
  const [loaded, setLoaded] = useState<ReadonlySet<number>>(() => new Set([0]));
  const total = banners.length;
  // 长度放进 ref：effect 只在挂载时排一次期，不会因为父组件每次渲染给一个新数组
  // 就把 3s 计时器清零重排（那样预加载能被无限推后，正是要防的事）。
  const totalRef = useRef(total);
  totalRef.current = total;
  const loadAll = () => setLoaded(prev => {
    const size = totalRef.current;
    if (prev.size === size) return prev;
    const next = new Set<number>(prev);
    for (let slide = 0; slide < size; slide++) next.add(slide);
    return next;
  });
  useEffect(() => {
    if (typeof window.requestIdleCallback !== 'function') {
      // Safari/iOS WKWebView（含微信、钉钉、飞书的 iOS 内置浏览器）至今没有
      // requestIdleCallback，这条是它们的主路径，不是边角。
      const timer = window.setTimeout(loadAll, 1500);
      return () => window.clearTimeout(timer);
    }
    const handle = window.requestIdleCallback(loadAll, { timeout: 3000 });
    return () => window.cancelIdleCallback?.(handle);
  }, []);

  return (
    <section className="banner" aria-label="首页推荐" {...hoverProps} onPointerDown={loadAll} onFocusCapture={loadAll}>
      {banners.map((banner, slide) => {
        const active = slide === index;
        const vendor = catalog?.vendors.find((item) => `${banner.title} ${banner.description}`.includes(item.name));
        return (
          <div key={banner.id} className={`banner-slide art-${banner.id}${active ? ' is-active' : ''}`} aria-hidden={!active} inert={!active}>
            {(active || loaded.has(slide)) && <img className="banner-image" src={banner.image} alt="" onLoad={loadAll} />}
            <div className="banner-copy">
              {vendor && (
                <span className="banner-vendor">
                  <VendorIcon iconKey={vendor.iconKey} size={26} />{vendor.name}
                </span>
              )}
              <h2 className="banner-title">{banner.title}</h2>
              <p className="banner-desc">{banner.description}</p>
              <span className="banner-pill">{banner.href.startsWith('/stations') ? '中转站导购' : '精选好文'}</span>
              <Link className="banner-cta" to={banner.href}>立即查看<Icon name="right" size={18} /></Link>
            </div>
          </div>
        );
      })}
      <button type="button" className="banner-arrow banner-prev" aria-label="上一张" onClick={prev}><Icon name="left" size={20} /></button>
      <button type="button" className="banner-arrow banner-next" aria-label="下一张" onClick={next}><Icon name="right" size={20} /></button>
      <div className="banner-dots">
        {banners.map((banner, slide) => (
          <button
            key={banner.id} type="button" className="banner-dot" aria-label={`第 ${slide + 1} 张`}
            aria-current={slide === index} onClick={() => goTo(slide)}
          />
        ))}
      </div>
    </section>
  );
}
