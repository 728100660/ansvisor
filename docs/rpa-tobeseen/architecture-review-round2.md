# ToBeSeen 采集架构独立审核（第二轮） · architecture.md

2026-12-22 ｜ Item 12 ｜ 独立审核 Worker：Claude Opus 5.5
审核对象：`docs/rpa-tobeseen/architecture.md`（haddock 工作区修订稿，2026-12-22 15:22，140 行）
首轮反馈：`docs/rpa-tobeseen/architecture-review.md`（结论 NEEDS CHANGES，阻塞项 B1–B3）

**结论：PASS**

首轮 3 个阻塞项均已在正文中落到可实施的程度，首轮第 4 节列出的非阻塞项（切换日跨路径防重、`callback_secret` 定位、`RESULT_EXPIRED`、供应商未决项）也均有对应修订。本轮只读核对文档与仓库现有代码，未调用任何 ToBeSeen 接口，未修改业务代码或 `architecture.md`；以下“已核对”只指本地代码与公开文档静态核对，不代表真实联调已完成。残余阻塞：无。真实联调前仍需完成的供应商/产品确认项见第 4 节。

## 1. 审核范围与方法

- 逐条比对首轮 B1–B3 的“必须修改”要求与修订稿正文位置。
- 只读核对修订稿引用的现有代码事实：`server/src/workers/tracking-worker.js`（`runnablePlatforms` 第 64–69 行、`slottedPlatforms` 调用第 396–404 行）、`server/src/config/tracking-slots.json` 与 `tracking-slots.js`、`server/src/lib/anakin-scraper.js:97`（`UNAVAILABLE_PLATFORMS = ['deepseek-web']`）、`server/src/lib/answered-today.js`（UTC 切日、scraper answer key）、`server/src/lib/cloro-result-handler.js:136–156`（`resultRow` 的 `platform: scraperId`、`model_used: aiResponse.model`）、`web/src/config/prompt-options.ts:199–210`、`web/src/config/tracking-slots.ts`、`web/src/lib/guards/plan-row.ts`、`supabase/migrations/00564_tracking_slots.sql`（`waiting_platforms`、`org_platform_slot_usage`、`00562` provider 列）、`web/src/lib/actions/insights-answers.ts:79–91`（按 `model_used` 筛选）。
- 未重复做公开文档抓取；供应商文档中 `conversation.content` 与示例 `answer` 不一致这一事实沿用首轮静态核对记录（首轮第 6 节），本轮只核对修订稿是否按该事实收口。
- 未修改 `docs/rpa-tobeseen/architecture.md`、未修改业务代码；仅新增本文件。

## 2. 首轮阻塞项逐项确认

### B1 · 规范字段改为 `conversation.content`，兼容 `answer`，含 fixtures —— **PASS**

- 位置：修订稿第 97 行（§3“回调与拉取汇合”第 5 条）、第 128 行（§6“无凭据阶段”）。
- 核对结果：
  1. 明确“`results/detail` 字段表和 `callbacks` 字段表以 `conversation.content` 为规范正文”，并写明 `results/changes` 示例出现 `conversation.answer` 的文档差异；保留了问题本身而不是抹平。
  2. 兼容解析规则具体可实施：先拆查询 `result` 外壳或取回调正文 → 取首个非空字符串 → `content` 优先，只有缺失、空白或类型错误才回退 `answer`；保留原文与命中字段；双值冲突采用 `content` 并告警核对；规范摘要只取选定文本。满足首轮“不能因单一字段名缺失就判整条事件无效”的要求。
  3. 两者均无效时不写空回答、不丢事件：保留事件与证据，标记待补全，有限次数查详情，仍失败转死信。
  4. Fixtures 覆盖到位（第 128 行）：回调、详情、增量分别构造仅 `content`、仅 `answer`、空 `content` 回退、双值一致、双值冲突、两者无效六类，并断言正文优先级、原文留存、跨渠道去重和死信补全。
  5. 供应商确认项已列入第 136 行（核对 `content` 或 `answer` 的实际差异与兼容期限）。
- 说明：修订稿把 `answer` 作为无条件回退而非“供应商确认后才启用”，这是更稳妥的防御式解析（与首轮“不得拒绝整条事件”的意图一致），双值冲突告警兜底，不构成阻塞。

### B2 · 套餐/槽位准入次序、计费配额决策、`wenxin-web` 存量、`deepseek-web` 历史与切换防重 —— **PASS**

- 位置：修订稿第 12 行（接入点表 tracking-worker 行）、第 29 行、第 35–42 行（§2“云端准入和两套额度”）、第 56–59 行（§2“切换日与回滚防重”）、第 138 行（上线前需确认）。
- 核对结果：
  1. **分流点先后**：第 12、39 行明确“先执行共同套餐与槽位准入，再按路由执行各自的可用性和地区校验”；顺序为校验组织/品牌/问题/区域/采集权限 → `loadOrgPlanRow` → `runPlan` → `slottedPlatforms(plan, org.add_on_slots)`，并把原 `runnablePlatforms` 里的 slotted 检查与 provider 的 `unavailablePlatforms` 检查拆开。六项均须通过 slotted 检查、不享受 `chatgpt-shopping` 例外，与 `tracking-worker.js:64–69` 的现有语义一致。
  2. **容量与并发**：`maxPrompts` + `allowedScrapers`（缺省标准五项）+ `add_on_slots` 决定内含量；按 `org_platform_slot_usage` 与现有分配顺序核对组织级剩余、锁组织及平台防超配；超额留在 `prompts.waiting_platforms` 派发前复核。与 `00564_tracking_slots.sql` 的现有结构一致。
  3. **计费/配额**：沿用 ansvisor tracking slots（一活跃问题 × 位置 × 平台占一个每日跟踪槽位），与 ToBeSeen 的调度 `slots` 明确区分；供应商点数/日限单独对账；重放、查询、迁移不新增用户槽位或账单；执行重试绑定原单元并需过预算检查。
  4. **`wenxin-web` 存量**：第 41 行明确其已在可售目录（`wenxin_web`，已核对 `tracking-slots.json:16`、`prompt-options.ts:208`），保留已购数量、原计价与订阅标识，切换供应商不重购、不迁移成 `BAIDU` 槽位。其余五项未在槽位商品表（已核对当前 JSON 仅 `wenxin-web` 属于六项），不默认赠送。
  5. **`deepseek-web`**：第 13、41 行明确历史保存及结果不授予权益，保留 `deepseek-web` 在 `UNAVAILABLE_PLATFORMS` 的现有禁用（已核对 `anakin-scraper.js:97`），仅对获准且走 ToBeSeen 的请求独立查能力。
  6. **产品决策不下放实现**：新增五项的套餐内含范围、试用权益、每百槽定价、上线时间、文心存量续费、重试费用承担、跨日冲突策略列在第 138 行；正文第 41 行给出默认处置——“未获产品批准则云端关闭对应项”，“未确认前不自动售卖或向用户加收费用”。
  7. **切换防重**：见第 3 节。
  8. 云端权益读取失败暂停付费派发、不得视作无限额，已写入第 39 行，补上了首轮担心的“读取失败绕过准入”。

### B3 · `model_used` 固定为本地平台 ID，来源元数据另存 —— **PASS**

- 位置：修订稿第 98 行（§3 正常投影）、第 128 行（fixtures 断言）。
- 核对结果：
  1. 明确 `aiResponse.model = scraperId`，`prompt_results.model_used = prompt_results.platform = 本地平台 ID`（如 `doubao-web`），与现有采集型结果口径一致（已核对 `cloro-result-handler.js:140–149` 的 `platform: scraperId`、`model_used: aiResponse.model`）。
  2. 供应商平台码、`channel`、`mode`、`executor`、`method` 存入新增 `prompt_results.source_metadata` JSONB，未返回项留空，禁止拼入 `model_used`；与 `web/src/lib/actions/insights-answers.ts:79–91` 等按 `model_used` 筛选/分组的现有口径保持兼容。
  3. 回归断言已写入第 128 行：“验证六项 model_used 与 platform 相同，来源元数据独立”。
  4. `answeredToday` 对 scraper 不额外拼 `model` 的说明保留，与 `answered-today.js` 现行为一致。

## 3. 其余指定审核点

| 审核点 | 文档位置 | 结论 | 说明 |
| --- | --- | --- | --- |
| 切换日跨路径防重 | 第 51、56–59 行 | 合理 | `collection_day_claims` 唯一键为组织、品牌、prompt_id、本地 platform、规范位置、UTC 权益日，不含 provider/版本/model/批次/触发入口，从根上让新旧路径共享同一占用；与 `answered-today.js` 的 UTC 日、scraper answerKey 对齐。先部署共同占用检查并暂停、排空/登记在途、用 `answeredTodayKeys` 回填当日占用，无法验证则维持暂停；回滚读同一占用表，不把路由变更视为新额度。显式 CN 与旧无定向位置仅在确认同一全国目标时归一，无法确认则隔离核对。cron 建议固定在北京时间 08:00 后避开两个切日边界，并另加“同目标同北京时间单日计划只建一次”的约束。逻辑闭合，可执行。 |
| `RESULT_EXPIRED` | 第 98、128 行 | 合理 | 详情 HTTP 410 `RESULT_EXPIRED` 与增量 `EXPIRED` 统一处理：终止该版本详情重试、记录过期与缺口、正常推进已持久化页游标；已有成功投影不降级，有本地有效原文则内部重放，否则标记不可恢复并纳入终态结算；保留占用、不自动重采。用例覆盖“410 有无本地原文”两条分支。首轮仅建议错误表补列，§3 处理路径已完整，错误表未单列属编辑性小项，不阻塞。 |
| `callback_secret` 定位 | 第 93 行 | 合理 | 明确为服务端生成的不透明路径段 `/callbacks/tobeseen/{endpointRef}`，映射到环境、`credential_id` 和当前及轮换期上一版 `callback_secret`；未知标识直接拒绝，不遍历密钥、不从未验签正文选密钥，路径不含密钥或租户信息；验签后仍核对任务所属凭据和组织。回答了首轮“路径段/查询参数/注册表、如何避免遍历密钥”的问题。 |
| 供应商未决项作为真实联调前置 | 第 3、129、131–139 行 | 基本到位 | 第 3 行声明“未核实账户能力或生产配置，未调用付费接口”；第 136 行把 `content`/`answer` 最终字段、WEB FAST 实际权限、地域/整点权限、额度与日限、重试计费、回调重投时间、`callback_secret` 交付与 Key 轮换可见性列为供应商确认项；第 129 行给出真实联调顺序（先只读查 capabilities/regions/quota，再单平台单轮核对签名与账单，再扩到六平台）并要求区分模拟与实测。属“上线前/联调前确认”，见残余项 R4 的补充建议。 |

## 4. 残余问题（均非阻塞，可随实现/联调补充）

- **R1（编辑）**：§5 错误表未单列 `RESULT_EXPIRED` 行，处理路径只在 §3 第 98 行；可在实施时并入错误表方便值班查阅，不影响通过。
- **R2（文档状态）**：文首仍写“待复审”，本轮结论为 PASS，修订稿可更新为已复审状态并注明“PASS，真实联调未执行”。
- **R3（产品确认）**：首期范围仍写“获权单城市”和“失败项重试”（第 125 行），其中城市级能力取决于供应商授权、重试计费取决于第 138 行用户确认；正文已用“获权”“未授权则禁用预约”“未确认不自动加收费用”约束，不是阻塞，但若供应商不开放城市能力需在排期上降级为全国单层级。
- **R4（真实联调前置清单）**：第 136 行供应商确认项与第 129 行联调步骤已有对应关系，但尚未逐项挂到联调门槛的放行条件上。建议在开跑真实联调前把各项做成勾选清单，逐项标注负责人、确认方式与结果，未确认项对应的平台或能力保持云端关闭（正文第 41 行已给出该默认处置）。
- **R5（运营）**：切换日“无法确认的旧位置先隔离核对”会让少量旧位置用户短暂暂停，需在灰度检查单中预先列出受影响账号与通知口径。
- **R6（信息边界）**：本轮结论与首轮一致，仅基于本地代码静态核对与公开文档记录，真实 `content`/`answer` 字段、回调重投时间窗、截图链接有效期、重试计费、真实扣费均未实测，必须在获授权后由真实联调补证。

## 5. 首轮通过条件对照

| 首轮条件 | 修订稿位置 | 结果 |
| --- | --- | --- |
| 1. 结果正文改为 `conversation.content`，`answer` 仅作待确认兼容别名，补 fixtures（B1） | 第 97、128、136 行 | 满足 |
| 2. 补全六平台套餐/槽位准入、计费、`wenxin-web`/`deepseek-web` 历史与切换策略，明确分流点先后（B2） | 第 12、35–42、56–59、138 行 | 满足 |
| 3. 明确 `model_used` 为本地平台 ID、新增来源元数据字段、兼容现有分析口径（B3） | 第 98、128 行 | 满足 |
| 4. 处理切换日去重、回调密钥定位、`RESULT_EXPIRED` 与供应商待确认问题 | 第 56–59、93、98、136 行 | 满足 |

## 6. 结论

修订后的 `docs/rpa-tobeseen/architecture.md` 已关闭首轮全部阻塞项，**第二轮结论为 PASS**，可按此文档进入后续架构实现。通过不等于可上线：真实联调门槛与第 138 行的产品决策仍是上线前必须完成的确认项。本审核未修改业务代码，未执行测试或真实接口调用。
