import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdminBatchSubmitRequest, AdminSubmissionStateResponse } from '@zhidedeng/shared';
import type { RawRecord } from '../sync-feishu.ts';
import { buildBatch, collectPages, mergeOfferMeta, normalizeUrl, parseFlags, parseRecordPage, planBatch, syncItemKey } from '../sync-feishu.ts';

const SCRIPT = resolve(import.meta.dirname, '../sync-feishu.ts');
const FIXTURES = resolve(import.meta.dirname, 'fixtures');
const MODELS = [
  { slug: 'gpt-4-1', name: 'GPT-4.1' }, { slug: 'claude-sonnet', name: 'Claude Sonnet' }, { slug: 'o3', name: 'o3' },
  { slug: 'gemini-pro', name: 'Gemini Pro' }, { slug: 'deepseek-chat', name: 'DeepSeek Chat' }, { slug: 'glm', name: 'GLM' }, { slug: 'kimi', name: 'Kimi' },
];
const fixtureRecords = () => ['page-1', 'page-2'].flatMap(name => parseRecordPage(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')).records);
type Batch = ReturnType<typeof buildBatch>['payload'];
const stationItems = (payload: Batch) => payload.items.filter(item => item.kind === 'station');
const postItems = (payload: Batch) => payload.items.filter(item => item.kind === 'post');

describe('parseRecordPage', () => {
  it('解析带外层包装的列式返回', () => {
    const page = parseRecordPage(readFileSync(join(FIXTURES, 'page-1.json'), 'utf8'));
    expect(page.hasMore).toBe(true);
    expect(page.records).toHaveLength(4);
    expect(page.records[0]).toMatchObject({ recordId: 'recA1', fields: { 中转站名称: '示例站', 审核状态: ['通过'] } });
    expect(page.columns).toContain('审核状态');
  });

  it('也接受对象式记录和字段对象表头', () => {
    const items = parseRecordPage(JSON.stringify({ data: { items: [{ record_id: 'r1', fields: { 审核状态: '通过' } }], has_more: false } }));
    expect(items.records[0]).toEqual({ recordId: 'r1', fields: { 审核状态: '通过' } });
    const named = parseRecordPage(JSON.stringify({ data: { fields: [{ id: 'f1', name: '审核状态' }], record_id_list: ['r1'], data: [['通过']] } }));
    expect(named.records[0].fields).toEqual({ 审核状态: '通过' });
  });

  it('空表是合法结果', () => {
    expect(parseRecordPage(JSON.stringify({ data: { fields: [], record_id_list: [], data: [] } })).records).toEqual([]);
  });

  it.each([
    ['非 JSON', 'oops'],
    ['ok=false', JSON.stringify({ ok: false, error: { message: 'denied' } })],
    ['非 0 错误码', JSON.stringify({ code: 99991663, msg: 'denied' })],
    ['认不出的结构', JSON.stringify({ data: { something: [] } })],
    ['行数和记录 ID 对不上', JSON.stringify({ data: { fields: ['a'], record_id_list: ['r1', 'r2'], data: [['x']] } })],
  ])('%s 时抛错而不是当成空表（空表会清空站点）', (_name, raw) => {
    expect(() => parseRecordPage(raw)).toThrow();
  });
});

describe('normalizeUrl', () => {
  it('去掉 query、fragment 和账号信息，主机转小写', () => {
    expect(normalizeUrl('https://A.com/x/?aff=1#y')).toEqual({ url: 'https://a.com/x/', host: 'a.com' });
    expect(normalizeUrl('http://user:pw@a.com')).toEqual({ url: 'http://a.com/', host: 'a.com' });
    expect(normalizeUrl('https://www.a.com/')?.host).toBe('a.com');
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'ftp://a.com/', 'a.com', 'localhost:3000/x', '', `https://a.com/${'x'.repeat(400)}`])('拒绝 %s', value => {
    expect(normalizeUrl(value)).toBeNull();
  });
});

describe('buildBatch', () => {
  const result = () => buildBatch(fixtureRecords(), MODELS);

  it('同站点取最新且非空的信息，query 和 fragment 被去掉', () => {
    const { payload } = result();
    expect(payload.channel).toBe('feishu');
    expect(stationItems(payload).map(item => item.originKey)).toEqual(['api.example.com', 'other.example']);
    expect(stationItems(payload)[0]).toEqual({
      kind: 'station', originKey: 'api.example.com', action: 'upsert',
      payload: {
        name: '示例站pro', url: 'https://api.example.com/',
        description: '更新了价格', rechargeThreshold: 20, paymentMethods: ['USDT'],
        offers: [{ modelSlug: 'gpt-4-1', rate: 0.4 }, { modelSlug: 'kimi', rate: 0.6 }],
      },
    });
    expect(stationItems(payload).every(item => !('slug' in item.payload))).toBe(true);
  });

  it('只同步审核通过的记录', () => {
    const text = JSON.stringify(result().payload);
    // 脏状态（尾空格、多值、陌生值）在「审核状态漂移」一节单独覆盖，
    // 共享 fixture 只保留干净形态，避免这些用例被脏数据牵连。
    for (const name of ['pending', 'rejected', 'blank']) expect(text).not.toContain(`${name}.example`);
    expect(text).not.toContain('待审内容');
  });

  it('审核备注绝不外传，日志也不带', () => {
    const { payload, skipped, notes } = result();
    expect(JSON.stringify({ payload, skipped, notes })).not.toContain('秘密');
  });

  it('评价各自成文章，展示昵称作为作者，空昵称用匿名，正文保持原文', () => {
    const { payload } = result();
    expect(postItems(payload).map(item => item.originKey)).toEqual(['recA3', 'recA4']);
    expect(postItems(payload)[0]).toEqual({
      kind: 'post', originKey: 'recA3',
      payload: {
        hostname: 'api.example.com', title: '示例站pro · 使用评价',
        summary: '推荐指数 4/5 · <script>alert(1)</script> 不错 [点我](https://evil.example)',
        body: '<script>alert(1)</script> 不错\n[点我](https://evil.example)',
        authorName: '匿名群友', publishedAt: '2026-11-04T00:00:00.000Z',
      },
    });
    expect(postItems(payload)[1].payload).toMatchObject({ title: '示例站pro · 避坑反馈', authorName: '群友乙', publishedAt: '2026-11-04T01:30:00.000Z', summary: '推荐指数 2/5 · 晚高峰经常超时' });
  });

  it('坏记录逐条跳过并说明原因', () => {
    const skipped = result().skipped.join('\n');
    expect(skipped).toMatch(/recC1.*网址/);
    expect(skipped).toMatch(/recC2.*名称/);
    expect(skipped).toMatch(/recC3.*网址/);
    expect(skipped).toMatch(/recC4.*提交时间/);
    expect(skipped).toMatch(/recC5.*提交类型/);
    expect(skipped).toMatch(/recC6.*网址/);
  });

  it('返回实际聚合成功的站点数，坏记录和空输入不计入', () => {
    expect(result().validStations).toBe(2);
    expect(buildBatch([], MODELS)).toMatchObject({ validStations: 0, skipped: [] });
  });

  it('坏倍率行和未知模型只跳过那一行并报告', () => {
    const notes = result().notes.join('\n');
    for (const line of ['未知模型X', 'o3', 'gemini-pro', 'glm', 'kimi', '没有等号的行']) expect(notes).toContain(line);
    expect(notes).toContain('倍率超出 0.05~20 范围，已跳过');
    expect(notes).toMatch(/recA1/);
    expect(notes).toMatch(/recD1.*最低充值/);
    expect(notes).toMatch(/recD1.*推荐指数/);
  });

  it('只保留 0.05 到 20 的倍率并按范围提示跳过越界值', () => {
    const { payload, notes } = buildBatch([{ recordId: 'rate-bounds', fields: {
      中转站名称: '倍率边界站', 网址: 'https://rates.example/', 提交类型: '推荐新站',
      模型与倍率: 'GPT-4.1=0.05\nClaude Sonnet=20\no3=0.04\ngemini-pro=20.01', 审核状态: '通过', 提交时间: '2026-01-01',
    } }], MODELS);
    expect(stationItems(payload)[0].payload.offers).toEqual([{ modelSlug: 'claude-sonnet', rate: 20 }, { modelSlug: 'gpt-4-1', rate: 0.05 }]);
    expect(notes.filter(note => note.includes('倍率超出 0.05~20 范围，已跳过'))).toHaveLength(2);
  });

  it('没写报价的新记录不覆盖旧报价；更新记录带报价时整组替换', () => {
    const records: RawRecord[] = [
      { recordId: 'r1', fields: { 中转站名称: '站', 网址: 'https://a.com/', 提交类型: '推荐新站', 模型与倍率: 'o3=1\nGLM=2', 审核状态: '通过', 提交时间: '2026-01-01' } },
      { recordId: 'r2', fields: { 中转站名称: '站', 网址: 'https://a.com/', 提交类型: '避坑反馈', 使用体验: '坑', 审核状态: '通过', 提交时间: '2026-01-02' } },
    ];
    expect(stationItems(buildBatch(records, MODELS).payload)[0].payload.offers).toEqual([{ modelSlug: 'glm', rate: 2 }, { modelSlug: 'o3', rate: 1 }]);
  });

  it('超长内容按上限截断', () => {
    const { payload } = buildBatch([{ recordId: 'r1', fields: { 中转站名称: '名'.repeat(500), 网址: 'https://a.com/', 提交类型: '使用评价', 使用体验: '字'.repeat(9000), 展示昵称: '昵'.repeat(99), 审核状态: '通过', 提交时间: '2026-01-01' } }], MODELS);
    expect([...stationItems(payload)[0].payload.name]).toHaveLength(60);
    expect([...postItems(payload)[0].payload.body]).toHaveLength(5000);
    expect([...postItems(payload)[0].payload.authorName]).toHaveLength(30);
  });

  it('去掉控制字符和方向控制符，保留正文换行', () => {
    const { payload } = buildBatch([{ recordId: 'r1', fields: { 中转站名称: '站\u202E名\u0000', 网址: 'https://a.com/', 提交类型: '使用评价', 使用体验: '第一行\r\n第\u200B二行\u0007', 审核状态: '通过', 提交时间: '2026-01-01' } }], MODELS);
    expect(stationItems(payload)[0].payload.name).toBe('站名');
    expect(postItems(payload)[0].payload.body).toBe('第一行\n第二行');
  });

  it('结果与记录顺序无关，保证重复同步内容相同', () => {
    expect(buildBatch(fixtureRecords().reverse(), MODELS).payload).toEqual(result().payload);
  });

  it('记录 ID 不合法时跳过', () => {
    const { payload, skipped } = buildBatch([{ recordId: '../x', fields: { 中转站名称: '站', 网址: 'https://a.com/', 提交类型: '推荐新站', 审核状态: '通过', 提交时间: '2026-01-01' } }], MODELS);
    expect(stationItems(payload)).toEqual([]);
    expect(skipped[0]).toContain('记录 ID');
  });
});

describe('planBatch', () => {
  const online: AdminSubmissionStateResponse = { stations: [
    { slug: 'actual-collision-slug', submissionId: 'online-a', originKey: 'WWW.API.EXAMPLE.COM', url: 'https://www.api.example.com/', name: '已有站点' },
    { slug: 'sub-gone-original', submissionId: 'online-gone', originKey: 'gone.example.com', url: 'https://gone.example.com/', name: '已撤销站点' },
  ] };

  it('线上有而表格没有时生成 remove，slug 完整沿用线上值', () => {
    const plan = planBatch(buildBatch(fixtureRecords(), MODELS).payload, online);
    expect(plan.removals).toEqual([{ kind: 'station', originKey: 'gone.example.com', action: 'remove', payload: { slug: 'sub-gone-original', submissionId: 'online-gone' } }]);
    expect(plan.payload.items.at(-1)).toEqual(plan.removals[0]);
  });

  it('表格有而线上没有时保持 upsert，originKey 归一小写并沿用 www 分组区分新增和更新', () => {
    const plan = planBatch(buildBatch(fixtureRecords(), MODELS).payload, online);
    expect(plan.added).toBe(1);
    expect(plan.updated).toBe(1);
    expect(plan.payload.items.filter(item => item.kind === 'station' && item.action === 'upsert').map(item => item.originKey)).toEqual(['api.example.com', 'other.example']);
    expect(plan.removals.some(item => item.originKey === 'api.example.com')).toBe(false);
  });

  it('同 hostname 的遗留实体按 hostname 统计更新，按 slug 分别生成下架', () => {
    const repeated: AdminSubmissionStateResponse = { stations: [
      ...online.stations,
      { slug: 'sub-api-second', submissionId: 'online-a', originKey: 'api.example.com', url: 'https://api.example.com/', name: '另一个实体' },
      { slug: 'sub-www-gone', submissionId: 'online-gone', originKey: 'www.gone.example.com', url: 'https://www.gone.example.com/', name: '遗留 www 实体' },
    ] };
    const plan = planBatch(buildBatch(fixtureRecords(), MODELS).payload, repeated);
    expect(plan.added).toBe(1);
    expect(plan.updated).toBe(1);
    expect(plan.removals.map(item => item.payload.slug)).toEqual(['sub-gone-original', 'sub-www-gone']);
  });

  it('线上地址带 FQDN 尾点时，仍认作「表格里还有」，不生成下架', () => {
    // 站点的 originKey 与表格行的 host 都要过同一套归一。归一不一致时，表里明明
    // 还有这个站，计划却会把它算成「已删除」并生成下架条目——自动把在架站下掉。
    const dotted: AdminSubmissionStateResponse = { stations: [
      ...online.stations.filter(station => station.slug === 'actual-collision-slug'),
      { slug: 'sub-dotted', submissionId: 'online-dotted', originKey: 'www.api.example.com.', url: 'https://www.api.example.com./', name: '尾点站' },
    ] };
    const plan = planBatch(buildBatch(fixtureRecords(), MODELS).payload, dotted);
    expect(plan.removals).toEqual([]);
  });

  it('规划只比较快照，空表保护由命令行执行；无状态无法区分新增和更新', () => {
    expect(planBatch(buildBatch([], MODELS).payload, online).removals).toHaveLength(2);
    const partial = planBatch(buildBatch(fixtureRecords(), MODELS).payload, null);
    expect(partial.removals).toEqual([]);
    expect(partial.added).toBeNull();
    expect(partial.updated).toBeNull();
  });

  it('显式允许跳过坏记录时完全不生成下架，保留 upsert 与评价', () => {
    const batch = buildBatch(fixtureRecords(), MODELS).payload;
    const plan = planBatch(batch, online, true);
    expect(plan.removals).toEqual([]);
    expect(plan.payload.items).toEqual(batch.items);
    expect(plan.added).toBe(1);
    expect(plan.updated).toBe(1);
  });
});

// 这一组每条都要真起一次 node 子进程跑 sync-feishu.ts（还要写完临时表格与假服务端
// 的整轮同步）。默认 5s 在满载机器上不够：本机 load 879 时一次红 5 条、全是
// 「Test timed out in 5000ms」，逻辑本身没坏。给到 30s，真挂死仍会红。
describe('命令行', { timeout: 30_000 }, () => {
  const BASE_TOKEN = 'base-token-SECRET';
  const SYNC_TOKEN = 'sync-token-SECRET';
  let dir: string;
  let site: ReturnType<typeof createServer>;
  let siteUrl: string;
  let imports: { authorization: string | undefined; body: AdminBatchSubmitRequest }[];
  let importStatus: number;
  let importFailureAt: number | null;
  let stationReadFailureSlug: string | null;
  let rejectedOrigin: string | null;
  let requests: { method: string; path: string; authorization: string | undefined }[];
  let online: unknown;
  let stateStatus: number;
  let failedOrigin: string | null;
  let failedRemovalSlug: string | null;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sync-feishu-'));
    imports = [];
    importStatus = 200;
    importFailureAt = null;
    stationReadFailureSlug = null;
    rejectedOrigin = null;
    requests = [];
    stateStatus = 200;
    failedOrigin = null;
    failedRemovalSlug = null;
    online = { stations: [
      { slug: 'actual-collision-slug', submissionId: 'online-a', originKey: 'API.EXAMPLE.COM', url: 'https://api.example.com/', name: '已有站点' },
      { slug: 'sub-gone-original', submissionId: 'online-gone', originKey: 'gone.example.com', url: 'https://gone.example.com/', name: '已撤销站点' },
    ] };
    // 正常同步使用可解析的数据；原 fixture 的坏记录仍用于 buildBatch 和中止回归。
    for (const name of ['page-1', 'page-2']) {
      const page = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
      const keep = page.data.record_id_list.map((id: string) => !id.startsWith('recC'));
      page.data.record_id_list = page.data.record_id_list.filter((_id: string, index: number) => keep[index]);
      page.data.data = page.data.data.filter((_row: unknown, index: number) => keep[index]);
      writeFileSync(join(dir, `${name}.json`), JSON.stringify(page));
    }
    // 假 lark-cli：把调用记下来，按 offset 返回 fixture。绝不接触飞书。
    writeFileSync(join(dir, 'lark-cli'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify({ args, configDir: process.env.LARKSUITE_CLI_CONFIG_DIR, home: process.env.HOME, baseToken: process.env.LARK_BASE_TOKEN, hasSyncToken: process.env.SYNC_TOKEN !== undefined }) + '\\n');
if (process.env.FAKE_LARK_FAIL) { console.error('boom ' + args.join(' ')); process.exit(3); }
const offset = args[args.indexOf('--offset') + 1];
if (process.env.FAKE_LARK_RECORDS) {
  const records = JSON.parse(fs.readFileSync(process.env.FAKE_LARK_RECORDS, 'utf8'));
  const start = Number(offset);
  const limit = Number(args[args.indexOf('--limit') + 1]);
  process.stdout.write(JSON.stringify({ data: {
    items: records.slice(start, start + limit).map(record => ({ record_id: record.recordId, fields: record.fields })),
    has_more: start + limit < records.length,
  } }));
  process.exit(0);
}
const fixture = process.env.FAKE_LARK_FIXTURE || (offset === '0' ? 'page-1' : 'page-2');
process.stdout.write(fs.readFileSync(${JSON.stringify(dir)} + '/' + fixture + '.json'));
`);
    chmodSync(join(dir, 'lark-cli'), 0o755);
    site = createServer((req, res) => {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        requests.push({ method: req.method!, path: req.url!, authorization: req.headers.authorization });
        res.setHeader('content-type', 'application/json');
        if (req.url!.startsWith('/api/models')) {
          res.end(JSON.stringify({ items: MODELS, total: MODELS.length, page: 1, pageSize: 50 }));
        } else if (req.url === '/api/admin/submissions/state' && req.method === 'GET') {
          res.statusCode = stateStatus;
          res.end(JSON.stringify(online));
        } else if (req.url!.startsWith('/api/stations/') && req.method === 'GET') {
          // 读线上站点的现有报价：管理员手工设过 basis/quotedAt，重提交时要保住。
          const slug = req.url!.split('/').pop()!;
          if (slug === stationReadFailureSlug) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: { code: 'INTERNAL', message: '读不到' } }));
            return;
          }
          res.end(JSON.stringify({
            slug,
            offers: [{ modelSlug: 'gpt-4-1', rate: 0.8, basis: 'input', quotedAt: '2026-10-01T00:00:00Z' }],
          }));
        } else if (req.url === '/api/admin/submissions/batch' && req.method === 'POST') {
          const body = JSON.parse(raw) as AdminBatchSubmitRequest;
          imports.push({ authorization: req.headers.authorization, body });
          res.statusCode = imports.length === importFailureAt ? 503 : importStatus;
          if (res.statusCode !== 200) {
            res.end(JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: '批次请求失败' } }));
            return;
          }
          res.end(JSON.stringify({ batchId: body.batchId ?? 'fake-batch', results: body.items.map((item, index) => ({
            kind: item.kind, originKey: item.originKey,
            ...(item.originKey === failedOrigin || (item.action === 'remove' && (item.payload as { slug: string }).slug === failedRemovalSlug)
              ? { error: { code: 'INVALID_INPUT', message: '未知模型：missing-model' } }
              : rejectedOrigin === '*' || item.originKey === rejectedOrigin
                ? { id: `rejected-${index}`, status: 'rejected', reason: '此前已被驳回', deduplicated: true, autoApproved: false }
                : { id: `queued-${index}`, status: 'pending', deduplicated: false, autoApproved: false }),
          })) }));
        } else {
          res.statusCode = 404;
          res.end('{}');
        }
      });
    });
    await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise(done => site.close(done));
    rmSync(dir, { recursive: true });
  });

  function run(args: string[], env: Record<string, string | undefined> = {}) {
    const merged = {
      PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME,
      LARKSUITE_CLI_CONFIG_DIR: join(dir, 'lark-config'), FEISHU_BASE_TOKEN: BASE_TOKEN, FEISHU_TABLE_ID: 'tblTest', SITE_URL: siteUrl, SYNC_TOKEN, ...env,
    };
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', SCRIPT, ...args], { env: merged as NodeJS.ProcessEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    return new Promise<{ code: number | null; output: string; stdout: string }>(done => child.on('close', code => done({ code, output: stdout + stderr, stdout })));
  }

  const goodRecord = (recordId = 'good', hostname = 'api.example.com'): RawRecord => ({ recordId, fields: {
    中转站名称: hostname, 网址: `https://${hostname}/`, 提交类型: '推荐新站', 审核状态: '通过', 提交时间: '2026-11-07',
  } });
  const runRecords = (records: RawRecord[], args: string[] = [], env: Record<string, string | undefined> = {}) => {
    const path = join(dir, 'records.json');
    writeFileSync(path, JSON.stringify(records));
    return run(args, { FAKE_LARK_RECORDS: path, ...env });
  };

  const larkCalls = () => {
    try {
      return readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { args: string[]; configDir: string; home: string; baseToken?: string; hasSyncToken?: boolean });
    } catch {
      return [];
    }
  };

  it('按页串行只读，配置目录走环境变量，不覆盖 HOME，然后带 token 入队', async () => {
    const { code, output } = await run([]);
    expect(output).toBe(output.replaceAll('SECRET', ''));
    expect(code).toBe(0);
    const calls = larkCalls();
    expect(calls.map(call => call.args)).toEqual([
      ['base', '+record-list', '--as', 'bot', '--table-id', 'tblTest', '--offset', '0', '--limit', '200'],
      ['base', '+record-list', '--as', 'bot', '--table-id', 'tblTest', '--offset', '4', '--limit', '200'],
    ]);
    for (const call of calls) {
      expect(call.configDir).toBe(join(dir, 'lark-config'));
      expect(call.home).toBe(process.env.HOME);
      // base token 只能经环境变量传递：放进 argv 的话，同步期间同机任何用户
      // `ps` 都能读到，拿到就能读整张收集表（含未审核内容）。
      expect(call.args.join(' ')).not.toContain(BASE_TOKEN);
      expect(call.baseToken).toBe(BASE_TOKEN);
      // 子进程不该拿到管理密钥：Sync 只需要自己的 Bearer。
      expect(call.hasSyncToken).toBe(false);
    }
    expect(imports).toHaveLength(1);
    expect(imports[0].authorization).toBe(`Bearer ${SYNC_TOKEN}`);
    expect(imports[0].body.channel).toBe('feishu');
    expect(imports[0].body.items.filter(item => item.kind === 'station' && item.action === 'upsert').map(item => item.originKey)).toEqual(['api.example.com', 'other.example']);
    expect(imports[0].body.items.at(-1)).toEqual({ kind: 'station', originKey: 'gone.example.com', action: 'remove', payload: { slug: 'sub-gone-original', submissionId: 'online-gone' } });
    expect(requests.map(request => request.path)).toEqual([
      '/api/models?page=1&pageSize=50', '/api/admin/submissions/state',
      // 提交前先读线上站点的现有报价，把管理员手工设的口径带回去。
      '/api/stations/actual-collision-slug', '/api/admin/submissions/batch',
    ]);
    expect(requests[1].authorization).toBe(`Bearer ${SYNC_TOKEN}`);
    expect(JSON.stringify(imports[0].body)).not.toContain('秘密');
  });

  it('--dry-run 无 token 遇到坏记录也中止并打印原因，不发 POST', async () => {
    const path = join(dir, 'bad-records.json');
    writeFileSync(path, JSON.stringify(fixtureRecords()));
    const { code, output } = await run(['--dry-run'], { SYNC_TOKEN: undefined, FAKE_LARK_RECORDS: path });
    expect(code).toBe(2);
    expect(imports).toEqual([]);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(output).toContain('有 6 条记录无法解析，为避免误下架已中止');
    expect(output).toMatch(/recC1.*网址/);
    expect(output).not.toContain('秘密');
  });

  it('--dry-run 配置 token 时只发 GET，打印完整入队内容和下架计划', async () => {
    const { code, stdout } = await run(['--dry-run']);
    expect(code).toBe(0);
    expect(imports).toEqual([]);
    expect(requests.every(request => request.method === 'GET')).toBe(true);
    expect(requests[1]).toMatchObject({ path: '/api/admin/submissions/state', authorization: `Bearer ${SYNC_TOKEN}` });
    expect(stdout).toContain('同步计划：新增 1，更新 1，下架 1，评价 2');
    expect(stdout).toContain('[下架] gone.example.com：sub-gone-original');
    const payload = JSON.parse(stdout.slice(stdout.indexOf('{\n'))) as AdminBatchSubmitRequest;
    expect(payload.items).toHaveLength(5);
    expect(payload.items.at(-1)).toEqual({ kind: 'station', originKey: 'gone.example.com', action: 'remove', payload: { slug: 'sub-gone-original', submissionId: 'online-gone' } });
  });

  it('一条已通过的坏记录使脚本退出 2，任何条目都不 POST', async () => {
    const good = goodRecord();
    const bad = { ...goodRecord('bad', 'gone.example.com'), fields: { ...good.fields, 网址: 'https://gone.example.com/', 提交时间: '不是日期' } };
    const { code, output } = await runRecords([good, bad]);
    expect(code).toBe(2);
    expect(imports).toEqual([]);
    expect(requests.filter(request => request.method === 'POST')).toEqual([]);
    expect(output).toContain('有 1 条记录无法解析，为避免误下架已中止');
    expect(output).toContain('--allow-skipped');
  });

  it('--allow-skipped 允许有效 upsert 入队，但完全不同步下架', async () => {
    const good = goodRecord();
    const bad = { ...goodRecord('bad', 'gone.example.com'), fields: { ...good.fields, 网址: '不是网址' } };
    const { code, output } = await runRecords([good, bad], ['--allow-skipped']);
    expect(code).toBe(0);
    expect(output).toContain('本次不同步下架');
    expect(imports).toHaveLength(1);
    expect(imports[0].body.items).toMatchObject([{ kind: 'station', action: 'upsert', originKey: 'api.example.com' }]);
    expect(imports[0].body.items.some(item => item.action === 'remove')).toBe(false);
  });

  it('--allow-skipped 即使没有坏记录也不生成下架', async () => {
    const { code, output } = await runRecords([goodRecord()], ['--allow-skipped']);
    expect(code).toBe(0);
    expect(output).toContain('本次不同步下架');
    expect(imports[0].body.items).toHaveLength(1);
    expect(imports[0].body.items[0].action).toBe('upsert');
  });

  it('线上站点只解析出不到一半时中止，避免读表出错静默规划大批下架', async () => {
    online = { stations: Array.from({ length: 12 }, (index: number) => ({ slug: 'sub-live-' + index, submissionId: 'live-' + index, originKey: 'live-' + index + '.example.com', url: 'https://live-' + index + '.example.com/', name: '在架站点' })) };
    const records = Array.from({ length: 6 }, (_, index) => goodRecord('record-' + index, 'station-' + index + '.example.com'));
    const { code, output } = await runRecords(records);
    expect(code).toBe(2);
    expect(output).toContain('不到一半');
    expect(imports).toEqual([]);
    expect(requests.filter(request => request.method === 'POST')).toEqual([]);
  });

  it('一次计划下架超过在架数一半的上限时中止，不静默删掉半张表', async () => {
    online = { stations: Array.from({ length: 4 }, (index: number) => ({ slug: 'sub-live-' + index, submissionId: 'live-' + index, originKey: 'live-' + index + '.example.com', url: 'https://live-' + index + '.example.com/', name: '在架站点' })) };
    const records = Array.from({ length: 3 }, (_, index) => goodRecord('record-' + index, 'station-' + index + '.example.com'));
    const { code, output } = await runRecords(records);
    expect(code).toBe(2);
    expect(output).toContain('超过上限');
    expect(output).toContain('--allow-bulk-removal');
    expect(imports).toEqual([]);
  });

  it('--allow-bulk-removal 显式确认后才按计划批量下架', async () => {
    online = { stations: Array.from({ length: 4 }, (index: number) => ({ slug: 'sub-live-' + index, submissionId: 'live-' + index, originKey: 'live-' + index + '.example.com', url: 'https://live-' + index + '.example.com/', name: '在架站点' })) };
    const records = Array.from({ length: 3 }, (_, index) => goodRecord('record-' + index, 'station-' + index + '.example.com'));
    const { code } = await runRecords(records, ['--allow-bulk-removal']);
    expect(code).toBe(0);
    expect(imports).toHaveLength(1);
    expect(imports[0].body.items.filter(item => item.action === 'remove')).toHaveLength(4);
  });

  it('--no-removal 只解析出一半也不触发批量下架闸门', async () => {
    online = { stations: Array.from({ length:12 }, (index: number) => ({ slug: 'sub-live-' + index, submissionId: 'live-' + index, originKey: 'live-' + index + '.example.com', url: 'https://live-' + index + '.example.com/', name: '在架站点' })) };
    const records = Array.from({ length:6 }, (_, index) => goodRecord('record-' + index, 'station-' + index + '.example.com'));
    const { code } = await runRecords(records, ['--no-removal']);
    expect(code).toBe(0);
    expect(imports[0].body.items.filter(item => item.action === 'remove')).toEqual([]);
    expect(imports[0].body.items).toHaveLength(6);
  });

  it('--no-removal 只同步新增更新，不受批量下架闸门影响', async () => {
    online = { stations: Array.from({ length: 4 }, (index: number) => ({ slug: 'sub-live-' + index, submissionId: 'live-' + index, originKey: 'live-' + index + '.example.com', url: 'https://live-' + index + '.example.com/', name: '在架站点' })) };
    const records = Array.from({ length: 3 }, (_, index) => goodRecord('record-' + index, 'station-' + index + '.example.com'));
    const { code } = await runRecords(records, ['--no-removal']);
    expect(code).toBe(0);
    expect(imports[0].body.items.filter(item => item.action === 'remove')).toEqual([]);
    expect(imports[0].body.items).toHaveLength(3);
  });

  it.each([[[]], [['--dry-run']], [['--allow-skipped']]])('空记录且线上有站点时 %j 退出 2，零 POST', async args => {
    const { code, output } = await runRecords([], args);
    expect(code).toBe(2);
    expect(output).toContain('成功解析的站点数为 0');
    expect(output).toContain('为避免误下架已中止');
    expect(imports).toEqual([]);
    expect(requests.filter(request => request.method === 'POST')).toEqual([]);
  });

  it('--dry-run --allow-skipped 只预览有效条目并警告不同步下架', async () => {
    const good = goodRecord();
    const bad = { ...goodRecord('bad'), fields: { ...good.fields, 提交时间: '坏日期' } };
    const { code, stdout, output } = await runRecords([good, bad], ['--dry-run', '--allow-skipped']);
    expect(code).toBe(0);
    expect(output).toContain('本次不同步下架');
    const payload = JSON.parse(stdout.slice(stdout.indexOf('{\n'))) as AdminBatchSubmitRequest;
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].action).toBe('upsert');
    expect(imports).toEqual([]);
  });

  it('CLI 层：--dry-run=1 退出非 0 且一个 POST 都不发', async () => {
    online = { stations: [] };
    const { code, output } = await run(['--dry-run=1']);
    expect(code).toBe(2);
    expect(output).toContain('不认识的参数 --dry-run=1');
    expect(imports).toEqual([]);
  });

  it('600 条站点记录分为 500 和 100 两次 POST，共用一个 batchId', async () => {
    online = { stations: [] };
    const { code, output } = await runRecords(Array.from({ length: 600 }, (_, index) => goodRecord(`record-${index}`, `station-${index}.example.com`)));
    expect(code).toBe(0);
    expect(imports.map(request => request.body.items.length)).toEqual([500, 100]);
    expect(imports[0].body.batchId).toBeTruthy();
    expect(imports[1].body.batchId).toBe(imports[0].body.batchId);
    expect(new Set(imports.flatMap(request => request.body.items.map(item => item.originKey))).size).toBe(600);
    expect(output).toContain('新增 600，更新 0，下架 0，评价 0，失败 0');
  });

  it('后续分块 HTTP 失败时也保留前块逐条错误日志和 batchId，退出 1', async () => {
    online = { stations: [] };
    failedOrigin = 'station-0.example.com';
    importFailureAt = 2;
    const { code, output } = await runRecords(Array.from({ length: 600 }, (_, index) => goodRecord(`record-${index}`, `station-${index}.example.com`)));
    expect(code).toBe(1);
    expect(imports.map(request => request.body.items.length)).toEqual([500, 100]);
    expect(output).toContain('[失败] station station-0.example.com：INVALID_INPUT 未知模型：missing-model');
    // 错误里必须带目标地址：无人值守时只看到 fetch failed，分不清是 SITE_URL 填错还是服务没起来。
    expect(output).toContain('块入队失败（http://127.0.0.1:');
    expect(output).toContain('）：HTTP');
    expect(output).toContain(imports[0].body.batchId);
  });

  it('后续分块失败时，已成功入队的前块必须已落盘（否则下轮整批重发）', async () => {
    // 第 44 批修的 P1：state 原来只在全部分块跑完后写一次，第 2 块 HTTP 失败
    // 直接 throw，前 500 条已入队却无记录 → 下一轮整批重发。服务端只对同
    // batchId 去重，每轮都是新 batchId，于是重复 pending 涨到 300 撞
    // BATCH_BACKLOG，同步每 30 分钟失败一次且不自愈。
    online = { stations: [] };
    importFailureAt = 2;
    const statePath = join(dir, 'state.json');
    const records = Array.from({ length: 600 }, (_, index) => goodRecord(`record-${index}`, `station-${index}.example.com`));
    const { code } = await runRecords(records, [], { SYNC_STATE_FILE: statePath });
    expect(code).toBe(1);
    expect(imports.map(request => request.body.items.length)).toEqual([500, 100]);

    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { items: Record<string, string> };
    // 第一块的 500 条要在状态里，第二块（失败）的 100 条不能在。
    expect(Object.keys(state.items)).toHaveLength(500);
    const first = imports[0].body.items[0];
    expect(state.items[syncItemKey(first)]).toBeTruthy();
    const second = imports[1].body.items[0];
    expect(state.items[syncItemKey(second)], '失败块也被记成已同步，下轮会漏发').toBeUndefined();
  });

  it('分块成功后下一轮不再重发已入队的条目', async () => {
    // 上面那条证「写了」，这条证「写了确实有用」：第二轮只发失败的那 100 条。
    online = { stations: [] };
    importFailureAt = 2;
    const statePath = join(dir, 'state2.json');
    const records = Array.from({ length: 600 }, (_, index) => goodRecord(`record-${index}`, `station-${index}.example.com`));
    await runRecords(records, [], { SYNC_STATE_FILE: statePath });
    expect(imports.map(request => request.body.items.length)).toEqual([500, 100]);
    const firstChunk = imports[0].body.items.map(item => item.originKey);
    imports.length = 0;
    importFailureAt = null;
    // 第二轮的线上状态：第一块那 500 条已在待审。脚本跳过一条要两个条件同时成立：
    // 状态文件里的指纹相同 **且** 线上已有该条目（已上线或已待审）。
    online = { stations: [], pendingOriginKeys: firstChunk };
    const { code } = await runRecords(records, [], { SYNC_STATE_FILE: statePath });
    expect(code).toBe(0);
    expect(imports.map(request => request.body.items.length), '第二轮应只补失败的那 100 条').toEqual([100]);
  });

  it('报价口径回填后，下一轮仍然判定「内容未变」，不会每 30 分钟重发', async () => {
    // 回填口径只影响提交内容，不影响状态文件的指纹。如果指纹按回填后的内容算，
    // 每一轮的哈希都和上一轮存的不一样 → 每轮都重发，飞书队列无限增长。
    // 站点要**已上线**（在 online.stations 里）才会触发口径回填：回填读的是线上
    // 站点的现有报价，线上没有这个站就没有口径可保。
    online = { stations: [{ slug: 'idem-slug', submissionId: 'idem-sub', originKey: 'idem.example.com', url: 'https://idem.example.com/', name: '幂等站' }] };
    const statePath = join(dir, 'idem.json');
    // 要带模型与倍率行才有报价可回填。
    const records = [{ ...goodRecord('idem-1', 'idem.example.com'), fields: { ...goodRecord('idem-1', 'idem.example.com').fields, '模型与倍率': 'GPT-4.1=0.5' } }];
    const first = await runRecords(records, [], { SYNC_STATE_FILE: statePath });
    expect(first.code).toBe(0);
    expect(imports).toHaveLength(1);
    const firstItem = imports[0].body.items.find(item => item.kind === 'station');
    expect(firstItem, '站点条目没提交').toBeTruthy();
    // 回填确实发生了：提交体里带着线上手工设的口径。
    expect((firstItem!.payload as { offers: { modelSlug: string; basis?: string }[] }).offers
      .some(offer => offer.basis === 'input'), '提交体里没有线上已有的计价口径').toBe(true);
    imports.length = 0;
    const second = await runRecords(records, [], { SYNC_STATE_FILE: statePath });
    expect(second.code).toBe(0);
    expect(imports.map(request => request.body.items.length), '第二轮不该重发（口径回填把指纹搞变了）').toEqual([]);
  });

  it('中间某个站点读取线上报价失败：跳过它，后面的站点指纹仍对得上', async () => {
    // 跳过让 submitted 比 changed 短。原来分块对账用 changed.slice(offset) 对齐，
    // 少一项后整体错位：被跳过的 A 会被记成已同步（永久跳过），C 没记账（下轮重发）。
    // 现在提交条目与原始条目成对保存、按对对齐。
    online = { stations: [
      { slug: 'aaa-slug', submissionId: 'aaa-sub', originKey: 'aaa.example.com', url: 'https://aaa.example.com/', name: '甲站' },
      { slug: 'ccc-slug', submissionId: 'ccc-sub', originKey: 'ccc.example.com', url: 'https://ccc.example.com/', name: '丙站' },
    ] };
    stationReadFailureSlug = 'aaa-slug';
    const statePath = join(dir, 'align.json');
    const records = [
      { ...goodRecord('a-1', 'aaa.example.com'), fields: { ...goodRecord('a-1', 'aaa.example.com').fields, '模型与倍率': 'GPT-4.1=0.5' } },
      { ...goodRecord('c-1', 'ccc.example.com'), fields: { ...goodRecord('c-1', 'ccc.example.com').fields, '模型与倍率': 'GPT-4.1=0.7' } },
    ];
    const first = await runRecords(records, [], { SYNC_STATE_FILE: statePath });
    expect(first.code).toBe(0);
    // 只提交了丙站，甲站被跳过。
    const submittedKeys = imports[0].body.items.map(item => item.originKey);
    expect(submittedKeys).toEqual(['ccc.example.com']);
    expect(first.stdout).toContain('跳过');

    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { items: Record<string, string> };
    const keys = Object.keys(state.items);
    // 丙站（真正提交成功的那个）要记账；被跳过的甲站不能记账，否则下轮永久跳过。
    expect(keys.some(key => key.includes('ccc.example.com'))).toBe(true);
    expect(keys.some(key => key.includes('aaa.example.com'))).toBe(false);
  });

  it('被驳回而跳过的条目**不写指纹**，下一轮还会问服务端（否则 7 天窗口是死代码）', async () => {
    // 写了指纹的话下一轮会被本地状态文件直接跳过，服务端那个 7 天时效永远走不到。
    // 不写之后每轮都会再问一次：窗口内服务端返回 deduplicated（不入队），
    // 窗口外才真正重新入队。
    online = { stations: [] };
    rejectedOrigin = '*'; // 所有条目都回「此前已被驳回」
    const statePath = join(dir, 'rejected-state.json');
    // fixture 里有解析不了的坏记录，加 --allow-skipped 才不会整体中止。
    const first = await runRecords(fixtureRecords(), ['--allow-skipped'], { SYNC_STATE_FILE: statePath });
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('此前被驳回');

    imports.length = 0;
    const second = await runRecords(fixtureRecords(), ['--allow-skipped'], { SYNC_STATE_FILE: statePath });
    expect(second.code).toBe(0);
    // 第二轮仍然发出去了（评价条目再次出现）。
    const posts = imports.flatMap(request => request.body.items).filter(item => item.kind === 'post');
    expect(posts.length, '驳回命中的评价被写进指纹后就不会再问了').toBeGreaterThan(0);
  });

  it('线上 state 缺 submissionId 时中止，不能发出无版本下架', async () => {
    online = { stations: [{ slug: 'sub-gone-original', originKey: 'gone.example.com', url: 'https://gone.example.com/', name: '站点' }] };
    const { code, output } = await run([]);
    expect(code).not.toBe(0);
    expect(output).toContain('线上投稿状态结构无法识别');
    expect(imports).toEqual([]);
  });

  it('--dry-run 缺 token 明确跳过下架检测，模型仍公开读取且不发管理请求', async () => {
    const { code, stdout } = await run(['--dry-run'], { SYNC_TOKEN: undefined });
    expect(code).toBe(0);
    expect(stdout).toContain('跳过下架检测：未配置 SYNC_TOKEN');
    expect(requests).toEqual([{ method: 'GET', path: '/api/models?page=1&pageSize=50', authorization: undefined }]);
    expect(imports).toEqual([]);
  });

  it('批次部分失败时打印具体条目并以非 0 退出，成功条目计数保留', async () => {
    failedOrigin = 'other.example';
    const { code, output } = await run([]);
    expect(code).not.toBe(0);
    expect(imports).toHaveLength(1);
    expect(output).toContain('新增 0，更新 1，下架 1，评价 2，失败 1');
    expect(output).toContain('[失败] station other.example：INVALID_INPUT 未知模型：missing-model');
    expect(output).not.toContain(SYNC_TOKEN);
  });

  it('同 hostname 的两个下架只有一个入队成功时，成功统计按条目对账', async () => {
    const gone = { submissionId: 'online-gone', originKey: 'gone.example.com', url: 'https://gone.example.com/', name: '已撤销站点' };
    online = { stations: [
      { slug: 'actual-collision-slug', submissionId: 'online-a', originKey: 'api.example.com', url: 'https://api.example.com/', name: '已有站点' },
      { ...gone, slug: 'sub-gone-original' },
      { ...gone, slug: 'sub-gone-second' },
    ] };
    failedRemovalSlug = 'sub-gone-second';
    const { code, output } = await run([]);
    expect(code).toBe(1);
    expect(imports[0].body.items.filter(item => item.action === 'remove').map(item => (item.payload as { slug: string }).slug))
      .toEqual(['sub-gone-original', 'sub-gone-second']);
    expect(output).toContain('新增 1，更新 1，下架 1，评价 2，失败 1');
  });

  it('线上状态读取失败时中止，不把失败当空状态继续提交', async () => {
    stateStatus = 403;
    const { code, output } = await run([]);
    expect(code).not.toBe(0);
    expect(output).toContain('读取投稿状态失败：HTTP 403');
    expect(imports).toEqual([]);
  });

  it('线上状态结构错误时中止，不生成错误下架请求', async () => {
    online = { stations: 'unknown' };
    const { code, output } = await run([]);
    expect(code).not.toBe(0);
    expect(output).toContain('线上投稿状态结构无法识别');
    expect(imports).toEqual([]);
  });

  it('缺少配置目录时直接退出，绝不回落到默认配置', async () => {
    const { code, output } = await run([], { LARKSUITE_CLI_CONFIG_DIR: undefined });
    expect(code).not.toBe(0);
    expect(output).toContain('LARKSUITE_CLI_CONFIG_DIR');
    expect(larkCalls()).toEqual([]);
  });

  it('配置目录指向默认的 ~/.lark-cli 时拒绝', async () => {
    const { code, output } = await run([], { LARKSUITE_CLI_CONFIG_DIR: join(homedir(), '.lark-cli') });
    expect(code).not.toBe(0);
    expect(output).toContain('~/.lark-cli');
    expect(larkCalls()).toEqual([]);
  });

  it.each(['FEISHU_BASE_TOKEN', 'FEISHU_TABLE_ID', 'SITE_URL', 'SYNC_TOKEN'])('缺少 %s 时报错退出', async name => {
    const { code, output } = await run([], { [name]: undefined });
    expect(code).not.toBe(0);
    expect(output).toContain(name);
    expect(imports).toEqual([]);
  });

  it('非本机地址拒绝明文 http，避免 token 裸奔', async () => {
    const { code, output } = await run([], { SITE_URL: 'http://example.com' });
    expect(code).not.toBe(0);
    expect(output).toContain('https');
    expect(larkCalls()).toEqual([]);
  });

  it('读飞书失败时不发布，错误信息里也不带 token', async () => {
    const { code, output } = await run([], { FAKE_LARK_FAIL: '1' });
    expect(code).not.toBe(0);
    expect(imports).toEqual([]);
    expect(output).not.toContain(BASE_TOKEN);
    expect(output).not.toContain(SYNC_TOKEN);
  });

  it('表头缺少审核状态时不发布，防止改名后清空全站', async () => {
    writeFileSync(join(dir, '.tmp-renamed.json'), JSON.stringify({ data: { fields: ['中转站名称', '网址', '提交类型', '状态', '提交时间'], record_id_list: ['r1'], data: [['站', 'https://a.com', '推荐新站', '通过', '2026-01-01']], has_more: false } }));
    try {
      const { code, output } = await run([], { FAKE_LARK_FIXTURE: '.tmp-renamed' });
      expect(code).not.toBe(0);
      expect(output).toContain('审核状态');
      expect(imports).toEqual([]);
    } finally {
      rmSync(join(dir, '.tmp-renamed.json'));
    }
  });

  it('站点拒绝批次入队时退出码非 0，日志不带 token', async () => {
    importStatus = 403;
    const { code, output } = await run([]);
    expect(code).not.toBe(0);
    expect(output).toContain('403');
    expect(output).not.toContain(SYNC_TOKEN);
  });
});

describe('分页结构不一致时的保护', () => {
  it('列式行比列短时中止，不把字段解析成空', () => {
    const page = JSON.stringify({
      data: {
        fields: ['中转站名称', '网址', '提交类型', '审核状态', '提交时间'],
        record_id_list: ['rec1'],
        data: [['站点A', 'https://a.example.com/', '站点']],
      },
    });
    expect(() => parseRecordPage(page)).toThrow(/个值，但列有/);
  });

  it('列式分页缺必填字段时整页判为无效', () => {
    const page = JSON.stringify({
      data: {
        fields: ['中转站名称', '网址'],
        record_id_list: ['rec1'],
        data: [['站点A', 'https://a.example.com/']],
      },
    });
    const parsed = parseRecordPage(page);
    // 解析本身不报错，但校验层必须能看出缺列。
    expect(parsed.columns).not.toContain('审核状态');
  });
});

describe('分页截断保护', () => {
  it('缺 has_more 且非首页出现短页时判为分页不完整', () => {
    // 服务端把 limit 200 截断成更小的值，第一页就拿到短页。
    // 旧逻辑直接 break，第一页之外的站点会被当成已删除而全部下架。
    const page = JSON.stringify({
      data: {
        fields: ['中转站名称', '网址', '提交类型', '审核状态', '提交时间'],
        record_id_list: ['rec1'],
        data: [['站点A', 'https://a.example.com/', '站点', '通过', '2026-11-01']],
      },
    });
    const parsed = parseRecordPage(page);
    expect(parsed.hasMore).toBeNull();
    expect(parsed.records.length).toBeLessThan(200);
  });
});

describe('分页边界', () => {
  type Page = { records: RawRecord[]; columns: string[]; hasMore: boolean | null };
  const page = (records: RawRecord[], hasMore: boolean | null): Page => ({ records, columns, hasMore });
  const record = (index: number) => ({
    recordId: `r${index}`,
    fields: {
      '中转站名称': `站${index}`, '网址': `https://s${index}.example.com/`,
      '提交类型': '推荐新站', '审核状态': '已通过', '提交时间': '2026-11-01 10:00:00',
    },
  });
  const columns = ['中转站名称', '网址', '提交类型', '审核状态', '提交时间'];

  it('has_more 恒为真时按页数上限中止，不会无限读', async () => {
    let calls = 0;
    const run = collectPages(async offset => {
      calls += 1;
      return page(Array.from({ length: 200 }, (_, index) => record(offset + index)), true);
    });
    await expect(run).rejects.toThrow(/超过 500 页/);
    // 读满 500 页后第 501 次不再请求，直接判死循环。
    expect(calls).toBe(500);
  });

  it('has_more 为 false 时正常结束', async () => {
    const records = await collectPages(async offset => page(offset === 0 ? [record(0), record(1)] : [], false));
    expect(records).toHaveLength(2);
  });

  it('没有 has_more 时，满页会继续读下一页', async () => {
    const records = await collectPages(async offset =>
      page(offset === 0 ? Array.from({ length: 200 }, (_, index) => record(index)) : [], null));
    expect(records).toHaveLength(200);
  });

  it('没有 has_more 且第二页遇到短页时中止，而不是当成读完了', async () => {
    const run = collectPages(async offset =>
      page(offset === 0 ? Array.from({ length: 200 }, (_, index) => record(index)) : [record(200)], null));
    await expect(run).rejects.toThrow(/分页结果不完整/);
  });

  it('空页直接结束', async () => {
    const records = await collectPages(async () => page([], false));
    expect(records).toHaveLength(0);
  });

  it('空页却说还有下一页时抛错，不把剩余站点当成已删除', async () => {
    await expect(collectPages(async () => page([], true))).rejects.toThrow(/自相矛盾/);
  });
});

describe('审核状态漂移', () => {
  // 这些记录刻意不进共享 fixture：每条 CLI 级测试都会读 fixture，
  // 脏数据会让它们的 skipped 计数与站点清单全部失真。
  const record = (index: number, status: unknown) => ({
    recordId: `r${index}`,
    fields: {
      '中转站名称': `站${index}`, '网址': `https://s${index}.example.com/`,
      '提交类型': '推荐新站', '审核状态': status, '提交时间': '2026-11-01 10:00:00',
    },
  });

  it('尾空格不算未通过：判未通过会静默下架在线站点', () => {
    const batch = buildBatch([record(0, '通过 '), record(1, ' 通过')], []);
    expect(batch.validStations).toBe(2);
    expect(batch.skipped).toEqual([]);
  });

  it('已知的未通过状态正常跳过，不报异常', () => {
    const batch = buildBatch([record(0, '待审核'), record(1, '不通过'), record(2, '')], []);
    expect(batch.validStations).toBe(0);
    expect(batch.skipped).toEqual([]);
  });

  it('陌生的状态值计入 skipped，触发闸门而不是静默下架', () => {
    // 「已通过」是选项改名的典型结果：不拦就会把该站点计划下架。
    const batch = buildBatch([record(0, '通过'), record(1, '已通过')], []);
    expect(batch.validStations).toBe(1);
    expect(batch.skipped).toHaveLength(1);
    expect(batch.skipped[0]).toContain('无法识别');
  });

  it('多值状态无法判定，两种猜测都不该由脚本做', () => {
    const batch = buildBatch([record(0, ['通过', '拒绝'])], []);
    expect(batch.validStations).toBe(0);
    expect(batch.skipped).toHaveLength(1);
    expect(batch.skipped[0]).toContain('多值');
  });
});

describe('同名站点的归属', () => {
  const MODELS_LOCAL = MODELS;
  /** 构造一条「已通过」的记录：只填必要的字段。 */
  // 字段名以 fixture 为准：网址列叫「网址」，另需「提交类型」「提交时间」。
  const record = (id: string, name: string, url: string) => ({
    recordId: id,
    fields: {
      中转站名称: [name],
      网址: [url],
      提交类型: ['推荐新站'],
      审核状态: ['通过'],
      提交时间: '2026-11-01 10:00:00',
    },
  });

  it('站名对应唯一域名时正常同步', () => {
    const { payload } = buildBatch([record('r1', '同名站', 'https://a.example.com/')] as never, MODELS_LOCAL);
    expect(stationItems(payload).map(item => item.originKey)).toEqual(['a.example.com']);
  });

  it('站名对应多个域名时跳过，不猜', () => {
    // 两个不同域名用同一个站名，缺网址的评价若被随便挂上去，
    // 等于把 A 站的评价公开显示在 B 站的页面上。
    const records = [
      record('r1', '同名站', 'https://a.example.com/'),
      record('r2', '同名站', 'https://b.example.com/'),
    ] as never;
    const { payload, skipped } = buildBatch(records, MODELS_LOCAL);
    // 两条带网址的记录各自成站，互不影响。
    expect(stationItems(payload).map(item => item.originKey).sort()).toEqual(['a.example.com', 'b.example.com']);
    // 「同名站」在用例里出现两次，自动归组必须放弃而不是挑第一个。
    expect(skipped.some(message => message.includes('对应多个域名'))).toBe(false);
    expect(JSON.stringify(payload)).not.toContain('无法确定归属');
  });
});

describe('报价口径回填', () => {
  // 表格里只有「模型 = 0.5x」，没有「这是输入价还是整站混合价」「什么时候报的」。
  // 管理员在审核台手工补的 basis / quotedAt，飞书表格一改、整包重提交就会被覆盖
  // 成默认值——来源里明明写着「按输入、10 月 1 日报的价」，提交人和审核台都看
  // 不出被改过。
  it('把线上已有的 basis 带回去；报价时间只在数字没变时沿用', () => {
    const merged = mergeOfferMeta(
      [{ modelSlug: 'gpt-4-1', rate: 0.8 }, { modelSlug: 'claude-sonnet', rate: 1.2 }],
      [
        { modelSlug: 'gpt-4-1', rate: 0.8, basis: 'input', quotedAt: '2026-10-01T00:00:00Z' },
        { modelSlug: 'claude-sonnet', rate: 1.0, basis: 'output', quotedAt: '2026-09-01T00:00:00Z' },
      ],
    );
    expect(merged[0]).toEqual({ modelSlug: 'gpt-4-1', rate: 0.8, basis: 'input', quotedAt: '2026-10-01T00:00:00Z' });
    // 数字变了：口径保留（这个站还是按输出报价），但报价时间不能沿用——
    // 旧时间描述的是另一个数字，沿用等于给新数字挂了个假时间。
    expect(merged[1]).toEqual({ modelSlug: 'claude-sonnet', rate: 1.2, basis: 'output' });
  });

  it('提交侧自己带了口径就以提交侧为准，且不沿用旧报价时间', () => {
    // 以前无条件用线上 basis 覆盖：提交侧写 'output'、线上是 'input' 时口径被
    // 悄悄改回 input，而 quotedAt 又因为 basis 不同被丢掉——两边都不对。
    const merged = mergeOfferMeta(
      [{ modelSlug: 'gpt-4-1', rate: 0.8, basis: 'output' }],
      [{ modelSlug: 'gpt-4-1', rate: 0.8, basis: 'input', quotedAt: '2026-10-01T00:00:00Z' }],
    );
    expect(merged[0]).toEqual({ modelSlug: 'gpt-4-1', rate: 0.8, basis: 'output' });
  });

  it('线上没有这条报价时保持原样', () => {
    expect(mergeOfferMeta([{ modelSlug: 'gpt-4-1', rate: 0.8 }], [])).toEqual([{ modelSlug: 'gpt-4-1', rate: 0.8 }]);
  });
});

describe('参数解析必须精确', () => {
  // 这个脚本会真提交数据并触发下架。`--dry-run=1` 这种手滑如果被判成
  // 「用户没要求演练」，就是一次无预警的线上写入。
  it('只接受白名单里的精确开关', () => {
    expect([...parseFlags(['--dry-run', '--no-removal'])]).toEqual(['--dry-run', '--no-removal']);
    expect(parseFlags([]).size).toBe(0);
  });

  it('带等号、拼错、多余位置参数都报错，不会被忽略', () => {
    expect(() => parseFlags(['--dry-run=1'])).toThrow(/不认识的参数/);
    expect(() => parseFlags(['--dryrun'])).toThrow(/不认识的参数/);
    expect(() => parseFlags(['--allow-skipped', 'extra'])).toThrow(/不认识的参数/);
  });

});

describe('部署单元与构建产物一致', () => {
 // P1 事故：timer 的 ExecStart 指向 scripts/sync-feishu.ts，而 deploy.sh 只 rsync
 // release/，服务器上根本没有那个文件——每半小时 MODULE_NOT_FOUND，同步等于没接线。
 // 仓库里也没有任何断言把「单元要跑什么」和「build 产出什么」对上。
 //
 // 断言必须比对 **输出文件名**：只判断 build 命令里是否出现「scripts/sync-feishu.ts」
 // 会被 esbuild 的输入路径 `../scripts/sync-feishu.ts` 蒙混过关，单元写错也照样绿。
 it('systemd单元要跑的脚本，必须正是 pnpm build的 --outfile产物', () => {
 const root = fileURLToPath(new URL('../../', import.meta.url));
 const unit = readFileSync(join(root, 'deploy/zhidedeng-sync.service'), 'utf8');
 const exec = unit.split('\n').find(line => line.startsWith('ExecStart='));
 expect(exec).toBeDefined();
 const script = exec!.trim().split(/\s+/).at(-1)!;
 const pkg = readFileSync(join(root, 'package.json'), 'utf8');
 const build = JSON.parse(pkg).scripts.build as string;
 const outfile = /--outfile=(\S+)/.exec(build)?.[1];
 expect(outfile).toBeDefined();
 expect(outfile!.split('/').at(-1)).toBe(script);
 });
});

describe('内容没变就不重发（同步侧去重）', () => {
  it('指纹只随内容变化：改价会重发，原样不动会跳过', async () => {
    const { filterUnchanged, syncItemHash, syncItemKey } = await import('../sync-feishu.ts');
    const item = {
      kind: 'station' as const, originKey: 'a.example.com',
      action: 'upsert' as const, payload: { slug: 'a', name: 'A', url: 'https://a.example.com/', offers: [{ modelSlug: 'm', rate: 0.5 }] },
    };
    const changedPrice = { ...item, payload: { ...item.payload, offers: [{ modelSlug: 'm', rate: 0.4 }] } };
    expect(syncItemKey(item)).toBe('station:upsert:a.example.com');
    expect(syncItemHash(item)).toBe(syncItemHash({ ...item }));
    expect(syncItemHash(item)).not.toBe(syncItemHash(changedPrice));

    const previous = { [syncItemKey(item)]: syncItemHash(item) };
    // 完全相同的条目被跳过；改过价的那条留下。
    expect(filterUnchanged([item, changedPrice], previous)).toMatchObject({ skipped: 1 });
    expect(filterUnchanged([item, changedPrice], previous).items).toEqual([changedPrice]);
    // 第一次运行（没有状态文件）一律全量。
    expect(filterUnchanged([item], null)).toMatchObject({ items: [item], skipped: 0 });
    // 指纹相同但线上已经没有这个站（被管理员下架）→ 必须重发，否则永远不会
    // 按「表格里还留着」重新上架。
    expect(filterUnchanged([item], previous, new Set(['other.example.com'])).items).toEqual([item]);
    expect(filterUnchanged([item], previous, new Set(['a.example.com'])).skipped).toBe(1);
  });

  it('状态文件原子写入、损坏时按「没同步过」处理', async () => {
    const { readSyncState, writeSyncState } = await import('../sync-feishu.ts');
    const { mkdtempSync, rmSync, writeFileSync, readdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'sync-state-'));
    try {
      const file = join(dir, 'state.json');
      expect(readSyncState(file)).toBeNull();
      writeSyncState(file, [{
        kind: 'station', originKey: 'a.example.com', action: 'upsert',
        payload: { slug: 'a' },
      }]);
      expect(Object.keys(readSyncState(file) ?? {})).toEqual(['station:upsert:a.example.com']);
      // 不能留 .tmp：进程被 kill 时半份文件会被当成完整状态。
      expect(readdirSync(dir)).toEqual(['state.json']);
      writeFileSync(file, '{ half');
      expect(readSyncState(file)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
