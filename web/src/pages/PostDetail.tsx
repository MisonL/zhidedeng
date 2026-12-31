import '../styles/pages/PostDetail.css';
import { Link, useParams } from 'react-router';
import { api } from '../api';
import AsyncView, { Skeleton } from '../components/AsyncView';
import Comments from '../components/Comments';
import FavoriteButton from '../components/FavoriteButton';
import FlowerButton from '../components/FlowerButton';
import Markdown from '../components/Markdown';
import ReportButton from '../components/ReportButton';
import AuthorName from '../components/AuthorName';
import { Avatar } from '../components/visuals';
import VoteButtons from '../components/VoteButtons';
import { formatDate, formatRate, isUntrustedSource, KIND_LABEL, sourceLabel, withPeriod } from '../format';
import { useAsync } from '../hooks';
import { useCatalog, useMe } from '../state';

export default function PostDetail() {
  const { id = '' } = useParams();
  const state = useAsync((signal) => api.getPost(id, signal), [id]);
  const { stationBySlug, modelBySlug } = useCatalog();
  const me = useMe();
  const label = sourceLabel(state.data?.source);

  return (
    <>
      <title>{`${state.data?.title ?? '文章'} · 什么值得蹬`}</title>
      {/* 与站点详情同一处理：说明条在数据到货后才出现，会把正文推下去 47px。
          始终占位、只藏可见性，加载期也不会露出空色带。 */}
      <p
        className="demo-notice" role="note" aria-hidden={!label}
        style={label ? undefined : { visibility: 'hidden' }}
      >
        {label ? `${label}，不构成消费建议` : '用户投稿，未经平台核实，不构成消费建议'}
      </p>
      {state.data?.status === 'pending' && <p className="demo-notice" role="note">审核中，目前只有你自己看得到</p>}
      {/* 还在审核的那一版不进正文：读者看到的一直是当前线上版本，
          作者需要知道「我提交的修改在排队」，否则会以为没提交成功。 */}
      {state.data?.pendingRevision && (
        <p className="demo-notice" role="note">
          你提交的修改正在审核，这一页显示的仍是当前线上版本。
          <Link to={`/posts/${id}/edit`}>查看或撤回修改</Link>
        </p>
      )}
      {state.data?.status === 'rejected' && (
        <p className="demo-notice" role="note">
          未通过审核，目前只有你自己看得到
          {/* 理由同样可能自带句号：统一 withPeriod 补标点，句与句之间不再靠空格
              分隔（缺标点时读起来像被截断）。 */}
          {state.data.reviewReason ? `：${withPeriod(state.data.reviewReason)}` : '。'}
          改完可以<Link to={`/posts/${id}/edit`}>修改后重投</Link>。
        </p>
      )}
      <article className="module page article">
        {/* 文章详情加载完成前只有 3 行骨架，正文到货后整页被撑高 400px 以上，
            页脚跟着跳——实测 CLS 0.82。按正文最小高度占位。 */}
        <AsyncView state={state} skeleton={<Skeleton height={560} />} missing={{ to: '/community', label: '去社区看看' }}>
          {(post) => {
            const station = post.stationSlug ? stationBySlug.get(post.stationSlug) : undefined;
            const model = post.modelSlug ? modelBySlug.get(post.modelSlug) : undefined;
            return (
              <>
                <header className="article-head">
                  <span className={`tag tag-${post.kind}`}>{KIND_LABEL[post.kind]}</span>
                  <h1 className="article-title">{post.title}</h1>
                  <p className="article-meta">
                    <Avatar nickname={post.author.nickname} avatar={post.author.avatar} size={24} />
                    <AuthorName author={post.author} />
                    <time className="num" dateTime={post.publishedAt}>{formatDate(post.publishedAt)}</time>
                    {station && <Link to={`/stations/${station.slug}`}>{station.name}{station.lowestRate !== null && ` · 低至 ${formatRate(station.lowestRate)}`}</Link>}
                    {model && <Link to={`/models/${model.slug}`}>{model.name}</Link>}
                  </p>
                </header>
                <p className="article-summary">{post.summary}</p>
                {isUntrustedSource(post.source)
                  ? <p className="article-plain">{post.body}</p>
                  : <Markdown>{post.body}</Markdown>}
                <footer className="article-foot">
                  <VoteButtons targetType="post" targetId={post.id} votes={post.votes} currentUserVote={post.currentUserVote} />
                  <FavoriteButton targetType="post" targetId={post.id} favorited={post.favorited} favoriteCount={post.favoriteCount} />
                  {/* 只在已通过的公开文章上给举报入口：待审的还没公开，别人看不到。
                      自己的文章不显示——那不是举报，是撤下，入口在「我的分享」。 */}
                  {post.status === 'approved' && me.data?.handle !== post.author.handle && (
                    <ReportButton targetType="post" targetId={post.id} reportStatus={post.viewerReportStatus} />
                  )}
                  {/* 送花：只给别人的、已上线的文章。自己给自己送花没有意义，
                      未上线的文章也不该出现在别人的阅读列表里。
                      作者已注销时也不给：服务端会回 409 AUTHOR_GONE（花没人收得到），
                      而全站的规则是「不给点了必然报错的按钮」。注销后的署名统一是
                      「已注销用户·xxxx」，前端按这个前缀判断即可。 */}
                  {post.status === 'approved' && me.data && me.data.handle !== post.author.handle
                    && !post.author.nickname.startsWith('已注销用户') && (
                    <FlowerButton postId={post.id} hasFlowered={post.viewerHasFlowered} flowerCount={post.flowerCount} />
                  )}
                  {/* 作者本人才能编辑。被拒稿也要能进编辑器——那是它唯一能修好
                      再投的地方，否则作者只能把正文重新敲一遍。 */}
                  {me.data?.handle === post.author.handle && (post.status === 'approved' || post.status === 'rejected') && (
                    <Link className="text-btn" to={`/posts/${post.id}/edit`}>
                      {post.status === 'rejected' ? '修改后重投' : '编辑'}
                    </Link>
                  )}
                  {post.revisedAt && (
                    <span className="article-revised num">更新于 {formatDate(post.revisedAt)}</span>
                  )}
                </footer>
              </>
            );
          }}
        </AsyncView>
      </article>
      {state.data && <Comments targetType="post" targetId={id} />}
    </>
  );
}
