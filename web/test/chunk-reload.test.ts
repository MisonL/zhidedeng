import { describe, expect, it, vi } from 'vitest';
import { installChunkReload } from '../src/chunk-reload';

/**
 * 发版窗口的自救：旧页面请求已经下线的哈希分片 → 404 → 整页刷一次拿新入口。
 *
 * 这里不算「刷新能不能成功」（那是浏览器的事），只锁三件事：拦得下来、只刷一次、
 * 页面正常起来之后标记要清掉，否则下一次发版就救不了了。
 */
describe('分片加载失败的自救', () => {
  const fire = () => window.dispatchEvent(new Event('vite:preloadError'));

  it('预载失败时整页刷一次并打标', () => {
    sessionStorage.clear();
    const reload = vi.fn();
    const uninstall = installChunkReload(window, reload);
    try {
      fire();
      expect(reload).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem('zdd:chunk-reload')).toBe('1');
    } finally {
      uninstall();
      sessionStorage.clear();
    }
  });

  it('同一轮里再次失败不再刷，免得断网时无限自刷', () => {
    sessionStorage.clear();
    const reload = vi.fn();
    const uninstall = installChunkReload(window, reload);
    try {
      fire();
      fire();
      fire();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
      sessionStorage.clear();
    }
  });

  it('页面正常起来之后清掉标记，下一次发版还能救', () => {
    sessionStorage.clear();
    const reload = vi.fn();
    const uninstall = installChunkReload(window, reload);
    try {
      fire();
      expect(sessionStorage.getItem('zdd:chunk-reload')).toBe('1');
      window.dispatchEvent(new Event('load'));
      expect(sessionStorage.getItem('zdd:chunk-reload')).toBeNull();
      // 标记清了，下一轮还能再刷一次。
      fire();
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      uninstall();
      sessionStorage.clear();
    }
  });

  it('卸载之后不再拦事件', () => {
    sessionStorage.clear();
    const reload = vi.fn();
    installChunkReload(window, reload)();
    fire();
    expect(reload).not.toHaveBeenCalled();
    sessionStorage.clear();
  });
});
