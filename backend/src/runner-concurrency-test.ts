import assert from "node:assert/strict";
import { LocalRunnerService } from "./integrations/local-runner-service.js";
import type { CompleteLocalRunnerTaskInput, ConsumePairingInput, LocalRunnerRepository, LocalRunnerVisibility } from "./integrations/local-runner-repository.js";
import type {
  LocalRunner,
  LocalRunnerPairing,
  LocalRunnerTask,
  LocalRunnerTaskBrief,
  LocalRunnerTaskEvent,
  LocalRunnerTaskQueueStatus
} from "./integrations/local-runner-types.js";
import { formatEngineCliQueueLabel } from "./ai-engine-service.js";
import type { SessionUser } from "./types.js";

/**
 * 内存版 LocalRunnerRepository：严格复刻 MysqlLocalRunnerRepository 的并发领取上限、
 * 队列排序（queued_at ASC）与精确排队位置计算，用于在无外部 MySQL 时验证多并发与排队收尾闭环。
 */
class MemoryLocalRunnerRepository implements LocalRunnerRepository {
  pairings = new Map<string, LocalRunnerPairing>();
  runners = new Map<string, LocalRunner>();
  tasks = new Map<string, LocalRunnerTask>();
  events: LocalRunnerTaskEvent[] = [];
  private nextEventId = 1;

  async createPairing(pairing: LocalRunnerPairing) {
    this.pairings.set(pairing.id, { ...pairing });
  }

  async consumePairing(input: ConsumePairingInput) {
    const nowMs = Date.now();
    const pairing = [...this.pairings.values()].find((p) =>
      p.codeHash === input.codeHash && !p.consumedAt && new Date(p.expiresAt).getTime() > nowMs
    );
    if (!pairing) return null;
    const nowIso = new Date().toISOString();
    pairing.consumedAt = nowIso;
    pairing.runnerId = input.runner.id;
    this.runners.set(input.runner.id, {
      ...input.runner,
      teamId: pairing.teamId,
      ownerId: pairing.ownerId,
      lastSeenAt: nowIso
    });
    return { ...pairing };
  }

  async getRunner(id: string) {
    const runner = this.runners.get(id);
    return runner ? { ...runner } : null;
  }

  async listRunners(visibility: LocalRunnerVisibility) {
    return [...this.runners.values()].filter((r) =>
      r.teamId === visibility.teamId && (!visibility.ownerIds?.length || visibility.ownerIds.includes(r.ownerId))
    );
  }

  async touchRunner(id: string, input: Partial<Pick<LocalRunner, "hostname" | "platform" | "runnerVersion" | "codexVersion" | "workbuddyVersion" | "claudeVersion" | "capabilities" | "workspaces" | "lastError">>) {
    const runner = this.runners.get(id);
    if (!runner || runner.status !== "active") return false;
    Object.assign(runner, Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)), {
      lastSeenAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    return true;
  }

  async revokeRunner(id: string) {
    const runner = this.runners.get(id);
    if (!runner || runner.status !== "active") return false;
    runner.status = "revoked";
    runner.revokedAt = new Date().toISOString();
    return true;
  }

  async createTask(task: LocalRunnerTask) {
    this.tasks.set(task.id, { ...task });
  }

  async getTask(id: string) {
    const task = this.tasks.get(id);
    return task ? { ...task } : null;
  }

  async listTasks(visibility: LocalRunnerVisibility, runnerId = "", limit = 100) {
    return [...this.tasks.values()]
      .filter((t) =>
        t.teamId === visibility.teamId
        && (!visibility.ownerIds?.length || visibility.ownerIds.includes(t.ownerId))
        && (!runnerId || t.runnerId === runnerId)
      )
      .slice(0, limit);
  }

  async listTaskBriefs(runnerId: string, limit = 8): Promise<LocalRunnerTaskBrief[]> {
    return [...this.tasks.values()]
      .filter((t) => t.runnerId === runnerId)
      .slice(0, limit)
      .map((t) => ({
        id: t.id, adapter: t.adapter, status: t.status, errorMessage: t.errorMessage,
        promptHead: t.prompt.slice(0, 120), createdAt: t.createdAt, startedAt: t.startedAt, updatedAt: t.updatedAt
      }));
  }

  async countActiveTasks(runnerId: string) {
    return [...this.tasks.values()].filter((t) => t.runnerId === runnerId && (t.status === "running" || t.status === "cancelling")).length;
  }

  async getTaskQueueStatus(taskId: string): Promise<Omit<LocalRunnerTaskQueueStatus, "runnerOnline"> | null> {
    const current = this.tasks.get(taskId);
    if (!current) return null;
    const activeAndQueued = [...this.tasks.values()]
      .filter((t) => t.runnerId === current.runnerId && (t.status === "queued" || t.status === "running" || t.status === "cancelling"))
      .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.id.localeCompare(b.id));
    const running = activeAndQueued.filter((t) => t.status === "running" || t.status === "cancelling");
    const queued = activeAndQueued.filter((t) => t.status === "queued");
    const queuePosition = current.status === "queued" ? Math.max(1, queued.findIndex((t) => t.id === current.id) + 1) : 0;
    const nowMs = Date.now();
    const earliestStart = running
      .map((t) => new Date(t.startedAt || t.queuedAt || t.createdAt).getTime())
      .filter((ms) => Number.isFinite(ms) && ms > 0)
      .reduce((min, ms) => (min === 0 ? ms : Math.min(min, ms)), 0);
    const aheadElapsedSeconds = earliestStart > 0 ? Math.max(0, Math.floor((nowMs - earliestStart) / 1000)) : 0;
    const selfBase = current.status === "running" || current.status === "cancelling"
      ? new Date(current.startedAt || current.queuedAt || current.createdAt).getTime()
      : current.status === "queued"
        ? new Date(current.queuedAt || current.createdAt).getTime()
        : 0;
    const elapsedSeconds = selfBase > 0 ? Math.max(0, Math.floor((nowMs - selfBase) / 1000)) : 0;
    return {
      taskId: current.id,
      runnerId: current.runnerId,
      taskStatus: current.status,
      queuePosition,
      queuedTotal: queued.length,
      runningCount: running.length,
      aheadElapsedSeconds,
      elapsedSeconds
    };
  }

  async claimTask(runnerId: string, leaseHash: string, leaseExpiresAt: string, maxConcurrency = 1) {
    const runner = this.runners.get(runnerId);
    if (!runner || runner.status !== "active") return null;
    const limit = Math.max(1, Math.min(5, Math.floor(maxConcurrency)));
    const active = await this.countActiveTasks(runnerId);
    if (active >= limit) return null;
    const next = [...this.tasks.values()]
      .filter((t) => t.runnerId === runnerId && t.status === "queued")
      .sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.id.localeCompare(b.id))[0];
    if (!next) return null;
    const nowIso = new Date().toISOString();
    next.status = "running";
    next.attemptCount += 1;
    next.leaseHash = leaseHash;
    next.leaseExpiresAt = leaseExpiresAt;
    next.startedAt = next.startedAt || nowIso;
    next.updatedAt = nowIso;
    return { ...next };
  }

  async heartbeatTask(taskId: string, runnerId: string, leaseHash: string, leaseExpiresAt: string) {
    const task = this.tasks.get(taskId);
    if (!task || task.runnerId !== runnerId || task.leaseHash !== leaseHash || !["running", "cancelling"].includes(task.status)) {
      return { ok: false, cancelRequested: false };
    }
    task.leaseExpiresAt = leaseExpiresAt;
    return { ok: true, cancelRequested: task.status === "cancelling" };
  }

  async completeTask(input: CompleteLocalRunnerTaskInput) {
    const task = this.tasks.get(input.taskId);
    if (!task || task.runnerId !== input.runnerId || task.leaseHash !== input.leaseHash || !["running", "cancelling"].includes(task.status)) {
      return false;
    }
    const nowIso = new Date().toISOString();
    task.status = input.status;
    task.resultText = input.resultText;
    task.errorMessage = input.errorMessage;
    task.outputTruncated = input.outputTruncated;
    task.codexThreadId = input.codexThreadId;
    task.leaseHash = "";
    task.leaseExpiresAt = "";
    task.finishedAt = nowIso;
    task.updatedAt = nowIso;
    return true;
  }

  async cancelTask(id: string) {
    const task = this.tasks.get(id);
    if (!task) return null;
    task.status = task.status === "queued" ? "cancelled" : "cancelling";
    return { ...task };
  }

  async appendEvent(event: Omit<LocalRunnerTaskEvent, "id">) {
    await this.appendEvents([event]);
  }

  async appendEvents(events: Array<Omit<LocalRunnerTaskEvent, "id">>) {
    for (const event of events) {
      this.events.push({ ...event, id: this.nextEventId++ });
    }
  }

  async listTaskEvents(taskId: string, limit = 200) {
    return this.events.filter((e) => e.taskId === taskId).slice(0, limit);
  }

  async recoverStaleTasks() {
    // 测试里不触发过期
  }
}

async function run() {
  const repo = new MemoryLocalRunnerRepository();
  const service = new LocalRunnerService(repo);
  const actor: SessionUser = {
    id: "user_1",
    email: "sales@example.com",
    name: "测试业务员",
    role: "admin",
    teamId: "team_1"
  };

  const pairing = await service.createPairing(actor, "MacBook Pro");
  const paired = await service.pair({
    code: pairing.pairingCode,
    displayName: "MacBook Pro · WorkBuddy",
    hostname: "mac-local",
    platform: "darwin",
    runnerVersion: "0.1.0",
    codexVersion: "",
    workbuddyVersion: "2.185.0",
    capabilities: ["workbuddy"],
    workspaces: ["/workspace"]
  });
  const runner = (await repo.getRunner(paired.runner.id))!;

  // 1) 单并发兼容：不传 maxConcurrency 时最多领取 1 个任务
  const singleA = await service.createTask(actor, {
    runnerId: runner.id, adapter: "workbuddy", prompt: "single A", workspace: "/workspace",
    executionMode: "read_only", timeoutSeconds: 120
  });
  const singleB = await service.createTask(actor, {
    runnerId: runner.id, adapter: "workbuddy", prompt: "single B", workspace: "/workspace",
    executionMode: "read_only", timeoutSeconds: 120
  });
  repo.tasks.get(singleA.id)!.queuedAt = new Date(Date.now() - 20).toISOString();
  repo.tasks.get(singleB.id)!.queuedAt = new Date(Date.now() - 10).toISOString();
  const firstSingleClaim = await service.claim(runner);
  const secondSingleClaim = await service.claim(runner);
  assert.ok(firstSingleClaim && !secondSingleClaim, "默认不传 maxConcurrency 时必须保持单并发（至多 1 个活跃任务）");
  assert.equal(firstSingleClaim.task.id, singleA.id, "FIFO 应先领取较早入队的 singleA");
  // 验证 singleB 排队位置 = 1，前方 1 个任务正在执行
  const singleBQueue = await service.taskQueueStatus(actor, singleB.id);
  assert.ok(singleBQueue);
  assert.equal(singleBQueue.taskStatus, "queued");
  assert.equal(singleBQueue.queuePosition, 1);
  assert.equal(singleBQueue.runningCount, 1);
  assert.equal(singleBQueue.runnerOnline, true);
  assert.match(formatEngineCliQueueLabel({
    status: singleBQueue.taskStatus,
    queuePosition: singleBQueue.queuePosition,
    runningCount: singleBQueue.runningCount,
    aheadElapsedSeconds: 62,
    elapsedSeconds: 10,
    runnerOnline: true
  }), /排队第 1 位，前方任务已运行 62 秒/u);
  // 清理单并发用例的两个任务
  await service.complete(runner, firstSingleClaim.task.id, firstSingleClaim.leaseToken, {
    status: "succeeded", resultText: '{"ok":"singleA"}', errorMessage: "", outputTruncated: false, codexThreadId: ""
  });
  const singleBClaim = await service.claim(runner);
  assert.equal(singleBClaim?.task.id, singleB.id);
  await service.complete(runner, singleBClaim!.task.id, singleBClaim!.leaseToken, {
    status: "succeeded", resultText: '{"ok":"singleB"}', errorMessage: "", outputTruncated: false, codexThreadId: ""
  });

  // 2) 多并发（maxConcurrency = 2）+ 4 个连续排队任务：验证全部完成并回传各自结果
  const batchIds: string[] = [];
  for (let i = 1; i <= 4; i += 1) {
    const t = await service.createTask(actor, {
      runnerId: runner.id,
      adapter: "workbuddy",
      prompt: `research company ${i}`,
      workspace: "/workspace",
      executionMode: "read_only",
      timeoutSeconds: 180
    });
    // 稍微错开 queuedAt，确保严格 FIFO 顺序
    const stored = repo.tasks.get(t.id)!;
    stored.queuedAt = new Date(Date.now() + i * 10).toISOString();
    batchIds.push(t.id);
  }

  // 第一波并发领取：3 次 claim(2) 只能拿到前 2 个，第 3 次返回 null
  const wave1A = await service.claim(runner, { maxConcurrency: 2 });
  const wave1B = await service.claim(runner, { maxConcurrency: 2 });
  const wave1Overflow = await service.claim(runner, { maxConcurrency: 2 });
  assert.equal(wave1A?.task.id, batchIds[0], "第 1 个任务应被并发槽位 1 领取");
  assert.equal(wave1B?.task.id, batchIds[1], "第 2 个任务应被并发槽位 2 领取");
  assert.equal(wave1Overflow, null, "达到并发上限 2 时不得继续领取第 3 个任务");

  // 检查第 3、第 4 个任务的精确排队位置
  const q3 = await service.taskQueueStatus(actor, batchIds[2]);
  const q4 = await service.taskQueueStatus(actor, batchIds[3]);
  assert.equal(q3?.queuePosition, 1, "第 3 个任务应排在队列第 1 位");
  assert.equal(q3?.runningCount, 2, "前方应有 2 个任务并发执行中");
  assert.equal(q3?.queuedTotal, 2, "总排队数应为 2");
  assert.equal(q4?.queuePosition, 2, "第 4 个任务应排在队列第 2 位");
  assert.equal(q4?.runningCount, 2);
  const label4 = formatEngineCliQueueLabel({
    status: q4!.taskStatus,
    queuePosition: q4!.queuePosition,
    runningCount: q4!.runningCount,
    aheadElapsedSeconds: 45,
    elapsedSeconds: 12,
    runnerOnline: true
  });
  assert.equal(label4, "排队第 2 位，前方 2 个任务正在执行（最早已运行 45 秒）");

  // 槽位 1 完成 task-1 → 立刻补领 task-3，此时 task-4 往前推进到第 1 位
  await service.complete(runner, wave1A!.task.id, wave1A!.leaseToken, {
    status: "succeeded",
    resultText: JSON.stringify({ companyName: "Company 1", score: 81 }),
    errorMessage: "",
    outputTruncated: false,
    codexThreadId: ""
  });
  const wave2A = await service.claim(runner, { maxConcurrency: 2 });
  assert.equal(wave2A?.task.id, batchIds[2], "空出 1 个并发槽位后应立即领取排第 1 位的第 3 个任务");
  const q4AfterAdvance = await service.taskQueueStatus(actor, batchIds[3]);
  assert.equal(q4AfterAdvance?.queuePosition, 1, "第 3 个任务开始执行后，第 4 个任务应前移为排队第 1 位");

  // 槽位 2 完成 task-2 → 立刻补领 task-4
  await service.complete(runner, wave1B!.task.id, wave1B!.leaseToken, {
    status: "succeeded",
    resultText: JSON.stringify({ companyName: "Company 2", score: 82 }),
    errorMessage: "",
    outputTruncated: false,
    codexThreadId: ""
  });
  const wave2B = await service.claim(runner, { maxConcurrency: 2 });
  assert.equal(wave2B?.task.id, batchIds[3], "空出第 2 个并发槽位后应立即领取第 4 个任务");

  // 完成剩余的 task-3 和 task-4
  await service.complete(runner, wave2A!.task.id, wave2A!.leaseToken, {
    status: "succeeded",
    resultText: JSON.stringify({ companyName: "Company 3", score: 83 }),
    errorMessage: "",
    outputTruncated: false,
    codexThreadId: ""
  });
  await service.complete(runner, wave2B!.task.id, wave2B!.leaseToken, {
    status: "succeeded",
    resultText: JSON.stringify({ companyName: "Company 4", score: 84 }),
    errorMessage: "",
    outputTruncated: false,
    codexThreadId: ""
  });

  // 终态断言：全部 4 个排队任务均成功落盘并返回各自独立结果
  for (let i = 0; i < batchIds.length; i += 1) {
    const detail = await service.task(actor, batchIds[i]);
    assert.equal(detail.task.status, "succeeded", `任务 ${i + 1} 必须最终成功`);
    const parsed = JSON.parse(detail.task.resultText) as { companyName: string; score: number };
    assert.equal(parsed.companyName, `Company ${i + 1}`, `任务 ${i + 1} 返回结果必须对应本人，不得串单`);
    assert.equal(parsed.score, 81 + i);
  }
  assert.equal(await service.activeTaskCount(actor, runner.id), 0, "全部完成后活跃任务数必须归零");
  assert.equal(await service.claim(runner, { maxConcurrency: 2 }), null, "队列清空后再 claim 必须返回 null");

  console.log(JSON.stringify({
    ok: true,
    singleConcurrencyBackwardCompatible: true,
    multiConcurrencyVerified: true,
    queuePositionsVerified: true,
    allQueuedTasksCompletedCount: batchIds.length
  }));
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
