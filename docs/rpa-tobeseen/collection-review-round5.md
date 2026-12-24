# 采集闭环第五轮复审 · 2026-12-22

**阻塞。** 四项中三项通过。重启恢复仍把混合计划 1/2 当作 1/1。

| 验收 | 实测 |
| --- | --- |
| 首次投影 PASS | 原文 00600 下单元 succeeded，内存和库游标均为 1，版本、结果各 1 条。 |
| 失败重放 PASS | 注入一次 prompt_results 写入失败，内存游标 0、库游标未写，版本 1、结果 0。重放后游标 1，原版本 UUID 不变，唯一结果引用该版本。 |
| 混合恢复阻塞 | 新 runtime 同库恢复，当前 run 海外成功 1、国内 accepted 1，另有同品牌其他 run 结果 1。首轮恢复已盖章 result_count=1。runtime.js:189–203 只按国内单元数恢复计划。清除测试盖章并显式传 plannedTasks=2 后，首次只计本轮 1 条且等待，国内成功后才盖章 2。需持久化并恢复完整计划。 |
| 开发入口 PASS | development 显式启用 local，导入实际 server.js，拦截 HTTP 监听并执行其回调。观察到首次同步写游标 0，runtime 注册 60 秒周期。 |

**迁移过渡。** 迁移前同一未封账 run 已有 1 条结果和 1 条 Cloro 在途任务。模拟回调沿用空 tracking_run_id 并清除 pending 后，等待结束，但两条结果均未计入，run 被丢弃，结果仍在。切换前需排空旧 run，或为未结算旧轮次保留兼容计数。已封账历史不参与本次恢复，无需为此全量回填。

本机仓库根目录可复跑以下 PowerShell。脚本仅在临时目录，单连接 PGlite 最小父表、实际 runtime 与结算函数、本地 Supabase 适配器，模拟海外写入和清理，未连真实 API、启动监听端口或部署。

```powershell
$node="$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe"
$env:PGTEST=(Get-Item "$env:TEMP/ansvisor-admission*/node_modules/@electric-sql/pglite").FullName
foreach ($m in 'normal','retry','mix','entry') { & $node "$env:TEMP/haddock-rpa-review5.cjs" $m }
```
