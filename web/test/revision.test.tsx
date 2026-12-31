import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callsTo, deferred, renderApp, stubApi } from './helpers';
import { makePost } from './fixtures';

// 不用 vi.mock：README 的本地测试命令跑在 --no-isolate 下，模块 mock 会跨文件泄漏，
// 别处的 useCatalog 会被换成本文件里的空实现。统一走 stubApi 打桩 fetch。

const live = makePost('p1', {
  kind: 'community', title: '线上标题', summary: '线上摘要', body: '线上正文',
  author: { handle: 'demo-pedal', nickname: '虚构踏板', avatar: '' }, source: 'user',
  contentVersion: 2, revisedAt: null,
});

describe('编辑已发布文章页', () => {
  let fetchMock: ReturnType<typeof stubApi>;
  beforeEach(() => {
    fetchMock = stubApi({
      'GET /api/posts/p1': live,
      'GET /api/posts/p1/revision': { revision: null },
    });
  });

  const edit = async () => {
    renderApp('/posts/p1/edit');
    await waitFor(() => expect(screen.getByLabelText('标题')).toBeTruthy());
  };

  it('没有修改时预填线上版，并显示当前版本号', async () => {
    await edit();
    await waitFor(() => expect(screen.getByLabelText('标题')).toHaveValue('线上标题'));
    expect(screen.getByText(/当前版本第 2 版/)).toBeTruthy();
  });

  it('文章详情先返回、修改后返回时，仍然预填被拒那一版（预填竞态）', async () => {
    // 正常网络顺序就是详情先到。只等 post 就灌值的话，被拒那版永远进不来，
    // 而 banner 还写着「下面预填的是被拒的那一版」。
    const slowRevision = deferred<unknown>();
    fetchMock = stubApi({
      'GET /api/posts/p1': live,
      'GET /api/posts/p1/revision': () => slowRevision.promise,
    });
    renderApp('/posts/p1/edit');
    // 先让详情的那一轮渲染跑完。
    await waitFor(() => expect(screen.getByText('编辑文章')).toBeTruthy());
    slowRevision.resolve({
      revision: {
        submissionId: 's1', status: 'rejected', reviewReason: '写得不行',
        submittedAt: '2026-11-02T00:00:00.000Z',
        payload: { kind: 'community', title: '被拒的标题', summary: '被拒摘要', body: '被拒正文', stationSlug: null, modelSlug: null },
      },
    });
    await waitFor(() => expect(screen.getByLabelText('标题')).toHaveValue('被拒的标题'));
    expect(screen.getByLabelText(/^正文/)).toHaveValue('被拒正文');
  });

  it('拒绝理由自带句号时不再补一个，不出现「。。」', async () => {
    fetchMock = stubApi({
      'GET /api/posts/p1': live,
      'GET /api/posts/p1/revision': {
        revision: {
          submissionId: 's1', status: 'rejected', reviewReason: '摘要没写清改动范围，补一版再提。',
          submittedAt: '2026-11-02T00:00:00.000Z',
          payload: { kind: 'community', title: '被拒的标题', summary: '被拒摘要', body: '被拒正文', stationSlug: null, modelSlug: null },
        },
      },
    });
    await edit();
    expect(await screen.findByText(/上一次修改未通过/)).toHaveTextContent('上一次修改未通过：摘要没写清改动范围，补一版再提。');
    expect(screen.getByText(/上一次修改未通过/).textContent).not.toContain('。。');
  });

  it('被拒理由为空时只显示「上一次修改未通过。」不出现冒号句号', async () => {
    fetchMock = stubApi({
      'GET /api/posts/p1': live,
      'GET /api/posts/p1/revision': {
        revision: {
          submissionId: 's1', status: 'rejected', reviewReason: null,
          submittedAt: '2026-11-02T00:00:00.000Z',
          payload: { kind: 'community', title: '被拒的标题', summary: '被拒摘要', body: '被拒正文', stationSlug: null, modelSlug: null },
        },
      },
    });
    await edit();
    const note = await screen.findByText(/上一次修改未通过/);
    expect(note).toHaveTextContent('上一次修改未通过。');
    expect(note.textContent).not.toContain('：。');
  });

  it('被拒时预填被拒那一版，不是线上版', async () => {
    fetchMock = stubApi({
      'GET /api/posts/p1': live,
      'GET /api/posts/p1/revision': {
        revision: {
          submissionId: 's1', status: 'rejected', reviewReason: '正文里写了绝对价格',
          submittedAt: '2026-11-02T00:00:00.000Z',
          payload: { kind: 'community', title: '被拒的标题', summary: '被拒摘要', body: '被拒正文', stationSlug: null, modelSlug: null },
        },
      },
    });
    await edit();
    await waitFor(() => expect(screen.getByLabelText('标题')).toHaveValue('被拒的标题'));
    expect(screen.getByLabelText('摘要')).toHaveValue('被拒摘要');
    // 线上版的内容一个都不该出现在表单里——预填线上版等于让作者白改一遍。
    expect(screen.getByLabelText(/^正文/)).not.toHaveValue('线上正文');
    // 整句钉死：理由没带句末标点时模板补一个「。」（锁住补标点这一分支）。
    expect(screen.getByText(/上一次修改未通过/)).toHaveTextContent('上一次修改未通过：正文里写了绝对价格。');
  });

  it('待审修改还在时禁用提交并给撤回入口', async () => {
    fetchMock = stubApi({
      'GET /api/posts/p1': live,
      'GET /api/posts/p1/revision': {
        revision: {
          submissionId: 's2', status: 'pending', reviewReason: null, submittedAt: '2026-11-03T00:00:00.000Z',
          payload: { kind: 'community', title: '待审标题', summary: 's', body: 'b', stationSlug: null, modelSlug: null },
        },
      },
    });
    await edit();
    await waitFor(() => expect(screen.getByText(/已有一版修改在审核中/)).toBeTruthy());
    expect(screen.getByRole('button', { name: '有一版在审核中' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '撤回修改' })).toBeTruthy();
  });

  it('提交时带上打开编辑器看到的版本号，成功后回到文章页', async () => {
    fetchMock = stubApi({
      'GET /api/posts/p1': live,
      'GET /api/posts/p1/revision': { revision: null },
      'PUT /api/posts/p1/revision': { postId: 'p1', submissionId: 's9', status: 'pending', submittedAt: '2026-11-09T00:00:00.000Z' },
    });
    await edit();
    // 等编辑器把线上版预填完再改：prefill 是异步的（edit() 只等输入框出现），
    // 抢在它前面打字会被随后到的一版盖掉，PUT 里带的是旧标题。单跑时响应快
    // 碰不上，整套件负载高时才现——本文件另外两条用例本来就是这么等的。
    await waitFor(() => expect(screen.getByLabelText('标题')).toHaveValue('线上标题'));
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '改过的标题' } });
    fireEvent.click(screen.getByRole('button', { name: '提交修改' }));

    await waitFor(() => expect(callsTo(fetchMock, 'PUT', '/api/posts/p1/revision')).toHaveLength(1));
    // baseVersion 必须是详情页读到的 2，不是硬编码的 1：它决定服务端要不要拒
    // 「你基于旧版本写的」。
    expect(callsTo(fetchMock, 'PUT', '/api/posts/p1/revision')[0].body).toMatchObject({
      id: 'p1', title: '改过的标题', baseVersion: 2,
    });
  });

  it('响应还没回来时用户先写的字不被预填盖掉', async () => {
    // 弱网下打开编辑页、赶在请求回来前开始写——预填是无条件 setForm，
    // 先写的那段正文会被整段盖掉，一个字不剩。这是真的会丢数据，不只是难看。
    // 表单在文章详情回来时就渲染了，而预填要等 revision 也回来（两条请求都到）。
    // 这个窗口里用户已经能打字——挂住 revision 就能稳定复现。
    const slowRevision = deferred<unknown>();
    stubApi({
      'GET /api/posts/p1': live,
      'GET /api/posts/p1/revision': () => slowRevision.promise,
    });
    renderApp('/posts/p1/edit');
    fireEvent.change(await screen.findByLabelText('标题'), { target: { value: '我先写的标题' } });
    // 类型也先点一个：它不在 PostFields 的字段里，走的是单独的 setKind，
    // 之前这里没记 touched，预填会把用户选的类型改回线上版那个。
    fireEvent.click(screen.getByRole('radio', { name: '评测' }));
    slowRevision.resolve({ revision: null });
    // 没动过的字段仍按线上版预填；动过的保持用户输入。
    await waitFor(() => expect(screen.getByLabelText('摘要')).toHaveValue('线上摘要'));
    expect(screen.getByLabelText('标题')).toHaveValue('我先写的标题');
    expect(screen.getByRole('radio', { name: '评测' })).toBeChecked();
  });

  it('用户点了已经选中的类型也要算数，不能被预填改成线上版那个', async () => {
    // 默认 kind 是「社区」，线上那篇是「评测」。用户点「社区」（已经选中）不触发
    // onChange，只靠 onChange 记 touched 的话这一步记不住，预填会把类型改成
    // 「评测」——用户明明确认过自己的选择。
    const reviewKind = makePost('p1', {
      kind: 'review', title: '线上标题', summary: '线上摘要', body: '线上正文',
      author: { handle: 'demo-pedal', nickname: '虚构踏板', avatar: '' }, source: 'user', contentVersion: 2,
    });
    const slowRevision = deferred<unknown>();
    stubApi({
      'GET /api/posts/p1': reviewKind,
      'GET /api/posts/p1/revision': () => slowRevision.promise,
    });
    renderApp('/posts/p1/edit');
    fireEvent.click(await screen.findByRole('radio', { name: '社区' }));
    slowRevision.resolve({ revision: null });
    await waitFor(() => expect(screen.getByLabelText('摘要')).toHaveValue('线上摘要'));
    expect(screen.getByRole('radio', { name: '社区' })).toBeChecked();
  });

  it('键盘用户用空格确认已选中的类型，同样不能被预填改掉', async () => {
    // 焦点落在已选中的 radio 上按空格不触发 click/change（无头 Chrome 实测），
    // 只监听 onClick/onChange 会漏掉键盘用户——按空格确认过的选择照样被覆盖。
    const reviewKind = makePost('p1', {
      kind: 'review', title: '线上标题', summary: '线上摘要', body: '线上正文',
      author: { handle: 'demo-pedal', nickname: '虚构踏板', avatar: '' }, source: 'user', contentVersion: 2,
    });
    const slowRevision = deferred<unknown>();
    stubApi({
      'GET /api/posts/p1': reviewKind,
      'GET /api/posts/p1/revision': () => slowRevision.promise,
    });
    renderApp('/posts/p1/edit');
    fireEvent.keyDown(await screen.findByRole('radio', { name: '社区' }), { key: ' ' });
    slowRevision.resolve({ revision: null });
    await waitFor(() => expect(screen.getByLabelText('摘要')).toHaveValue('线上摘要'));
    expect(screen.getByRole('radio', { name: '社区' })).toBeChecked();
  });

  it('别人的文章不给编辑入口', async () => {
    // 作者是别人（不是当前登录的 demo-pedal）。
    fetchMock = stubApi({ 'GET /api/posts/p1': makePost('p1', { source: 'user', author: { handle: 'someone-else', nickname: '别人', avatar: '' } }), 'GET /api/posts/p1/revision': { revision: null } });
    renderApp('/posts/p1/edit');
    await waitFor(() => expect(screen.getByText('只能编辑自己的文章')).toBeTruthy());
  });
});
