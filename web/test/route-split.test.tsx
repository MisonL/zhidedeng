import { lazy } from 'react';
import { Route, Routes } from 'react-router';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import Layout from '../src/components/Layout';
import Business from '../src/pages/Business';
import { makePost } from './fixtures';
import { apiError, deferred, renderApp, renderWithProviders, stubApi } from './helpers';

const loading = () => screen.queryByRole('status', { name: '页面加载中' });

/**
 * 路由分包（批次 39）之后，页面内容不再和首屏包一起到。两种进入方式表现不同：
 * 深链/刷新直接命中某个分片时先出骨架；站内点导航时 react-router 把这次更新放进
 * startTransition，React 不会为 transition 中的挂起显示 fallback，所以是旧页多留
 * 一会儿，分片到了再换。两种都锁在下面。
 *
 * 这组用例守的是「拆分没拆坏」，不是「拆得有多快」——体积由 bundle-guard 管。
 */
describe('路由分包', () => {
  // 为什么要自己造一棵路由树，而不是直接 renderApp('/business') 看骨架：
  // 本地测试命令用 `--no-isolate` 跑，模块注册表在文件之间共享，App.tsx 里那些 lazy 的
  // payload 早被别的用例解析过，再渲染是同步出内容、根本没有骨架。
  // 这里用 deferred 完全由测试决定「分片什么时候到」，不赌微任务时机；
  // 中间这棵树里放的是**真实的 Layout**，所以 Layout 里那层 Suspense 被真的走到：
  // 把它删掉，下面第一条就红（实测「找不到 role=status」）。
  it('分片没到时先出骨架，顶栏导航照常可用，到了就把骨架换掉', async () => {
    const gate = deferred<{ default: typeof Business }>();
    const Cold = lazy(() => gate.promise);
    stubApi();
    renderWithProviders(
      <Routes>
        <Route element={<Layout />}>
          <Route path="business" element={<Cold />} />
        </Route>
      </Routes>,
      '/business',
    );

    const skeleton = screen.getByRole('status', { name: '页面加载中' });
    expect(skeleton).toHaveAttribute('aria-busy', 'true');
    // 真正给读屏念的是这句真实文本（带内容插入的 live region 很多读屏不播报，
    // 所以不用 aria-label）；呼吸块没有信息量，别让读屏念一串空元素。
    expect(screen.getByText('页面加载中')).toBeInTheDocument();
    expect(skeleton.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(0);
    // 顶栏和导航在 Suspense 外面：骨架期间也能点走，不会整页空白。
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();

    await act(async () => gate.resolve({ default: Business }));

    expect(await screen.findByRole('heading', { level: 1, name: '商务合作' })).toBeInTheDocument();
    expect(loading()).toBeNull();
  });

  it('站内点导航时旧页留到分片到达，不闪骨架', async () => {
    const gate = deferred<{ default: typeof Business }>();
    const Cold = lazy(() => gate.promise);
    stubApi();
    renderWithProviders(
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<p>旧页面</p>} />
          <Route path="business" element={<Cold />} />
        </Route>
      </Routes>,
      '/',
    );
    expect(screen.getByText('旧页面')).toBeInTheDocument();

    // 导航和页脚各有一个「商务合作」链接，取第一个。
    fireEvent.click(screen.getAllByRole('link', { name: /商务合作/ })[0]);
    // 分片还没到：导航被 react-router 包在 startTransition 里，React 保留旧页。
    // 这条不是「应该如此」的猜测，而是实测行为——如果哪天改成 useTransitions={false}，
    // 这里会变成骨架、下面两行会红，提醒同时改文档。
    expect(screen.getByText('旧页面')).toBeInTheDocument();
    expect(loading()).toBeNull();

    await act(async () => gate.resolve({ default: Business }));
    expect(await screen.findByRole('heading', { level: 1, name: '商务合作' })).toBeInTheDocument();
    expect(screen.queryByText('旧页面')).toBeNull();
  });

  // 每条路由断言 document.title（各页面用 React 19 的 <title> 提升到 head）。
  // 只断言「main 里有东西」是不够的：lazy 映射写错（A 页映射成 B 页、命名导出写错
  // 兜底到别的组件）照样渲染出内容，但标题会不对。
  // 分片彻底加载失败（发版窗口之外，例如坏分片/断网）：错误兜底只在 <main> 里，
  // 顶栏导航不能一起被换掉，否则用户连走开的路径都没有。
  it('分片 import 失败时进错误页，但顶栏导航还在', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Broken = lazy(() => Promise.reject(new Error('chunk 404')));
    stubApi();
    renderWithProviders(
      <Routes>
        <Route element={<Layout />}>
          <Route path="broken" element={<Broken />} />
        </Route>
      </Routes>,
      '/broken',
    );
    try {
      expect(await screen.findByText('这个页面出错了')).toBeInTheDocument();
      expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
      expect(screen.getByRole('banner')).toBeInTheDocument();
    } finally {
      spy.mockRestore();
    }
  });

  const routes: ReadonlyArray<readonly [string, string, ('out' | undefined)?]> = [
    ['/', '什么值得蹬'],
    ['/models', '模型库'],
    ['/models/deepseek-v4', '模型详情'],
    ['/community', '社区'],
    ['/reviews', '评测'],
    ['/posts/p1', '爆料 p1'],
    ['/posts/p1/edit', '编辑'],
    ['/stations', '中转站库'],
    ['/stations/yunzhan', '中转站详情'],
    ['/compare', '站点对比'],
    ['/rank', '排行榜'],
    ['/search', '搜索'],
    ['/submit', '投稿分享'],
    ['/me', '我的'],
    ['/login', '登录', 'out'],
    ['/register', '注册', 'out'],
    ['/docs', 'API 文档'],
    ['/admin', '审核台'],
    ['/business', '商务合作'],
    ['/no-such-page', '页面不存在'],
  ];

  // 一条用例串完所有路由，而不是 it.each：每个 it 都要新建一次 jsdom（实测 21 个
  // 用例光环境就占掉 64% 的时间）。失败信息里带上当前路由，定位一样够用。
  it('每个路由的分片都能加载出来，落到对的页面，且没掉进错误兜底', async () => {
    // 文章详情取到数据后标题就是文章标题，正好验证「URL 里的 id 真的喂给了这个页面」。
    // 模型/站点详情拿不到数据时标题会退成「模型详情」「中转站详情」，同样能证明
    // 落到的是详情页而不是列表页，所以不为它们再编一份详情结构。
    //
    // 登录态要分两轮：已经登录时 /login、/register 会重定向回首页（标题变成首页的），
    // 只有未登录时才停在登录/注册页。混在一起断言的话，测的就不是路由映射了。
    const visit = async (route: string, title: string) => {
      const { unmount } = renderApp(route);
      try {
        // 只按标题判落地：`main` 里有没有子元素不算数——占位骨架本身就渲染在
        // main 里，一旦占位的 role 改了，只看 children 会让这些路由全部白绿。
        // 标题是各页面自己渲染的（React 19 提升到 head），能同时证明「分片到了」
        // 「落到的是这个页面」；映射写错（A 页映射成 B 页）标题就不对。
        await waitFor(() => expect(document.title, route).toContain(title), { timeout: 20_000 });
        expect(screen.queryByText('这个页面出错了'), route).toBeNull();
      } finally {
        unmount();
      }
    };

    stubApi({ 'GET /api/posts/p1': makePost('p1') });
    for (const [route, title, mode] of routes) {
      if (mode !== 'out') await visit(route, title);
    }

    stubApi({ 'GET /api/me': apiError(401, 'UNAUTHORIZED', '未登录') });
    for (const [route, title, mode] of routes) {
      if (mode === 'out') await visit(route, title);
    }
  }, 300_000);

  // WCAG 2.4.1：跳过链接是 shell 结构的一部分，跟着这组路由/布局断言放。
  it('页面最顶有跳到主要内容链接：第一个可聚焦元素、点击聚焦正文且不写 hash', () => {
    stubApi();
    renderWithProviders(
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<p>正文内容</p>} />
        </Route>
      </Routes>,
    );
    const link = screen.getByRole('link', { name: '跳到主要内容' });
    // 必须在品牌/搜索/导航之前：排在后面等于白跳，键盘用户照样要 Tab 一路过去。
    expect(document.body.querySelector('a'), '跳到主要内容必须是全页第一个链接').toBe(link);
    expect(document.getElementById('main')).toHaveAttribute('tabindex', '-1');
    fireEvent.click(link);
    expect(document.getElementById('main')).toHaveFocus();
    // SPA 内 preventDefault：hash 不落进 URL，免得分享链接带个 #main。
    expect(window.location.hash).toBe('');
    // MemoryRouter 从不写 window.location，单看 hash 断言防的是「删掉 preventDefault
    // 后 jsdom 执行同文档片段跳转」；再要一层显式证据：fireEvent 返回 false 才算
    // 默认动作被阻止（返回 true 说明 preventDefault 又没了）。
    expect(fireEvent.click(link), 'preventDefault 未生效：点击的默认动作没有被阻止').toBe(false);
  });
});
