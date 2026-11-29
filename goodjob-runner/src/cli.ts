#!/usr/bin/env node
import { hostname } from "node:os";
import { codexCodeModeHost, resolveCodexBinary } from "./codex-adapter.js";
import { resolveWorkbuddyBinary } from "./workbuddy-adapter.js";
import { resolveClaudeBinary } from "./claude-adapter.js";
import { browserServiceConfiguration, isBrowserCdpReady, isBrowserMcpReady, startBrowserService } from "./browser-service.js";
import { GoodJobRunnerClient } from "./client.js";
import { clampRunnerConcurrency, loadConfig, normalizeServerUrl, normalizeWorkspace, resolveRunnerConcurrency, runnerConfigPath, saveConfig } from "./config.js";
import { detectClaudeVersion, detectCodexVersion, detectWorkbuddyVersion, runnerCliIssue, runnerIdentity, RUNNER_VERSION, runOneClaim, startRunner } from "./runner.js";

function values(args: string[], name: string) {
  const found: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1]) found.push(args[index + 1]);
    if (args[index].startsWith(`${name}=`)) found.push(args[index].slice(name.length + 1));
  }
  return found;
}

const value = (args: string[], name: string) => values(args, name).at(-1) || "";

function usage() {
  console.log(`GoodJob Local Runner ${RUNNER_VERSION}

用法：
  goodjob-runner pair --server <CRM地址> --code <配对码> --workspace <绝对路径> [--workspace <路径>] [--concurrency <1-5>]
  goodjob-runner start [--concurrency <1-5>]
  goodjob-runner concurrency <1-5>
  goodjob-runner once
  goodjob-runner status
  goodjob-runner doctor`);
}

async function main() {
  const [command = "help", ...args] = process.argv.slice(2);
  if (["help", "--help", "-h"].includes(command)) { usage(); return; }
  if (command === "pair") {
    const serverUrl = normalizeServerUrl(value(args, "--server"));
    const code = value(args, "--code").trim();
    const rawWorkspaces = values(args, "--workspace");
    if (!code || !rawWorkspaces.length) throw new Error("配对需要 --code 和至少一个 --workspace");
    const workspaces = [...new Set(await Promise.all(rawWorkspaces.map(normalizeWorkspace)))];
    const identity = await runnerIdentity(workspaces);
    if (!identity.codexVersion && !identity.workbuddyVersion && !identity.claudeVersion) {
      throw new Error("本机未检测到 Codex CLI、WorkBuddy CLI 或 Claude Code CLI，请先安装其中之一");
    }
    const cliLabel = [
      identity.codexVersion ? "Codex" : "",
      identity.workbuddyVersion ? "WorkBuddy" : "",
      identity.claudeVersion ? "Claude" : ""
    ].filter(Boolean).join(" + ");
    const displayName = value(args, "--name") || `${hostname()} · ${cliLabel}`;
    const rawConcurrency = value(args, "--concurrency");
    const concurrency = rawConcurrency ? clampRunnerConcurrency(rawConcurrency) : undefined;
    const client = new GoodJobRunnerClient({ serverUrl });
    const paired = await client.pair({ ...identity, code, displayName });
    await saveConfig({
      serverUrl,
      runnerId: paired.runner.id,
      token: paired.token,
      displayName: paired.runner.displayName,
      workspaces,
      ...(concurrency ? { concurrency } : {}),
      createdAt: new Date().toISOString()
    });
    console.log(`配对成功：${paired.runner.displayName}`);
    console.log(`授权目录：${workspaces.join(", ")}`);
    console.log(`并发上限：${resolveRunnerConcurrency({ concurrency })}（可用 goodjob-runner concurrency <1-5> 调整）`);
    console.log(`配置文件：${runnerConfigPath()}`);
    return;
  }

  const config = await loadConfig();
  if (command === "concurrency") {
    const raw = args[0] || value(args, "--value");
    if (!raw) {
      console.log(`当前并发数：${resolveRunnerConcurrency(config)}（支持 1-5，执行 goodjob-runner concurrency <1-5> 修改）`);
      return;
    }
    const next = clampRunnerConcurrency(raw);
    await saveConfig({ ...config, concurrency: next });
    console.log(`已将并发上限保存为 ${next}（配置文件：${runnerConfigPath()}），重启 Runner 后生效`);
    return;
  }
  if (command === "status" || command === "doctor") {
    const codexVersion = await detectCodexVersion();
    const codexBinary = resolveCodexBinary();
    const workbuddyVersion = await detectWorkbuddyVersion();
    const workbuddyBinary = resolveWorkbuddyBinary();
    const claudeVersion = await detectClaudeVersion();
    const claudeBinary = resolveClaudeBinary();
    const client = new GoodJobRunnerClient({ serverUrl: config.serverUrl, token: config.token });
    // 上报时带上 CLI 故障原因：`goodjob-runner status` 往往就是用户发现"CLI 到底能不能用"时跑的命令，
    // 顺手把结论同步给 CRM，集成中心和新增客户弹窗就能显示同一份原因。
    const state = await client.heartbeat({ ...(await runnerIdentity(config.workspaces)), lastError: runnerCliIssue() });
    console.log(`CRM：${config.serverUrl}`);
    console.log(`设备：${config.displayName}`);
    console.log(`Codex：${codexVersion || "未检测到"}`);
    console.log(`WorkBuddy CLI：${workbuddyVersion || "未检测到"}`);
    console.log(`WorkBuddy CLI 执行文件：${workbuddyBinary}`);
    console.log(`Claude Code CLI：${claudeVersion || "未检测到"}`);
    console.log(`Claude Code CLI 执行文件：${claudeBinary}`);
    // CLI 账号可以随时在外部切换（workbuddy switch 之类），CRM 只关心"这台机器上 CLI 到底能不能用"。
    // 探测失败时把原因打出来，省得用户去猜是没装、没登录还是符号链接悬空。
    const cliIssue = runnerCliIssue();
    if (cliIssue) console.log(`CLI 故障：${cliIssue}`);
    if (command === "doctor") {
      const browser = browserServiceConfiguration();
      console.log(`执行文件：${codexBinary}`);
      console.log(`工具宿主：${codexCodeModeHost(codexBinary) || "缺失（终端与浏览器工具不可用）"}`);
      console.log(`独立浏览器：${await isBrowserMcpReady(browser) ? "运行中" : "未运行（启动 Runner 后自动运行）"}`);
      console.log(`独立 Chrome：${await isBrowserCdpReady(browser) ? "运行中" : "未运行"}`);
      console.log(`浏览器 MCP：${browser.url}`);
      console.log(`Chrome CDP：${browser.cdpUrl}（仅本机）`);
      console.log(`浏览器资料：${browser.dataDir}`);
    }
    console.log(`目录：${config.workspaces.join(", ")}`);
    console.log(`并发上限：${resolveRunnerConcurrency(config)}（支持 1-5，可通过 --concurrency / GOODJOB_RUNNER_CONCURRENCY 调整）`);
    console.log(`连接：${state.ok ? "正常" : "异常"}`);
    return;
  }
  if (command === "once") {
    const identity = await runnerIdentity(config.workspaces);
    const browserService = identity.capabilities.includes("codex") ? await startBrowserService() : null;
    try {
      console.log(await runOneClaim(config, undefined, browserService?.configuration.url || "", resolveRunnerConcurrency(config)) ? "任务执行完成" : "当前没有待执行任务");
    } finally {
      await browserService?.stop();
    }
    return;
  }
  if (command === "start") {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const rawConcurrency = value(args, "--concurrency");
    const concurrency = resolveRunnerConcurrency(config, rawConcurrency || undefined);
    console.log(`GoodJob Runner 已连接 ${config.serverUrl}（并发 ${concurrency}），等待任务...`);
    await startRunner(config, controller.signal, { concurrency });
    return;
  }
  usage();
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Runner 启动失败");
  process.exitCode = 1;
});
