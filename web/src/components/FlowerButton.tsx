import { useState } from 'react';
import { Link } from 'react-router';
import { ApiError, api } from '../api';
import { useMe, useToast } from '../state';

const COST = 5;

/**
 * 给一篇别人的文章送花（5 Token）。
 *
 * 只在登录、非作者、文章已上线时出现。花不能收回也不能转让——所以按钮上直接
 * 写明价格，点之前就知道要花多少，不做「先点再确认」那一套二次流程。
 */
export default function FlowerButton({ postId, hasFlowered = false, flowerCount = 0 }: {
  postId: string;
  /** 服务端状态：这一篇自己送过没有。刷新后不该回到「可送」。 */
  hasFlowered?: boolean;
  /** 这篇收到的花数。 */
  flowerCount?: number;
}) {
  const me = useMe();
  const toast = useToast();
  const [sent, setSent] = useState(hasFlowered);
  // 送花的两条时间性上限（本月送满 20 朵 / 这位作者今天收满 50 朵）不会在本次会话里
  // 变回去：报过一次就把按钮收起换成说明，否则等于留一个点了必然 429 的死按钮。
  const [capped, setCapped] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const balance = me.data?.tokens ?? 0;
  if (me.data === null) return null;

  async function send() {
    setBusy(true);
    setError(undefined);
    try {
      await api.redeemTokens({
        itemKey: 'flower', targetId: postId,
        // 每次点击都是一个独立的意图；网络重试才该复用同一个键。
        idempotencyKey: `flower-${postId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      });
      setSent(true);
      await me.refreshMe();
      toast('花已经送到作者那里了');
    } catch (cause) {
      // 409 ALREADY_TIPPED：说明这一篇之前送过（可能换了设备/清了缓存）。
      // 切到「已送花」比留一个点了永远报错的按钮更诚实。
      // 判断用错误码而不是文案：文案会改，码不会。
      if (cause instanceof ApiError && cause.code === 'ALREADY_TIPPED') setSent(true);
      else if (cause instanceof ApiError && (cause.code === 'MONTHLY_LIMIT' || cause.code === 'RECIPIENT_LIMIT')) setCapped(cause.message);
      else setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // 送花成功后按钮消失、换成一句结果，必须播报（同 ReportButton 的理由）。
  if (sent) return <span className="hint" role="status">已送花 🌸{flowerCount > 0 ? `　共 ${flowerCount} 朵` : ''}</span>;
  if (capped) return <span className="hint" role="status">{capped}　<Link className="text-btn" to="/me?tab=tokens">看本月用量</Link></span>;
  return (
    <span className="flower-button">
      <button type="button" className="btn btn-small btn-ghost" disabled={busy || balance < COST} onClick={send}>
        {busy ? '送花中…' : `送一朵花（${COST} Token）`}
      </button>
      {balance < COST && <span className="hint">Token 不够，去签到攒</span>}
      {error && <span className="form-error" role="alert">{error}</span>}
    </span>
  );
}
