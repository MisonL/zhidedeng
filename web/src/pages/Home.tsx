import { Link } from 'react-router';
import { api } from '../api';
import AsyncView, { Skeleton } from '../components/AsyncView';
import BannerCarousel from '../components/BannerCarousel';
import Feed, { FeedSidebar } from '../components/Feed';
import Icon from '../components/Icon';
import RankingBoard from '../components/RankingBoard';
import UserCard from '../components/UserCard';
import { VendorIcon } from '../components/visuals';
import { useAsync } from '../hooks';
import { useCatalog } from '../state';

function VendorNav() {
  const catalog = useCatalog();
  return (
    <nav className="vendor-nav" aria-label="厂商">
      <AsyncView state={catalog} skeleton={<Skeleton rows={8} />}>
        {(data) => (
          <ul className="vendor-list">
            {data.vendors.map((vendor) => (
              <li key={vendor.slug} className="vendor-item">
                <Link className="vendor-link" to={`/models?vendor=${vendor.slug}`}>
                  <VendorIcon iconKey={vendor.iconKey} />
                  <span className="vendor-name">{vendor.name}</span>
                  <Icon name="right" size={14} />
                </Link>
                <div className="vendor-flyout">
                  <p className="vendor-flyout-title">{vendor.name} 模型</p>
                  <ul className="vendor-models">
                    {vendor.models.map((model) => (
                      <li key={model.slug}>
                        <Link to={`/models/${model.slug}`}>
                          <strong>{model.name}</strong>
                          <span>{model.description}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              </li>
            ))}
          </ul>
        )}
      </AsyncView>
    </nav>
  );
}

function BannerSection() {
  const state = useAsync((signal) => api.getBanners(signal), []);
  // 生产模式的新站还没有横幅。这里**不能 return null**：首屏 hero 是三栏网格
  // （厂商 / 横幅 / 用户卡），横幅一格消失会让用户卡从 272px 被拉到 700px，
  // 实测 CLS 0.31（页面肉眼可见地横向跳动）。改成在同一个位置放一块常驻说明，
  // 高度与轮播一致，首屏布局从头到尾不变。
  const empty = state.data !== undefined && state.data.items.length === 0;
  if (empty) {
    return (
      <div className="banner-frame hero-intro">
        <p className="hero-intro-title">这里收录中转站的<em>真实倍率</em></p>
        <p className="hero-intro-body">
          站点、模型、报价都来自用户投稿，审核通过后公开。价格只记相对官方价的倍率，不写绝对价格。
        </p>
        <div className="hero-intro-actions">
          <Link className="btn btn-red btn-small" to="/submit?kind=station">推荐一个站</Link>
          <Link className="btn btn-ghost btn-small" to="/docs">接口文档</Link>
        </div>
      </div>
    );
  }
  return (
    <div className="banner-frame">
      <AsyncView
        state={{ data: state.data?.items, error: state.error, reload: state.reload }}
        skeleton={<div className="banner-placeholder" aria-busy="true"><span className="sr-only">加载中</span></div>}
      >
        {(items) => <BannerCarousel banners={items} />}
      </AsyncView>
    </div>
  );
}

export default function Home() {
  return (
    <>
      <title>什么值得蹬</title>
      <h1 className="sr-only">什么值得蹬：我们的AI中转指南</h1>
      <div className="hero-grid">
        <VendorNav />
        <BannerSection />
        <UserCard />
      </div>
      <RankingBoard />
      <div className="feed-layout">
        <Feed title="值得蹬" />
        <FeedSidebar />
      </div>
    </>
  );
}
