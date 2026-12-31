/**
 * Toast 自动消失的定时器要跟着卸载一起清掉。
 *
 * 背景：`toast()` 原来只调 `window.setTimeout(...)`，不管组件还在不在。
 * 4 秒后回调照样触发，而测试环境这时可能已经拆完 jsdom——回调里访问全局
 * 抛未捕获的 `ReferenceError: window is not defined`，vitest 把整轮退出码
 * 记成 1（用例全绿也一样，实测 web 套件 319 全过、退出码 1）。
 * 这条用例钉住「卸载时清定时器」，光看用例绿是发现不了的。
 */
import { act, render, screen } from '@testing-library/react';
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

  it('定时器到期只带走自己那条，不误删后来的提示', () => {
    // 只弹一条时「到期后清空列表」也能过，这条用例检验的是按 id 过滤：
    // 第一条到期时第二条还没到期，不能被一起清掉。
    vi.useFakeTimers();
    try {
      const view = render(<ToastProvider><Trigger /></ToastProvider>);
      act(() => { screen.getByRole('button', { name: '弹提示' }).click(); });
      act(() => { vi.advanceTimersByTime(2_000); });
      act(() => { screen.getByRole('button', { name: '弹提示' }).click(); });
      expect(screen.getAllByText('一条提示')).toHaveLength(2);
      // 再走 2.5 秒：第一条（4 秒到期）该走了，第二条（6 秒到期）还在。
      act(() => { vi.advanceTimersByTime(2_500); });
      expect(screen.getAllByText('一条提示')).toHaveLength(1);
      act(() => { vi.advanceTimersByTime(2_000); });
      expect(screen.queryByText('一条提示')).toBeNull();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
