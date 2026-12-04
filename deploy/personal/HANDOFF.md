# GoodJob 个人部署交接文档

更新：2026-12-04。给下一次对话（或下一位维护者）接着调试用。
本文刻意不含服务器 IP、SSH 密钥路径、邮箱账号和任何密码；这些在维护者本机的私有笔记里。

## 1. 现状一览

| 项目 | 状态 |
|---|---|
| 部署位置 | 新加坡 VPS，Docker compose 项目名 `goodjobcrm`，网关只监听 `127.0.0.1:4188`，前面由 Caddy 反代到 `https://goodjob.360sanit.com`（**未安装**宝塔面板，`baota-update.sh` 仅为占位） |
| 线上版本 / 分支 | `gateway` `3.4.0-77aa46d-q20261204-060426`，`backend` `3.4.0-77aa46d-q20261204-054930`，`communication` `3.4.0-d1ee01c-20261202-083656`；已合并同步至 `master`（本仓库 fork：`hkhongzhen/GoodJob`，上游 `huangguojia/GoodJob`） |
| 镜像模式 | `GOODJOB_IMAGE_MODE=local`（在服务器上构建；官方 registry 镜像不含本 fork 的代码）；VPS 内存 3.6GB，完整升级需带 `GOODJOB_ALLOW_LOW_MEMORY=true`；日常纯前/后端改动走 `deploy/personal/quick-deploy.sh`（约 30–60 秒） |
| 时区 | 所有容器统一 `America/Los_Angeles`（mysql 与 Node 容器必须同一时区，否则 `expires_at > NOW()` 类判断错位） |
| 数据库规模 | MySQL 8.4.6，262 张表 / 3914 列（含 `leads.whatsapp`、`leads.extra_emails_json`、`customers.extra_emails_json`、`ai_model_configs.use_translation`、`app_settings`） |
| Runner（双端并发） | ① **新加坡 VPS · Codex CLI**（systemd `goodjob-vps-codex-runner.service`，`arlo` 用户，`/home/arlo/.local/bin/codex` `0.171.0`，模型 `gpt-6.2-sol`，并发 `2`，已开 `GOODJOB_CODEX_WEB_SEARCH=live` + **无头 Chromium 152 + Playwright MCP `goodjob_browser`** `127.0.0.1:8931/mcp` / CDP `8933` + Ubuntu 24.04 AppArmor 配置 `/etc/apparmor.d/goodjob-playwright-chrome`，直连 `127.0.0.1:4188`）<br>② **Mac 本机 Runner**（`com.goodjob.local-runner.prod` LaunchAgent，指向本仓库 `goodjob-runner/dist/cli.js`，WorkBuddy CLI `2.185.0`，并发 `2`） |
| WhatsApp | 除站内 Baileys 通道外，已新增官方 WhatsApp Web Chrome 插件（`whatsapp-chrome-extension/` v1.0.5），支持从线索/客户直接唤起并复用 `web.whatsapp.com` 单页签、真实发信自动同步触达、AI 破冰预填及来信自动/手动翻译 |

## 2. 目录与命令（在服务器上）

- 部署包解压目录：`/tmp/GoodJob-CRM-Docker-<时间戳>/`，升级用 `sudo GOODJOB_ALLOW_LOW_MEMORY=true ./install.sh`（`configure.sh` 只需首次执行）。
- 配置与密钥：`/opt/goodjobcrm/shared`（仅 root 可读）：`deploy.env`、`secrets/`、`backups/`。
- VPS Codex Runner：`/opt/goodjobcrm/vps-runner`（`arlo` 属主，授权工作区 `/opt/goodjobcrm/vps-runner/workspace`），服务名 `goodjob-vps-codex-runner.service`；查看状态 `sudo systemctl status goodjob-vps-codex-runner.service`，查看日志 `sudo journalctl -u goodjob-vps-codex-runner.service -n 50`。调整并发修改 unit 中 `GOODJOB_RUNNER_CONCURRENCY=2`（范围 `1-5`）后 `daemon-reload && restart`。
- 备份：`sudo ./backup.sh`（`install.sh` 升级前也会自动备份）。备份含 MySQL 全量、上传卷、通信媒体卷、`deploy.env` 与 secrets（所以备份文件本身是敏感的）。**不含** `goodjobcrm_backend_private` 卷（官网线索入口加密设置，丢了可由 `personal-fixups.sh` 重新生成）。
- 查容器：`sudo docker ps`；后端日志：`sudo docker logs --tail 100 goodjobcrm-backend-1`。
- 进库只读查询：
  ```bash
  sudo docker exec goodjobcrm-mysql-1 sh -c 'MYSQL_PWD="$(cat /run/secrets/mysql_root_password)" mysql -u root -t "$MYSQL_DATABASE" -e "SELECT ..."'
  ```
- 网页里的「数据库维护」页不可用于服务器（容器里没有 mysqldump，已用 `MYSQL_LOCAL_BACKUP_ENABLED=false` 关闭），备份一律用 `backup.sh`。

## 3. 打包与升级流程（在本机）

1. 构建：backend / frontend / integration-sdk / goodjob-runner / whatsapp-plugin 的 `dist` 都要是最新的并通过测试。
2. `deploy/personal/pack.sh <输出目录>` 生成包。它只改「包内副本」，不改仓库里的官方 `deploy/docker-compose`，所以合并上游不会冲突。每处补丁都有断言，失败会直接退出。
3. `scp` 到服务器 → 解压 → `sudo GOODJOB_ALLOW_LOW_MEMORY=true ./install.sh`。

`pack.sh` 对官方部署脚本补了这些上游缺口（每条都真实踩过）：

| 缺口 | 现象 | 补法 |
|---|---|---|
| 官方 `build-package.sh` 引用了仓库里不存在的文件 | 无法打包 | 自己的 `pack.sh` |
| `umask 027` 导致 `frontend/dist` 权限 `640/750` | `gateway` 容器内非 root nginx 报 `403 Forbidden` | `pack.sh` 复制静态产物后执行 `chmod -R a+rX` |
| compose 没有给后端挂 `/app/backend/.data` 持久卷 | 生产启动强制要求官网线索入口加密设置，后端反复崩溃（"Production website lead ingress must be enabled"） | 加卷 `goodjobcrm_backend_private`；`personal-fixups.sh` 生成并写入设置 |
| 后端每次迁移都会播种写死密码的内置管理员 `u_superadmin / superadmin@goodjob.com` | 你配置的管理员邮箱密码不生效，公网有已知密码的管理员 | `personal-fixups.sh` 把该行改写成配置的邮箱与密码（**绝不能删这一行**；全新库上必须立刻重做） |
| 只给 mysql 设了 `TZ`，后端/通信容器是 UTC | Runner 配对码永远"已过期" | compose 里统一 `TZ` |
| `install.sh` 默认预置 50 个 beta 管理员 | 无用且有凭据文件 | 默认跳过，`GOODJOB_PROVISION_BETA_ADMINS=true` 才执行 |

## 3.5 2026-11-28 本轮已完成并上线功能

1. **网址一键后台自动调查**：支持单条/批量（最多 10 个）粘贴海外官网提交后立即返回，后台完成建档 + 官网公开邮箱探测 + AI/CLI 背调 + 自动补全留档并推送站内审阅通知。
2. **多邮箱存储 + 退信切换 + 回信自动关联晋升**：`leads` / `customers` 支持主邮箱 + 多备用邮箱（`extra_emails_json`）；外发退信自动提示并可切备用邮箱；收到回信自动匹配线索/客户并将回复邮箱晋升为主邮箱。
3. **手动按需决策人邮箱补查**：接入 **Hunter.io / Apollo.io / Clearout.io**（Clay 暂不接），仅手动点击触发，不自动消耗付费额度。
4. **Runner 多并发 + CLI 快速背调 + 排队实时读秒**：
   - `goodjob-runner` 支持 1–5 并发（`--concurrency` / `GOODJOB_RUNNER_CONCURRENCY` / `runner.json`，默认 2），后端 `claimTask` 按 `maxConcurrency` 安全行锁并发领取；
   - CLI 背调新增「快速模式（默认，8 轮 + `low`）/ 深度模式（18 轮）」档位，并禁用 `Glob / Grep / Bash / Write / Edit` 防止仓库探索；
   - Codex 适配器开启实时联网（`-c web_search="live"`）、新增 `gpt-6.2-sol / gpt-6.2-astra / gpt-6.1-sol` 选项，并自动把 `gpt-6.*` 不支持的 `minimal` 兜底为 `low`；
   - 前端实时显示精确排队位置与前方已运行秒数（如「排队第 2 位，前方 2 个任务正在执行（最早已运行 45 秒）」）。
5. **统一四维综合评分体系**：将 AI/CLI 背调分、邮箱验证（`DELIVERABLE`）、退信、打开/点击/回复信号统一并入 `prospect-scorecard`（企业可信 25% + 背调/ICP 35% + 联系就绪 25% + 互动信号 15%），历史已背调候选拉取列表时自动回填，不影响正式四关门禁与合规抑制。
6. **搜客与校验体验增强**：
   - 候选池新增「一键全选」「手动去除 / 批量恢复」（已兼容无官网的「官网待补」候选）；
   - 搜客清单新增 **「批量 CLI 背调」** 按钮（带实时进度条与逐条评分刷新）；
   - 「候选校验报告」抽屉宽度加倍至 `min(1040px, calc(100vw - 48px))` 并优化字号、行距与双列排版。
7. **新增回归测试**：`backend/src/website-investigate-test.ts`、`backend/src/runner-concurrency-test.ts`、`backend/src/prospect-scorecard-unified-test.ts`，以及 `goodjob-runner/src/runner-test.ts` 并发排队用例。

## 3.6 2026-11-29 ~ 11-30 本轮已完成并上线功能

1. **移植上游 3.6.1 自动获客流升级 + 发信 Excel 邮件总结 + 跨主机安全 Excel/CSV 导入（不含企业微信推送）**：
   - 自动流新增「执行概览 / 候选挑选 / 实时事件 / 归档复盘」与发信完成后自动发送 Excel 总结邮件（`backend/src/outreach-send-summary.ts`）；
   - Excel/CSV 导入改为后端直接用 `xlsx-js-style` 解析并支持大表格确定性解析（`backend/src/excel-prospect-import.ts`），避免 Docker 容器路径对宿主机/远端 Runner 不可见；
   - 修复非 Claude 适配器下 Lfind 提示词缺协议导致 0 候选的问题（全适配器内联 `LFIND_RESULT_CONTRACT`，支持 `web_search` + `goodjob_browser` 双通道）。
2. **VPS 无头浏览器 + Playwright MCP 就绪**：
   - `goodjob-runner/src/browser-service.ts` 支持 Linux 无头自动探测（`--headless=new --disable-gpu --disable-dev-shm-usage`）；VPS 已配置 AppArmor 放行，启用无头 Chromium + Playwright MCP 支撑搜客与背调。
3. **自动流第 2 步背调深度升级（决策者邮箱优先 + 邮箱验证淘汰门禁）**：
   - 强制与手动「CLI 背调」一致（先加载团队引擎配置、CLI 2 并发、快速模式放宽至 12 轮深挖具名决策者个人邮箱），未配个人邮箱且团队启用了 Hunter/Apollo/Clearout 时自动补查；
   - 新增邮箱验证门禁（`frontend/src/auto-flow-email-gate.ts`）：按「具名决策者个人邮箱 → 普通个人邮箱 → 采购职能邮箱 → 通用角色邮箱」顺序逐一验证，任一通过即采用并写回 CRM，全部未通过自动标记「已放弃」且不进入写信与发信。
4. **首封开发信质量升级**：
   - `development-email-skill.ts` 与 `ai-engine-prompts.ts` 新增称呼清洗（剥离 `· 职位`、过滤工业区/地名/泛职位称呼）、4 种首封结构与 4 种主题轮换、禁空话清单与实证价值钩子。
5. **修复重启/升级丢配置 + 单邮箱独立退信风控与可持续解封倒计时 + 第三方验证多 Key 轮询与 Truelist.io**：
   - 修复 `server-core.ts` 启动顺序（在 MySQL 连接池就绪后再加载 `app_settings`），彻底解决升级重启后退信保护与邮箱验证密钥丢失；
   - 退信保护改为**按单个发信邮箱独立统计、独立熔断与独立倒计时**（不跨邮箱累计 20 封；倒计时精确算到旧退信滚出窗口、真正可持续发信的时刻；发信池轮换自动跳过风控邮箱），并在每个邮箱账号后实时展示今日发信、窗口退信与解封倒计时；
   - 第三方邮箱验证接入 **Truelist.io**（90 秒超时 + 灰名单映射 + 超时不误标 Key 异常），支持每个服务最多 10 个 Key 按顺序轮询、累计用量显示、命中 402/429/鉴权失败自动冷却切换与手动恢复。
6. **打通「自动获客流 → 搜客清单 → 线索管理 → 邮件中心」全链路闭环 + 邮件中心排版修复**：
   - `/api/development-email/send` 发候选信同步写回 `website_opportunities` 与触点；
   - 自动获客流发信完成后自动回流转入「线索管理」，统一资产继承（`hydrateConvertedLeadFromCandidate`）：保留全部邮箱并升级实发邮箱为主邮箱、迁移发信记录至 `leadActivities`、复制 `prospect` 背调至 `lead`、自动置为 `跟进中 / 已联系 / +3 天 10:00` 并自动补归属邮件中心未归属历史邮件；
   - 邮件中心收件/发件箱双栏最小高度提升至 `620px` 起并允许页面顺畅向下滚动放大查看；发件箱点击收件人邮箱支持按「线索（含备用邮箱）→ 客户（含备用邮箱）→ 搜客候选」三级直达详情；
   - 线上历史断链数据已完成一次性无损自愈（44 条已发信候选全部补齐并入线索、55 条邮件活动、64 份背调、48 封历史邮件补归属）。
7. **部署提速**：新增 `deploy/personal/quick-deploy.sh`（日常前/后端增量发布约 30–60 秒）并优化 `pack.sh` 内 `Dockerfile.backend` 的 `--chown` 避免全量扫描 `node_modules`。

## 3.7 2026-12-01 本轮已完成并上线功能

1. **即刻沟通（`whatsapp-plugin`）阶段一/二稳定性与安全修复 + Baileys 405/二维码修复**：
   - 合并 `whatsapp-plugin` 阶段一/二稳定性、鉴权及代理安全加固（`phase1-fixes.test.ts`、`phase2-security-stability.test.ts`）；
   - 修复 WhatsApp Baileys `fetchLatestBaileysVersion()` 返回过期版本号被服务端 `405` 拒连导致不出二维码的问题（[baileys-provider.ts](whatsapp-plugin/src/server/providers/baileys-provider.ts)：优先调用 `fetchLatestWaWebVersion()`、使用 `Browsers.macOS("Chrome")` 指纹、遇到 `405` 清空缓存版本）。
2. **退信线索新增/更换邮箱后恢复发信**：
   - 修复 `outreach-journey.ts`、`server-core.ts`：当退信线索补充备用邮箱或更换有效主邮箱后，自动解除 `bounced` 发信阻断并切换到未退信邮箱继续生成/发送开发信。
3. **线索 × WhatsApp 全链路打通**：
   - 新增前后端国家感知国际号码 E.164 归一化工具（`backend/src/phone-normalization.ts`、`frontend/src/modules/phone-normalization.ts`）及 `leads.whatsapp` 字段；
   - WhatsApp 绑定与消息收发支持 `entityType: "lead"`，线索抽屉新增 WA 聊天/记录弹窗与 AI 一键破冰话术接口；
   - 线索转为客户时自动继承 `whatsapp` 并无缝迁移绑定与历史消息；`whatsapp-followup-sync.ts` 支持自动匹配已有线索（测试见 `backend/src/lead-whatsapp-test.ts`）。
4. **AI WhatsApp 破冰话术精调**：
   - `/api/whatsapp/entities/:entityType/:entityId/icebreaker` 自动清洗个人姓名（如 `Bob_Chen` → `Bob Chen`）、避开与公司名重复的 `email_sender_name`、过滤 `General Enquiries` 等泛称呼；
   - 收紧 AI 提示词至 2–3 句 / 25–40 词，只匹配 1 个最贴合客户业务的树脂体系与优势、禁止无关应用举例与手册套话，并按决策人角色自适应收尾提问。
5. **背调「审阅完整报告 / 调整写回」修复与升级**：
   - 修复候选转线索时 `copyEntityResearch` 未重写 `payload_json` 导致写回串号回原候选的问题，并在 `GET /api/ai-background-research/:entityType/:entityId` 兜底对齐当前请求对象；
   - 修复前端写回候选后刷新列表请求 `/api/website-opportunities` 报 `404` 的问题（改为 `/api/tools/website-opportunities`）；
   - 背调写回弹窗、写回接口及自动补全全面接入 `whatsapp` 字段，并按「决策人 → 业务/技术 → 通用联系」权重排序展示多联系人号码。
6. **即刻沟通右侧栏极简聚焦改版**：
   - 新增 `GET /api/whatsapp/crm-context`，按当前会话关联的 `crmContactId` / 绑定 / E.164 号码严格隔离返回对应的客户或线索、背调摘要、跟进记录与专属待办，彻底消除未命中客户时串入其他公司待办的问题；
   - 线索态支持内联切换跟进阶段/意向、写跟进与一键转为客户；未建档号码提供一键新建线索表单；移除冗余的「渠道身份」「翻译策略」并将「AI 会话分析」收起为默认折叠区块。
7. **协作与热发布工具链完善**：
   - 仓库根目录新增 `AGENTS.md` 协作与发布规范；`deploy/personal/quick-deploy.sh` 支持在热更 `frontend` 时同步更新 `whatsapp-plugin/dist`。

## 3.8 2026-12-02 本轮已完成并上线功能

1. **线索 WhatsApp 弹窗直达「即刻沟通」对应会话并预填话术**：
   - 线索弹窗新增「进入即刻沟通（并预填）」深链联动（[leads.ts](frontend/src/modules/leads.ts)、[development-email.ts](frontend/src/modules/development-email.ts)、[App.tsx](whatsapp-plugin/src/web/App.tsx)、[WorkspacePage.tsx](whatsapp-plugin/src/web/pages/WorkspacePage.tsx)）；
   - 同时兼容官方 WhatsApp Cloud API 与 Baileys 通道，优先匹配 `crmContactId` / E.164 号码，未建聊时自动构造新会话草稿并把话术预填进输入框（不自动发送）。
2. **WhatsApp AI 破冰话术防静默回退与风格轮换优化**：
   - 对齐 `/api/whatsapp/entities/:entityType/:entityId/icebreaker` 的 `{"message": "..."}` JSON 契约，避免因 `extractJsonObject` 解析失败而静默落回静态模板；
   - 新增 4 种随机开场风格轮换、提高生成多样性（`temperature >= 0.75`）、过滤非拉丁名导致的乱码称呼，并增强行业树脂体系适配的 3 变体兜底测试（`backend/src/lead-whatsapp-test.ts`）。
3. **数据源 API Key 免费额度限额轮换、默认停用与超额继续开关**：
   - 新增 [provider-quota-guard.ts](backend/src/provider-quota-guard.ts)，为 Google Places（950/月）、Serper（2450/总量）、Brave（1950/月）、SerpApi（95/月）及 Hunter/Apollo/Clearout/PDL 预置默认限额，按 Key HMAC 指纹独立计数；
   - 修复 `provider-runtime.ts` 单 Key 也纳入限额守卫：单 Key 到额即止、多 Key 到额自动轮换，全部 Key 达限默认硬停止（`PROVIDER_QUOTA_EXHAUSTED`，零次上游调用），仅在开启「允许超出免费额度继续调用」开关后继续；
   - 复用现有 `provider_connections.quota_policy_json` 新增单行持久化 `persistProviderConnectionQuotaPolicy` 与 `PUT /api/lead-finder/source-config/:provider/quota-policy`，前端数据源中心可设置限额、周期、清零单 Key 计数与切换超额开关（测试见 `backend/src/provider-quota-guard-test.ts`）。
4. **登录页安全与体验升级（参考上游 3.6.1 并增强浏览器密码保存）**：
   - 将 [index.html](frontend/index.html) 登录面板升级为标准 `<form id="loginForm" method="post" action="/api/auth/login" autocomplete="on">`，补全 `name="username"`、`name="password"`、`type="submit"`，原生支持浏览器密码保存与回车提交；彻底移除默认超管账号密码静默预填（[events.ts](frontend/src/modules/events.ts)）；
   - 新增密码可见性切换开关（`#loginPasswordToggle`）及仅记住上次登录账号（不存密码，兼容密码登录与 MFA 验证流程）；
   - 后端 [routes/auth.ts](backend/src/routes/auth.ts) 与 [auth.ts](backend/src/auth.ts) 接入 `normalizePhone`、`findLoginUser`（支持邮箱或手机号登录，零数据库 DDL 改动）以及 `INVALID_CREDENTIALS` / `TEAM_EXPIRED` 规范错误码（测试见 `backend/src/auth-login-test.ts`）。
5. **Baileys 出码、515 重连与状态刷新提速优化**：
   - `baileys-provider.ts` 对扫码确认后触发的 `515 (restartRequired)` 改为 150ms 无退避立即重连、版本号获取超时缩至 3.5s 并于 `communication` 启动时异步预热缓存（`warmVersionCache()`）、远端 `logout()` 加 2.5s 超时兜底防止卡死重新扫码；
   - 关闭全量历史同步（`syncFullHistory: false`）减轻 384MB 容器内存压力，新增结构化生命周期日志便于排查断连 `statusCode`；前端 `useAccounts()` 在过渡态动态加速轮询至 2 秒（测试见 `whatsapp-plugin/tests/baileys-provider.test.ts`，已通过 `pack.sh` 完整打包升级线上验证）。
6. **官方 WhatsApp Web Chrome 插件（`whatsapp-chrome-extension/` v1.0.3）与直接唤起**：
   - 后端 [server-core.ts](backend/src/server-core.ts) 在生产环境放行 `chrome-extension://[a-p]{32}` CORS 请求来源，打通扩展侧栏与 CRM API 鉴权及翻译/破冰调用；
   - 清理线索管理 WhatsApp 冗余中间弹窗（`openLeadWhatsAppModal`）及即刻沟通预填死代码，点击「WhatsApp」直接通过 CRM Bridge 复用单个 `web.whatsapp.com` 页签（新增 `scripting` 权限重注入与 `2500ms` Ack 超时兜底）；
   - 修复 WhatsApp Web Lexical 编辑器下 AI 破冰话术重复插入两次的问题（异步清空 + 单次 `ClipboardEvent("paste")` + `icebreakerInFlight` 并发锁），并完善客户来信 DOM 识别、深色模式 / RTL 适配与手动/自动翻译（`译为中文` / `重译` / `译本页`）。
7. **专职翻译模型双槽位（`qwen-mt-*` + `use_translation`）**：
   - AI 配置页新增「专职翻译」勾选与 `通义千问 · 专职翻译 (qwen-mt-lite)` 预设，[ai-model-runtime.ts](backend/src/ai-model-runtime.ts) 与 [ai-model-selection.ts](backend/src/ai-model-selection.ts) 实现通用主模型与专职翻译模型双槽位并行生效，针对 `qwen-mt-*` 走单 `user` 消息 + `translation_options` 协议；
   - MySQL `ai_model_configs` 新增 `use_translation` 列（线上已同步）；移除 `whatsapp-plugin` 冗余的「AI 翻译」页签，统一由 `/api/whatsapp/internal/ai-config` 读取 CRM 专职翻译配置（测试见 `backend/src/whatsapp-translate-test.ts`）。
8. **自动获客流严格去重 +「WhatsApp 线索流」模式**：
   - 强化 `filterExistingCrmOpportunities`（[lead-finder.ts](backend/src/routes/lead-finder.ts)）：按规范化电话/WhatsApp 号码及 9 位尾号、客户/线索 `extraEmails` 与业务域名、中英括号公司别名、`outboundEmailLogs`、`prospectTouchpoints` 及历史已同步/联系候选执行跨实体去重；
   - 新增 `POST /api/auto-flow/convert-leads`（[outreach.ts](backend/src/routes/outreach.ts)）与「开发方式」选择（`邮件开发流` vs `WhatsApp 线索流`，[auto-flow.ts](frontend/src/modules/auto-flow.ts)）：WhatsApp 模式下放宽邮箱淘汰门禁，背调完成后直接转入「线索管理」并自动从背调与官网探测联系人提取/保留 `whatsapp` 与电话字段，跳过第 3–5 步开发信流程（测试见 `backend/src/auto-flow-whatsapp-dedupe-test.ts`）。
9. **热发布脚本加固**：
   - `deploy/personal/quick-deploy.sh` 增加临时 SSH ControlMaster 复用（`$TMP_DIR/ssh.sock`）与 `scp` 3 次重试，降低跨境 SSH 短时高频连接抖动失败率。

## 3.9 2026-12-03 ~ 12-04 本轮已完成并上线功能

1. **统一「企业与产品中心」AI 业务基座与侧边栏精简**：
   - 新增 [business-context.ts](backend/src/business-context.ts) 与前端顶层视图 [business-hub.ts](frontend/src/modules/business-hub.ts)，复用 `app_settings`（`business_ai_context:<teamId>`，零 DDL）存储公司详介、定位、核心优势、目标/排除市场、话术偏好与结构化产品线矩阵，支持「AI 智能预加工」、分场景（`research: 2200`、`whatsapp: 320`、`email: 720`、`search: 600`、`tender: 380`）按需路由、全产品线 `allScoredLines` 点击预览、产品线重复 ID 自动去重与停用词/占位串清理；
   - 接入全系统 6 条 AI 链路（CLI/API 背调、Lfind/CLI 获客、WhatsApp 破冰、开发信、招标日报），并在工作台新增新手配置清单；侧边栏由 56 项精简至 15 项核心入口 + 折叠「更多模块」，合并客户/供应商页内切页（测试见 `backend/src/business-context-test.ts`）。
2. **修复 CLI 开发信阶段误判与流程编造**：
   - 在 [development-email-skill.ts](backend/src/development-email-skill.ts)、[routes/mail.ts](backend/src/routes/mail.ts) 与 [server-core.ts](backend/src/server-core.ts) 新增 `resolveDevelopmentEmailWritingStage`，确保未曾联系过的已转线索/候选按 `not_contacted` 撰写首封冷开发信，并移除「已在正式流程里」误导模板与增加反编造规则。
3. **AI WhatsApp 破冰话术加固与审计落库**：
   - 修复 [routes/communication.ts](backend/src/routes/communication.ts) 中 `compactProductSummary()` 52 字符截断留下悬空 `&` / 截断词、旧背调中「CRM 未提供我方产品规格」猜测句污染我方产品定位、AI 非标准 JSON 输出透出以及非采购岗位（营销/投关/HR）误判；
   - 每次调用 `/icebreaker` 均写入系统 `logs`（`action: "whatsapp_icebreaker"`）与结构化日志，方便后台追溯生成结果与降级原因。
4. **打通线索管理 WhatsApp 联系状态自动更新 + 单页签复用根治**：
   - 在 [server-core.ts](backend/src/server-core.ts)、[routes/leads.ts](backend/src/routes/leads.ts) 与 [routes/communication.ts](backend/src/routes/communication.ts) 新增 `syncLeadStatusWithStage` 与 `markLeadContactedByChannel`，统一联动 `PATCH /api/leads/:id`、`POST /activities`、`POST /social-touch` 与 `handlePostWhatsAppEntityMessage` 的 `stage` ↔ `status` 推进；
   - Chrome 扩展升级至 `v1.0.5`（[background.js](whatsapp-chrome-extension/background.js)、[wa-content.js](whatsapp-chrome-extension/wa-content.js)、[crm-bridge.js](whatsapp-chrome-extension/crm-bridge.js)）：支持真实发信自动同步 `CRM_SOCIAL_TOUCH` 推进为「已联系 / 跟进中」，注入唯一 `BRIDGE_ID` 彻底消除扩展重载后的旧 isolated world 竞态，全量匹配 `tab.url || tab.pendingUrl` 复用已打开 WhatsApp Web 单页签，并在 [development-email.ts](frontend/src/modules/development-email.ts) / [prototype-api.ts](frontend/src/prototype-api.ts) 统一拦截裸外链、禁止已装扩展时静默降级 `window.open` 新开页，切回 `线索管理` 页自动节流刷新列表与抽屉。

## 4. Baileys（非官方 WhatsApp 通道）

- whatsapp-plugin 的生产模式原本强制 `WHATSAPP_OFFICIAL_ONLY=true`。新增显式开关 `WHATSAPP_ALLOW_UNOFFICIAL_IN_PRODUCTION`（默认关闭，不设则行为与上游一致），见 `whatsapp-plugin/src/server/config.ts`、`app.ts`，测试在 `whatsapp-plugin/tests/config.test.ts`。
- `pack.sh` 默认设 `WHATSAPP_OFFICIAL_ONLY=false` + 该开关；`GOODJOB_ALLOW_BAILEYS=false` 可关闭。
- 风险：Baileys 不是官方接口，可能被限制/封号；服务器是机房 IP，风险高于家用网络。用备用号，低频使用。通信容器内存上限 384MB，先只挂一个号。
- 登录会话存在 MySQL（用 `SESSION_MASTER_KEY` 加密），随 `backup.sh` 备份。
- **已验证并加固**：已验证 Baileys 账号创建与扫码登录；`whatsapp-plugin/src/server/providers/baileys-provider.ts` 已优先采用 `fetchLatestWaWebVersion()` + `Browsers.macOS("Chrome")`，并在握手返回 `405` 时清理版本缓存以防止断线后不出二维码。

## 5. 2026-11-19 事故：后端崩溃循环（已修）

- 现象：界面弹「需要处理 / 请求失败」。`goodjobcrm-backend-1` 状态 `Restarting`，重启 68 次。
- 原因：收件同步（IMAP，每 2 分钟）处理一封退信，往 `internal_messages` 写通知时 `related_id` 放的是完整邮件 Message-ID（`gj-<uuid>@域名`，超过 64 字符），而列是 `VARCHAR(64)`；MySQL 严格模式报 `Data too long for column 'related_id'`，`persistAll` 里是未捕获的 Promise 异常，整个进程退出，重启后又读到同一封退信。
- 止血（已在服务器执行）：`ALTER TABLE internal_messages MODIFY related_id VARCHAR(255) DEFAULT ''`。
- 源码修复：分支 `fix/internal-message-related-id`（`inbound-mail-watcher.ts` 写入前截断到 255；`mysql-store.ts` 建表改 255，并在 `ensureSchema` 里对旧库按需迁移）。**尚未随新包部署**，下次升级会带上。
- 排查套路：界面报"请求失败" → `docker ps` 看后端是否 `Restarting` → `docker logs` 看第一条 Error。
- 遗留隐患：`persistAll` 的任何一次写库失败都会让进程退出。这是上游设计，若想加固可在调度器入口捕获并记录，而不是让进程崩溃。

## 6. 待办 / 已知问题

1. **退信后「可发信」灯仍是绿色**——已在分支 `fix/bounced-eligibility-light` 修复（**未部署**）。`evaluateProspectEmailOutreachEligibility`（`backend/src/prospect-outreach-eligibility.ts`）新增第四态 `bounced`（标签「邮箱退信」，红色）：
   - 按**收件地址**判定：该团队 `outbound_email_logs` 里存在 `bounced_at` 的地址（忽略大小写）视为已退信；
   - 候选有多个邮箱时，跳过已退信的，改用下一个，仍是「可发信」；全部退信才显示「邮箱退信」；
   - 显式传入收件地址时只判定该地址；
   - 批量发信/自动发信方案/批次放行复核都走这个函数，所以不会再向已退信地址发。
   - 未覆盖：线索/客户页的手动发信（`assertCrmOutreachEligible`）仍不拦已退信地址；退信是永久记录，不区分临时退信（如邮箱已满）。
   测试：`backend/src/prospect-outreach-test.ts` 的 `testBouncedAddressTurnsEligibilityLightOff`。
2. 退信 ≠ 企业没价值。退信通知只有 "Email delivery failed <地址>"（来自发信邮箱服务商的 mailer-daemon），不含原因码。多数是猜的个人邮箱不存在，应补发其他地址（官网公开邮箱、info@/sales@、LinkedIn、电话）。
3. 发信信誉：新域名发信，目前样本里 12 封约 2 封退信（~17%）。退信率高会被邮箱服务商限速甚至停发。建议：只发已验证/官网公开的地址；检查发信域名的 SPF、DKIM、DMARC（邮箱设置页的 DKIM 区目前没配）。
4. 邮箱设置页偶尔显示为空表单（见第 7 节）：**空表单状态下不要点「保存邮箱设置」或「清空邮箱绑定」**，会把服务器上的真实配置覆盖掉。
5. 备份：还没有每日自动备份（注意避开同机其他服务的备份窗口，服务器内存约 3.6GB）；备份尚未拷到本机/异地。
6. 服务器上有未使用的 `admin_credentials.tsv`（configure.sh 生成的 50 个管理员凭据），可删，需用户确认。
7. 上游问题未提：写死密码的内置管理员（是否向上游提 issue 由用户决定）。
8. 已知无关失败：上游 `cli-warm` 测试偶发失败；另一个域名 `sdr` 子站 502 与本部署无关。

## 7. 邮箱设置保存在哪里

都在服务器 MySQL，不在浏览器里，换电脑不会丢：

- 个人默认发件邮箱（SMTP/IMAP/DKIM/签名）：`users` 表，凭据用 `SESSION_MASTER_KEY` 加密。
- 发件邮箱池（自动发信轮换用）：`sender_mailboxes` 表。
- 已发邮件与退信台账：`outbound_email_logs`；触达记录：`prospect_touchpoints`；站内通知：`internal_messages`。

页面显示空表单的原因是前端拉取个人资料失败（例如后端正在崩溃重启时打开页面），不是数据没存。刷新后应当恢复；若刷新后仍为空，先查 `users` 表对应行再排查前端。

## 8. 工作约定（维护者偏好）

- 回复用中文；密码等密钥由用户自己输入，不要代填。
- 不经批准不发送任何真实对外消息（邮件、WhatsApp 等）。
- 改动先走功能分支，用户明确说「合并」后才合并、推送。
- 动生产库（DDL、UPDATE）前先说明，等用户同意。
