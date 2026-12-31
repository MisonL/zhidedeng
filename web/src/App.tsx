import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import ErrorBoundary from './components/ErrorBoundary';
import Layout from './components/Layout';
import Author from './pages/Author';
import Home from './pages/Home';
import { routeLoaders } from './routes';

/*
 * 路由分包：首屏包只留首页、作者页和 Layout，其余页面按需取分片。
 *
 * 首屏是最贵的一屏，而审核台（35KB）、个人中心（21KB）、Markdown 渲染器
 * （162KB）这些只有进了某个页面才用得上。全量打进主包时首屏要下 615KB（本地 gzip
 * 估算 185KB）；拆开后入口 250KB，加上它声明的 7 个 modulepreload 一共 334KB
 * （估算 107.9KB）。数字口径和守卫见 test/bundle-guard.test.ts。
 *
 * Author 保持静态引入：它的 `authorPath` 被 AuthorName 等组件静态引用，本来就在
 * 主包里。试过 lazy，构建直接告 INEFFECTIVE_DYNAMIC_IMPORT（那个模块拆不出独立分片）。
 */
const FeedPage = lazy(routeLoaders.feeds);
const Business = lazy(routeLoaders.business);
const Docs = lazy(routeLoaders.docs);
const Me = lazy(routeLoaders.me);
const Models = lazy(() => routeLoaders.models().then(m => ({ default: m.Models })));
const ModelDetailPage = lazy(() => routeLoaders.models().then(m => ({ default: m.ModelDetailPage })));
const NotFound = lazy(routeLoaders.notFound);
const PostDetail = lazy(routeLoaders.postDetail);
const PostEdit = lazy(routeLoaders.postEdit);
const Rank = lazy(routeLoaders.rank);
const Search = lazy(routeLoaders.search);
const Compare = lazy(routeLoaders.compare);
const Stations = lazy(() => routeLoaders.stations().then(m => ({ default: m.Stations })));
const StationDetailPage = lazy(() => routeLoaders.stations().then(m => ({ default: m.StationDetailPage })));
const Submit = lazy(routeLoaders.submit);
const Login = lazy(() => routeLoaders.auth().then(m => ({ default: m.Login })));
const Register = lazy(() => routeLoaders.auth().then(m => ({ default: m.Register })));
const Admin = lazy(routeLoaders.admin);

export default function App() {
  return (
    <ErrorBoundary>
      <Routes>
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="models" element={<Models />} />
        <Route path="models/:slug" element={<ModelDetailPage />} />
        <Route path="community" element={<FeedPage title="社区" kind="community" />} />
        <Route path="reviews" element={<FeedPage title="评测" kind="review" />} />
        <Route path="posts/:id" element={<PostDetail />} />
        {/* 编辑已发布文章：改动进审核队列，线上仍是旧版。 */}
        <Route path="posts/:id/edit" element={<PostEdit />} />
        <Route path="stations" element={<Stations />} />
        <Route path="compare" element={<Compare />} />
        <Route path="u/:handle" element={<Author />} />
        <Route path="stations/:slug" element={<StationDetailPage />} />
        <Route path="rank" element={<Rank />} />
        <Route path="search" element={<Search />} />
        <Route path="submit" element={<Submit />} />
        <Route path="me" element={<Me />} />
        <Route path="login" element={<Login />} />
        <Route path="register" element={<Register />} />
        <Route path="docs" element={<Docs />} />
        {/* 审核台：用管理密钥进入，不走登录会话。 */}
        <Route path="admin" element={<Admin />} />
        <Route path="business" element={<Business />} />
        <Route path="*" element={<NotFound />} />
      </Route>
      </Routes>
    </ErrorBoundary>
  );
}
