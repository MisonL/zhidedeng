import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'react-router';
import type { Comment, CommentReply, TargetType } from '@zhidedeng/shared';
import { api } from '../api';
import { formatDate, loginPath } from '../format';
import { usePaged } from '../hooks';
import { useHere, useMe, useRequireLogin } from '../state';
import AsyncView, { Empty, LoadMore } from './AsyncView';
import ConfirmButton from './ConfirmButton';
import ReportButton from './ReportButton';
import { Avatar } from './visuals';

const MAX_LENGTH = 2000;
/** 回复默认展示条数，其余折叠。 */
const REPLY_PREVIEW = 3;

function CommentForm({ label, submitLabel, onSubmit }: {
  label: string; submitLabel: string; onSubmit: (content: string) => Promise<void>;
}) {
  const [content, setContent] = useState('');
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const text = content.trim();
    if (!text) return setError('评论内容不能为空');
    setSubmitting(true);
    setError(undefined);
    try {
      await onSubmit(text);
      setContent('');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="comment-form" onSubmit={handleSubmit}>
      <textarea
        aria-label={label} placeholder="说说你的真实体验…" rows={3} maxLength={MAX_LENGTH}
        value={content} onChange={(event) => setContent(event.target.value)}
      />
      <div className="comment-form-foot">
        {error ? <span className="form-error">{error}</span> : <span className="num hint">{content.length}/{MAX_LENGTH}</span>}
        <button type="submit" className="btn btn-red btn-small" disabled={submitting}>{submitting ? '发表中…' : submitLabel}</button>
      </div>
    </form>
  );
}

export default function Comments({ targetType, targetId }: { targetType: TargetType; targetId: string }) {
  const paged = usePaged(
    (page, signal) => api.getComments({ targetType, targetId, page, pageSize: 20 }, signal),
    [targetType, targetId],
  );
  const [added, setAdded] = useState<Comment[]>([]);
  const [replies, setReplies] = useState<Record<string, CommentReply[]>>({});
  const [replyTo, setReplyTo] = useState<string>();
  // 一条评论挂几十条回复时，全部展开会把整页撑成一条竖线，也把后面的评论挤到
  // 屏幕外。默认只显示前几条，其余点开再看。
  const [expandedReplies, setExpandedReplies] = useState<Set<string>>(new Set());
  // 本地已删除/已墓碑的 id。删除后就地更新，不整页重取：
  // 重取会让列表跳回第一页，用户正看到第 3 页时删一条会莫名其妙回到顶部。
  const [removedIds, setRemovedIds] = useState<Set<string>>(new Set());
  const [tombstones, setTombstones] = useState<Set<string>>(new Set());
  // 用集合而不是单个 id：同时删两条时后者会把前者的「处理中」清掉，
  // 两条按钮就都变回可点，能重复提交。
  const [deleting, setDeleting] = useState<Set<string>>(new Set());
  const [deleteError, setDeleteError] = useState<string>();
  const me = useMe();
  const here = useHere();
  // 发起写请求时的目标。请求在途时用户可能已经切到另一篇文章，
  // 晚到的响应如果直接 setState，就会把 p1 的评论贴到 p2 下面。
  const targetKey = useRef('');
  targetKey.current = `${targetType}:${targetId}`;
  const requireLogin = useRequireLogin();

  // 换了一篇文章/站点就清空所有本地状态。不清的话，A 页删掉/新增的评论
  // 会在 B 页凭空出现（这些 id 在 B 的列表里当然找不到，但墓碑标记、
  // 新发表的评论是直接拼进列表的）。
  useEffect(() => {
    setAdded([]);
    setReplies({});
    setReplyTo(undefined);
    setRemovedIds(new Set());
    setTombstones(new Set());
    setDeleting(new Set());
    setDeleteError(undefined);
  }, [targetType, targetId]);

  async function addComment(content: string) {
    const key = targetKey.current;
    const created = await api.createComment({ targetType, targetId, content }) as Comment;
    if (targetKey.current !== key) return;
    setAdded((list) => [created, ...list]);
  }

  async function removeComment(id: string, topLevel = false) {
    // 只有自己写的评论才会渲染这个按钮，所以不用再问一次「这是你的吗」；
    // 但服务端仍会校验（不是自己的回 404），前端不是权限边界。
    if (deleting.has(id)) return;
    setDeleting((set) => new Set(set).add(id));
    setDeleteError(undefined);
    try {
      const result = await api.deleteComment(id);
      if (result.deleted === 'tombstoned') {
        setTombstones((set) => new Set(set).add(id));
        // 服务端把正文清空了，本地这份要跟着清，否则墓碑还显示着原文。
        setAdded((list) => list.map((item) => (item.id === id ? { ...item, content: '', deleted: true } : item)));
        setReplies((map) => {
          const next: Record<string, CommentReply[]> = {};
          for (const [parent, list] of Object.entries(map)) {
            next[parent] = list.map((reply) => (reply.id === id ? { ...reply, content: '' } : reply));
          }
          return next;
        });
      } else {
        setRemovedIds((set) => new Set(set).add(id));
        // 顶层评论是物理删：服务端 total 少了一条，本地却还把后面的页偏移当没变。
        // 有后续页时就地重取，否则「加载更多」会跳过正好补位的那一条。
        // 只有顶层评论影响列表 total；删回复时重取会白白丢掉已展开的后续页。
        if (topLevel && paged.hasMore) paged.reload();
        setReplies((map) => {
          const next: Record<string, CommentReply[]> = {};
          for (const [parent, list] of Object.entries(map)) next[parent] = list.filter((reply) => reply.id !== id);
          return next;
        });
      }
    } catch (cause) {
      // 失败必须说出来：静默失败会让用户以为删掉了，刷新后评论又回来。
      setDeleteError((cause as Error).message);
      throw cause;
    } finally {
      setDeleting((set) => { const next = new Set(set); next.delete(id); return next; });
    }
  }

  async function addReply(parentId: string, content: string) {
    const key = targetKey.current;
    const created = await api.createComment({ targetType, targetId, content, parentId }) as CommentReply;
    if (targetKey.current !== key) return;
    setReplies((map) => ({ ...map, [parentId]: [...(map[parentId] ?? []), created] }));
    // 新回复排在末尾，若该评论的回复被折叠，用户会看不到自己刚发的那条、
    // 以为失败又发一遍。发完自动展开这条评论。
    setExpandedReplies((current) => new Set(current).add(parentId));
    setReplyTo(undefined);
  }

  return (
    <section className="module comments" id="comments" aria-label="评论">
      <header className="module-head"><h2 className="module-title">评论</h2></header>
      {me.data === null
        ? <p className="hint comment-login"><Link to={loginPath(here)}>登录</Link>后发表评论</p>
        // key 让换文章时表单**重新挂载**：草稿、错误、提交中状态都属于「这一页」。
        // 少了它，上一页那条还没回来的发表请求会在成功回调里 setContent('')，
        // 把用户在新页面上刚打的字清掉（实测复现过）。
        : <CommentForm key={`${targetType}:${targetId}`} label="写评论" submitLabel="发表评论" onSubmit={addComment} />}
      {deleteError && <p className="form-error" role="alert">{deleteError}</p>}
      <AsyncView
        state={paged}
        // 本地删掉的要从计数里扣掉，否则删完最后一条会停在「有一堆空位但没有空态」的画面上。
        isEmpty={(items) => items.filter((item) => !removedIds.has(item.id)).length + added.filter((item) => !removedIds.has(item.id)).length === 0}
        empty={<Empty title="还没有评论，来抢沙发" />}
      >
        {(items) => (
          <ul className="comment-list">
            {/* 发表后分页偏移，后续页会再次返回已显示的评论；保留先出现的一条，其本地回复才不会与服务端回复重复。 */}
            {[...added, ...items]
              // 本地删掉的先滤掉；服务端已标记墓碑的保留一行，因为下面还挂着别人的回复。
              .filter((comment) => !removedIds.has(comment.id))
              .filter((comment, index, list) => list.findIndex(({ id }) => id === comment.id) === index)
              .map((comment) => {
                const tombstoned = tombstones.has(comment.id) || comment.deleted;
                // 与服务端回复合并、去重、滤掉本地删掉的——下面渲染与折叠计数共用这一份。
                const allReplies = [...comment.replies, ...(replies[comment.id] ?? [])]
                  // 回复和顶层评论走同一套规则：删掉的滤除、墓碑保留文案。
                  // 漏掉这一层时，删回复会请求成功但列表还显示原文和删除按钮。
                  .filter((reply) => !removedIds.has(reply.id))
                  .filter((reply, index, list) => list.findIndex(({ id }) => id === reply.id) === index);
                const expanded = expandedReplies.has(comment.id);
                const shown = expanded ? allReplies : allReplies.slice(0, REPLY_PREVIEW);
                return (
              <li key={comment.id} className="comment">
                <Avatar nickname={comment.author.nickname} avatar={comment.author.avatar} />
                <div className="comment-main">
                  <p className="comment-meta">
                    <strong>{comment.author.nickname}</strong>
                    <time className="num" dateTime={comment.createdAt}>{formatDate(comment.createdAt)}</time>
                  </p>
                  {tombstoned
                    ? <p className="comment-content comment-deleted">该评论已删除</p>
                    : <p className="comment-content">{comment.content}</p>}
                  <div className="comment-actions">
                    {!tombstoned && (
                      <button type="button" className="text-btn" onClick={() => { if (requireLogin()) setReplyTo(comment.id); }}>回复</button>
                    )}
                    {!tombstoned && me.data?.handle !== comment.author.handle && (
                      <ReportButton targetType="comment" targetId={comment.id} reportStatus={comment.viewerReportStatus ?? null} />
                    )}
                    {!tombstoned && me.data?.handle === comment.author.handle && (
                      <ConfirmButton
                        label="删除" tone="red" busy={deleting.has(comment.id)}
                        description="删除后无法恢复，确定删除这条评论？"
                        confirmLabel="确认删除"
                        onConfirm={() => removeComment(comment.id, true)}
                      />
                    )}
                  </div>
                  {replyTo === comment.id && (
                    <CommentForm
                      label={`回复 ${comment.author.nickname}`} submitLabel="发表回复"
                      onSubmit={(content) => addReply(comment.id, content)}
                    />
                  )}
                  {shown.map((reply) => {
                      const replyGone = tombstones.has(reply.id) || reply.deleted;
                      return (
                    <div key={reply.id} className="comment-reply">
                      <Avatar nickname={reply.author.nickname} avatar={reply.author.avatar} size={24} />
                      <div className="comment-main">
                        <p className="comment-meta">
                          <strong>{reply.author.nickname}</strong>
                          <time className="num" dateTime={reply.createdAt}>{formatDate(reply.createdAt)}</time>
                        </p>
                        {replyGone
                          ? <p className="comment-content comment-deleted">该回复已删除</p>
                          : <p className="comment-content">{reply.content}</p>}
                        {!replyGone && me.data?.handle === reply.author.handle && (
                          <ConfirmButton
                            label="删除" tone="red" busy={deleting.has(reply.id)}
                            description="删除后无法恢复，确定删除这条回复？"
                            confirmLabel="确认删除"
                            onConfirm={() => removeComment(reply.id)}
                          />
                        )}
                      </div>
                    </div>
                      );
                    })}
                  {allReplies.length > REPLY_PREVIEW && (
                    <button
                      type="button" className="text-btn comment-replies-toggle"
                      aria-expanded={expanded}
                      onClick={() => setExpandedReplies((current) => {
                        const next = new Set(current);
                        if (next.has(comment.id)) next.delete(comment.id); else next.add(comment.id);
                        return next;
                      })}
                    >
                      {expanded ? '收起回复' : `展开其余 ${allReplies.length - REPLY_PREVIEW} 条回复`}
                    </button>
                  )}
                </div>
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
