# 采集闭环第四轮复审 · 2026-12-22

**阻塞。** 原文 00600、合法批次与首次快照失败零出站通过。结果投影、重放与混合结算仍失败。

| 验收项 | 本地复现 |
| --- | --- |
| 合法批次与失败回滚 | 连续两次注入快照 RPC 失败，每次再运行 dispatchReady，模拟调用、缓存批次和 outbox 均为 0。恢复后同请求正常派发一次，单元 accepted，run_id 已写入。上轮 42703 已关闭。 |
| 首次投影 | 无故障注入时 sync 报 42P10。runtime.js:134 使用 ON CONFLICT (collection_unit_id)，00600:13–14 只有带非空条件的部分唯一索引，无法匹配。独立 SQL 同样失败。应改为该列普通唯一索引，或用包含相同谓词的 SQL。 |
| 原事件重放 | 注入 prompt_results 写入失败后已有 1 个版本、0 个结果，内存游标 0、数据库尚无游标。重放报 23503，仍为 1 版本、0 结果，游标未前移。runtime.js:91–100 按自然键 upsert 时仍提交新 UUID，更新已被 rpa_events_current_version_fk 引用的主键。应保留原版本 ID。 |
| 重启恢复 | 同库新 runtime 启动实际生命周期，恢复 processing 批次，新增派发 0。一个海外成功、一个国内 accepted 时即盖章 result_count=1。runtime.js:166–181 仅用国内单元数重建计划，把 1/2 算成 1/1。 |
| 按 run 隔离 | 重置封账后另插一条同品牌、不同 tracking_run_id 的窗口内结果。实际 settleTrackingRun 传入计划数 2，国内仍 accepted 却盖章计 2。run-settlement.js:53–59 仍按品牌与时间下界计数。 |

开发周期仍未接通，server.js:1002 在 development 返回，跳过 1012 的启动调用。验证使用单连接 PGlite 最小父表、原文迁移和本地 Supabase 适配器，冲突更新覆盖提交列。手动注入模拟事件，直接运行生命周期首轮及结算函数。未启动完整服务器、真实 PostgREST 或多进程，未调用真实 API 或修改业务代码。
