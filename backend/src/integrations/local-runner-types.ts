export type LocalRunnerStatus = "active" | "revoked";
export type LocalRunnerTaskStatus = "queued" | "running" | "cancelling" | "succeeded" | "failed" | "cancelled";
export type LocalRunnerExecutionMode = "read_only" | "workspace_write";
export type LocalRunnerAdapter = "codex" | "workbuddy" | "claude";

export interface LocalRunnerPairing {
  id: string;
  codeHash: string;
  teamId: string;
  ownerId: string;
  createdBy: string;
  deviceName: string;
  expiresAt: string;
  consumedAt: string;
  runnerId: string;
  createdAt: string;
}

export interface LocalRunner {
  id: string;
  teamId: string;
  ownerId: string;
  displayName: string;
  status: LocalRunnerStatus;
  tokenHash: string;
  tokenFingerprint: string;
  hostname: string;
  platform: string;
  runnerVersion: string;
  codexVersion: string;
  workbuddyVersion: string;
  claudeVersion: string;
  capabilities: string[];
  workspaces: string[];
  lastSeenAt: string;
  lastError: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string;
}

export interface LocalRunnerTask {
  id: string;
  runnerId: string;
  teamId: string;
  ownerId: string;
  createdBy: string;
  adapter: LocalRunnerAdapter;
  prompt: string;
  workspace: string;
  executionMode: LocalRunnerExecutionMode;
  timeoutSeconds: number;
  status: LocalRunnerTaskStatus;
  attemptCount: number;
  leaseHash: string;
  leaseExpiresAt: string;
  cancelRequestedAt: string;
  resultText: string;
  errorMessage: string;
  outputTruncated: boolean;
  codexThreadId: string;
  createdAt: string;
  queuedAt: string;
  startedAt: string;
  finishedAt: string;
  updatedAt: string;
}

/**
 * 轻量任务摘要：健康检查 / 排队诊断用（不带 prompt_text 与 result_text）。
 */
export interface LocalRunnerTaskBrief {
  id: string;
  adapter: LocalRunnerAdapter;
  status: string;
  errorMessage: string;
  /** 提示词前 120 字，仅用于在 UI 上说明「Runner 正在跑什么」，不用于展示任务正文 */
  promptHead: string;
  createdAt: string;
  startedAt: string;
  updatedAt: string;
}

export interface LocalRunnerTaskEvent {
  id: number;
  taskId: string;
  runnerId: string;
  teamId: string;
  ownerId: string;
  eventType: "status" | "progress" | "output" | "warning" | "error";
  message: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface LocalRunnerClaim {
  task: LocalRunnerTask;
  leaseToken: string;
}

/**
 * 单个任务在 Runner 队列中的实时位置与前方耗时（供前端展示「排队第 N 位，前方任务已运行 X 秒」）。
 */
export interface LocalRunnerTaskQueueStatus {
  taskId: string;
  runnerId: string;
  taskStatus: LocalRunnerTaskStatus;
  /** 1-based 排队位置；若任务已在执行或已结束则为 0 */
  queuePosition: number;
  /** 当前该 Runner 排队中的总任务数 */
  queuedTotal: number;
  /** 当前该 Runner 正在执行的任务数 */
  runningCount: number;
  /** 前方最早正在执行的任务已运行秒数（没有正在执行任务时为 0） */
  aheadElapsedSeconds: number;
  /** 本任务已等待（queued）或已执行（running）的秒数 */
  elapsedSeconds: number;
  /** Runner 当前是否在线 */
  runnerOnline: boolean;
}
