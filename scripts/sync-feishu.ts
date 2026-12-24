#!/usr/bin/env node
// 把飞书收集表里审核通过的记录提交到投稿队列。确定性脚本，不调用任何 LLM，对飞书只读。
//
//   LARKSUITE_CLI_CONFIG_DIR  lark-cli 配置目录。必填，不回落到默认的 ~/.lark-cli，防止读到其他组织的配置
//   FEISHU_BASE_TOKEN         多维表格 token
//   FEISHU_TABLE_ID           数据表 ID
//   SITE_URL                  站点地址。管理接口不对公网开放，在服务器本机运行，用 http://127.0.0.1:PORT
//   SYNC_TOKEN                管理接口密钥，至少 32 位。dry-run 缺省时跳过下架检测
//
//   SYNC_STATE_FILE           内容级去重的状态文件。远端站点默认写在脚本目录；
//                             systemd 下必须指向可写目录（见 deploy/zhidedeng-sync.service）
//
//   node scripts/sync-feishu.ts [--dry-run] [--allow-skipped] [--no-removal] [--allow-bulk-removal] [--full]
//
//   --full  忽略状态文件，强制把整张表重新入队一遍（线上被手工删过、要按表格重铺时用）
//
// 任何读取失败都中止且不入队：把读取失败当成空表会生成错误的下架请求。
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { feishuHostnameKey, MAX_RATE, MIN_RATE } from '@zhidedeng/shared';
import type { AdminBatchSubmitRequest, AdminBatchSubmitResponse, AdminSubmissionStateResponse, CatalogImportPost, CatalogImportStation } from '@zhidedeng/shared';

export interface RawRecord {
  recordId: string;
  fields: Record<string, unknown>;
}

interface SiteModel {
  slug: string;
  name: string;
}

const PAGE_SIZE = 200;
/** 页数上限。has_more 恒为 true 或 offset 不推进时会无限循环，读到这么多页就中止。 */
const MAX_PAGES = 500;
const BATCH_SIZE = 500;
const APPROVED = '通过';
/**
 * 明确表示「还没审 / 没通过」的状态。只有这些才允许静默跳过。
 *
 * 审核状态是人工在多维表格里选的下拉值，改选项名、多打一个空格都会让
 * 整行落到「不等于通过」的分支——那个站点就会被计划下架，而 skipped 仍是 0、
 * 日志里只有一行混在正常条目里的 [下架]，几乎发现不了。
 * 所以不在这份名单里的非空值一律当作数据异常，计入 skipped 交给闸门处理。
 */
const REJECTED_STATUSES = new Set(['未审核', '待审核', '不通过', '未通过', '已拒绝', '拒绝']);
const REQUIRED_COLUMNS = ['中转站名称', '网址', '提交类型', '审核状态', '提交时间'];
const REVIEW_TYPES = new Set(['使用评价', '避坑反馈']);
const SUBMISSION_TYPES = new Set(['推荐新站', '更新信息', ...REVIEW_TYPES]);
const DEFAULT_DESCRIPTION = '群友提交的中转站，信息未经平台核实。';
const ANONYMOUS = '匿名群友';
const LIMITS = { name: 60, nickname: 30, description: 300, body: 5000, excerpt: 100, payment: 20, payments: 10, modelLine: 120, offerLines: 100, url: 300 };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** record-list 文档没写返回结构，这里接受列式和对象式两种；认不出就抛错，绝不当成空表。 */
export function parseRecordPage(stdout: string): { records: RawRecord[]; columns: string[]; hasMore: boolean | null } {
  const parsed: unknown = JSON.parse(stdout);
  if (!isObject(parsed)) throw new Error('lark-cli 返回的不是 JSON 对象');
  if (parsed.ok === false || (typeof parsed.code === 'number' && parsed.code !== 0)) throw new Error('lark-cli 返回错误');
  const data = isObject(parsed.data) ? parsed.data : parsed;
  const hasMore = typeof data.has_more === 'boolean' ? data.has_more : null;

  if (Array.isArray(data.data) && Array.isArray(data.fields) && Array.isArray(data.record_id_list)) {
    const columns = data.fields.map(field => isObject(field) ? String(field.name ?? field.field_name) : String(field));
    const ids: unknown[] = data.record_id_list;
    if (ids.length !== data.data.length) throw new Error('记录 ID 与数据行数量不一致');
    const records = data.data.map((row: unknown, index): RawRecord => {
      if (!Array.isArray(row)) throw new Error('数据行不是数组');
      // 行比列短意味着这一页字段对不齐：按列名取「审核状态」会拿到 undefined，
      // 被当成未通过，进而生成下架请求。宁可中止。
      if (row.length !== columns.length) throw new Error(`第 ${index + 1} 行有 ${row.length} 个值，但列有 ${columns.length} 个`);
      return { recordId: String(ids[index]), fields: Object.fromEntries(columns.map((column, cell) => [column, row[cell]])) };
    });
    return { records, columns, hasMore };
  }

  const items = data.items ?? data.records;
  if (Array.isArray(items)) {
    const records = items.map((item: unknown): RawRecord => {
      if (!isObject(item) || !isObject(item.fields)) throw new Error('记录结构无法识别');
      return { recordId: String(item.record_id ?? item.id), fields: item.fields };
    });
    return { records, columns: [...new Set(records.flatMap(record => Object.keys(record.fields)))], hasMore };
  }
  throw new Error('lark-cli 返回结构无法识别');
}

/** 单元格可能是字符串、数字、选项数组或富文本片段数组。多个片段直接拼接，所以 ['通过','拒绝'] 不等于「通过」。 */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(cellText).join('');
  if (isObject(value)) return cellText(value.text ?? value.name ?? value.value);
  return '';
}

function cellList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(cellText);
  const text = cellText(value);
  return text ? [text] : [];
}

function cellLink(value: unknown): string {
  const cell = Array.isArray(value) ? value[0] as unknown : value;
  if (isObject(cell) && typeof cell.link === 'string') return cell.link;
  const text = cellText(cell).trim();
  return text.match(/^\[[^\]]*\]\((.*)\)$/)?.[1] ?? text;
}

function clip(text: string, max: number) {
  return [...text].slice(0, max).join('');
}

/** 去掉控制字符和不可见的方向控制符。多行文本保留换行。 */
function cleanText(value: string, max: number) {
  return clip(value.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/[\p{Cc}\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu, char => char === '\n' ? char : '').trim(), max);
}

function cleanLine(value: string, max: number) {
  return clip(cleanText(value, Infinity).replace(/\s+/g, ' '), max);
}

/** 只留协议、主机、路径。query、fragment 和账号信息可能带邀请码。 */
export function normalizeUrl(raw: string): { url: string; host: string } | null {
  const text = raw.trim();
  if (!text || text.length > LIMITS.url) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return null;
  url.search = '';
  url.hash = '';
  url.username = '';
  url.password = '';
  return { url: url.href, host: feishuHostnameKey(url.hostname) };
}

function parseSubmittedAt(value: unknown): number | null {
  const text = cellText(value).trim();
  if (/^\d{10}$/.test(text)) return Number(text) * 1000;
  if (/^\d{13}$/.test(text)) return Number(text);
  // 表格日期不带时区，按东八区理解。
  const local = text.replaceAll('/', '-').match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(:\d{2})?)?$/);
  const time = local ? Date.parse(`${local[1]}T${local[2] ?? '00:00'}${local[3] ?? ':00'}+08:00`) : Date.parse(text);
  return Number.isNaN(time) ? null : time;
}

const normalizeModelName = (name: string) => name.toLowerCase().replace(/[\s_.-]+/g, '');

function parseOffers(raw: unknown, models: Map<string, string>, report: (message: string) => void) {
  const offers = new Map<string, number>();
  const lines = cellText(raw).split(/\r?\n/).map(line => cleanLine(line, LIMITS.modelLine)).filter(Boolean);
  if (lines.length > LIMITS.offerLines) report(`倍率行超过 ${LIMITS.offerLines} 行，其余忽略`);
  for (const line of lines.slice(0, LIMITS.offerLines)) {
    const parts = line.match(/^(.+?)\s*[=＝]\s*(.+)$/);
    if (!parts) {
      report(`倍率行格式不对，已跳过：${line}`);
      continue;
    }
    const modelSlug = models.get(normalizeModelName(parts[1]));
    if (!modelSlug) {
      report(`模型匹配不到，已跳过：${line}`);
      continue;
    }
    const rate = /^\d+(\.\d+)?\s*[xX倍]?$/.test(parts[2]) ? Number.parseFloat(parts[2]) : Number.NaN;
    if (!Number.isFinite(rate)) {
      report(`倍率必须是大于 0 的数字，已跳过：${line}`);
      continue;
    }
    if (rate < MIN_RATE || rate > MAX_RATE) {
      report(`倍率超出 ${MIN_RATE}~${MAX_RATE} 范围，已跳过`);
      continue;
    }
    offers.set(modelSlug, rate);
  }
  return [...offers].map(([modelSlug, rate]) => ({ modelSlug, rate })).sort((a, b) => a.modelSlug.localeCompare(b.modelSlug));
}

/**
 * 读线上某个站点的现有报价（用于回填管理员手工设的口径与报价时间）。
 *
 * 表格里只有「模型 = 0.5x」，没有「这是输入价还是整站混合价」「什么时候报的」。
 * 管理员在审核台手工补上 basis / quotedAt 之后，飞书表格一改、整包重提交就会把
 * 这两个字段覆盖成默认值（blended / null）——来源里明明写着「按输入、10 月 1 日
 * 报的价」，提交人和审核台都看不出被改过。所以重提交前要把线上的口径带回来。
 */
async function readStationOffers(site: URL, slug: string): Promise<{ modelSlug: string; rate: number; basis?: string; quotedAt?: string | null }[]> {
  const response = await fetch(new URL(`/api/stations/${encodeURIComponent(slug)}`, site), { signal: AbortSignal.timeout(MODELS_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`读取站点 ${slug} 的现有报价失败：HTTP ${response.status}`);
  const body = await response.json() as { offers?: unknown };
  // 不是数组就当读失败抛出去（外层会跳过该站）：静默当空数组提交会把管理员
  // 手工设的计价口径整批清掉，比这一轮不同步糟得多。
  if (!Array.isArray(body.offers)) throw new Error('响应里没有 offers 数组（接口形状变了？）');
  return body.offers.filter((offer): offer is { modelSlug: string; rate: number; basis?: string; quotedAt?: string | null } => {
    const item = offer as { modelSlug?: unknown; rate?: unknown };
    return typeof item.modelSlug === 'string' && typeof item.rate === 'number';
  });
}

/**
 * 把线上已有的计价口径回填进要提交的报价。
 *
 * 口径（basis）是「这个站对这个模型怎么报价」的属性，数字变了也还是同一个口径，
 * 所以一律带回。报价时间（quotedAt）描述的是**那个数字**的来源时间：数字没变就
 * 继续有效，变了就不能沿用——沿用等于给新数字挂一个旧时间，比标 null 更糟。
 */
export function mergeOfferMeta(
  submitted: { modelSlug: string; rate: number; basis?: string }[],
  existing: { modelSlug: string; rate: number; basis?: string; quotedAt?: string | null }[],
): { modelSlug: string; rate: number; basis?: string; quotedAt?: string | null }[] {
  const byModel = new Map(existing.map(offer => [offer.modelSlug, offer]));
  return submitted.map(offer => {
    const previous = byModel.get(offer.modelSlug);
    if (!previous) return { ...offer };
    const merged: { modelSlug: string; rate: number; basis?: string; quotedAt?: string | null } = { ...offer };
    // 提交侧自己带了口径就以它为准：以前无条件用线上值覆盖，提交侧写 'output'、
    // 线上是 'input' 时口径会被悄悄改回 input，而它的 quotedAt 又被丢掉——两边都不对。
    // 注意：今天的 parseOffers 只产出 {modelSlug, rate}，所以 submitted.basis 恒为
    // undefined、这条分支实际走不到。写在这里是因为它是「表格覆盖管理员口径」的唯一
    // 防线——将来谁给提交侧加了 basis，这里必须保持提交侧优先。
    if (merged.basis === undefined && typeof previous.basis === 'string') merged.basis = previous.basis;
    // 报价时间描述的是「那个数字、那个口径」的来源时间：数字或口径变了都不能沿用。
    // 提交侧没带 basis 时口径一律继承线上（merged.basis = previous.basis），
    // 这时沿用旧时间是对的；将来若提交侧自己带了一个不同的 basis，就不能沿用
    // ——那是新口径下的新数字，旧时间已经不对应它了。
    const sameBasis = offer.basis === undefined || offer.basis === previous.basis;
    if (previous.rate === offer.rate && sameBasis && (typeof previous.quotedAt === 'string' || previous.quotedAt === null)) {
      merged.quotedAt = previous.quotedAt;
    }
    return merged;
  });
}

interface Submission {
  recordId: string;
  type: string;
  name: string;
  site: { url: string; host: string } | null;
  offers: CatalogImportStation['offers'];
  threshold: number | null;
  payments: string[];
  score: number | null;
  text: string;
  nickname: string;
  time: number;
}

type StationItem = {
  kind: 'station'; originKey: string; action: 'upsert'; payload: Omit<CatalogImportStation, 'slug'>;
};
type PostItem = {
  kind: 'post'; originKey: string;
  payload: Omit<CatalogImportPost, 'recordId' | 'stationSlug'> & { hostname: string };
};
type RemovalItem = { kind: 'station'; originKey: string; action: 'remove'; payload: { slug: string; submissionId: string } };

function parseSubmission(record: RawRecord, models: Map<string, string>, notes: string[]): Submission | string {
  const { recordId, fields } = record;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(recordId)) return '记录 ID 不合法';
  const name = cleanLine(cellText(fields['中转站名称']), LIMITS.name);
  if (!name) return '缺少中转站名称';
  const type = cellText(fields['提交类型']);
  if (!SUBMISSION_TYPES.has(type)) return '提交类型无法识别';
  const time = parseSubmittedAt(fields['提交时间']);
  if (time === null) return '提交时间无法解析';
  const rawUrl = cellLink(fields['网址']);
  const site = normalizeUrl(rawUrl);
  if (rawUrl && !site) return '网址无效，只接受 http/https';

  const report = (message: string) => notes.push(`${recordId}：${message}`);
  const thresholdText = cellText(fields['最低充值（元）']).trim();
  const threshold = /^\d+(\.\d+)?$/.test(thresholdText) ? Number(thresholdText) : null;
  if (thresholdText && threshold === null) report('最低充值不是数字，已按未填写处理');
  const scoreText = cellText(fields['推荐指数']).trim();
  const score = /^[1-5]$/.test(scoreText) ? Number(scoreText) : null;
  if (scoreText && score === null) report('推荐指数不在 1-5 之间，已忽略');

  return {
    recordId, type, name, site, threshold, score, time,
    offers: parseOffers(fields['模型与倍率'], models, report),
    payments: cellList(fields['支付方式']).map(item => cleanLine(item, LIMITS.payment)).filter(Boolean).slice(0, LIMITS.payments),
    text: cleanText(cellText(fields['使用体验']), LIMITS.body),
    nickname: cleanLine(cellText(fields['展示昵称']), LIMITS.nickname),
  };
}

/**
 * 只接触审核状态严格等于「通过」的记录；其他记录连内容都不进日志。审核备注从不读取。
 * 同一站点（按主机名归并）的站点信息逐项取最新一条非空的值，所以一条没填报价的评价不会冲掉报价。
 */
export function buildBatch(records: RawRecord[], models: SiteModel[]) {
  const skipped: string[] = [];
  const notes: string[] = [];
  const modelIndex = new Map(models.flatMap(model => [[normalizeModelName(model.name), model.slug], [normalizeModelName(model.slug), model.slug]] as const));

  const submissions: Submission[] = [];
  for (const record of records) {
    // cleanLine 会 trim 并收敛内部空白：表格里常见的「通过 」尾空格不该等同于未通过。
    // 判成未通过会把这个站点计划下架，而人工多打一个空格显然不是那个意思。
    const rawStatus = record.fields['审核状态'];
    // 多值单元格不猜：既可能是误操作选了「通过+拒绝」，也可能是列配置错了。
    // 猜通过会放出被拒内容，猜未通过会下架在线站点，两种都不该由脚本决定。
    if (Array.isArray(rawStatus) && rawStatus.length > 1) {
      skipped.push(`${record.recordId}：审核状态是多值（${rawStatus.map(item => cellText(item)).join('/')}），无法判定`);
      continue;
    }
    const status = cleanLine(cellText(Array.isArray(rawStatus) ? rawStatus[0] : rawStatus), 20);
    if (status !== APPROVED) {
      if (status === '' || REJECTED_STATUSES.has(status)) continue;
      // 既不是通过、也不是已知的未通过值：多半是选项被改名或多打了字。
      // 当成未通过会静默下架这个站点，所以记进 skipped，由既有闸门拦住整批。
      skipped.push(`${record.recordId}：审核状态「${status}」无法识别，可能是表格选项被改名`);
      continue;
    }
    const parsed = parseSubmission(record, modelIndex, notes);
    if (typeof parsed === 'string') skipped.push(`${record.recordId}：${parsed}`);
    else submissions.push(parsed);
  }
  // 从新到旧。同一时间按记录 ID 定序，保证结果与读取顺序无关。
  submissions.sort((a, b) => b.time - a.time || a.recordId.localeCompare(b.recordId));

  // 没填网址的评价按站名归到已有站点。
  //
  // 只在站名对应**唯一**域名时才自动归组。早先是「先到先得」：两个不同域名
  // 用了同一个站名时，缺网址的评价会被任意挂到其中一个域名上；而评价是公开
  // 展示的，挂错等于把 A 站的评价发到 B 站页面上。有歧义时宁可跳过并报出来，
  // 让人补网址。
  const hostsByName = new Map<string, Set<string>>();
  for (const { site, name } of submissions) {
    if (!site) continue;
    const key = name.toLowerCase();
    hostsByName.set(key, (hostsByName.get(key) ?? new Set()).add(site.host));
  }
  const hostByName = new Map<string, string>();
  const ambiguousNames = new Set<string>();
  for (const [name, hosts] of hostsByName) {
    if (hosts.size === 1) hostByName.set(name, [...hosts][0]!);
    else ambiguousNames.add(name);
  }
  const groups = new Map<string, Submission[]>();
  for (const submission of submissions) {
    const host = submission.site?.host ?? hostByName.get(submission.name.toLowerCase());
    if (!host) {
      skipped.push(ambiguousNames.has(submission.name.toLowerCase())
        ? `${submission.recordId}：缺少网址，且站名「${submission.name}」对应多个域名，无法确定归属`
        : `${submission.recordId}：缺少网址，也找不到同名站点`);
      continue;
    }
    groups.set(host, [...(groups.get(host) ?? []), submission]);
  }

  const stations: StationItem[] = [];
  const posts: PostItem[] = [];
  for (const [host, group] of groups) {
    const name = group[0].name;
    const site = group.find(item => item.site)!.site!;
    const hostname = new URL(site.url).hostname.toLowerCase();
    stations.push({
      kind: 'station', originKey: host.toLowerCase(), action: 'upsert',
      payload: {
        name, url: site.url,
        description: cleanText(group.find(item => !REVIEW_TYPES.has(item.type) && item.text)?.text ?? DEFAULT_DESCRIPTION, LIMITS.description),
        rechargeThreshold: group.find(item => item.threshold !== null)?.threshold ?? null,
        paymentMethods: group.find(item => item.payments.length)?.payments ?? [],
        offers: group.find(item => item.offers.length)?.offers ?? [],
      },
    });
    for (const item of group.filter(entry => REVIEW_TYPES.has(entry.type))) {
      if (!item.text) {
        notes.push(`${item.recordId}：评价没有正文，未生成文章`);
        continue;
      }
      const excerpt = cleanLine(item.text, LIMITS.excerpt);
      posts.push({
        kind: 'post', originKey: item.recordId,
        payload: {
          hostname, title: `${name} · ${item.type}`,
          summary: item.score === null ? excerpt : `推荐指数 ${item.score}/5 · ${excerpt}`,
          body: item.text, authorName: item.nickname || ANONYMOUS, publishedAt: new Date(item.time).toISOString(),
        },
      });
    }
  }
  stations.sort((a, b) => a.originKey.localeCompare(b.originKey));
  posts.sort((a, b) => a.originKey.localeCompare(b.originKey));
  skipped.sort();
  notes.sort();
  const payload = { channel: 'feishu' as const, items: [...stations, ...posts] };
  return { payload, skipped, notes, validStations: stations.length };
}

/** 按飞书分组的 hostname 比较，slug 只取服务端返回的值，不在脚本里派生。 */
export function planBatch(batch: AdminBatchSubmitRequest, state: AdminSubmissionStateResponse | null, allowSkipped = false, allowRemoval = true) {
  const upserts = batch.items.filter(item => item.kind === 'station' && (item.action ?? 'upsert') === 'upsert');
  const incoming = new Set(upserts.map(item => feishuHostnameKey(item.originKey)));
  const current = new Set(state?.stations.map(station => feishuHostnameKey(station.originKey)));
  // 默认自动下架：表格里删掉的站点就该下线，这是自动运行的前提。
  // 防误删靠的是读取阶段的闸门（逐页字段校验、行长度校验、解析失败即中止、
  // 有效站点数为 0 即中止）和下架本身的软删除——站点只是标记下线，随时能恢复。
  // --no-removal 留作手动关闭的口子。
  const removals: RemovalItem[] = allowSkipped || !allowRemoval ? [] : state?.stations.filter(station => !incoming.has(feishuHostnameKey(station.originKey))).map(station => ({
    kind: 'station', originKey: feishuHostnameKey(station.originKey), action: 'remove', payload: { slug: station.slug, submissionId: station.submissionId },
  })) ?? [];
  return {
    payload: { ...batch, items: [...batch.items, ...removals] }, removals,
    added: state === null ? null : [...incoming].filter(hostname => !current.has(hostname)).length,
    updated: state === null ? null : [...incoming].filter(hostname => current.has(hostname)).length,
  };
}

class UsageError extends Error {}
class UnsafeBatchError extends Error {}

function requireEnv(name: string) {
  const value = process.env[name];
  if (!value) throw new UsageError(`缺少环境变量 ${name}`);
  return value;
}

/**
 * 一条投稿内容的稳定指纹。
 *
 * 同步每 30 分钟重发全表，而服务端刻意允许「同样的内容在新批次重新物化」
 * （有回归用例钉着）。于是一张几百行的表，每轮都会给每个站新插一条待审行，
 * 一天涨几百条——人工审核永远追不上。这里在**脚本侧**记住上一轮成功提交过的
 * 每条内容，指纹没变就不再重发；内容变了（改价、改描述、下架）照常提交。
 *
 * 指纹只覆盖会影响线上内容的部分：kind、action、originKey、payload。
 */
/** 只描述指纹需要的字段：planBatch 产出的条目不带 channel，入队的带，两者都能传。 */
type SyncItemLike = { kind: string; action?: 'upsert' | 'remove'; originKey: string; payload: unknown };

export function syncItemKey(item: SyncItemLike): string {
  return `${item.kind}:${item.action ?? 'upsert'}:${item.originKey}`;
}

export function syncItemHash(item: SyncItemLike): string {
  return createHash('sha256').update(JSON.stringify([item.kind, item.action ?? 'upsert', item.originKey, item.payload])).digest('hex');
}

/** 过滤掉与上一轮完全相同的条目；返回保留下来的条目与跳过数。 */
export function filterUnchanged(
  items: AdminBatchSubmitRequest['items'],
  previous: Record<string, string> | null,
  /** 线上仍存在的站点 originKey（hostname）。给了就把「线上没了」的条目一律重发。 */
  onlineStations?: ReadonlySet<string> | null,
): { items: AdminBatchSubmitRequest['items']; skipped: number } {
  if (!previous) return { items, skipped: 0 };
  const kept = items.filter((item) => {
    if (previous[syncItemKey(item)] !== syncItemHash(item)) return true;
    // 指纹相同还不够：站点可能被管理员在审核台下架了，而表格里还留着那一行。
    // 只按指纹跳过的话，它永远不会按「表格里还有」重新上架——部署文档明确承诺
    // 过这条路径。线上已经不在的站点必须重发。
    if (onlineStations && item.kind === 'station' && (item.action ?? 'upsert') === 'upsert') {
      return !onlineStations.has(feishuHostnameKey(item.originKey));
    }
    return false;
  });
  return { items: kept, skipped: items.length - kept.length };
}

/** 状态文件位置：默认跟着脚本目录，可用 SYNC_STATE_FILE 覆盖（systemd 读保护时）。 */
export function stateFile(): string {
  return process.env.SYNC_STATE_FILE ?? join(dirname(fileURLToPath(import.meta.url)), '.sync-state.json');
}

export function readSyncState(file: string): Record<string, string> | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { items?: Record<string, string> };
    return parsed.items && typeof parsed.items === 'object' ? parsed.items : null;
  } catch {
    // 文件不存在/损坏：当作第一次同步，全量提交（宁可多一轮，不要永远不同步）。
    return null;
  }
}

/** 原子写：进程被 kill 时不能留下半个 JSON，否则下一轮变成「全量重发」。 */
/**
 * 把一行外部文本压成单行。
 *
 * 驳回理由可以由管理员填多行；原样打出来会伪造出 `[失败]`/`[跳过]` 前缀，
 * 让人以为有一条不存在的条目。
 */
function oneLine(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/** 本脚本接受的全部开关。多了任何一个都要报错，不能被忽略。 */
export const SYNC_FLAGS = ['--dry-run', '--allow-skipped', '--no-removal', '--allow-bulk-removal', '--full'] as const;

/**
 * 精确解析开关。
 *
 * 带值的写法（`--dry-run=1`）、拼错的近似写法（`--dryrun`）、多余的位置参数，
 * 一律当错误抛出：这个脚本会真提交数据并触发下架，把「打错了」解释成
 * 「用户没要求演练」是不可接受的。
 */
export function parseFlags(args: string[]): Set<string> {
  const flags = new Set<string>();
  for (const arg of args) {
    if (!SYNC_FLAGS.includes(arg as (typeof SYNC_FLAGS)[number])) {
      throw new UsageError(`不认识的参数 ${arg}（可用：${SYNC_FLAGS.join(' ')}；带等号的写法不支持）`);
    }
    flags.add(arg);
  }
  return flags;
}

export function writeSyncState(file: string, items: AdminBatchSubmitRequest['items']): void {
  const record: Record<string, string> = {};
  for (const item of items) record[syncItemKey(item)] = syncItemHash(item);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), items: record }, null, 2));
  renameSync(tmp, file);
}

function readConfig(dryRun: boolean) {
  const configDir = requireEnv('LARKSUITE_CLI_CONFIG_DIR');
  if (resolve(configDir) === resolve(homedir(), '.lark-cli')) throw new UsageError('LARKSUITE_CLI_CONFIG_DIR 不能指向默认目录 ~/.lark-cli');
  const site = new URL(requireEnv('SITE_URL'));
  if (site.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(site.hostname)) throw new UsageError('SITE_URL 必须是 https（本机地址除外）');
  return {
    configDir, site,
    baseToken: requireEnv('FEISHU_BASE_TOKEN'),
    tableId: requireEnv('FEISHU_TABLE_ID'),
    syncToken: dryRun ? process.env.SYNC_TOKEN ?? '' : requireEnv('SYNC_TOKEN'),
  };
}

type Config = ReturnType<typeof readConfig>;

/** lark-cli 只需要这几个环境变量。整份 process.env 传下去会让子进程能读到 SYNC_TOKEN。 */
const LARK_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR'] as const;

/** 白名单之外还要原样透传的变量前缀，给测试替身用（真实 lark-cli 不读它们）。 */
const LARK_ENV_PASSTHROUGH_PREFIX = 'FAKE_LARK_';

function isAllowedLarkEnv(key: string) {
  return (LARK_ENV_ALLOWLIST as readonly string[]).includes(key) || key.startsWith(LARK_ENV_PASSTHROUGH_PREFIX);
}

/** 无超时的话，lark-cli 网络挂起会让整条同步永久阻塞，cron 只能靠外部 kill，且没有退出码。 */
const LARK_TIMEOUT_MS = 60_000;

function larkEnv(configDir: string) {
  const env: Record<string, string> = { LARKSUITE_CLI_CONFIG_DIR: configDir };
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && isAllowedLarkEnv(key)) env[key] = value;
  }
  return env;
}

function runLark(args: string[], configDir: string, extraEnv: Record<string, string> = {}) {
  return new Promise<string>((done, fail) => {
    execFile('lark-cli', args, { env: { ...larkEnv(configDir), ...extraEnv }, timeout: LARK_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        // 区分三种失败：根本找不到命令、超时、CLI 自己报错。
        // 原先把 ENOENT 也写成「退出码 ENOENT」，排障时会误以为是 CLI 内部错误。
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail(new Error('找不到 lark-cli，请检查 PATH'));
        else if (error.killed) fail(new Error(`lark-cli 超过 ${LARK_TIMEOUT_MS / 1000} 秒没有返回，已中止`));
        else fail(new Error(`lark-cli 退出码 ${String(error.code)}：${stderr.trim()}`));
      } else done(stdout);
    });
  });
}

/** 分页串行读取全部记录（record-list 禁止并发）。 */
async function readAllRecords(config: Config) {
  // base token 曾经作为命令行参数传给 lark-cli，同步期间同机任何用户 `ps` 都能看到，
  // 拿到就能读整张收集表（含未审核内容）。改成经环境变量传递。
  return collectPages(async offset => parseRecordPage(await runLark(['base', '+record-list', '--as', 'bot', '--table-id', config.tableId, '--offset', String(offset), '--limit', String(PAGE_SIZE)], config.configDir, { LARK_BASE_TOKEN: config.baseToken })));
}

/** 分页逻辑本身。抽出来是为了能直接测「has_more 恒为真」这类边界。 */
export async function collectPages(fetchPage: (offset: number) => Promise<{ records: RawRecord[]; columns: string[]; hasMore: boolean | null }>) {
  const records: RawRecord[] = [];
  const columns = new Set<string>();
  for (let pageCount = 1; ; pageCount += 1) {
    if (pageCount > MAX_PAGES) throw new Error(`分页超过 ${MAX_PAGES} 页仍未结束，疑似 has_more 恒为真或 offset 不推进，中止同步`);
    const page = await fetchPage(records.length);

    // 每页单独校验必填字段。只在读完后查一次是不够的：
    // 分页里混入列式与对象式结构时，某一页的字段会解析成空，
    // 那些记录读不到「审核状态」就被当成未通过——结果静默生成下架请求，
    // 日志里看不出任何异常。
    const pageColumns = new Set(page.columns);
    const missingOnPage = REQUIRED_COLUMNS.filter(column => !pageColumns.has(column));
    if (page.records.length > 0 && missingOnPage.length > 0) {
      // 用循环计数而不是 records.length/PAGE_SIZE：后者在不满一页时会算出 1.5 这种页号。
      throw new Error(`第 ${pageCount} 页缺少字段：${missingOnPage.join('、')}，中止同步`);
    }
    records.push(...page.records);
    page.columns.forEach(column => columns.add(column));
    // 没有 has_more 时，不能只用「本页行数是否等于 PAGE_SIZE」判断结束。
    // 服务端若把 limit 截断成更小的值（或返回比请求少的行），第一页就 break，
    // 解析失败数为 0、有效站点数 > 0，两道闸门都不触发，
    // 而 planBatch 会把第一页之外的全部站点计划下架。
    // 空页但服务端说还有下一页，是自相矛盾的响应。信「没有更多」结束掉，
    // 剩下没读到的站点就会被当成已删除——宁可中止。
    if (page.records.length === 0) {
      if (page.hasMore === true) throw new Error('返回空页但 has_more 为 true，分页结果自相矛盾，中止同步');
      break;
    }
    if (page.hasMore !== null) {
      if (!page.hasMore) break;
      continue;
    }
    // 拿不到 has_more 又遇到短页：无法区分「表格本来就不足一页」和「服务端把 limit 截断了」。
    // 前者只可能出现在第一页，但第一页也可能正是被截断的那页（20 个站点、首页只回 12 行），
    // 信任它会让剩下 8 个站点被判成已删除，而两道闸门都拦不住（有效站点数非 0、也没掉一半）。
    // 所以一律中止：少同步一次可以补，误下架是事故。
    if (page.records.length < PAGE_SIZE) {
      throw new Error(`分页结果不完整：本页 ${page.records.length} 行，请求上限 ${PAGE_SIZE} 行，且返回里没有 has_more。中止同步`);
    }
  }
  // 字段被改名时所有记录都会变成「未通过」，会生成错误的下架请求，所以这里中止。
  const missing = REQUIRED_COLUMNS.filter(column => !columns.has(column));
  if (records.length > 0 && missing.length > 0) throw new Error(`表格缺少字段：${missing.join('、')}，中止同步`);
  return records;
}

/** 与读投稿状态保持一致的超时。没有它时，站点无响应会让整条同步永久挂住。 */
const MODELS_TIMEOUT_MS = 30_000;
/** 翻页兜底：total 缺失或恒大于实际条目时，不能无限翻下去。 */
const MODELS_MAX_PAGES = 200;

async function readModels(site: URL) {
  const models: SiteModel[] = [];
  for (let page = 1; ; page++) {
    if (page > MODELS_MAX_PAGES) throw new Error(`读取模型列表超过 ${MODELS_MAX_PAGES} 页仍未结束，中止同步`);
    const response = await fetch(new URL(`/api/models?page=${page}&pageSize=50`, site), { signal: AbortSignal.timeout(MODELS_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`读取模型列表失败：HTTP ${response.status}`);
    const body = await response.json() as { items: SiteModel[]; total: number };
    models.push(...body.items);
    // total 缺失或不是数字时，仅靠 items 为空判断结束。
    const total = typeof body.total === 'number' && Number.isFinite(body.total) ? body.total : Number.POSITIVE_INFINITY;
    if (body.items.length === 0 || models.length >= total) return models;
  }
}

async function readSubmissionState(config: Config): Promise<AdminSubmissionStateResponse> {
  const response = await fetch(new URL('/api/admin/submissions/state', config.site), {
    headers: { authorization: `Bearer ${config.syncToken}` }, signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`读取投稿状态失败：HTTP ${response.status} ${await response.text()}`);
  const body: unknown = await response.json();
  if (!isObject(body) || !Array.isArray(body.stations) || !body.stations.every((station: unknown) => isObject(station)
    && typeof station.slug === 'string' && station.slug.length > 0 && station.slug.length <= 200
    && typeof station.originKey === 'string' && station.originKey.length > 0 && station.originKey.length <= 253
    && typeof station.submissionId === 'string' && station.submissionId.trim().length > 0 && station.submissionId.length <= 200
    && typeof station.name === 'string' && (station.url === null || typeof station.url === 'string'))) {
    throw new Error('线上投稿状态结构无法识别，中止同步');
  }
  // 旧服务端没有 pendingOriginKeys：当作空数组（会重发，但至少不崩）。
  const pendingOriginKeys = Array.isArray(body.pendingOriginKeys)
    ? (body.pendingOriginKeys as unknown[]).filter((key): key is string => typeof key === 'string')
    : [];
  return { ...(body as object), pendingOriginKeys } as AdminSubmissionStateResponse;
}

function batchResult(body: unknown, items: AdminBatchSubmitRequest['items']): AdminBatchSubmitResponse {
  if (!isObject(body) || typeof body.batchId !== 'string' || !body.batchId || !Array.isArray(body.results) || body.results.length !== items.length
    || !body.results.every((result: unknown, index) => {
      if (!isObject(result) || result.kind !== items[index].kind || result.originKey !== items[index].originKey) return false;
      if (result.error !== undefined) return isObject(result.error) && typeof result.error.code === 'string' && typeof result.error.message === 'string';
      return typeof result.id === 'string' && result.id.length > 0 && typeof result.status === 'string'
        && ['pending', 'approved', 'rejected', 'superseded'].includes(result.status);
    })) throw new Error('批次入队响应结构无法识别，请核对服务端批次结果');
  return body as unknown as AdminBatchSubmitResponse;
}

async function main(
  dryRun: boolean, allowSkipped: boolean, allowRemoval: boolean, allowBulkRemoval: boolean,
  full: boolean, config: Config,
) {
  const records = await readAllRecords(config);
  const models = await readModels(config.site);
  const { payload: batch, skipped, notes, validStations } = buildBatch(records, models);
  const stationCount = validStations;
  const postCount = batch.items.filter(item => item.kind === 'post').length;
  console.log(`读取 ${records.length} 条记录，成功解析 ${stationCount} 个站点、${postCount} 篇评价，无法解析 ${skipped.length} 条记录`);
  for (const line of skipped) console.log(`[跳过] ${line}`);
  for (const line of notes) console.log(`[提示] ${line}`);
  if (skipped.length > 0 && !allowSkipped) {
    throw new UnsafeBatchError(`有 ${skipped.length} 条记录无法解析，为避免误下架已中止。修正数据后重试，或用 --allow-skipped 跳过这些记录但不同步下架`);
  }
  if (allowSkipped) console.error('[警告] 本次不同步下架：已启用 --allow-skipped，仅提交有效的新增、更新和评价');
  let state: AdminSubmissionStateResponse | null = null;
  if (config.syncToken) state = await readSubmissionState(config);
  else console.log('跳过下架检测：未配置 SYNC_TOKEN');
  if (validStations === 0 && state !== null && state.stations.length > 0) {
    throw new UnsafeBatchError(`成功解析的站点数为 0，线上仍有 ${state.stations.length} 个站点，为避免误下架已中止。请确认表格内容和读取结果后重试`);
  }
  //两道闸门，缺一不可：
  //① 解析出的站点不到线上的一半就停。原判据是 strict <：线上12个站、只读到6个时
  //   `validStations * 2 < state.stations.length`正好不成立，于是静默规划6个下架；
  //   也去掉了「线上规模≥10才检查」的前置条件——9个站只读到1个同样危险。
  //② 一次计划下架超过 max(3, 在架数的一半)要求显式 --allow-bulk-removal。
  //   零星下线不该被拦，读表出问题不该静默删掉半张表。
  if (state !== null && allowRemoval && !allowSkipped && state.stations.length > 0 && validStations * 2 <= state.stations.length) {
    throw new UnsafeBatchError(`本次只解析出 ${validStations} 个站点，线上有 ${state.stations.length} 个，不到一半，为避免批量误下架已中止。`
      + '请核对表格内容与分页读取结果；确认无误后可用 --no-removal 只同步新增和更新');
  }
  if (state !== null && allowRemoval && !allowSkipped && !allowBulkRemoval) {
    const planned = planBatch(batch, state, allowSkipped, allowRemoval).removals.length;
    const limit = Math.max(3, Math.floor(state.stations.length * 0.5));
    if (planned > limit) {
      throw new UnsafeBatchError(`本次计划下架 ${planned} 个站点，超过上限 ${limit} 个（在架 ${state.stations.length}），已中止。`
        + '请确认表格里确实删了这些站；确认无误后加 --allow-bulk-removal 重跑，或用 --no-removal 只同步新增和更新');
    }
  }
  const plan = planBatch(batch, state, allowSkipped, allowRemoval);
  const { removals, added, updated } = plan;
  // 内容没变的条目不重发：否则每 30 分钟整张表重新入队一遍，待审队列每天涨几百条。
  // 下架条目一律保留（它们来自线上状态与表格的差集，不是「重复内容」）。
  // --full 强制全量重发，用于「线上被手工删了、要按表格重新铺一遍」。
  // 状态文件只在「真实部署」（非本机地址）或显式指定时启用：
  // 本地/测试跑同一份脚本、同一台机器，共用一个状态文件会让后一次调用
  // 误以为「上一轮已经发过」而静默跳过——测试里就是全部 POST 断言失败。
  const statePath = process.env.SYNC_STATE_FILE
    ? process.env.SYNC_STATE_FILE
    : ['localhost', '127.0.0.1', '[::1]'].includes(config.site.hostname) ? null : stateFile();
  const previous = full || statePath === null ? null : readSyncState(statePath);
  const { items: changed, skipped: unchangedCount } =
    filterUnchanged(
      plan.payload.items, previous,
      // 线上站点的 hostname 集合；表格里有、线上已经不在的站必须重发。
      state === null ? null : new Set([
        ...state.stations.map(station => feishuHostnameKey(station.originKey)),
        // 已经有一轮重发在待审：再发只会多一条 pending。
        ...(state.pendingOriginKeys ?? []).map(key => feishuHostnameKey(key)),
      ]),
    );
  // 提交用的报价要带上线上的计价口径与报价时间（表格里只有数字，没有口径）。
  // 口径回填只影响**提交内容**，不影响状态文件的指纹：指纹仍按原始 payload 算，
  // 否则回填会让指纹每轮都变，变成每 30 分钟重发一次。
  //
  // submitted 与 submittedOriginals 逐项成对：一个条目被跳过（读不到线上报价）时，
  // 两个数组一起不放。分块时按这一对对齐——按 changed.slice(offset) 对齐是错的：
  // submitted 比 changed 短，被跳过的那一条会把后面所有条目的指纹整体错一位
  // （A 被记成已同步、C 记不进去，下轮 C 重发、A 永久跳过）。
  const slugByHost = new Map((state?.stations ?? []).map(station => [feishuHostnameKey(station.originKey), station.slug]));
  const submitted: typeof changed = [];
  const submittedOriginals: typeof changed = [];
  let skippedOnReadError = 0;
  for (const item of changed) {
    // items 的 payload 在契约里是 unknown（不同 kind 的形状不同），这里只在
    // kind=station 且确实带 offers 时才按站点形状处理。
    const stationPayload = item.payload as Partial<CatalogImportStation> | undefined;
    if (item.kind !== 'station' || item.action !== 'upsert' || !Array.isArray(stationPayload?.offers)) {
      submitted.push(item); submittedOriginals.push(item);
      continue;
    }
    const slug = slugByHost.get(feishuHostnameKey(item.originKey));
    if (!slug) { submitted.push(item); submittedOriginals.push(item); continue; } // 线上还没有这个站，没有口径可保
    let existing: Awaited<ReturnType<typeof readStationOffers>> = [];
    try {
      existing = await readStationOffers(config.site, slug);
    } catch (error) {
      // 读不到线上报价时**跳过这个站**，不要按原样提交——整包替换会把管理员
      // 手工设的 basis / quotedAt 覆盖成默认值，而这一批一提交就再也找不回来。
      // 跳过只影响这一个站：下轮状态指纹没更新，它仍然是「有变化」会被重试。
      skippedOnReadError += 1;
      console.log(`[跳过] 站点 ${slug}：读取现有报价失败，本轮不提交（以免覆盖已有计价口径）：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    submitted.push({ ...item, payload: { ...stationPayload, offers: mergeOfferMeta(stationPayload.offers, existing) } });
    submittedOriginals.push(item);
  }
  const payload = { ...plan.payload, items: submitted };
  if (skippedOnReadError > 0) {
    console.log(`有 ${skippedOnReadError} 个站点本轮未提交（读取线上报价失败），下轮会重试`);
  }
  console.log(state === null
    ? `同步计划：上架/更新 ${stationCount}，评价 ${postCount}，下架未检测`
    : `同步计划：新增 ${added}，更新 ${updated}，下架 ${removals.length}，评价 ${postCount}`);
  if (unchangedCount > 0) console.log(`内容未变、跳过重发 ${unchangedCount} 条（--full 可强制全量）`);
  for (const item of removals) console.log(`[下架] ${item.originKey}：${item.payload.slug}`);
  if (dryRun) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (payload.items.length === 0) {
    // 空批次不发请求：服务端对 feishu 渠道的重复闸门在空批次上也会执行，
    // 积压 ≥300 条时会把「本轮什么都没变」的健康轮次变成每 30 分钟一次 409。
    console.log('本轮没有需要提交的内容（内容未变且无需下架）');
    return;
  }
  const batchId = randomUUID();
  const result: AdminBatchSubmitResponse = { batchId, results: [] };
  // 串行分块，共用同一 batchId。
  //
  // 状态文件必须**每块成功后立刻落盘**，不能等全部块跑完再写一次。上一版就是
  // 只在循环结束后写：第 3 块 HTTP 失败（或进程被杀）时前面的 throw 直接跳出，
  // 已入队成功的前两块没有任何记录，下一轮整批重发——服务端只对**同 batchId**
  // 内的 pending 去重，而每轮都是新 batchId，于是重复插 pending，涨到 300 撞
  // BATCH_BACKLOG 后整条同步彻底卡死（每 30 分钟失败一次，且不会自愈）。
  // kept 是「本轮判定内容未变、没进 payload」的条目，它们上一轮就已入队，要保留。
  // 按 key 集合判定，不用 changed.includes(item)：后者依赖对象同一性且是 O(n²)，
  // 而 changed 里的元素是从 plan.payload.items 里挑出来的同一批引用，用 key 更直白。
  const changedKeys = new Set(changed.map(syncItemKey));
  const kept = plan.payload.items.filter(item => !changedKeys.has(syncItemKey(item)));
  const acceptedSoFar: AdminBatchSubmitRequest['items'] = [];
  const persistState = () => {
    if (statePath !== null) writeSyncState(statePath, [...kept, ...acceptedSoFar]);
  };
  for (let offset = 0; offset < payload.items.length; offset += BATCH_SIZE) {
    const items = payload.items.slice(offset, offset + BATCH_SIZE);
    // 同一批的**原始**条目：状态文件的指纹按它们算（回填口径只影响提交内容）。
    // 记合并后的会让指纹每轮都变——每 30 分钟重发一次，正是这次要避免的。
    // 两个数组在同一下标上的一定是同一条（跳过时两个一起不放）。
    const originalItems = submittedOriginals.slice(offset, offset + BATCH_SIZE);
    let response: Response;
    try {
      response = await fetch(new URL('/api/admin/submissions/batch', config.site), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.syncToken}` },
        body: JSON.stringify({ ...payload, batchId, items }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      // 网络层失败（超时/断连）也要落盘：这一块没成功，但之前的块已经进队列了。
      // 二义性说清楚：请求可能已被服务端收下、只是响应丢了。这一块的条目不会被记进
      // 状态（acceptedSoFar 只收成功块），下一轮会重发。站点靠服务端返回的
      // pendingOriginKeys 兜住（filterUnchanged 会跳过已待审的），评价/模型没有这个
      // 通道，仍可能多出一条重复 pending —— 这是「响应丢失」固有的歧义，
      // 代价是多一条待审记录，不是数据丢失。
      persistState();
      throw error;
    }
    if (!response.ok) {
      persistState();
      throw new Error(`批次 ${batchId} 第 ${offset / BATCH_SIZE + 1} 块入队失败（${config.site}）：HTTP ${response.status} ${await response.text()}`);
    }
    let chunk: AdminBatchSubmitResponse;
    try {
      chunk = batchResult(await response.json(), items);
    } catch (error) {
      persistState();
      throw error;
    }
    if (chunk.batchId !== batchId) {
      // batchId 不一致说明响应不是这一批的，但请求已经发出去了，同样要记账。
      persistState();
      throw new Error(`批次 ${batchId} 入队响应的 batchId 不一致，请核对服务端批次结果`);
    }
    // 立即报告本块错误，后续 HTTP 失败不能遮住已经返回的逐条失败详情。
    for (const item of chunk.results.filter(item => item.error)) console.log(`[失败] ${item.kind} ${item.originKey}：${item.error!.code} ${item.error!.message}`);
    // 同样内容此前被驳回、这次没有新增待审：说出来，否则运营会以为「已经同步了」。
    // 这批条目会记账、下轮跳过；要重新入队得改表格内容（hash 变了才会重投）。
    for (const item of chunk.results.filter(item => !item.deduplicated && item.status === 'rejected' && item.reason)) {
      console.log(`[驳回] ${item.kind} ${item.originKey}：${oneLine(item.reason)}`);
    }
    for (const item of chunk.results.filter(item => item.deduplicated && item.status === 'rejected')) {
      console.log(`[跳过] ${item.kind} ${item.originKey}：同样内容此前被驳回（${oneLine(item.reason) ?? '未写理由'}）——改表格内容会立即重投，不改则 7 天后自动重投`);
    }
    result.results.push(...chunk.results);
    // 按块内顺序对账：results[i] 对应 items[i]（batchResult 已校验长度与顺序）。
    chunk.results.forEach((item, i) => {
      if (item.error) return;
      // 「同样内容此前被驳回」的条目**不写指纹**：写了的话下一轮会被本地状态
      // 文件直接跳过，服务端那个 7 天时效永远走不到，等于死代码。不写之后每轮
      // 都会再问一次服务端——窗口内服务端返回 deduplicated（不入队），窗口外
      // 才真正重新入队。代价是每轮多一次入队请求，换来窗口真的生效。
      if (item.deduplicated && item.status === 'rejected') return;
      acceptedSoFar.push(originalItems[i] ?? items[i]);
    });
    persistState();
  }
  const failed = result.results.filter(item => item.error);
  // 结果已按请求顺序校验；同 hostname 的遗留实体各有下架条目，按位置逐条对账。
  const accepted = acceptedSoFar;
  const current = new Set(state?.stations.map(station => feishuHostnameKey(station.originKey)));
  const stations = new Set(accepted.filter(item => item.kind === 'station' && (item.action ?? 'upsert') === 'upsert')
    .map(item => feishuHostnameKey(item.originKey)));
  const newCount = [...stations].filter(hostname => !current.has(hostname)).length;
  const updateCount = stations.size - newCount;
  const removeCount = accepted.filter(item => item.kind === 'station' && item.action === 'remove').length;
  const reviewCount = accepted.filter(item => item.kind === 'post').length;
  console.log(`批次 ${result.batchId} 入队完成：新增 ${newCount}，更新 ${updateCount}，下架 ${removeCount}，评价 ${reviewCount}，失败 ${failed.length}`);
  // 状态已在每块成功后落盘（见 persistState），这里不再重写。
  if (failed.length > 0) throw new Error(`批次 ${result.batchId} 有 ${failed.length} 条入队失败`);
}

// 两边都 realpath 再比：import.meta.url 会 realpath 并做 percent-encoding，
// 而 resolve() 只做词法归一。macOS 的 /tmp、包装脚本用的软链、含空格或中文的
// 目录都会让两者失配，脚本随即静默空转并退出 0——cron 那边看到的是「成功」。
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  // 参数必须逐个精确匹配，未知项直接报错退出。原来用 argv.includes('--dry-run')：
  // 写成 `--dry-run=1`、`--dryrun`、或者手滑打错任何一个字，dryRun 就是 false，
  // 于是「以为在演练、实际真提交并下架」——这是个会改线上数据的脚本，
  // 不能把拼错静默解释成「用户没要 dry-run」。
  const secrets = () => ['FEISHU_BASE_TOKEN', 'SYNC_TOKEN'].map(name => process.env[name]).filter((value): value is string => Boolean(value));
  try {
    // 参数解析放在 try 里：用法错误要按用法错误报（退出码 2 + 一句提示），
    // 不能以未捕获异常的形式甩一整页堆栈出去。
    const flags = parseFlags(process.argv.slice(2));
    const dryRun = flags.has('--dry-run');
    const allowSkipped = flags.has('--allow-skipped');
    // 默认自动下架；--no-removal 只同步新增和更新。
    const allowRemoval = !flags.has('--no-removal');
    //批量下架要显式确认：解析数正常、但表格里真删了一大片时才会用到。
    const allowBulkRemoval = flags.has('--allow-bulk-removal');
    await main(dryRun, allowSkipped, allowRemoval, allowBulkRemoval, flags.has('--full'), readConfig(dryRun));
  } catch (error) {
    // lark-cli 的错误输出可能回显命令行参数，打印前抹掉 token。
    const message = secrets().reduce((text, secret) => text.replaceAll(secret, '***'), error instanceof Error ? error.message : String(error));
    console.error(`同步失败：${message}`);
    // 2 = 主动没跑起来（用法错误、安全闸门），1 = 跑了但失败。
    // 参数写错要和「同步失败」区分开：cron 会把 2 当成需要人改命令。
    process.exitCode = error instanceof UnsafeBatchError || error instanceof UsageError ? 2 : 1;
  }
}
