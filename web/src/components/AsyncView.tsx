import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ApiError } from '../api';

export function Skeleton({ rows = 3, height }: { rows?: number; height?: number }) {
  return (
    <div className="skeleton" aria-busy="true">
      <span className="sr-only">加载中</span>
      {/* height 用来把「加载完成后才会出现的内容」的高度提前占住：详情/列表页默认
          只有 3 行 16px 的骨架，内容到货后整页从 184px 撑到 665px，页脚被推下去
          352px——实测 CLS 0.82。调用方按最终高度传一个近似值即可。 */}
      {height
        ? <span className="skeleton-block" style={{ height }} />
        : Array.from({ length: rows }, (_, index) => <span key={index} className="skeleton-row" />)}
    </div>
  );
}

export function Empty({ title = '这里还没有内容', hint, action }: {
  title?: string;
  /** 解释「为什么空」：空表和「没加载出来」长得一样，一句话能省一半困惑。 */
  hint?: string;
  action?: { to: string; label: string };
}) {
  return (
    <div className="state">
      <p>{title}</p>
      {hint && <p className="hint">{hint}</p>}
      {action && <Link className="btn btn-ghost" to={action.to}>{action.label}</Link>}
    </div>
  );
}

interface AsyncViewProps<T> {
  state: { data?: T; error?: Error; reload: () => void };
  /**
   * 内容不存在时的出口。传了就按「不存在」处理（文案 + 返回入口），
   * 而不是通用错误块里的「重试」——对象不存在，重试永远不会有结果。
   */
  /** hint 默认面向内容（下架），作者页 404 是「账号已注销/handle 拼错」，可改写。 */
  missing?: { to: string; label: string; hint?: string };
  isEmpty?: (data: T) => boolean;
  skeleton?: ReactNode;
  empty?: ReactNode;
  children: (data: T) => ReactNode;
}

/** 统一的加载、空、错误三态。 */
export default function AsyncView<T>({ state, isEmpty, skeleton, empty: emptyFallback, missing, children }: AsyncViewProps<T>) {
  // 404 与「网络抖动」是两件事：前者再点一百次也还是不存在。详情页把这类错误
  // 单独渲染成出口（回列表），只有真的可能自愈的错误才给「重试」。
  const notFound = state.error instanceof ApiError && state.error.code === 'NOT_FOUND';
  if (notFound && missing) {
    return (
      <div className="state">
        <p>{state.error!.message}</p>
        <p className="hint">{missing.hint ?? '地址可能拼错了，或者内容已经下架。'}</p>
        <Link className="btn btn-ghost" to={missing.to}>{missing.label}</Link>
      </div>
    );
  }
  if (state.error) {
    return (
      <div className="state state-error">
        <p>{state.error.message}</p>
        <button type="button" className="btn btn-ghost" onClick={state.reload}>重试</button>
      </div>
    );
  }
  if (state.data === undefined) return skeleton ?? <Skeleton />;
  // 数组默认按「空即空态」处理。原先只有显式传 isEmpty 才算空，于是 `[]` 会被当成
  // 有数据、children 照常执行，里面的 items[0].id 直接抛 TypeError——
  // 新部署站点还没审核通过的文章时，首页、社区、评测三页会一起白屏。
  const empty = isEmpty ? isEmpty(state.data) : Array.isArray(state.data) && state.data.length === 0;
  if (empty) return emptyFallback ?? <Empty />;
  return children(state.data);
}

/** 分页列表底部：加载更多及其错误提示。 */
export function LoadMore({ paged }: {
  paged: { hasMore: boolean; loadingMore: boolean; moreError?: Error; loadMore: () => void };
}) {
  if (!paged.hasMore) return null;
  return (
    <div className="load-more">
      {paged.moreError && <p className="form-error">{paged.moreError.message}</p>}
      <button type="button" className="btn btn-ghost" disabled={paged.loadingMore} onClick={paged.loadMore}>
        {paged.loadingMore ? '加载中…' : '加载更多'}
      </button>
    </div>
  );
}
