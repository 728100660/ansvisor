# ToBeSeen 采集准入实现复审

2026-12-22 · HEAD `02b55668d` 及当前工作区（含未跟踪的 00599、前后端准入模块）。依据 `architecture.md` 第 29、43–48、123、135–136 行和 `architecture-review-round4.md` 的最小验收矩阵。

**NEEDS CHANGES**。标准套餐的分组计数和文心容量隔离在纯函数测试中成立。品牌撤销、恢复、超额分配顺序与手动混合任务仍有缺口。当前实现止于准入和旧路由隔离，不能据此开放新路由或认定重试计费通过。

## 需要修复

### 1. 高 · 失去资格后无法关闭已启用的平台

`supabase/migrations/00599_collection_platform_admission.sql:181–201` 的 `brand_tobeseen_platforms` 过滤掉容量为零的行。`web/src/lib/actions/brand-platform.ts:40–60` 对开启和关闭都要求出现在这份清单内，品牌设置页 `web/src/app/[locale]/(dashboard)/dashboard/settings/brands/[id]/page.tsx` 也只渲染该清单。

例如 Growth 原平台四项加已购文心，取消文心槽位后，原启用行仍占第五项，但设置页不再显示文心，调用专用关闭动作也被拒。换用另一原平台会被数量检查拦住。降级后国产五项的旧启用行同样无法从该卡片撤销。通用单项关闭不做此检查，入口行为不一致。

管理清单应返回仍启用但失去资格的行并标为不可采集，只允许关闭。关闭时按品牌权限及已有记录校验，开启才要求正当权益。问题选择器与 worker 仍只消费 admitted 行。增加取消文心购买、关闭、补入另一原平台及重新购买不自动开启的测试。

### 2. 高 · 恢复时可能产生没有执行目标的活跃问题

`00599_collection_platform_admission.sql:225–249、293–298` 在读取组织开关前用六项判断 restoring，开关关闭后又把文心从 guarded 移除。若问题仅有等待中的文心、无模型，关闭组织开关后恢复，循环不处理文心，末尾也不会把问题放回等待。此时 `web/src/lib/actions/prompt.ts:1231–1272、1458–1464` 已写入 active=true 并清空 waiting_since，批量恢复还会将其计为成功。该问题占用组织位置却没有可运行目标。

按当前路由重验等待项，只有实际恢复了可执行平台或模型才清空等待状态。恢复失败保留原等待时间。覆盖单项、批量、后台恢复及开关切换前后文心有无购买的组合。

### 3. 高 · 超额由写入顺序决定，可能挤掉较早问题

`00599_collection_platform_admission.sql:251–291` 逐行计算其他活跃位置，超额就移走当前行。`web/src/lib/actions/prompt.ts:902–926` 批量逐条保存，恢复使用集合 UPDATE，均没有保证老问题优先。若文心只余一槽，先给较新问题添加再给较早问题添加，后者会等待。此时 `web/src/lib/prompt-capacity.ts:153–201` 只看到已在额度内的活跃项，无法再按 `web/src/lib/prompt-slots.ts:48–70` 的最新问题优先等待规则纠正。

在组织锁内按已有稳定顺序统一分配本批位置，保留已占位置的幂等性，返回实际启用及等待结果。补充逆序批量、并发恢复、重复保存、多地区及降额后的数据库测试。

### 4. 高 · 手动混合采集会跳过国内失败项，继续海外任务

`server/src/workers/tracking-worker.js:438–456、530、604` 和 `server/src/lib/collection-admission.js` 将新路由平台从旧 worker 排除。准入通过仅记 dispatcher unavailable，读失败只记警告，未通过的候选可直接消失。手动请求同时含 ChatGPT 和豆包时即使豆包不可用，后续仍可提交 ChatGPT。开关开启的存量文心也会停止旧路径且没有新派发。架构第 48 行要求手动整批预检失败时零出站。

在开启组织开关之前增加派发就绪门槛。手动任务先对完整候选集预检并返回具体失败原因，cron 逐项记录跳过原因，保持纯海外任务独立。测试分别断言混合手动失败零调用、cron 海外继续、旧文心开关关闭仍可运行及六项不回落。

## 其余核对

| 项目 | 审查结果 |
| --- | --- |
| Growth / Enterprise | `web/src/lib/collection-platforms.ts` 去重并排除 Shopping，原上限 5/6，五个固定 ID 另计。00599 通过品牌平台唯一键限制五项，文心计入原集合。标准 5+5、6+5 的计数通过，6+4 对 Growth 超限。单项和批量动作共用计数，专用开关依赖数据库触发器。未实跑并发或数据库拒绝。 |
| Starter / 试用 | `plan-row.ts`、`runPlan` 与 SQL 对五项要求付费 Growth/Enterprise、active 且非无卡。Starter、两类无卡、标记仍为无卡的 active 和其他 trialing 均无五项。原平台数量与原可选集合需分开验证，品牌层的数量检查本身不校验原 allowedScrapers，不能将品牌保存成功视为可执行。 |
| 文心容量 | Web 在汇总购买量前分配五项，server 与 SQL 单独读 wenxin-web。Growth 基础 250 加 50、文心 1000 的用例中五项各 300。未新增五项商品，未改文心订阅同步或价格。真实续费、折扣及无限制 Enterprise 合同未验证。 |
| 海外路径 | 旧 worker、结算、Anakin 与 Cloro 回调定向测试通过。纯海外过滤未见新增平台条件，混合任务见第 4 项。 |
| 失败重试 | 当前改动未增加用户账单写入，也未实现 ToBeSeen 事件重试。不能证明重试零新增费用。接入后需以同一 unit、槽位及日占用验证重复请求、超时重放、失败转成功时用户账单及付费额度差值均为零，预算不足时供应商调用为零。 |

## 本地验证

- 在 server 运行 `node node_modules/vitest/vitest.mjs run tracking-worker run-settlement callback`，11 个文件、141 项通过。node-cron 有缺少源映射文件的警告。
- 在 web 运行 `node node_modules/vitest/vitest.mjs run tracking-slots prompt-slots prompt-platform-change plan-row plan-engines prompt-writes`，7 个文件、46 项通过。
- `git diff --check` 未报告空白错误，存在 LF/CRLF 提示。未跟踪文件另作静态阅读。当前 PATH 无 psql，未执行迁移、数据库并发、浏览器、供应商或 Stripe 联调。以上复现条件来自代码路径分析，187 项通过不覆盖这些场景。
