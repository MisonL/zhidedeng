import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { routeLoaders } from '../src/routes';
import { afterEach, beforeEach, vi } from 'vitest';

// 路由分包（批次 39）之后，页面内容第一次渲染是异步到的（分片 import 解析完才换成
// 真内容）。这里在每个文件开头把分片模块预热一遍：CI 跑的是默认隔离，每个文件都有
// 自己的模块表，第一次访问某个路由要现等 Vite 转译——冷机器上能超过 `findBy` 的
// 默认 1s，变成「偶发红」。**不**用全局放宽 asyncUtilTimeout 来盖这件事：那会把
// 300 多条 findBy/waitFor 的兜底一起放大，还会掩盖真正的时序问题。
// 真实冷加载（真网络、真实分片请求）由 bundle-guard 的体积线和线上实测覆盖。
await Promise.all(Object.values(routeLoaders).map((load) => load().catch(() => {})));

// 等元素给 6s。预热之后单个断言还是会被挤：CI 的 `vitest run` 默认并行跑 31 个
// 文件、每个文件一个 jsdom，compare/review-fixes 这类「懒路由 + 一次取数」的用例
// 在 3s 线上下飘（连跑两次一次全绿、一次 2 红，措辞不同但都是同一个等待）。
// 6s 远小于用例预算（vite.config.ts 的 testTimeout 20s），真坏掉的断言照样红，
// 只是不再把「机器忙」判成「代码错」。注意两边不能相等：相等时一次 waitFor
// 就能吃掉整条用例的预算，报的是「Test timed out」而不是「没找到元素」。
configure({ asyncUtilTimeout: 6_000 });
beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  // 与新版 Chromium 一致：scrollTo 返回 Promise。
  window.scrollTo = (() => Promise.resolve()) as typeof window.scrollTo;
});

afterEach(() => {
  cleanup();
  // 清掉存储。`--no-isolate` 下同一个 worker 里的 jsdom 环境是复用的（CI 走默认隔离模式，于是每次都是新的），
  // 上一个文件留下的 sessionStorage（比如审核台的管理密钥）会带到下一个文件：
  // admin.test.tsx 结尾留着 zdd.adminToken，agent-tokens.test.tsx 断言
  // 「什么都没存」就会假红，而且只在特定文件顺序下红——最难查的那种。
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
