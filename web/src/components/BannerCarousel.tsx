import { useEffect, useState } from 'react';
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
  // 补齐有四个信号：首张图 onLoad（说明带宽真有空）、主线程空闲（带 3s 上限）、
  // 点箭头/圆点或键盘聚焦、不支持空闲回调时的定时器兜底（Safari 与 iOS 上的微信、
  // 钉钉、飞书 WebView 至今没有 requestIdleCallback，这条是它们的主路径）。
  // 两条渲染保证，都不依赖时序：
  //   1) `active`——index 一变，那张的 img 在同一次 commit 就出现，所以隐藏标签页
  //      里空闲回调被冻结（而自动播放的 setInterval 还在推进）也不会切到空横幅；
  //   2) 下面那个 [index] 的 effect 把它记进 loaded——看过一半就离开的张不会被卸载，
  //      在途请求不会被浏览器丢弃、回头再切回来不用从零重下。
  // 首张的 Ken Burns：is-active 与挂载同时发生，transition 没有「上一值」可过渡，
  // 所以缓推用 CSS animation 实现（见 home.css），首张与后续张行为一致。
  const [loaded, setLoaded] = useState<ReadonlySet<number>>(() => new Set<number>());
  // AVIF 加载失败（有 .webp 却没生成同名 .avif——新横幅忘了编码就上线会这样）。
  // <picture> 的 source 404 时浏览器**不会**落回 img（实测），横幅空白且 onLoad 不触发；
  // 按横幅记录失败，降级成纯 img。恢复不需要：重新构建后新页面自然没有这个状态。
  const [avifBroken, setAvifBroken] = useState<ReadonlySet<string>>(() => new Set<string>());
  const total = banners.length;
  const loadAll = () => setLoaded(prev => {
    // 覆盖判据而不是基数判据：`prev.size >= total` 在列表运行期变短后可能靠
    // 旧集合的大基数误短路（size 够但缺当前 total 内的某个索引），漏预取那张。
    if (prev.size >= total && [...Array(total).keys()].every((slide) => prev.has(slide))) return prev;
    const next = new Set<number>(prev);
    for (let slide = 0; slide < total; slide++) next.add(slide);
    return next;
  });
  useEffect(() => {
    setLoaded(prev => (prev.has(index) ? prev : new Set(prev).add(index)));
  }, [index]);
  useEffect(() => {
    if (typeof window.requestIdleCallback !== 'function') {
      const timer = window.setTimeout(loadAll, 1500);
      return () => window.clearTimeout(timer);
    }
    const handle = window.requestIdleCallback(loadAll, { timeout: 3000 });
    return () => window.cancelIdleCallback?.(handle);
    // 只按张数排期：父组件每次渲染给一个新数组是常态，拿数组当依赖会让 3s 计时器
    // 被清零重排，忙页面上预加载能被无限推后。
  }, [total]);

  return (
    <section className="banner" aria-label="首页推荐" {...hoverProps} onPointerDown={loadAll} onFocusCapture={loadAll}>
      {banners.map((banner, slide) => {
        const active = slide === index;
        const vendor = catalog?.vendors.find((item) => `${banner.title} ${banner.description}`.includes(item.name));
        return (
          <div key={banner.id} className={`banner-slide art-${banner.id}${active ? ' is-active' : ''}`} aria-hidden={!active} inert={!active}>
            {(active || loaded.has(slide)) && (
              /* AVIF 比同尺寸 WebP 小 40-45%（第 42 批，279KB → 157KB）。浏览器按 type
               * 挑源：支持 AVIF 的拿 .avif，否则落回 API 给的原图。派生只在明确是
               * .webp 时做（.png/带查询串不盲替），且该横幅的 .avif 404 过一次就永久
               * 降级为纯 img——source 404 浏览器不会自动回退（实测），横幅会空白，
               * onLoad 也不触发，必须 onError 兜底。首图加载完成才补其余两张的逻辑不变。 */
              <picture>
                <source
                  type="image/avif"
                  srcSet={banner.image.endsWith('.webp') && !avifBroken.has(banner.id) ? `${banner.image.slice(0, -5)}.avif` : undefined}
                />
                <img
                  className="banner-image" src={banner.image} alt="" onLoad={loadAll}
                  onError={(event) => {
                    const chosen = new URL(event.currentTarget.currentSrc ?? '', location.href).pathname;
                    if (chosen.endsWith('.avif')) {
                      setAvifBroken((prev) => new Set(prev).add(banner.id));
                      setLoaded((prev) => { const next = new Set(prev); next.delete(slide); return next; });
                    }
                  }}
                />
              </picture>
            )}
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
