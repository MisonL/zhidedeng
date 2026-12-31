import type { AdminSubmissionStateResponse, Post, SubmissionRecord } from '@zhidedeng/shared';

/**
 * 管理接口的独立封装。
 *
 * 这些接口刻意不在公开契约（API_ROUTES）里，用管理密钥而不是登录会话，
 * 所以不走 api.ts。密钥只放 sessionStorage：关掉标签页就没了，
 * 不会像 localStorage 那样在公共机器上长期留存。
 */
const KEY = 'zdd.adminToken';
/**
 * 翻页页数：MAX_PAGES 是下限（服务端还没报 total 时的兜底），HARD_MAX_PAGES 是
 * 绝对封顶（41 页 × 50 = 2050 条）——实际页数按服务端 total 在两者之间取。
 */
const MAX_PAGES = 20;
const HARD_MAX_PAGES = 41;

export const adminToken = {
  get: () => sessionStorage.getItem(KEY) ?? '',
  set: (value: string) => sessionStorage.setItem(KEY, value),
  clear: () => sessionStorage.removeItem(KEY),
};

export class AdminError extends Error {
  readonly code?: string;
  /** 密钥被拒：调用方要退回输入态，而不是显示一条普通错误。 */
  readonly unauthorized: boolean;
  /** 出错前已经拿到的那些行：调用方可以先用这批。 */
  readonly partial?: SubmissionRecord[];
  /** 出错时服务端报过的待审总数（partial 与之不等时，界面要说明只加载了前一批）。 */
  readonly total?: number;

  constructor(message: string, code?: string, unauthorized = false, partial?: SubmissionRecord[], total?: number) {
    super(message);
    this.code = code;
    this.unauthorized = unauthorized;
    this.partial = partial;
    this.total = total;
  }
}

/** 与公开接口一致：没有超时时，后端不响应会让按钮永远转圈。 */
const ADMIN_TIMEOUT_MS = 30_000;

/**
 * 操作人署名。全站共用一把管理密钥，审计表里的 actor 只能来自这里：
 * 不填就记 'admin'，填了就写这个名字。只用于事后追责，不参与鉴权。
 */
export const adminOperator = {
  get: (): string => localStorage.getItem('zhidedeng.admin.operator') ?? '',
  set: (value: string) => { localStorage.setItem('zhidedeng.admin.operator', value.trim().slice(0, 40)); },
};

async function request<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const token = adminToken.get();
  if (!token) throw new AdminError('请先填写管理密钥', 'NO_TOKEN');
  // 批量审核一次要发 100 个 id，给的时间比普通请求宽。
  const timeout = AbortSignal.timeout(ADMIN_TIMEOUT_MS);
  const response = await fetch(path, {
    method: init.method ?? 'GET',
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    headers: {
      authorization: `Bearer ${token}`,
      // HTTP 头只能是 Latin-1：中文署名必须百分号编码，否则 fetch 直接抛
      // 「Cannot convert argument to a ByteString」。服务端解码后再落库。
      ...(adminOperator.get() ? { 'x-operator': encodeURIComponent(adminOperator.get()) } : {}),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }).catch((error: unknown) => {
    if (timeout.aborted && !init.signal?.aborted) throw new AdminError('请求超时，请稍后重试', 'TIMEOUT');
    throw new AdminError(error instanceof Error && error.name === 'AbortError' ? '请求已取消' : '网络连接失败，请稍后再试');
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const unauthorized = response.status === 401 || response.status === 403;
    if (unauthorized) adminToken.clear();
    // 404 在这里几乎总是「nginx 把 /api/admin/ 挡了」，而不是接口真的不存在。
    // 不解释的话，运维只会看到「请求失败（404）」然后去翻后端日志。
    const message = response.status === 404
      ? '管理接口未对公网开放。请从服务器本机访问，或先建 SSH 隧道：ssh -L 8787:127.0.0.1:8787 <主机>，然后打开 http://127.0.0.1:8787/admin'
      : payload?.error?.message ?? `请求失败（${response.status}）`;
    throw new AdminError(message, payload?.error?.code, unauthorized);
  }
  return payload as T;
}

export interface AdminAuditRow {
  id: string;
  /** 请求头 x-operator；没带就是 'admin'。 */
  actor: string;
  ip: string;
  action: string;
  target: string;
  detail: unknown;
  at: string;
}
export interface PendingSubmissions {
  items: SubmissionRecord[];
  total: number;
}

export interface AdminPostRow {
  id: string;
  kind: Post['kind'];
  title: string;
  summary: string;
  authorHandle: string | null;
  stationSlug: string | null;
  modelSlug: string | null;
  publishedAt: string;
  status: Post['status'];
  /** 非空表示这一条是「某篇文章的新版本」，不是一篇新文章。 */
  editOf?: string | null;
  /** 被修改的那篇文章当前的标题，给审核员认人用。 */
  targetTitle?: string | null;
  /** 相对线上版本变了哪几个字段（标题/摘要/正文/关联项）。 */
  changedFields?: string[];
  /** 正文：审核台要能展开看全文，不能只凭标题摘要点通过。 */
  body?: string;
  /** 文章当前是第几版。>1 才有「撤销上次修改」可言。 */
  contentVersion?: number;
}

export interface AdminInviteCode {
  id: string;
  /** 前 10 位 + 省略号。明文不可回读，认码只能靠它。 */
  codePrefix: string;
  note: string | null;
  /** null = 不限次数。 */
  maxUses: number | null;
  usedCount: number;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface AdminDeletedAccount {
  handle: string;
  createdAt: string;
  deletedAt: string;
  postCount: number;
}

export interface AdminHiddenComment {
  id: string;
  targetType: 'post' | 'station';
  targetId: string;
  targetLabel: string;
  /** 正文前 40 字（与举报列表同口径）。 */
  content: string;
  /** 隐藏的时刻；取消隐藏即从列表消失。 */
  hiddenAt: string;
}

export interface AdminReport {
  id: string;
  targetType: 'post' | 'station' | 'comment';
  targetId: string;
  reporterHandle: string;
  reason: string;
  detail: string | null;
  status: 'open' | 'resolved' | 'dismissed';
  createdAt: string;
  handledAt: string | null;
  targetAlive: boolean;

  /** 被举报的评论当前是否被隐藏。仅评论目标有值，其余为 null。 */
  targetHidden: boolean | null;
  targetLabel: string;
  /** 举报那一刻文章是第几版；与 currentVersion 不同说明内容已经改过。 */
  targetVersion: number | null;
  currentVersion: number | null;
}

export interface BatchReviewResult {
  id: string;
 /**审核后的状态：approved/rejected/superseded（被同批其他版本替代，不算失败）。只回这两个字段，不回整条记录（500条时那是295KB 的无用载荷）。 */
  status?: string;
  /** 服务端写入的审核理由，例如「站点已不存在，视为已下架」。 */
  reason?: string | null;
  /** 服务端逐条独立事务，单条失败不改变 HTTP 状态码，只能从 results 里读。 */
  error?: { status: number; code: string; message: string };
}

export interface RemovedStation {
  slug: string;
  removedAt: string;
  /** 站名：只给 slug 的话，误下架后认不出是哪个站。 */
  name: string;
  url: string | null;
  /** 是否有可退回的上一版投稿快照（没有就别显示按钮，免得点下去 409）。 */
  hasRevert: boolean;
}
/** 已下架的文章。和站点不同，文章没有 slug，用 id 指代。 */
/**
 * 有投稿快照、可以「退回上一版」的站点。
 * 和 RemovedStation 分开：这个列表**不分上下架状态**，误批一条在线站的新投稿
 * 也要能退回去。
 */
export interface RevertibleStation {
  slug: string;
  name: string;
  url: string | null;
  removedAt: string | null;
  /** 最近一次可退回投稿的审核时间。 */
  snapshotAt: string | null;
}
export interface RemovedPost {
  id: string;
  removedAt: string;
  /** 标题：只给 id 的话，误下架后管理员认不出该恢复哪一篇。 */
  title: string;
  authorHandle: string | null;
}

export const admin = {
  getSubmissionState: (signal?: AbortSignal) => request<AdminSubmissionStateResponse>('/api/admin/submissions/state', { signal }),
  /**
   * 按页取投稿。服务端单页上限 50，批次上限 500，所以必须翻页：
   * 只读第一页会让「全部通过」漏掉其余条目，而界面上看不出来。
   */
  listSubmissions: (status: string, signal?: AbortSignal) =>
    request<PendingSubmissions>(`/api/admin/submissions?status=${encodeURIComponent(status)}&pageSize=50`, { signal }),
  listAllSubmissions: async (status: string, signal?: AbortSignal): Promise<SubmissionRecord[]> => {
    const pageSize = 50;
    const all: SubmissionRecord[] = [];
    const seen = new Set<string>();
    // 页数上限按 total 动态算：写死 20 页（1000 条）时，超出部分被静默丢掉，
    // 「全部通过」会漏条目而界面上完全看不出来。
    let maxPages = MAX_PAGES;
    // 绝对上限：maxPages 会随 total 一起长，而 total 是服务端说的。真给一个
    // total=100000 的响应，光算页数就会串行发 2001 个请求、渲染 10 万行，
    // 用户等死、服务端被打爆。超过这么多页就封顶。
    let maxTotal = 0;
    let lastTotal = 0;
    // 连续几页一个新 id 都没带来，就是在服务端游标里原地打转（见下面判定）。
    let stalePages = 0;
    for (let page = 1; page <= maxPages; page += 1) {
      const chunk = await request<PendingSubmissions>(
        `/api/admin/submissions?status=${encodeURIComponent(status)}&pageSize=${pageSize}&page=${page}`, { signal },
      );
      // total 恰好是 pageSize 整数倍时（1000 条 = 20 个满页）没有短页可探，
      // 循环会在最后一页走完——循环外有 `all.length >= maxTotal` 兜底正常返回，
      // 所以这里不需要再多留一页。
      if (page === 1) maxPages = Math.min(HARD_MAX_PAGES, Math.max(MAX_PAGES, Math.ceil(chunk.total / pageSize)));
      // 取各页 total 的最大值来做「取没取满」的判断：用最后一页的 total 会和
      // all.length 不同口径——翻页期间 total 上涨（新投稿）会把真超量误判成
      // 停滞，total 下跌会把慢漂误判成「条数过多」。
      maxTotal = Math.max(maxTotal, chunk.total);
      lastTotal = chunk.total;
      // 翻页之间有人在审核（或有人撤稿），后一页可能重发上一条、也可能把后面
      // 的行往前挤。不去重这里既会多出重复项（按钮和横幅按行数计，管理员看到
      // 「(103)」其实只有 100 条），也会让判停被重复条目凑满而提前收工。
      const before = all.length;
      for (const item of chunk.items) {
        if (!seen.has(item.id)) { seen.add(item.id); all.push(item); }
      }
      // 判停只认「这一页没装满」：这是这一页之后确实没有行了的唯一可靠信号。
      // 不要用 seen.size >= chunk.total——total 是服务端每页现算的待审数，翻页
      // 期间别人审核就会让它变小，于是拿「已经取到的（含刚被别人审掉的陈旧行）」
      // 去比「现在的待审数」，会在窗口回移时提前收工、静默漏掉整段还没读到的行。
      if (chunk.items.length < pageSize) return all;
      // 连续三页一条新记录都没带来，就是在原地打转（窗口被反复重置）。早点报错
      // 让管理员重新加载，别空转满页数上限再把压力压给服务端。
      stalePages = all.length === before ? stalePages + 1 : 0;
      if (stalePages >= 3) {
        // 同样把已取到的行带回去：停滞时不带 partial 的话，页面仍只剩错误和
        // 骨架屏，管理员既看不到也审不了——那正是上一批修掉的死路。
        // 停滞时带最后一页的 total：那是服务端最近一次报的待审数，比翻页期间
        // 出现过的最大值更接近「现在还剩多少」。
        throw new AdminError(
          `待审列表翻页停滞在 ${all.length} 条，请重新加载后再试`, 'STALLED', false, all, lastTotal,
        );
      }
    }
    // 走到这里是「翻到页数上限还没遇到短页」。先看一眼是不是已经取满了：
    // total 恰好等于上限（2050 = 41 个满页）时，每页都装满、没有短页可探，
    // 循环正常走完——这时候抛「条数过多」是冤枉的，数据其实一条不少。
    if (all.length >= maxTotal) return all;
    // 真没取满：不再按 all.length 猜是超量还是停滞（那个判断会随重叠量在
    // 2049/2050 间抖动）；停滞由循环里「连续三页零新增」单独报。把两个数都
    // 报出来，并把取到的行经 partial 交回调用方，管理员能先审这批再重载。
    throw new AdminError(
      `待审列表翻到页数上限：已取 ${all.length} 条，翻页时服务端最多报过 ${maxTotal} 条，请重新加载后再试`,
      'TOO_MANY', false, all, maxTotal,
    );
  },
  reviewSubmission: (id: string, status: 'approved' | 'rejected', reason?: string) =>
    request<SubmissionRecord>(`/api/admin/submissions/${encodeURIComponent(id)}/review`, {
      method: 'POST', body: { status, ...(reason ? { reason } : {}) },
    }),
  batchReview: (ids: string[], status: 'approved' | 'rejected', reason?: string) =>
    request<{ results: BatchReviewResult[] }>('/api/admin/submissions/batch-review', {
      method: 'POST', body: { ids, status, ...(reason ? { reason } : {}) },
    }),
  // 隐藏/恢复一条评论。举报页签里直接处置评论：原来只能下架整篇文章，
  // 而「一条评论有问题」最常见，处置手段不该比问题本身更重。
  hideComment: (id: string, hidden: boolean) =>
    request<{ id: string; hidden: boolean }>(`/api/admin/comments/${encodeURIComponent(id)}/hide`, { method: 'POST', body: { hidden } }),
  // 撤销最近一次站点投稿上线：整包替换不可逆，误批会删掉报价历史。
  // cursor 用于「加载更早的隐藏评论」：取消隐藏会把条目移出集合，用 offset 翻页
  // 会整段跳过，所以这份列表必须按游标（与举报列表同因）。
  listHiddenComments: (signal?: AbortSignal, pageSize = 20, cursor?: string | null) =>
    request<{ items: AdminHiddenComment[]; total: number; pageSize: number; nextCursor: string | null }>(
      `/api/admin/comments/hidden?pageSize=${pageSize}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { signal },
    ),
  revertStation: (slug: string) =>
    request<{ slug: string; restoredName: string; offerCount: number }>(`/api/admin/stations/${encodeURIComponent(slug)}/revert`, { method: 'POST' }),
  // 撤销最近一次编辑上线：误批之后退回上一版，而不是只能下架。
  revertRevision: (id: string) =>
    request<{ postId: string; restoredVersion: number; title: string }>(`/api/admin/posts/${encodeURIComponent(id)}/revert`, { method: 'POST' }),
  // 已注销账号：只读列表 + 恢复。管理员不能代用户注销（没有可代持的凭据）。
  listDeletedAccounts: (signal?: AbortSignal) =>
    request<{ items: AdminDeletedAccount[] }>('/api/admin/accounts/deleted', { signal }),
  restoreAccount: (handle: string) =>
    request<{ handle: string; restored: true }>(`/api/admin/accounts/${encodeURIComponent(handle)}/restore`, { method: 'POST' }),
  // 加减 Token：理由必填（流水就是审计日志）。
  adjustTokens: (handle: string, delta: number, memo: string) =>
    request<{ handle: string; balance: number }>(`/api/admin/accounts/${encodeURIComponent(handle)}/tokens`, {
      method: 'POST', body: { delta, memo },
    }),
  // 已上线文章会越攒越多，服务端按页返回；列表不再带正文（单篇上限 10 万字）。
  // 自动通过是个「决定内容是否绕开人工」的开关，原来只能在 README 里用 curl 打开，
  // 审核台看不到它，开过的人也很容易忘记关。
  // 账号运维：禁用/启用、重置密码。原来只能手打 curl，用户名打错还会改到别人账号。
  setUserDisabled: (handle: string, disabled: boolean) =>
    request<{ handle: string; disabled: boolean }>(`/api/admin/users/${encodeURIComponent(handle)}/disable`, { method: 'POST', body: { disabled } }),
  resetPassword: (username: string, newPassword: string) =>
    request<{ ok: true; handle: string; revokedSessions: number; revokedAgentTokens: number }>(
      '/api/admin/accounts/reset-password', { method: 'POST', body: { username, newPassword } },
    ),
  // 邀请码管理：明文只在签发响应里出现一次，库里只有哈希与前缀，所以界面必须
  // 在签发当场把明文交给管理员复制；之后再进这个页签只能看到元数据。
  listInviteCodes: (signal?: AbortSignal, offset = 0) =>
    request<{ items: AdminInviteCode[]; total: number }>(
      offset > 0 ? `/api/admin/invite-codes?offset=${offset}` : '/api/admin/invite-codes', { signal },
    ),
  // count>1 走批量：明文列表只在签发当场返回一次，形状与单张不同。
  createInviteCode: ((input: { note?: string; maxUses?: number | null; expiresAt?: string | null; count?: number }) =>
    request<{ code: string; inviteCode: AdminInviteCode } | { codes: string[]; inviteCodes: AdminInviteCode[] }>(
      '/api/admin/invite-codes', { method: 'POST', body: input },
    )) as {
    (input: { note?: string; maxUses?: number | null; expiresAt?: string | null; count?: 1 }): Promise<{ code: string; inviteCode: AdminInviteCode }>;
    (input: { note?: string; maxUses?: number | null; expiresAt?: string | null; count: number }): Promise<{ codes: string[]; inviteCodes: AdminInviteCode[] }>;
  },
  revokeInviteCode: (id: string) =>
    request<{ inviteCode: AdminInviteCode }>(`/api/admin/invite-codes/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),
  getSettings: (signal?: AbortSignal) => request<{ autoApprove: boolean }>('/api/admin/settings', { signal }),
  // 操作记录：谁、什么时候、对什么、做了什么。分页用游标（按 at,rowid 倒序）。
  listAudit: (cursor?: string | null, signal?: AbortSignal, filter?: { action?: string; actor?: string }) => {
    const query = new URLSearchParams({ pageSize: '30' });
    if (cursor) query.set('cursor', cursor);
    if (filter?.action) query.set('action', filter.action);
    if (filter?.actor) query.set('actor', filter.actor);
    return request<{ items: AdminAuditRow[]; nextCursor: string | null }>(
      `/api/admin/audit?${query.toString()}`, { signal },
    );
  },
  setAutoApprove: (autoApprove: boolean) =>
    request<{ autoApprove: boolean }>('/api/admin/settings', { method: 'POST', body: { autoApprove } }),
  listPosts: (status: string, page = 1, signal?: AbortSignal) =>
    request<{ items: AdminPostRow[]; total: number; page: number; pageSize: number }>(
      `/api/admin/posts?status=${encodeURIComponent(status)}&page=${page}`,
      { signal },
    ),
  // 拒绝必须带理由，与服务端的强制校验保持一致（不带会被 400 挡回来）。
  reviewPost: (id: string, status: 'approved' | 'rejected', reason?: string) =>
    request<{ id: string; status: string }>(`/api/admin/posts/${encodeURIComponent(id)}/review`, {
      method: 'POST', body: { status, ...(reason ? { reason } : {}) },
    }),
  // 已发布文章的撤回与恢复。撤回是软删除，正文一直留着，误操作能直接救回来。
  withdrawPost: (id: string) =>
    request<{ id: string; removed: true }>(`/api/admin/posts/${encodeURIComponent(id)}/withdraw`, { method: 'POST', body: {} }),
  restorePost: (id: string) =>
    request<{ id: string; restored: true }>(`/api/admin/posts/${encodeURIComponent(id)}/restore`, { method: 'POST', body: {} }),
  listRemovedPosts: (signal?: AbortSignal) => request<{ items: RemovedPost[] }>('/api/admin/posts/removed', { signal }),
  listReports: (status: string, pageSize: number, cursor: string | null, signal?: AbortSignal) =>
    request<{ items: AdminReport[]; total: number; pageSize: number; nextCursor: string | null }>(
      `/api/admin/reports?status=${encodeURIComponent(status)}&pageSize=${pageSize}${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
      { signal },
    ),
  resolveReport: (id: string, status: 'resolved' | 'dismissed', note?: string) =>
    request<{ id: string; status: string }>(`/api/admin/reports/${encodeURIComponent(id)}/resolve`, {
      method: 'POST', body: { status, ...(note ? { note } : {}) },
    }),
  listRemovedStations: (signal?: AbortSignal) => request<{ items: RemovedStation[] }>('/api/admin/stations/removed', { signal }),
  listRevertibleStations: (signal?: AbortSignal) => request<{ items: RevertibleStation[] }>('/api/admin/stations/revertible', { signal }),
  restoreStation: (slug: string) =>
    request<{ slug: string; restored: true }>(`/api/admin/stations/${encodeURIComponent(slug)}/restore`, { method: 'POST', body: {} }),
};
