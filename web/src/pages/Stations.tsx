import '../styles/pages/Stations.css';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import type { StationSort } from '@zhidedeng/shared';
import { api } from '../api';
import AsyncView, { Empty, LoadMore, Skeleton } from '../components/AsyncView';
import Comments from '../components/Comments';
import FavoriteButton from '../components/FavoriteButton';
import Feedback from '../components/Feedback';
import PostCard from '../components/PostCard';
import ReportButton from '../components/ReportButton';
import StationCard from '../components/StationCard';
import { StationTile } from '../components/visuals';
import VoteButtons from '../components/VoteButtons';
import { formatDate, formatLatency, formatQuotedAt, formatRate, formatRateBasis, formatStatus, formatUptime, NOT_AVAILABLE, SITE_NOTICE, sourceLabel } from '../format';
import { useAsync, usePaged } from '../hooks';
import { useCatalog } from '../state';

const SORTS: { value: StationSort; label: string }[] = [
  { value: 'score', label: '综合' },
  { value: 'rate', label: '倍率' },
  { value: 'uptime', label: '可用率' },
];

export function Stations() {
  const [params, setParams] = useSearchParams();
  const vendor = params.get('vendor') ?? '';
  const requestedSort = params.get('sort');
  const sort = SORTS.find(({ value }) => value === requestedSort)?.value ?? 'score';
  const q = params.get('q') ?? '';
  const [draft, setDraft] = useState(q);
  const { data: catalog } = useCatalog();
  const paged = usePaged(
    (page, signal) => api.getStations({ vendor, sort, q, page, pageSize: 10 }, signal),
    [vendor, sort, q],
  );

  useEffect(() => setDraft(q), [q]);

  function update(next: { vendor?: string; sort?: StationSort; q?: string }) {
    const merged = { vendor, sort, q, ...next };
    setParams(Object.fromEntries(Object.entries(merged).filter(([, value]) => value)));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    update({ q: draft.trim() });
  }

  return (
    <section className="module page">
      <title>中转站库 · 什么值得蹬</title>
      <header className="page-head">
        <h1 className="page-title">中转站库</h1>
        <p className="page-sub">{SITE_NOTICE}。</p>
        <p className="hint"><Link to="/compare">并排对比几个站</Link></p>
      </header>
      <div className="filter-bar">
        <div className="segmented">
          {SORTS.map(({ value, label }) => (
            <button key={value} type="button" className="segment" aria-pressed={value === sort} onClick={() => update({ sort: value })}>{label}</button>
          ))}
        </div>
        <select aria-label="按厂商筛选" value={vendor} onChange={(event) => update({ vendor: event.target.value })}>
          <option value="">全部厂商</option>
          {catalog?.vendors.map((item) => <option key={item.slug} value={item.slug}>{item.name}</option>)}
        </select>
        <form className="inline-search" onSubmit={submit}>
          <input aria-label="筛选中转站" placeholder="按名称筛选站点" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <button type="submit" className="btn btn-ghost">筛选</button>
        </form>
      </div>
      <AsyncView
        state={paged} isEmpty={(items) => items.length === 0}
        empty={<Empty title="没有符合条件的中转站" />}
        // 骨架按「一屏」占位：列表到货时页脚还在首屏之外，不会因为内容变高被
        // 推出视口（实测 3 行骨架时 CLS 0.8，主要来自页脚被推走）。
        skeleton={<Skeleton height={520} />}
      >
        {(items) => <div className="card-list">{items.map((station) => <StationCard key={station.slug} station={station} />)}</div>}
      </AsyncView>
      <LoadMore paged={paged} />
    </section>
  );
}

export function StationDetailPage() {
  const { slug = '' } = useParams();
  const state = useAsync((signal) => api.getStation(slug, signal), [slug]);
  const posts = useAsync((signal) => api.getPosts({ station: slug, pageSize: 5 }, signal), [slug]);
  const { vendorBySlug } = useCatalog();
  // 四种来源现在都能拿到标签（demo 也有），只剩 user 与「字段缺失」两种要兜底。
  // 后者按 user 处理：服务端读出来时 source 缺省就是 'user'，能走到这里说明是老数据。
  const label = sourceLabel(state.data?.source);
  const notice = label ? `${label}，不构成消费建议` : '用户投稿，未经平台核实，不构成消费建议';

  return (
    <>
      <title>{`${state.data?.name ?? '中转站详情'} · 什么值得蹬`}</title>
      {/* 说明条在数据到货后才出现，会把下面整块内容推下去 47px（实测 CLS 主要
          来自这里）。始终渲染、占住同样的高度，只把可见性藏起来——用 visibility
          而不是 display，既保留占位，也不会在加载期露出一条空白色带。 */}
      <p
        className="demo-notice" role="note" aria-hidden={!state.data}
        style={state.data ? undefined : { visibility: 'hidden' }}
      >
        {notice}
      </p>
      <section className="module page">
        <AsyncView state={state} skeleton={<Skeleton height={560} />} missing={{ to: '/stations', label: '回中转站库' }}>
          {(station) => (
            <>
              <header className="page-head station-head">
                <span className="station-art"><StationTile station={station} /></span>
                <div className="station-head-main">
                  <h1 className="page-title">{station.name}</h1>
                  <p className="page-sub">{station.description}</p>
                  <div className="station-actions">
                    <VoteButtons targetType="station" targetId={station.slug} votes={station.votes} currentUserVote={station.currentUserVote} />
                    <FavoriteButton targetType="station" targetId={station.slug} favorited={station.favorited} favoriteCount={station.favoriteCount} />
                  </div>
                </div>
              </header>
              <dl className="metrics">
                <div><dt>最低倍率</dt><dd className="num is-accent">{station.lowestRate === null ? '暂无' : `低至 ${formatRate(station.lowestRate)}`}</dd></div>
                {station.url && <div><dt>站点网址</dt><dd><a href={station.url} target="_blank" rel="nofollow noopener noreferrer">{station.url}</a></dd></div>}
                <div><dt>可用率</dt><dd className="num">{formatUptime(station.uptime)}</dd></div>
                <div><dt>首 token 延迟</dt><dd className="num">{formatLatency(station.firstTokenLatencyMs)}</dd></div>
                <div><dt>充值门槛</dt><dd className="num">{station.rechargeThreshold === null ? NOT_AVAILABLE : `${station.rechargeThreshold} 元起`}</dd></div>
                <div><dt>支付方式</dt><dd>{station.paymentMethods.join('、') || NOT_AVAILABLE}</dd></div>
                <div><dt>成立时间</dt><dd className="num">{station.foundedAt?.slice(0, 7) ?? NOT_AVAILABLE}</dd></div>
                <div><dt>运行状态</dt><dd>{formatStatus(station.status)}</dd></div>
                <div><dt>综合得分</dt><dd className="num">{station.score ?? NOT_AVAILABLE}</dd></div>
                {/* 列表卡片与对比页都展示「社区最后确认」，详情页此前漏了——
                    API 有值却不显示，用户从列表点进来会觉得信息凭空少了。无评论时
                    与对比页同口径说「还没有人聊过」，不拿成立时间冒充活跃度。 */}
                <div><dt>社区最后确认</dt><dd className="num">{station.lastConfirmedAt ? formatDate(station.lastConfirmedAt) : '还没有人聊过'}</dd></div>
              </dl>
              <Feedback stationSlug={station.slug} demo={station.source === 'demo'} />
              <h2 className="section-title">模型倍率</h2>
              {/* 没有报价的站很常见（推荐站点时报价本来就允许留空）。原来这里
                  渲染一张只有表头的空表，读者会以为表格没加载出来。 */}
              {station.offers.length === 0 ? (
                <p className="state">这个站还没有可展示的报价。可以让提交者补充，或在「一句话反馈」里告诉我们。</p>
              ) : (
              <div className="table-scroll" tabIndex={0} role="region" aria-label="报价明细（可横向滚动）">
                <table className="data-table data-table-compact">
                  <thead><tr><th>模型</th><th>厂商</th><th>倍率</th><th>计价口径</th><th>报价时间</th></tr></thead>
                  <tbody>
                    {station.offers.map((offer) => (
                      <tr key={offer.modelSlug}>
                        <td><Link to={`/models/${offer.modelSlug}`}>{offer.model.name}</Link></td>
                        <td>{vendorBySlug.get(offer.model.vendor)?.name}</td>
                        <td className="num rate-cell">{formatRate(offer.rate)}</td>
                        <td>{formatRateBasis(offer.basis)}</td>
                        <td className="num">{formatQuotedAt(offer.quotedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              )}
            </>
          )}
        </AsyncView>
      </section>
      {/* 演示数据不显示举报入口：它必然 400（服务端拒绝举报演示站），
          摆一个点了就报错的按钮比没有更糟。 */}
      {state.data && state.data.source !== 'demo' && (
        <div className="station-report">
          {/* 站点详情拿得到 viewerReportStatus（列表接口不填这个字段）。 */}
          <ReportButton targetType="station" targetId={slug} reportStatus={state.data?.viewerReportStatus} />
        </div>
      )}
      {state.data && <Comments targetType="station" targetId={slug} />}
      <section className="module page" aria-label="相关文章">
        <h2 className="section-title">相关文章</h2>
        <AsyncView
          state={{ data: posts.data?.items, error: posts.error, reload: posts.reload }}
          isEmpty={(items) => items.length === 0}
          empty={<Empty title="暂无相关文章" />}
        >
          {(items) => <div className="card-list">{items.map((post) => <PostCard key={post.id} post={post} />)}</div>}
        </AsyncView>
      </section>
    </>
  );
}
