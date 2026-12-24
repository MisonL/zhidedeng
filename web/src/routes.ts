/**
 * 路由分片的加载器。
 *
 * 一份表三个用处，避免三处各写一遍再漂移：
 * 1. `App.tsx` 用它们建 `React.lazy`；
 * 2. `prefetch.ts` 用它给重分片做意图预取；
 * 3. 测试的 `setup.ts` 用它们在每个文件开头预热——按需转译一个分片在冷机器上
 *    能超过 `findBy` 的默认 1s，不预热就会变成「偶发红」，而那是测试环境的问题，
 *    不是产品的问题（真实冷加载由 bundle-guard 与线上实测覆盖）。
 *
 * 首页、作者页、Layout 不在这里：它们要进首屏包（作者页的 `authorPath` 被
 * AuthorName 等组件静态引用，拆了也拆不动）。
 */
export const routeLoaders = {
  admin: () => import('./pages/Admin'),
  auth: () => import('./pages/Auth'),
  business: () => import('./pages/Business'),
  compare: () => import('./pages/Compare'),
  docs: () => import('./pages/Docs'),
  feeds: () => import('./pages/Feeds'),
  me: () => import('./pages/Me'),
  models: () => import('./pages/Models'),
  notFound: () => import('./pages/NotFound'),
  postDetail: () => import('./pages/PostDetail'),
  postEdit: () => import('./pages/PostEdit'),
  rank: () => import('./pages/Rank'),
  search: () => import('./pages/Search'),
  stations: () => import('./pages/Stations'),
  submit: () => import('./pages/Submit'),
} as const;
