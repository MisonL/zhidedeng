import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { z, ZodError } from 'zod';
import { MAX_RATE, MIN_RATE } from '@zhidedeng/shared';
import { adminSlug, httpUrl, offerRate, rateBasis } from '@zhidedeng/shared/submission';
import type {
  AdminCreateModelRequest, AdminCreateVendorRequest, AdminDeleteModelResponse, AdminUpdateModelRequest,
  CatalogImportRequest, CatalogImportResponse, Model, Vendor,
} from '@zhidedeng/shared';
import type { StationRecord, Store } from './database.ts';
import { ApiError } from './errors.ts';

// 通用全量导入。替换 source=submission 的集合并处理全部输入 slug，账号和互动保留。

const IS_SUBMISSION = "json_extract(data,'$.source') = 'submission'";
const SUBMITTED_STATIONS = `(SELECT id FROM entities WHERE kind = 'station' AND ${IS_SUBMISSION})`;

const singleLine = (max: number) => z.string().min(1).max(max);
export { httpUrl, offerRate };
const importSchema: z.ZodType<CatalogImportRequest> = z.strictObject({
  allowNewModels: z.boolean().optional(),
  allowShrink: z.boolean().optional(),
  stations: z.array(z.strictObject({
    slug: z.string().regex(/^sub-[a-z0-9-]{1,120}$/),
    name: singleLine(60),
    description: singleLine(300),
    url: httpUrl,
    rechargeThreshold: z.number().min(0).nullable(),
    paymentMethods: z.array(singleLine(20)).max(10),
    // basis 与 quotedAt 必须放进来：写入 SQL 早就带这两列了，schema 不放行的话
    // 运维带上口径会被当成未知字段整条拒掉，库里的口径永远是默认值。
    offers: z.array(z.strictObject({
      modelSlug: singleLine(200),
      rate: offerRate,
      // 用 shared 的 rateBasis，别在这里另写一份 enum：两处枚举一旦不同步，
      // 同一个值会出现「导入接受、Agent 提交被拒」这种查不出原因的漂移。
      basis: rateBasis.optional(),
      quotedAt: z.iso.datetime({ offset: true }).nullish(),
    })).max(100),
  })),
  posts: z.array(z.strictObject({
    recordId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    stationSlug: z.string(),
    title: singleLine(100),
    summary: singleLine(200),
    body: singleLine(5000),
    authorName: singleLine(30),
    publishedAt: z.iso.datetime(),
  })),
}).superRefine((input, context) => {
  const slugs = new Set(input.stations.map(station => station.slug));
  const unique = slugs.size === input.stations.length
    && new Set(input.posts.map(post => post.recordId)).size === input.posts.length
    && input.stations.every(station => new Set(station.offers.map(offer => offer.modelSlug)).size === station.offers.length);
  if (!unique) context.addIssue({ code: 'custom', message: '存在重复的站点、记录或报价' });
  if (!input.posts.every(post => slugs.has(post.stationSlug))) context.addIssue({ code: 'custom', message: '文章关联了不存在的站点' });
});

function submissionFingerprint(store: Store) {
  return JSON.stringify([
    store.db.prepare(`SELECT kind, id, data FROM entities WHERE ${IS_SUBMISSION} ORDER BY kind, id`).all(),
    store.db.prepare(`SELECT stationSlug, modelSlug, rate, basis, quotedAt FROM offers WHERE stationSlug IN ${SUBMITTED_STATIONS} ORDER BY stationSlug, modelSlug`).all(),
  ]);
}

function importCatalog(store: Store, input: CatalogImportRequest): CatalogImportResponse {
  return store.transaction(() => {
    // 闸门一：线上有内容、本次却一条都没解析出来。
    // 这是「表格读空 / 变量插值失败 / 调用方拼错字段」的典型形状，而导入会
    // 物理删除线上站点与文章（不是软删、不进回收站、没有快照）。
    const onlineStations = Number((store.db.prepare(
      `SELECT count(*) AS c FROM entities WHERE kind = 'station' AND ${IS_SUBMISSION} AND removedAt IS NULL`,
    ).get() as { c: number }).c);
    const onlinePosts = Number((store.db.prepare(
      `SELECT count(*) AS c FROM entities WHERE kind = 'post' AND ${IS_SUBMISSION} AND removedAt IS NULL`,
    ).get() as { c: number }).c);
    if (!input.allowShrink && onlineStations > 0 && input.stations.length === 0) {
      throw new ApiError(409, 'IMPORT_EMPTY', `本次导入没有站点，而线上有 ${onlineStations} 个。为避免误删已中止；确认要清空请带 allowShrink: true`);
    }
    if (!input.allowShrink && onlinePosts > 0 && input.posts.length === 0) {
      throw new ApiError(409, 'IMPORT_EMPTY', `本次导入没有文章，而线上有 ${onlinePosts} 篇。为避免误删已中止；确认要清空请带 allowShrink: true`);
    }
    // 闸门二：站点数量不到线上的一半。同步脚本早就有这两道闸门（解析 0 条、
    // 不到半数），同一套判断在导入路径上一道都没有。
    if (!input.allowShrink && onlineStations > 0 && input.stations.length * 2 <= onlineStations) {
      throw new ApiError(409, 'IMPORT_SHRINK', `本次只有 ${input.stations.length} 个站点，线上有 ${onlineStations} 个（不到一半）。为避免批量误删已中止；确认要缩量请带 allowShrink: true`);
    }
    const stations = input.stations.filter(station => {
      const existing = store.get('station', station.slug);
      if (existing && existing.source !== 'submission' && existing.source !== 'demo') {
        console.warn(`跳过导入站点 ${station.slug}：已有来源 ${existing.source}`);
        return false;
      }
      // store.get 只看得见在线实体。已下架站点在这里查不到，会被当成新站点
      // 走下面的 INSERT，removedAt 随之清成 null——一次全量同步就把下架撤销了，
      // 而下面的清理逻辑明确写着「已下架的行留着，恢复接口还要用」，
      // 说明下架本来就该由人工恢复，不该被同步顺带复活。
      if (store.removedAt('station', station.slug) !== null) {
        console.warn(`跳过导入站点 ${station.slug}：已下架，需要人工恢复`);
        return false;
      }
      return true;
    });
    // 模型 slug 统一按 adminSlug 解析后再入队：自动收录时用的是解析后的值，
    // 报价却用原值的话，' m1 ' 会写成一条查不到模型的孤儿报价，页面上渲染不出来。
    const offers = stations.flatMap(({ slug, offers: stationOffers }) => stationOffers.map(offer => ({ stationSlug: slug, ...offer, modelSlug: adminSlug.parse(offer.modelSlug) })));

    const models = new Set(store.all('model').map(model => model.slug));
    const unknown = [...new Set(offers.map(offer => offer.modelSlug).filter(slug => !models.has(slug)))];
    if (unknown.length && !input.allowNewModels) throw new ApiError(400, 'INVALID_INPUT', `未知模型：${unknown[0]}`);

    const before = submissionFingerprint(store);
    // 自动创建的占位模型统一挂在 unknown 厂商下，等管理员补全或改建正式厂商。
    // slug 与直接新增用同一套规则校验，否则像 foo/bar 这种会成为 /models/:slug 无法路由的孤儿。
    if (unknown.length) {
      const resolved: string[] = [];
      for (const slug of unknown) {
        const parsed = adminSlug.safeParse(slug);
        // 用解析后的值（已 trim），否则 ' x ' 会带着空格入库，两条 URL 都路由不到。
        if (!parsed.success) throw new ApiError(400, 'INVALID_INPUT', `未知模型 ${slug} 不符合 slug 规则，无法自动收录，请先在模型管理接口补录`);
        resolved.push(parsed.data);
      }
      if (!store.get('vendor', 'unknown')) store.put('vendor', 'unknown', { slug: 'unknown', name: '未知厂商', iconKey: 'unknown' });
      for (const slug of resolved) {
        // 已存在的模型一律不动：这里只是补录缺失的占位模型，
        // 无条件 put 会把管理员维护好的厂商、名称、描述整个覆盖成占位内容。
        if (store.get('model', slug)) throw new ApiError(400, 'INVALID_INPUT', `模型 ${slug} 已存在，报价里请直接用它的 slug`);
        store.put('model', slug, { slug, vendor: 'unknown', name: slug, description: '群友/Agent 提交时自动创建，待补全', tags: [] });
      }
    }
    // 覆盖之前把在线站点当前的内容与报价拍成快照，写进 submissions 的
    // previousPayload / targetStationSlug —— 和投稿覆盖走同一套结构，
    // 这样「可回退站点」页签能看见它，`POST /api/admin/stations/:slug/revert`
    // 也能把导入误覆盖的内容整体退回去。
    //
    // 投稿路径一直有快照，导入路径没有：一次同步把人工补的描述、报价全换掉之后，
    // 唯一能恢复的办法是再等一轮"正确的"同步。
    {
      const importedAt = new Date().toISOString();
      const deletedStationIds: string[] = [];
      const deletedPostIds: string[] = [];
      const onlineStations = store.db.prepare(
        `SELECT id, data FROM entities WHERE kind = 'station' AND ${IS_SUBMISSION} AND removedAt IS NULL`,
      ).all() as Array<{ id: string; data: string }>;
      for (const { id, data } of onlineStations) {
        deletedStationIds.push(id);
        const record = JSON.parse(data) as Record<string, unknown>;
        const offers = store.db.prepare(
          'SELECT modelSlug, rate, basis, quotedAt FROM offers WHERE stationSlug = ? ORDER BY modelSlug, basis',
        ).all(id) as Array<{ modelSlug: string; rate: number; basis: string; quotedAt: string | null }>;
        const snapshot = JSON.stringify({
          station: {
            name: record.name, description: record.description, url: record.url ?? null,
            rechargeThreshold: record.rechargeThreshold ?? null, paymentMethods: record.paymentMethods ?? [],
          },
          offers,
        });
        // 每个站只留一份导入快照：否则每轮同步都叠一条，表会无限涨。
        store.db.prepare(
          "DELETE FROM submissions WHERE targetStationSlug = ? AND previousPayload IS NOT NULL AND actorHandle = 'import'",
        ).run(id);
        store.db.prepare(
          `INSERT INTO submissions (id, kind, channel, originKey, batchId, action, autoApproved, payload, payloadHash,
             actorHandle, ip, status, reason, reviewedAt, createdAt, targetPostId, baseVersion, previousPayload, targetStationSlug)
           VALUES (?, 'station', 'feishu', ?, NULL, 'upsert', 1, ?, ?, 'import', 'import', 'approved', NULL, ?, ?, NULL, NULL, ?, ?)`,
        ).run(
          `import-${randomUUID()}`, id, snapshot, createHash('sha256').update(snapshot).digest('hex'),
          importedAt, importedAt, snapshot, id,
        );
      }
      for (const { id } of store.db.prepare(
        `SELECT id FROM entities WHERE kind = 'post' AND ${IS_SUBMISSION} AND removedAt IS NULL`,
      ).all() as Array<{ id: string }>) deletedPostIds.push(id);
      // 互动行（投票/收藏/送花）**故意不清**：目标被物理删除后它们不可见、
      // 不计数，但同一 id 重新导回来时读者的投票与收藏会原样恢复——这是既有
      // 语义（有回归用例钉着）。真正的孤儿清理由运维在确认不再导入后手工做。
    }
    // 只删在线站点的报价。已下架站点的报价要留着，否则恢复之后变成没有报价的空站，
    // 而「可恢复」正是软删除存在的理由——全量导入不该把它变成「恢复了一半」。
    store.db.prepare(`DELETE FROM offers WHERE stationSlug IN (SELECT id FROM entities WHERE kind = 'station' AND ${IS_SUBMISSION} AND removedAt IS NULL)`).run();
    // 只清在线的：已下架的行留着，恢复接口还要用。
    // 全量导入再干净也不该把「可恢复」变成「永久没了」。
    // 先把旧指标抄下来再删。删完再 store.get() 只会拿到 undefined，
    // 注释里说的「沿用旧值」就变成了把可用率、首字延迟、建站时间全部清零。
    // 文章的既有 id 也要在删之前算好，理由同上：下面那句 DELETE 会把在线的
    // submission 实体全删掉，循环里再问「feishu-<recordId> 还在吗」永远查不到，
    // 于是每次都切到 `sub-<投稿id>`——文章 id 翻转一次，读者的投票、收藏、
    // 站外链接就全挂在旧 id 上成了孤儿。只要队列里存着一条已通过的飞书文章投稿，
    // 这个翻转就是**常态**，不是一次性事件。
    const postIds = new Map<string, string>();
    for (const { recordId } of input.posts) {
      const legacyId = `feishu-${recordId}`;
      // 判据必须和 submissions.ts 的 materialize 逐字对齐，否则两条路径会给
      // 同一个飞书记录算出不同的 id，同一篇内容就有了两个实体。
      // 两边都只认 channel，**不认 batchId**：batchId 为空的管理端单条投稿
      // 走 materialize 会得到 `sub-<投稿id>`，导入这边也必须算成同一个。
      const legacyExists = store.getWithRemoved('post', legacyId)?.source === 'submission';
      const approved = store.db.prepare(
        "SELECT id FROM submissions WHERE kind = 'post' AND channel = 'feishu' AND originKey = ? AND status = 'approved' ORDER BY rowid LIMIT 1",
      ).get(recordId) as { id: string } | undefined;
      postIds.set(recordId, approved && !legacyExists ? `sub-${approved.id}` : legacyId);
    }
    const metrics = new Map<string, { status: StationRecord['status']; uptime: number | null; firstTokenLatencyMs: number | null; foundedAt: string | null }>();
    for (const { offers: _offers, ...station } of stations) {
      const previous = store.get('station', station.slug);
      metrics.set(station.slug, {
        status: previous?.status ?? null, uptime: previous?.uptime ?? null,
        firstTokenLatencyMs: previous?.firstTokenLatencyMs ?? null, foundedAt: previous?.foundedAt ?? null,
      });
    }
    store.db.prepare(`DELETE FROM entities WHERE ${IS_SUBMISSION} AND removedAt IS NULL`).run();
    store.invalidate();
    for (const { offers: _offers, ...station } of stations) {
      // 允许导入的 slug 要先替换原报价，避免残留或撞唯一约束。
      store.db.prepare('DELETE FROM offers WHERE stationSlug = ?').run(station.slug);
      const previous = metrics.get(station.slug);
      store.put('station', station.slug, {
        ...station,
        status: previous?.status ?? null, uptime: previous?.uptime ?? null,
        firstTokenLatencyMs: previous?.firstTokenLatencyMs ?? null, foundedAt: previous?.foundedAt ?? null,
        source: 'submission',
      });
    }
    for (const offer of offers) {
      store.db.prepare("INSERT INTO offers (stationSlug, modelSlug, rate, basis, quotedAt) VALUES (?, ?, ?, ?, ?)")
        .run(offer.stationSlug, offer.modelSlug, offer.rate, offer.basis ?? 'blended', offer.quotedAt ?? null);
    }
    for (const { recordId, authorName, ...post } of input.posts) {
      // id 必须和队列物化那条路径算得一样（见上面 postIds 的注释）：
      // 两边一致，软删除才挡得住，读者的互动也才挂在同一个 id 上。
      const id = postIds.get(recordId)!;
      // 管理员下架过的文章不能被下一次导入复活。上面那句 DELETE 带 `removedAt IS NULL`，
      // 已下架的行走不到，于是这份 put 会把标记清掉、文章原样回来——下架等于白做。
      // 走 submissions 队列的那条物化路径有同样的守卫（见 submissions.ts 的 materialize），
      // 两条路都得拦住，否则换个入口就能绕过。
      if (store.removedAt('post', id) !== null) continue;
      store.put('post', id, { ...post, id, kind: 'review', authorHandle: 'feishu-submission', authorNickname: authorName, modelSlug: null, cover: null, source: 'submission', status: 'approved' });
    }
    return { changed: unknown.length > 0 || submissionFingerprint(store) !== before, stations: stations.length, offers: offers.length, posts: input.posts.length, createdModels: unknown.sort() };
  });
}

const respond = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refuse = (status: number, code: string, message: string) => respond({ error: { code, message } }, status);

export function importResponse(store: Store, rawBody: string) {
  try {
    return respond(importCatalog(store, importSchema.parse(JSON.parse(rawBody))), 200);
  } catch (error) {
    if (error instanceof ZodError) {
      const rateIssue = error.issues.find(issue => issue.code === 'custom' && issue.message.startsWith('倍率 '));
      return refuse(400, 'INVALID_INPUT', rateIssue?.message ?? '导入内容无效');
    }
    if (error instanceof SyntaxError) return refuse(400, 'INVALID_INPUT', '导入内容无效');
    if (error instanceof ApiError) return refuse(error.status, error.code, error.message);
    throw error;
  }
}

/** 管理接口密钥的最短长度，短于它视为未配置。 */
export const MIN_SYNC_TOKEN_LENGTH = 32;

export { adminSlug };

export function createVendor(store: Store, input: AdminCreateVendorRequest): Vendor {
  return store.transaction(() => {
    if (store.get('vendor', input.slug)) throw new ApiError(409, 'VENDOR_EXISTS', `厂商已存在：${input.slug}`);
    const vendor: Vendor = { slug: input.slug, name: input.name, iconKey: input.iconKey ?? input.slug };
    store.put('vendor', vendor.slug, vendor);
    return vendor;
  });
}

export function createModel(store: Store, input: AdminCreateModelRequest): Model {
  return store.transaction(() => {
    if (store.get('model', input.slug)) throw new ApiError(409, 'MODEL_EXISTS', `模型已存在：${input.slug}`);
    if (!store.get('vendor', input.vendor)) throw new ApiError(400, 'INVALID_INPUT', `厂商不存在：${input.vendor}`);
    const model: Model = { slug: input.slug, vendor: input.vendor, name: input.name, description: input.description, tags: [] };
    store.put('model', model.slug, model);
    return model;
  });
}

/** 修改已收录模型的可编辑字段。slug 是主键，改不了；被引用也不影响改名字和厂商。 */
export function updateModel(store: Store, slug: string, input: AdminUpdateModelRequest): Model {
  return store.transaction(() => {
    const model = store.get('model', slug);
    if (!model) throw new ApiError(404, 'NOT_FOUND', `模型不存在：${slug}`);
    if (!store.get('vendor', input.vendor)) throw new ApiError(400, 'INVALID_INPUT', `厂商不存在：${input.vendor}`);
    // tags 不在这个接口的可编辑范围，保持原值，避免顺手清空。
    const updated: Model = { ...model, vendor: input.vendor, name: input.name, description: input.description };
    store.put('model', slug, updated);
    return updated;
  });
}

export function deleteModel(store: Store, slug: string): AdminDeleteModelResponse {
  return store.transaction(() => {
    if (!store.get('model', slug)) throw new ApiError(404, 'NOT_FOUND', `模型不存在：${slug}`);
    const offers = store.db.prepare('SELECT COUNT(DISTINCT stationSlug) AS count FROM offers WHERE modelSlug = ?').get(slug)!;
    const stationCount = Number(offers.count);
    // 文章也会关联模型，直接删会留下指向不存在模型的引用。已下架的文章也算：
 // 它们可以被管理员恢复，恢复后 modelSlug必须有处可寻（wa-data实测：删除
 // 被「已下架文章」引用的模型后，恢复的文章查不到模型、也不出现在任何 vendor
 // 过滤组里——引用计数里漏掉它们就是这个缺口）。
    const posts = store.db.prepare("SELECT COUNT(*) AS count FROM entities WHERE kind = 'post' AND json_extract(data,'$.modelSlug') = ?").get(slug)!;
    const postCount = Number(posts.count);
    // 待审投稿也算引用：站点投稿在入队时就校验过模型，删掉模型之后它再也没法
    // 通过审核，会变成一条永远拒绝的记录——而管理员并不知道自己刚删的模型
    // 还在队列里等着。
    // 编辑稿也算引用：它同样会在审核时去查这个模型，删了模型就过不去。
    const pending = store.db.prepare(`SELECT COUNT(*) AS count FROM submissions WHERE status = 'pending'
      AND (json_extract(payload,'$.modelSlug') = ? OR EXISTS (SELECT 1 FROM json_each(json_extract(payload,'$.offers')) WHERE json_extract(value,'$.modelSlug') = ?))`)
      .get(slug, slug)!;
    const pendingCount = Number(pending.count);
    if (stationCount + postCount + pendingCount > 0) {
      const used = [
        stationCount && `${stationCount} 个站点的报价`,
        postCount && `${postCount} 篇文章`,
        pendingCount && `${pendingCount} 条待审投稿`,
      ].filter(Boolean).join('和');
      throw new ApiError(409, 'MODEL_IN_USE', `模型仍被${used}引用`, { stationCount, postCount, pendingCount });
    }
    store.db.prepare('DELETE FROM entities WHERE kind = ? AND id = ?').run('model', slug);
    store.invalidate();
    return { slug, deleted: true };
  });
}

/** 先取摘要再逐字节比较，耗时与 token 内容和长度都无关。 */
async function constantTimeEqual(left: string, right: string) {
  const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([digest(left), digest(right)]);
  return a.reduce((difference, byte, index) => difference | (byte ^ b[index]), 0) === 0;
}

/** 通过返回 null；否则返回拒绝响应。未配置 SYNC_TOKEN 时一律拒绝。 */
export async function authorizeAdmin(header: string | undefined, token: string | undefined): Promise<Response | null> {
  if (!token) return refuse(403, 'FORBIDDEN', '管理接口未启用');
  const presented = header?.match(/^Bearer (.+)$/)?.[1];
  if (!presented) return refuse(401, 'UNAUTHORIZED', '缺少 Bearer token');
  return await constantTimeEqual(presented, token) ? null : refuse(403, 'FORBIDDEN', 'token 无效');
}
