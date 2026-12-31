import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { CurrentUser, Model, Station, VendorWithModels } from '@zhidedeng/shared';
import { api, ApiError } from './api';
import { loginPath } from './format';
import { useAsync } from './hooks';
import type { AsyncState } from './hooks';

// useMemo 的依赖必须是稳定引用；`?? []` 每次渲染都会新建数组，
// 那样数据没到时缓存照样失效。提到模块级避免这件事。
const EMPTY_VENDORS: VendorWithModels[] = [];
const EMPTY_STATIONS: Station[] = [];

/** data：undefined 表示还在确认，null 表示未登录。 */
interface MeContextValue extends AsyncState<CurrentUser | null> {
  setMe: (me: CurrentUser) => void;
  refreshMe: () => Promise<void>;
  signIn: (me: CurrentUser) => void;
  signOut: () => Promise<void>;
  // 登录身份每变一次加一，页面据此重新取数（投票、收藏状态都跟账号走）。
  epoch: number;
}

interface Catalog {
  vendors: VendorWithModels[];
  stations: Station[];
}

interface CatalogContextValue extends AsyncState<Catalog> {
  vendorBySlug: Map<string, VendorWithModels>;
  modelBySlug: Map<string, Model>;
  stationBySlug: Map<string, Station>;
}

const MeContext = createContext<MeContextValue | null>(null);
const CatalogContext = createContext<CatalogContextValue | null>(null);
const ToastContext = createContext<((message: string) => void) | null>(null);

export const useMe = () => useContext(MeContext)!;
export const useCatalog = () => useContext(CatalogContext)!;
export const useToast = () => useContext(ToastContext)!;

/** 写操作前调用：确定未登录时跳登录页并返回 false，登录后回到当前页。还在确认身份时放行，服务端会把关。 */
export function useRequireLogin() {
  const me = useMe();
  const navigate = useNavigate();
  const here = useHere();
  return () => {
    if (me.data !== null) return true;
    navigate(loginPath(here));
    return false;
  };
}

export function useHere() {
  const { pathname, search } = useLocation();
  return pathname + search;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<{ id: number; message: string }[]>([]);
  const nextId = useRef(0);

  // 自动消失的定时器要能跟着卸载一起清掉。
  // 之前只调 window.setTimeout 不管：组件卸载后回调照样在 4 秒后触发，
  // 测试环境这时已经拆了 jsdom，`window` 整个不见了——回调里访问全局就
  // 抛未捕获的 ReferenceError，vitest 把整轮退出码记成 1（用例全绿也一样）。
  // 顺手把 window.setTimeout 换成全局 setTimeout：定时器本来就不依赖 window。
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => {
    for (const timer of timers.current) clearTimeout(timer);
    timers.current.clear();
  }, []);

  const toast = (message: string) => {
    const id = nextId.current++;
    setToasts((list) => [...list, { id, message }]);
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setToasts((list) => list.filter((item) => item.id !== id));
    }, 4000);
    timers.current.add(timer);
  };

  return (
    <ToastContext.Provider value={toast}>
      {children}
      <div className="toasts">
        {toasts.map((item) => <div key={item.id} className="toast" role="alert">{item.message}</div>)}
      </div>
    </ToastContext.Provider>
  );
}

function fetchMe(signal?: AbortSignal) {
  return api.getMe(signal).catch((error: unknown) => {
    if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') return null;
    throw error;
  });
}

function MeProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const { setData, ...state } = useAsync(fetchMe, []);
  const latestRefresh = useRef(0);
  const [epoch, setEpoch] = useState(0);

  /** 不经过加载态，已显示的内容保持挂载；失败时保留旧数据并提示。 */
  async function refreshMe() {
    const refresh = ++latestRefresh.current;
    try {
      const me = await fetchMe();
      if (refresh === latestRefresh.current) setData(me);
    } catch (error) {
      toast((error as Error).message);
    }
  }

  function signIn(me: CurrentUser) {
    setData(me);
    setEpoch((value) => value + 1);
  }

  async function signOut() {
    await api.logout();
    setData(null);
    setEpoch((value) => value + 1);
  }

  return <MeContext.Provider value={{ ...state, setMe: setData, refreshMe, signIn, signOut, epoch }}>{children}</MeContext.Provider>;
}

/** 取全部站点：pageSize 服务端封顶 50，按 total 翻页。 */
async function listAllStations(signal: AbortSignal) {
  const first = await api.getStations({ pageSize: 50 }, signal);
  const all = [...first.items];
  const pages = Math.ceil(first.total / 50);
  for (let page = 2; page <= pages; page += 1) {
    const next = await api.getStations({ pageSize: 50, page }, signal);
    all.push(...next.items);
  }
  return all;
}

function CatalogProvider({ children }: { children: ReactNode }) {
  const state = useAsync(async (signal): Promise<Catalog> => {
    const [vendors, stations] = await Promise.all([
      api.getVendors(signal),
      // 只取前 50 个站是不够的：审核台靠这份索引判断投稿是「新建站点」还是
      // 「覆盖已有站点」。站点超过 50 个之后，第 51 个起的已上架站点不在索引里，
      // 界面会把「覆盖」显示成「新建」——方向恰好是更危险的那一边。
      // 翻页取全量；pageSize 服务端封顶 50，所以按 total 算页数。
      listAllStations(signal),
    ]);
    return { vendors: vendors.items, stations };
  }, []);

  const vendors = state.data?.vendors ?? EMPTY_VENDORS;
  const stations = state.data?.stations ?? EMPTY_STATIONS;
  // 这三个 Map 会被 context 的十几个消费者读到。没有 useMemo 时，
  // Provider 每次渲染都重建它们，value 是个新对象，所有消费者跟着重渲染。
  // 400 个模型时重建一次 261µs；数据没变时完全可以复用。
  const { vendorBySlug, modelBySlug, stationBySlug } = useMemo(() => ({
    vendorBySlug: new Map(vendors.map((vendor) => [vendor.slug, vendor])),
    modelBySlug: new Map(vendors.flatMap((vendor) => vendor.models).map((model) => [model.slug, model])),
    stationBySlug: new Map(stations.map((station) => [station.slug, station])),
  }), [vendors, stations]);
  const value = useMemo(() => ({ ...state, vendorBySlug, modelBySlug, stationBySlug }),
    [state, vendorBySlug, modelBySlug, stationBySlug]);

  return <CatalogContext.Provider value={value}>{children}</CatalogContext.Provider>;
}

export function Providers({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <MeProvider>
        <CatalogProvider>{children}</CatalogProvider>
      </MeProvider>
    </ToastProvider>
  );
}
