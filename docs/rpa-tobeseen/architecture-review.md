# ToBeSeen 采集架构独立审核 · architecture.md

2026-12-22 ｜ Item 12 ｜ 独立审核 Worker：Claude Opus 5.5
审核对象：`docs/rpa-tobeseen/architecture.md`（haddock 工作区，本地 HEAD `02b55668db8c78b8029e670965ec9b3ec656d538`）

**结论：NEEDS CHANGES**

文档整体质量高，已确认范围（仅采集层；豆包、DeepSeek、Kimi、千问、腾讯元宝、百度文心六个平台；ToBeSeen WEB FAST；海外继续 Cloro/Anakin）与原始目标对齐，调度、幂等、回调/增量兜底、去重、结算、迟到结果、灰度回滚和测试计划均写得较完整。但存在 3 个阻塞项：一处供应商结果字段名写错、一处现有云产品套餐/槽位准入与计费缺口、一处 `model_used` 映射未定死。修正后可通过。

## 1. 审核范围与方法

- 对照已确认范围与 Item 12 原始目标逐项核对架构文档，重点检查评审要求列出的全部主题。
- 只读核对文档引用的现有代码、迁移和测试：`server/src/lib/answer-providers/index.js`、`server/src/workers/tracking-worker.js`、`server/src/lib/run-settlement.js`、`server/src/lib/cloro-result-handler.js`、`server/src/lib/answered-today.js`、`server/src/config/tracking-slots.json` 与 `tracking-slots.js`、`server/src/lib/anakin-scraper.js`、`supabase/migrations/00044_tracking_runs.sql`、`00049_cloro_pending_tasks.sql`、`00562_cloro_pending_tasks_provider.sql`、`web/src/lib/visibility-cache/settle-signal.ts` 及 `run-settlement.test.js`、`tracking-worker.anakin.test.js`、`cloro-callback.test.js`、`anakin-callback.test.js`。
- 对 ToBeSeen 公开文档做了静态关键词核对：读取 `https://oem.tobeseen.com.cn/api-docs/*` 页面加载的公开前端脚本文本（`/assets/api-docs-DeZ7ymJe.js`，2026-12-22 下载），仅核对字段、错误码、限制说明。**未调用任何 ToBeSeen 业务接口，未使用真实凭据，未做真实联调**；以下“已核对”均指公开文档静态核对，不代表真实接口已验证。
- 未修改代码或 `architecture.md`；仅新增本审核文件。

## 2. 总体判断

覆盖情况：provider 路由、创建任务与 instructionId 幂等、DAILY/ONCE 语义、回调验签与增量游标、事件去重/版本/重放/重试、结果与证据映射、`prompt_results` 与 `tracking_runs` 精确结算、跨日迟到结果、失败/过期/配额/能力错误、组织隔离与密钥、固定出口、地域与中文校验、历史数据兼容、灰度回滚、观测告警、测试与迁移安全、MVP 边界和真实缺口均有对应章节，且文档明确声明“未执行测试或真实联调”，没有把静态设计写成实测结论。

阻塞项集中在三处：供应商字段名、现有产品准入/计费衔接、结果字段映射到现有分析口径。其余为可随实现补充的澄清项。

## 3. 阻塞项

### B1. 结果正文校验字段写成了 `conversation.answer`，与公开文档字段定义不一致

- 位置：`architecture.md` 第 77 行“MONITOR_RESULT 校验 conversation.answer”，第 79 行“将 conversation.answer … 转为现有 text/citations”。
- 公开文档静态核对：结果详情与回调的字段定义表均写 `conversation.content`（`String`，必填，说明为“AI 回答正文”）；增量查询字段表写 `data.result.conversation.content`。但 `/result-events/changes` 的一处示例报文使用 `"answer"`，供应商文档自身不一致。
- 影响：若按文档字面实现，真实 `MONITOR_RESULT` 会因为取不到 `conversation.answer` 被校验拒绝或隔离，六平台全部无法产出回答。
- 必须修改：以 `conversation.content` 为规范字段；只有在供应商确认后才把 `answer` 作为兼容别名，且不能因单一字段名缺失就判整条事件无效。补充含 `content` 与 `answer` 两种报文的 fixtures 测试，并将“供应商最终字段名”列入供应商确认项。

### B2. 未处理现有云产品套餐/槽位准入与计费，且与已有 `wenxin-web`/`deepseek-web` 平台 ID 冲突

- 位置：`architecture.md` 第 12 行分流点只列了 `unavailablePlatforms`、国家过滤、`answeredToday`、整组 webhook/poll 判定；第 29 行只说“已启用组织对六项优先走新路径”。
- 代码事实：`server/src/workers/tracking-worker.js:64-71` 的 `runnablePlatforms` 在云端还会按 `slotted` 过滤，`slotted` 来自 `slottedPlatforms(plan, org.add_on_slots)`（第 404 行）；`server/src/config/tracking-slots.json` 已把 `wenxin-web` 作为可售卖槽位（`stripeId: wenxin_web`、`centsPer100: 1500`），`web/src/config/prompt-options.ts` 的 `ADD_ON_SCRAPER_GROUP` 也包含 `wenxin-web`；`server/src/lib/anakin-scraper.js` 已定义 `deepseek-web`（当前在 `UNAVAILABLE_PLATFORMS`）和 `wenxin-web` 的 Anakin 动作，`engine-names.json` 也有 `wenxin-web`。
- 缺口：
  1. 分流若在 `runnablePlatforms`/`slotted` 之前，六个平台会绕过套餐和槽位准入，任何开启组织都直接产生付费采集；若在之后，`doubao-web`、`kimi-web`、`qianwen-web`、`yuanbao-web` 因不在槽位表中会被过滤，`wenxin-web`/`deepseek-web` 只有已购槽位组织才可运行。
  2. 未定义这六个平台在 ansvisor 侧的计费、配额与套餐规则（是否沿用 tracking slots 单价、是否按 ToBeSeen 点数转嫁、是否计入现有 prompt 槽位）。
  3. 未定义现有 `wenxin-web` 槽位客户和 `deepseek-web` 历史数据在切换到新路径后的归属：同一 platform ID 会混入两种 provider 的结果，若同时保留旧路径可能重复采集或重复计费。
- 必须修改：在文档中明确分流点与 `runnablePlatforms`/`slotted` 的先后关系，给出六平台的准入、计费、配额规则；说明既有 `wenxin-web` 槽位与 `deepseek-web` 历史结果的处理和切换策略。涉及定价与商业规则的部分列为用户决策项，不能留给实现阶段临时决定。

### B3. `model_used` 写入内容未定死，可能破坏现有看板、筛选和 `answered-today`

- 位置：`architecture.md` 第 79 行“model_used 记录实际平台及 WEB FAST”。
- 代码事实：现有 `server/src/lib/cloro-result-handler.js:136-156` 的 `resultRow` 把 `model_used` 设为 `aiResponse.model`；采集型结果中它是平台/引擎 ID（如 `cloro-scraper.js` 的 `scraperId`、`google-aio`、`google-aimode`），API 模型结果才是模型名。下游按 `model_used` 分组/筛选：`web/src/lib/actions/insights-answers.ts`、`server/src/lib/signals/record.js`、`web/src/lib/actions/tracking.ts`、`server/src/lib/impact-ledger/*`；`server/src/lib/answered-today.js` 仅对 API 平台使用 `model_used`。
- 缺口：“实际平台及 WEB FAST”没有给出确切字符串。若写入 `WEB FAST`、平台+模式复合串或供应商模型编码（如 `QWEN`），会与现有 `platform`/`model_used` 口径不一致，导致筛选、分组、信号与去重失效。
- 必须修改：明确 `model_used` 写入本地平台 ID（例如 `doubao-web`，与现有 scraper 行一致），把 `channel`/`mode`/`executor`/`method` 存入新增的采集来源列或版本元数据；补一条断言现有分析查询口径的测试。

## 4. 非阻塞建议与待澄清

- **切换日跨路径去重**：现有 `answeredTodayKeys` 按 UTC 日读取 `prompt_results`，新路径按 Asia/Shanghai 日且唯一约束只落在 `rpa_*` 表。切换日或 00:00–08:00（北京时间）期间，旧路径当天已写入 `prompt_results` 的 `wenxin-web`/`deepseek-web` 回答不会被新路径查到，可能重复付费采集。建议新路径去重同时检查同日 `prompt_results`，或明确接受切换日最多一次重复并写入灰度检查单。
- **回调固定路径如何定位 `callback_secret`**：文档写“对外仅开放固定 HTTPS POST 回调路径，按受控接入标识定位密钥”。请写明该标识放在路径段、查询参数还是接入注册表，以及多凭据共存时如何避免遍历全部密钥验签；同时确认供应商是否允许在 `callbackUrl` 中携带该标识。
- **过期错误码命名**：供应商在增量事件中用 `resultAvailability: "EXPIRED"`，查询单条详情过期返回 HTTP 410 `RESULT_EXPIRED`。文档第 79/109 行使用 `EXPIRED`，建议在错误表中补上 `RESULT_EXPIRED`（410）及本地“无原文不可恢复”的处理路径。
- **供应商文档自身不一致**：`/result-events/changes` 示例用 `answer`，字段表用 `content`；需在真实联调第一轮确认最终字段，见 B1。
- **回调重试窗口**：公开文档只要求校验时间窗口，未给出允许偏差与重试间隔；文档的 ±5 分钟为建议值，已列入联调确认，保持即可。
- **首期范围细节**：“全国及获权单城市”中的城市能力超出已确认的六平台 WEB FAST 基础采集，建议明确为“获权后才开放”，或移入二期；“失败项重试”也建议在 MVP 边界中明确是否为已确认能力。
- **文档状态**：文首“待独立审查”可在修订后更新为已审状态，并注明本轮审核结论。

## 5. 逐项核对表

| 审核项 | 文档位置 | 结论 | 说明 |
| --- | --- | --- | --- |
| provider 路由 | §1 决策与接入点 | PASS（受 B2 影响） | `collectionRoute` 先判断国内白名单与组织开关再调用原 `providerFor` 的思路正确，未把 `tobeseen` 配成全局短任务 provider；但分流与 `runnablePlatforms`/`slotted` 的关系未写清。 |
| 创建任务和幂等键 | §2.4–2.5 | PASS | `clientRequestId` 与本地唯一约束、随机 `instructionId`、冻结报文、超时按列表对账后原样重送、409 `INSTRUCTION_CONFLICT` 禁止换号均与公开文档 201/200/409 语义一致。 |
| DAILY/ONCE 调度语义 | §2.6–2.7 | PASS | 尽快执行用 DAILY 且 `startDate=endDate=今天` 省略 slots；ONCE 必须提供 `specificDates` 和整点 slots；无权限禁用预约，均与公开文档一致。 |
| 回调与增量查询兜底 | §3 回调与拉取汇合 | PASS（受 N2/N3 影响） | 验签原文、头字段、恒时比较、事务落库后 2xx、重复投递 2xx、库故障 5xx、游标 CAS、5 秒可见延迟、游标失效按水位重建均正确。 |
| 事件去重/重放/重试 | §3、§5 | PASS | `(credential_id,event_id)` 唯一、版本按返回时间与规范摘要、旧版本只审计、重放只投影不触发执行、`result-events/{eventId}/retry` 最多 3 次与错误码处理合理。 |
| 结果和证据映射 | §3 正常投影 | **NEEDS CHANGES** | B1 字段名错误、B3 `model_used` 未定死；引用字段 `url/title/siteName/publishedAt/siteIconUrl`、`evidenceUrl`/`shareUrl` 分开保存的方向正确。 |
| `prompt_results` 与 `tracking_runs` 结算 | §4 | **NEEDS CHANGES** | 精确按 run 计数、冻结 `plannedTasks`、CAS 一次写 completed、95%/50%/零结果丢弃与现有 `settleDecision` 一致；但 B2 的准入与计费未覆盖。 |
| 跨日迟到结果 | §4.4 | PASS | 保留原 unit 与计划日、封账快照不改、不计入下一轮、迟到只更新明细，符合目标。 |
| 失败/过期/配额/能力错误 | §5 表格 | PASS（补 N3） | 覆盖 `INVALID_API_KEY`、`IP_NOT_ALLOWED`、`CAPABILITY_NOT_SUPPORTED`、`REGION_NOT_SUPPORTED`、`QUOTA_INSUFFICIENT`、`DAILY_SUBTASK_LIMIT_EXCEEDED`、429/5xx、重试限制；补 `RESULT_EXPIRED`。 |
| 组织隔离/权限/密钥 | §3、§5 | PASS | 新表带组织/品牌归属，RLS 对照品牌与 `profiles.organization_id`，service role 显式约束，前端不可读凭据，方向正确。 |
| 固定出口与 `callback_secret` | §5 配置说明 | PASS | 固定 NAT 出口、生产/测试主备 IP 登记、回调密钥与 API Key 分离、轮换双密钥验签，符合公开文档的 IP 白名单与签名要求。 |
| 地域和中文语言 | §1、§2.1–2.2 | PASS | 地域使用 6 位行政区码、省略表示全国、多项随机选一与公开文档一致；中文校验规则与原型确认一致，不向供应商增加未定义语言字段。 |
| 历史数据兼容 | §1、§4 | PASS（补 N1） | 按提交时 provider 快照解析、旧窗口排除新模式行、未关联行继续旧窗口；切换日跨路径去重需补充。 |
| 回滚灰度 | §6 | PASS | 先兼容迁移与双读，再上线消费者/结算；回滚保留回调、补拉、读取与结算，未排空不回退旧 worker，合理。 |
| 观测告警 | §6 | PASS | 覆盖创建成功率、429、待调度年龄、游标最后成功时间、异常码、签名失败、死信、未关联事件、配额与结算差异，告警阈值明确为建议值。 |
| 测试和迁移安全 | §6 | PASS | 无凭据阶段 fixtures 与本地模拟、数据库并发/断电/失序/配额/过期/恢复用例、原测试与新增混合批次/阈值/回滚用例齐全；所引用的现有测试文件均存在。 |
| MVP 边界 | §6 | PASS（补 N6） | 首期六平台 WEB FAST、中文问题、全国及获权城市、单日 DAILY、回调/增量、证据链接、失败重试、精确结算；二期持续 DAILY、ONCE、多频次等；APP/DEEP/API_RUNNER/分析/竞品排除。 |
| 真实凭据和供应商信息缺口 | §6 上线前需确认 | PASS（补 N5） | 已列 Key、出口、回调、能力、额度、重试计费、保留期等；建议补充沙箱环境、共享 Key 合规、`userId` 约束、`callback_secret` 交付与轮换机制、数据留存/合规合同、截图链接有效期。 |

## 6. 公开文档静态核对记录

| 文档声明 | 静态核对结果 | 边界 |
| --- | --- | --- |
| 基址 `https://oem.tobeseen.com.cn/geo-api/api/external/v1` | 与公开文档脚本一致 | 仅脚本文本核对 |
| 首次创建 201，同 `instructionId` 同报文重放 200，不同报文 409 `INSTRUCTION_CONFLICT` | 一致 | 未调用接口 |
| 创建时仅校验配额，实际执行前再校验并预留 | 一致 | 未验证真实扣费 |
| DAILY 省略 slots 立即执行；ONCE 需日期与整点 slots；无 slots 权限仅支持 DAILY | 一致 | 未验证客户权限 |
| `strategy.region` 请求为 6 位行政区 ID 列表、每次随机选一个、省略/null/空表示不指定；响应为单值或 null | 一致 | 未验证可用地域 |
| 回调 `X-Geo-Event-Id`/`X-Geo-Timestamp`/`X-Geo-Signature`、HMAC-SHA256、签名原文 `timestamp + "." + 原始请求体字节`、`callback_secret`、`resultId` 与事件 ID 相同 | 一致 | 未验证真实投递 |
| 回调至少一次、重试重新生成时间戳与签名、`CALLBACK_FAILED` 仅表示投递失败 | 一致 | 未验证重试窗口与次数 |
| 增量查询 `cursor`/`since`/`sinceMs` 三选一、`includeResult`、5 秒可见延迟、`hasMore`/`nextCursor`、空页保留游标 | 一致 | 未调用接口 |
| 并发上限合计 6，除监测任务详情与竞品任务详情外合计 4；429 `TOO_MANY_REQUESTS` 带 `Retry-After` | 一致 | 未压测 |
| 结果事件重试最多 3 次及 `EVENT_RETRY_IN_PROGRESS`/`RETRY_LIMIT_EXCEEDED`/`EVENT_NOT_TERMINAL` | 一致 | 未调用接口 |
| 结果详情保留 7 天，过期后详情返回 410 `RESULT_EXPIRED`，增量项 `resultAvailability=EXPIRED` | 一致 | 未验证真实过期行为 |
| 六平台模型编码 `DOUBAO`/`DEEPSEEK`/`KIMI`/`QWEN`/`YUANBAO`/`BAIDU` | 平台列表含六项 | 未验证客户权限与 WEB FAST 实际可用性 |
| 结果正文字段 `conversation.content` | 字段定义一致；示例报文出现 `answer`，供应商文档自相矛盾 | 阻塞项 B1，需真实联调确认 |
| 真实能力权限、配额、出口白名单、签名重投时间窗、截图链接有效期、重试计费 | 未核对 | 必须真实凭据联调确认 |

## 7. 必须由用户/供应商确认的决策

| 决策项 | 责任方 | 影响 |
| --- | --- | --- |
| 六平台在 ansvisor 的准入与计费规则（套餐、槽位、单价、是否沿用现有 tracking slots） | 用户/产品 | 阻塞项 B2；决定分流点、配额与是否绕过付费 |
| 现有 `wenxin-web` 槽位客户与 `deepseek-web` 历史数据如何迁移、是否合并到新路径 | 用户/产品 | 阻塞项 B2；影响历史兼容、重复采集和计费 |
| `model_used` 最终取值口径与新增来源字段命名 | 用户/产品 + 研发 | 阻塞项 B3；影响现有看板、筛选、信号和去重 |
| 供应商结果正文最终字段是 `content` 还是 `answer` | 供应商 | 阻塞项 B1；影响六平台全部结果解析 |
| 测试及生产 API Key 的安全注入、组织分配、固定出口与白名单、公网 HTTPS 回调地址、证书、密钥轮换 | 用户/运维 | 未具备前只能模拟测试与纯轮询 |
| 未提供公网回调时是否接受纯轮询 | 用户 | 影响首期回调能力验收 |
| 六个平台 WEB FAST 实际权限、指定地域/整点权限、全国默认范围 | 供应商 | 影响 MVP 边界与能力预检 |
| 客户额度、单平台日限、重试是否计费、时段边界、签名重投时间窗 | 供应商 | 影响配额策略与重试成本 |
| `callback_secret` 交付方式、轮换机制、Key 轮换后的旧任务与旧数据可见性 | 供应商 | 影响密钥轮换与在途任务核对 |
| 是否有测试/沙箱环境，同一 API Key 是否允许跨组织共享，`userId` 格式与长度限制 | 供应商 | 影响组织隔离与联调方式 |
| `analysisEnabled=false` 是否符合需求，截图/分享链接覆盖率、有效期与归档授权 | 用户 + 供应商 | 影响证据能力与二期归档 |
| 标准 7 天查询期是否有合同差异，本地回答、原文、证据及审计的保留期限、删除与合规要求 | 用户 + 供应商 | 影响存储、合规和过期处理 |
| 单日轮次、防重复采集策略、截止时间（建议计划日次日 06:00）、迟到仅入明细、额外付费重试权限与预算上限 | 用户/产品 | 影响结算与产品体验 |
| 首期是否包含“获权单城市”与“失败项重试” | 用户/产品 | 影响 MVP 边界与排期 |

## 8. 通过条件

修订 `architecture.md` 后再次提交审核，至少需要：

1. 将结果正文映射与校验改为 `conversation.content`（说明 `answer` 仅为待供应商确认的兼容别名），并补 fixtures 用例（B1）。
2. 补全六平台与现有套餐/槽位准入、计费、既有 `wenxin-web`/`deepseek-web` 历史与切换策略，明确分流点与 `runnablePlatforms`/`slotted` 的先后关系（B2）。
3. 明确 `model_used` 写入本地平台 ID 及新增来源元数据字段，并说明对现有分析口径的兼容（B3）。
4. 处理第 4 节非阻塞项中与切换日去重、回调密钥定位、`RESULT_EXPIRED` 和供应商待确认问题相关的内容。

满足以上条件后，本审核可转为 PASS。本审核仅基于本地代码与公开文档静态核对，不代表已完成 ToBeSeen 真实接口联调。
