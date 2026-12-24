import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useLocation } from 'react-router';
import App from '../src/App';
import { makePost, me, page, station } from './fixtures';
import { apiError, callsTo, deferred, json, renderApp, renderWithProviders, stubApi } from './helpers';

// 口令用常量：username/password 相邻字面量会被 GitGuardian 当成硬编码凭据。
const SITE_PASSWORD = 'correct-horse';

const signedOut = { 'GET /api/me': () => apiError(401, 'UNAUTHENTICATED', '请先登录') };

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{pathname + search}</output>;
}
const where = () => screen.getByTestId('where').textContent;
const renderAt = (route: string) => renderWithProviders(<><App /><Where /></>, route);
const navigation = () => within(screen.getByRole('navigation', { name: '主导航' }));
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('未登录', () => {
  it('导航显示登录和注册，不出现任何账号', async () => {
    stubApi(signedOut);
    renderApp('/');
    expect(await navigation().findByRole('link', { name: '登录' })).toBeInTheDocument();
    expect(navigation().getByRole('link', { name: '注册' })).toHaveAttribute('href', '/register?next=%2F');
    expect(screen.queryByText(/虚构踏板/)).not.toBeInTheDocument();
    expect(screen.queryByText(/用户加载失败/)).not.toBeInTheDocument();
  });

  it('用户卡显示引导语和登录按钮，签到跳登录页且不发请求', async () => {
    const fetchMock = stubApi(signedOut);
    renderAt('/');
    const card = within(screen.getByRole('complementary', { name: '当前用户' }));
    expect(await card.findByText('Hi~ 登录发现更多精彩')).toBeInTheDocument();
    expect(card.getByRole('link', { name: '登录' })).toHaveAttribute('href', '/login?next=%2F');
    expect(card.getByRole('link', { name: '注册账号' })).toHaveAttribute('href', '/register?next=%2F');
    fireEvent.click(card.getByRole('link', { name: '签到领Token' }));
    await waitFor(() => expect(where()).toBe('/login?next=%2F'));
    expect(callsTo(fetchMock, 'POST', '/api/me/checkin')).toEqual([]);
  });

  it('点投票跳登录并记住当前页，不发写请求', async () => {
    const fetchMock = stubApi({ ...signedOut, 'GET /api/posts/p1': makePost('p1') });
    renderAt('/posts/p1');
    await navigation().findByRole('link', { name: '登录' });
    fireEvent.click(await screen.findByRole('button', { name: /^值/ }));
    await waitFor(() => expect(where()).toBe('/login?next=%2Fposts%2Fp1'));
    expect(callsTo(fetchMock, 'PUT', '/api/votes')).toEqual([]);
  });

  it('点收藏跳登录，不发写请求', async () => {
    const fetchMock = stubApi({ ...signedOut, 'GET /api/posts/p1': makePost('p1') });
    renderAt('/posts/p1');
    await navigation().findByRole('link', { name: '登录' });
    fireEvent.click(await screen.findByRole('button', { name: '收藏' }));
    await waitFor(() => expect(where()).toBe('/login?next=%2Fposts%2Fp1'));
    expect(callsTo(fetchMock, 'PUT', '/api/favorites')).toEqual([]);
  });

  it('评论区显示登录入口而不是输入框，回复也跳登录', async () => {
    const comment = { id: 'c1', targetType: 'post', targetId: 'p1', author: me, content: '一条评论', parentId: null, createdAt: '2026-11-03T08:00:00.000Z', replies: [] };
    stubApi({ ...signedOut, 'GET /api/posts/p1': makePost('p1'), 'GET /api/comments': page([comment]) });
    renderAt('/posts/p1');
    await navigation().findByRole('link', { name: '登录' });
    const section = within(await screen.findByRole('region', { name: '评论' }));
    expect(await section.findByRole('link', { name: '登录' })).toHaveAttribute('href', '/login?next=%2Fposts%2Fp1');
    expect(section.queryByRole('textbox')).not.toBeInTheDocument();
    fireEvent.click(await section.findByRole('button', { name: '回复' }));
    await waitFor(() => expect(where()).toBe('/login?next=%2Fposts%2Fp1'));
  });

  it('投稿页和我的页都引导登录，不报错', async () => {
    stubApi(signedOut);
    const { unmount } = renderApp('/submit');
    const main = within(screen.getByRole('main'));
    // 先等到未登录闸门出现（登录链只在闸门里有），再同步断言 h1。
    // 反过来先断言 h1 会在加载期命中壳层表单的同名 h1，「删闸门 h1」的变异
    // 反而靠后面的登录链断言才杀死，归因不准；顺序对调让 h1 断言必在未登录态求值。
    expect(await main.findByRole('link', { name: '登录' })).toHaveAttribute('href', '/login?next=%2Fsubmit');
    expect(main.getByRole('heading', { level: 1, name: '投稿分享' })).toBeInTheDocument();
    expect(main.queryByLabelText('标题')).not.toBeInTheDocument();
    unmount();
    renderApp('/me?tab=posts');
    const meMain = within(screen.getByRole('main'));
    expect(await meMain.findByRole('link', { name: '登录' })).toHaveAttribute('href', '/login?next=%2Fme%3Ftab%3Dposts');
    expect(meMain.getByRole('heading', { level: 1, name: '个人中心' })).toBeInTheDocument();
  });

  it('编辑页引导登录并记住编辑地址（不是丢回首页）', async () => {
    // 补上 post 桩（作者 demo-pedal、已上线），让这条用例真的抓得住闸门回归，分两类变异：
    // - 整块删掉 `if (me.data === null) return`：main 里连「登录」链都没了，上面的
    //   findByRole('link',{name:'登录'}) 会先超时抛红；
    // - 留着登录空态、但漏掉提前 return（渲染完 Empty 又往下走）：post 已桩且未登录时
    //   `me.data?.handle` 是 undefined，作者判定 `current.author.handle !== me.data?.handle`
    //   为真，会落到 AsyncView 的「只能编辑自己的文章」分支——正是下面负向断言要抓的。
    stubApi({ ...signedOut, 'GET /api/posts/p1': makePost('p1') });
    renderApp('/posts/p1/edit');
    const main = within(screen.getByRole('main'));
    // 先等闸门（登录链）出现，再同步断言闸门 h1，避免加载期壳层同名 h1 让断言提前命中
    expect(await main.findByRole('link', { name: '登录' })).toHaveAttribute('href', '/login?next=%2Fposts%2Fp1%2Fedit');
    expect(main.getByRole('heading', { level: 1, name: '编辑文章' })).toBeInTheDocument();
    // 顶栏注册入口同样带上 next：没账号的人从编辑页点「注册」，注册成功后也应回到编辑页
    expect(await navigation().findByRole('link', { name: '注册' })).toHaveAttribute('href', '/register?next=%2Fposts%2Fp1%2Fedit');
    // 未登录必须停在登录空态，不能漏进编辑表单或「只能编辑自己的文章」分支
    expect(main.queryByText('只能编辑自己的文章')).not.toBeInTheDocument();
    expect(main.queryByLabelText('标题')).not.toBeInTheDocument();
    expect(main.queryByRole('button', { name: /提交修改|重新提交/ })).not.toBeInTheDocument();
  });
});

describe('登录页', () => {
  it('校验必填，不发请求', async () => {
    const fetchMock = stubApi(signedOut);
    renderApp('/login');
    fireEvent.click(await screen.findByRole('button', { name: '登录' }));
    expect(await screen.findByText('请填写用户名')).toBeInTheDocument();
    expect(screen.getByText('请填写密码')).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/auth/login')).toEqual([]);
  });

  it('密码错误显示服务端文案，可以重试', async () => {
    stubApi({ ...signedOut, 'POST /api/auth/login': () => apiError(401, 'INVALID_CREDENTIALS', '用户名或密码错误') });
    renderApp('/login');
    type('用户名', 'alice');
    type('密码', 'wrong-password');
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('用户名或密码错误');
    expect(screen.getByRole('button', { name: '登录' })).toBeEnabled();
  });

  it('提交中禁用按钮，成功后回跳并显示昵称', async () => {
    const pending = deferred<Response>();
    const fetchMock = stubApi({ ...signedOut, 'POST /api/auth/login': () => pending.promise, 'GET /api/posts/p1': makePost('p1') });
    renderAt('/login?next=%2Fposts%2Fp1');
    type('用户名', 'alice');
    type('密码', 'correct-horse');
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('button', { name: '登录中…' })).toBeDisabled();
    pending.resolve(json(me));
    await waitFor(() => expect(where()).toBe('/posts/p1'));
    expect(await navigation().findByRole('button', { name: me.nickname })).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/auth/login')[0].body).toEqual({ username: 'alice', password: SITE_PASSWORD });
  });

  it.each(['//evil.example', 'https://evil.example', '/\\evil.example', '/\t/evil.example'])('回跳地址 %j 不是站内路径时回首页', async next => {
    stubApi({ ...signedOut, 'POST /api/auth/login': () => json(me) });
    renderAt(`/login?next=${encodeURIComponent(next)}`);
    type('用户名', 'alice');
    type('密码', 'correct-horse');
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    await waitFor(() => expect(where()).toBe('/'));
  });

  it('已登录时访问登录页直接回跳', async () => {
    stubApi();
    renderAt('/login?next=%2Fdocs');
    await waitFor(() => expect(where()).toBe('/docs'));
  });

  it('注册入口带上回跳地址', async () => {
    stubApi(signedOut);
    renderApp('/login?next=%2Fdocs');
    expect(await within(screen.getByRole('main')).findByRole('link', { name: '去注册' })).toHaveAttribute('href', '/register?next=%2Fdocs');
  });
});

describe('注册页', () => {
  const fill = (username: string, password: string, confirm = password) => {
    type('用户名', username);
    type('密码', password);
    type('确认密码', confirm);
  };

  it('写明不支持找回密码', async () => {
    stubApi(signedOut);
    renderApp('/register');
    expect(await screen.findByText(/暂不支持找回密码，请妥善保存/)).toBeInTheDocument();
  });

  it.each([
    ['ab', 'correct-horse', 'correct-horse', '用户名须为 3~20 位字母、数字或下划线'],
    ['爱丽丝', 'correct-horse', 'correct-horse', '用户名须为 3~20 位字母、数字或下划线'],
    // 长度门槛与后端 isWeakPassword 的 MIN_LENGTH 一致（10），
    // 前端只是提前拦一道；'1234567' 太短，服务端也会以 WEAK_PASSWORD 拒。
    ['alice', '1234567', '1234567', '密码至少 10 位'],
    ['alice', 'correct-horse', 'different-horse', '两次输入的密码不一致'],
  ])('校验 %s / %s', async (username, password, confirm, message) => {
    const fetchMock = stubApi(signedOut);
    renderApp('/register');
    fill(username, password, confirm);
    fireEvent.click(screen.getByRole('button', { name: '注册' }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/auth/register')).toEqual([]);
  });

  it('用户名被占用时显示服务端文案', async () => {
    stubApi({ ...signedOut, 'POST /api/auth/register': () => apiError(409, 'USERNAME_TAKEN', '这个用户名无法使用，请换一个') });
    renderApp('/register');
    fill('alice', 'correct-horse');
    fireEvent.click(screen.getByRole('button', { name: '注册' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('这个用户名无法使用，请换一个');
  });

  it('成功后回跳，昵称可选', async () => {
    const fetchMock = stubApi({ ...signedOut, 'POST /api/auth/register': () => json(me) });
    renderAt('/register?next=%2Fdocs');
    fill('alice', 'correct-horse');
    type(/昵称/, '爱丽丝');
    fireEvent.click(screen.getByRole('button', { name: '注册' }));
    await waitFor(() => expect(where()).toBe('/docs'));
    expect(callsTo(fetchMock, 'POST', '/api/auth/register')[0].body).toEqual({ username: 'alice', password: SITE_PASSWORD, nickname: '爱丽丝' });
  });
});

describe('已登录', () => {
  it('导航显示昵称，菜单含我的和退出登录；退出后回到未登录态', async () => {
    const fetchMock = stubApi({ 'POST /api/auth/logout': () => json({ ok: true }) });
    renderAt('/docs');
    fireEvent.click(await navigation().findByRole('button', { name: me.nickname }));
    expect(navigation().getByRole('link', { name: '我的' })).toHaveAttribute('href', '/me');
    fireEvent.click(navigation().getByRole('button', { name: '退出登录' }));
    expect(await navigation().findByRole('link', { name: '登录' })).toBeInTheDocument();
    expect(callsTo(fetchMock, 'POST', '/api/auth/logout')).toHaveLength(1);
  });

  it('退出失败时保持登录并提示', async () => {
    stubApi({ 'POST /api/auth/logout': () => apiError(500, 'INTERNAL', '退出失败') });
    renderApp('/docs');
    fireEvent.click(await navigation().findByRole('button', { name: me.nickname }));
    fireEvent.click(navigation().getByRole('button', { name: '退出登录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('退出失败');
    expect(navigation().getByRole('button', { name: me.nickname })).toBeInTheDocument();
  });

  it('投稿成功后说明要审核，并跳到我的分享', async () => {
    stubApi({ 'POST /api/posts': () => json(makePost('new', { status: 'pending' })) });
    renderAt('/submit');
    fireEvent.change(await screen.findByLabelText('标题'), { target: { value: '标题' } });
    type('摘要', '摘要');
    fireEvent.change(screen.getByLabelText(/正文/), { target: { value: '正文' } });
    fireEvent.click(screen.getByRole('button', { name: '提交审核' }));
    await waitFor(() => expect(where()).toBe('/me?tab=posts'));
    expect(await screen.findByRole('alert')).toHaveTextContent('已提交，审核通过后公开');
  });

  it('我的分享标注审核中和未通过', async () => {
    stubApi({ 'GET /api/me/posts': page([makePost('a', { status: 'pending', title: '待审' }), makePost('b', { status: 'rejected', title: '被拒' }), makePost('c', { title: '已通过' })]) });
    renderApp('/me?tab=posts');
    expect(await screen.findByText('审核中')).toBeInTheDocument();
    expect(screen.getByText('未通过')).toBeInTheDocument();
    expect(screen.getAllByText(/审核中|未通过/)).toHaveLength(2);
  });

  it('我的投稿把文章、模型、站点三类都列出来，并显示驳回理由', async () => {
    // 回归：「我的分享」只查文章。补录模型和推荐站点这两条通道也会驳回、
    // 也写理由，但提交人此前在站内完全看不到。
    stubApi({
      'GET /api/me/submissions': page([
        { id: 's1', kind: 'station', status: 'rejected', reason: '网址打不开', title: '某个站', createdAt: '2026-11-18T00:00:00.000Z', reviewedAt: '2026-11-18T01:00:00.000Z', targetSlug: null },
        { id: 's2', kind: 'model', status: 'pending', reason: null, title: '某个模型', createdAt: '2026-11-18T00:00:00.000Z', reviewedAt: null, targetSlug: null },
        { id: 's3', kind: 'post', status: 'approved', reason: null, title: '我写的评测', createdAt: '2026-11-18T00:00:00.000Z', reviewedAt: '2026-11-18T01:00:00.000Z', targetSlug: 's3' },
      ]),
    });
    renderApp('/me?tab=submissions');
    // 限定在内容区：导航栏里也有「模型」「文章」这类词
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText('中转站')).toBeInTheDocument();
    expect(main.getByText('模型')).toBeInTheDocument();
    expect(main.getByText('文章')).toBeInTheDocument();
    // 驳回理由必须能看见，否则作者不知道改什么
    expect(main.getByText(/未通过原因：网址打不开/)).toBeInTheDocument();
    // 已通过的那条给可点的链接
    expect(main.getByRole('link', { name: '我写的评测' })).toHaveAttribute('href', '/posts/s3');
  });

  it('作者打开待审投稿时顶部说明只有自己可见', async () => {
    stubApi({ 'GET /api/posts/p1': makePost('p1', { status: 'pending', source: 'user' }), 'GET /api/stations': page([station]) });
    renderApp('/posts/p1');
    expect(await within(screen.getByRole('main')).findByRole('note')).toHaveTextContent('审核中，目前只有你自己看得到');
  });
});
