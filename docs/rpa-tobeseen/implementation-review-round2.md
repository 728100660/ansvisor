# ToBeSeen 采集准入第二轮复审

2026-12-22 · 对照 `implementation-review.md` 的四项问题复查当前工作区。**NEEDS CHANGES，剩余一项阻塞**。旧文心路径对品牌明确关闭的处理在恢复和编辑入口不一致，已用 PGlite 复现。其余上一轮场景在本次验证范围内通过。

## 阻塞项 · 关闭组织开关后，编辑活跃问题可绕过文心撤销

在仓库 PGlite 脚本的旧路由场景中临时追加内存用例，未修改测试文件。Growth、组织开关关闭、文心已购两槽、品牌原先已启用文心。一个问题只运行文心，另一个活跃问题运行 ChatGPT 和文心。

1. 将品牌文心设为关闭。混合问题保持活跃，平台为 `[chatgpt-web]`，等待列表为 `[wenxin-web]`。只有文心的问题恢复被拒，符合预期。
2. 对混合问题执行与普通批量添加相同的更新，将 platforms 写回 ChatGPT 和文心、清空 waiting_platforms。实测写入成功，问题仍为 active，品牌行仍为 `is_enabled=false`。此时只重新占用一个文心槽，购买量足够。
3. `server/src/lib/collection-admission.js` 只过滤国产五项，`server/src/workers/tracking-worker.js:388–405` 对此文心不再复核品牌撤销，因而它可重新进入旧路由候选。这里只验证了数据库状态和代码路径，未向供应商发送请求。

根因在 `supabase/migrations/00599_collection_platform_admission.sql:265–281`。组织开关关闭且非恢复时，guarded 排除了文心，下面的显式关闭判断只在恢复时生效。`web/src/lib/collection-platforms.ts` 的 isManagedCollectionPlatform 同样在开关关闭时排除文心，`web/src/lib/actions/prompt.ts:852–935` 的普通添加只校验套餐和可用容量。品牌清单在开关关闭且品牌已撤销时也不再返回该行。

**建议** 将“无历史品牌配置”和“品牌明确关闭”分开处理。保留前者的旧付费路径，对后者在新增、编辑、批量添加、恢复及派发前统一拒绝，直到品牌明确重新开启。提供对应的重新开启入口。补测组织开关关闭、无配置且有购买时旧文心仍可运行，以及明确关闭后混合问题重加文心被拒且 ChatGPT 不受影响。

## 四项复核结果

| 上轮问题 | 本轮证据与判定 |
| --- | --- |
| 失权后撤销 | 原复现通过。00599 的品牌清单保留已启用但零容量的行，admitted 为 false。设置页允许管理者关闭，专用动作更新已有行并检查写回。PGlite 验证取消购买、撤销、补入第五个原平台、重新购买不自动开启。旧路由撤销的持续性仍有上述阻塞。 |
| 无可执行目标的恢复 | 原复现通过。00599 在恢复时检查旧文心购买量和显式关闭，空平台或仅 Shopping 且无模型时保持 inactive 并保留原等待时间。单项返回等待错误，批量按 changed 和 is_active 计数，聊天撤销按实际恢复结果反馈。PGlite 覆盖直接更新、服务角色 RPC、付费恢复和模型独立运行。 |
| 持锁分配 | 单连接通过。00599 第 367–373 行在批次写入前获取组织事务锁，按 created_at、id 分配。行触发器使用相同锁键，已有位置未增加时保留占用。逆序输入、多地区、重复添加和降额后保留已有分配均通过。排序保证范围为同一批次。 |
| 混合手动零出站和旧文心 | 国产五项混入手动任务时，预检在创建 run、查询供应商地区和提交任务前抛错。模拟测试确认 Anakin、Cloro、模型及地区加载零调用。cron 在开关两种状态均继续海外及已有付费文心，跳过国产五项。文心目前仍走旧渠道，未验收新派发器。 |

## 验证边界

- 使用已有本地依赖执行 `node supabase/tests/collection-platform-admission.mjs <PGlite 依赖目录>`，仓库脚本通过。额外内存用例复现上述阻塞。脚本以简化表和模拟权限运行，写前触发器通过 pg_locks 核对当前连接持有指定组织锁。
- **未完成双会话验证**。同一 PGlite 实例对 Promise.all 的两次调用串行处理，无法证明另一事务的阻塞、提交后可见性或死锁表现。本机 PATH 未发现 postgres 或 psql。建议用独立 PostgreSQL 会话 A 占最后一槽暂不提交，B 恢复另一问题，确认 B 等待，A 提交后 B 仍等待槽位，A 回滚时 B 可获得槽位。
- server 运行 `vitest run tracking-worker.anakin.test.js tracking-worker.test.js`，2 个文件 62 项通过。web 运行 `vitest run src/lib/actions/prompt.test.ts src/lib/chat/undo.test.ts src/config/tracking-slots.test.ts 'settings/brands/[id]/page.test.tsx'`，4 个文件 144 项通过。合计 206 项。
- 仅写本报告。未修改业务代码、调用真实接口或部署。供应商派发、重试计费与真实数据库并发不在本次通过范围内。
