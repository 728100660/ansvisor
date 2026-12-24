# ToBeSeen 采集链路审查

2026-12-22 · 对照 architecture.md 第 2–6 节。**阻塞合并。** 当前仅能在单进程服务测试里手动注入结果。默认关闭也会影响服务启动。以下均为本地检查，未调用供应商、部署或产生真实费用。

## 优先修复

1. **启动和迁移均有阻塞。** server.js:32 静态加载 tobeseen-callback.js:2，后者从 rpa.js 导入未导出的 collectionService。Node 单独 import 回调模块即报 `does not provide an export named 'collectionService'`。应直接复用 runtime.js。00600 文件头为 EF BB BF，PGlite 直接执行 UTF-8 原文在首字符报语法错误。仅在内存 trimStart 后建表成功。去掉 BOM，并将原文执行加入迁移测试。未验证其他迁移执行器是否自动剥离 BOM。
2. **同一意图可重复派发。** collection-service.js:198–225、329–332 在 await createTask 之后才完成 ready 行。对同一单平台批次串行 dispatchBatch 两次仅一次调用，并发 Promise.all 两次得到两次调用、两个模拟 taskId，后一次覆盖本地绑定。模拟器未按 instructionId 和冻结报文重放原任务。retryFailed 同样先请求后改状态。需原子领取、租约恢复、指令对账、限次重试和预算预留，分别断言调用数和远端任务数。当前结果不能推断真实供应商重复收费。
3. **五个平台派不出，文心可能双派。** collection-admission.js:32–59 对五个内含平台即使准入成功仍返回 dispatcher unavailable。tracking-worker.js:390–412、520–547 手动请求整批抛错，cron 过滤全部五项。文心不在该预检集合，却在六平台派发集合，未检查 wenxinBlockReason、组织开关或已购槽位。全局 local 开启时可越过文心限制，符合旧路由时还会同时走旧采集。显式 CN 被地区过滤器丢弃，六位数字未验能力或权限。先落实单一路由决策、切换日共用日账和地区规范化，再开放开关。
4. **组织边界未闭合。** server.js:956 有登录和订阅中间件，但 /api/rpa 的创建、查询、重试优先信任 body/query 的 organizationId，未由品牌和问题归属解析权限，sync 操作全局游标。runtime 未注入 admit。00600 开启 RLS，但各单列外键不能保证品牌、批次、单元、任务属于同组织，成员 SELECT 仅对照行上的组织。应由服务端绑定组织和品牌权限，限制同步入口，增加复合归属约束。事件版本和证据有 SELECT grant 却无成员策略，应明确受控读取方式。
5. **异步任务不参与 run 结算。** tracking-worker.js:436–442 仍清理未完成 run，520–565 先派发再只统计旧路径，1242–1248 将旧 totalTasks 交给 settleTrackingRun。国内异常只记日志。服务未保存 prompt/run 关联，结果仅写 Map，批次任一成功且全部终态即 completed。混合 run 可提前盖章或丢弃。缺少品牌锁、派发前冻结全量单元、统一结果投影、按 run 统计与 95%/终局 50% 判定、截止对账、CAS 封账、迟到版本快照和缓存刷新。

## 尚未实现的链路

- **持久化与成本**　00600 未接运行时。默认内存 ID 带前缀，不能直接写 UUID 列。批次、意图和 outbox 无同事务提交，重启丢失，跨进程不共享。模拟预算默认无限，仅按 calls 数检查，worker 拆成单项后没有整批预留。未接能力、余额、逐平台额度或分布式锁。请求摘要遗漏 promptId，日键用上海日期且接受外部 planDate，实际报文仍用上海当天，未分开 UTC 权益日。无 promptId 时内存按问题文本区分，SQL 日索引将空 prompt 统一为零 UUID，同品牌平台地区同日不同问题也会冲突。
- **回调和补拉**　已有 raw body 限长、时间窗和恒时比较，但路由先解析 JSON，再转字符串验签。缺少凭据映射与轮换、任务与计划交叉匹配、早到暂存、持久化后确认。未知任务被忽略仍返回 200。未发送 taskId 时，findTaskByRemoteId(undefined) 可能匹配首个未绑定任务。sync 只读一页，缺少租约、游标事务、重叠补拉和详情核对。没有自动调度 dispatchReady、sync 或 emitResult，受理后不会自行完成。
- **事件和结果**　同一 eventId 成功后输入更早的 FAILED，本地实测批次变 failed，结果 Map 仍有一条。事件原地覆盖，无版本仲裁或证据历史。创建失败无事件时 retryFailed 直接跳过，awaiting_detail 无后续消费者。缺少最终写入 prompt_results、分析与证据链。

## 本地验证与注释

- 复用本机 @electric-sql/pglite，最小 UUID 父表、profiles、auth.uid() 和角色环境。去 BOM 后相同空 prompt、空地区、不同 slot_key 再插入报 23505，命中 collection_units_daily_target_uidx。未执行完整迁移栈或双会话并发。
- server 下 Vitest 定向运行 collection-service.test.js、tracking-worker.test.js、tracking-worker.anakin.test.js，3 文件 71 项通过。旧测试明确期望 dispatcher unavailable 和文心走旧路由。另用 Node 直接加载回调、并发重放与乱序事件验证上述问题。现有测试未证明 HTTP 到数据库再到结算的闭环。
- 对照 git diff，tracking-worker 的模型权限、付费槽位与 Shopping 注释均随逻辑前移保留，仅原 3b 编号移除。server.js 未删注释。准入模块中等待 dispatcher 的说明与新增六平台派发分支不一致。
