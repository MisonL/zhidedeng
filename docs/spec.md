# 什么值得蹬规格

定位：AI API 中转站的导购与点评社区，用值/不值投票、排行榜和信息流帮人选站。
Slogan：我们的 AI 中转指南。

本文按本分支代码核对（Agent 提交接口自 `ec0ad86` 起落地）。为避免行号随提交漂移，引用一律给出文件加函数或常量名。公开契约以 [`shared/src/api.ts`](../shared/src/api.ts) 和 [`shared/src/routes.ts`](../shared/src/routes.ts) 为准。CLI（`scripts/zdd.ts`）与 Skill（`.claude/skills/zdd-submit/`）已在本分支内。设计过程见 [方案 v2](plan-agent-submission-v2.md)，历史结论的修复状态见 [交叉审阅记录](review-summary.md)。

## 技术栈与布局

- pnpm workspace，Node 22，TypeScript 严格模式
- `shared/`：`@zhidedeng/shared`，领域类型、API 类型、路由表、倍率常量（含计价口径 `RateBasis` 与报价时间 `quotedAt`契约字段）与站点 slug 派生规则，作为前后端契约
- `server/`：Hono + `node:sqlite`，端口 8787，测试用 vitest；启动时自动建表，空库按 `SITE_MODE` 初始化（见「数据诚信」）；生产环境同时托管前端
- `web/`：Vite + React 19 + react-router，端口 5173，`/api` 代理到 8787；测试用 vitest + testing-library

## 数据诚信（硬约束）

- **演示模式与生产模式**：`SITE_MODE` 决定空库初始化写什么，只在空库时生效一次，不影响已有数据。`production`（`NODE_ENV=production` 时的默认值）只写厂商与模型目录——站点、文章、用户、横幅一律为空，必须来自真实投稿或飞书同步；`demo` 额外写 12 个虚构站、48 篇虚构文章和演示互动数据。非法取值直接启动失败而不是退回默认值，因为生产里拼错会灌入不可逆的假数据。当前模式随 `/api/health` 的 `mode` 字段播报（`server/src/node-app.ts` 的 `resolveSiteMode`、`server/src/seed.ts` 的 `seed`）
- 种子里的中转站都是虚构样例（且只在 `demo` 模式写入），名称、倍率、可用率、延迟、评论、评测均为演示数据，严禁在种子里使用真实中转站名称
- 飞书表单只采集审核状态严格等于「通过」的记录，再走平台投稿审核；物化后标明「群友提交，未经平台核实」。agent 渠道新建内容标明「AI 采集，未经平台核实」。这两种来源的评价正文按纯文本显示，用户站内投稿仍按 Markdown 渲染（`web/src/format.ts` 的 `sourceLabel`、`web/src/pages/PostDetail.tsx`）
- 没有实测数据的可用率、延迟等指标一律为 null，页面显示「暂无」，不当 0 分也不编造。队列创建或更新站点时，`uptime`、`firstTokenLatencyMs`、`foundedAt`、`status` 都显式写 null；综合得分在 uptime 为 null 时同为 null，按得分或可用率排序时缺失值在后；同一分（或同一可用率）的站点按 slug 定序，保证全序稳定、翻页不重复不丢失（`server/src/submissions.ts` 的 `materialize`、`server/src/service.ts` 的 `station` 与排序分支）
- Agent 入口在任意嵌套层级拒绝 `uptime`、`firstTokenLatencyMs`、`foundedAt`、`status`、`score`、`lowestRate` 和凭证类字段，返回 `400 FORBIDDEN_FIELD`，字段名忽略大小写、下划线和连字符。没有探测机制就不接受自报实测指标；score 和 lowestRate 由服务端算，凭证只用于鉴权（`server/src/agent-api.ts` 的 `forbidden` 与 `rejectForbiddenFields`）
- 已有站点更新保留最初 source，不能把飞书站点改标成 Agent（站点被下架后重新同步也保留，物化用 `getWithRemoved` 取旧值——`store.get` 看不见已下架行，会把它当新站并清空四个指标）。队列下架拒绝 **demo** 来源，返回 `409 STATION_SOURCE_CONFLICT`；agent 与 user 来源允许下架（只认 submission 会让 Agent 自动上架的站点永远删不掉）。版本不符返回 `409 STALE_REMOVAL`，站点和报价不变。站点身份按 hostname 认领，飞书渠道按 `www`/裸域分组认领，**已下架的站点也参与认领**，否则换写法再同步会另建一条指标全空的新实体（`server/src/submissions.ts` 的 `removeStation`、`findStation`、`stationSlug`）
- 全站页脚常驻声明，`SITE_NOTICE` 分别点名三种来源：演示数据（demo）、群友表单提交（submission）、AI Agent 提交（agent）。三者性质不同——演示是虚构样例、群友是人工投稿、agent 是程序写入——少写一类会让读者把它归到另外两类里。站点详情与内容标签另有各自的来源标注（`web/src/format.ts` 的 `SITE_NOTICE`/`sourceLabel`、`web/src/components/Layout.tsx`、`web/src/pages/Stations.tsx`）
- 价格只用「相对官方价的倍率」（如 0.6x），不写任何官方绝对价格。新写入倍率校验为闭区间 `0.05~20`；数据库 CHECK 仍为 `rate > 0`，历史异常数据不会自动修正（`shared/src/domain.ts` 的 `MIN_RATE`/`MAX_RATE`、`server/src/catalog.ts` 的 `offerRate`、`server/src/database.ts` 的 offers 表）
- 模型榜至少有 3 个站点报**综合口径**（`basis = blended`）才启用最低倍率加成，且达标模型优先；不足 3 个仍返回 lowestRate 供展示。站点按倍率排序也先排列综合口径至少 3 个的站点——门槛与最低倍率的统计口径必须一致，否则会出现「够格参与加成却算不出可比最低价」的自相矛盾。没有综合口径报价的站 `lowestRate` 为 `null`，在 `?sort=rate` 里无条件排在最后，两站都为 `null` 时按 slug 兜底（严格全序，避免分页重复）。详情仍展示现有报价，先按口径分组、组内按倍率升序，认不出的口径排最后（`server/src/service.ts` 的 `getRankings`、`hasEnoughOffersForRate`、`sortOffersForDisplay`）
- 厂商名和模型名可用真实名称，只作分类用途

## 领域模型

- Vendor：slug、名称、图标 key。种子提供初始厂商，管理员可运行时新增，不是固定清单（`server/src/catalog.ts` 的 `createVendor`）
- Model：slug、vendor、名称、一句话简介、标签
- Station：slug、名称、简介、网址、来源、充值门槛、支付方式、可用率、首 token 延迟 ms、成立时间、状态（running / unstable），后六项无数据时为 null 或空
- StationOffer：station × model × 倍率
- Post：kind（deal 爆料 / review 评测 / community 社区 / guide 指南）、标题、摘要、正文 markdown、作者、可关联 station 与 model、封面、发布时间、来源、审核状态（pending / approved / rejected）
- Vote：user × post 或 station，值 / 不值，每人每对象一票，可改可撤
- Favorite、Comment（支持一层回复，可被隐藏）、CheckIn（每日一次，发放 Token 积分，连续天数）
- User：handle、昵称、头像、简介、token 积分；Account：用户名和密码哈希，种子用户没有账号，不能登录
- Submission：kind 为 station/model/post，channel 为 feishu/agent/web，action 为 upsert/remove，含 originKey、batchId、payload、actorHandle、status、reason、createdAt、reviewedAt；内部另存 payloadHash、ip、autoApproved。当前没有 tokenId 或 reviewedBy（`shared/src/api.ts` 的 `SubmissionRecord`、`server/src/database.ts` 的 SCHEMA）
- AgentToken：id、label、tokenPrefix、createdAt、lastUsedAt、revokedAt、useCount、status。明文只在签发响应中出现，列表只返回本人元数据；`lastUsedAt` 和 `useCount` 由每次 Bearer 鉴权更新（`shared/src/api.ts` 的 `AgentToken`、`server/src/agent-auth.ts` 的 `agentHandle`）

## 账号与权限

- 用户名 + 密码注册，不要邮箱和手机号。用户名 3~20 位字母数字下划线，大小写不敏感唯一；昵称可中文；密码至少 10 位（`server/src/auth.ts` 的 `MIN_LENGTH`），scrypt 加随机盐。暂不支持找回密码；可在账户设置改密码，成功后其他会话失效
- 会话是随机 token，HttpOnly、SameSite=Lax、生产环境 Secure，30 天；库里只存 SHA-256；可登出
- 其余写接口的滑窗（都在 `server/src/app.ts` 顶部常量，进程内、重启清零）：签到 5 次/小时；投票与收藏**共用一只每用户滑窗** 30 次/分钟（同一个桶，刷投票和刷收藏互相占额度），超限 429 RATE_LIMITED 带 retryAfter；评论 5 次/分钟；改密 5 次/15 分钟。X-Forwarded-For 只在直连方属于 `TRUSTED_PROXIES` 时采信，取最右一段并做 IP 字面量校验（带端口后缀、映射 IPv4 数值非法、单冒号十六进制尾巴这几种段都丢弃），避免换一个写法就铸造出一个新限流桶。
- 登录和注册进程内限流（IP + 用户名、用户名、IP 三层，失败次数在校验密码前预占），错误文案不区分用户名不存在、密码错和账号被禁用；拒绝常见弱密码；写接口要求 Content-Type: application/json
- 未登录只读，写接口和个人接口返回 401 UNAUTHENTICATED。新用户初始 120 Token
- AI Agent 凭证由本人使用会话 Cookie 管理。注册满 7 天、已有至少一篇审核通过的本人站内投稿、持有有效邀请码三选一；贡献准入只认 source=user 或未写 source 的文章，演示、飞书和 Agent 文章不计入，anonymous-submission 占位账号被拒绝。邀请码存在库里，由管理员在后台签发与吊销，可设可用次数与有效期（环境变量 INVITE_CODES 只在启动时作为初始种子的兼容兜底）（`server/src/agent-tokens.ts` 的 `requireEligibility`、`server/src/node-app.ts` 的邀请码解析）
- 凭证有效期 90 天（`expiresAt`），到期后鉴权返回 `401 TOKEN_EXPIRED`（与「无效」区分，提示重新签发）；老库迁移时按迁移时间回填，不会在升级瞬间集体失效。列表状态分 `active / revoked / expired` 三态（`server/src/agent-auth.ts`、`server/src/agent-tokens.ts`、`server/src/database.ts` 的 `ensureAgentTokenColumns`）。
- 每账号最多 5 个未吊销凭证。明文为 zd_ 加 32 字节随机数的 base64url 编码，只签发时返回；库中只存 SHA-256 和前八字符展示前缀。签发和吊销记录不含秘密的事件日志，管理响应带 Cache-Control: no-store；重复吊销保留首次 revokedAt（`server/src/agent-tokens.ts` 的签发与 `revokeAgentToken`、`server/src/app.ts` 的凭证路由）
- 签发按账号 10 次/小时、IP 30 次/小时、请求中同一邀请码 20 次/小时限制；IPv6 按 /64 计。进程内滑动窗口，重启清零，超限 429 RATE_LIMITED 并返回 Retry-After 秒数；ELIGIBILITY_REQUIRED 和 TOKEN_LIMIT 会返还本次预占计数。列表和吊销没有这组签发限流（`server/src/app.ts` 的 `AGENT_TOKEN_*` 与 `INVITE_PER_CODE_LIMIT`、`server/src/auth.ts` 的 `AttemptLimiter`）
- 禁用账号会删除会话并阻止登录，已有公开内容保留；不会更新 agent_tokens.revokedAt，但 Agent 鉴权查询同时校验 accounts.disabledAt，禁用后已签发凭证立即失效。每次成功鉴权更新 lastUsedAt 并递增 useCount，提交与状态查询都计入（`server/src/moderation.ts` 的 `setAccountDisabled`、`server/src/agent-auth.ts` 的 `activeAgentHandle` 与 `agentHandle`）
- Agent 提交另有独立配额：单凭证 10 条/小时、单账号 20 条/小时、单 IP 20 条/小时、单账号待审 5 条、单 hostname 待审 2 条（所有渠道合计）、全站待审 200 条。速率超限 429 RATE_LIMITED 带等待秒数，待审超限 409 TOO_MANY_PENDING 不带 retryAfter。公开 Agent 入口强制 pendingOnly，即使开启自动通过也不物化，响应固定 autoApproved: false（`server/src/agent-api.ts` 顶部常量与 `reserve`、`enqueue`）
- 投票数和收藏数对所有人公开累计；评论登录后发布即公开，每账号每分钟 5 条
- 投稿每账号每小时 10 篇、待审最多 20 篇（统计窗口是站内 web 渠道的 post/model/station 三类一起算，不只是文章；Agent 通道另有自己的配额）。提交后是 pending，只有作者能在我的分享和详情页看到，通过后才公开。种子文章公开；飞书内容先进入投稿队列，默认待人工审核

## 投稿渠道与审核

channel 是队列的来源渠道，source 是物化内容的展示来源，二者不能互换。当前入口如下：

| 渠道 | 当前入口和状态 | 物化来源 |
|---|---|---|
| feishu | 同步脚本调用 POST /api/admin/submissions/batch，进入队列 | 新站点和评价为 submission |
| agent | 公开 POST /api/agent/stations、POST /api/agent/posts 已上线，强制 pending；管理队列也接受 channel=agent | 新站点和评价为 agent |
| web | 公开 POST /api/posts、补录模型、推荐站点都走 `enqueueSubmission` 进同一个队列，物化前只存在于 submissions 表 | 新站点或队列评价为 user；普通文章缺省 source 按 user 读取 |

依据：`server/src/app.ts` 的公开路由 `route()` 表与 Agent 路由段、`server/src/submissions.ts` 的 `sourceByChannel` 与 `materialize`、`server/src/service.ts` 的 `post`。管理员模型/厂商接口、运维 import 和种子初始化也保留直接写库路径，不能把队列称为当前所有 entities 的唯一写入路径。

队列状态流转：

```text
入队 pending -> 审核 approved -> 在同一个事务中写实体、报价和审核状态
             -> 审核 rejected -> 保留 payload 和 reason，不物化
新版本 approved -> 同 kind/originKey 的其他 pending 标为 superseded
```

- 只审核 pending，已审核或被替代条目返回 409 ALREADY_REVIEWED。reason 可选、最长 1000 字；物化失败整条回滚，原投稿仍为 pending（`server/src/submissions.ts` 的 `reviewSubmission`、`server/src/node-app.ts` 的事务辅助）
- 默认自动通过关闭；管理员可持久化开启，队列 upsert 在入队事务中立即物化，下架始终 pending。自动通过只影响管理队列，公开 Agent 入口传 pendingOnly，永远等待人工审核（`server/src/submissions.ts` 的 `enqueueSubmission` 中 `auto` 的判定）。批次入队和整批审核都是逐条事务，部分成功保留，HTTP 200 的 results 中可能含逐条错误（`server/src/app.ts` 的 batch 与 batch-review 路由）
- 站点身份来自 URL hostname，服务端不信任客户端 originKey；只有飞书批次沿用 www 与裸域归组规则。slug 共用 shared/src/slug.ts，已有同站点沿用 slug，清洗撞车时加哈希后缀（`server/src/submissions.ts` 的 `submissionOriginKey` 与 `stationSlug`）
- 报价带计价口径与来源时间。`offers.basis` ∈ `blended`（输入输出混算）/ `input` / `output` / `package`，缺省 `blended`；`offers.quotedAt` 是来源给出的报价时间，可为 null 表示来源没说（**不要**用入库时间顶上）。同一个 `rate` 在不同口径下不可比，所以：站点卡片的「低至」只统计 `blended`，没有综合口径报价时为 null 显示「暂无」；模型页报价表先按口径分组再按倍率排序，最低价高亮只在同口径内生效。旧库启动时 `ensureOfferColumns` 自动补两列，老行按 `blended` 读，不回填（`server/src/database.ts`、`server/src/service.ts`、`web/src/format.ts`）。已知限制：主键仍是 `(stationSlug, modelSlug)`，一个站点在一个模型上只能登记一条报价，所以「输入 0.3、输出 0.9」这种双价无法表达成同一模型的两行
- 站点更新是完整替换信息和报价，空 offers 会清空旧报价，不是「只合并非空字段」。模型报价必须引用已收录模型；同批 pending 模型不能供站点引用。模型投稿只新增，重名 409 MODEL_EXISTS，改名和更换厂商走管理员 PATCH，tags 保留（`server/src/submissions.ts` 的 `materialize`、`server/src/catalog.ts` 的 `updateModel`）
- 幂等分两种入口，不能混用。管理队列按 kind、规范化 originKey、action、batchId、payloadHash 和状态查重，不按 actorHandle 隔离；默认只对同批 pending 去重，自动通过时也检查仍为最新版本的 approved；新批次相同内容可以重新入队，新 pending 不会替代旧 pending。公开 Agent 入口不接受 batchId，查重键加上 channel 和 actorHandle，因此同一账号不同凭证提交相同 pending 内容也会命中原记录；审结过的内容再提交会产生新 pending（`server/src/submissions.ts` 的 `enqueueSubmission` 查重语句、`server/src/agent-api.ts` 的 `deduplicateByActor`）
- 批次入口逐条校验业务 payload；单条管理入口在关闭自动通过时主要校验外层、站点 URL 和下架版本，完整业务校验在审核阶段完成。Agent 提交入口则在入队前就以 `stationSchema`/`postSchema` 的 strict 版本校验完整 payload，不接受多余字段（`server/src/submissions.ts` 的 `validatePayload`、`server/src/agent-api.ts` 的 schema 常量）

普通站内文章仍由 `/api/admin/posts/:id/review` 调整 pending/approved/rejected，只有作者能读未公开文章。

已发布内容的撤回与恢复（`server/src/moderation.ts` 的 `withdrawPost`、`restorePost`）：

- `POST /admin/posts/:id/withdraw` 软删除，`POST /admin/posts/:id/restore` 清标记，`GET /admin/posts/removed` 列出已下架文章（含下架时间）。三种来源一视同仁，因为「这篇该不该在线」是编辑判断，与它来自飞书、Agent 还是站内无关
- 对已物化的飞书文章调 `review` 且 `status=rejected`，等同于下架。此前这里返回 409 MANAGED_BY_SOURCE，文案让管理员「去飞书撤销通过后重新同步」——那条路走不通：同步脚本只处理审核状态严格为「通过」的记录，撤销只会让这条记录**不再出现在批次里**，一个不存在的记录生成不了任何下架请求。实测撤销后重同步，文章原样在线
- 物化路径（`submissions.ts` 的 `materialize` 与 `catalog.ts` 的运维导入）都要先查软删除标记，已下架的直接跳过。不加这个守卫，下架等于白做：两条路径每次同步都无条件写 `status: 'approved'`，而 `store.put` 会顺手把 `removedAt` 清成 NULL
- 恢复就是把标记清掉，正文、报价一直是原样留着的；重复下架/恢复返回 409 而不是静默成功
- 恢复不会回查飞书。「下架时正文是什么，恢复出来就是什么」——服务端没有回读表格的能力，若期间表格里改过内容，恢复出来的是旧版，需要再同步一次才会更新。提示语不宣称「已是最新」
- 两条写入路径的 id 派生已经对齐：队列物化与 `/api/admin/import` 都先看有没有同 `originKey` 的已通过投稿——有就沿用 `feishu-<recordId>`（若该实体还在）或用 `sub-<投稿 id>`；两边用同一段判定，同一个飞书记录只对应一个实体，软删除才挡得住。此前两条路各按各的规则派生，下架一篇后换个入口同步会另建一篇，实测前台会多出一篇内容相同的新文章
- 判定「老文章还在不在」一律用 `getWithRemoved`。`store.get` 看不见已下架的行，用它做归属判断会把「已下架」误判成「不存在」，于是换 id 重建——这是上面那个复活漏洞的直接成因（`server/src/submissions.ts` 的 `legacy` 判定、`server/src/catalog.ts` 的文章循环）

## 页面

### `/admin` 审核台

待审投稿、待审文章、已上线文章、已下架站点、已下架文章、可回退站点、举报、账号、邀请码、操作记录十个页签（顺序与页面按钮一致），支持逐条通过/拒绝、全部通过、逐篇下架与恢复（下架、恢复、隐藏评论都是两步确认：恢复=重新发布，内容/整站立刻对读者可见；隐藏评论让评论立刻从详情页消失，同一条举报上会标出「已隐藏」并给「取消隐藏」两步入口——取消隐藏=重新公开）。举报页签下另列「已隐藏的评论」（`GET /api/admin/comments/hidden`，按隐藏时间排序、带所属对象与正文前 40 字，审核台按每页 50 条取数并按游标翻页）——举报处置掉之后，误隐藏的评论仍能从这里救回；取消隐藏即从列表消失。没翻完时说明「已显示最近 N 条，共 M 条」并给「加载更早的隐藏评论」按钮按游标追加：这份列表与举报列表同因——取消隐藏会把条目移出集合，用 offset 翻页会整段跳过，所以必须用游标；追加时按 id 去重，防两次翻页的窗口重叠把同一条列两遍。举报列表带 targetHidden（仅评论目标，其余 null），让审核员看得见哪些已经处理过。评论表加 hiddenAt 列（隐藏时刻，取消隐藏清空）为列表提供排序键与处理时间。邀请码页签（原先只能在 README 里用 curl 签发与吊销）：可设备注/可用次数/到期时间/签发张数（1～20，默认 1）签发，**明文只在签发后的只读框里显示这一次**（库里只有哈希；退出或密钥失效时单张与批量明文一并从组件状态清掉，不留给下一位管理员）；多张时备注自动加 #1、#2 序号（没写备注就留空，不给码编署名），明文集中在同一个只读框里一行一张，便于整段复制分发而不是十几张各点一次——张数越界或填非数字在前端就挡住、不发请求，列表只有前缀/备注/用量/签发时间/有效期/状态，吊销走两步确认；已用码核销过凭证的账号不受吊销影响。**「全部通过」按 action 拆成两个按钮**：「全部通过（N 条新增/更新）」与「批准下架（M 条）」——下架一旦通过站点就从线上消失，和放一条投稿出去后果完全不同，混在同一个按钮里一次误点就是不可逆的删除。待审文章卡片可展开正文（与「待审投稿」口径一致），其「通过」同样两步确认——修订通过会立刻替换线上正文，和下架同级，而列表里修订稿与新稿几乎同貌，单击放行等于给手滑留了个静默改写别人已发布内容的口子；确认文案按稿型如实说（修订稿「线上内容会被替换」、新稿「将立即公开」）。待审文章与已上线文章超过一页时给「加载更多」：它按页码**追加**并按 id 去重，刻意不复用其它动作结尾的整表重取——那条路径永远重拉第一页，刚翻出来的第二页会被立刻顶回去，按钮等于点了没点。翻到底要分两种成因：服务端这一页真的空了（并发通过或下架让列表变短）时把计数对齐到已加载条数、当场收起按钮，不留「还有 N 条」的空转；整页返回却全是重复（新条目排在最前把 offset 顶偏）时页码照常往后推进，只说这一页没有新增，不谎报「已经读完」——收起按钮又不动页码，等于在同一会话里再也翻不到后面的文章。举报页签对评论类举报可直接「隐藏评论」，不必为了一个问题评论下架整篇文章。撤回入口只在「已上线文章」里——待审的还没物化，实体不存在，在那里下架必然 404，而作者会以为稿子没了。
操作记录页签支持按动作前缀（如 `comment.` 带出全部评论类动作，LIKE 通配符已转义）与操作人（精确匹配 `x-operator` 署名）筛选，两者可组合；筛选在服务端生效（`GET /api/admin/audit?action=&actor=`），翻页与切页签都保持筛选。
用**管理密钥**进入（`Authorization: Bearer`），不是登录会话——管理接口本来就不在公开契约里。审核台是单页多请求的界面，主面板的在途动作一律带**会话代次**（`act`、批量审核、签发、三类翻页追加、审计翻页、举报处置）：点「退出」或密钥失效当代次 +1，此后那次请求的尾巴不能再写状态（消息、列表追加、签发明文），也不能替新会话清忙碌标志。动作结尾的整表重取带一只随退出中止的 AbortSignal：代次闸挡住的是「发起」，已在途的那次靠这个信号作废——两个机制各管一段，合起来才是「重取不落新会话」。例外是目录缓存失效：它与服务端已生效的动作绑定，与是不是上一个会话点的无关，单条动作与批量审核都要做（半途失败也算，分块是逐块提交的），跳过会让公开页一直显示旧站点集。账号运维、调 Token 这类子表单不写代次，靠退出时面板卸载把状态一起带走。忙碌、在途列表与操作记录（含 actor、IP）由「退出」一并清空；审计翻页在密钥失效时与其余动作同法走退出，而不是停在面板上等下一次请求才被踢回输入态。

密钥只写 `sessionStorage`：关掉标签页即失效，不像 `localStorage` 会在公共机器上长期留存。
服务端返回 401/403 时清空并退回输入态，避免无效密钥留在会话里反复触发失败请求。

没有这个页面时，审核只能靠 curl；站点以自动运行为主，但下架与争议内容仍需人工介入，
所以需要一个不需要开终端的最低成本入口。

- `/` 首页：见下方首屏
- `/models`、`/models/:slug`：模型库，详情展示各中转站倍率比价
- `/community`：社区信息流，可按厂商和热度、时间筛选
- `/reviews`：评测列表
- `/posts/:id`：文章详情，含值/不值、收藏、评论
- `/stations`、`/stations/:slug`：中转站库与详情（指标、模型倍率表、值/不值、收藏、评论、相关文章）。详情指标与列表卡片、对比页同项：含「社区最后确认」（取该站可见评论最新时间，不拿成立时间冒充活跃度——无评论时详情页与对比页显示「还没有人聊过」，列表卡片按设计整条不出该标签）；真实用户的一句话反馈表单演示站不渲染（服务端必拒，别给死按钮）
- `/compare`：站点对比，最多 3 站、演示站不参与。查询串超量明说「多出的 N 个没有显示」、失效 slug 明说不可对比，但还有下一页时都不误报；`isEmpty` 同样带 `hasMore` 守卫——第 1 页恰好全演示时不许抢报空态，指引点「加载更多」。空态分两种：一站都没有给「去看看中转站」；**全是演示站**必须解释「演示数据不参与对比」并给「推荐真实中转站」出口（`/submit?kind=station`，直达站点推荐表单——默认 kind 是「发爆料」，链到裸 `/submit` 会把用户丢在错的表单里）——从本页跳 `/stations` 再点「并排对比几个站」会绕回来，是死循环（`web/src/pages/Compare.tsx`，守卫 `web/test/compare.test.tsx`）
- `/u/:handle`：作者主页，只给公开字段；查不到的 handle 返回 404 而不是空主页——页面整块走 `missing` 出口（「去社区看看」，**不给「重试」**，404 重试一百次也不存在）且分享区收起，别让人分不清「没这个人」和「有这个人但没内容」；下架文章不计入篇数（否则点进去 404）。文章卡片与详情页作者名链到主页，但飞书/匿名/agent 导入的作者没有 `/u/` 主页，**不出链接**（`server/src/app.ts` 的 `GET /api/users/:handle`）
- `/rank`：完整排行榜，含模型、社区、达人三个 tab
- `/search?q=`：跨模型、中转站、文章搜索，分组展示
- `/submit`：投稿，需登录，提交后待审核
- `/me`：我的收藏、我的分享（标注审核状态）、账户设置（昵称、简介可改），需登录
- `/login`、`/register`：登录注册，成功后回跳原页面。所有「需登录」入口（顶栏、用户卡、投票/收藏/评论/反馈，以及投稿、编辑、我的页的空态闸门）统一带 `/login?next=<当前页（含查询参数）>`，回跳地址由 `safeNext` 限定为站内路径；编辑页的未登录闸门也不能写死 `/login`，否则登录后会丢回首页、找不到刚才要编辑的文章。顶栏与用户卡的注册入口同样带 `registerPath(here)`（`/register?next=…`），注册成功后回到原页面
- `/admin`：审核台，见下
- `/docs`：本站公开只读 API 文档，不含管理接口
- `/business`：商务合作说明页，不编造联系方式；写明当前实际可用的三条通道（站点页「一句话反馈」、提交渠道找到运营者、内容申诉走同一渠道），不写「联系方式待配置」——用户按「联系管理员」走过来会卡在最后一步

## 首屏布局

1. 顶栏：红色圆形印章 Logo「蹬」+ 站名「什么值得蹬」+ slogan；居中大搜索框；下方热门搜索
2. 导航：左侧 首页 / 模型 / 社区 / 评测，右侧 API 文档 / 商务合作 / 投稿分享 / 登录 | 注册（已登录显示昵称菜单）
3. 三栏：左为厂商列表（悬停展开该厂商模型浮层）；中为 Banner 轮播；右为用户卡（未登录显示引导和登录按钮，已登录显示 Token、签到、我已经分享）
4. 排行榜：标题 + 模型/社区/达人 tab + 查看更多
5. 其下为「值得蹬」信息流：卡片含值/不值投票与比例条、评论数、收藏、站点和模型标签，可筛选和加载更多

## 视觉规格

- 页面底暖白，内容区定宽 1200 居中，模块白底，圆角 8~12，柔和阴影
- 颜色按 token 走（`web/src/styles/base.css` 的 `:root`），这里只记语义：主红 `--red`（#e12626，压到白字对比度 ≥4.5:1，不用设计稿最初的 #e62828），正文 `--text`（#333），次级 `--text-2`（#666），弱化 `--text-3`（#6b655f）。具体色值改在 token 里，别在本文件另抄一份
- 字体：数字与代码自托管 JetBrains Mono；中文走系统字体栈——正文 `system-ui`（苹方/雅黑/思源黑体），站名与装饰衬线落到宋体/思源宋体。不用中文 webfont 的结论与代价（跨平台字形不再一致、700/900 会走合成加粗）见 README「第三方素材」，具体体积数字只在那边留一份
- 适配 400px 手机宽度
- 标题层级：文章详情页、投稿、编辑、我的等有页面标题的界面保持「一个文档一个 `<h1>`」——页面标题是唯一的 `<h1>`。正文 Markdown 在 `web/src/components/Markdown.tsx` 里整体降一级渲染（作者 `#`→`<h2>`、`##`→`<h3>`、`###`→`<h4>`、`####`→`<h5>`，`#####`/`######`→`<h6>` 封顶，不存在 `<h7>`），所以作者正文里的 `#` 不会和页面 `<h1>` 叠加。`Markdown.css` 给 h2..h6 统一 `margin:1.5em 0 0` 并把作者 `#`/`##`/`###`（现 h2/h3/h4）的字号定在 22/20/17px，与降级前的 h1/h2/h3 视觉一致；`####` 及更深按新层级顺排（少见，有意取舍）。投稿 / 编辑 / 我的页的**未登录闸门**同样带一个页面 `<h1>`（投稿分享 / 编辑文章 / 个人中心），与登录态的大纲一致；我的页的加载中（骨架）与出错两个瞬时态由 `AsyncView` 兜底、不设页级 `<h1>`。守卫见 `web/test/pages.test.tsx`（正文标题降级、文章详情页只有一个 h1）与 `web/test/auth.test.tsx`（三个闸门页的 h1）。
- 正文字号：`Markdown.css` 首行 `.markdown{font-size:16px}` 是桌面设计值；15px 只属于 `@media (max-width:760px)` 窄屏档。第 41 批拆分曾把媒体外壳弄丢，15px 变裸规则压掉 16px（桌面正文被误降），第 95 批按 init 提交（`cd8addb`）恢复外壳并加守卫——`web/test/pages-css-guard.test.ts`「Markdown.css 正文字号外壳」锁「顶层 16 + 媒体 15」结构，谁再丢外壳就红。
- 触屏点击区域：粗指针（`@media (pointer: coarse)`）下可点控件**高度一律 ≥44**，宽度至少 24、空间允许做到 44。粗指针规则全部集中在 `web/src/styles/touch.css`，并由 `web/src/main.tsx` 最后导入——之前分散在 `base.css` / `chrome.css`，被后面的 `home.css` / `pages.css` 用同等特异度压了回去（`.meta-btn` 34、`.segment`/`.text-toggle`/`.chip` 32、`.post-side .btn` 34、`@max-380` 的 `.tab` 40）；现在单独成文件放在层叠末尾，带上下文的高特异度选择器（`.post-side .btn`、`.feed-head .segment`）在 `touch.css` 里用同选择器重写。懒加载的页面级 CSS 在 main CSS 之后加载，所以这类位置只用 `min-height`（优先于 `height`）或更高特异度（`.chip` 的 `min-height` 也把 `.chip-placeholder` 的 `height:32px` 顶到 44）。
  覆盖：品牌、主导航与登录/注册（登录/注册高 44，再用 `::after` 横向补宽，见下）、热词、48px 搜索框、分享下拉、`.btn`/`.btn-small`/`.post-side .btn`、`.meta-btn`（44×44）、`.text-btn`/`.text-toggle`、`.tab`/`.segment`/`.feed-head .segment`、`button.tag`/`a.tag`/`.chip`（含 `.chip-placeholder`）、`.kind-option span`、`.avatar-option`、`.password-toggle`、输入框/多行输入/下拉（排除隐形 radio 和由 48px 表单撑开的搜索框）、投票组（组高 46、按钮 44）、卡片标题链接（`line-clamp` 挪到 `a` 上并给 `min-height`，两行截断不变）、`.article-meta a`、`a.post-source`、`.data-table th/td a`（改成 `inline-flex` 44 高）、首页横幅 CTA、箭头、圆点、`.mini-dot`、`.user-links a`、签到按钮、`.module-more`、`.section-more`、`.side-list a`/`.side-stations a`/`.share-list a`/`.vendor-link`/`.vendor-models a`、页脚链接（`min-height` 44，横向 padding 配负 margin，文字视觉间距不变）、提示句/通知/行内 CTA（`.hint a`、`.state a`、`.page-sub a`、`.demo-notice a`、`.metrics dd a` 用 `padding-block:15px` 把约 15px 字高的行内链接命中高撑到约 45px，不改父段落行盒高度）。宽屏粗指针（>1040px，如 iPad 横屏）下 `.hero-grid > *` 仍是 `height:440px`，用户卡里的链接/签到/分享列表被撑高后会被 `overflow:hidden` 裁掉最后一条；`touch.css` 在 `@media (min-width:1041px)` 下把三栏一起改成 `height:auto; min-height:440px`，网格行随用户卡长高、横幅/厂商栏 stretch 到同一高度（不会在横幅下方留空白条；手机断点本来就是 auto），并把 `.vendor-flyout` 改成 `height:100%` 跟随厂商栏高度（原来固定 440px，浮层底边比整行短一截）。
  宽度：下限 24，紧凑文字控件宽度随字数（`.tag`「o3」27×44、`.text-toggle`「最新」42×44、`.text-btn`「举报」约 24×44、`.chip` 48~105×44 等），不硬加宽以免挤占相邻项。登录/注册文字盒 390px 下 28px（320px 下 26px），`::after` 在 390px 左右各扩 8px、≤380px 各扩 5px（≤380px 时 `.nav-auth` gap 收到 4px，两链接间距只剩约 11.5px，扩 8px 会重叠；收窄到 5px 后两链接命中盒不重叠，间约 1.5px，各仍覆盖分隔符边缘约 1px——分隔符是 `aria-hidden` 不可点元素，无功能影响）。≤760px 的 `.site-nav-inner` 是 `overflow-x:auto`，注册右侧的扩展会在容器右缘被裁掉：实际命中宽 390px 约 36px（登录约 44px）、320px 约 31px（登录约 36px），都满足 ≥24px 下限且互不重叠。横幅箭头保持 24×44（原移动端就是 24，再宽会遮住标题文字，满足 ≥24 下限）；轮播圆点和迷你圆点是 24×44——圆点上下各扩 10px（`margin-block:-10px`），同时 `.banner-dots` 底边上移（移动端 0→10px、桌面 8→10px）留出空间，避开 `.banner` 的 `overflow:hidden` 裁切。
  行内文字链接例外（WCAG 2.5.8 Inline）：渲染后的 Markdown 正文 `.markdown a` 与商务合作正文段落 `.prose-page p a` 夹在句子里，不强行撑到 44（inline 纵撑会盖住相邻行文字；提示句/通知里的独立 CTA 链接已按上一条用 padding 扩命中区）。
  iOS 防聚焦缩放（与命中区同文件同层叠位）：`touch.css` 在 `@media (pointer: coarse)` 下把 text/password 输入框、textarea、select、`.search-form input` 的 `font-size` 定为 16px——`body` 是 400 14px，iOS Safari 聚焦 <16px 的输入控件会放大整页且失焦不还原；手机（≤760px）已由 `pages.css`/`chrome.css` 定 16，粗指针宽屏（iPad 竖屏 820/横屏 1024+）由 touch 层兜底。守卫见 `web/test/touch-targets.test.ts`「粗指针输入控件字号 ≥16」，同文件「fine 指针桌面字号不被 touch 兜底波及」用 1366/fine 反证 `@media` 外壳没被删掉（桌面输入框应仍是 14px）。
  `web/test/touch-targets.test.ts` 按 `main.tsx` 真实导入顺序 + 懒加载 CSS 做选择器匹配（支持仓库实际使用的后代、子代 `>`、兄弟 `+`/`~`（兄弟保守按可能命中）与 `:not`；`>` 与后代一样按祖先类保守近似，不精确建模父子层级；按特异度、`!important`、源顺序和 `@media` 求值，粗指针 390/320/1180 三档宽度），算每个目标控件最终赢下来的 `height`/`min-height`，并检查 `max-height` 不能压到 44 以下、`a`/`span` 目标不能是 `display:inline`（那样 min-height 不生效）；另锁热词配对（`padding-inline` 配等值负 `margin-inline`）、热词伪元素禁令（离粘性导航只有 2px，往下扩会盖住导航链接顶边、点「首页」变成点热词）、登录/注册 `::after` 扩幅（390/1180px 8px / ≤380px 5px）、提示链接 padding ≥15、`.tabs-page` 横滚只在 ≤760（宽屏不当容器防裁下划线/焦点环，连带锁 `scrollbar-width:none`）、宽屏用户卡放开高度且厂商浮层 `height:100%`、以及 `.banner-dot` 负 margin 与容器 `bottom` 的防裁切配对。它不建模祖先标签/属性（按可能命中算）、不匹配 `:is()`/`:where()`/`:has()` 和动态伪类（`:hover`/`:checked` 等，含祖先/兄弟位置）、不解析 CSS 变量与内联 style；这些位置别用来绕开 44px 规则。具体像素按盒模型计算，真浏览器复核记录见 PR #12 第 81–83 批。
- 跳转链接（WCAG 2.4.1）：页面最顶是 `.skip-link`「跳到主要内容」——默认 `translateY(-300%)` 移出视口（不能用 `display:none`，会把链接从 Tab 序里一起删掉），键盘聚焦 `:focus-visible` 才落回左上角，z 序 40 压过粘性导航、留在 toast 之下；点击 `preventDefault` 后聚焦 `<main id="main" tabindex="-1">`，把 Tab 序接进正文（main 顶边已在视口内时浏览器不滚动，无需额外落点），hash 不写进 URL。`.skip-link` 自身高 44（`min-height:44px` 守住粗指针命中），链获焦的焦点环用全局 `:focus-visible` 红环（画在框外白底上，非红压红）；`main` 获焦是编程式的、用 `.site-main:focus { outline: 0 }` 去环。守卫见 `web/test/route-split.test.tsx`（全页第一个链接、聚焦行为、URL 不带 hash）与 `web/test/touch-targets.test.ts`（`.skip-link` 的 44px 高度）。
- 窄屏横滚容器：装不下的**行**（导航、热词、登录态 `/me` 的 6 个 tab 约 427px）一律让行容器自身 `overflow-x:auto` + 隐藏滚动条（都写在该文件的窄屏媒体里：`overflow-x:auto` 会把 `overflow-y` 计算成 auto，常驻会裁掉选中下划线和焦点环），页面绝不跟着横移——`.site-nav-inner`/`.site-search` 已有此模式，`Me.css` 的 `.tabs-page` 是登录态走查发现的漏网（390 下 `documentElement.scrollWidth` 441、「账户设置」被裁出屏）。守卫见 `web/test/touch-targets.test.ts`「窄屏横滚容器」。

## 管理接口

用 `Authorization: Bearer $SYNC_TOKEN` 校验，未配置或不足 32 字符时关闭；普通会话和 Agent 凭证不能代替。直跑形态部署在 127.0.0.1，由 nginx 对非白名单来源返回 403；容器形态没有 nginx，靠端口暴露范围与 SYNC_TOKEN 本身把关（见 README「管理接口」）。写接口要求 Content-Type: application/json，普通请求体上限 512 KiB，import 和 submissions/batch 为 8 MiB。管理接口不进 API_ROUTES 或公开 /docs（`server/src/app.ts` 的管理路由段与 body limit 常量、`server/src/node-app.ts` 的 `SYNC_TOKEN` 处理、`deploy/nginx-site.conf.template`）。

| 方法 | 路径 | 当前用途 |
|---|---|---|
| POST | /api/admin/import | 运维全量导入，直接替换 submission 来源集合；输入同 slug 的 agent/user 站点会跳过 |
导入是**替换 submission来源集合**：先删掉所有 `source = submission`且未下架的实体，再按快照重建。所以快照里没有的站点会被删掉——包括经审核队列上架的那些。这是「运维灌一份完整目录」的语义，不是增量合并；只想补几条就用队列或 `pnpm sync:feishu`。agent/user来源与已下架的站不受影响（前者受同 slug保护跳过，后者需要人工恢复）。`server/src/catalog.ts`的 `importCatalog`。

| POST | /api/admin/models | 新增模型，厂商必须已存在，重名 409 MODEL_EXISTS |
| PATCH | /api/admin/models/:slug | slug 不变，vendor/name/description 要给全，tags 保留 |
| DELETE | /api/admin/models/:slug | 请求 confirm=true；站点报价或文章引用时 409 MODEL_IN_USE，含 stationCount/postCount |
| POST | /api/admin/vendors | 新增厂商，iconKey 缺省等于 slug，重名 409 VENDOR_EXISTS |
| POST | /api/admin/submissions | 单条入队，支持 feishu/agent/web、station/model/post；只有 station 支持 remove |
| POST | /api/admin/submissions/batch | 每请求最多 500 项；可指定 batchId，否则生成 UUID，逐条结果见 results |
| GET | /api/admin/submissions | 默认 pending；按 status/kind/batchId 筛选，用 page/pageSize 分页，pageSize 最多 50，没有 limit 参数 |
| GET | /api/admin/submissions/state | 飞书下架比较用的在线群友站点和当前 submissionId，另附待审站点 `pendingOriginKeys`（同时写入同步心跳 `settings['sync:last-seen']`） |
| POST | /api/admin/submissions/:id/review | pending -> approved/rejected，reason 可选 |
| POST | /api/admin/submissions/batch-review | ids 最多 100 项，或 batchId 审核整批 pending；逐条事务 |
| GET | /api/admin/accounts/deleted | 已注销账号列表（handle、注销时间、在线文章数），只读 |
| POST | /api/admin/accounts/:handle/restore | 恢复已注销账号：清 deletedAt 并重建 user 行，昵称回落为 handle；未注销 409 |
| POST | /api/admin/accounts/:handle/tokens | 直接加减 Token（delta 非 0、memo 必填）；扣成负数 409。流水就是审计日志 |
| POST | /api/admin/posts/:id/revert | 撤销最近一次「编辑上线」：内容退回修改前，版本继续 +1；没有可回退的修改 409。旧版在通过时存进 `submissions.previousPayload`，用掉即清空 |
| GET | /api/admin/settings | 读取 autoApprove |
| POST | /api/admin/settings | 设置 autoApprove，持久化到 settings 表 |
| GET | /api/admin/posts | 必填 status=pending/approved/rejected，列出对应文章 |
| POST | /api/admin/posts/:id/review | 调整文章审核状态；群友来源传 rejected 等于下架它（不再返回 409 MANAGED_BY_SOURCE） |
| POST | /api/admin/posts/:id/withdraw | 下架一篇已发布文章（软删除），前台立刻不可见；演示数据 409 |
| POST | /api/admin/posts/:id/restore | 恢复已下架文章，只清软删除标记 |
| GET | /api/admin/posts/removed | 已下架文章列表，含下架时间、标题与作者（只给 id 的话误下架后认不出该恢复哪篇） |
| POST | /api/admin/stations/:slug/restore | 恢复已下架的站点，只清软删除标记 |
| GET | /api/admin/stations/revertible | 有投稿快照、可退回上一版的站点（不分上下架状态）。退回入口原来只挂在「已下架站点」页签里，而误批一条**在线站**的新投稿是更常见的情形 |
| POST | /api/admin/stations/:slug/revert | 把站点内容与报价整体退回上一次投稿上线之前。站点投稿是整包替换（描述覆盖 + 报价全删重建），没有这条路就等于误批一次删掉报价历史；快照存 `submissions.previousPayload`（配 `targetStationSlug` 精确定位），用掉即清空，**只改 data 不动 removedAt**（否则「退回」会顺带把下架的站重新上线） |
| GET | /api/admin/stations/removed | 已下架站点列表，含站名、url、下架时间与 hasRevert |
| POST | /api/admin/accounts/reset-password | username + newPassword；同时清掉该账号全部会话与 Agent 凭证 |
| POST / GET | /api/admin/invite-codes | 创建邀请码（note?、maxUses?、expiresAt?、count?＝1～20 默认 1）/ 列出元数据，明文只在创建响应里出现一次；count>1 走批量，响应改为 `codes`/`inviteCodes` 数组（每张各自独立随机码，count=1 与批量特性上线前逐字同形），整批包在一个 SQLite 事务里——第 N 张校验失败（如备注加序号后越过 100 字）就一张都不留，不写半批；审计按张逐条记 `invite.create`（只记 id/前缀/额度，绝不记明文）；count 越界或非整数由请求体校验拒绝（400）；列表按签发时间倒序，默认只回最近 200 张（limit 1~500 可调、非法值回默认；offset 0~1000000 的整数翻更早的、非法值归 0）并带 total，审核台在截断时说明「已显示最近 N 张，共 M 张」并给「加载更早的邀请码」按钮按 offset 追加——新签发的码排在最前，offset 只是「接着上次读到的位置往下拿」：同一张码可能重复出现（前端按 id 去重），而**翻页期间列表被整表替换（刚签发过一次）时窗口会错位，直接追加会把中间那段码永久跳过**，所以前端只在「已加载条数仍等于请求时的 offset」时才追加，否则丢弃这批让管理员重试；会话代次不符的在途响应同样丢弃（举报列表不同：处置会把条目移出集合，那里必须用游标） |
| POST | /api/admin/invite-codes/:id/revoke | 吊销邀请码，重复调用保留首次吊销时间 |
| GET | /api/admin/comments/hidden | 列出仍隐藏（且未删除）的评论：`pageSize` 非数字回默认 20、越界数字（含空串按 0）夹到 1～50、`cursor` 按 `hiddenAt + rowid` 倒序游标，响应带 total 与 nextCursor；翻到底 nextCursor 为 null |
| POST | /api/admin/comments/:id/hide | hidden=true/false，隐藏父评论时回复也不公开 |
| GET | /api/admin/reports | 默认 status=open；按 createdAt DESC、rowid DESC **游标分页**（pageSize 上限 50，默认 20；`cursor` 传上一页的 `nextCursor`），返回 `{items,total,pageSize,nextCursor}`。不用 offset：翻页期间有人新提交举报会重复又漏条。逐条带 targetAlive（对象是否还在线）与 targetLabel，一页最多 3 次查询（entities 的 post+station 合并一次 IN、comments 一次 IN），不随条数增长 |
| POST | /api/admin/reports/:id/resolve | status=resolved/dismissed，note 可选；**只改举报状态，不动被举报内容**（下架要走 withdraw/撤下/隐藏）。重复处置 409 ALREADY_HANDLED |
| POST | /api/admin/users/:handle/disable | disabled=true/false，按用户名查账号；禁用时删除会话，公开内容保留 |

路由依据：`server/src/app.ts` 的管理路由段；模型和导入语义见 `server/src/catalog.ts` 的 `importCatalog`、`updateModel`、`createVendor`、`deleteModel`。`/api/admin/import` 仍是正式保留的运维能力，没有被改成队列接口或限制为一次性迁移；它不推进 submissions 审核版本，不能作为队列 freshness 检查覆盖的写入路径。独立 agent/user 来源站点及其报价受同 slug 跳过保护，原本就是 submission 来源的站点仍属于替换集合。

另有 `GET /api/health`，不进 API_ROUTES（`server/src/app.ts` 的 health 路由）。公开响应只有三个字段：

- `status`：`ok` 或 `degraded`
- `checks`：`{database, frontend?}`，值 `ok` / `missing`
- `mode`：`demo` / `production`

**会返回 503 `degraded` 的两种情形**：配了 `WEB_ROOT` 但 `index.html` 不在；或生产环境没配 `WEB_ROOT`（构建产物没打进镜像）。这是刻意的——200 会让发布流程以为部署成功，而用户打开是白页。容器 HEALTHCHECK 与 `deploy.sh` 的 `curl -fsS` 都因此会把「前端缺失」判成失败，排查先看 `checks.frontend`。

带管理 Bearer（`SYNC_TOKEN`）时额外返回 `queue: {pending, feishuLimit}` 与 `lastFeishuSyncAt`；这两项属于运营内部数据，公开探活不暴露，也不影响 `status`。

## 飞书同步

- `scripts/sync-feishu.ts` 用 lark-cli 串行只读拉取表格，仅处理审核状态严格等于「通过」的记录；先按 hostname 聚合站点，评价按记录 ID 各自入队。每块最多 500 项，同一次同步共用一个新 UUID batchId 和 feishu 渠道，调用 `/api/admin/submissions/batch`，不再调用 import（`scripts/sync-feishu.ts` 的同步主流程与批次提交）
- 同 batchId 不能混入其他渠道，返回 409 BATCH_CHANNEL_MISMATCH；人工审完的批次不能继续追加，返回 409 BATCH_ALREADY_REVIEWED。只含自动处理条目（autoApproved=1，不论定成 approved 还是 rejected）的批次允许后续分块；批次内冲突站点在写入前整批拒绝（`server/src/submissions.ts` 的 `assertBatchChannel`、`assertBatchOpen`、`enqueueBatch`）
- state 仅列出存在 approved 飞书 upsert 的 hostname 组内、仍在线且 source=submission 的站点；submissionId 取跨渠道最新 approved upsert。旧导入站点没有对应 approved 飞书队列记录时不参与下架检测（`server/src/submissions.ts` 的 `submissionState`）
- 表格中消失或撤销通过的站点生成 action=remove，payload 带实际 slug 和 state 返回的 submissionId。下架始终等待人工审核，审核时重查来源和版本；通过后只删除站点与报价，已有评价及互动记录保留，已不存在目标按幂等下架处理（`scripts/sync-feishu.ts` 的下架比较、`server/src/submissions.ts` 的 `removeStation` 与 `materialize`）
- 同步脚本的退出码：`2` = 用法或配置错误、或数据安全闸门中止（不 POST）；`1` = 跑了但同步失败。命令行参数按白名单精确匹配（`--dry-run=1`、`--dryrun` 这类写法一律当用法错误，不当成「用户没要演练」）。记录级解析失败时同步和 dry-run 以退出码 2 中止且不 POST。显式 --allow-skipped 可跳过坏记录，但本次完全不生成下架，并打印警告；有效站点为零且已读取的线上 state 非空时仍中止（`scripts/sync-feishu.ts` 的安全检查与退出码分支）
- 内容指纹状态文件（`SYNC_STATE_FILE`，默认仅远端站点启用）记录每条的 payload 指纹：内容未变就不重发；但「指纹相同 + 线上已没有这个站」必须重发（管理员下架过、表格里还留着），而 `pendingOriginKeys` 里已有的不再重发，避免每轮多一条待审。空批次不发请求；部分失败时已成功条目的指纹照常写回，失败的下轮重试。运行时状态文件不入库（`.gitignore`）。
- dry-run 不发 POST；缺少 SYNC_TOKEN 时只预览 upsert 和评价、跳过下架检测，也不能判断线上空表风险。配置 token 后读取完整 state。分块或逐条失败以非零退出码结束，前面成功的条目保留（`scripts/sync-feishu.ts` 的主流程）
- URL 清洗去 query、fragment、用户名密码；管理队列校验拒绝这些内容而不代为清洗。公开 Agent 接口则会先清洗再校验，不因 query/fragment 直接拒绝。这三条路径都没有私网地址的额外抓取校验以外的用途，也没有抓取用户提交的 URL（`scripts/sync-feishu.ts` 的 URL 清洗、`server/src/catalog.ts` 的 `httpUrl`、`server/src/agent-api.ts` 的 `agentUrl` 与 `privateHostname`）
- 未匹配模型或无效倍率行仍跳过并打印提示，不计入记录级 skipped，可能形成缺少报价的有效站点；不能把安全中止规则表述为「任一报价错误都中止」。报价须先匹配现有模型名或 slug（`scripts/sync-feishu.ts` 的报价解析与提示分支）

## Agent 提交接口

`POST /api/agent/stations`、`POST /api/agent/posts`、`GET /api/agent/status` 已注册在 `shared/src/routes.ts` 的 `API_ROUTES`，并在 `server/src/app.ts` 挂载。请求体是扁平 JSON，站点与评价各用 strict schema，任意层级的禁字段优先返回 400 FORBIDDEN_FIELD，其余校验失败返回 400 INVALID_INPUT；凭证缺失、吊销或账号禁用一律 401 UNAUTHENTICATED。提交强制待审，幂等与配额规则见上文「投稿渠道与审核」和「账号与权限」。完整字段、示例和配额表见 README 的「用 AI Agent 提交数据」。CLI（`scripts/zdd.ts`）与 Skill（`.claude/skills/zdd-submit/`）都在本分支内，用法见 README。

## API（全部 JSON，前缀 /api）

公开分页列表统一 `{ items, total, page, pageSize }`，参数 page、pageSize；凭证列表直接返回数组。错误为 `{ error: { code, message } }`，部分管理错误还有额外详情，例如 MODEL_IN_USE 的 stationCount/postCount。

- `POST /auth/register`（username、password、nickname?）、`POST /auth/login`、`POST /auth/logout`、`POST /auth/password`（currentPassword、newPassword）
- `POST /account/agent-tokens`（label、inviteCode?）签发；`GET /account/agent-tokens` 列出本人凭证元数据；`DELETE /account/agent-tokens/:id` 软吊销，重复吊销保留首次 revokedAt。均需会话，不需要管理员权限；准入不足返回 403 ELIGIBILITY_REQUIRED，活跃凭证超限返回 409 TOKEN_LIMIT
- `GET /me`、`PATCH /me`（nickname、bio、avatar）—— avatar 只接受预设集合里的图案或空串（空串=默认），不做上传、不接收外链
- `POST /me/checkin`（当天重复调用返回 409 ALREADY_CHECKED_IN）；`GET /me` 含 tokens、checkedInToday、streak、favoriteCount、shareCount，以及投稿两道门槛的提前提示：`submitQueueBlocked`（待审满 20 篇，**不会在本轮会话自愈**，提交页据此禁用入口并给「看我的投稿」去向）与 `submitRateHint`（每小时 10 篇用满，**会自愈**，只提示不拦按钮）。两条文案由服务端算好下发，与真正抛出的 429 `PENDING_LIMIT`/`RATE_LIMITED` 逐字同源（`server/src/service.ts` 的 `getMe` 常量），避免「提示一句话、报错另一句」
- `GET /me/favorites`、`GET /me/posts`
- `GET /me/submissions` —— 「我的投稿」：文章、模型、站点三类统一返回，带状态与驳回理由；已通过的给出可点的详情链接。此前补录模型和推荐站点这两条通道的审核结果，提交人完全看不到
- `GET /me/tokens`、`GET /me/tokens/ledger`、`POST /me/tokens/redeem`（itemKey、idempotencyKey、targetId?）—— Token 消耗。**只卖不影响内容准入的东西**：送花 5/朵（一篇一人一朵、不能送自己、每人每月送出 20 朵、每位作者每天最多收到 50 朵）、支持者徽章 240（永久、注册满 3 天、一项一枚）、导出自己的数据 30/次（每月 2 次）、补签卡 30/张（只补昨天、不补 Token）。买排名 / 审核通过 / 举报优先 / 认证标记一律不做——能买就不再是真实体验。余额由 `token_ledger` 流水派生（`user.tokens` 只是缓存），注册与签到都记流水且带幂等键；`redemptions` 的 `(handle, idempotencyKey)` 唯一，同一个键重放返回**原来那张单**而不是再扣一次，同一个键换项目才 409。响应条目带 `blockedReason`：徽章注册未满 3 天、补签接不上连续这类硬前提由服务端算好提前给出（与 403/409 的错误消息逐字同句），前端据此不给必报错的按钮；余额/配额/「已拥有」仍由按钮的禁用态表达
- `POST /me/delete`（password、confirm=「注销」）—— 注销账号，**软注销**：立刻退出登录、吊销 Agent 凭证、清空投票/收藏/签到、待审投稿作废；文章与评论保留但署名降级为「已注销用户·<handle 短哈希>」（不带登录名），作者主页 404。`accounts` 行保留，**用户名永久占用**（所有引用都是裸 handle 字符串，释放即串号：新用户会继承旧用户的署名与历史）。恢复只给管理员（管理接口 `admin/accounts/deleted` 列表与 `admin/accounts/:handle/restore` 恢复，见下方管理接口表；昵称回落为 handle，投票收藏找不回来）。不做冷静期——站点不收邮箱，没有可触达的通道，而唯一的形态「保留登录 N 天可撤销」与「会话立刻失效」直接冲突
- 管理动作审计：接口 `/api/admin/audit`（GET，游标分页）列出「操作人 / 动作 / 对象 / 详情 / 时间」。操作人取自请求头 `x-operator`（百分号编码，HTTP 头只能是 Latin-1；未带记 `admin`），只用于事后追责，不参与鉴权。写入点覆盖投稿审核（单条与批量）、文章审核/下架/恢复/撤销版本、站点下架/恢复/退回、账号禁用/恢复/加减 Token、评论隐藏、自动通过开关、目录导入。审计表只追加，没有写/删接口。
- 详情 DTO 回显「我操作过没有」：`viewerHasFlowered` / `flowerCount` / `viewerReportStatus`（`open|resolved|dismissed|null`）。原来送花与举报状态只活在按钮组件的本地状态里，刷新即丢，用户再点一次才被 409 告知已经做过。列表接口的互动预取表刻意不填这三个字段——每条都要多查两次，而列表不展示它们。例外是 `GET /comments`（即 `/api/comments`）：举报按钮就长在每条评论上，必须展示，所以带 `viewerReportStatus`（评论行本就全量取，状态查询同样覆盖该目标全部顶层评论：一次 `IN` 批量、每 500 个一组避开 SQLite 变量上限，不是逐条 N+1）；`dismissed` 是终态，前端直接把按钮换成与服务端 409 逐字相同的结论文案，不再让人白填一遍表单撞墙。
- `/api/health` 公开只返回 `status/checks/mode`；带管理 Bearer（`SYNC_TOKEN`）时额外返回 `queue.pending`、`queue.feishuLimit` 与 `lastFeishuSyncAt`。后者优先读同步脚本每轮查询线上状态时写下的心跳 `settings['sync:last-seen']`，没有心跳时回落到最新一条飞书投稿时间——内容级去重后内容不变就不入队，用投稿时间会把健康站点误报成「同步停了」。这些明细不进 degraded（新站可能还没接过飞书），供监控自行设阈值。
- `POST /posts/:id/resubmit` —— 被拒稿改完重投：复用同一条投稿记录（id 与链接不变），状态回到 pending、旧驳回理由清空。没有这条路时作者只能把 Markdown 正文重新敲进 `/submit`；已上线文章不走这里，明确 409 指向「编辑」。
- `PUT /posts/:id/revision`、`GET /posts/:id/revision`、`DELETE /posts/:id/revision` —— 编辑已发布文章：**改动重新进审核队列，旧版本继续在线**（读者无感，驳回时线上原样保留，作者被拒后预填「被拒那一版」而不是线上版）。`baseVersion` 是打开编辑器时的 `contentVersion`，审核期间又上线了一版就返回 409 STALE_REVISION，避免覆盖掉中间那次改动；同一篇同时只允许一版待审（部分唯一索引，第二版 409 REVISION_PENDING）；文章下架时待审修改自动作废。`publishedAt` 不随编辑变动（否则改一篇老文会让它重新上榜、跳进 RSS 最新、把 sitemap 的 lastmod 往后推），想表达「更新过」看 `revisedAt`。举报的「判不成立后不许再报」改成按版本判断：`reports.targetVersion` 记**举报发生时**的版本（管理台展示「举报的是第几版」），`reports.handledVersion` 记**处置那一刻**的版本（判重用它）；内容没改仍拦，改过一版就允许再报。两个字段分开是因为「举报后、处置前文章又改了一版」时，管理员实际审的是新版，拿举报时的旧版判重会误许重报
- `GET /me/notifications` —— 「我的通知」，**拉模型**：只汇总本人相关的三类事件（投稿审核结果、举报处置结果、我的文章被下架/恢复），不推送、不报未读数（没有推送通道时，红点要么永远不消失要么永远滞后）。全部从既有表派生，只有「文章恢复」额外记一份 `post_events` 流水——`entities.removedAt` 只存当前状态，恢复会把它清空，历史没别处可存。下架通知不带链接（详情页已 404），恢复后才给
- `GET /vendors`（含 models 摘要）
- `GET /models?vendor=&q=`、`GET /models/:slug`（含 offers：各站倍率，先按计价口径分组、组内按倍率升序；每条带 `basis` 与可为 null 的 `quotedAt`）
- `GET /stations?vendor=&sort=score|rate|uptime&q=`、`GET /stations/:slug`（含 offers、指标、投票汇总、当前用户投票与收藏状态）
- `GET /posts?kind=&vendor=&station=&model=&author=&sort=latest|hot&q=`（`author` 给作者主页用）、`GET /posts/:id`、`POST /posts`（kind、title、summary、body、stationSlug?、modelSlug?）、`DELETE /posts/:id` —— 作者撤下自己已发布的文章：软删除，正文保留，恢复只给管理员；只能撤自己的（他人 404）、只能撤已通过的（待审/被拒 409 POST_NOT_PUBLISHED）、演示数据 409
- `POST /models/suggest`（slug、vendor、name、description）—— 站内补录模型，与 Agent 通道同一套字段，进同一个待审队列
- `POST /stations/suggest`（name、url、description?、offers?、rechargeThreshold?、paymentMethods?）—— 站内推荐新中转站。此前站内根本没有这条路，站点只能由飞书同步或 Agent 送来。与其它投稿进同一个待审队列，审核通过后由同一套物化逻辑建站；报价里的模型必须已存在，写错在提交时就报错而不是留成停在 pending 的坏记录
- `POST /admin/invite-codes`（note?、maxUses?、expiresAt?、count?＝1～20，批量时响应为 `codes`/`inviteCodes` 数组）、`GET /admin/invite-codes`、`POST /admin/invite-codes/:id/revoke` —— 邀请码管理，`Authorization: Bearer` 鉴权。明文只在创建响应里返回一次，库里只存 SHA-256 与前缀；`maxUses` 为 null 表示不限次数，同一账号对同一个码只核销一次
- `PUT /votes`（targetType: post|station、targetId、value: up|down|null）返回最新汇总
- `PUT /favorites`（targetType、targetId、favorited）
- 评论限流按独立流水表 `comment_writes` 计数（每分钟 5 条），不数 `comments` 表：作者自删且无子行时评论是物理删除的，数内容表会让「发 5 条→全删→再发」绕过配额
- `GET /users/:handle` —— 公开作者主页：昵称、头像、简介、已通过文章数、这些文章收到的赞、注册时间。查不到 404（不给空主页，否则拼错的 handle 会变成可枚举的正常页面）；不含邮箱等凭证信息
- `POST /feedback`（stationSlug、verdict: works|slow|broken、content 1~140 字）、`GET /feedback?stationSlug=`（按时间倒序，SQL 层 `LIMIT/OFFSET` 分页）、`DELETE /feedback/:id` —— 站点页「一句话反馈」。是**用户自述**：响应里带 `verified: false`，页面写明「未经平台核实」，绝不混进 uptime/latency 那类实测字段。演示站不可留；配额：同人同站每天 1 条（409 ALREADY_FEEDBACK）、每账号每小时 5 条、每天 20 条，超限 429 RATE_LIMITED。配额检查与写入在同一个写事务里，且**按含墓碑的行数计**——作者自删留 `deletedAt` 不物理删，否则「提交→删除→再提交」可无限刷。只能删自己发的（他人/不存在一律 404，不区分以免暴露 id 是否存在），重复删幂等；前端删除走两步确认，追问写明「今天的名额不会退回」——名额按含墓碑的行数计，误点等于把这个站当天唯一一条反馈彻底丢掉
- `GET /comments?targetType=&targetId=`、`POST /comments`（content 1~2000 字、parentId?）、`DELETE /comments/:id` —— 作者删除自己的评论（他人 404）。没有子行时物理删除；有任何子行（**含被管理员隐藏的回复**，因为外键约束不看 hidden）时留墓碑：正文在库里保留、接口返回空串，列表显示「该评论已删除」，其下的回复不跟着消失。墓碑不计入评论数，也不能被回复
- `POST /reports`（targetType: post|station|comment、targetId、reason 1~200 字、detail?）—— 举报进人工队列，**不自动下架、不承诺 SLA**。不能举报自己的内容、看不到的对象（隐藏/已删除/所属文章已撤下）与演示数据；同一人对同一对象未处理时重复举报 409 ALREADY_REPORTED；处置为 `dismissed` 后同一人再报 409 ALREADY_DISMISSED（内容不可编辑，重复举报不带来新信息；`resolved` 不封，问题可能再犯）；按人限流 20 条/小时，超限 429 RATE_LIMITED
- `GET /rankings?tab=model|station|community|expert`（各返回 6~12 条）
- `GET /banners`
- `GET /search?q=`（models、stations、posts 三组，各最多 10 条）
- `GET /hot-searches`
- `GET /site` —— 站点级公开信息，目前只有 `contact`（运维通过 `OPERATOR_CONTACT` 配置，未配置为 `null`）。不编造联系方式，也不留一句「待配置」：所有「联系管理员恢复」的提示都指向这一页。**已知限制**：已注销账号登不进来，站内也没有私信通道，所以在未配置 `OPERATOR_CONTACT` 的生产环境里，这部分申诉无处提交；启动日志会针对该组合告警。
- `POST /agent/stations`、`POST /agent/posts`、`POST /agent/models`、`GET /agent/status?limit=1..50` —— Agent 提交通道，`Authorization: Bearer zd_...` 鉴权。请求体是扁平 JSON 对象，不接受多余字段；实测指标字段（uptime、firstTokenLatencyMs、foundedAt、status、score、lowestRate）和凭证类字段一律 400 FORBIDDEN_FIELD，`authorHandle` 同样拒绝。提交强制进入待审队列，即使管理员开启自动通过也不例外；同一账号相同 pending 内容重提返回 deduplicated。速率配额：单凭证 10 条/小时、单账号 20 条/小时、单 IP 20 条/小时，超限 429 RATE_LIMITED 并带等待秒数；待审配额：单账号 5 条、单 hostname 2 条、全站 200 条，超限 409 TOO_MANY_PENDING 且不带 retryAfter。凭证无效、被吊销或账号被禁用返回 401 UNAUTHENTICATED
- 服务端 SEO（`server/src/seo.ts` + `server/src/static.ts`）：详情页回退到 SPA 时改写 index.html 的 head（title / description / canonical / OG）。**不存在的地址回 404 而不是 200**：单页应用对任何路径都回同一个 index.html，不区分就会让拼错的地址变成「和首页内容相同」的可索引页面（软 404）；因此对象不存在的详情页与未知路径都返回 `404` + `noindex, follow`，正文仍是 SPA 壳子（用户看到站内「页面不存在」）。反向约束由 `server/test/seo.test.ts` 守：它把 `web/src/App.tsx` 里的路由表抽出来逐个请求，列表/入口页必须 200、详情页的示例 slug 必须 404，新增前端页面忘了同步 `seo.ts` 会直接失败，并新增 `/sitemap.xml`、`/rss.xml`、`/robots.txt`。**只有真实内容进索引**：演示站与演示文章带 `noindex`（页面给人看，但不该在搜索结果里被当成真实评测），站内用户写的已发布文章可索引，投稿与 Agent 采集的内容带 `noindex`。域名未定，绝对 URL 的 origin 优先取 `PUBLIC_ORIGIN`，未配置时退回请求自身的 origin
