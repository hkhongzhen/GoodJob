export interface RunnerConfig {
  serverUrl: string;
  runnerId: string;
  token: string;
  displayName: string;
  workspaces: string[];
  /** 同时执行的最大 CLI 任务数（1-5，默认 2） */
  concurrency?: number;
  createdAt: string;
}

export type RunnerAdapter = "codex" | "workbuddy" | "claude";

export interface RunnerIdentity {
  hostname: string;
  platform: string;
  runnerVersion: string;
  codexVersion: string;
  workbuddyVersion: string;
  claudeVersion: string;
  capabilities: string[];
  workspaces: string[];
}

export interface ClaimedTask {
  id: string;
  runnerId: string;
  adapter: RunnerAdapter;
  prompt: string;
  workspace: string;
  executionMode: "read_only" | "workspace_write";
  timeoutSeconds: number;
  status: string;
}

export interface RunnerClaim {
  task: ClaimedTask;
  leaseToken: string;
}

export interface TaskEventInput {
  eventType: "status" | "progress" | "output" | "warning" | "error";
  message: string;
  payload?: Record<string, unknown>;
}
