import '../styles/pages/Models.css';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { api } from '../api';
import AsyncView, { Empty, LoadMore, Skeleton } from '../components/AsyncView';
import PostCard from '../components/PostCard';
import { VendorIcon } from '../components/visuals';
import { formatLatency, formatQuotedAt, formatRate, formatRateBasis, formatStatus, formatUptime, sourceLabel } from '../format';
import { useAsync, usePaged } from '../hooks';
import { useCatalog } from '../state';

export function Models() {
  const [params, setParams] = useSearchParams();
  const vendor = params.get('vendor') ?? '';
  const q = params.get('q') ?? '';
  const [draft, setDraft] = useState(q);
  const { data: catalog, vendorBySlug } = useCatalog();
  const paged = usePaged(
    (page, signal) => api.getModels({ vendor, q, page, pageSize: 24 }, signal),
    [vendor, q],
  );

  useEffect(() => setDraft(q), [q]);

  function update(next: { vendor?: string; q?: string }) {
    const merged = { vendor, q, ...next };
    setParams(Object.fromEntries(Object.entries(merged).filter(([, value]) => value)));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    update({ q: draft.trim() });
  }

  return (
    <section className="module page">
      <title>模型库 · 什么值得蹬</title>
      <header className="page-head">
        <h1 className="page-title">模型库</h1>
        <p className="page-sub">按厂商看模型，进详情比较各中转站的相对倍率。想直接看站点？去 <Link to="/stations">中转站库</Link>。</p>
      </header>
      <div className="chip-row" role="group" aria-label="按厂商筛选">
        <button type="button" className="chip" aria-pressed={!vendor} onClick={() => update({ vendor: '' })}>全部</button>
        {/* 厂商目录是另一个请求：它到得比模型列表晚时，这排 chip 会突然从
            0 长到 3 行（390px 宽实测 146px），把下面的列表整体推开——实测
            CLS 0.82。先渲染同样数量的占位 chip 把高度占住。 */}
        {catalog === undefined && Array.from({ length: 12 }, (_, index) => (
          <span key={index} className="chip chip-placeholder" aria-hidden="true" />
        ))}
        {catalog?.vendors.map((item) => (
          <button key={item.slug} type="button" className="chip" aria-pressed={item.slug === vendor} onClick={() => update({ vendor: item.slug })}>
            <VendorIcon iconKey={item.iconKey} size={16} />{item.name}
          </button>
        ))}
      </div>
      <form className="inline-search" onSubmit={submit}>
        <input aria-label="筛选模型" placeholder="按名称筛选模型" value={draft} onChange={(event) => setDraft(event.target.value)} />
        <button type="submit" className="btn btn-ghost">筛选</button>
      </form>
      <AsyncView
        state={paged} isEmpty={(items) => items.length === 0}
        empty={<Empty title="没有符合条件的模型" />}
        skeleton={<Skeleton height={520} />}
      >
        {(items) => (
          <ul className="model-grid">
            {items.map((model) => {
              const owner = vendorBySlug.get(model.vendor);
              return (
                <li key={model.slug}>
                  <Link className="model-card" to={`/models/${model.slug}`}>
                    <span className="model-card-head">
                      {owner && <VendorIcon iconKey={owner.iconKey} size={28} />}
                      <strong>{model.name}</strong>
                    </span>
                    <span className="model-card-desc">{model.description}</span>
                    <span className="tags">{model.tags.map((tag) => <span key={tag} className="tag">{tag}</span>)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </AsyncView>
      <LoadMore paged={paged} />
    </section>
  );
}

export function ModelDetailPage() {
  const { slug = '' } = useParams();
  const state = useAsync((signal) => api.getModel(slug, signal), [slug]);
  const posts = useAsync((signal) => api.getPosts({ model: slug, pageSize: 5 }, signal), [slug]);
  const { vendorBySlug } = useCatalog();

  return (
    <>
      <title>{`${state.data?.name ?? '模型详情'} · 什么值得蹬`}</title>
      <section className="module page">
        <AsyncView state={state} skeleton={<Skeleton height={560} />} missing={{ to: '/models', label: '回模型库' }}>
          {(model) => {
            const owner = vendorBySlug.get(model.vendor);
            return (
              <>
                <header className="page-head detail-head">
                  {owner && <VendorIcon iconKey={owner.iconKey} size={44} />}
                  <div>
                    <h1 className="page-title">{model.name}</h1>
                    <p className="page-sub">{owner?.name} · {model.description}</p>
                    <div className="tags">{model.tags.map((tag) => <span key={tag} className="tag">{tag}</span>)}</div>
                  </div>
                </header>
                <h2 className="section-title">各中转站倍率比价</h2>
                {/* 「数字越小越便宜」只在同一口径内成立。输入按量、输出按量、
                    打包价、综合倍率四种口径下的同一个数字说的不是一回事，
                    原先不标口径就直接排序并高亮最低价，是在替读者下一个
                    它下不了的结论。 */}
                <p className="hint">
                  倍率为相对官方价的系数。<strong>只有同一计价口径之间才能比大小</strong>，
                  不同口径（按输入 / 按输出 / 打包价 / 综合）的数字不可直接比较。
                </p>
                {model.offers.length === 0
                  // 演示站的虚构报价在有真实报价时不参与市场统计（与榜单一致），
                  // 所以这里可能为空——说清楚「为什么空」，别让人以为没加载。
                  ? <Empty title="暂时没有可展示的报价" hint="演示站的虚构报价在有真实报价时不参与对比。" />
                  : (
                    <div className="table-scroll" tabIndex={0} role="region" aria-label="报价明细（可横向滚动）">
                      <table className="data-table">
                        <thead><tr><th>中转站</th><th>倍率</th><th>计价口径</th><th>报价时间</th><th>可用率</th><th>首 token 延迟</th><th>状态</th><th><span className="sr-only">操作</span></th></tr></thead>
                        <tbody>
                          {model.offers.map((offer) => (
                            // 只有和最低价同口径时才高亮：跨口径比出来的「最低」
                            // 是假便宜（按输入 0.3 和综合 0.5 本来就不可比）。
                            <tr key={offer.stationSlug} className={offer.rate === model.offers[0].rate && offer.basis === model.offers[0].basis ? 'is-best' : undefined}>
                              <td>
                                <Link to={`/stations/${offer.stationSlug}`}>{offer.station.name}</Link>{' '}
                                {sourceLabel(offer.station.source) && <span className="tag tag-warn">{sourceLabel(offer.station.source)}</span>}
                              </td>
                              <td className="num rate-cell">{formatRate(offer.rate)}</td>
                              <td>{formatRateBasis(offer.basis)}</td>
                              <td className="num">{formatQuotedAt(offer.quotedAt)}</td>
                              <td className="num">{formatUptime(offer.station.uptime)}</td>
                              <td className="num">{formatLatency(offer.station.firstTokenLatencyMs)}</td>
                              <td>{formatStatus(offer.station.status)}</td>
                              <td><Link className="btn btn-red btn-small" to={`/stations/${offer.stationSlug}`}>去看看</Link></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
              </>
            );
          }}
        </AsyncView>
      </section>
      <section className="module page" aria-label="相关文章">
        <h2 className="section-title">相关文章</h2>
        <AsyncView
          state={{ data: posts.data?.items, error: posts.error, reload: posts.reload }}
          isEmpty={(items) => items.length === 0}
          empty={<Empty title="暂无相关文章" action={{ to: '/submit?kind=review', label: '写一篇评测' }} />}
        >
          {(items) => <div className="card-list">{items.map((post) => <PostCard key={post.id} post={post} />)}</div>}
        </AsyncView>
      </section>
    </>
  );
}
