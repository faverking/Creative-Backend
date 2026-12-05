# Deploy Workflow

MonoNest 后端生产部署由 GitHub Actions push `main` 自动触发。

## 发布结构

```text
/www/apps/backend
├─ releases/<git-sha>
├─ shared/backend.tar.gz
└─ current -> releases/<git-sha>

/www/env/backend/.env
```

PM2 同一发布包运行 API `mononest-api` 和索引 Worker `mononest-search-index`。

运行入口：

```text
dist/src/main.js
```

## 自动部署

入口：

```text
.github/workflows/deploy-backend.yml
```

触发：

```text
push main
```

核心步骤：

1. Setup Node.js 20 与 `pnpm@10.11.0`。
2. `pnpm install --frozen-lockfile`。
3. `pnpm build`。
4. `pnpm deps:prod:check`。
5. 打包 `dist`、`package.json`、`pnpm-lock.yaml`、`ecosystem.config.cjs`。
6. 上传 `backend.tar.gz` 到 `/www/apps/backend/shared`。
7. 解压到 `/www/apps/backend/releases/<git-sha>`。
8. 服务器执行 `pnpm install --prod --frozen-lockfile`。
9. 复制 `/www/env/backend/.env` 到 release。
10. 切换 `/www/apps/backend/current`。
11. 按当前 release 的 ecosystem 启动 API 和索引 Worker。
12. 配置 `pm2-logrotate`。
13. 健康检查 `GET /<API_PREFIX>/health`。
14. 仅保留最近 5 个 release。

问答默认开启。从无索引 Worker 的版本首次发布或重新升级时，健康检查通过后自动将已有公开内容排入索引队列。日常发布只处理增量任务。手动回填、查看进度和配置模型的步骤见[工程运行指南](../工程目录与运行指南.md#社区问答段落索引)。部署与回滚都先清理旧 Worker，再按目标 release 的 ecosystem 启动对应进程。回滚到单进程 release 时仅启动该 release 声明的 API。

当 `main` 推送的最后一条提交信息含 `[verify-ask]` 时，部署后会通过同一组 SSH Secrets 核验生产问答。问答开启时会发起一次真实请求并读取对应的 PM2 用量。若仅填写了 OpenAI 密钥，还会向 OpenAI 测一次 AgentBench 的示例模型。日志包含配置状态、比较结果、状态码与用量。[问答配置与结果判读](../工程目录与运行指南.md#社区问答段落索引)

只核对当前线上配置时，在 `main` 推送的最后一条提交信息中加 `[check-ask-config]`。工作流跳过构建、发布和 PM2 重启，通过 SSH 比较同机配置，并对 OpenAI 与阿里云分别做一次无凭证的 HTTPS 握手。此标记适用于运维核验或文档提交。包含应用变更的发布请使用正常部署流程。

## 回滚

入口：

```text
.github/workflows/rollback-backend.yml
```

触发方式：GitHub Actions 手动 `workflow_dispatch`，输入 `release_id`。

回滚会校验：

- release id 格式
- release 目录存在
- `ecosystem.config.cjs` 存在
- `dist/src/main.js` 存在
- `/www/env/backend/.env` 存在

## 服务器前置条件

```bash
mkdir -p /www/apps/backend/shared /www/apps/backend/releases /www/env/backend /var/lib/mononest/media
corepack enable
corepack prepare pnpm@10.11.0 --activate
npm install -g pm2
```

生产环境变量文件：

```text
/www/env/backend/.env
```

模板：`deploy/env.production.example`。

生产默认要求 `MONGO_REQUIRE_TRANSACTIONS=true`。强一致链路依赖 MongoDB 事务，服务器 MongoDB 必须运行在 replica set 或 mongos 模式；standalone MongoDB 会导致后端启动失败。

GitHub Secrets：

- `SERVER_HOST`
- `SERVER_USER`
- `SERVER_PORT`
- `SERVER_SSH_KEY`

## PM2

配置入口：`ecosystem.config.cjs`。

固定事实：

- API 为 `mononest-api`，入口 `dist/src/main.js`。
- 索引 Worker 为 `mononest-search-index`，入口 `dist/src/search-index-worker.js`。
- `exec_mode=fork`
- `instances=1`
- `max_memory_restart=512M`
- `NODE_ENV=production`

常用命令：

```bash
pnpm pm2:start
pnpm pm2:reload
pnpm pm2:logs
pnpm pm2:stop
pm2 save
```

## Nginx 契约

后端建议仅监听本机，由 Nginx 代理 `/api/`：

```nginx
location /api/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
```

如果 NestJS 使用 `app.setGlobalPrefix('api/v1')`，`proxy_pass` 不带尾部 `/`，让 `/api/v1/...` 原样转发。

## 上线前检查

- `/www/env/backend/.env` 存在且 `NODE_ENV=production`。
- `MONGO_URI` 指向生产数据库。
- `MONGO_REQUIRE_TRANSACTIONS=true`，且 MongoDB 是 replica set 或 mongos。
- JWT secret 不是示例值。
- `CORS_ORIGINS` 只包含真实前端地址。
- `MEDIA_STORAGE_ROOT` 指向持久化目录且 PM2 用户可写。
- GitHub Secrets 已配置。
- `curl http://127.0.0.1:3000/api/v1/health` 可访问。
- 首次部署或 schema 索引变化后，在维护窗口执行 `pnpm db:indexes:sync`。
