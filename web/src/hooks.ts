import { useEffect, useRef, useState } from 'react';
import type { DependencyList } from 'react';
import type { PaginatedResponse } from '@zhidedeng/shared';

export interface AsyncState<T> {
  data?: T;
  error?: Error;
  reload: () => void;
}

/** 取数并管理加载/错误态；deps 变化或 reload 时重新请求，并中止上一次请求。 */
export function useAsync<T>(fetcher: (signal: AbortSignal) => Promise<T>, deps: DependencyList) {
  const [state, setState] = useState<{ data?: T; error?: Error }>({});
  const [attempt, setAttempt] = useState(0);
  /**
   * 外部状态代次。
   *
   * 初次挂载的请求可能在 signIn/signOut 之后才返回，那时它带的是**旧身份**，
   * 直接 setState 会把刚登录的账号覆盖成匿名、或把已退出的账号又显示出来。
   * setData 递增这里，仍在飞行中的旧请求看到代次变了就丢弃自己的结果。
   */
  const generation = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const started = generation.current;
    setState({});
    // reload() 也要推进代次：否则「A 请求还在飞 → 点重试 → B 请求」时，A 的结果
    // 仍会落进状态，把 B 之后的新数据覆盖回旧值。
    const stale = () => controller.signal.aborted || started !== generation.current;
    fetcher(controller.signal).then(
      (data) => { if (!stale()) setState({ data }); },
      (error: Error) => { if (!stale()) setState({ error }); },
    );
    return () => controller.abort();
    // 请求由调用方的 deps 决定，fetcher 每次渲染都是新函数，不参与依赖。
  }, [...deps, attempt]);

  return {
    ...state,
    reload: () => { generation.current += 1; setAttempt((value) => value + 1); },
    setData: (data: T) => { generation.current += 1; setState({ data }); },
  };
}

/** 分页列表：首屏走三态，加载更多追加，失败时保留已有内容。 */
export function usePaged<T>(
  fetchPage: (page: number, signal?: AbortSignal) => Promise<PaginatedResponse<T>>,
  deps: DependencyList,
) {
  const first = useAsync((signal) => fetchPage(1, signal), deps);
  // `exhausted`：某一页返回空就认为到底了。只靠 `data.length < total` 不够——
  // 只要服务端报的 total 比实际能取到的条数多（跳过不可读目标、翻页期间有新写入等），
  // length 就永远追不上 total，「加载更多」变成一直可点、每点一次发一个空请求。
  // 实测：total 说还有，但第 2、3 页都是空，hasMore 仍为 true。
  const [more, setMore] = useState<{ source?: unknown; items: T[]; page: number; exhausted: boolean }>({ items: [], page: 1, exhausted: false });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailure, setMoreFailure] = useState<{ source?: unknown; error: Error }>();
  // 追加请求也要能中止：卸载或换筛选后旧请求继续跑，会占住浏览器连接池
  // （同域只有 6 条），慢网下用户「加载更多 → 切走」之后页面像是卡住。
  const moreController = useRef<AbortController | undefined>(undefined);
  // 注意要展开 deps：写成 [deps] 的话依赖是数组本身的引用，每次渲染都变，
  // 清理函数会在每次渲染后立刻 abort 掉刚发出的追加请求（实测「加载更多」全废）。
  useEffect(() => () => { moreController.current?.abort(); }, deps);

  // 换了筛选条件后，上一批的追加内容作废。
  const extra = more.source === first.data ? more : { items: [], page: 1, exhausted: false };
  const data = first.data && [...first.data.items, ...extra.items];
  const source = useRef(first.data);
  source.current = first.data;

  const loadMore = async () => {
    const origin = first.data;
    // 一次只允许一个追加请求；重复点击（或滚到底部连续触发）会拿到同一个结果。
    moreController.current?.abort();
    const controller = new AbortController();
    moreController.current = controller;
    setLoadingMore(true);
    setMoreFailure(undefined);
    try {
      const next = await fetchPage(extra.page + 1, controller.signal);
      if (source.current === origin && !controller.signal.aborted) {
        setMore({
          source: origin, items: [...extra.items, ...next.items], page: extra.page + 1,
          // 空页即到底；同时也把 total 的变化记下来，见 hasMore
          exhausted: next.items.length === 0,
        });
      }
    } catch (error) {
      // 被主动中止（换筛选/卸载/重复点击）不算失败，不要把「已中止」画到界面上。
      if (source.current === origin && !controller.signal.aborted) {
        setMoreFailure({ source: origin, error: error as Error });
      }
    } finally {
      if (moreController.current === controller) setLoadingMore(false);
    }
  };

  return {
    data,
    error: first.error,
    reload: first.reload,
    hasMore: first.data !== undefined && !extra.exhausted && data!.length < first.data.total,
    loadingMore,
    moreError: moreFailure?.source === first.data ? moreFailure?.error : undefined,
    loadMore,
  };
}

/** Banner 与小轮播共用：自动播放、悬停暂停；用户偏好减少动效时不自动切换。 */
export function useCarousel(count: number, intervalMs: number) {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || count < 2) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const timer = window.setInterval(() => setIndex((value) => (value + 1) % count), intervalMs);
    return () => window.clearInterval(timer);
  }, [paused, count, intervalMs, index]);

  return {
    index,
    goTo: setIndex,
    next: () => setIndex((value) => (value + 1) % count),
    prev: () => setIndex((value) => (value - 1 + count) % count),
    hoverProps: {
      onMouseEnter: () => setPaused(true),
      onMouseLeave: () => setPaused(false),
      onFocus: () => setPaused(true),
      onBlur: () => setPaused(false),
    },
  };
}
