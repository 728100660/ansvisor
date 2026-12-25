# ToBeSeen 供应商配置

默认 `TOBESEEN_ENABLED=false`，默认 adapter 为 `local`。以下为配置格式，密钥由服务器的密钥管理系统注入。

```dotenv
TOBESEEN_ENABLED=true
TOBESEEN_PROVIDER=tbs
TOBESEEN_API_KEY=<injected-secret>
```

`TOBESEEN_API_KEY` 是真实 adapter 唯一必需的供应商凭证。请求使用 Bearer 鉴权，服务器由供应商登记的出口 IP 发起请求。`TOBESEEN_BASE_URL` 可省略，若配置则只接受 `https://oem.tobeseen.com.cn/geo-api/api/external/v1`。HTTP 客户端拒绝跟随重定向。欠缺或无效的必要配置会关闭采集路由。供应商协议见 [鉴权](https://oem.tobeseen.com.cn/api-docs/authentication)及[错误码](https://oem.tobeseen.com.cn/api-docs/errors)。

默认通过增量接口拉取结果。若供应商另外提供回调签名密钥，可同时配置以下三项。URL 必须对应服务端公开的 HTTPS 回调路由，标识是随机的不透明字符串。三项未配齐、URL 无效或签名密钥误填 API Key 时，仅使用轮询。

```dotenv
TOBESEEN_CALLBACK_SECRET=<independent-injected-secret>
TOBESEEN_CALLBACK_ENDPOINT_REF=<random-opaque-id>
TOBESEEN_CALLBACK_URL=https://collector.example.com/callbacks/tobeseen/<random-opaque-id>
```

真实 key 的凭据标识从 key 派生，仅用于数据库内隔离任务、事件和游标。换 Key 会进入不同的状态命名空间，切换前需用原 Key 核对在途任务及结果。`TOBESEEN_CREDENTIAL_ID` 仅影响本地模拟器。回调和轮询涉及的问题、结果正文和原文按采集数据管理，日志错误只采用稳定错误码和可用的请求 ID。

## 请求与恢复

- 派发前读取 [capabilities](https://oem.tobeseen.com.cn/api-docs/capabilities) 和 [quota](https://oem.tobeseen.com.cn/api-docs/quota)，核对 WEB FAST RPA、指定地区权限、当日 PC/平台限额和有限配额。`GET /regions` 供读取地区标签，需要选择地区时直接使用 capabilities 提供的授权代码。
- [创建单日任务](https://oem.tobeseen.com.cn/api-docs/tasks/create)使用北京时间当天的 `DAILY`，省略 `slots`，关闭供应商分析。创建不明确或受限时先通过[任务列表](https://oem.tobeseen.com.cn/api-docs/tasks/list)按同一 `instructionId` 和 `userId` 核对。只有有效的空列表且仍在原计划日时才允许一次原样重送。写入结果仍不明确时，仅继续查询。已持久化为出站中的任务在重启后只读对账。
- [结果增量](https://oem.tobeseen.com.cn/api-docs/results/changes)原样持久化 `nextCursor`，以 `eventType` 识别结果或异常。回调验签使用原始 body 和秒级时间戳，并核对结果 `resultId` 或异常 `exceptionId` 对应的事件头。正文优先使用 `conversation.content`，回退到 `conversation.answer`。正文缺失时调用[结果详情](https://oem.tobeseen.com.cn/api-docs/results/detail)。
- [事件重试](https://oem.tobeseen.com.cn/api-docs/results/retry)在原事件 ID 上操作，先确认可重试状态和预算，再持久化领取。超时后查询详情，仍无法确认时保留待核对状态。供应商对一次重试的真实扣点需获准后对账。

## 新增供应商

在 `server/src/lib/tobeseen/` 增加独立 adapter，参考 `local-provider.js` 和 `api-provider.js`。通用契约为 `buildTask(intent)`、`createTask(frozenPayload)` 和 `decodeAnswer(result, platform)`。轮询 adapter 实现 `changes(cursor, { sinceMs })`，使用字符串游标时在 registry 配置 `opaqueCursor`。如使用异步安全写入，实现 `reconcileTask(frozenPayload)` 并配置 `durableWrites`。按服务能力实现 `preflightCreate`、`resultDetail`、`retryEvent`、`checkBudget`、`eventMatches` 等可选方法。要接收回调，额外实现 `callbackHeaders`、`verifyCallback`、`decodeCallback`，并在 factory 提供签名配置。

Adapter 负责自身请求格式、供应商平台映射和正文解析。采集服务只接收稳定的任务 ID、可选的版本信息、标准化事件、正文与引用。Adapter 将供应商的原始状态转换成 `succeeded`、`failed`、`processing` 或 `expired`。凭据范围的游标可以是不可解析的字符串。

在 `provider-registry.js` 注册 factory，在 `server/.env.example` 和配置说明中加入该 adapter 的配置，并添加 mock HTTP 和 registry 选择测试。既有采集服务、store、业务路由和 run settlement 沿用原接入点。现有 DB `provider='tobeseen'` 保留作为 Item 12 的采集通道标识，实际 adapter 数据按 `credential_id` 区分。

## 验证边界

官方公开文档用于核对协议。2026-12-24 使用真实账号完成一条豆包任务，返回答案及引用，消耗 1 单位和 150 积分，详见本目录的本地验收记录。模拟 HTTP 和 PGlite 回归覆盖其他路径；真实 HTTPS 回调验收因域名与 HTTPS 尚未就绪而暂缓，真实 Supabase、正式 HTTP 端到端、回调重投及多实例部署仍待验证。持久化领取保护同一意图和事件重试，共享客户跨进程、跨 Key 的配额锁及增量游标失效后的自动恢复仍待完成。

2026-12-23 本地回归中，adapter、Local、路由、跟踪和结算相关的 142 项通过。PGlite 准入、迁移门槛、普通恢复、投影失败重放、混合结算与持久化派发领取检查均通过。全量 Vitest 服务端 8,103 项通过、32 项失败、4 项跳过，Web 17,818 项通过、61 项失败、1 项跳过。服务端失败包括跟踪运行计划测试和路由权限清单，Web 失败包括平台标签、权限覆盖和其他模块。Web 类型检查因 Node 堆内存不足中止。

当前上游集成、`00703/00704/00705` 迁移编号及定向回归见 [2026-12-25 集成记录](integration-current-2026-12-25.md)。00705 收紧 authenticated 的品牌读取范围，需与本轮采集表迁移一并交付。前轮证据保存在 [2026-12-24 集成交付记录](integration-2026-12-24.md)。
