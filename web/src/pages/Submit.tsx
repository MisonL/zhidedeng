import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { PostKind, RateBasis } from '@zhidedeng/shared';
import { api } from '../api';
import PostFields from '../components/PostFields';
import { Empty } from '../components/AsyncView';
import { loginPath } from '../format';
import { useCatalog, useHere, useMe, useToast } from '../state';

/** 补录模型不是文章，但和投稿共用一个入口，所以类型放宽一格。 */
type SubmitKind = PostKind | 'model' | 'station';

const KINDS: { value: SubmitKind; label: string }[] = [
  { value: 'deal', label: '发爆料' },
  { value: 'review', label: '写评测' },
  { value: 'guide', label: '写指南' },
  { value: 'community', label: '发社区' },
  { value: 'model', label: '补充模型' },
  // 站点供给原来只靠飞书同步和 Agent：读者发现一个新站，页面上根本没有地方提交。
  { value: 'station', label: '推荐新站' },
];

const REQUIRED = { title: '请填写标题', summary: '请填写摘要', body: '请填写正文' };

export default function Submit() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { data: catalog } = useCatalog();
  const me = useMe();
  const here = useHere();
  const toast = useToast();
  const requested = params.get('kind');
  const kind: SubmitKind = KINDS.find(({ value }) => value === requested)?.value ?? 'deal';
  const isModel = kind === 'model';
  const isStation = kind === 'station';
  const [form, setForm] = useState({ title: '', summary: '', body: '', stationSlug: '', modelSlug: '' });
  // 补录模型自己的字段；模型不属于文章，不共用 title/summary/body。
  const [modelForm, setModelForm] = useState({ slug: '', vendor: '', name: '', description: '' });
  // 推荐站点同理。报价是可选的：推荐人常常只知道站名和网址，
  // 倍率由审核时补，不该因此挡住「先让这个站被收录」。
  const [stationForm, setStationForm] = useState({ name: '', url: '', description: '', rate: '', basis: 'blended' });
  const [errors, setErrors] = useState<Partial<typeof REQUIRED>>({});
  // 站点/模型是短表单，但校验失败原先也只写一条底部 serverError：字段不标红、
  // 不聚焦，用户得滚回去逐个猜。这里按字段记，和文章那边同一套体验。
  const [stationErrors, setStationErrors] = useState<{ name?: string; url?: string; rate?: string }>({});
  const [modelErrors, setModelErrors] = useState<{ slug?: string; vendor?: string; name?: string }>({});
  const [serverError, setServerError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [preview, setPreview] = useState(false);
  // 本地草稿：长文写一半刷新、点错链接、手机切后台被回收，内容就永久丢了——
  // 本站没有别的找回通道。只保存在本浏览器（localStorage），不进服务器，
  // 因为未提交的内容不该在平台上留一份。
  const [draftRestored, setDraftRestored] = useState(false);
  const draftKey = `zhidedeng.submit-draft.${kind}`;
  const draftTouched = useRef(false);

  useEffect(() => {
    if (draftTouched.current) return;
    try {
      const raw = localStorage.getItem(draftKey);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<typeof form>;
      // 只回填有内容的字段，覆盖空表单；用户已经动手时（touched）不抢。
      if (saved.title || saved.summary || saved.body) {
        setForm((current) => ({ ...current, ...saved }));
        setDraftRestored(true);
      }
    } catch { /* 草稿坏了就当没有 */ }
  }, [draftKey]);

  // 输入后延迟落盘：每个字符都写 localStorage 会在长文时卡住输入。
  // 只存文章类表单（字段是 title/summary/body）；模型与站点是短表单，
  // 而且它们的字段根本不在 form 里，存了也只会得到一份空草稿。
  useEffect(() => {
    if (!draftTouched.current || isModel || isStation) return;
    const timer = setTimeout(() => {
      // 定时器可能在「提交成功、草稿已清除」之后才触发：那一刻 touched 已经
      // 被清成 false，必须在这里再判一次，否则刚删掉的草稿又被写回去。
      if (!draftTouched.current) return;
      try {
        if (form.title || form.summary || form.body) localStorage.setItem(draftKey, JSON.stringify(form));
        else localStorage.removeItem(draftKey);
      } catch { /* 隐私模式下写不进去，不影响提交 */ }
    }, 400);
    return () => clearTimeout(timer);
  }, [draftKey, form]);

  const change = (field: keyof typeof form, value: string) => {
    draftTouched.current = true;
    setForm((current) => ({ ...current, [field]: value }));
  };

  /**
   * 提交成功后清掉本地草稿：留着会让下一次投稿从旧内容开始。
   * 必须同时撤掉 touched 标记——否则下面那个防抖 effect 会在 400ms 后
   * 把表单里的内容**再写回去**，草稿永远删不掉（实测就是这样）。
   */
  const clearDraft = () => {
    draftTouched.current = false;
    try { localStorage.removeItem(draftKey); } catch { /* 忽略 */ }
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    // 补录模型走另一个接口：模型不是文章，没有标题/摘要/正文。
    if (isModel) {
      const fields = {
        slug: modelForm.slug.trim().toLowerCase(),
        vendor: modelForm.vendor.trim(),
        name: modelForm.name.trim(),
        description: modelForm.description.trim(),
      };
      const bad: typeof modelErrors = {};
      if (!fields.slug) bad.slug = '请填写模型 slug';
      else if (!/^[a-z0-9][a-z0-9-]*$/.test(fields.slug)) bad.slug = 'slug 只能用小写字母、数字和连字符';
      if (!fields.vendor) bad.vendor = '请选择厂商';
      if (!fields.name) bad.name = '请填写模型名称';
      setModelErrors(bad);
      if (Object.keys(bad).length) {
        const first = (['slug', 'vendor', 'name'] as const).find(field => bad[field]);
        if (first) document.getElementById(`model-${first}`)?.focus();
        return;
      }
      if (!fields.description) {
        setServerError('模型需要填写一句话说明');
        return;
      }
      setSubmitting(true);
      setServerError(undefined);
      try {
        await api.suggestModel(fields);
        clearDraft();
        me.refreshMe();
        toast('已提交，审核通过后进入模型库');
        // 模型补录的进度在「我的投稿」（getMySubmissions），不在「我的分享」。
        // 跳到 posts 会落到「还没有分享」，用户以为提交失败而重复投一遍。
        navigate('/me?tab=submissions');
      } catch (error) {
        setServerError((error as Error).message);
        setSubmitting(false);
      }
      return;
    }
    // 推荐站点走独立接口：站点不是文章，没有标题/摘要/正文。
    if (isStation) {
      const name = stationForm.name.trim();
      const url = stationForm.url.trim();
      const bad: typeof stationErrors = {};
      if (!name) bad.name = '请填写站点名称';
      if (!url) bad.url = '请填写网址';
      setStationErrors(bad);
      if (bad.name || bad.url) {
        document.getElementById(bad.name ? 'station-name' : 'station-url')?.focus();
        return;
      }
      // 报价格式是「模型slug=倍率」。解析要在发请求前做完并给出人话提示：
      // 直接 `Number(split("=")[1])` 在缺等号时得到 NaN，会被序列化成 null，
      // 服务端只回一句「请求参数或 JSON 正文无效」，用户根本不知道是格式问题。
      const rawRate = stationForm.rate.trim();
      let offerInput: { modelSlug: string; rate: number; basis: RateBasis } | undefined;
      if (rawRate) {
        const [slugPart, ratePart] = rawRate.split('=');
        const modelSlug = (slugPart ?? '').trim();
        const rate = Number((ratePart ?? '').trim());
        if (!modelSlug || !Number.isFinite(rate) || rate <= 0) {
          setStationErrors({ rate: '报价请写成「模型slug=倍率」，例如 deepseek-chat=0.35' });
          document.getElementById('station-rate')?.focus();
          return;
        }
        offerInput = { modelSlug, rate, basis: stationForm.basis as RateBasis };
      }
      setSubmitting(true);
      setServerError(undefined);
      try {
        await api.suggestStation({
          name, url,
          ...(stationForm.description.trim() ? { description: stationForm.description.trim() } : {}),
          ...(offerInput ? { offers: [offerInput] } : {}),
        });
        clearDraft();
        me.refreshMe();
        toast('已提交，审核通过后进入中转站库');
        // 同上：站点推荐也在「我的投稿」里。
        navigate('/me?tab=submissions');
      } catch (error) {
        setServerError((error as Error).message);
        setSubmitting(false);
      }
      return;
    }
    const title = form.title.trim();
    const summary = form.summary.trim();
    const body = form.body.trim();
    const missing = Object.fromEntries(
      Object.entries({ title, summary, body }).filter(([, value]) => !value).map(([field]) => [field, REQUIRED[field as keyof typeof REQUIRED]]),
    );
    setErrors(missing);
    if (Object.keys(missing).length) {
      // 把焦点送到第一个缺失项：表单很长，错误红字在顶部时用户还得自己找。
      const first = (['title', 'summary', 'body'] as const).find(field => missing[field]);
      if (first) document.getElementById(`submit-${first}`)?.focus();
      return;
    }

    setSubmitting(true);
    setServerError(undefined);
    try {
      await api.createPost({
        kind: kind as PostKind, title, summary, body,
        stationSlug: form.stationSlug || undefined,
        modelSlug: form.modelSlug || undefined,
      });
      clearDraft();
      me.refreshMe();
      toast('已提交，审核通过后公开');
      navigate('/me?tab=posts');
    } catch (error) {
      setServerError((error as Error).message);
      setSubmitting(false);
    }
  }

  if (me.data === null) {
    return (
      <section className="module page form-page">
        <title>投稿分享 · 什么值得蹬</title>
        <header className="page-head">
          <h1 className="page-title">投稿分享</h1>
        </header>
        <Empty title="登录后才能投稿" action={{ to: loginPath(here), label: '登录' }} />
      </section>
    );
  }

  return (
    <section className="module page form-page">
      <title>投稿分享 · 什么值得蹬</title>
      <header className="page-head">
        <h1 className="page-title">投稿分享</h1>
        <p className="page-sub">分享真实体验。价格请只写相对官方价的倍率，不写绝对价格。投稿审核通过后才会公开。</p>
      </header>
      <form onSubmit={submit} noValidate>
        <fieldset className="kind-picker">
          <legend className="field-label">类型</legend>
          {KINDS.map(({ value, label }) => (
            <label key={value} className="kind-option">
              <input
                type="radio" name="kind" value={value} checked={kind === value}
                onChange={() => {
                  // 换类型等于换一套字段，上一类的校验和报错都不再适用。
                  setErrors({});
                  setServerError(undefined);
                  // 草稿要按类型隔离：key 变了但 form 还是上一类的内容时，
                  // 落盘 effect 会把文章正文写进 model/station 的草稿键（串稿）。
                  // 文章类之间（评测/爆料…）保留同一份草稿是有意的——它们字段相同。
                  const wasPost = !isModel && !isStation;
                  const willBePost = value !== 'model' && value !== 'station';
                  if (wasPost !== willBePost) {
                    setForm({ title: '', summary: '', body: '', stationSlug: '', modelSlug: '' });
                    setDraftRestored(false);
                    draftTouched.current = false;
                  }
                  setParams({ kind: value }, { replace: true });
                }}
              />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        {isModel && (
          <>
            <p className="hint">补录平台还没收录的模型。厂商必须已存在，slug 已存在时会被拒绝。审核通过后进入模型库。</p>
            <div className="field">
              <label className="field-label field-label-required" htmlFor="model-slug">模型 slug</label>
              <input
                id="model-slug" maxLength={64} value={modelForm.slug} aria-required
                aria-invalid={Boolean(modelErrors.slug)} aria-describedby="model-slug-note"
                onChange={event => { setModelForm({ ...modelForm, slug: event.target.value }); setModelErrors(current => ({ ...current, slug: undefined })); }}
              />
              {modelErrors.slug
                ? <p className="form-error" id="model-slug-note" role="alert">{modelErrors.slug}</p>
                : <p className="hint" id="model-slug-note">小写字母、数字和连字符，例如 claude-sonnet-4-5</p>}
            </div>
            <div className="field">
              <label className="field-label field-label-required" htmlFor="model-vendor">厂商</label>
              <select
                id="model-vendor" value={modelForm.vendor} aria-required
                aria-invalid={Boolean(modelErrors.vendor)} aria-describedby={modelErrors.vendor ? 'model-vendor-error' : undefined}
                onChange={event => { setModelForm({ ...modelForm, vendor: event.target.value }); setModelErrors(current => ({ ...current, vendor: undefined })); }}
              >
                <option value="">选择厂商</option>
                {catalog?.vendors.map(vendor => <option key={vendor.slug} value={vendor.slug}>{vendor.name}</option>)}
              </select>
              {modelErrors.vendor && <p className="form-error" id="model-vendor-error" role="alert">{modelErrors.vendor}</p>}
            </div>
            <div className="field">
              <label className="field-label field-label-required" htmlFor="model-name">模型名称</label>
              <input
                id="model-name" maxLength={60} value={modelForm.name} aria-required
                aria-invalid={Boolean(modelErrors.name)} aria-describedby={modelErrors.name ? 'model-name-error' : undefined}
                onChange={event => { setModelForm({ ...modelForm, name: event.target.value }); setModelErrors(current => ({ ...current, name: undefined })); }}
              />
              {modelErrors.name && <p className="form-error" id="model-name-error" role="alert">{modelErrors.name}</p>}
            </div>
            <div className="field">
              <label className="field-label" htmlFor="model-description">一句话说明</label>
              <textarea id="model-description" rows={2} maxLength={200} value={modelForm.description} onChange={event => setModelForm({ ...modelForm, description: event.target.value })} />
            </div>
          </>
        )}
        {isStation && (
          <>
            <p className="hint">推荐平台还没收录的中转站。审核通过后会进入中转站库，其他人就能在对比页看到它。</p>
            <div className="field">
              <label className="field-label field-label-required" htmlFor="station-name">站点名称</label>
              <input
                id="station-name" maxLength={60} value={stationForm.name} aria-required
                aria-invalid={Boolean(stationErrors.name)} aria-describedby={stationErrors.name ? 'station-name-error' : undefined}
                onChange={event => { setStationForm({ ...stationForm, name: event.target.value }); setStationErrors(current => ({ ...current, name: undefined })); }}
              />
              {stationErrors.name && <p className="form-error" id="station-name-error" role="alert">{stationErrors.name}</p>}
            </div>
            <div className="field">
              <label className="field-label field-label-required" htmlFor="station-url">网址</label>
              <input
                id="station-url" maxLength={300} inputMode="url" placeholder="https://" value={stationForm.url} aria-required
                aria-invalid={Boolean(stationErrors.url)} aria-describedby="station-url-note"
                onChange={event => { setStationForm({ ...stationForm, url: event.target.value }); setStationErrors(current => ({ ...current, url: undefined })); }}
              />
              {stationErrors.url
                ? <p className="form-error" id="station-url-note" role="alert">{stationErrors.url}</p>
                : <p className="hint" id="station-url-note">同一个域名只收录一个站点，带不带端口或 www 都视为同一站。</p>}
            </div>
            <div className="field">
              <label className="field-label" htmlFor="station-description">一句话说明（可选）</label>
              <textarea id="station-description" rows={2} maxLength={300} value={stationForm.description} onChange={event => setStationForm({ ...stationForm, description: event.target.value })} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="station-rate">报价倍率（可选）</label>
              <input
                id="station-rate" placeholder="例如 gpt-4-1=0.5" value={stationForm.rate}
                aria-invalid={Boolean(stationErrors.rate)} aria-describedby="station-rate-note"
                onChange={event => { setStationForm({ ...stationForm, rate: event.target.value }); setStationErrors(current => ({ ...current, rate: undefined })); }}
              />
              {stationErrors.rate
                ? <p className="form-error" id="station-rate-note" role="alert">{stationErrors.rate}</p>
                : <p className="hint" id="station-rate-note">格式「模型slug=倍率」。不确定就留空，审核时再补。</p>}
            </div>
            <div className="field">
              <label className="field-label" htmlFor="station-basis">计价口径</label>
              <select
                id="station-basis"
                value={stationForm.basis}
                onChange={event => setStationForm({ ...stationForm, basis: event.target.value })}
              >
                <option value="blended">综合倍率（输入输出混算）</option>
                <option value="input">按输入计价</option>
                <option value="output">按输出计价</option>
                <option value="package">打包价</option>
              </select>
              <p className="hint">不同口径的倍率不能直接比大小，选错会让榜上的排序失真。</p>
            </div>
          </>
        )}
        {draftRestored && (
          <p className="demo-notice" role="note">
            已恢复上次没写完的草稿（只存在这台设备上）。
            <button type="button" className="text-btn" onClick={() => { setForm({ title: '', summary: '', body: '', stationSlug: '', modelSlug: '' }); clearDraft(); setDraftRestored(false); }}>
              清空重写
            </button>
          </p>
        )}
        {!isModel && !isStation && (
          <PostFields
            idPrefix="submit" value={form} onChange={change} errors={errors}
            catalog={catalog} preview={preview} onTogglePreview={() => setPreview((value) => !value)}
          />
        )}
        {me.data?.submitQueueBlocked && (
          <p className="demo-notice" role="note">
            {me.data.submitQueueBlocked}
            <Link className="text-btn" to="/me?tab=submissions">看我的投稿</Link>
          </p>
        )}
        {/* 小时窗口会自己过去，所以只提示不禁用；队列满不会在这一轮恢复，才真的拦住按钮。 */}
        {me.data?.submitRateHint && <p className="hint" role="status">{me.data.submitRateHint}</p>}
        {serverError && <p className="form-error" role="alert">{serverError}</p>}
        <button
          type="submit" className="btn btn-red submit-btn"
          disabled={submitting || Boolean(me.data?.submitQueueBlocked)}
        >
          {submitting ? '提交中…' : '提交审核'}
        </button>
      </form>
    </section>
  );
}
