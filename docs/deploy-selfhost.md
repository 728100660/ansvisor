# 自托管部署 · 阿里云 / 腾讯云国内服务器

这套方案把 ansvisor 部署到**一台国内云服务器**，数据库用 Supabase Cloud。
和官方 `docs/release.md`（AWS EC2 + SSM + Vercel）完全独立，互不影响。

## 设计：为什么这么搭

| 约束 | 应对 |
|---|---|
| 国内服务器访问 GitHub 慢 / 不稳 | 服务器**不连 GitHub**。GitHub Actions 打包源码 + SCP 过去，服务器只收文件 |
| 国内拉 npm / yarn 包慢 | 构建时注入 `NPM_REGISTRY`，可切到国内镜像（如 npmmirror） |
| Web 不能依赖 Vercel | Web 和 Server 一起用 `docker-compose.yml` 跑在同一台 VM |
| 数据库迁移 | 沿用官方 `migrations.mjs`，在 Actions runner 上经 Supabase Management API 执行，VM 不需要数据库凭据 |
| 部署要能回退 | 每次部署一个 `releases/<sha>` 目录，`current` 软链原子切换；健康检查失败自动切回上一版 |

发布顺序：CI 检查 → 迁移 → 打包 → SCP → 服务器 build + up → 健康检查 → 失败回滚。
任何一步失败，后面的都不执行。

## 你需要准备什么（一次性）

### A. 服务器（阿里云 / 腾讯云）

最低配置建议 **2 核 4 GB**（Web 的 Next.js 生产构建吃内存，官方说约 6 GB 堆，2 GB 机器会 OOM）。
系统用 Ubuntu 22.04/24.04，需开放 **80、3000** 端口（或一个前置 Nginx/反代）。

SSH 登录服务器，跑一次初始化：

```bash
# 把 worktree 里的 scripts/deploy/bootstrap.sh 和 cron.sh 拷到服务器
bash bootstrap.sh
```

它会装 Docker + Compose v2、建好 `~/ansvisor/{releases,env}` 目录。

### B. 生成 SSH 部署密钥（给 Actions 用）

```bash
# 在服务器上，用部署用户（如 ubuntu）执行
ssh-keygen -t ed25519 -C "github-actions-deploy" -f ~/.ssh/ansvisor_deploy
# 一路回车，不设 passphrase
cat ~/.ssh/ansvisor_deploy.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
cat ~/.ssh/ansvisor_deploy          # ← 私钥，填到 GitHub secret SERVER_SSH_KEY
```

### C. GitHub fork 仓库配置

fork 是 `git@github.com:728100660/ansvisor.git`。在 **Settings → Secrets and variables → Actions** 里添加：

**Secrets**

| 名称 | 值 |
|---|---|
| `SERVER_HOST` | 服务器公网 IP |
| `SERVER_USER` | SSH 用户（如 `ubuntu`） |
| `SERVER_SSH_KEY` | 上面生成的**私钥**全文（含 `BEGIN`/`END` 行） |
| `SERVER_ENV` | `server/.env` 的完整内容 |
| `WEB_ENV` | `web/.env` 的完整内容 |
| `SUPABASE_ACCESS_TOKEN` | Supabase Management API token（Database 读写权限） |

**Variables**

| 名称 | 值 |
|---|---|
| `SUPABASE_PROJECT_REF` | Supabase 项目 ref |
| `DEPLOY_PATH` | 服务器部署目录，默认 `~/ansvisor` |
| `SERVER_PORT` | SSH 端口，默认 `22` |
| `NPM_REGISTRY` | `https://registry.npmmirror.com`（国内加速）或官方源 |

`SERVER_ENV` / `WEB_ENV` 至少要有这些键（可复制 `server/.env.example` / `web/.env.example` 改）：

- `SERVER_ENV`：`PORT=80`、`SUPABASE_URL`、`SUPABASE_ANON_KEY`、`SUPABASE_SERVICE_ROLE_KEY`、`ALLOWED_ORIGINS`、`IS_CLOUD=false`
- `WEB_ENV`：`NEXT_PUBLIC_SUPABASE_URL`、`NEXT_PUBLIC_SUPABASE_ANON_KEY`、`NEXT_PUBLIC_APP_URL`、`NEXT_PUBLIC_API_URL`、`NEXT_PUBLIC_IS_CLOUD=false`、`ANSVISOR_ENCRYPTION_KEY`、`CRON_SECRET`

> 注意：`ANSVISOR_ENCRYPTION_KEY` 一旦上线不能改（改了已加密数据解不开）。
> `CRON_SECRET` 要和服务端保持一致，否则定时任务会 401。

### D. Supabase Cloud

项目里自带 `docs/release.md` 说迁移从 00371 开始按 5 位前缀比对。新项目需要确认数据库里 00371 之前的初始 schema 已就位——`supabase/schema.sql` 是整合后的全量 schema，可先在 Supabase SQL Editor 里执行一次作为基线，再让脚本接管后续编号迁移。

### E. 定时任务（别漏）

Vercel 部署时，`vercel.json` 的 3 个 cron 由 Vercel 自动触发；自托管后没有任何东西触发它们。服务器上装一次：

```bash
DEPLOY_PATH=~/ansvisor bash cron.sh install
crontab -l   # 确认三条已写入
```

它每天调用 `daily-tracking`（2:00）、`health-report`（6:00）、`no-card-trials`（3:30），带 `CRON_SECRET` 鉴权。

## 日常：一键部署

1. 代码合到 fork 的 `main`，等 CI 跑过（Actions 里能看到）。
2. **Actions → Deploy (self-hosted) → Run workflow**。
   - 留空 = 部署 main 最新；
   - 首次部署没有 CI 记录，勾选 `skip_ci_check=true`。
3. 看 run 的 summary：迁移清单、包大小、CI 状态、部署 sha。
4. 打开 `http://<服务器IP>/sign-in` 确认页面正常。

失败时脚本自动回滚到上一版，并在日志里打印新版本的最后 40 行日志。

## 回滚 / 应急

- 新版本不健康 → 脚本**自动**切回 `current` 软链并重启容器。
- 想手动回到某个旧版本：
  ```bash
  cd ~/ansvisor
  ls releases/                        # 找目标 sha
  ln -sfn releases/<sha> current.new && mv -Tf current.new current
  cd current && docker compose up -d --force-recreate
  ```
- 数据库迁移**不会回滚**（和官方一致）——需要回退时写一条新迁移。

## 这些文件改了什么

全在 worktree `C:/Users/pxz/data/code/self_project/ansvisor-wt/cicd-deploy`（分支 `ai/cicd-deploy`），没碰主仓库和你未提交的改动：

- `.github/workflows/deploy-selfhost.yml` — 新增，手动触发的部署流程
- `scripts/deploy/remote-deploy.sh` — 新增，服务器端原子部署 + 回滚
- `scripts/deploy/bootstrap.sh` — 新增，服务器一次性初始化
- `scripts/deploy/cron.sh` — 新增，替代 Vercel Cron
- `docs/deploy-selfhost.md` — 本文档

另有两个构建期修复：`web/Dockerfile` / `docker-compose.yml` 增加 build args，
让 `NEXT_PUBLIC_*` 在构建时注入（否则前端会写死 localhost）；
`remote-deploy.sh` 在 build 前从 web.env 导出这些变量。

官方的 `ci.yml`、`release.yml`、`migrations.mjs` **一行未改**。

## 实际执行记录（2026-12-22）

- 服务器 `43.142.172.188`（Ubuntu 24.04）：Docker 29.6.1 + Compose v2 已就绪，
  SSH 免密登录已验证，80/3000 端口空闲，无需再跑 bootstrap。
- Supabase 项目 `kryzgbmtlcjacjkbjbsb`（东京区，PG17）：已灌入 00001–00370
  全量基线（140 张表），迁移记录 3 条；00371+ 由 workflow 的 `migrations.mjs --apply` 接管。
- GitHub fork `728100660/ansvisor`：6 个 secret + 4 个 variable 已写入。
- 部署分支 `ai/cicd-deploy` 已提交两个 commit（LF 行尾、`bash -n` 全过）。

## 最终架构（2026-12-22 已上线）

站点已跑通：`http://43.142.172.188/sign-in` 返回 200。实际拓扑与最初设计不同，
原因是云安全组**只放行了 80 端口**，3000 从外网不通。最终改为 Nginx Proxy Manager
统一入口：

```
公网 :80  →  NPM (npm-proxy)
                ├─ /api/aeo, /api/auth, /api/cron, /api/oauth, ...  → web:3000
                ├─ 其余 /api/*                                      → server:80
                └─ 其他所有路径                                      → web:3000
```

- `ansvisor-net`（external Docker 网络）连接 NPM + web + server，三者均不直接
  暴露宿主机端口；只有 NPM 占 80/81/443。
- NPM 装在 `~/npm-proxy`，首次启动 user 表为空，用 `scripts/deploy/npm/setup.sh`
  创建管理员并配置 proxy host（幂等）。**管理后台默认凭据**：
  `admin@ansvisor.local` / `Admin@123456`（81 端口，外网不通，需 SSH 隧道或放行 81）。
- `web/Dockerfile` 的 runner 阶段依赖 `.next/standalone`，所以 `next.config.ts`
  补了 `output: 'standalone'`；同时 `experimental.cpus: 1` + `NODE_OPTIONS=--max-old-space-size=4096`
  + `typescript.ignoreBuildErrors: true`，让 3.6G 内存的机器能完成构建。
- 新增 `scripts/deploy/npm/{docker-compose.yml,advanced.conf,setup.sh}`，
  `remote-deploy.sh` 会自动编排 NPM + 修正健康检查（走 80 + Host 头）。

### 踩过的坑（都已修）

1. **构建 OOM**：4 核默认 fork 4 个 tsc/worker，3.6G 机器卡死重启。加 4G swap
   （`~/`, 已持久化到 fstab）+ cpus=1 + 4G 堆 + 跳过 tsc。
2. **`supabaseKey is required`**：`admin.ts` 在模块顶层构造 client，构建期和
   运行期都需要 `SUPABASE_SERVICE_ROLE_KEY`。已加入 build arg（占位）和 web.env（真实值）。
3. **`/app/.next/standalone` not found**：补 `output: 'standalone'`。
4. **cron 500**：NPM 把 `/api/*` 全转给 server，但 cron 是 web 的路由。改为精确分流：
   web 专属路径给 web，其余给 server。
5. **PAT 缺 workflow scope**：曾卡住，用户已给 token 补上 `workflow` scope，解决。

### 定时任务

已执行 `bash scripts/deploy/cron.sh install`，crontab 每天 02:00 / 06:00 / 03:30
分别触发每日追踪、健康报告、试用提醒（替代 Vercel Cron）。三个端点均已验证鉴权通过。

### 待办 / 可选

- **NPM 管理后台**：81 端口外网不通。要浏览器访问需放行 81，或用 SSH 隧道
  `ssh -L 81:127.0.0.1:81 ubuntu@<IP>` 后访问 `http://localhost:81`。
- **HTTPS / 域名**：目前是 `http://IP`。有域名后可在 NPM 里直接加 Let's Encrypt 证书。
- **内存**：3.6G 偏紧，构建靠 swap 兜底。长期建议升到 4G+。
