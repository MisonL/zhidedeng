import { afterEach, describe, expect, it, vi } from 'vitest';
import { installChunkReload, withoutReload } from '../src/chunk-reload';

/**
 * 发版窗口的自救：旧页面请求已经下线的哈希分片 → 404 → 整页刷一次拿新入口。
 *
 * 这里不算「刷新能不能成功」（那是浏览器的事），只锁三件事：拦得下来、有冷却期、
 * 预取期间的失败不算（用户还没点链接，正填着的表不能丢）。
 */
describe('分片加载失败的自救', () => {
  const fire = () => {
    const event = new Event('vite:preloadError', { cancelable: true });
    window.dispatchEvent(event);
    return event;
  };

  afterEach(() => {
    sessionStorage.clear();
    vi.useRealTimers();
  });

  it('预载失败时整页刷一次并打时间戳', () => {
    sessionStorage.clear();
    const reload = vi.fn();
    const uninstall = installChunkReload(window, reload);
    try {
      fire();
      expect(reload).toHaveBeenCalledTimes(1);
      expect(Number(sessionStorage.getItem('zdd:chunk-reload'))).toBeGreaterThan(0);
    } finally {
      uninstall();
    }
  });

  it('不 preventDefault：异常要照常冒给 React.lazy，ErrorBoundary 才接得住', () => {
    sessionStorage.clear();
    const uninstall = installChunkReload(window, vi.fn());
    try {
      // Vite 在 defaultPrevented=false 时重新 throw，promise 才是 reject；
      // 一旦有人加了 preventDefault，动态 import resolve 成 undefined，
      // React.lazy 会拿到非组件，报错离真因更远。这条钉住那一行不能加。
      expect(fire().defaultPrevented).toBe(false);
    } finally {
      uninstall();
    }
  });

  it('冷却期内再次失败不再刷，免得断网或坏分片导致无限自刷', () => {
    sessionStorage.clear();
    const reload = vi.fn();
    const uninstall = installChunkReload(window, reload);
    try {
      fire();
      fire();
      fire();
      expect(reload).toHaveBeenCalledTimes(1);
      // 冷却过了还能再救一次（下次发版）。
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11_000);
      fire();
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      uninstall();
    }
  });

  it('每隔 10s 失败一次也有会话上限，坏分片不会无限自刷', () => {
    sessionStorage.clear();
    const reload = vi.fn();
    const uninstall = installChunkReload(window, reload);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now');
    try {
      // 第 1 次
      spy.mockReturnValue(now);
      fire();
      // 第 2 次（冷却已过）
      spy.mockReturnValue(now + 11_000);
      fire();
      // 第 3、4 次：再过冷却也不能刷了。
      spy.mockReturnValue(now + 22_000);
      fire();
      spy.mockReturnValue(now + 33_000);
      fire();
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      uninstall();
    }
  });

  it('预取期间的失败不刷新（用户还没导航，表可能填了一半）', async () => {
    sessionStorage.clear();
    const reload = vi.fn();
    const uninstall = installChunkReload(window, reload);
    try {
      await withoutReload(async () => {
        fire();
        return 1;
      });
      expect(reload).not.toHaveBeenCalled();
      // 预取结束后，真正导航时的失败照常刷。
      fire();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
    }
  });

  it('卸载之后不再拦事件', () => {
    sessionStorage.clear();
    const reload = vi.fn();
    installChunkReload(window, reload)();
    fire();
    expect(reload).not.toHaveBeenCalled();
  });
});
