# GoodJob 项目协作与发布规范

本文件记录维护者在 GoodJob CRM（fork：`hkhongzhen/GoodJob`，上游：`huangguojia/GoodJob`）中的开发、测试、部署、上线与 Git 协作习惯。新对话请先阅读本文件与 `deploy/personal/HANDOFF.md`。

## 1. 沟通与安全红线
- 始终使用**中文**回复。
- 绝不在回复、代码、文档或提交信息中输出真实密码、API Key、Token、服务器 IP、SSH 密钥路径或邮箱凭据。
- 未经用户明确批准，绝不发送任何真实对外消息（邮件、WhatsApp 等）。
- 动生产数据库（`UPDATE`、`DELETE`、`ALTER`、`DDL`）前必须先说明改动内容与影响范围，等待用户明确同意；日常排查只做只读查询。

## 2. Git 分支、提交、合并与上游同步
- 所有开发和修复先走独立功能分支（如 `fix/...`、`feat/...`），不在 `master` 直接开发。
- **未经用户明确要求，不要擅自 `git commit`、`git merge` 或 `git push`**；通常流程是：本地改完 → 构建测试 → 先部署到线上 VPS 让用户实测 → 用户确认满意并明确说「合并 / 推送」后，再更新 `deploy/personal/HANDOFF.md`、提交、合并到 `master` 并推送 `origin/master`。
- **绝不直接修改上游 `deploy/docker-compose/`**；所有个人部署调整统一放在 `deploy/personal/`（`pack.sh`、`quick-deploy.sh`、`personal-fixups.sh`），避免同步上游 `huangguojia/GoodJob` 时产生冲突。

## 3. 本地构建与测试
部署前必须先通过对应模块的构建与测试：
- **前端**：`npm run build --workspace frontend && npm run test --workspace frontend`
- **后端**：`npm run build --workspace backend` + 相关回归测试（`backend/src/*-test.ts`）
- **即刻沟通插件（`whatsapp-plugin`）**：`cd whatsapp-plugin && npm run typecheck && npm run build && npm test`（涉及 `127.0.0.1` 监听的集成测试需在允许本地回环网络的环境运行）
- **Runner（`goodjob-runner`）**：`npm run build --workspace goodjob-runner && npm test --workspace goodjob-runner`

## 4. 线上部署与上线（新加坡 VPS：`goodjob-vps`）
- 线上信息：Docker Compose 项目名 `goodjobcrm`，域名 `https://goodjob.360sanit.com`，镜像模式 `GOODJOB_IMAGE_MODE=local`，统一时区 `America/Los_Angeles`。
- **日常热发布（首选，约 30–60 秒）**：
  - 仅前端或即刻沟通前端 UI：`./deploy/personal/quick-deploy.sh frontend`（会同时把 `frontend/dist` 与 `whatsapp-plugin/dist` 热更新到 `gateway` 容器）
  - 仅后端：`./deploy/personal/quick-deploy.sh backend`
  - 前后端同时：`./deploy/personal/quick-deploy.sh all`
  - 若刚在本地完成构建，可追加 `--skip-build` 避免重复构建。
- **完整打包升级（涉及 `communication` 服务端、依赖变更、Dockerfile/Compose 调整时）**：
  1. 本机运行 `./deploy/personal/pack.sh <输出目录>`
  2. `scp` 上传至 `goodjob-vps` 并解压
  3. 远端执行 `sudo GOODJOB_ALLOW_LOW_MEMORY=true ./install.sh`（VPS 内存约 3.6GB，必须加 `GOODJOB_ALLOW_LOW_MEMORY=true`；升级前会自动备份，失败会自动回滚）
- **上线后必做验证**：
  - 通过 `ssh goodjob-vps "docker ps --filter name=goodjobcrm"` 确认 `gateway`、`backend`、`communication`、`mysql` 全部 `healthy`；
  - 提醒用户在浏览器按 `Cmd+Shift+R` 强刷体验。

## 5. 生产库只读排查命令
```bash
ssh goodjob-vps 'sudo docker exec goodjobcrm-mysql-1 sh -c "MYSQL_PWD=\"\$(cat /run/secrets/mysql_root_password)\" mysql -u root -t \"\$MYSQL_DATABASE\" -e \"SELECT ...\""'
```
- 备份统一用服务器上的 `sudo ./backup.sh`，不要用网页端「数据库维护」功能。
