import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { PostKind } from '@zhidedeng/shared';
import { api } from '../api';
import { displayTime, formatDate, loginPath } from '../format';
import AsyncView, { Empty } from '../components/AsyncView';
import ConfirmButton from '../components/ConfirmButton';
import PostFields, { EMPTY_POST_FORM } from '../components/PostFields';
import type { PostFormValue } from '../components/PostFields';
import { useAsync } from '../hooks';
import { useCatalog, useHere, useMe, useToast } from '../state';

const KINDS: { value: PostKind; label: string }[] = [
  { value: 'deal', label: '爆料' },
  { value: 'review', label: '评测' },
  { value: 'guide', label: '指南' },
  { value: 'community', label: '社区' },
];
const REQUIRED = { title: '请填写标题', summary: '请填写摘要', body: '请填写正文' };

/**
 * 编辑已发布文章。
 *
 * 「旧版本继续在线」是这个页面存在的前提：提交后这里只等审核，读者那边一个
 * 字节都不变。所以底部不写「已保存」，而写「已提交，审核通过后生效」——
 * 用户最怕的是「改完自己的文章立刻消失了」。
 *
 * 被驳回时预填**被拒的那一版**，不是线上版：作者照着线上版重填等于白改一遍。
 */
export default function PostEdit() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { data: catalog } = useCatalog();
  const me = useMe();
  const here = useHere();
  const toast = useToast();
  const post = useAsync((signal) => api.getPost(id, signal), [id]);
  const revision = useAsync((signal) => api.getRevision(id, signal), [id]);
  const [form, setForm] = useState<PostFormValue>(EMPTY_POST_FORM);
  const [kind, setKind] = useState<PostKind>('community');
  const [errors, setErrors] = useState<Partial<typeof REQUIRED>>({});
  const [serverError, setServerError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [preview, setPreview] = useState(false);

  // 预填优先级：待审/被拒的那一版 > 线上版。只在首次加载时灌一次，
  // 之后用户正在输入的内容不能被后台刷新覆盖。
  const [loaded, setLoaded] = useState(false);
  // 用户已经动过的字段。请求慢的时候表单就能填（下面不禁用），而预填是无条件
  // setForm——先到先填会把人家刚写的那段正文整个盖掉，一个字都不剩。这是真会
  // 丢数据的：移动端弱网下打开编辑页、赶在响应回来前开始写，几乎必然撞上。
  const touched = useRef<Set<keyof PostFormValue | 'kind'>>(new Set());
  useEffect(() => {
    // 必须等**两个**请求都回来再灌值。只等 post 的话，文章详情先返回（正常网络
    // 顺序就是这样）就会拿线上版填表并标记 loaded，随后被拒那一版到了也进不来——
    // 而 banner 还写着「下面预填的是被拒的那一版」，正好说了反话。
    // revision.error 也算「回来了」：那一版读不到时退回线上版，总比一直空着强。
    if (loaded || !post.data || (revision.data === undefined && revision.error === undefined)) return;
    const source = revision.data?.revision?.payload ?? post.data;
    setForm(current => ({
      // 只灌没动过的字段：动过的以用户写的为准。
      title: touched.current.has('title') ? current.title : source.title,
      summary: touched.current.has('summary') ? current.summary : source.summary,
      body: touched.current.has('body') ? current.body : source.body,
      stationSlug: touched.current.has('stationSlug') ? current.stationSlug : source.stationSlug ?? '',
      modelSlug: touched.current.has('modelSlug') ? current.modelSlug : source.modelSlug ?? '',
    }));
    // 类型同理：用户先点过的类型不该被预填改回去。
    if (!touched.current.has('kind')) setKind((revision.data?.revision?.payload.kind ?? post.data.kind) as PostKind);
    setLoaded(true);
  }, [loaded, post.data, revision.data, revision.error]);

  const change = (field: keyof PostFormValue, value: string) => {
    touched.current.add(field);
    setForm((current) => ({ ...current, [field]: value }));
  };
  const pending = revision.data?.revision?.status === 'pending' ? revision.data.revision : null;
  const rejected = revision.data?.revision?.status === 'rejected' ? revision.data.revision : null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const title = form.title.trim();
    const summary = form.summary.trim();
    const body = form.body.trim();
    const missing = Object.fromEntries(
      Object.entries({ title, summary, body }).filter(([, value]) => !value)
        .map(([field]) => [field, REQUIRED[field as keyof typeof REQUIRED]]),
    );
    setErrors(missing);
    if (Object.keys(missing).length) return;
    setSubmitting(true);
    setServerError(undefined);
    try {
      // 被拒的**新稿**（从没上过线）没有「修订」可提：它自己就是一条被拒的投稿。
      // 原来这里没有分支，作者唯一的路是把 Markdown 正文重新敲进 /submit。
      if (post.data?.status === 'rejected') {
        await api.resubmitPost(id, {
          kind, title, summary, body,
          stationSlug: form.stationSlug || undefined,
          modelSlug: form.modelSlug || undefined,
        });
        toast('已重新提交，等审核通过后上线');
        navigate('/me?tab=posts');
        return;
      }
      await api.submitRevision(id, {
        kind, title, summary, body,
        stationSlug: form.stationSlug || null,
        modelSlug: form.modelSlug || null,
        baseVersion: post.data?.contentVersion ?? 1,
      });
      revision.reload();
      toast('修改已提交，审核通过后生效；线上仍是当前版本');
      navigate(`/posts/${id}`);
    } catch (error) {
      setServerError((error as Error).message);
      setSubmitting(false);
    }
  }

  async function withdraw() {
    setSubmitting(true);
    try {
      await api.withdrawRevision(id);
      revision.reload();
      toast('已撤回这次修改，线上内容没有变化');
    } catch (error) {
      setServerError((error as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  if (me.data === null) {
    return (
      <section className="module page form-page">
        <title>编辑文章 · 什么值得蹬</title>
        <header className="page-head">
          <h1 className="page-title">编辑文章</h1>
        </header>
        <Empty title="登录后才能编辑" action={{ to: loginPath(here), label: '登录' }} />
      </section>
    );
  }

  return (
    <section className="module page form-page">
      <title>{`编辑 ${post.data?.title ?? '文章'} · 什么值得蹬`}</title>
      <header className="page-head">
        <h1 className="page-title">编辑文章</h1>
        <p className="page-sub">
          {post.data?.status === 'rejected'
            ? '这篇没通过审核。改完重新提交即可，还是同一条稿子。'
            : <>改动要经过审核才会生效，<strong>这期间线上仍是现在这一版</strong>，读者看不到草稿。</>}
        </p>
      </header>
      <AsyncView state={post}>
        {(current) => {
          // 只能编辑自己的、已上线的、非演示的文章。服务端也拦，这里只是别让人白填。
          if (current.author.handle !== me.data?.handle) {
            return <Empty title="只能编辑自己的文章" action={{ to: `/posts/${id}`, label: '回到文章' }} />;
          }
          // 被拒稿同样要能改：它是作者唯一能修好再投的地方。
          if (current.status !== 'approved' && current.status !== 'rejected') {
            return <Empty title="这篇还在审核中，暂时不能编辑" action={{ to: `/posts/${id}`, label: '回到文章' }} />;
          }
          return (
            <>
              {pending && (
                <p className="demo-notice" role="note">
                  已有一版修改在审核中（{displayTime(pending.submittedAt)} 提交）。
                  想重新改就先撤回那一次。
                  {/* 撤回会把正在审核的那一版直接丢掉，而站内其它破坏性操作
                      （下架、撤销修改、恢复账号）都走二次确认，这里保持一致。 */}
                  <ConfirmButton
                    label="撤回修改" tone="red" busy={submitting}
                    description="撤回后这一版改动会被丢弃，线上内容保持不变。要重新改需要重新提交。"
                    confirmLabel="确认撤回"
                    onConfirm={async () => { await withdraw(); }}
                  />
                </p>
              )}
              {rejected && (
                <p className="demo-notice" role="note">
                  {/* 理由常自带句号（审核员按句子写）,模板再补一个就成了「。。」。
                      已有句末标点就不再补。 */}
                  {rejected.reviewReason
                    ? `上一次修改未通过：${/[。！？.!?]$/.test(rejected.reviewReason.trim())
                      ? rejected.reviewReason.trim()
                      : `${rejected.reviewReason.trim()}。`}`
                    : '上一次修改未通过。'}
                  下面预填的是被拒的那一版，改完可以重新提交。
                </p>
              )}
              <form onSubmit={submit} noValidate>
                <fieldset className="kind-picker">
                  <legend className="field-label">类型</legend>
                  {KINDS.map(({ value, label }) => (
                    <label key={value} className="kind-option">
                      {/* onClick 和空格键也要记：默认 kind 是「社区」，用户点/选已选中的那
                      一项不会触发 onChange，而线上/被拒版可能正好是别的类型——只靠
                      onChange 记 touched 的话，这一步会被预填改回去。 */}
                  <input
                    type="radio" name="kind" value={value} checked={kind === value}
                    onClick={() => touched.current.add('kind')}
                    onKeyDown={(event) => {
                      // 只认裸空格：带修饰键的组合（Alt+空格等在部分平台会打开菜单）
                      // 不该被当成「确认了这个类型」。
                      if (event.key === ' ' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                        touched.current.add('kind');
                      }
                    }}
                    onChange={() => { touched.current.add('kind'); setKind(value); }}
                  />
                      <span>{label}</span>
                    </label>
                  ))}
                </fieldset>
                <PostFields
                  idPrefix="edit" value={form} onChange={change} errors={errors}
                  catalog={catalog} preview={preview} onTogglePreview={() => setPreview((value) => !value)}
                />
                {serverError && <p className="form-error" role="alert">{serverError}</p>}
                <button type="submit" className="btn btn-red submit-btn" disabled={submitting || Boolean(pending)}>
                  {submitting ? '提交中…' : pending ? '有一版在审核中' : post.data?.status === 'rejected' ? '重新提交' : '提交修改'}
                </button>
                <p className="hint">
                  <Link to={`/posts/${id}`}>回到文章</Link>。当前版本第 {current.contentVersion ?? 1} 版
                  {current.revisedAt ? `，上次更新 ${formatDate(current.revisedAt)}` : ''}。
                </p>
              </form>
            </>
          );
        }}
      </AsyncView>
    </section>
  );
}
