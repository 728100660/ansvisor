# 本地验收记录

前序本地模拟记录日期为 2026-12-22。本文件另含 2026-12-24 明确授权的一条真实 TBS 任务记录。业务代码未修改，未使用生产应用或部署。

## 真实 TBS 单任务验收（2026-12-24）

按单任务授权，使用独立 Node 进程安全加载 `server/.env`，走仓库 `ToBeSeenApiProvider` 和 `CollectionService`，没有启动持久服务或使用 Supabase。使用单个 `doubao-web` Web RPA/FAST 单元；提示词为“请简洁介绍冬至节气的由来和常见习俗，并提供可核验的公开资料引用。”只执行一次创建 POST，轮询同一 task 到终态，无重试。

- 账号预检支持 DOUBAO 的 RPA/WEB/FAST。采集前 quota 为 LIMITED，可用点数 911750，DOUBAO 本日 used 0、remaining 200000。
- 创建被接受并最终完成，供应商状态 `COMPLETED`，本地采集单元 `succeeded`。脱敏 instructionId 为 `296788…54cb`，供应商任务 ID 为 `gmt_01…742p`。进程护栏确认创建 POST 总数为 1。
- 实际答案说明冬至由来、北方饺子/南方汤圆及数九等习俗，返回 15 条引用记录。代表性引用包括中国非遗网 `https://www.ihchina.cn/art/detail/id/26365.html`、中国气象局 `https://www.cma.gov.cn/ztbd/2025zt/24jq/dongzhi/index.html`、新华网 `https://www.news.cn/politics/20241221/4818be4b431a46088abe1075fe0a9829/c.html`。
- 采集后 quota 可用点数为 911600，DOUBAO used 1、remaining 199999。供应商账户本次实际消耗 150 点。该独立 adapter 测试没有触发应用用户账单接口。
- TBS callback secret 已设置，但 endpoint ref 与 callback URL 均未设置，provider registry 因而未生成 callback URL。这条任务没有实际 callback 或验签，依靠轮询取得结果。若要验回调，最小后续动作是在非生产公网配置有效 endpoint ref，并配置同 ref 的 HTTPS URL，路径为 `/callbacks/tobeseen/<ref>`，再单独授权下一条任务。

验证边界为真实供应商账号的能力、quota、创建、终态结果与引用；未验证 `/rpa` HTTP 路由、Supabase admission/持久化、回调投递和验签。所有 secret 只在进程环境内使用，没有输出或写入报告。

真实任务脚本位于 `C:/Temp/item12-real-tbs-check.mjs`，包含一次真实创建路径，不应重跑。它不含写死的密钥，运行时读取 `server/.env`。

## 本轮实测

使用指定 Node 24.22.3、PGlite 包和 Vitest 直接入口执行。

- `collection-platform-admission.mjs` 通过，覆盖国内平台/文心额度授权、撤销和恢复。
- `tobeseen-run-drain-check.mjs` 通过，覆盖 00600 迁移前后 drain gate。
- `collection-run-recovery.cjs normal/retry/mix` 均通过，覆盖结果投影重放、失败后同事件版本恢复，以及混合 tracking run 结算隔离。
- Vitest `collection-service.test.js` 与 `tracking-worker.test.js` 通过，共 68 项。
- 另以临时 Express app 挂载实际 `/rpa` 与签名回调 router，在 `127.0.0.1` 环回 HTTP 上使用 `LocalToBeSeenProvider` 和内存 store。三单元批次返回 202，回调注入一项失败、两项成功，`retry-failed` 返回的 ID 只有失败单元。重试后批次 GET 返回 200 且三项均 succeeded。原 unit ID、slotKey、task ID 保持不变，provider 记录 3 次 create 和 1 次 retry。此次 HTTP harness 注入测试用户并禁用 Supabase admission/persistence，故验证了路由和状态流程，没有验证 Supabase 持久化或正式认证。

## 修复前发现与边界

HTTP 批次状态响应只暴露 `resultId`，没有返回答案正文。内存 service 的结果 store 中存在模拟答案，但调用 `/rpa/batches/:id` 的客户端无法从该响应读取正文，因此“结果可读”这项 HTTP 验收失败。成功重试后 unit 仍保留早先的 `error: supplier error` 字段，尽管 status 已为 succeeded，属于状态展示残留。

`userBillingCalls: 0` 指本地 harness 没有用户账单调用，provider mock 操作仅为 create/retry。这证明该测试路径未触发新增收费动作，不能代表供应商真实计费或外部账单验证。多单元重试和槽位稳定性已由环回 HTTP 实测，结果解析/投影由组件测试覆盖，答案正文未通过 HTTP 读出。

## 修复后复测

批次 GET 现在在每个 unit 的 `result` 中返回持久化结果表示的 `text`、`citations` 和必要元数据。成功重试会清除旧 `error`。恢复 store 时按恢复出的 collection unit ID 查询 `prompt_results`，并仅在批次通过组织归属检查后向调用方返回结果；不依赖进程内结果缓存。

新增 `server/src/routes/rpa.test.js` 使用真实 Express `/rpa` router、内存模拟供应商和本地 store 走环回 HTTP，断言三个 unit 均有非空答案和引用、重试成功后无旧错误，且跨组织 GET 返回 404。`runtime.test.js` 覆盖从 `prompt_results` 恢复答案和引用。PGlite `collection-run-recovery.cjs normal/retry` 在原文 00600 上验证首次/重试投影后通过真实 `restoreCollectionStore()` 冷读到已持久化答案与引用，并核对事件版本 ID 仍唯一、结果行只有一条。

本地回归未验证 Supabase 云端认证或外部服务可用性，未调用真实供应商或用户账单接口。

## 复跑

从仓库根目录执行以下命令。临时 HTTP harness 存于 `C:/Temp/tobeseen-http-check.mjs`，不是仓库测试文件。

```powershell
$node = 'C:/Users/pxz/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe'
$pglite = 'C:/Temp/ansvisor-pglite/node_modules/@electric-sql/pglite'
$env:PGTEST = $pglite
& $node supabase/tests/collection-platform-admission.mjs $pglite
& $node supabase/tests/tobeseen-run-drain-check.mjs
foreach ($mode in 'normal', 'retry', 'mix') {
  & $node supabase/tests/collection-run-recovery.cjs $mode
}
& $node server/node_modules/vitest/vitest.mjs run server/src/lib/tobeseen/collection-service.test.js server/src/lib/tobeseen/runtime.test.js server/src/routes/rpa.test.js server/src/workers/tracking-worker.test.js
$env:SUPABASE_URL = 'http://127.0.0.1:1'
$env:SUPABASE_SERVICE_ROLE_KEY = 'test-local-only'
$env:SUPABASE_ANON_KEY = 'test-local-only'
$env:IS_CLOUD = 'false'
$env:NODE_ENV = 'test'
& $node C:/Temp/tobeseen-http-check.mjs
```

### 本次定向复跑（2026-12-22）

只运行上次未完成项：

```powershell
& $node server/node_modules/vitest/vitest.mjs run server/src/routes/rpa.test.js server/src/lib/tobeseen/runtime.test.js
$env:PGTEST = $pglite
& $node supabase/tests/collection-run-recovery.cjs normal
& $node C:/Temp/tobeseen-http-check.mjs
```

结果为 PASS。Vitest 2 个文件、4 项通过。入仓 RPA route 测试确认三项答案非空且各含预期引用、重试成功后 `error` 为空、其他组织读取返回 404。PGlite `normal` 实际应用 00600 并打印 `00600 cold restore returned persisted answer and citations`。原环回 harness 再次确认 HTTP retry-failed 返回 202、三项 GET 有答案且重试单元无旧 error，provider 操作为 3 次 create 加 1 次 retry。该原 harness 未提供 citation 断言，引用断言由入仓 route 测试覆盖。
