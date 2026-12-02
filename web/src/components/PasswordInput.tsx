import { useId, useState } from 'react';

/**
 * 带「显示密码」开关的密码框。
 *
 * 为什么要有：移动端密码至少 10 位、注册还要输两遍，输错时只能等提交后看报错，
 * 而在小屏上重新输一遍的成本很高。切换按钮用 `aria-pressed` 播报当前状态，
 * 并且是 `type="button"`——放在表单里不会被回车提交。
 *
 * 只暴露 `id`/`value`/`onChange`/`autoComplete` 这几个真正需要的属性，其它
 * 透传给 `<input>`；显隐状态由组件自己管，调用方不需要为每个密码框各写一份。
 */
export default function PasswordInput({
  id, value, onChange, autoComplete, maxLength, describedBy, invalid, autoFocus,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  /** `current-password` / `new-password`：让浏览器密码管理器知道这是哪个。 */
  autoComplete: 'current-password' | 'new-password';
  maxLength?: number;
  describedBy?: string;
  invalid?: boolean;
  autoFocus?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  // 提示文字与错误共用一个 id 命名空间，避免和页面里别的 id 撞车。
  const hintId = useId();

  return (
    <span className="password-input">
      <input
        id={id}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={event => onChange(event.target.value)}
        autoComplete={autoComplete}
        maxLength={maxLength}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy === undefined ? undefined : `${describedBy} ${hintId}`}
        autoFocus={autoFocus}
      />
      <button
        type="button"
        className="password-toggle"
        aria-pressed={visible}
        aria-label={visible ? '隐藏密码' : '显示密码'}
        onClick={() => setVisible(current => !current)}
      >
        {visible ? '隐藏' : '显示'}
      </button>
      {/* 读屏用户听不到 type 变化，用一句仅供辅助技术读取的说明播报状态。 */}
      <span id={hintId} className="sr-only" aria-live="polite">
        {visible ? '密码已显示' : '密码已隐藏'}
      </span>
    </span>
  );
}
