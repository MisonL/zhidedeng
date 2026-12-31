import { useSearchParams } from 'react-router';
import { Link } from 'react-router';
import type { PostKind, PostSort } from '@zhidedeng/shared';
import { api } from '../api';
import { formatRate, formatUptime, KIND_LABEL } from '../format';
import { useAsync, useCarousel, usePaged } from '../hooks';
import { useCatalog } from '../state';
import AsyncView, { Empty, LoadMore, Skeleton } from './AsyncView';
import PostCard from './PostCard';
import { PostCover } from './visuals';

const FEED_KINDS: PostKind[] = ['deal', 'review', 'guide', 'community'];
const SORTS: { value: PostSort; label: string }[] = [{ value: 'latest', label: '最新' }, { value: 'hot', label: '最热' }];

interface FeedProps {
  title: string;
  heading?: 'h1' | 'h2';
  /** 固定类型时隐藏类型切换。 */
  kind?: PostKind;
}

export default function Feed({ title, heading: Heading = 'h2', kind: fixedKind }: FeedProps) {
  // 默认「全部」而不是「爆料」：新站往往先有评测/指南，默认停在爆料会让首屏
  // 只剩一句「这里还没有内容」，新用户会以为站点是空的。
  // 筛选条件写进 URL：原来只存在组件状态里，把「评测 + 某厂商 + 最新」的列表
  // 发给别人，对方打开看到的是默认的全部/最新；后退键也会把筛选一起丢掉。
  const [params, setParams] = useSearchParams();
  const setFilter = (key: 'kind' | 'sort' | 'vendor', value: string) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (value === '' || (key === 'sort' && value === 'latest')) next.delete(key);
      else next.set(key, value);
      // 用 push（默认）而不是 replace：replace 会把上一条历史记录顶掉，
      // 后退直接离开页面——和「筛选可后退」的目标相反。
      return next;
    });
  };
  const rawKind = params.get('kind');
  const ownKind: PostKind | '' = FEED_KINDS.includes(rawKind as PostKind) ? rawKind as PostKind : '';
  const sortParam = params.get('sort');
  const sort: PostSort = sortParam === 'hot' ? 'hot' : 'latest';
  const vendor = params.get('vendor') ?? '';
  const { data: catalog } = useCatalog();
  const kind: PostKind | '' = fixedKind ?? ownKind;
  const paged = usePaged(
    // kind 为空串表示「全部」：请求里不带这个参数，服务端就不按类型过滤。
    (page, signal) => api.getPosts({ ...(kind ? { kind } : {}), sort, vendor, page, pageSize: 10 }, signal),
    [kind, sort, vendor],
  );

  return (
    <section className="module" aria-label={title}>
      <header className="feed-head">
        <Heading className="feed-title">{title}</Heading>
        {!fixedKind && (
          <div className="segmented">
            <button type="button" className="segment" aria-pressed={kind === ''} onClick={() => setFilter('kind', '')}>全部</button>
            {FEED_KINDS.map((value) => (
              <button key={value} type="button" className="segment" aria-pressed={value === kind} onClick={() => setFilter('kind', value)}>
                {KIND_LABEL[value]}
              </button>
            ))}
          </div>
        )}
        <div className="feed-filters">
          <select aria-label="按厂商筛选" value={vendor} onChange={(event) => setFilter('vendor', event.target.value)}>
            <option value="">全部厂商</option>
            {catalog?.vendors.map((item) => <option key={item.slug} value={item.slug}>{item.name}</option>)}
          </select>
          {SORTS.map(({ value, label }) => (
            <button key={value} type="button" className="text-toggle" aria-pressed={value === sort} onClick={() => setFilter('sort', value)}>
              {label}
            </button>
          ))}
        </div>
      </header>
      <AsyncView
        state={paged}
        isEmpty={(items) => items.length === 0}
        skeleton={<div className="feed-skeleton"><Skeleton rows={6} /></div>}
        // 空列表要给一条出路：筛选条件现在在 URL 里，用户未必知道该改哪个参数。
        empty={(
          <>
            <Empty
              title={kind || vendor || sort !== 'latest' ? '没有符合当前筛选的文章' : '这里还没有内容'}
              hint={kind || vendor || sort !== 'latest' ? '换一个条件，或者清除筛选看全部。' : undefined}
            />
            {(kind || vendor || sort !== 'latest') && (
              <p className="state">
                <button type="button" className="btn btn-small btn-ghost" onClick={() => setParams({}, { replace: true })}>
                  清除筛选
                </button>
              </p>
            )}
          </>
        )}
      >
        {(items) => <div className="card-list">{items.map((post) => <PostCard key={post.id} post={post} />)}</div>}
      </AsyncView>
      <LoadMore paged={paged} />
    </section>
  );
}

export function FeedSidebar() {
  const hot = useAsync((signal) => api.getPosts({ sort: 'hot', page: 1, pageSize: 6 }, signal), []);
  const featuredCount = Math.min(hot.data?.items.length ?? 0, 3);
  const { index, goTo, hoverProps } = useCarousel(featuredCount, 6000);
  const catalog = useCatalog();
  // 接口已按综合得分排好（无分数的站点在后）。
  const stations = (catalog.data?.stations ?? []).slice(0, 5);

  return (
    <aside className="feed-side">
      <section className="module side-block" aria-label="热门文章" {...hoverProps}>
        <header className="side-head">
          <h2 className="side-title">热门文章</h2>
          <div className="mini-dots">
            {Array.from({ length: featuredCount }, (_, slide) => (
              <button key={slide} type="button" className="mini-dot" aria-label={`第 ${slide + 1} 篇热门`} aria-current={slide === index} onClick={() => goTo(slide)} />
            ))}
          </div>
        </header>
        <AsyncView state={{ data: hot.data?.items, error: hot.error, reload: hot.reload }}>
          {(items) => (
            <>
              <Link key={items[index].id} className="side-feature" to={`/posts/${items[index].id}`}>
                <span className="side-feature-art"><PostCover post={items[index]} /></span>
                <span className="side-feature-title">{items[index].title}</span>
              </Link>
              <ol className="side-list">
                {items.filter((_, position) => position !== index).map((post) => (
                  <li key={post.id}><Link to={`/posts/${post.id}`}>{post.title}</Link></li>
                ))}
              </ol>
            </>
          )}
        </AsyncView>
      </section>
      <section className="module side-block" aria-label="热门中转站">
        <header className="side-head">
          <h2 className="side-title">热门中转站</h2>
          <Link className="module-more" to="/stations">全部站点</Link>
        </header>
        {/* children 不读 state.data（数据在上面先切过片），所以数组默认空态在这里不生效，
            必须显式传 isEmpty：否则没有站点时这一块只剩标题和「全部站点」，看起来像坏了。 */}
        <AsyncView
          state={catalog}
          isEmpty={() => stations.length === 0}
          empty={<Empty title="还没有收录站点" action={{ to: '/submit?kind=station', label: '推荐一个' }} />}
        >
          {() => (
            <ol className="side-stations">
              {stations.map((station, position) => (
                <li key={station.slug}>
                  <Link to={`/stations/${station.slug}`}>
                    <span className="side-rank num">{position + 1}</span>
                    <span className="side-station-name">{station.name}</span>
                    {station.lowestRate !== null && <span className="side-station-rate num">{formatRate(station.lowestRate)}</span>}
                    <span className="side-station-uptime num">{formatUptime(station.uptime)}</span>
                  </Link>
                </li>
              ))}
            </ol>
          )}
        </AsyncView>
      </section>
    </aside>
  );
}
