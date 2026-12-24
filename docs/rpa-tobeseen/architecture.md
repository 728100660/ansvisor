# ansvisor 国内网页采集接入设计 · ToBeSeen v1

2026-12-22 ｜ Item 12 ｜ 已按架构审核修订，并纳入 owner 确认的套餐与计费规则，待复审。依据 haddock 工作区本地 HEAD `02b55668db8c78b8029e670965ec9b3ec656d538` 和当天公开文档。未核实远端最新提交、账户能力或生产配置，未调用付费接口。下文表名、配置、阈值和流程均为拟议设计，供应商约束附原文入口。

当前实现的服务端变量、adapter 契约和验证范围见[供应商配置](provider-configuration.md)。

## 1. 决策与接入点

采集计划按平台分流。国内六个平台走独立的异步监测通道，海外继续走原 Cloro/Anakin。一次用户提交得到一个本地批次，批次内每个问题 × 平台 × 目标地区有一个独立执行单元。六平台一次提交通常创建六条远端任务，便于逐项对账及失败恢复，代价是请求数增加。任务创建只确认受理，结果到达后才计成功。首期不变更内部 LLM、分析模型、报告卡抓取或海外路由。

| 现有代码（相对仓库根目录） | 实施边界 |
| --- | --- |
| `server/src/lib/answer-providers/index.js` | 原 providerFor 使用全局 PLATFORM_PROVIDER 和逐平台覆盖，未知值可能回退 Cloro。新增上层 collectionRoute，先判断国内白名单与组织开关，再对其余平台调用原逻辑。禁止把 tobeseen 配成全局短任务 provider。 |
| `server/src/workers/tracking-worker.js` | 先执行共同套餐与槽位准入，再按路由执行各自的可用性和地区校验。两条路径共用当日防重，分流后各自决定 webhook/poll。国内分支独立持久化，由后台处理，主 worker 不持有连接等待。海外分支保留现有行为。 |
| `server/src/lib/anakin-scraper.js`、`supabase/migrations/00562_cloro_pending_tasks_provider.sql` | Anakin 对 deepseek-web 的禁用仅限该 provider。历史 pending 仍按已存 provider 和原回调处理，国内任务不写 cloro_pending_tasks。 |
| `server/src/lib/cloro-result-handler.js`、`server/src/lib/run-settlement.js` | 复用 resultRow、指标计算及引用处理语义，拆开写库与副作用。新增按 run 精确计数的结算路径。 |
| `supabase/migrations/00044_tracking_runs.sql`、`web/src/lib/visibility-cache/settle-signal.ts` | 保留全量完成批次作为看板锚点，单问题采集不推进该锚点。 |
| `web/public/rpa-preview.js`、`docs/rpa-preview/prototype-review-astra-round2.md` | 原型作为交互验收依据。生产从服务端批次恢复状态，浏览器存储不作为提交凭证或权限依据。 |

### 平台注册表

| 展示 | 原型 ID | 建议持久化 platform | models[].name |
| --- | --- | --- | --- |
| 豆包 | doubao | doubao-web | DOUBAO |
| DeepSeek | deepseek | deepseek-web | DEEPSEEK |
| Kimi | kimi | kimi-web | KIMI |
| 千问 | qianwen | qianwen-web | QWEN |
| 腾讯元宝 | yuanbao | yuanbao-web | YUANBAO |
| 百度文心 | wenxin | wenxin-web | BAIDU |

服务端维护双向映射，固定 `channel=WEB, mode=FAST, strategy.method=RPA`。实施前核对 DB 平台约束和前后端枚举，沿用已有同义 ID，禁止替换历史记录。组织开关与品牌平台启用是两层硬门槛，只有组织已启用 ToBeSeen 且品牌显式启用对应本地 platform ID，才允许该平台进入品牌平台集合、槽位校验和派发列表。品牌未启用时入口隐藏并由服务端拒绝，不能由套餐资格、剩余槽位或历史结果自动启用。已启用组织对六项优先走新路径，能力缺失明确不可用，不自动改用其他渠道。未启用组织维持旧注册表，新入口隐藏且服务端拒绝。历史结果显示与在途回调按提交时 provider 快照解析，不用当前开关反推。

## 2. 提交、调度与成本

依据 [鉴权](https://oem.tobeseen.com.cn/api-docs/authentication)、[能力](https://oem.tobeseen.com.cn/api-docs/capabilities)、[地域](https://oem.tobeseen.com.cn/api-docs/regions)、[配额](https://oem.tobeseen.com.cn/api-docs/quota)、[使用限制与立即执行](https://oem.tobeseen.com.cn/api-docs/capability-introduction)、[创建](https://oem.tobeseen.com.cn/api-docs/tasks/create)。以下外部路径均以 `https://oem.tobeseen.com.cn/geo-api/api/external/v1` 为基址。

### 云端准入和两套额度

沿用 ansvisor tracking slots。依据 `web/src/config/tracking-slots.ts`、`server/src/config/tracking-slots.js` 及其 JSON 镜像、`supabase/migrations/00564_tracking_slots.sql`、`web/src/lib/guards/plan-row.ts`。每日活跃问题按位置数乘以 `daily_runs` 占用平台槽位。每周跟踪按上游 `00659` 的组织资格和 `weekly_prompt_divisor()` 计算，符合资格时每个位置占五分之一，组织每个平台汇总后向上取整。ToBeSeen 的 slots 表示供应商调度时点。

#### Owner 决定的额度摘要

Growth 和 Enterprise 的原有平台集合、`maxPlatforms=5/6` 及其原有用量口径保持不变。豆包、DeepSeek、Kimi、千问、腾讯元宝这五个平台组成额外的国产平台集合，每个符合条件的 Growth 或 Enterprise 品牌最多可同时启用五项。五项不计入现有 `maxPlatforms=5/6`，因此总可并用平台数为原套餐 `maxPlatforms + 5`，即 Growth 最多 10 个、Enterprise 最多 11 个。实现和验收不得把五项并入 5/6 后按总数截断。

- **顺序**：所有入口（含手动、cron、重试和队列恢复）先校验组织、品牌、问题、区域及采集权限，再校验组织 ToBeSeen 开关和品牌平台启用清单，最后读取 loadOrgPlanRow → runPlan → slottedPlatforms(plan, org.add_on_slots)。将 runnablePlatforms 中的 slotted 成员检查与 provider 的 unavailablePlatforms 检查拆开。六项均须通过前者，不享受 Shopping 例外。云端权益读取失败暂停向供应商派发，不能将读取失败当成无限额。明确无限制套餐或自托管沿用原策略，仍需供应商授权。
- **容量**：有限额的套餐按有效 `maxPrompts` 给每个平台分配内含槽位，并叠加该平台已购的 `add_on_slots`。`allowedScrapers` 或现有默认集合与下述套餐内含平台共同确定资格，按有效套餐及试用规则计算。`slotted` 仅证明平台有资格。保存时按 org_platform_slot_usage 和现有分配顺序核对组织级剩余数量，锁组织及平台防并发超配，已占用的活跃位置不重复占槽。超额留在 prompts.waiting_platforms，派发前复核仍属活跃 platforms 且未超配。临时请求也须先关联获准位置，不能另开免槽入口。降级后不新发，已受理结果继续回收。
- **套餐内含（owner 决定）**：豆包、DeepSeek、Kimi、千问、腾讯元宝纳入现有 Growth 和 Enterprise 套餐，不另收费，无需购买额外槽位。五项是原平台额度之外的额外国产平台名额，每个符合条件的品牌最多同时启用五项，不占用也不增加原有 `maxPlatforms=5/6` 的计数。原有平台仍按原平台集合和 `maxPlatforms` 计算，五项按额外五名额计算，合计上限为原额度加 5。实现时将套餐内含资格与可售槽位目录解耦，同步前后端的有效平台集合、平台数量限制和用量分配，使五项无需商品或 Stripe 价格也能通过套餐准入。`deepseek-web` 的历史配置和结果不授予权益。Anakin 继续限制 `deepseek-web`，通过套餐准入且路由至 ToBeSeen 的请求独立校验供应商能力。
- **试用口径**：无卡试用及其他试用套餐继续沿用原有平台数量上限和原有平台集合，不获得上述额外五项名额。试用不得因新平台注册、品牌启用或历史结果而扩大平台数量或平台集合。
- **文心存量边界**：`wenxin-web` 是原有平台集合中的存量付费平台，继续沿用独立的 paid slot、订阅项标识、已购数量和原价续费。它不占用新增五项的额外五名额，新增五项也不得占用、抵扣或转换 `wenxin-web` 的存量 paid slot；文心的存量 paid slot 不能换算为新增平台名额。切换供应商无需重购，原有槽位继续使用 `wenxin-web`，`BAIDU` 仅用于供应商请求。
- **成本**：本地准入后选择唯一 provider，校验能力与地区，查当日占用，再校验供应商预算，最后事务内复核权益、防重并预留后出站。任一层不足即说明具体原因，手动整批预检未通过不发送，cron 跳过不合格项并记录原因。供应商点数及日限单独对账，事件重放、查询、迁移不增加用户槽位或生成新订阅账单。失败重试对用户不加收费用，沿用原执行单元及槽位占用。执行重试仍须通过权限与供应商预算检查，供应商可能产生的扣点或费用由 Ansvisor 单独对账。

### 提交与调度

1. 服务端解析登录主体、品牌及其组织和 prompt 归属，验证采集权限。校验非空、去首尾空白、至少一个汉字，拒绝纯英文、数字和空白，保留中英混合与专名。此为产品规则，汉字检测只能初筛。记录 zh-CN 和原文快照，不向供应商添加未定义的 language 字段，不自动翻译。
2. 国内国家码固定 CN。全国不指定地区时省略 strategy.region，不能把 CN 发给地域接口。指定城市需权限且匹配 GET /regions 或 capabilities 的当前可用六位字符串，按城市拆单传 `["440300"]`。列表多项会随机选一，不能用于逐城覆盖。返回 strategy.region 是单值或 null，区分请求与实际地区，指定城市不符或缺失进入核对，禁止冒充命中。
3. 按凭据缓存 GET /capabilities，校验平台、执行器、渠道、模式、时段和所需证据能力。提交前 GET /quota 对照余额、policy、当日 PC 总量及逐平台剩余和预留，按问题数 × 模型数 × 频次 × 执行轮数估算子任务，点数按实际规则另算。客户共享额度加分布式预算锁和本地在途预留，避免重复扣算供应商已预留量。整批预检失败不发送，远端仍可能部分拒绝，已成功项不得重发。默认 analysisEnabled=false，不启用额外计费分析。
4. 建议内部 POST /rpa/batches 接收稳定 clientRequestId、品牌、问题版本、平台集合及计划，GET /rpa/batches/{id} 返回逐项状态。相同组织和请求号返回原批次，内容不同返回 409。事务内再按组织、品牌、问题版本、平台、规范地区、计划日期/时段、模式及轮次唯一约束抑制跨标签重复。另受下述跨路径日唯一键约束，首期云端不允许以改版本或轮次追加采集。执行单元、任务意图、出站队列同事务落库后返回 202。刷新读取原批次。
5. 每个意图生成随机唯一 instructionId，按 API Key 隔离，冻结完整 JSON、sentAt、凭据版本和摘要。POST /monitor-tasks 首次 201，同指令同报文重放 200，保留 taskId、version、activeVersion、nextRunAt、requestId。超时先按 [任务列表](https://oem.tobeseen.com.cn/api-docs/tasks/list) 查 instructionId，必要时原样重送。409 INSTRUCTION_CONFLICT 停止并核对，禁止换号绕过。不能用竞品接口的 Idempotency-Key 代替。跨日未知提交先对账，禁止自动改日期。
6. 供应商计划按 Asia/Shanghai 切日，本地云端每日权益按 UTC 切日，sentAt 使用显式 +08:00，数据库存 timestamptz。首期“尽快执行一次”用新建 DAILY，startDate=endDate=北京时间今天，省略 slots，受理后显示待调度，不能承诺完成时间。现有每日 cron 每日生成一次单日计划，同日防重。ONCE 仅用于有时段权限的预约，提供 startDate、endDate、specificDates 和未来整点 slots，如 `[{"time":"09:00","frequency":1}]`，不得省略或用当前分钟。未授权则禁用预约，不擅改为尽快执行。
7. 二期持续 DAILY 复用 taskId，每日按计划先建本地 occurrence，停掉同范围本地重复创建。按 [详情](https://oem.tobeseen.com.cn/api-docs/tasks/detail) 和 [更新](https://oem.tobeseen.com.cn/api-docs/tasks/update) 的 expectedVersion、activeVersion 与次日配置切换快照，冲突重读。停用按 [终止](https://oem.tobeseen.com.cn/api-docs/tasks/terminate) 操作并核实在途事件。远端 ACTIVE/COMPLETED/TERMINATED 与单次回答成功分开记录。

### 切换日与回滚防重

以 `server/src/lib/answered-today.js` 的 UTC 日及 scraper answerKey 为准。新增 collection_day_claims 唯一键为组织、品牌、prompt_id、本地 platform、规范位置、UTC 权益日，不包含 provider、问题版本、model、批次或触发入口。显式 CN 与旧无定向位置仅在确认覆盖同一全国目标时归一，无法确认的旧位置先隔离核对。记录计划发起时的 UTC 日与供应商北京时间计划日，另约束同一目标同一北京时间单日计划只建一次，跨边界冲突展示已有计划并等待下一合格窗口。建议日常 cron 固定在北京时间 08:00 后，避开两个日期边界。

1. 先部署新旧派发共同的占用检查，暂停目标组织平台派发，排空或登记旧队列、cloro_pending_tasks、同步轮询在途及未知提交。按 answeredTodayKeys 扫描当日已有结果并回填占用。无法验证旧在途或读取失败则维持暂停。切换路由版本后旧队列出站前必须重验，旧任务仍由原 provider 收尾。
2. 手动和 cron 在事务内竞争同一占用，只有赢者能创建出站意图。已答复直接复用，在途或提交未知只查原任务，不再发单、不再次预留。明确未受理才可释放预算并在原占用下恢复。跨日未决阻止同目标并发补发，迟到成功按原单元入账，按现有 created_at 当日规则同步阻止当天重复派发。回滚读同一占用表，不把路由变更视为新额度。

单日示例为示意数据，实际使用动态日期和不含个人信息的映射 ID，回调启用时由服务端追加 callbackUrl。

```json
{
  "userId": "org-ref-01",
  "instructionId": "ins-example-01",
  "sentAt": "2026-12-22T10:20:00+08:00",
  "brand": {"names": ["示例品牌"]},
  "models": [{"name":"QWEN","channel":"WEB","mode":"FAST"}],
  "strategy": {"method":"RPA","cycle":"DAILY","startDate":"2026-12-22","endDate":"2026-12-22"},
  "analysisEnabled": false,
  "topics": [{"name":"产品推荐","questions":["有哪些适合家庭使用的咖啡机？"]}]
}
```

## 3. 持久化与消息处理

建议 Supabase/Postgres 增量迁移。业务表带 organization_id、brand_id、时间戳及复合归属约束，任务和事件外部 ID 按稳定 credential_id 隔离，密钥本身只在密钥管理服务中。共享 Key 的游标与未归属暂存仅服务角色可访问。

| 拟新增对象 | 核心字段和约束 |
| --- | --- |
| rpa_batches | id、client_request_id、payload_hash、created_by、tracking_run_id 可空、计划与状态。唯一 (organization_id, client_request_id)。 |
| rpa_tasks | id、credential_id、instruction_id、task_id 可空、user_ref、prompt_id/version、platform、目标地区、冻结请求、远端版本/状态、next_run_at、错误码。分别唯一 (credential_id,instruction_id) 和非空 (credential_id,task_id)。 |
| collection_units | id、batch_id、run_id、provider、task_ref、计划日、slot、ordinal、维度键、deadline、状态、event_id、prompt_result_id。一个预期回答一行，维度唯一，批次复用通过 batch_units 关联。混合 run 在此登记全部来源。 |
| rpa_events / rpa_event_versions | 主记录唯一 (credential_id,event_id)，关联 task、unit 和当前版本。版本存 source、event_type、scheduled_at、returned_at、result_ready_at、result_hash、规范内容摘要、错误、加密原文引用、接收时间。相同事件、版本时间、规范摘要唯一。 |
| rpa_evidence | version_id、kind、ordinal、url 或私有对象键、标题、站点、发布时间、过期时间、抓取状态，唯一 (version_id,kind,ordinal)。缺图与空引用分别表达。 |
| rpa_sync_state / collection_outbox | 每凭据一个 cursor、上次就绪水位、租约和版本号。队列含操作、唯一业务键、次数、next_attempt_at、租约、错误及死信标记。按到期状态及 run_id 加索引。 |

### 回调与拉取汇合

依据 [回调](https://oem.tobeseen.com.cn/api-docs/callbacks)、[增量](https://oem.tobeseen.com.cn/api-docs/results/changes)、[列表](https://oem.tobeseen.com.cn/api-docs/results/list)、[详情](https://oem.tobeseen.com.cn/api-docs/results/detail)。

- 对外仅开放固定 HTTPS POST 回调路径，使用服务端生成的 /callbacks/tobeseen/{endpointRef}。随机不透明 endpointRef 映射到环境、credential_id 和客户 callback_secret 的当前及轮换期上一版本。未知标识拒绝，不遍历密钥，不从未验签正文选密钥。路径不含密钥或租户信息，标识本身不授权。验签后仍核对任务所属凭据和组织。限制体积，JSON 解析前以 callback_secret 对 `X-Geo-Timestamp + "." + 原始请求体字节` 做 HMAC-SHA256，使用标准库恒时比较十六进制 X-Geo-Signature。检查秒级时间戳和时钟偏移（建议 ±5 分钟，联调确认重投行为），核对 X-Geo-Event-Id 与正文可用的 resultId/eventId。验签失败拒绝。事务持久化收件记录和处理任务后才回 2xx，重复投递也回 2xx，库故障返回 5xx。未绑定的早到回调安全暂存，创建对账后重配，不能依据 userId 直接授权。
- 无公网地址或密钥时省略 callbackUrl，仍开启拉取。有回调也运行拉取。每凭据一个租约消费者 GET /result-events/changes，首次 sinceMs 从最早未完成计划前留重叠，后续仅 cursor=nextCursor。since、sinceMs、cursor 三选一，includeResult=true。整页入箱含隔离记录和游标 CAS 同事务提交，失败重读。hasMore=true 立即翻页，否则建议 30 秒后继续，空页保留游标，考虑供应商 5 秒可见延迟。游标失效按持久化水位减重叠重建，按 taskId + 原计划 date 分页核对 /result-events，再查 /result-events/{eventId}。不能用接收时间代替计划日。
- 转换层兼容回调 resultId、查询外层 eventId 和 result 内字段。按凭据、taskId、instructionId（若有）、userId、模型、问题与计划匹配，缺计划信息先查详情。未知或冲突隔离。PROCESSING 或 result=null 不生成空回答，CALLBACK_FAILED 仅表示投递失败。MONITOR_EXCEPTION 读取 reason、errorCode、retryable，MONITOR_RESULT 按下述正文规则处理。状态由已确认执行信息驱动，不模拟进度。
- 锁定事件与执行单元，以返回时间和规范内容摘要判断版本，跨渠道统一字段后去重。较旧版本只留审计，同时间不同内容、缺时间或状态倒退先取详情裁决。事件重试沿用 eventId，较新成功允许覆盖旧失败。每个单元最多一条当前回答。重放只从已验签或经鉴权拉取的版本重新投影，记录操作者、原因及处理器版本，不触发供应商执行。可按死信、批次或事件恢复。
- [详情字段表](https://oem.tobeseen.com.cn/api-docs/results/detail)和[回调字段表](https://oem.tobeseen.com.cn/api-docs/callbacks)以 `conversation.content` 为规范正文，[增量示例](https://oem.tobeseen.com.cn/api-docs/results/changes)却出现 `conversation.answer`。先拆查询 result 外壳或取回调正文，再取首个非空字符串，content 优先，缺失、空白或类型错误才回退 answer。保留原文和命中字段，双值冲突采用 content 并告警核对，规范摘要仅使用选定文本。两者均无效时保留事件与证据，标记待补全、有限次数查详情，仍失败转死信，不写空回答，不丢事件。
- 正常投影将选定正文、references 的 url/title 和可用站点信息转为现有 text/citations，`aiResponse.model = scraperId`，`prompt_results.model_used = prompt_results.platform = 本地平台 ID`（如 doubao-web）。新增 `prompt_results.source_metadata` JSONB 单独保存供应商平台码、channel、mode、executor、method，未返回项留空，禁止拼入 model_used。保持 scraper 和看板口径，answeredToday 对 scraper 不额外拼 model。region 沿用项目位置格式，全国 CN，六位编码另存请求和实际值。使用现有品牌指标逻辑，分析关闭不以空分析冒充零分。evidenceUrl、shareUrl、引用快照分开保存，链接缺失不丢回答。只展示安全协议链接，证据内容按授权短时访问，默认不主动下载。供应商详情自就绪起可查 **7 天**，截图链接有效期另核实。详情 HTTP 410 RESULT_EXPIRED 或增量 EXPIRED 时终止该版本详情重试，记录过期及缺口并正常推进已持久化页的游标。已有成功投影不降级，有本地有效原文则内部重放，否则标记不可恢复并纳入终态结算。保留占用，不自动重新采集，不影响后续计划。

## 4. 结果与结算一致性

1. 给 prompt_results 增加可空 collection_unit_id（非空唯一）、tracking_run_id、provider、monitored_at 和来源版本引用。保留 created_at 为实际写入时间。事务 RPC 内锁单元、比对版本、复用 resultRow 语义插入或更新、关联证据、更新状态、写后处理 outbox。禁止先调现有 handler 插入再补关联。引用统计、缓存、通知按单元和版本去重，修订按差量或重算，不能重复累加。失败及处理中不产生 prompt_results。
2. 当前 tracking-worker 全量启动删除同品牌未完成 tracking_runs，run-settlement 按 brand_id + created_at 下界计数且只查 cloro_pending_tasks。启用前为该品牌全量计划加事务锁，保护活跃新 run，重复启动返回现有 run 或排队。新 run 标明结算版本，先冻结去重后 plannedTasks，再发任何请求。海外 pending 元数据及 API 模型同步写入也必须携带 unit/run，未建账则停止新模式派发。上线前排空同品牌旧 run，避免旧时间窗口混计。
3. 新模式按 run_id 数成功单元和非终态单元，事件、超时扫描及进程恢复均触发持久化结算。数据查询失败不作零。沿用 settleDecision 的 95% 可盖章、最终至少 50% 才盖章、零结果丢弃规则。final 为无待处理项或达到本地截止（建议计划日次日 +08:00 06:00，待业务确认）。截止前先对账，未知项记本地超时，保留后续补拉。CAS 仅一次写 completed_at、result_count 和缓存信号。discard 保留审计并显式结束进行中状态，进度查询需排除已丢弃行。部分成功始终展示实际数字，盖章不代表所有平台成功。
4. 单问题仅更新批次和历史，走现有非全量缓存刷新语义。迟到和重试结果保留原 unit 与计划日，已封账快照不改、不得计入下一轮。看板新模式读取封账时的结果成员和版本快照，历史无关联行继续旧窗口，旧窗口必须排除新模式行。首日渐进展示仍限定当前 run。只有新读写路径均上线后才能开放混合 run。例：六项中四项成功、两项仍在等时不盖章，另两项终态失败后 4/6 可盖章，迟到第五项只更新明细。

## 5. 错误、权限与运营

依据 [错误码](https://oem.tobeseen.com.cn/api-docs/errors) 和 [事件重试](https://oem.tobeseen.com.cn/api-docs/results/retry)。本地单元依次为待提交、已受理待调度、执行中、成功或异常，另有待核对、本地超时、已取消和已过期。批次从单元聚合，部分失败只列失败项。

| 情况 | 动作 |
| --- | --- |
| INVALID_API_KEY、IP_NOT_ALLOWED | 凭据级暂停派发，告警，修复配置后先查能力。 |
| CAPABILITY_NOT_SUPPORTED、REGION_NOT_SUPPORTED、参数错误 | 刷新能力缓存，阻止非法选择，保留用户输入，不降级地区或模式。 |
| QUOTA_INSUFFICIENT、DAILY_SUBTASK_LIMIT_EXCEEDED | 显示余额或当日限制及 limitScope，释放已确定失败的本地预留，不自动顺延或重建。 |
| 429、网络错误、5xx | 同客户跨 Key 合计并发上限 6，除监测任务详情与竞品任务详情外合计 4。建议初始统一并发 2，跨进程共享，协调其他调用方。遵循 Retry-After，读操作指数退避加抖动，建议最多 5 次后死信。写操作先对账。 |
| 用户选择仅失败重试 | 重新鉴权并检查供应商预算。界面明确提示失败重试不加收费用。仅允许已结束、可重试且未成功的事件，POST /result-events/{eventId}/retry，锁事件并唯一约束本地请求号与期次。受理后 PROCESSING，存 retryAttempt/remainingRetries，最多 3 次。EVENT_RETRY_IN_PROGRESS 转查询，RETRY_LIMIT_EXCEEDED 停止。超时不盲发，查详情无法判断时人工核对。未产生事件的失败单独处理，明确取消、过期及未知状态不自动重提。 |

建议配置 TOBESEEN_BASE_URL（固定允许域）、TOBESEEN_API_KEY_REF、TOBESEEN_CALLBACK_SECRET_REF、TOBESEEN_CALLBACK_URL、组织开关及独立派发/消费开关。服务端 Bearer Key 经固定 NAT 出口，生产与测试分别登记主备公网 IP，所有创建、查询及重试节点使用相同已授权出口。回调密钥与 API Key 分离，轮换时保留旧任务查询能力和限时双密钥验签。禁止前端指定回调或读取凭据。共享客户密钥时按任务归属隔离，优先每组织独立 Key。

RLS 对照品牌与 profiles.organization_id，所有读、重试、证据访问逐次查成员权限，写操作另检查现有品牌管理或采集权限。service role 在后台显式约束组织、品牌与任务，原文、游标和密钥引用不向成员直出。日志脱敏，仅留内部关联 ID、供应商 requestId、码、耗时与次数。组织删除或撤权后停止新派发，未决远端任务进入终止核对，按确认的留存规则清理数据。

## 6. 上线门槛与验证

- **首期**交付六平台 WEB FAST、中文问题、全国及获权单城市、单日 DAILY、回调与增量同步、证据链接、失败项重试、批次恢复和精确结算。**二期**开放整点 ONCE、持续 DAILY 编辑与终止、自定义多频次、多城市批量、授权证据归档。APP、DEEP、API_RUNNER、供应商分析和竞品查询不在本期。
- **灰度**先做兼容性迁移、唯一索引、RLS 和双读，再上线消费者与结算，模拟事件回放后放行内部单组织单平台，核对真实余额、结果和结算后扩至六平台，再扩大组织。不得双投付费任务。回滚先关新建和执行重试，保留回调、补拉、旧版读取与新批次结算，逐项核实在途任务。未排空不得回退到会清理新 run 的旧 worker。保留新增表列与历史来源，海外原路继续服务。
- **监控**按客户及平台记录创建成功率、429、待调度年龄、游标最后成功时间、异常码、签名失败、重复率、死信、未关联事件、配额和结算差异。建议连续 5 分钟同步失败、任何跨组织冲突或重复投影立即告警，余额不足下一批时暂停，未归档事件接近 7 天时升级。值班按 requestId 查本地意图、远端任务与事件，再选择补拉或内部重放。
- **无凭据阶段**仅用公开示例构造脱敏 fixtures 和本地模拟服务。单测六项映射、纯英文拒绝、混合中文、地域权限、跨午夜及 ONCE 缺 slots。回调、详情与增量分别构造仅 content、仅 answer、空 content 回退、双值一致、双值冲突及两者无效的 fixtures，断言正文优先级、原文留存、跨渠道去重和死信补全。验证六项 model_used 与 platform 相同，来源元数据独立。覆盖云端套餐读取失败、UTC 与北京时间跨日、切换及回滚并发只向供应商派发一次、410 有无本地原文、错误 endpointRef 和轮换期双密钥。数据库集成覆盖并发重复提交、201 后断网、回调先到、签名与时间窗、同一页断电重放、空游标页、失序、同 ID 重试失败转成功、429、配额、EXPIRED、断点恢复。断言一单元一回答、证据不重复、未成功不计数、跨组织不可读写。运行原 `server/src/lib/run-settlement.test.js`、`server/src/workers/tracking-worker.anakin.test.js` 和两套 callback 测试，新增混合批次、首日、阈值边界、迟到不污染次日及回滚用例。浏览器验证刷新、仅重试失败项、引用抽屉、移动端及键盘恢复。
- **套餐、计费与准入验证** 用 fixtures 验证 Growth 和 Enterprise 在没有 `add_on_slots`、独立商品或价格时，五项都能按套餐额度配置和派发，原有平台与五项额外平台合计分别最多 10 和 11 个，五项不被 `maxPlatforms=5/6` 截断，用户账单无新增项目。验证品牌未启用平台时服务端拒绝，即使套餐含有资格或仍有槽位也不得派发。覆盖额度不足进入等待、Starter 无新增权益、试用继续使用原平台数量和原平台集合。验证文心已购 paid slot、超额等待，以及切换路由后保留订阅项、槽位数量和原续费价格，且文心 paid slot 与五项额外名额不能互换。验证 DeepSeek 历史记录单独不授予权益，Anakin 继续禁用而 ToBeSeen 在套餐及能力校验通过后可派发。失败重试沿用原单元，不占新槽位、不生成用户费用，并覆盖供应商预算不足时禁止出站。
- **真实联调门槛**获得授权后先从登记出口只读查询 capabilities、regions、quota，确认预算后用一个中文问题单平台单轮，核对 taskId、原始签名、列表/详情/增量、真实截图与引用、供应商用量账单、用户账单及看板。再逐平台覆盖六项，受控断开回调验证补拉，获准后验证失败重试的供应商用量、用户账单无新增费用及跨日行为。保存脱敏证据，区分模拟与实测。本设计未执行上述测试或真实联调。

### 上线前需确认

| 责任方 | 待确认内容 |
| --- | --- |
| 用户与运维 | 测试及生产 API Key 的安全注入、组织分配、固定出口与白名单、公网 HTTPS 回调地址、证书、密钥轮换。未提供回调时是否接受纯轮询。 |
| 供应商 | 核对回调、详情、增量实际使用 content 或 answer 的差异与兼容期限，六个平台 WEB FAST 实际权限、指定地域和整点权限、全国默认范围、客户额度和单平台日限、供应商对失败重试的扣点及计费、时段边界、签名重投时间、callback_secret 交付及 Key 轮换后的旧数据可见性。 |
| 用户与供应商 | 默认关闭 analysisEnabled 是否符合需求，截图/分享链接覆盖率、有效期和归档授权，标准 7 天查询期是否有合同差异，本地回答、原文、证据及审计保留期限和删除要求。 |
| 用户与产品 | 确认组织与品牌的平台启用清单、Enterprise 定制合同的平台覆盖项如何与五项额外名额合并，以及上线时间和跨日冲突策略。试用继续沿用原有平台数量和平台集合，不纳入五项额外名额。 |
| 用户与产品 | 单日轮次、防重复采集策略、截止时间、迟到仅入明细、失败重试的运营权限及供应商预算上限。 |

