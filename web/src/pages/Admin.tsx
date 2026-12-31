import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { feishuHostnameKey } from '@zhidedeng/shared';
import type { Station, SubmissionRecord } from '@zhidedeng/shared';
import { admin, adminOperator, adminToken, AdminError } from '../admin';
import type { AdminAuditRow, AdminDeletedAccount, AdminHiddenComment, AdminInviteCode, AdminPostRow, AdminReport, RemovedPost, RemovedStation, RevertibleStation } from '../admin';
import { displayTime } from '../format';
import { Skeleton } from '../components/AsyncView';
import ConfirmButton from '../components/ConfirmButton';
import { useCatalog } from '../state';

/** 已隐藏评论每页条数。跟服务端 /api/admin/comments/hidden 的上限（50）取满；没翻完时给「加载更早的隐藏评论」按游标追加，并显示「已显示最近 N 条，共 M 条」。 */
const HIDDEN_PAGE_SIZE = 50;

/** 举报每页条数。跟服务端 /api/admin/reports 的上限（50）留出余量。 */
const REPORTS_PAGE_SIZE = 20;

/** 服务端 ids 模式的单批上限，与 submissions.ts 的 schema 保持一致。 */
const BATCH_REVIEW_LIMIT = 100;

const KIND_LABEL: Record<string, string> = { station: '站点', model: '模型', post: '文章' };
const TARGET_LABEL: Record<string, string> = { post: '文章', station: '站点', comment: '评论' };
const CHANNEL_LABEL: Record<string, string> = { feishu: '飞书', agent: 'Agent', web: '站内' };
/** 常见驳回原因。Agent 通道必须给理由，点一下就填上，省得每次手打。 */
const REJECT_PRESETS = ['报价与页面不一致', '站点无法访问', '与已有投稿重复', '内容含广告或推荐语', '字段填写有误'];

/** 投稿内容摘要：待审列表要能一眼看出这条改的是什么。 */
function summarize(submission: SubmissionRecord): string {
  const payload = submission.payload as Record<string, unknown> | null;
  if (!payload || typeof payload !== 'object') return '';
  if (submission.action === 'remove') return `下架 ${String(payload.slug ?? '')}`;
  const name = payload.name ?? payload.title;
  const url = payload.url;
  if (typeof name === 'string' && typeof url === 'string') return `${name} · ${url}`;
  if (typeof name === 'string') return name;
  return typeof payload.slug === 'string' ? payload.slug : '';
}

/**
 * 这条投稿对上线的实际影响。
 *
 * 审核一个站点投稿时，物化是**整包替换**：报价先全删再按投稿重插，
 * 描述、支付方式也是覆盖写。原来这里只显示「名称 · URL」，审核员看不到
 * 「这一通过会删掉多少条报价、把描述换成另一段」，只能靠域名眼熟做判断。
 *
 * 列表接口不返回 offers（只有 lowestRate 汇总），所以这里按条数 + 最低倍率
 * 的变化给出提示，不做逐条 diff——那需要新接口，等真有审核量再说。
 */
function impact(submission: SubmissionRecord, current: Station | undefined): string[] {
  const payload = submission.payload as Record<string, unknown> | null;
  if (!payload || typeof payload !== 'object') return [];
  const offers = Array.isArray(payload.offers) ? payload.offers as Array<{ modelSlug?: unknown; rate?: unknown }> : null;
  if (!offers) return [];
  const rates = offers.map(offer => Number(offer.rate)).filter(rate => Number.isFinite(rate));
  const lowest = rates.length ? Math.min(...rates) : null;
  if (!current) return [`新建站点，提交 ${offers.length} 条报价`];
  const lines = [`更新已有站点：报价将被整包替换为 ${offers.length} 条`];
  if (lowest !== null && current.lowestRate !== null && lowest !== current.lowestRate) {
    lines.push(`最低倍率 ${current.lowestRate}x → ${lowest}x`);
  }
  if (typeof payload.description === 'string' && payload.description !== current.description) {
    lines.push(`描述将被覆盖：${payload.description.slice(0, 60)}${payload.description.length > 60 ? '…' : ''}`);
  }
  return lines;
}

/** 禁用/启用、重置密码。两件都是「账号层面」的运维动作，与加减 Token 放同一页。 */
function AccountOps() {
  const [target, setTarget] = useState('');
  const [disabled, setDisabled] = useState(true);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();

  async function run(task: () => Promise<string>) {
    setBusy(true); setError(undefined); setMessage(undefined);
    try { setMessage(await task()); } catch (cause) { setError((cause as Error).message); } finally { setBusy(false); }
  }

  return (
    <section className="module page" aria-label="账号运维">
      <h2 className="section-title">账号运维</h2>
      <p className="hint">禁用会立刻踢掉该账号的所有会话；重置密码会同时吊销会话与 Agent 凭证（密码本身不会被记录）。</p>
      <div className="field">
        <label className="field-label" htmlFor="ops-handle">用户名</label>
        <input id="ops-handle" value={target} maxLength={64} onChange={event => setTarget(event.target.value.trim())} placeholder="注册时的用户名" />
      </div>
      <div className="tags">
        <ConfirmButton
          label="禁用账号" tone="red" busy={busy}
          description={`禁用 ${target || '（请先填用户名）'} 后，该账号立刻下线且无法登录。确认？`}
          confirmLabel="确认禁用"
          onConfirm={async () => { await run(async () => { await admin.setUserDisabled(target, true); return `已禁用 ${target}`; }); }}
        />
        <button
          type="button" className="btn btn-small btn-ghost" disabled={busy || !target}
          onClick={() => run(async () => { await admin.setUserDisabled(target, false); return `已恢复 ${target}`; })}
        >
          恢复账号
        </button>
      </div>
      <div className="field">
        <label className="field-label" htmlFor="ops-password">新密码</label>
        <input
          id="ops-password" type="password" value={password} maxLength={128} autoComplete="new-password"
          onChange={event => setPassword(event.target.value)}
        />
      </div>
      <ConfirmButton
        label="重置密码" tone="red" busy={busy || !target || password.length === 0}
        description={`把 ${target || '（请先填用户名）'} 的密码改成新密码，并吊销该账号全部会话与 Agent 凭证。确认？`}
        confirmLabel="确认重置"
        onConfirm={async () => {
          await run(async () => {
            const result = await admin.resetPassword(target, password);
            setPassword('');
            return `已重置 ${result.handle}：吊销 ${result.revokedSessions} 个会话、${result.revokedAgentTokens} 个 Agent 凭证`;
          });
        }}
      />
      {error && <p className="form-error" role="alert">{error}</p>}
      {message && <p className="form-success" role="status">{message}</p>}
    </section>
  );
}

type Tab = 'submissions' | 'posts' | 'published' | 'removed' | 'removedPosts' | 'revertible' | 'reports' | 'accounts' | 'invites' | 'audit';

/**
 * 手动加减 Token。只用于补偿与扣回——理由必填，因为流水就是审计日志，
 * 一条没有理由的负数事后没人解释得清。
 */
function TokenAdjust({ handle: fixedHandle = '' }: { handle?: string }) {
  // 从已注销列表进来时 handle 固定；从页面顶部进来时手填（活跃账号也要能补发）。
  const [open, setOpen] = useState(false);
  const [handle, setHandle] = useState(fixedHandle);
  // 表单 id 必须唯一：页面上会同时有多份这个表单（顶部一份 + 每个已注销账号一份），
  // 用 handle 拼 id 会在 handle 为空时撞成同一个，label 指到别人家的输入框。
  const uid = useId();
  const deltaId = `${uid}-delta`;
  const memoId = `${uid}-memo`;
  const handleId = `${uid}-handle`;
  const [delta, setDelta] = useState('');
  const [memo, setMemo] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);

  async function apply(event: FormEvent) {
    event.preventDefault();
    const value = Number(delta);
    if (!handle.trim()) return setMessage({ ok: false, text: '请填写用户名' });
    if (!Number.isInteger(value) || value === 0) return setMessage({ ok: false, text: '请填写一个非零整数' });
    if (!memo.trim()) return setMessage({ ok: false, text: '必须填写理由' });
    setBusy(true);
    try {
      // 大小写不转：服务端按 usernameKey（小写）查，输入原样传过去就好，
      // 响应里的 handle 是账号的规范写法，回显用它。
      const result = await admin.adjustTokens(handle.trim(), value, memo.trim());
      setMessage({ ok: true, text: `已调整，当前余额 ${result.balance}` });
      setDelta(''); setMemo('');
    } catch (error) {
      setMessage({ ok: false, text: (error as Error).message });
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <div className="tags">
        <button type="button" className="btn btn-small btn-ghost" onClick={() => setOpen(true)}>
          {fixedHandle === '' ? '按用户名调整 Token' : '调整 Token'}
        </button>
      </div>
    );
  }
  return (
    <form onSubmit={apply} noValidate>
      <div className="field-row">
        {fixedHandle === '' && (
          <div className="field">
            <label className="field-label" htmlFor={handleId}>用户名</label>
            <input id={handleId} value={handle} onChange={event => setHandle(event.target.value)} />
          </div>
        )}
        <div className="field">
          <label className="field-label" htmlFor={deltaId}>增减（负数＝扣回）</label>
          <input id={deltaId} value={delta} onChange={event => setDelta(event.target.value)} inputMode="numeric" />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={memoId}>理由（必填）</label>
          <input id={memoId} value={memo} onChange={event => setMemo(event.target.value)} maxLength={200} />
        </div>
      </div>
      {message && <p className={message.ok ? 'form-success' : 'form-error'}>{message.text}</p>}
      <div className="tags">
        <button type="submit" className="btn btn-small btn-red" disabled={busy}>{busy ? '提交中…' : '确认调整'}</button>
        <button type="button" className="btn btn-small btn-ghost" onClick={() => setOpen(false)}>取消</button>
      </div>
    </form>
  );
}

/** 编辑稿「改动了什么」的中文名，只给审核员一个大概，不需要精确到字符。 */
const FIELD_LABEL: Record<string, string> = { title: '标题', summary: '摘要', body: '正文', stationSlug: '关联站点', modelSlug: '关联模型' };

export default function Admin() {
  const [token, setToken] = useState(adminToken.get());
  /**
   * 会话代际。每次退出/换密钥都 +1，异步回调据此判断自己是不是上一个会话的遗留。
   *
   * 不能用密钥字符串本身当代际：退出后用**同一个**密钥重进，字符串没变，
   * 上一会话的翻页响应照样会落进新列表（实测 20 条变 40 条）。
   */
  const sessionRef = useRef(0);
  // 动作尾巴里的 load(tab) 不带 signal 时，代次闸只挡得住「发起」——已在途的那次
  // 仍会落地写进新会话。给它一只随退出中止的 controller，承诺才是真的。
  // 同一会话内复用同一只（不逐次中止），否则连续两个动作会把前一个的重取掐成
  // 「请求已取消」的错误横幅。
  const tailAbort = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState('');
  const [tab, setTab] = useState<Tab>('submissions');
  const [submissions, setSubmissions] = useState<SubmissionRecord[]>();
  // 翻到页数上限时只加载了前一批：这里记住服务端报过的总数，页签上显示
  // 「已加载/总数」——只显示 (2050) 会被读成「待审一共就 2050 条」。
  const [pendingTotal, setPendingTotal] = useState<number>();
  // 封顶提示单独一条：放进 error 会被后续的批量审核结果覆盖掉（load 在
  // approveAll 之后还会再跑一次），用户就再也看不到「只加载了前一批」。
  const [cappedNotice, setCappedNotice] = useState<string>();
  const [posts, setPosts] = useState<AdminPostRow[]>();
  const [removed, setRemoved] = useState<RemovedStation[]>();
  const [revertible, setRevertible] = useState<RevertibleStation[]>();
  // 已注销账号。管理员在这里能看到「谁走了」，并决定要不要恢复。
  const [deletedAccounts, setDeletedAccounts] = useState<AdminDeletedAccount[]>();
  // 邀请码。列表只有前缀与元数据；明文在签发那一刻由接口返回一次，只活在
  // 页面状态里（issuedInvite），切走/刷新就没了——库里本来就只有哈希。
  const [invites, setInvites] = useState<AdminInviteCode[]>();
  // 翻页响应落地时要比对「当前已渲染条数」，而闭包里的 invites 可能是上一次渲染
  // 的旧值——用 ref 兜住最新列表，才能判断 offset 窗口是否还对得上。
  const invitesRef = useRef<AdminInviteCode[] | undefined>(undefined);
  // loadMorePosts 要按「当前真正渲染了多少条」判断这一页有没有带来新数据，闭包里的
  // posts/published 可能是上一次渲染的旧值——与 invitesRef 同一手法。
  const postListsRef = useRef<{ pending: AdminPostRow[]; approved: AdminPostRow[] }>({ pending: [], approved: [] });
  // 服务端只回最近 200 张（limit 可调）；total 用来在列表尾巴说清「只看了最近 N 张」。
  // 更早的用「加载更早的」按 offset 翻，不靠把 limit 调到 500 一次拿完。
  const [inviteTotal, setInviteTotal] = useState(0);
  const [moreInvites, setMoreInvites] = useState(false);
  const [inviteNote, setInviteNote] = useState('');
  const [inviteMaxUses, setInviteMaxUses] = useState('');
  // 批量签发：一次最多 20 张；明文列表和单张一样只在签发当场存在页面状态里。
  const [inviteCount, setInviteCount] = useState('1');
  const [issuedInvites, setIssuedInvites] = useState<string[]>();
  const [inviteExpires, setInviteExpires] = useState('');
  const [issuedInvite, setIssuedInvite] = useState<string>();
  // 签发用自己的忙碌位：页级 busy 会被同页的吊销确认等动作共用，
  // 借它显示「签发中…」就成了没在签发却写着签发中（文案与动作不符）。
  const [inviteBusy, setInviteBusy] = useState(false);
  const [removedPosts, setRemovedPosts] = useState<RemovedPost[]>();
  const [published, setPublished] = useState<AdminPostRow[]>();
  // 文章列表按页加载：已上线文章会一直增长，服务端也不再返回正文。
  const [postTotals, setPostTotals] = useState<{ pending: number; approved: number }>({ pending: 0, approved: 0 });
  const [postPages, setPostPages] = useState<{ pending: number; approved: number }>({ pending: 1, approved: 1 });
  const [reports, setReports] = useState<AdminReport[]>();
  // 已隐藏的评论：取消隐藏的入口（举报处置掉之后，误伤的仍能从这里救回）。
  const [hiddenComments, setHiddenComments] = useState<AdminHiddenComment[]>();
  const [hiddenTotal, setHiddenTotal] = useState(0);
  // 下一页游标与「加载更早」的在途标记：这份列表按 hiddenAt+rowid 游标翻页。
  const [hiddenCursor, setHiddenCursor] = useState<string | null>(null);
  const [moreHidden, setMoreHidden] = useState(false);
  // 举报是唯一会无限增长的列表，必须分页。用**游标**而不是页码：
  // offset 在「翻页期间有人新提交举报」时会重复上一条、并永久漏掉真正该出现的那条。
  const [reportTotal, setReportTotal] = useState(0);
  const [reportCursor, setReportCursor] = useState<string | null>(null);
  const [moreReports, setMoreReports] = useState(false);
  // 自动通过状态：常驻显示。开着的时候「待审投稿 0」并不代表同步正常。
  const [autoApprove, setAutoApprove] = useState<boolean>();
  // 操作记录：谁在什么时候对什么做了什么。只追加，不可编辑。
  const [auditRows, setAuditRows] = useState<AdminAuditRow[]>();
  const [auditCursor, setAuditCursor] = useState<string | null>(null);
  const [moreAudit, setMoreAudit] = useState(false);
  // 操作记录筛选：auditFilter 是已应用的筛选（驱动取数），两个 draft 是输入框草稿。
  // 分开存是因为「边打字边重取」会把半截前缀的请求打出去。
  const [auditFilter, setAuditFilter] = useState<{ action?: string; actor?: string }>({});
  const [auditActionDraft, setAuditActionDraft] = useState('');
  const [auditActorDraft, setAuditActorDraft] = useState('');
  const [operator, setOperator] = useState(adminOperator.get);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  // 驳回理由会写进 submissions.reason，作者在 /me 能看到；不填就只显示「已驳回」。
  const [rejecting, setRejecting] = useState<string>();
  const [reasons, setReasons] = useState<Record<string, string>>({});
  // 文章页签单独一套。文章 id 与投稿 id 在「站内投稿物化」时是同一个值，
  // 共用一张 map 会让两个页签互相 prefetch 对方的输入。
  const [rejectingPost, setRejectingPost] = useState<string>();
  const [postReasons, setPostReasons] = useState<Record<string, string>>({});
  const [openReportId, setOpenReportId] = useState<string>();
  const [reportNotes, setReportNotes] = useState<Record<string, string>>({});
  // 理由必填错误要有就地播报，不能只写在页面顶部的通用错误里：
  // 读屏用户停在输入框上，听不到别处的错误。
  const [postReasonError, setPostReasonError] = useState<string>();
  const postReasonRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (rejectingPost) postReasonRef.current?.focus();
  }, [rejectingPost]);

  function clearPostReason(id: string) {
    setPostReasons((current) => { const { [id]: _removed, ...rest } = current; return rest; });
    setPostReasonError(undefined);
  }
  // reload 用来在恢复/下架/审核通过后失效目录缓存：否则公开页要手动刷新浏览器
  // 才看得到刚恢复的站点，用户会以为操作没生效。
  const { stationBySlug, reload: reloadCatalog } = useCatalog();

  function tailSignal(generation: number) {
    // 调用方的会话已经过期时，直接给一只已中止的信号：写不进状态，也不会把
    // 新建的 controller 占住——下一个动作要拿到的是干净的。
    if (sessionRef.current !== generation) {
      const stale = new AbortController();
      stale.abort();
      return stale.signal;
    }
    if (!tailAbort.current) tailAbort.current = new AbortController();
    return tailAbort.current.signal;
  }

  async function load(active: string, signal?: AbortSignal) {
    // 不在这里清错误：调用方可能刚设好一条操作结果，清掉就等于把它吞了。
    try {
      // 快速切页签时旧请求可能后到，覆盖当前页签的数据。
      // 每个分支各自写状态，中止后就不再落盘。
      if (active === 'submissions') {
        // 已下架站点列表在待审页也要用：审核卡片要能提示「通过就会重新上线」。
        admin.listRemovedStations(signal).then(data => { if (!signal?.aborted) setRemoved(data.items); }).catch(() => { /* 取不到只是少一条提示 */ });
        // 每次进待审页都读一次开关：它可能被别人用 curl 打开。
        admin.getSettings(signal).then(data => { if (!signal?.aborted) setAutoApprove(data.autoApprove); }).catch(() => { /* 开关读不到不影响审核 */ });
        try {
          const data = await admin.listAllSubmissions('pending', signal);
          if (!signal?.aborted) {
            setSubmissions(data);
            // 取全了就清掉上次封顶留下的总数与提示，页签回到裸计数。
            setPendingTotal(undefined);
            setCappedNotice(undefined);
          }
        } catch (caught) {
          // 翻页到上限时把已经拿到的先摆出来：只报错的话 2000 条以上待审会变成
          // 一页只有错误和骨架屏的死路，管理员既看不到也审不了。提示走独立一条，
          // 不上抛——上抛会被外层 catch 写进 error，随后又被批量审核的结果盖掉。
          const partial = caught instanceof AdminError ? caught.partial : undefined;
          if (!signal?.aborted && partial && partial.length > 0) {
            setSubmissions(partial);
            setPendingTotal(caught instanceof AdminError ? caught.total : undefined);
            setCappedNotice((caught as Error).message);
          } else {
            throw caught;
          }
        }
      }
      if (active === 'posts') {
        const data = await admin.listPosts('pending', 1, signal);
        if (!signal?.aborted) {
          setPosts(data.items);
          postListsRef.current.pending = data.items;
          setPostTotals(current => ({ ...current, pending: data.total }));
          setPostPages(current => ({ ...current, pending: 1 }));
        }
      }
      if (active === 'removed') {
        const data = (await admin.listRemovedStations(signal)).items;
        if (!signal?.aborted) setRemoved(data);
      }
      if (active === 'revertible') {
        const data = (await admin.listRevertibleStations(signal)).items;
        if (!signal?.aborted) setRevertible(data);
      }
      if (active === 'published') {
        const data = await admin.listPosts('approved', 1, signal);
        if (!signal?.aborted) {
          setPublished(data.items);
          postListsRef.current.approved = data.items;
          setPostTotals(current => ({ ...current, approved: data.total }));
          setPostPages(current => ({ ...current, approved: 1 }));
        }
      }
      if (active === 'removedPosts') {
        const data = (await admin.listRemovedPosts(signal)).items;
        if (!signal?.aborted) setRemovedPosts(data);
      }
      if (active === 'accounts') {
        const data = (await admin.listDeletedAccounts(signal)).items;
        if (!signal?.aborted) setDeletedAccounts(data);
      }
      if (active === 'invites') {
        const data = await admin.listInviteCodes(signal);
        if (!signal?.aborted) { setInvites(data.items); invitesRef.current = data.items; setInviteTotal(data.total); }
      }
      if (active === 'audit') {
        const data = await admin.listAudit(null, signal, auditFilter.action || auditFilter.actor ? auditFilter : undefined);
        if (!signal?.aborted) { setAuditRows(data.items); setAuditCursor(data.nextCursor); }
      }
      if (active === 'reports') {
        const data = await admin.listReports('open', REPORTS_PAGE_SIZE, null, signal);
        if (!signal?.aborted) {
          setReports(data.items);
          setReportTotal(data.total);
          setReportCursor(data.nextCursor);
        }
        // 已隐藏列表与举报同源同屏：隐藏的入口在举报卡上，出口也该在同处。
        const hidden = await admin.listHiddenComments(signal, HIDDEN_PAGE_SIZE);
        if (!signal?.aborted) {
          setHiddenComments(hidden.items);
          setHiddenTotal(hidden.total);
          setHiddenCursor(hidden.nextCursor);
        }
      }
    } catch (caught) {
      if (signal?.aborted) return;
      // 密钥缺失或被服务端拒绝：退回输入态。留在审核台上只会让用户
      // 对着一个空列表和一条「密钥无效」发呆。
      if (caught instanceof AdminError && (caught.code === 'NO_TOKEN' || caught.unauthorized)) {
        reset();
        // 退回输入态之后必须说明原因。只清空、不提示的话，用户看到的是
        // 「点了进入、输入框自己空了、什么都没发生」，会以为按钮坏了。
        setError(caught.code === 'NO_TOKEN' ? '请填写管理密钥' : '管理密钥无效，请重新输入');
        return;
      }
      setError((caught as Error).message);
    }
  }

  // 换密钥或切页时重新取数；密钥为空就停在输入态。
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    setSubmissions(undefined);
    setPendingTotal(undefined);
    setCappedNotice(undefined);
    setPosts(undefined);
    setHiddenComments(undefined);
    setHiddenCursor(null);
    postListsRef.current.pending = [];
    setRemoved(undefined);
    setRemovedPosts(undefined);
    setPublished(undefined);
    postListsRef.current.approved = [];
    setInvites(undefined);
    invitesRef.current = undefined;
    setInviteTotal(0);
    setMoreInvites(false);
    setIssuedInvite(undefined);
    setIssuedInvites(undefined);
    setReports(undefined);
    setReportTotal(0);
    setReportCursor(null);
    setMoreReports(false);
    // 切页签/换密钥时收起处理中的举报表单并丢掉备注：
    // 上一条举报的备注跟到另一条上，是很典型的误提交来源。
    setOpenReportId(undefined);
    setReportNotes({});
    void load(tab, controller.signal);
    return () => controller.abort();
    // 只在密钥或页签变化时重取；load 每次渲染都是新函数，不参与依赖。
  }, [token, tab]);

  /** 应用或清除操作记录筛选：整页重取第 1 页。会话闸与 tailAbort 管理同 effect 取数。 */
  async function reloadAudit(filter: { action?: string; actor?: string }) {
    const generation = sessionRef.current;
    tailAbort.current?.abort();
    const controller = new AbortController();
    tailAbort.current = controller;
    setAuditRows(undefined);
    setAuditCursor(null);
    try {
      const data = await admin.listAudit(null, controller.signal, filter.action || filter.actor ? filter : undefined);
      if (sessionRef.current !== generation) return;
      setAuditRows(data.items);
      setAuditCursor(data.nextCursor);
    } catch (caught) {
      // 被 reloadAudit 自己 abort 的旧请求（连续两次应用/先应用后清除）不是错误，
      // 不落提示；落了就是「请求已取消」的假错误条盖在正确结果上。
      if (controller.signal.aborted) return;
      if (sessionRef.current !== generation) return;
      if (caught instanceof AdminError && (caught.code === 'NO_TOKEN' || caught.unauthorized)) {
        // 与 load 同法：reset() 会连着把 error 清掉，这里补回原因句，
        // 否则密钥失效后应用筛选会被无声踢回输入态，像按钮坏了。
        reset();
        setError(caught.code === 'NO_TOKEN' ? '请填写管理密钥' : '管理密钥无效，请重新输入');
        return;
      }
      setError((caught as Error).message);
    }
  }

  /** 退出或密钥失效时把内存里的列表也清掉，不留残留数据。 */
  function reset() {
    sessionRef.current += 1;
    // 在途的尾巴重取一并中止；下一次动作再建新的 controller。
    tailAbort.current?.abort();
    tailAbort.current = null;
    setToken('');
    setSubmissions(undefined);
    setPendingTotal(undefined);
    setCappedNotice(undefined);
    setPosts(undefined);
    setHiddenComments(undefined);
    setHiddenCursor(null);
    postListsRef.current.pending = [];
    setRemoved(undefined);
    setRemovedPosts(undefined);
    setPublished(undefined);
    postListsRef.current.approved = [];
    // 操作记录也在退出时清掉：上一位看到的记录含 actor 与 IP，不该驻留到下一位
    // 首次重取落地之前。原先这三行写在 [token, tab] 的 effect 里，等于「重进才清」，
    // 与文档承诺的「退出即清」不符。
    setAuditRows(undefined);
    setAuditCursor(null);
    setMoreAudit(false);
    // 筛选条件也属于上一位的会话现场：留着的话重进后第一次取数就带着别人的筛选，
    // 新审核员看到的是「莫名少了一截」的列表。
    setAuditFilter({});
    setAuditActionDraft('');
    setAuditActorDraft('');
    // 隐藏评论的翻页在途标记同样要显式归位：只靠 finally 的代次判断，
    // 在途时退出或回包 401 就永远没人清，重进后按钮停在「加载中…」禁用态。
    setMoreHidden(false);
    setError(undefined);
    setMessage(undefined);
    // 翻页/处置类在途动作的 finally 按代次设闸（过期响应不再动状态），所以 busy
    // 必须由这里清掉：否则「在途时 401 / 点退出」重进后按钮永久禁用，页面上又没有
    // 任何说明，只能刷新页面恢复。
    setBusy(false);
    setInviteBusy(false);
    // 退出/换密钥时不能留着上一位审核员写的驳回理由。
    setRejecting(undefined);
    setRejectingPost(undefined);
    setReasons({});
    setPostReasons({});
    setPostReasonError(undefined);
    setReports(undefined);
    setReportTotal(0);
    setReportCursor(null);
    setMoreReports(false);
    setOpenReportId(undefined);
    setReportNotes({});
    // 邀请码同样要清：退出或密钥失效后，上一位审核员拿到的明文（issuedInvite）
    // 和列表不能留在组件里等下次 effect 顺带清掉。
    setInvites(undefined);
    invitesRef.current = undefined;
    setInviteTotal(0);
    setMoreInvites(false);
    setIssuedInvite(undefined);
    // 批量明文同理：reset 不清的话，下一位管理员解锁的首个 commit 会把上一位那批
    // 明文渲染出来（effect 要等这次 paint 之后才跑）——明文是「只显示一次」的秘密。
    setIssuedInvites(undefined);
  }

  function unlock(event: FormEvent) {
    event.preventDefault();
    const value = draft.trim();
    if (!value) return setError('请填写管理密钥');
    adminToken.set(value);
    setDraft('');
    setError(undefined);
    // 不在这里推进代际：进到这里之前一定先经过 reset()（退出或密钥失效），
    // 代际已经变过。两处都加会让人分不清哪一处才是真正的保护。
    setToken(value);
  }

  /**
   * 批量审核。服务端逐条独立事务，单条失败不改 HTTP 状态码，
   * 只把错误放进 results[].error——不看它就会把部分失败报成全部成功。
   */
  async function approveAll(only?: 'remove' | 'upsert') {
    // 批量审核一批要发好几个请求，中途退出/换密钥时这次批量就作废：
    // 不能让它的尾巴替新会话清 busy、或把已发出去的进度写成新会话的错误。
    const generation = sessionRef.current;
    // only 把「下架站点」和「新增/更新」分开批：下架请求通过之后站点就从线上
    // 消失，和「放一条投稿出去」是完全两种后果，混在一个「全部通过」里
    // 一点就是不可逆的删除。两个按钮各传一个值，没有「全量」入口了。
    //
    // 站点/模型必须排在文章前面：文章物化时要靠 hostname 反查站点 slug，
    // 站点还没通过的话 stationSlug 会落成 null。服务端只在单次请求内排序，
    // 超过 BATCH_REVIEW_LIMIT 时分块会把这个保证切断——所以在这里先排好，
    // 再按顺序切块，块间也保持依赖顺序（与服务端 orderByMaterializeDependency 同规则）。
    const ordered = (submissions ?? []).filter(item => !only || item.action === only).sort(
      (a, b) => Number(a.kind === 'post') - Number(b.kind === 'post'),
    );
    // 去重后再发：服务端也会去重，但这里的 unsent 是按 ids.length 算的，留着
    // 重复项就会一边少报结果、一边多报「未发出」，两边对不上。列表理论上不含
    // 重复 id，这里是把契约写死而不是指望上游。
    const ids = [...new Set(ordered.map(item => item.id))];
    if (ids.length === 0) return;
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    // 这两个放在 try 外面：中途某一块直接抛 503 时，前面几块的结果还在手里，
    // 下面 catch 里要用它们说清楚「已经做到哪了」。原来 results 声明在 try 里，
    // catch 拿不到，失败信息只剩服务端那句，管理员不知道自己这几十条是成了
    // 还是没成——只能整批重试，而重试又会把已通过的报成「已审核」。
    const results: Awaited<ReturnType<typeof admin.batchReview>>['results'] = [];
    // sent = 已经发出去的条数（含正在发的那一块）。不要用 results.length 反推：
    // 那依赖服务端把没来得及处理的条目也补标回来，服务端哪天只回已处理的，
    // 「还有多少没发」就会被算高。
    let sent = 0;
    // 成功和失败两条路径都要说清同一件事：成了几条、被拒几条、失败几条、
    // 还有多少没发、失败原因是什么。原来两处各写一遍，catch 那边还把
    // rejected 算进了「已通过」、把 BUSY 条目算进了「已处理」。
    const summarize = (collected: typeof results, sentCount: number) => {
      const failed = collected.filter(result => result.error);
      const approved = collected.filter(result => result.status === 'approved').length;
      const rejected = collected.filter(result => result.status === 'rejected').length;
      const superseded = collected.filter(result => result.status === 'superseded').length;
      // 同一个原因会重复很多次（撞锁时每条都是「数据库繁忙，请重试」），
      // 逐条拼起来会变成一条几百字的长横幅。按原因合并计数，说人话。
      const byReason = new Map<string, number>();
      for (const result of failed) {
        const message = result.error!.message;
        byReason.set(message, (byReason.get(message) ?? 0) + 1);
      }
      const reasons = [...byReason].map(([message, count]) => count === 1 ? message : `${message}（${count} 条）`).join('；');
      // 已发出但一个结果都没拿回来的条目：整块抛 503 时 sent 已经加上这一块，
      // results 里却没有它们——既不在「已通过」也不在「未发出」，不说出来就是
      // 凭空少了 50 条。这批是可重试的。
      const unanswered = sentCount - collected.length;
      // rejected 是后端写下的结论，reason 说明为什么被拒（例如改稿基线已作废）。
      // 只报「已拒绝 N 条」等于把话说到一半——管理员分不清是内容问题还是版本冲突。
      // 原因要截断：后端写的是整句话，多条拼起来能把横幅撑成一段论文。
      // 截法保头尾、砍中间——「已作废」这类结论词通常在句尾。
      // 规则：<=40 字全文保留；>40 字取头 14 + 省略号 + 尾 14（29 字）。因此
      // 显示长度不是单调的（40 字显示 40，41 字显示 29），这是有意的省字阈值。
      // 也正因为如此，「两条原因相同」按显示文本比较：<=40 比全文，>40 比头尾。
      const clip = (text: string) => (text.length > 40 ? `${text.slice(0, 14)}…${text.slice(-14)}` : text);
      // 按截断后的文案计数：两条原文只在前 14 + 后 14 字相同时会并成一条并带
      // ×N，这是有意的显示简化——条数照样对得上（rejected 单独数），不假装区分。
      const reasonCounts = new Map<string, number>();
      for (const result of collected) {
        if (result.status !== 'rejected' || !result.reason) continue;
        const reason = clip(result.reason);
        reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
      }
      const shown = [...reasonCounts].slice(0, 2);
      // 后端允许不填驳回理由（作者那边只显示「已驳回」），这类条目没有 reason
      // 可披露。不点明的话「已拒绝 3 条（原因A）」会被读成三条同一个原因。
      const unexplained = rejected - [...reasonCounts.values()].reduce((total, count) => total + count, 0);
      const rejectedText = rejected === 0 ? null
        : shown.length > 0
          ? `已拒绝 ${rejected} 条（${shown.map(([reason, count]) => (count > 1 ? `${reason}×${count}` : reason)).join('；')}`
            + `${reasonCounts.size > 2 ? ' 等' : ''}${unexplained > 0 ? `，另 ${unexplained} 条未给原因` : ''}）`
          : `已拒绝 ${rejected} 条`;
      return { failed, approved, rejected, superseded, reasons, unsent: ids.length - sentCount, unanswered, rejectedText };
    };
    try {
      // 服务端 ids 模式一次最多 100 条，超过是整个请求 400（不是逐条失败）。
      // 飞书全量导入一次就可能推入几百条，所以这里必须分批。
      // 撞上 BUSY 就停：库已经锁上了，下一块大概率同样 503，继续发只会把
      // 前面几块的结果埋掉。停在这里，下面按 sent 说清还剩多少没发。
      for (let start = 0; start < ids.length; start += BATCH_REVIEW_LIMIT) {
        const slice = ids.slice(start, start + BATCH_REVIEW_LIMIT);
        sent += slice.length;
        const chunk = await admin.batchReview(slice, 'approved');
        results.push(...chunk.results);
        if (chunk.results.some(result => result.error?.code === 'BUSY')) break;
      }
      const { failed, approved, superseded, reasons, unsent, rejectedText } = summarize(results, sent);
      // superseded 不是失败——它表示这条已被同站的新版本替代，线上是另一版。
      // 但也不能笼统算进「已通过」：审核员会以为这批内容都按自己看到的版本
      // 上线了。单独报出来，两者的差别对被替代的那几条是实质性的。
      // rejected 同理：那是后端写下的「已拒绝」，不是审核员点通过的。
      // 目录失效不受会话闸管（与 act 同法）：这一批里有内容上线，公开页的站点集已经
      // 脏了；跳过它就得等下一次成功动作或刷新才恢复。
      reloadCatalog();
      if (sessionRef.current !== generation) {
        // 批量在途时退出/换密钥：这一批的进度横幅不属于新会话，尾巴里的整表重取
        // 也随 tailSignal 一起中止。服务端已审掉的条目由新会话自己的 load 反映。
        return;
      }
      const parts: string[] = [];
      if (approved > 0) parts.push(`已通过 ${approved} 条`);
      if (rejectedText) parts.push(rejectedText);
      if (superseded > 0) parts.push(`另有 ${superseded} 条已被同站新版本替代`);
      if (failed.length === 0) setMessage(parts.join('，') || undefined);
      else {
        setMessage(parts.length > 0 ? parts.join('，') : undefined);
        // 逐条原因要露出来：后端会把 MODEL_EXISTS 这类不可自愈的失败在库里写成
        // rejected 并带上原因，但接口对这类条目回的是 error（不是 status），所以
        // 它们计入这里的「未通过」而不是上面的「已拒绝」——两个口径别混。
        // 不披露原因的话，审核员根本不知道发生了什么。
        // 说「未发出」而不是「未处理」：本块剩余的那些服务端已经补标了 BUSY
        // （算在 failed 里），这里数的是连请求都没发出去的下一个分块。
        const tail = unsent > 0 ? `；另有 ${unsent} 条未发出` : '';
        setError(`${failed.length} 条未通过：${reasons}${tail}`);
      }
      await load(tab, tailSignal(generation));
    } catch (caught) {
      // 半途失败也要失效目录：分块是逐块提交的，前面几块已经让内容上线了。
      reloadCatalog();
      // 这条 401 是不是「本会话的」要在下面的 load 之前判：load 自己撞 NO_TOKEN
      // 会 reset() 推进代次，之后再判就永远判不中了。
      const stillCurrent = sessionRef.current === generation;
      // 分块中途炸了，前面几块其实已经审过：不刷新的话列表还显示全部待审，
      // 审核员重试一次就会把「早已通过」的行报成「已审核或被新版本替代」，
      // 越重试越乱。刷新拿真实状态，失败信息另说。
      await load(tab, tailSignal(generation)).catch(() => undefined);
      if (caught instanceof AdminError && caught.unauthorized) {
        // 旧会话在途分块的迟到 401 到这里必须闭嘴：共享单凭据下，request() 的 401
        // 会把当前密钥从 sessionStorage 一并清掉，新会话正在用的也是这把钥匙，
        // 再 reset() 就把刚进来的新会话踢回输入态了。
        if (!stillCurrent) return;
        // 已知竞态（rev-b123 观察、rev-b124 确认仍成立）：同一标签页里换密钥后，
        // 旧在途请求才返回 401——上面的代次闸挡住了尾巴的 reset，但那次 401 仍会
        // 清掉新密钥，下一次请求才把新会话踢回输入态。根因是共享单凭据 + 客户端
        // 全局清，本批不改行为，先如实记账。
        reset();
        setError('管理密钥无效，请重新输入');
        return;
      }
      // 把已经拿到的进度说出来：哪一块炸的、前面成了几条、还剩多少没发、
      // 已经失败的那些原因是什么。不说的话管理员只能整批重试，而重试会把
      // 已通过的行报成「已审核」。失败原因也要带上——halt 之后 load() 再抛
      // 错就走到这里，原来那条「N 条未通过：…」会被这句覆盖掉。
      const summary = summarize(results, sent);
      // 判「有没有进度」要看 sent，不是 results.length：第一块就整块 503 时
      // results 是空的，但 100 条确实发出去了。用 results.length 判断会把这段
      // 整个省掉，「一条都没落地」被读成「还没开始发」。
      const progress = sent > 0
        ? `。已发出 ${sent} 条，其中已通过 ${summary.approved} 条`
          + (summary.rejectedText ? `、${summary.rejectedText}` : '')
          + `、未通过 ${summary.failed.length} 条`
          + (summary.unanswered > 0 ? `、${summary.unanswered} 条未拿到结果（可重试）` : '')
          + (summary.unsent > 0 ? `，另有 ${summary.unsent} 条未发出` : '')
        : '';
      const reasons = summary.failed.length > 0 ? `。未通过原因：${summary.reasons}` : '';
      // 封顶提示有独立一条横幅（见 cappedNotice），这里只报这一批的成败。
      if (sessionRef.current === generation) setError(`${(caught as Error).message}${progress}${reasons}`);
    } finally {
      if (sessionRef.current === generation) setBusy(false);
    }
  }

  /**
   * 举报列表翻页。就地追加而不是重取第一页：管理员可能正看着后面的条目。
   *
   * 必须带上 token 代际校验：换密钥/退出重进之后，上一次会话的翻页响应可能
   * 晚到并被追加进新列表（实测出现过列表 2 条却显示「(9)」）。`load()` 的
   * 其他分支靠 AbortSignal 挡这个，这里同样挡。
   */
  async function loadMoreReports() {
    if (reportCursor === null) return;
    const generation = sessionRef.current;
    setMoreReports(true);
    setError(undefined);
    try {
      const data = await admin.listReports('open', REPORTS_PAGE_SIZE, reportCursor);
      if (sessionRef.current !== generation) return;
      // 游标分页本身不会重，但翻页期间那条举报可能刚被处置；仍按 id 去重一次，
      // 重复的 key 会让 React 直接报错。
      setReports((current) => {
        const seen = new Set((current ?? []).map(report => report.id));
        return [...(current ?? []), ...data.items.filter(report => !seen.has(report.id))];
      });
      setReportTotal(data.total);
      setReportCursor(data.nextCursor);
    } catch (caught) {
      // 密钥在翻页途中失效（401/403）：先判这条失效是不是「本会话的」——
      // 旧会话在途翻页的迟到 401 不许把刚进来的新会话踢回输入态（共享单凭据下，
      // request() 撞 401 会把当前密钥从 sessionStorage 一并清掉，新会话用的也是它）。
      // 与本会话的失效则和 load/act 一样退回输入态，否则旧列表还留在屏幕上。
      const stillCurrent = sessionRef.current === generation;
      if (stillCurrent && caught instanceof AdminError && (caught.code === 'NO_TOKEN' || caught.unauthorized)) {
        reset();
        setError(caught.code === 'NO_TOKEN' ? '请填写管理密钥' : '管理密钥无效，请重新输入');
        return;
      }
      if (sessionRef.current !== generation) return;
      setError((caught as Error).message);
    } finally {
      if (sessionRef.current === generation) setMoreReports(false);
    }
  }

  /**
   * 处置一条举报。
   *
   * 不复用 `act()`：它结尾会 `load(tab)` 从头重取，管理员翻到第 3 页处置一条
   * 就被弹回第 1 页（实测过）。举报处置只会让这一条从 open 队列里消失，
   * 就地移除并同步总数即可，位置不动。
   */
  async function resolveReport(id: string, status: 'resolved' | 'dismissed') {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    const generation = sessionRef.current;
    try {
      await admin.resolveReport(id, status, reportNotes[id]?.trim() || undefined);
      if (sessionRef.current !== generation) return;
      setMessage(status === 'resolved' ? '已标记处理' : '已驳回举报');
      setReports((current) => current?.filter(report => report.id !== id));
      setReportTotal((total) => Math.max(0, total - 1));
      setOpenReportId(undefined);
      setReportNotes((current) => { const { [id]: _drop, ...rest } = current; return rest; });
    } catch (caught) {
      if (sessionRef.current !== generation) return;
      if (caught instanceof AdminError && (caught.code === 'NO_TOKEN' || caught.unauthorized)) {
        reset();
        setError(caught.code === 'NO_TOKEN' ? '请填写管理密钥' : '管理密钥无效，请重新输入');
        return;
      }
      setError((caught as Error).message);
    } finally {
      if (sessionRef.current === generation) setBusy(false);
    }
  }

  async function act(run: () => Promise<unknown>, done: string): Promise<boolean> {
    // 代次闸：退出/换密钥后这次动作就过期了。原先它回来后照旧写 message、重取列表、
    // 清 busy——于是「在途时点退出、重进后立刻做别的」会被上一个会话的尾巴搅乱：
    // 新动作的 busy 被旧的 finally 清掉（短暂能重复提交），列表也被旧 tab 重取打回。
    const generation = sessionRef.current;
    const alive = () => sessionRef.current === generation;
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      await run();
      // 单条通过/拒绝、下架、恢复都会改变「哪些站和文章在线」，目录缓存跟着失效。
      // 这一步**不能**受会话闸管：动作在服务端已经生效，缓存失效与是不是上一个
      // 会话点的无关——跳过它，公开页会一直显示旧站点集，直到下一次成功动作或刷新。
      reloadCatalog();
      if (!alive()) return false;
      setMessage(done);
      await load(tab, tailSignal(generation));
      return true;
    } catch (caught) {
      if (!alive()) return false;
      if (caught instanceof AdminError && caught.unauthorized) {
        reset();
        // reset() 会连着把 error 清掉，这里补回来：否则密钥失效后输入框
        // 重现却没有任何说明，看着像操作没生效。
        setError('管理密钥无效，请重新输入');
        return false;
      }
      setError((caught as Error).message);
      return false;
    } finally {
      // 401 分支里 reset() 已经推进代次并清过 busy，这里不能再替新会话清一次。
      if (alive()) setBusy(false);
    }
  }

  /**
   * 签发邀请码。不走 act()：act 不回传响应，而这里的价值就在那次响应的明文
   * （库里只有哈希，错过即永失）。错误处理与 act 同构。
   */
  async function createInvite() {
    const uses = inviteMaxUses.trim();
    if (uses && (!/^\d+$/.test(uses) || Number(uses) < 1 || Number(uses) > 10_000)) {
      setError('可用次数必须是 1～10000 的整数');
      return;
    }
    const count = inviteCount.trim();
    if (!/^\d+$/.test(count) || Number(count) < 1 || Number(count) > 20) {
      setError('签发张数必须是 1～20 的整数');
      return;
    }
    const expires = inviteExpires ? new Date(inviteExpires) : null;
    if (expires && Number.isNaN(expires.getTime())) { setError('到期时间不是合法时间'); return; }
    if (expires && expires.getTime() <= Date.now()) { setError('到期时间必须晚于当前时间'); return; }
    // 过期会话不能再把上一位的明文写回界面，也不能替新会话清 inviteBusy。
    const generation = sessionRef.current;
    setInviteBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const input = {
        ...(inviteNote.trim() ? { note: inviteNote.trim() } : {}),
        ...(uses ? { maxUses: Number(uses) } : {}),
        ...(expires ? { expiresAt: expires.toISOString() } : {}),
      };
      if (Number(count) > 1) {
        const created = await admin.createInviteCode({ ...input, count: Number(count) });
        if (sessionRef.current !== generation) return;
        setIssuedInvites(created.codes);
        setIssuedInvite(undefined);
      } else {
        // 单张不带 count：请求体与批量特性上线前逐字一致，老调用路径零变化。
        const created = await admin.createInviteCode(input);
        if (sessionRef.current !== generation) return;
        setIssuedInvite(created.code);
        setIssuedInvites(undefined);
      }
      // 表单清空:残留上一张的次数/日期是最常见的误签发来源。
      setInviteNote(''); setInviteMaxUses(''); setInviteExpires(''); setInviteCount('1');
      setMessage('已签发');
      await load(tab, tailSignal(generation));
    } catch (caught) {
      if (sessionRef.current !== generation) return;
      if (caught instanceof AdminError && caught.unauthorized) {
        reset();
        setError('管理密钥无效，请重新输入');
      } else setError((caught as Error).message);
    } finally {
      if (sessionRef.current === generation) setInviteBusy(false);
    }
  }

  /**
   * 文章翻页追加。**刻意不走 act()**：act 结尾无条件 `load(tab)`，而 load 对文章
   * 分支总是重取第一页并把 `postPages` 归位——刚翻出来的第二页会被立刻替换回
   * 第一页，「加载更多」点了等于没点，后面的文章永远翻不到（实测卡在第一页）。
   * 这里只追加、只推进页码，并按 id 去重防重复 key。
   */
  async function loadMorePosts(kind: 'pending' | 'approved') {
    const page = postPages[kind] + 1;
    const generation = sessionRef.current;
    setBusy(true);
    setError(undefined);
    try {
      const data = await admin.listPosts(kind, page);
      if (sessionRef.current !== generation) return;
      const current = postListsRef.current[kind];
      const seen = new Set(current.map(row => row.id));
      const fresh = data.items.filter(row => !seen.has(row.id));
      if (fresh.length === 0) {
        if (data.items.length === 0) {
          // 服务端这一页真的空了（并发通过/下架让列表变短，total 相对虚高）：页码不
          // 推进，total 对齐到已加载条数，按钮当场收起。否则「还有 N 条」永远算不没、
          // 每下还回一句「已载入第 N 页」——那正是第 120 批定性的死按钮。
          setPostTotals(prev => ({ ...prev, [kind]: current.length }));
          setMessage('后面的文章已经读完了');
          return;
        }
        // 整页返回但全是重复：新签发/新投稿把 offset 顶偏了，后面仍可能有没看过的。
        // 这里照常推进页码继续往下找，只说这一页没有新增，不谎报「已经读完」——
        // 收起按钮 + 页码不动会让人在同一会话里再也翻不到后面的文章。
        setPostPages(prev => ({ ...prev, [kind]: page }));
        setPostTotals(prev => ({ ...prev, [kind]: Math.max(data.total, current.length) }));
        setMessage('这一页没有新增内容，可能正在被并发调整');
        return;
      }
      const next = [...current, ...fresh];
      postListsRef.current[kind] = next;
      if (kind === 'pending') setPosts(next); else setPublished(next);
      setPostPages(prev => ({ ...prev, [kind]: page }));
      setPostTotals(prev => ({ ...prev, [kind]: Math.max(data.total, next.length) }));
      setMessage(`已载入第 ${page} 页`);
    } catch (caught) {
      if (sessionRef.current !== generation) return;
      if (caught instanceof AdminError && (caught.code === 'NO_TOKEN' || caught.unauthorized)) {
        reset();
        setError(caught.code === 'NO_TOKEN' ? '请填写管理密钥' : '管理密钥无效，请重新输入');
      } else setError((caught as Error).message);
    } finally {
      // 与 loadMoreReports/resolveReport 同法：过期会话不能清掉新动作的 busy，
      // 否则退出后重进立刻再操作，会出现一小段按钮可点的窗口。
      if (sessionRef.current === generation) setBusy(false);
    }
  }

  /**
   * 翻到更早的邀请码：按已加载条数做 offset 追加。
   *
   * 两道闸各挡一种错位，缺一不可：
   * - 会话代次（sessionRef）只挡「退出/换密钥后重进」——同会话里点签发不会推进
   *   代次，所以它挡不住签发触发的整表替换；
   * - 窗口比对（已加载条数是否仍等于请求时的 offset）挡的就是这一种：新码插在
   *   最前会让旧窗口错位，直接追加不是重复，而是把中间那段码永久跳过。
   * 同一张码重复出现仍按 id 去重：重复的 key 会让 React 直接报错，
   * 「已显示最近 N 张」也会虚高。
   */
  async function loadMoreInvites() {
    if (invites === undefined) return;
    const offset = invites.length;
    const generation = sessionRef.current;
    setMoreInvites(true);
    setError(undefined);
    try {
      const data = await admin.listInviteCodes(undefined, offset);
      if (sessionRef.current !== generation) return;
      // 只接「窗口仍然对得上」的那一批。翻页期间有人签发新码时 load() 已把第一页
      // 整表替换，offset 快照不再紧接当前列表：直接追加会让中间那段码被永久跳过
      // （比重复更严重），而旧响应的较小 total 写回去会把「加载更早的」按钮压没。
      // 所以窗口不符就整批丢弃，让管理员再点一次。
      const current = invitesRef.current ?? [];
      if (current.length !== offset) return;
      const seen = new Set(current.map(code => code.id));
      const next = [...current, ...data.items.filter(code => !seen.has(code.id))];
      invitesRef.current = next;
      setInvites(next);
      setInviteTotal(data.total);
    } catch (caught) {
      if (sessionRef.current !== generation) return;
      if (caught instanceof AdminError && caught.unauthorized) {
        reset();
        setError('管理密钥无效，请重新输入');
      } else setError((caught as Error).message);
    } finally {
      if (sessionRef.current === generation) setMoreInvites(false);
    }
  }

  if (!token) {
    return (
      <section className="page">
        <title>审核台 · 什么值得蹬</title>
        <h1 className="page-title">审核台</h1>
        <p className="hint">
          管理接口用密钥鉴权，不是登录会话。密钥只存在本标签页，关掉就没了。
        </p>
        <form onSubmit={unlock}>
          <div className="field">
            <label className="field-label" htmlFor="admin-token">管理密钥</label>
            <input
              id="admin-token" type="password" value={draft} autoComplete="off"
              onChange={event => setDraft(event.target.value)}
            />
          </div>
          {error && <p className="form-error">{error}</p>}
          <button className="btn btn-red" type="submit">进入</button>
        </form>
      </section>
    );
  }

  const pendingSubmissions = submissions ?? [];
  // 按 action 拆开：下架与新增/更新的后果完全不同（见 approveAll 的注释）。
  const pendingRemovals = pendingSubmissions.filter(item => item.action === 'remove');
  const pendingUpserts = pendingSubmissions.filter(item => item.action !== 'remove');
  // 站点类投稿要拿线上当前状态做对比；已下架的站点不在 catalog 里，按「新建」提示。
  /**
   * 站点投稿 payload 里**没有 slug**（只有 name/description/url/报价等），
   * 所以不能按 slug 找当前站点——那样永远找不到，所有卡片都会显示「新建站点」，
   * 而审核员最需要被告警的恰恰是「这条在覆盖已有站点」。按 URL 的 hostname 反查。
   */
  /**
   * 两张索引：**精确 hostname** 与**飞书分组键**。
   *
   * 必须区分开。服务端认领是「精确优先、分组兜底」，而且只有 `channel === 'feishu'`
   * 才分组（agent/web 可以各自持有 www 与裸域两条实体）。审核台只压成一张分组表时：
   *  - www 与裸域各有一条站时，后写覆盖先写，impact 提示指向错的那条；
   *  - web/agent 投稿明明会**新建**一条站，却提示「更新已有站点」。
   */
  type StationEntry = typeof stationBySlug extends Map<string, infer V> ? V : never;
  // 已下架站点的 hostname：用来在审核卡片上告警「通过就会重新上线」。
  const removedStationHosts = new Set((removed ?? []).flatMap(station => {
    if (!station.url) return [];
    try { return [new URL(station.url).hostname.toLowerCase().replace(/\.+$/, '')]; } catch { return []; }
  }));
  const stationIndex = (() => {
    const exact = new Map<string, StationEntry>();
    const grouped = new Map<string, StationEntry>();
    for (const station of stationBySlug.values()) {
      if (station.url === null) continue;
      let host: string;
      try { host = new URL(station.url).hostname.toLowerCase().replace(/\.+$/, ''); } catch { continue; }
      if (!exact.has(host)) exact.set(host, station);
      const key = feishuHostnameKey(host);
      if (!grouped.has(key)) grouped.set(key, station);
    }
    return { exact, grouped };
  })();
  /**
   * 投稿正文摘要。审核台原来只显示「名称 · URL」，管理员看不到描述、支付方式、
   * 报价明细——而站点审核是整包替换，看不到明细就没法判断这次通过会丢掉什么。
   */
  const payloadDetail = (item: SubmissionRecord) => {
    const payload = item.payload as Record<string, unknown> | null;
    if (!payload || typeof payload !== 'object') return null;
    const lines: string[] = [];
    const description = payload.description;
    if (typeof description === 'string' && description.trim() !== '') {
      lines.push(`描述：${description}`);
    }
    const threshold = payload.rechargeThreshold;
    if (threshold === null) lines.push('充值门槛：无');
    else if (typeof threshold === 'number') lines.push(`充值门槛：¥${threshold}`);
    const methods = Array.isArray(payload.paymentMethods) ? payload.paymentMethods.filter((m): m is string => typeof m === 'string') : null;
    if (methods) lines.push(`支付方式：${methods.length ? methods.join('、') : '未填'}`);
    const offers = Array.isArray(payload.offers)
      ? payload.offers as Array<{ modelSlug?: unknown; rate?: unknown }>
      : null;
    if (offers && offers.length) {
      const rated = offers
        .filter(offer => typeof offer.modelSlug === 'string' && Number.isFinite(Number(offer.rate)))
        .map(offer => `${String(offer.modelSlug)} ${Number(offer.rate)}x`);
      lines.push(`报价（${offers.length} 条）：${rated.join('、')}`);
    }
    const body = payload.body;
    if (typeof body === 'string') lines.push(`正文：${body}`);
    const summary = payload.summary;
    if (typeof summary === 'string') lines.push(`摘要：${summary}`);
    return lines.length ? lines : null;
  };

  const impactLines = (item: SubmissionRecord): string[] => {
    if (item.kind !== 'station' || item.action === 'remove') return [];
    const payload = item.payload as Record<string, unknown> | null;
    const url = payload && typeof payload.url === 'string' ? payload.url : null;
    if (url === null) return impact(item, undefined);
    let host: string;
    try { host = new URL(url).hostname.toLowerCase().replace(/\.+$/, ''); } catch { return impact(item, undefined); }
    // 精确命中优先；分组只在飞书渠道兜底——与服务端认领口径一致。
    const target = stationIndex.exact.get(host)
      ?? (item.channel === 'feishu' ? stationIndex.grouped.get(feishuHostnameKey(host)) : undefined);
    const lines = impact(item, target);
    // 已下架的站不在公开目录里，impact 会把这条当成「新建站点」。可实际上
    // 通过审核会清掉软删除标记、把一个人为下线的站重新公开——审核员必须知道。
    if (!target && removedStationHosts.has(host)) {
      lines.push('⚠ 该站当前已下架：通过审核会把它重新上线（不是新建）');
    }
    return lines;
  };
  const pendingPosts = posts ?? [];
  const removedStations = removed ?? [];
  const withdrawnPosts = removedPosts ?? [];
  const openReports = reports ?? [];
  const publishedPosts = published ?? [];

  return (
    <section className="page">
      <h1 className="page-title">审核台</h1>
<div className="tags" role="tablist" aria-label="审核台">
        <button type="button" role="tab" aria-selected={tab === 'submissions'} className={`btn btn-small ${tab === 'submissions' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('submissions')}
          title={pendingTotal && pendingTotal > pendingSubmissions.length ? `已加载 ${pendingSubmissions.length} 条；翻页期间服务端报过的待审总数为 ${pendingTotal} 条` : undefined}>
          待审投稿 {submissions ? `(${pendingSubmissions.length}${pendingTotal && pendingTotal > pendingSubmissions.length ? `/${pendingTotal}` : ''})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'posts'} className={`btn btn-small ${tab === 'posts' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('posts')}>
          待审文章 {posts ? `(${pendingPosts.length})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'published'} className={`btn btn-small ${tab === 'published' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('published')}>
          已上线文章 {published ? `(${publishedPosts.length})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'removed'} className={`btn btn-small ${tab === 'removed' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('removed')}>
          已下架站点 {removed ? `(${removedStations.length})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'removedPosts'} className={`btn btn-small ${tab === 'removedPosts' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('removedPosts')}>
          已下架文章 {removedPosts ? `(${withdrawnPosts.length})` : ''}
        </button>
        {/* 站点投稿是整包替换，误批一条在线站的新投稿同样要能退回——它没被下架，
            所以不在「已下架站点」里。 */}
        <button type="button" role="tab" aria-selected={tab === 'revertible'} className={`btn btn-small ${tab === 'revertible' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('revertible')}>
          可回退站点 {revertible ? `(${revertible.length})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'reports'} className={`btn btn-small ${tab === 'reports' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('reports')}>
          举报 {reports ? `(${reportTotal})` : ''}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'accounts'} className={`btn btn-small ${tab === 'accounts' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('accounts')}>
          账号
        </button>
        {/* 邀请码原来只能在 README 里用 curl 签发与吊销；审核台补一个页签，
            放在账号旁边——同属「发准入资格」的运维操作。 */}
        <button type="button" role="tab" aria-selected={tab === 'invites'} className={`btn btn-small ${tab === 'invites' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('invites')}>
          邀请码
        </button>
        <button type="button" role="tab" aria-selected={tab === 'audit'} className={`btn btn-small ${tab === 'audit' ? 'btn-red' : 'btn-ghost'}`} onClick={() => setTab('audit')}>
          操作记录
        </button>
      </div>
      {autoApprove !== undefined && (
        <p className={autoApprove ? 'demo-notice' : 'hint'} role="note">
          {autoApprove ? (
            <>
              自动通过<strong>已开启</strong>：同步进来的站点/投稿会直接上线，不经人工审核。
              「待审投稿 0」不代表同步正常。
              <button
                type="button" className="text-btn" disabled={busy}
                onClick={() => act(async () => {
                  const next = await admin.setAutoApprove(false);
                  setAutoApprove(next.autoApprove);
                }, '已关闭自动通过')}
              >
                关闭自动通过
              </button>
            </>
          ) : '自动通过已关闭（内容需要人工审核）。'}
        </p>
      )}
      {/* 退出不是页签：它不切换内容区，放在 tablist 外面，否则读屏会把它
          念成一个「当前未选中」的页签。 */}
      <div className="tags">
        <button type="button" className="btn btn-small btn-ghost" onClick={() => { adminToken.clear(); reset(); }}>
          退出
        </button>
      </div>

      {error && <p className="form-error">{error}</p>}
      {message && <p className="form-success">{message}</p>}
      {/* 封顶提示只在待审页显示：批量审核期间用户能切到别的页签，而那次
          load 用的是点击时的旧 tab 值，返回后仍会把 cappedNotice 设上——
          不加这一层，别的页签会挂着一条「待审列表翻到页数上限/翻页停滞」。 */}
      {tab === 'submissions' && cappedNotice && <p className="form-error" role="status">{cappedNotice}</p>}

      {tab === 'submissions' && (
        submissions === undefined ? <Skeleton /> : pendingSubmissions.length === 0
          ? <p className="state">没有待审投稿</p>
          : (
            <>
              <div className="tags">
                {/* 通过不可撤销：服务端对非 pending 一律 409 ALREADY_REVIEWED。
                    站点以自动运行为主，但一次误点把几百条全放出去没有回退手段，
                    所以这里必须二次确认，且和其它破坏性操作共用同一个组件。 */}
                {/* 下架请求和新增/更新分开批：前者一通过站点就从线上消失，
                    后者是放内容上线。混在一个按钮里，一次误点就是不可逆的删除。 */}
                {/* 封顶时只加载了前一批，「全部通过」四个字很容易被读成「把全部
                    待审都审掉」。两个弹窗共用同一句边界说明：总数、已加载的分项
                    （新增/更新几条、下架几条）、还差多少没加载——分项必须能加回
                    已加载数，别把「X 条新增/更新」和「M-N 未加载」直接凑 M。
                    下架弹窗同样要说明：混合批里下架请求也可能在后面没加载的那段。 */}
                {pendingUpserts.length > 0 && (
                  <ConfirmButton
                    label={`全部通过（${pendingUpserts.length} 条新增/更新）`} busy={busy} tone="red"
                    description={`确认通过 ${pendingUpserts.length} 条新增/更新投稿？${
                      pendingTotal && pendingTotal > pendingSubmissions.length
                        ? `注意：目前只加载了前 ${pendingSubmissions.length} 条（服务端报过待审共 ${pendingTotal} 条；新增/更新 ${pendingUpserts.length}、下架 ${pendingRemovals.length}），其余 ${pendingTotal - pendingSubmissions.length} 条未加载。`
                        : ''
                    }此操作不可撤销。`}
                    confirmLabel="确认全部通过"
                    onConfirm={() => approveAll('upsert')}
                  />
                )}
                {pendingRemovals.length > 0 && (
                  <ConfirmButton
                    label={`批准下架（${pendingRemovals.length} 条）`} busy={busy} tone="red"
                    description={`确认批准 ${pendingRemovals.length} 条下架请求？站点会立刻从线上消失，可在「已下架」里恢复。${
                      pendingTotal && pendingTotal > pendingSubmissions.length
                        ? `注意：目前只加载了前 ${pendingSubmissions.length} 条（服务端报过待审共 ${pendingTotal} 条；新增/更新 ${pendingUpserts.length}、下架 ${pendingRemovals.length}），其余 ${pendingTotal - pendingSubmissions.length} 条未加载。`
                        : ''
                    }`}
                    confirmLabel="确认批准下架"
                    onConfirm={() => approveAll('remove')}
                  />
                )}
              </div>
              <ul className="card-list">
                {pendingSubmissions.map(item => (
                  <li key={item.id}>
                    <div className="tags">
                      <span className="tag">{KIND_LABEL[item.kind] ?? item.kind}</span>
                      <span className="tag">{CHANNEL_LABEL[item.channel] ?? item.channel}</span>
                      {item.action === 'remove' && <span className="tag tag-warn">下架</span>}
                      {item.actorHandle && <span className="tag">{item.actorHandle}</span>}
                      <span className="hint">{displayTime(item.createdAt)}</span>
                    </div>
                    <p>{summarize(item)}</p>
                    <p className="hint">{item.originKey}</p>
                    {(() => {
                      const detail = payloadDetail(item);
                      if (!detail) return null;
                      return (
                        <details className="payload-detail">
                          <summary>展开投稿内容</summary>
                          {detail.map(line => <p className="hint" key={line}>{line}</p>)}
                        </details>
                      );
                    })()}
                    {impactLines(item).map(line => (
                      <p className="hint" key={line}>{line}</p>
                    ))}
                    {rejecting === item.id && (
                      <div className="field">
                        <label className="field-label" htmlFor={`reason-${item.id}`}>
                          {(item.channel === 'agent' || item.kind === 'post') ? '驳回理由（必填，作者可见）' : '驳回理由（可选）'}
                        </label>
                        <input
                          id={`reason-${item.id}`} value={reasons[item.id] ?? ''} maxLength={200}
                          onChange={event => setReasons({ ...reasons, [item.id]: event.target.value })}
                        />
                        {item.channel === 'agent' && (
                          <div className="tags">
                            {REJECT_PRESETS.map(preset => (
                              <button
                                key={preset} type="button" className="tag"
                                onClick={() => setReasons({ ...reasons, [item.id]: preset })}
                              >
                                {preset}
                              </button>
                            ))}
                          </div>
                        )}
                        <button
                          className="btn btn-small btn-ghost" disabled={busy}
                          onClick={() => {
                            const reason = reasons[item.id]?.trim();
                            // 服务端对 Agent 通道与所有文章强制要求理由；这里先拦一下，省一次往返。
                            if ((item.channel === 'agent' || item.kind === 'post') && !reason) {
                              setError(item.kind === 'post' ? '驳回文章时必须填写理由，作者要靠它修改后重投' : 'Agent 投稿驳回时必须填理由，点上面的常用原因即可');
                              return;
                            }
                            void act(
                              () => admin.reviewSubmission(item.id, 'rejected', reason || undefined),
                              '已拒绝',
                            ).then(() => setRejecting(undefined));
                          }}
                        >
                          确认拒绝
                        </button>
                      </div>
                    )}
                    <div className="tags">
                      {/* 站点 upsert 是整包替换、文章通过会立即公开：这类单条操作
                          和「全部通过」一样不可撤销，统一要二次确认。 */}
                      <ConfirmButton
                        label="通过" tone="red" busy={busy}
                        description={item.kind === 'station' && item.action === 'upsert'
                          ? '通过后这个站的内容与报价会被整包替换并立即公开。确认？'
                          : '通过后内容立即公开。确认？'}
                        confirmLabel="确认通过"
                        onConfirm={async () => { await act(() => admin.reviewSubmission(item.id, 'approved'), '已通过'); }}
                      />
                      <button
                        className="btn btn-small btn-ghost" disabled={busy}
                        onClick={() => setRejecting(rejecting === item.id ? undefined : item.id)}
                      >
                        拒绝
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )
      )}

      {tab === 'posts' && (
        posts === undefined ? <Skeleton /> : pendingPosts.length === 0
          ? <p className="state">没有待审文章</p>
          : (
            <ul className="card-list">
              {pendingPosts.map(post => (
                <li key={post.id}>
                  <div className="tags">
                    <span className="tag">{KIND_LABEL[post.kind] ?? post.kind}</span>
                    {/* 编辑稿必须一眼认出来：否则审核员以为社区又冒出一篇新文章，
                        按「新投稿」的标准审，而它其实只是在改一篇已经上线的。 */}
                    {post.editOf && <span className="tag tag-warn">新版本</span>}
                    <span className="tag">{post.authorHandle ?? '匿名'}</span>
                    <span className="hint">{displayTime(post.publishedAt)}</span>
                  </div>
                  <p>{post.title}</p>
                  {post.editOf && (
                    <p className="hint">
                      修改自：{post.targetTitle ?? post.editOf}
                      {post.changedFields && post.changedFields.length > 0 && `（改动了${post.changedFields.map(field => FIELD_LABEL[field] ?? field).join('、')}）`}
                    </p>
                  )}
                  <p className="hint">{post.summary}</p>
                  {/* 正文必须能展开：同一篇站内新稿在「待审投稿」里能看到正文，
                      而这里的卡片原来只有标题和摘要——只在文章页签审的人会凭标题
                      就点通过，还看不到另一处更全的信息。 */}
                  {post.body && (
                    <details className="payload-detail">
                      <summary>展开正文</summary>
                      {post.body.split('\n').filter((line: string) => line.trim()).slice(0, 40).map((line: string, index: number) => (
                        <p className="hint" key={`${post.id}-body-${index}`}>{line}</p>
                      ))}
                    </details>
                  )}
                  {rejectingPost === post.id && (
                    <div className="field">
                      <label className="field-label" htmlFor={`post-reason-${post.id}`}>驳回理由（必填，作者可见）</label>
                      <input
                        ref={postReasonRef} id={`post-reason-${post.id}`} value={postReasons[post.id] ?? ''} maxLength={1000}
                        placeholder="说明哪里不合格，作者据此修改后重投"
                        aria-invalid={Boolean(postReasonError)}
                        aria-describedby={postReasonError ? `post-reason-error-${post.id}` : undefined}
                        onChange={event => {
                          setPostReasons({ ...postReasons, [post.id]: event.target.value });
                          setPostReasonError(undefined);
                        }}
                      />
                      {postReasonError && (
                        <p id={`post-reason-error-${post.id}`} className="form-error" role="alert">{postReasonError}</p>
                      )}
                      <div className="tags">
                        {REJECT_PRESETS.map(preset => (
                          <button key={preset} type="button" className="tag"
                            onClick={() => setPostReasons({ ...postReasons, [post.id]: preset })}>
                            {preset}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="tags">
                    {/* 修订通过会立刻替换线上正文——和「下架」「撤销修改」同级的
                        不可逆动作,按同文件既有口径统一走两步确认;列表里修订稿和
                        新稿长得几乎一样,手滑点错就是静默改写别人的已发布内容。 */}
                    <ConfirmButton
                      label="通过" tone="red" busy={busy}
                      description={post.editOf
                        // 修订稿:通过=替换线上正文;新稿:通过=首次公开。两种都不可撤销,
                        // 文案要如实——对新稿说「线上内容会被替换」是在描述一件没发生的事。
                        ? `通过后《${post.title}》的线上内容会被替换并立即公开。确认？`
                        : `通过后《${post.title}》将立即公开。确认？`}
                      confirmLabel="确认通过"
                      onConfirm={async () => { await act(() => admin.reviewPost(post.id, 'approved'), '已通过'); }}
                    />
                    {rejectingPost === post.id ? (
                      <>
                        <button
                          className="btn btn-small btn-ghost" disabled={busy}
                          onClick={() => {
                            const reason = postReasons[post.id]?.trim();
                            if (!reason) {
                              setPostReasonError('拒绝文章时必须填写理由，作者要靠它修改重投');
                              postReasonRef.current?.focus();
                              return;
                            }
                            void act(() => admin.reviewPost(post.id, 'rejected', reason), '已拒绝')
                              .then((ok) => { if (ok) { setRejectingPost(undefined); clearPostReason(post.id); } });
                          }}
                        >
                          确认拒绝
                        </button>
                        <button type="button" id={`post-reject-${post.id}`} className="btn btn-small btn-ghost" onClick={() => {
                          setRejectingPost(undefined);
                          clearPostReason(post.id);
                          document.getElementById(`post-reject-${post.id}`)?.focus();
                        }}>取消</button>
                      </>
                    ) : (
                      <button
                        className="btn btn-small btn-ghost" disabled={busy}
                        onClick={() => { setPostReasonError(undefined); setRejectingPost(post.id); }}
                      >
                        拒绝
                      </button>
                    )}
                  </div>
                </li>
              ))}
              {postTotals.pending > pendingPosts.length && (
                <li>
                  <button
                    className="btn btn-small btn-ghost" disabled={busy}
                    onClick={() => { void loadMorePosts('pending'); }}
                  >
                    加载更多（还有 {postTotals.pending - pendingPosts.length} 条）
                  </button>
                </li>
              )}
            </ul>
          )
      )}

      {tab === 'published' && (
        // 已上线内容的撤回入口。待审列表里放「下架」是错位的——那些还没上线，
        // 实体根本不存在，点下去只会 404，而作者那边会以为稿子没了。
        published === undefined ? <Skeleton /> : publishedPosts.length === 0
          ? <p className="state">没有已上线的文章</p>
          : (
            <ul className="card-list">
              {publishedPosts.map(post => (
                <li key={post.id}>
                  <div className="tags">
                    <span className="tag">{KIND_LABEL[post.kind] ?? post.kind}</span>
                    <span className="tag">{post.authorHandle ?? '匿名'}</span>
                    <span className="hint">{displayTime(post.publishedAt)}</span>
                  </div>
                  <p>{post.title}</p>
                  <p className="hint">{post.summary}</p>
                  <div className="tags">
                    {/* 一键下架会让文章立即从前台消失，和单条「通过」一样后果重大，
                        统一要二次确认。 */}
                    <ConfirmButton
                      label="下架" tone="red" busy={busy}
                      description={`下架《${post.title}》后读者立刻看不到。可在「已下架文章」里恢复。确认？`}
                      confirmLabel="确认下架"
                      onConfirm={async () => { if (await act(() => admin.withdrawPost(post.id), '已下架，可在「已下架文章」里恢复')) setTab('removedPosts'); }}
                    />
                    {/* 编辑稿和普通投稿在列表里长得一样，手一滑就会批错。没有这条
                        回退路径，唯一的补救是「下架」——把误操作变成一次内容删除。 */}
                    {post.contentVersion !== undefined && post.contentVersion > 1 && (
                      <ConfirmButton
                        label="撤销上次修改" tone="red" busy={busy}
                        description={`把《${post.title}》退回上一版？现在第 ${post.contentVersion} 版，撤销后变成第 ${post.contentVersion + 1} 版（内容回到修改前）。`}
                        confirmLabel="确认撤销"
                        onConfirm={async () => { await act(() => admin.revertRevision(post.id), '已退回上一版'); }}
                      />
                    )}
                  </div>
                </li>
              ))}
              {postTotals.approved > publishedPosts.length && (
                <li>
                  <button
                    className="btn btn-small btn-ghost" disabled={busy}
                    onClick={() => { void loadMorePosts('approved'); }}
                  >
                    加载更多（还有 {postTotals.approved - publishedPosts.length} 条）
                  </button>
                </li>
              )}
            </ul>
          )
      )}

      {tab === 'removedPosts' && (
        // 已发布内容也要能撤回。群友来源的文章原先只有「去飞书撤销通过」
        // 一条路，而那条路走不通（撤销后记录就不在批次里了，生成不了下架请求）。
        removedPosts === undefined ? <Skeleton /> : withdrawnPosts.length === 0
          ? <p className="state">没有已下架的文章</p>
          : (
            <ul className="card-list">
              {withdrawnPosts.map(post => (
                <li key={post.id}>
                  {/* 标题放在最前：误下架之后管理员是按标题认人的，一串 id 没法判断。 */}
                  <p>{post.title}</p>
                  <p className="hint">
                    {post.authorHandle ?? '匿名'}　下架于 {displayTime(post.removedAt)}　<span className="num">{post.id}</span>
                  </p>
                  <div className="tags">
                    {/* 恢复就是重新发布：内容立刻对读者可见。和下架一样给两步，
                        防止在已下架列表里清点时手滑把还没核对完的稿子放出去。 */}
                    <ConfirmButton
                      label="恢复" busy={busy}
                      description={`把《${post.title}》恢复上架？恢复后立刻对读者可见。`}
                      confirmLabel="确认恢复"
                      onConfirm={async () => { await act(() => admin.restorePost(post.id), '已恢复'); }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )
      )}

      {tab === 'reports' && (
        <>
        {reports === undefined ? <Skeleton /> : openReports.length === 0
          ? <p className="state">没有待处理的举报</p>
          : (
            <ul className="card-list">
              {openReports.map(report => (
                <li key={report.id}>
                  <div className="tags">
                    <span className="tag">{TARGET_LABEL[report.targetType]}</span>
                    <span className="tag">{report.reporterHandle}</span>
                    {/* 举报的是评论时，最小处置是隐藏这条评论；原来只能下架
                        整篇文章，处罚比问题本身重得多。已隐藏的不再给「隐藏」，
                        改给「取消隐藏」——公开内容重新可见，同样两步确认。 */}
                    {report.targetType === 'comment' && report.targetHidden === true && (
                      <>
                        <span className="tag">已隐藏</span>
                        <ConfirmButton
                          label="取消隐藏" busy={busy}
                          ariaLabel={`取消隐藏举报的评论（${report.targetId}）`}
                          description={`把评论「${report.targetLabel}…」恢复为公开？恢复后立刻对读者可见。`}
                          confirmLabel="确认取消隐藏"
                          onConfirm={async () => { await act(() => admin.hideComment(report.targetId, false), '已取消隐藏'); }}
                        />
                      </>
                    )}
                    {report.targetType === 'comment' && report.targetHidden !== true && (
                      <ConfirmButton
                        label="隐藏评论" tone="red" busy={busy}
                        ariaLabel={`隐藏举报的评论（${report.targetId}）`}
                        description="这条评论会立刻从详情页消失。可在同一条举报上「取消隐藏」。确认？"
                        confirmLabel="确认隐藏"
                        onConfirm={async () => { await act(() => admin.hideComment(report.targetId, true), '已隐藏这条评论'); }}
                      />
                    )}
                    {/* 举报后文章可能又改过：不标出来，审核员会拿新版内容去判断
                        旧版的问题（甚至把已经修好的问题当成还在）。 */}
                    {report.targetVersion !== null && (
                      <span className={`tag ${report.currentVersion !== null && report.currentVersion !== report.targetVersion ? 'tag-warn' : ''}`}>
                        {report.currentVersion !== null && report.currentVersion !== report.targetVersion
                          ? `举报第 ${report.targetVersion} 版，现在第 ${report.currentVersion} 版`
                          : `第 ${report.targetVersion} 版`}
                      </span>
                    )}
                    <span className="hint">{displayTime(report.createdAt)}</span>
                  </div>
                  <p><strong>{report.reason}</strong></p>
                  {report.detail && <p className="hint">{report.detail}</p>}
                  <p className="hint">
                    被举报：{report.targetId === report.targetLabel ? <code>{report.targetId}</code> : report.targetLabel}
                    {' '}{report.targetAlive ? '' : <span className="tag tag-warn">已不在线</span>}
                  </p>
                  <p className="hint">
                    {/* 处置不等于处置内容：下架要走各自的接口（下架/撤下）。 */}
                    <button type="button" className="text-btn" onClick={() => { if (openReportId !== report.id) setOpenReportId(report.id); else setOpenReportId(undefined); }}>
                      处理…
                    </button>
                  </p>
                  {openReportId === report.id && (
                    <div className="field">
                      <input
                        aria-label="处理备注（可选）" maxLength={500}
                        value={reportNotes[report.id] ?? ''}
                        onChange={event => setReportNotes({ ...reportNotes, [report.id]: event.target.value })}
                      />
                      <div className="tags">
                        <button
                          className="btn btn-small btn-red" disabled={busy}
                          onClick={() => {
                            void resolveReport(report.id, 'resolved');
                          }}
                        >
                          已处理
                        </button>
                        <button
                          className="btn btn-small btn-ghost" disabled={busy}
                          onClick={() => {
                            void resolveReport(report.id, 'dismissed');
                          }}
                        >
                          不成立
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
              {/* 举报会一直攒着，翻页比一次全取更稳：管理员正在处理第 1 页时，
                  后面几百条不该一起塞进 DOM。 */}
              {reportCursor !== null && (
                <li>
                  <button type="button" className="btn btn-small btn-ghost" disabled={moreReports} onClick={() => { void loadMoreReports(); }}>
                    {moreReports ? '加载中…' : `加载更多（共 ${reportTotal} 条）`}
                  </button>
                </li>
              )}
            </ul>
          )}

          {hiddenComments !== undefined && hiddenComments.length > 0 && (
            <>
              <h2 className="section-title">已隐藏的评论（共 {hiddenTotal}）</h2>
              {hiddenTotal > hiddenComments.length && (
                <p className="hint">已显示最近 {hiddenComments.length} 条，共 {hiddenTotal} 条。</p>
              )}
              {/* 举报处置掉之后，误隐藏的评论没有别的出口——这里按隐藏时间列出，
                  取消隐藏＝重新公开，与其他发布类动作一样两步确认。act 的尾巴
                  重取（load('reports')）会同时刷新举报与这份列表。 */}
              <ul className="card-list">
                {hiddenComments.map(hc => (
                  <li key={hc.id}>
                    <p>{hc.content}</p>
                    <p className="hint">
                      {TARGET_LABEL[hc.targetType]}：{hc.targetLabel}　隐藏于 {displayTime(hc.hiddenAt)}
                    </p>
                    <div className="tags">
                      <ConfirmButton
                        label="取消隐藏" busy={busy}
                        ariaLabel={`取消隐藏评论（${hc.id}）`}
                        description="把这条评论恢复为公开？恢复后立刻对读者可见。"
                        confirmLabel="确认取消隐藏"
                        onConfirm={async () => {
                          const generation = sessionRef.current;
                          // act 返回本次是否成功：失败（网络/并发删除）时服务端还在隐藏态，
                          // 本地不能把这一行删掉，否则救回列表撒谎到下次重取才自愈。
                          const ok = await act(() => admin.hideComment(hc.id, false), '已取消隐藏');
                          if (ok && sessionRef.current === generation) {
                            setHiddenComments(current => (current ?? []).filter(item => item.id !== hc.id));
                          }
                        }}
                      />
                    </div>
                  </li>
                ))}
              </ul>
              {hiddenCursor && (
                <button
                  type="button" className="btn btn-small btn-ghost" disabled={moreHidden}
                  onClick={async () => {
                    // 与其它在途动作同法：退出/换密钥后这次翻页就过期了。
                    const generation = sessionRef.current;
                    setMoreHidden(true);
                    try {
                      const data = await admin.listHiddenComments(undefined, HIDDEN_PAGE_SIZE, hiddenCursor);
                      if (sessionRef.current !== generation) return;
                      // 取消隐藏会把条目移出集合，两次翻页的窗口可能重叠：按 id 去重再追加。
                      setHiddenComments(current => {
                        const seen = new Set((current ?? []).map(item => item.id));
                        return [...(current ?? []), ...data.items.filter(item => !seen.has(item.id))];
                      });
                      setHiddenTotal(data.total);
                      setHiddenCursor(data.nextCursor);
                    } catch (caught) {
                      if (sessionRef.current !== generation) return;
                      if (caught instanceof AdminError && (caught.code === 'NO_TOKEN' || caught.unauthorized)) {
                        reset();
                        setError('管理密钥无效，请重新输入');
                        return;
                      }
                      setError((caught as Error).message);
                    } finally {
                      if (sessionRef.current === generation) setMoreHidden(false);
                    }
                  }}
                >
                  {moreHidden ? '加载中…' : '加载更早的隐藏评论'}
                </button>
              )}
            </>
          )}
        </>
      )}

      {tab === 'accounts' && (
        <>
          <TokenAdjust handle="" />
          <AccountOps />
        </>
      )}

      {tab === 'accounts' && (
        deletedAccounts === undefined ? <Skeleton /> : deletedAccounts.length === 0
          ? <p className="state">没有已注销的账号</p>
          : (
            <>
              <p className="hint">
                注销是用户自己的决定：账号行保留、用户名永久占用、内容保留但署名变成
                「已注销用户」。恢复只能由这里做，投票与收藏在注销时已删除，找不回来。
              </p>
              <ul className="card-list">
                {deletedAccounts.map(account => (
                  <li key={account.handle}>
                    <p>{account.handle}</p>
                    <p className="hint">
                      注销于 {displayTime(account.deletedAt)}，仍在线 {account.postCount} 篇文章
                    </p>
                    <div className="tags">
                      <ConfirmButton
                        label="恢复账号" tone="red" busy={busy}
                        description={`恢复 ${account.handle}？昵称会回落为用户名，投票与收藏不会回来。`}
                        confirmLabel="确认恢复"
                        onConfirm={async () => { await act(() => admin.restoreAccount(account.handle), '已恢复'); }}
                      />
                      <TokenAdjust handle={account.handle} />
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )
      )}

      {tab === 'removed' && (
        removed === undefined ? <Skeleton /> : removedStations.length === 0
          ? <p className="state">没有已下架的站点</p>
          : (
            <ul className="card-list">
              {removedStations.map(station => (
                <li key={station.slug}>
                  <p>{station.name}</p>
                  <p className="hint">
                    {station.url ?? station.slug}　下架于 {displayTime(station.removedAt)}
                  </p>
                  <div className="tags">
                    {/* 恢复站点同样是重新发布：整站立刻回到目录与检索。两步确认。 */}
                    <ConfirmButton
                      label="恢复" busy={busy}
                      description={`把「${station.name}」恢复上架？恢复后整站立刻对读者可见。`}
                      confirmLabel="确认恢复"
                      onConfirm={async () => { await act(() => admin.restoreStation(station.slug), '已恢复'); }}
                    />
                    {/* 站点投稿是整包替换：误批之后内容与报价都被覆盖了，「恢复」
                        只能恢复下架状态，恢复不了上一版内容。这里给撤回上一版投稿；
                        没有快照的站（例如目录导入写进来的）不显示按钮。 */}
                    {station.hasRevert && (
                      <ConfirmButton
                        label="退回上次投稿前" tone="red" busy={busy}
                        description={`把「${station.name}」的内容与报价整体退回上一次投稿之前？现在展示的投稿内容会被替换。`}
                        confirmLabel="确认退回"
                        onConfirm={async () => { await act(() => admin.revertStation(station.slug), '已退回上次投稿前'); }}
                      />
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )
      )}
      {tab === 'audit' && (
        <>
          {/* 署名与筛选表单常驻：重取期间消失的话，用户会丢失正在编辑的筛选条件。 */}
          <div className="field">
            <label className="field-label" htmlFor="operator-name">操作人署名（写进操作记录，便于事后追责）</label>
            <input
              id="operator-name" value={operator} maxLength={40} placeholder="例如：张三 / 值班脚本"
              onChange={event => { setOperator(event.target.value); adminOperator.set(event.target.value); }}
            />
          </div>
          {/* 筛选放表单里：回车等于点「筛选」，与站内其它表单的键盘习惯一致。 */}
          <form
            className="field"
            onSubmit={event => {
              event.preventDefault();
              const next = { action: auditActionDraft.trim() || undefined, actor: auditActorDraft.trim() || undefined };
              setAuditFilter(next);
              void reloadAudit(next);
            }}
          >
            <label className="field-label" htmlFor="audit-action-filter">按动作前缀筛选（如 comment. 带出全部评论类动作）</label>
            <input
              id="audit-action-filter" value={auditActionDraft} maxLength={40} placeholder="动作前缀，留空不过滤"
              onChange={event => setAuditActionDraft(event.target.value)}
            />
            <label className="field-label" htmlFor="audit-actor-filter">按操作人筛选（精确匹配署名）</label>
            <input
              id="audit-actor-filter" value={auditActorDraft} maxLength={40} placeholder="操作人署名，留空不过滤"
              onChange={event => setAuditActorDraft(event.target.value)}
            />
            <div className="tags">
              <button type="submit" className="btn btn-small">筛选</button>
              {(auditFilter.action || auditFilter.actor) && (
                <button
                  type="button" className="btn btn-small btn-ghost"
                  onClick={() => {
                    setAuditActionDraft('');
                    setAuditActorDraft('');
                    setAuditFilter({});
                    void reloadAudit({});
                  }}
                >清除筛选</button>
              )}
            </div>
            {(auditFilter.action || auditFilter.actor) && (
              <p className="hint">正在筛选：动作前缀 {auditFilter.action ?? '（不限）'} · 操作人 {auditFilter.actor ?? '（不限）'}</p>
            )}
          </form>
          {auditRows === undefined ? <Skeleton /> : (
            <>
            {auditRows.length === 0 ? <p className="state">还没有操作记录</p> : (
              <ul className="card-list">
                {auditRows.map(row => (
                  <li key={row.id}>
                    <div className="tags">
                      <span className="tag">{row.actor}</span>
                      <span className="tag">{row.action}</span>
                      <span className="hint">{displayTime(row.at)}</span>
                    </div>
                    <p className="num">{row.target}</p>
                    {row.detail !== null && <p className="hint">{JSON.stringify(row.detail)}</p>}
                  </li>
                ))}
              </ul>
            )}
            {auditCursor && (
              <button
                type="button" className="btn btn-small btn-ghost" disabled={moreAudit}
                onClick={async () => {
                  // 与其它在途动作同法：退出/换密钥后这次翻页就过期了，不能把上一位
                  // 会话的尾巴追加进新列表，也不能替新会话清 moreAudit。
                  const generation = sessionRef.current;
                  setMoreAudit(true);
                  try {
                    const data = await admin.listAudit(auditCursor, undefined, auditFilter.action || auditFilter.actor ? auditFilter : undefined);
                    if (sessionRef.current !== generation) return;
                    setAuditRows(current => [...(current ?? []), ...data.items]);
                    setAuditCursor(data.nextCursor);
                  } catch (caught) {
                    if (sessionRef.current !== generation) return;
                    // 与其余动作同法：密钥失效就直接退出，而不是停在面板上等下一次
                    // 请求才把人踢回输入态。
                    if (caught instanceof AdminError && (caught.code === 'NO_TOKEN' || caught.unauthorized)) {
                      reset();
                      setError('管理密钥无效，请重新输入');
                      return;
                    }
                    setError((caught as Error).message);
                  } finally {
                    if (sessionRef.current === generation) setMoreAudit(false);
                  }
                }}
              >
                加载更早的记录
              </button>
            )}
            </>
          )}
        </>
      )}

      {tab === 'invites' && (
        <>
          <div className="field">
            <label className="field-label" htmlFor="invite-note">备注（可选，写清发给谁/用途）</label>
            <input id="invite-note" value={inviteNote} maxLength={100} placeholder="例如：内测群 12 月批次" onChange={event => setInviteNote(event.target.value)} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="invite-uses">可用次数（留空＝不限）</label>
            <input id="invite-uses" type="number" min={1} max={10000} value={inviteMaxUses} onChange={event => setInviteMaxUses(event.target.value)} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="invite-expires">到期时间（留空＝不过期）</label>
            <input id="invite-expires" type="datetime-local" value={inviteExpires} onChange={event => setInviteExpires(event.target.value)} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="invite-count">签发张数（1～20；多张时自动加 #1、#2 序号）</label>
            <input id="invite-count" type="number" min={1} max={20} value={inviteCount} onChange={event => setInviteCount(event.target.value)} />
          </div>
          <button type="button" className="btn btn-small btn-red" disabled={busy || inviteBusy} onClick={() => { void createInvite(); }}>
            {inviteBusy ? '签发中…' : Number(inviteCount) > 1 ? `批量签发 ${inviteCount} 张` : '签发邀请码'}
          </button>
          {issuedInvite && (
            <div className="field">
              <div className="field-head">
                <label className="field-label" htmlFor="invite-plain">明文（只显示这一次）</label>
                <button type="button" className="text-btn" onClick={() => setIssuedInvite(undefined)}>收起</button>
              </div>
              <textarea id="invite-plain" readOnly rows={2} value={issuedInvite} onFocus={event => event.target.select()} />
              <p className="hint">库里只存哈希：现在复制发出去，离开页签或刷新后就再也拿不到明文。</p>
            </div>
          )}
          {issuedInvites && (
            <div className="field">
              <div className="field-head">
                <label className="field-label" htmlFor="invite-plains">批量明文（共 {issuedInvites.length} 张，只显示这一次）</label>
                <button type="button" className="text-btn" onClick={() => setIssuedInvites(undefined)}>收起</button>
              </div>
              {/* 一次把所有明文放在同一个只读框里，方便整段复制分发，而不是
                  渲染十几个独立 textarea 让管理员一张张点。 */}
              <textarea id="invite-plains" readOnly rows={Math.min(issuedInvites.length + 1, 12)} value={issuedInvites.join('\n')} onFocus={event => event.target.select()} />
              <p className="hint">一行一张，库里只存哈希：现在复制发出去，离开页签或刷新后就再也拿不到明文。</p>
            </div>
          )}
          {invites === undefined ? <Skeleton /> : invites.length === 0
            ? <p className="state">还没有签发过邀请码。</p>
            : (
              <ul className="card-list">
                {invites.map(code => (
                  <li key={code.id}>
                    <div className="tags">
                      <span className="tag num">{code.codePrefix}</span>
                      {code.revokedAt !== null
                        ? <span className="tag tag-warn">已吊销</span>
                        : code.expiresAt !== null && new Date(code.expiresAt).getTime() <= Date.now()
                          ? <span className="tag tag-warn">已过期</span>
                          : code.maxUses !== null && code.usedCount >= code.maxUses
                            ? <span className="tag tag-warn">已用完</span>
                            : <span className="tag tag-good">有效</span>}
                      <span className="hint">
                        {code.usedCount}{code.maxUses !== null ? `/${code.maxUses}` : ''} 次已用
                        {code.note ? `　${code.note}` : ''}
                      </span>
                      <span className="hint">
                        签发于 {displayTime(code.createdAt)}
                        {code.expiresAt ? `　${displayTime(code.expiresAt)} 到期` : '　不过期'}
                        {code.revokedAt ? `　已于 ${displayTime(code.revokedAt)} 吊销` : ''}
                      </span>
                    </div>
                    {code.revokedAt === null && (
                      <div className="tags">
                        <ConfirmButton
                          label="吊销" tone="red" busy={busy}
                          description={`吊销后未核销过的人不能再拿「${code.codePrefix}」换凭证；已用它换过凭证的账号不受影响。确认？`}
                          confirmLabel="确认吊销"
                          onConfirm={async () => { await act(() => admin.revokeInviteCode(code.id), '已吊销'); }}
                        />
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          {invites !== undefined && inviteTotal > invites.length && (
            <>
              <p className="hint" role="status">已显示最近 {invites.length} 张，共 {inviteTotal} 张。</p>
              <button
                type="button" className="btn btn-small btn-ghost" disabled={moreInvites}
                onClick={() => { void loadMoreInvites(); }}
              >
                {moreInvites ? '加载中…' : '加载更早的邀请码'}
              </button>
            </>
          )}
          <p className="hint">已经用码换过 Agent 凭证的账号不受吊销影响——核销过就是资格,和码后续是否有效无关。</p>
        </>
      )}

      {tab === 'revertible' && (
        revertible === undefined ? <Skeleton /> : revertible.length === 0
          ? <p className="state">没有可退回的站点投稿。站点投稿是整包替换，通过之后才会留下快照。</p>
          : (
            <ul className="card-list">
              {revertible.map(station => (
                <li key={station.slug}>
                  <p>{station.name}</p>
                  <p className="hint">
                    {station.url ?? station.slug}　
                    {station.removedAt ? `已下架（${displayTime(station.removedAt)}）` : '在线'}
                    {station.snapshotAt ? `　可退回至 ${displayTime(station.snapshotAt)} 之前的版本` : ''}
                  </p>
                  <div className="tags">
                    <ConfirmButton
                      label="退回上次投稿前" tone="red" busy={busy}
                      description={`把「${station.name}」的内容与报价整体退回上一次投稿之前？现在展示的投稿内容会被替换（上下架状态不变）。`}
                      confirmLabel="确认退回"
                      onConfirm={async () => { await act(() => admin.revertStation(station.slug), '已退回上次投稿前'); }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )
      )}
    </section>
  );
}
