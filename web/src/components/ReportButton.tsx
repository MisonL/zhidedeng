import { useState } from 'react';
import { api } from '../api';
import { useMe } from '../state';

/** 常见举报原因。点一下填上，也可以自己写。 */
const REASONS = ['内容不实或夸大', '含广告或推广', '人身攻击或辱骂', '泄露他人隐私', '其他违规内容'];

/**
 * 举报入口。
 *
 * 刻意做成「展开一小块表单」而不是弹窗：举报是一个低频动作，弹窗会遮住
 * 被举报的内容，用户反而看不清自己要举报什么。
 *
 * 提交成功后按钮变成「已举报」并禁用——服务端对同一人对同一对象的重复举报
 * 返回 409，前端不该让用户靠点第二次才知道自己已经报过了。
 */
export default function ReportButton({ targetType, targetId, reportStatus = null }: {
  targetType: 'post' | 'station' | 'comment';
  targetId: string;
  /**
   * 服务端记录的我这条举报的状态：刷新后不该又变回「举报」。
   * 判不成立是终态（服务端此后对同一个人同一条回 409 ALREADY_DISMISSED），
   * 所以直接给结论，不再长按钮让人白填一遍表单再撞墙。
   */
  reportStatus?: 'open' | 'resolved' | 'dismissed' | null;
}) {
  const me = useMe();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [detail, setDetail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(reportStatus === 'open' || reportStatus === 'resolved');
  // 处置结果为「不成立」时后端回 409 ALREADY_DISMISSED，这里换成一句说明。
  const [dismissed, setDismissed] = useState<string>();

  // 未登录不渲染入口：举报必须能追到人，匿名的「有人说」在处置时毫无用处。
  if (!me.data) return null;
  // role=status：提交成功后按钮被替换成一句提示，读屏用户需要被明确告知结果，
  // 否则焦点掉回 body、屏幕上发生了什么完全没有播报。
  if (done) return <span className="hint" role="status">{reportStatus === 'resolved' ? '已举报，已处置' : '已举报，等待处理'}</span>;
  // 与 409 ALREADY_DISMISSED 的服务端文案逐字一致：刷新前后看到的是同一句话。
  if (reportStatus === 'dismissed') return <span className="hint" role="status">你举报过这条内容，管理员已判定不成立；如果情况有变，请站内联系管理员</span>;
  if (dismissed) return <span className="hint" role="status">{dismissed}</span>;

  if (!open) {
    // 上面已经因未登录返回 null，这里不需要再问一次登录态。
    return <button type="button" className="text-btn" onClick={() => setOpen(true)}>举报</button>;
  }

  async function submit() {
    const text = reason.trim();
    if (!text) return setError('请选择或填写举报原因');
    setBusy(true);
    setError(undefined);
    try {
      await api.createReport({ targetType, targetId, reason: text, ...(detail.trim() ? { detail: detail.trim() } : {}) });
      setDone(true);
    } catch (cause) {
      const code = (cause as { code?: string }).code;
      // 已经报过不算失败：目的已经达到了，再让用户对着红色错误发呆没有意义。
      if (code === 'ALREADY_REPORTED') setDone(true);
      // 「已被驳回」不是失败也不是成功：这条他确实报过、管理员也看过了。
      // 继续显示表单只会让人反复点同一个按钮，所以收起表单并原样说明原因。
      else if (code === 'ALREADY_DISMISSED') {
        setError(undefined);
        setDismissed((cause as Error).message);
      } else setError((cause as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="report-box">
      <p className="field-label">举报原因</p>
      <div className="tags">
        {REASONS.map((preset) => (
          <button
            key={preset} type="button" className="tag" aria-pressed={reason === preset}
            onClick={() => { setReason(preset); setError(undefined); }}
          >
            {preset}
          </button>
        ))}
      </div>
      <input
        aria-label="举报原因" value={reason} maxLength={200} placeholder="也可以自己写一句"
        aria-invalid={Boolean(error)} onChange={(event) => { setReason(event.target.value); setError(undefined); }}
      />
      <textarea
        aria-label="补充说明（可选）" rows={2} maxLength={500} value={detail}
        placeholder="补充说明（可选）" onChange={(event) => setDetail(event.target.value)}
      />
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="tags">
        <button type="button" className="btn btn-small btn-red" disabled={busy} onClick={() => { void submit(); }}>
          {busy ? '提交中…' : '提交举报'}
        </button>
        <button type="button" className="btn btn-small btn-ghost" onClick={() => setOpen(false)}>取消</button>
      </div>
      {/* 处置结果其实会出现在「我的通知」里（service.ts 的举报事件），
          原来这里写「不会告知你处理结果」，等于告诉用户举报石沉大海。 */}
      <p className="hint">举报会进入人工审核队列，我们不会自动下架内容；处理结果会出现在「我的通知」里。</p>
    </div>
  );
}