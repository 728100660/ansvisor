# 采集链路复审 · 2026-12-22

**仍阻塞。** 复用上轮 PGlite 最小父表和角色，直接执行 00600 原文。加载实际 runtime.js 和回调路由，禁用网络，以本地适配器将快照 RPC 和事件写入转到 PGlite。重启用同库新 runtime 实例模拟。未跑完整迁移栈、真实供应商或部署。

## 上轮已关闭或部分关闭

- 00600 原文执行通过，回调模块成功导入。UUID 快照可写入批次、单元、任务及 outbox。相同批次并发派发两次仅一次模拟调用。内存旧事件回退用例通过。上轮三组 Vitest 共 74 项通过。
- 五平台不再固定报 dispatcher unavailable，文心切换时排除旧路径。HTTP 组织号改取登录用户，sync 限服务角色，云端 runtime 增加品牌组织与准入检查。仍需验证满槽时正常在用问题的执行，预检和 runtime 均以 used >= limit 拒绝。

## 实测阻塞

1. **补拉丢事件。** 模拟 emitResult 后首次 sync 报 23503，命中 rpa_events_task_ref_fkey。collection-service.js:330–340 合并事件时远端 taskId 覆盖内部任务 UUID，runtime.js 将其写入 task_ref。失败前已在内存记为重复，第二次 sync 返回 processed=1、cursor=1，数据库事件仍为 0，批次仍 processing。
2. **重启重派。** 新实例查询原批次返回 404。重放相同请求两次均报批次组织请求号唯一冲突 23505，但新实例的 provider 已额外创建一次任务。首次落库失败残留内存批次，第二次命中缓存后仍能派发。未从库恢复或领取，进程锁无法覆盖多实例。
3. **组织归属不完整。** 本地非云 runtime 用另一组织和原品牌创建批次，数据库接受。云端有品牌校验，但未核实问题与品牌归属，SQL 触发器也未约束批次与品牌。登录中间件直接传 Auth user，缺少组织声明时路由无 profiles 回查。

## 首期仍缺

- worker 传入 promptId、runId 后实查单元两列均为空。国内派发未计入 plannedTasks，成功结果仅投影到 Map，未写 prompt_results，快照却引用结果外键。缺少混合 run 持久化结算、超时对账和迟到快照。
- 未发现自动派发、模拟出结果或定时补拉消费者。sync 只处理一页，早到事件仅存内存。SQL 的 outbox 领取、预算预留和同步租约未接 runtime，缺游标与整页事件原子提交、重启恢复及跨路径 UTC 日防重。
- 全局 git diff --check 另报 server/src/routes/index.js:83 文件末尾多一个空行。仅记录，未改业务代码。
