# Item 12 集成交付记录

本文件记录前轮固定基线。当前 `e56301ba9` 上游集成及迁移 `00703/00704` 见 [12 月 25 日记录](integration-current-2026-12-25.md)。

## 提交与基线

本轮在独立工作树 `item12-integration` 的 `pxz/item12-integration` 分支集成。原 `haddock` 分支的 `9c4c50b0a` 和 `2bc6978a2` 保留，原 `.env` 留在原工作树。旧补丁 `TEMP/item12-integration-wip.patch` 已通过独立 Git index 核验适用于 `c7b13cbb0f028fbbb98df03953381e52b3e83e22`，随后恢复并形成合并提交 `e8578a3e8`。

最新上游基线是 `77dec688e096c3294120a352b8ec239904848a11`，通过 `5ca991c07` 集成。目标继续为 `origin/main`。主仓库本地 `main` 与其已有 `web/src/lib/actions/account.ts` 改动保留在原工作树。

- `a9810b0b6` 适配每日轮次与 catch-up 的 worker 入口。
- `280acfd0c` 适配每日多轮、每周权重和满额已有分配。
- `0ba57e020` 补齐组合回归、冷恢复分页、标准 CN 区域归一化和批量恢复兼容。

最初人工冲突处理涉及 `server/.env.example`、`server/src/server.js`、`server/src/workers/tracking-worker.js`、`supabase/schema.sql`，以及 Web 的提示词 defaults/topics/page、dashboard layout、prompt action/test、plan-row 和 prompt-writes。集成保留上游频率、轮次、槽位、补采与平台确认流程，国内额外准入复用现有业务入口。最新 focus-mode 上游提交自动合并到 prompts page 和消息文件。

## 迁移

本轮两份尚未应用的迁移已重编号，当前上游最后编号为 `00693`。

| 原编号 | 当前编号 | 内容 |
| --- | --- | --- |
| `00599_collection_platform_admission.sql` | `00694_collection_platform_admission.sql` | 国内平台及文心准入和稳定槽位分配 |
| `00600_tobeseen_collection.sql` | `00695_tobeseen_collection.sql` | 采集账本、结果来源、完整运行计划和失败缺口接线 |

活跃脚本、测试和恢复说明使用当前编号。较早审查和验收文档中的原编号表示当时执行的文件，按本表追溯。`supabase/schema.sql` 由 578 份迁移重新生成。本轮只执行本地 PGlite，生产数据库迁移待另行授权。

`00694` 复用上游 `00659` 的每周资格和除数，每日按位置乘轮次计数，每周按五分之一计数。修改轮次、频率、区域及恢复操作均进入分配器。已有活跃分配可在用量等于上限时采集，超额分配进入等待，国内品牌和组织准入继续生效。

`00695` 使用 UTC `slot_day` 和 `ordinal` 区分调度轮次，供应商 DAILY 日期保持北京时间。恢复旧快照时采用原计划日及第零轮。失败单元在同一事务中调用上游 `record_tracking_miss`，由既有 `claim_tracking_retries` 和 retry pass 取回，原事件 retry 保留任务、单元和槽位。重复保存失败快照不会再次排入重试。冷恢复分页读取账本，并分块查询结果，覆盖超过 Supabase 默认 1000 行的情况。

## 本地验证

环境为 Windows PowerShell、Node 24.22.3、已有 Vitest 3.2.6 服务端与 3.2.7 Web、PGlite 0.6.3。复用原工作树依赖。日志保留在本机 TEMP，未纳入 Git。

- 服务端 adapter、registry、Local、RPA 实际 router、角色授权、tracking worker 和 settlement 的定向组合 202 项通过。
- 国内第二轮在到期后运行，满额已有分配仍可运行。失败后的 catch-up 复用原 batch，周频遵循上游执行日，其他组织的单元不参与当前组织轮次判定。
- 完整计划写入返回错误或零行时，国内和海外均为零出站。PGlite 混合运行在 1/2 结果时等待，2/2 时只结算一次，历史未标记数据保留。
- PGlite 的 `normal`、`retry`、`mix`、`durable` 和 `catchup` 场景验证实际迁移及 runtime。`catchup` 通过实际 `00692` 记录/领取函数与 retry pass 产生原任务重试，Local provider 记录一次 create 和一次 retry。
- Web 的提示词保存、批量恢复、每日多轮、周频、平台槽位和静态导入检查 109 项通过。demo coverage 和 demo 写保护 38 项通过。

Web 原默认约 4GB heap 耗尽后，按本机约 30GB 物理内存，以单进程 6144MB heap 完成全量类型检查。修复了本轮合并遗漏的 `activeColumns` 引用。集成树与独立的未修改 `c7b13cbb0f` 上游工作树使用相同依赖，均得到 21 条诊断，忽略行号后逐条一致。包括缺少 Playwright、ICU parser、jszip、ajv、yaml，以及既有 Supabase 泛型和 Stripe 类型错误。本轮错误已清除，整仓类型检查仍需修复这些环境和基线问题。

`write-roles.test.js` 的 OPEN 清单校验在两个工作树均有同一项失败。实际 costly-roles、run-roles 与 RPA 路由授权测试通过。Web 页面、品牌设置、撤销和 Help 定向检查共 246 项，243 项通过、3 项失败。未修改上游复跑 prompts page 与 Help 的 157 项得到相同三项失败，涉及 Help frontmatter 格式、Help 标题唯一性和 stage menu separator。改动文件 ESLint 剩余 16 条 React hooks 诊断，与上游对应三个文件的规则和消息一致。本轮 hook 参数重赋值已改为局部常量，定向 lint 通过。

服务端 240 项组合回归包含上述 202 项与 38 项 demo 检查，全部通过。Web 109 项重跑通过。准入、drain 和五个 PGlite 场景在最终 SQL 上全部重跑通过。改动文件 Prettier、服务端 ESLint、版本一致性、迁移前缀唯一性通过。提交前 `git diff --check` 检查当时未提交差异通过，相对上游 `77dec688e` 的完整检查另见以下补记。

## 可复制检查

从集成仓库根目录启动，使用已有本地依赖。

```powershell
$node = 'C:/Users/pxz/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe'
$env:PGTEST = 'C:/Temp/ansvisor-pglite/node_modules/@electric-sql/pglite'
& $node supabase/tests/collection-platform-admission.mjs C:/Temp/ansvisor-pglite
& $node supabase/tests/tobeseen-run-drain-check.mjs
foreach ($scenario in 'normal','retry','mix','durable','catchup') {
  & $node supabase/tests/collection-run-recovery.cjs $scenario
}
Push-Location server
& $node node_modules/vitest/vitest.mjs run src/lib/tobeseen src/routes/rpa.test.js src/routes/costly-roles.test.js src/routes/run-roles.test.js src/lib/run-settlement.test.js src/workers/tracking-worker.test.js src/workers/tracking-worker.answered-today.test.js src/workers/tracking-worker.first-run.test.js src/workers/tracking-worker.polling.test.js src/workers/tracking-worker.track-now.test.js src/workers/tracking-worker.anakin.test.js src/workers/tracking-worker.slot.test.js src/workers/tracking-worker.sending-progress.test.js
& $node node_modules/vitest/vitest.mjs run src/lib/demo/coverage.test.js src/middleware/demo-brand.test.js
Pop-Location
Push-Location web
& $node node_modules/vitest/vitest.mjs run 'src/app/[locale]/(dashboard)/dashboard/prompts/page.test.tsx' 'src/app/[locale]/(dashboard)/dashboard/settings/brands/[id]/page.test.tsx' src/lib/chat/undo.test.ts src/lib/help/validate.test.ts
& $node node_modules/vitest/vitest.mjs run src/lib/actions/prompt.test.ts src/lib/actions/prompt-bulk-resume.test.ts src/lib/actions/prompt-daily-runs.test.ts src/lib/actions/prompt-frequency.test.ts src/lib/prompt-slots.test.ts src/lib/guards/plan-row.test.ts src/config/tracking-slots.test.ts src/lib/prompts/table-focus.test.ts
& $node --max-old-space-size=6144 node_modules/typescript/bin/tsc --noEmit --incremental false
Pop-Location
```

## 验收与交付边界

### 12 月 25 日独立复核后补记

独立功能复核通过后，清理两份架构文档和迁移末尾的多余空行，重新运行 schema 生成器。完整 `git diff --check 77dec688e` 检查通过，生成结果保持与 578 份迁移一致。

Astra 在北京时间跨日且 UTC 尚未跨日时复现 `catchup` 脚本失败。测试未提供 tracking day，误用了供应商北京时间计划日。现从测试数据库查询 UTC 日期并作为 `createBatch` 第二参数传入，和生产 worker 的 `runNow.toISOString().slice(0, 10)` 调度日期保持一致。原 `fee43dbff` 的 catch-up 通过记录有执行时间限制。修复后在北京时间 2026-12-25 00:10、UTC 2026-12-24 16:10 的跨日窗口重新通过五个恢复场景。数据库 UTC 日期版本另以原文档命令重跑 catchup，通过一次 create 加一次 retry。日志为 `item12-pglite-<scenario>-utc.log` 和 `item12-pglite-catchup-db-utc.log`。

按审查方提供的完整 12 文件 Web 命令，集成树得到 355 项中 352 项通过、3 项失败。相同依赖和命令在固定上游 `77dec688e` 得到 342 项中 338 项通过、4 项失败，三个共同失败为 Help 的格式、标题唯一性和 prompts stage separator。上游另有 plan-row 静态导入检查失败，组合运行该项耗时 42982 ms。单项重跑为两项中一项失败，失败项耗时 59553 ms、整文件 61597 ms，两次 JSON 仅返回 `STACK_TRACE_ERROR`，根因未归因。集成树该项通过。两边测试总数不同来自本轮新增定向用例。JSON 证据为 `item12-web-compare-integration.json`、`item12-web-compare-upstream-77.json` 和 `item12-upstream-77-plan-row.json`。此前审查方的第四项失败完整名称未保留，本机当前集成复跑只出现上述三个断言失败。

最终结果保存在本机 TEMP 下的 `item12-server-final-combined.json`、`item12-web-final-combined.json`、`item12-web-pages.log`、`item12-pages-upstream.json`、`item12-web-lint-all-final.json`、`item12-web-lint-upstream*.json`、`item12-web-tsc-final-6gb.log` 和 `item12-web-tsc-upstream-6gb.log`。数据库日志为 `item12-admission-final.log`、`item12-drain-final.log` 和 `item12-pglite-<scenario>-final.log`。

既有独立验收已真实创建一条豆包任务，完成并返回正文和 15 条引用，用量为 1 单位及 150 供应商积分，详见 `local-acceptance.md`。本轮集成全部使用本地模拟 HTTP、Local provider 或 PGlite。

真实 HTTPS 回调验收按用户决定暂缓。真实 Supabase、正式 HTTP 端到端、跨实例并发及供应商重试真实扣点仍待验收。五项内含国内平台继续复用既有套餐，本轮未加入新的商品、价格或用户收费调用。

GitHub CLI 当前返回 `You are not logged into any GitHub hosts. To log in, run: gh auth login`。实际程序位于 `C:/Users/pxz/AppData/Local/Temp/item12-gh/bin/gh.exe`。Item 13 处理登录，恢复后按项目 PR 流程检查状态、必需检查及保护规则，完成已授权的代码合并。部署和生产迁移分别需要授权。
