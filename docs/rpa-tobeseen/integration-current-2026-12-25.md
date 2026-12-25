# Item 12 当前上游集成记录

## 固定基线与保留成果

2026-12-25 重新 fetch 后，上游为 `e56301ba9987f7efe14e02840090cf929cddbca0`。原已审查提交 `fdc621803c411ba89d635177409b2632d726f075` 与 `pxz/item12-integration` 分支保留。当前集成分支为 `pxz/item12-integration-current`，由该提交创建，先以 `013a5054d` 重编号，再以 `74be07245` 合并当前上游。原工作树、用户改动和本地环境配置均保留。

唯一需要手工解决的合并冲突为 `supabase/schema.sql`，通过 `bash supabase/build-schema.sh` 从 587 份迁移重新生成。其余重叠文件自动合并，覆盖服务端路由挂载、启动生命周期、demo 防护、Web prompts page、dashboard layout、消息和生成类型。随后只对重叠改动文件执行项目 Prettier。

## 迁移与调用兼容

| 初始编号 | 前轮审查编号 | 当前编号 |
| --- | --- | --- |
| `00599_collection_platform_admission.sql` | `00694_collection_platform_admission.sql` | `00703_collection_platform_admission.sql` |
| `00600_tobeseen_collection.sql` | `00695_tobeseen_collection.sql` | `00704_tobeseen_collection.sql` |

上游 `00694_bing_webmaster.sql` 至 `00702_shopify_flow_drops.sql` 全部保留。本轮三个 SQL 测试脚本和运行恢复文档已使用 `00703/00704`。旧审查记录中的编号按上表追溯。新增的九份上游迁移涉及 Bing、CMS、YouTube、Shopify 和 bot connection，其 SQL 未改写本轮跟踪轮次、补采或槽位分配函数。本轮 PGlite 运行相关迁移及最小依赖 schema，完整托管 Supabase 升级尚待验收。

从前轮基线 `77dec688e` 到当前 `e56301ba9`，`tracking-worker.js`、`tracking-catch-up.js`、`run-settlement.js`、Web prompt action、prompt-slots 和 prompt-writes 未改变。现有集成继续使用 UTC tracking day 与 ordinal，供应商 DAILY 日期保持北京时间。失败单元经持久化 trigger 接入既有 retry pass，重试原事件。每日位置乘轮次、每周五分之一权重及国内额外准入继续由现有分配器和业务入口处理。现有用户套餐计费入口沿用既有规则。

## 验证与证据

使用 Windows PowerShell、Node 24.22.3、原有 server/web 依赖和 PGlite 0.6.3。全部供应商交互由 mock HTTP 或 Local provider 完成。日志位于本机 TEMP。

- SQL 准入、drain 与 `normal/retry/mix/durable/catchup` 五场景通过。覆盖每日多轮和每周权重、混合结算、原任务补采、持久化失败零出站、冷恢复和隔离。日志为 `item12-current-admission.log`、`item12-current-drain.log` 和 `item12-current-<scenario>.log`。
- 服务端 adapter、registry、实际 RPA router、角色、worker、settlement、demo 共 245 项通过。最终重跑通过 Node `spawnSync` 保留原始退出状态，status 为 0，JSON 为 `item12-current-server-final.json`，日志为 `item12-current-server-final.log`。前次 PowerShell 捕获到 node-cron 缺失 sourcemap 警告，其 JSON 的 success 同样为 true，失败测试数为零。
- Web 完整 12 文件命令共 355 项，351 通过、4 失败。固定上游 `e56301ba9` 隔离工作树使用相同命令和依赖，342 项中 338 通过、4 失败。四个共同失败为 plan-row 导入扫描的 `STACK_TRACE_ERROR`、Help 格式、Help 标题唯一性和 prompts stage separator。证据为 `item12-current-web.json`、`item12-current-web-baseline.json` 及同名日志。plan-row 根因未归因。
- Web 类型检查以单进程 6144MB heap 完成，两边均退出 2，各有 21 条诊断，归一化行号后逐项相同。缺少 Playwright、ICU parser、jszip、ajv、yaml，以及既有 Supabase 和 Stripe 类型错误，保留在 `item12-current-web-tsc.log` 和 `item12-current-web-tsc-baseline.log`。最初并行两个编译器时物理空闲内存降至约 400MB，已停止第二个任务进程并顺序完成检查。
- 当前改动文件 Prettier 和服务端 ESLint 通过，Web ESLint 有 16 条诊断，固定上游相同三个文件亦有 16 条，规则与首行诊断逐项相同。详细消息包含不同文件位置，保留各自 JSON。证据为 `item12-current-web-lint.json` 与 `item12-current-web-lint-baseline.json`。版本一致性、迁移前缀唯一性及 `git diff --check origin/main` 通过。

### 可复制命令

从当前集成根目录执行以下命令。在独立上游工作树执行相同 Web 命令时，将报告文件名中的 `web` 改为 `web-baseline`。

```powershell
$node = 'C:/Users/pxz/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe'
$env:PGTEST = 'C:/Temp/ansvisor-pglite/node_modules/@electric-sql/pglite'
& $node supabase/tests/collection-platform-admission.mjs C:/Temp/ansvisor-pglite
& $node supabase/tests/tobeseen-run-drain-check.mjs
foreach ($scenario in 'normal','retry','mix','durable','catchup') {
  & $node supabase/tests/collection-run-recovery.cjs $scenario
}
Push-Location server
& $node node_modules/vitest/vitest.mjs run src/lib/tobeseen src/routes/rpa.test.js src/routes/costly-roles.test.js src/routes/run-roles.test.js src/lib/run-settlement.test.js src/workers/tracking-worker.test.js src/workers/tracking-worker.answered-today.test.js src/workers/tracking-worker.first-run.test.js src/workers/tracking-worker.polling.test.js src/workers/tracking-worker.track-now.test.js src/workers/tracking-worker.anakin.test.js src/workers/tracking-worker.slot.test.js src/workers/tracking-worker.sending-progress.test.js src/lib/demo/coverage.test.js src/middleware/demo-brand.test.js --reporter=json --outputFile="$env:TEMP/item12-current-server.json"
Pop-Location
Push-Location web
& $node node_modules/vitest/vitest.mjs run 'src/app/[locale]/(dashboard)/dashboard/prompts/page.test.tsx' 'src/app/[locale]/(dashboard)/dashboard/settings/brands/[id]/page.test.tsx' src/lib/chat/undo.test.ts src/lib/help/validate.test.ts src/lib/actions/prompt.test.ts src/lib/actions/prompt-bulk-resume.test.ts src/lib/actions/prompt-daily-runs.test.ts src/lib/actions/prompt-frequency.test.ts src/lib/prompt-slots.test.ts src/lib/guards/plan-row.test.ts src/config/tracking-slots.test.ts src/lib/prompts/table-focus.test.ts --reporter=json --outputFile="$env:TEMP/item12-current-web.json"
& $node --max-old-space-size=6144 node_modules/typescript/bin/tsc --noEmit --incremental false
Pop-Location
```

## 独立复核后的品牌读取修正

Astra 对 234a6145c 的隔离复核发现，00704 的五张客户端可读表仅限制组织，同组织的 Selected brands 用户能读取未授权品牌。新增 00705_collection_brand_access.sql 保留既有迁移历史，并替换五条 SELECT policy。batch 和 unit 同时要求组织一致和 00672 的 user_brand_ids 授权。event 通过 task_ref 关联可见 unit，version 和 evidence 逐级继承可见父记录。无关联 unit 的事件及答案仅服务端可读。schema.sql 已从 588 份迁移重新生成，00703/00704 原编号保留，00705 也必须纳入交付迁移。

新增 supabase/tests/collection-brand-access.mjs，以真实 00672 helper、authenticated 角色和受 RLS 限制的 profiles 表执行。同组织 A/B 两品牌各有批次、单元、事件、原始答案版本和证据，用户仅获 A 时只能读取 A，通过 B 的显式 ID 查询同样返回零行。另一位仅获 B 的用户可读 B。测试还覆盖团队增授和撤销、admin、All brands、demo、跨组织、撤销全部授权，以及 service_role 恢复读取。临时在内存中省略 00705 时，相同断言复现 A 用户可见两个批次、期望一个，证据为 TEMP/item12-brand-before.log。

品牌授权静态扫描器增加了对 event 与可见 unit 的精确 task_ref/organization_id 关联识别，并将三个子表加入必达品牌的正向断言。首次扩展运行 288/290，一项为该关系未识别，另一项为扫描测试的 STACK_TRACE_ERROR，后者根因未归因。修正后独立三文件 45/45 通过，整组扩展服务端最终 290/290 通过，真实子进程退出 0。JSON 和日志为 TEMP/item12-brand-server.json、TEMP/item12-brand-server.log。新增 RLS、admission、drain 和 normal/retry/mix/durable/catchup 八次 SQL 执行均退出 0，日志为 TEMP/item12-brand-<场景>.log。此轮修改限于 SQL、测试和文档，前述 Web 基线对照证据沿用。

从集成根目录执行新增回归与扩展权限检查，其他 SQL 和服务端命令沿用上节。完整扩展服务端命令是在上节原服务端命令的文件列表追加下列三个品牌授权测试。

~~~powershell
$node = 'C:/Users/pxz/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe'
$env:PGTEST = 'C:/Temp/ansvisor-pglite/node_modules/@electric-sql/pglite'
& $node supabase/tests/collection-brand-access.mjs C:/Temp/ansvisor-pglite
Push-Location server
& $node node_modules/vitest/vitest.mjs run src/lib/brand-access-policies.test.js src/lib/brand-access-schema.test.js src/lib/brand-access-team.test.js --reporter=verbose
Pop-Location
& 'C:/Users/pxz/software/Git/bin/bash.exe' supabase/build-schema.sh
git diff --check e56301ba9987f7efe14e02840090cf929cddbca0
~~~

## 交付限制

本轮按授权仅推进本地集成与审查。此前远端推送原始错误为 `Permission to ansvisor/ansvisor.git denied to 728100660`，GitHub CLI 要求 `gh auth login`。恢复条件为有效账号获得仓库写权限，并完成现有 `C:/Users/pxz/AppData/Local/Temp/item12-gh/bin/gh.exe` 登录。后续 PR 与合并仍需项目检查及保护规则。

既有真实验收只有一条已完成豆包任务，见 `local-acceptance.md`。真实 HTTPS 回调按用户决定暂缓。真实 Supabase、正式 HTTP 端到端、多实例并发和供应商重试真实扣点仍待验证。部署和生产迁移需另行授权。
