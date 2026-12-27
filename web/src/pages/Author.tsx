import '../styles/pages/Author.css';
import { Link, useParams } from 'react-router';
import { api, ApiError } from '../api';
import AsyncView, { Empty, LoadMore } from '../components/AsyncView';
import PostCard from '../components/PostCard';
import { Avatar } from '../components/visuals';
import { formatDate } from '../format';
import { useAsync, usePaged } from '../hooks';

/**
 * 作者主页。
 *
 * 数据本来就都在（`GET /api/posts?author=` 与 `GET /api/users/:handle`），
 * 不需要新表——所以这里只是把已有的东西排到一个地址上，让别人能引用某个人
 * 写过什么，而不是只能在单篇文章底下看到他的名字。
 */
export default function Author() {
  const { handle = '' } = useParams();
  const profile = useAsync((signal) => api.getUser(handle, signal), [handle]);
  const posts = usePaged((page, signal) => api.getPosts({ author: handle, page, pageSize: 10 }, signal), [handle]);
  // 作者不存在时整页只有一个出口，不留半屏残骸：此前 profile 块落通用错误态带
  // 「重试」（404 重试一百次也不存在，与 PostDetail/Stations 的 missing 口径相悖），
  // 而下面的分享区照旧渲染「还没有公开的分享」——读者分不清「没内容」和「没这个人」。
  const authorMissing = profile.error instanceof ApiError && profile.error.code === 'NOT_FOUND';

  return (
    <section className="page">
      <title>{profile.data ? `${profile.data.nickname} 的主页` : '作者主页'} · 什么值得蹬</title>
      <AsyncView state={profile} missing={{ to: '/community', label: '去社区看看', hint: '地址可能拼错了，或者这个账号已注销。' }}>
        {(user) => (
          <header className="author-head">
            <Avatar nickname={user.nickname} avatar={user.avatar || undefined} size={56} />
            <div>
              <h1 className="page-title">
                {user.nickname}
                {/* 徽章是花 Token 买的纯装饰：只能证明「这个人愿意支持这个站」，
                    不表示内容更好，所以只给一个小标记，不做任何排序权重。 */}
                {user.badges?.includes('supporter') && (
                  <span className="badge-supporter" title="支持者徽章">🌸 支持者</span>
                )}
              </h1>
              <p className="page-sub">{user.bio || '这个人还没有写简介'}</p>
              <p className="hint">
                <span className="num">{user.shareCount}</span> 篇分享
                {' · '}
                <span className="num">{user.upCount}</span> 个赞
                {user.joinedAt && <> · 注册于 <span className="num">{formatDate(user.joinedAt)}</span></>}
              </p>
            </div>
          </header>
        )}
      </AsyncView>

      {!authorMissing && (
        <>
          <h2 className="section-title">TA 的分享</h2>
          <AsyncView
            state={posts}
            isEmpty={(items) => items.length === 0}
            empty={<Empty title="还没有公开的分享" action={{ to: '/community', label: '去社区看看' }} />}
          >
            {(items) => (
              <div className="card-list">
                {items.map(post => <PostCard key={post.id} post={post} />)}
              </div>
            )}
          </AsyncView>
          <LoadMore paged={posts} />
        </>
      )}
    </section>
  );
}

/** 页面里引用作者时统一走这里，别在各处手拼 `/u/`。 */
export const authorPath = (handle: string) => `/u/${encodeURIComponent(handle)}`;

export function AuthorLink({ handle, nickname }: { handle: string; nickname: string }) {
  return <Link to={authorPath(handle)}>{nickname}</Link>;
}
