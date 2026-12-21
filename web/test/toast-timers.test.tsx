/**
 * Toast 自动消失的定时器要跟着卸载一起清掉。
 *
 * 背景：`toast()` 原来只调 `window.setTimeout(...)`，不管组件还在不在。
 * 4 秒后回调照样触发，而测试环境这时可能已经拆完 jsdom——回调里访问全局
 * 抛未捕获的 `ReferenceError: window is not defined`，vitest 把整轮退出码
 * 记成 1（用例全绿也一样，实测 web 套件 319 全过、退出码 1）。
 * 这条用例钉住「卸载时清定时器」，光看用例绿是发现不了的。
 */
import { render, screen } from '@testing-library/react';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, useToast } from '../src/state';

function Trigger() {
  const toast = useToast();
  return <button type="button" onClick={() => toast('一条提示')}>弹提示</button>;
}

describe('Toast 定时器', () => {
  afterEach(() => vi.restoreAllMocks());

  it('卸载时把未触发的自动消失定时器清掉', () => {
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    const view = render(<ToastProvider><Trigger /></ToastProvider>);
    act(() => { screen.getByRole('button', { name: '弹提示' }).click(); });
    expect(screen.getByText('一条提示')).toBeTruthy();
    view.unmount();
    expect(cleared).toHaveBeenCalled();
  });

  it('定时器到期后提示自己消失，不会把后来的提示一起带走', () => {
    vi.useFakeTimers();
    try {
      const view = render(<ToastProvider><Trigger /></ToastProvider>);
      act(() => { screen.getByRole('button', { name: '弹提示' }).click(); });
      act(() => { vi.advanceTimersByTime(4_000); });
      expect(screen.queryByText('一条提示')).toBeNull();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
