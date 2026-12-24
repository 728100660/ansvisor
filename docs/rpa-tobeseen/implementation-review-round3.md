# ToBeSeen 采集准入第三轮复审

2026-12-22 · **PASS**。仅复核第二轮的唯一阻塞。组织开关关闭时，品牌明确停用的文心不能通过编辑、恢复或旧派发重新运行。没有品牌配置且仍有已购槽位的文心保留旧路径。

## 复现与结果

| 场景 | 本轮结果 |
| --- | --- |
| Growth 已购两槽，关闭品牌文心后，对仍在运行 ChatGPT 的问题重加文心 | PGlite 拒绝直接编辑、批量追加和新增文心问题。混合问题保持活跃，只有 ChatGPT 在运行，文心仍在等待。Web 批量动作返回不可用，未写入。 |
| 仅文心的问题在撤销后恢复 | 恢复后仍为 inactive，原等待时间不变。批量替换品牌配置时省略文心仍保留停用记录。管理员明确重新启用后可再次添加或恢复，开关本身不会自动恢复问题。 |
| 旧 worker 收到仍包含已撤销文心的混合问题 | 手动和 cron 两种模拟任务均只向 Anakin 提交 ChatGPT，未向 Cloro 提交。 |
| 无品牌配置，已购文心且组织开关关闭 | PGlite 恢复成功，Web 批量添加成功。cron 模拟中 Anakin 收到 ChatGPT 和文心。 |

关键区别来自 `supabase/migrations/00599_collection_platform_admission.sql` 的 `explicitly_disabled`。普通编辑和恢复均检查该字段。`web/src/lib/collection-platforms.ts` 与 `web/src/lib/actions/prompt.ts` 在旧路径也读取撤销状态。`server/src/lib/collection-admission.js` 与 `server/src/workers/tracking-worker.js` 在派发前过滤明确停用的文心，读取失败时也跳过文心，空配置仍沿用已购资格。

## 本地验证

- 仓库根目录运行 `node supabase/tests/collection-platform-admission.mjs <本地 PGlite 依赖目录>`，通过。脚本已包含第二轮复现步骤。
- server 运行 `vitest run tracking-worker.anakin.test.js tracking-worker.test.js -t Wenxin`，5 项通过。
- web 运行 `vitest run src/lib/actions/prompt.test.ts 'settings/brands/[id]/page.test.tsx' -t 'Wenxin|文心'`，2 项通过。

本轮仅使用单连接 PGlite 和模拟派发，未调用真实 API、验证双会话或修改业务代码。结论限于旧文心撤销与兼容性。
