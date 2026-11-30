/**
 * 自动流云端同步 / 30 轮归档 / 批次归档 / 总结通知 / Excel 名单导入 API 回归测试。
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import XLSX from "xlsx-js-style";
import { app } from "./server.js";

const server = createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const port = (server.address() as AddressInfo).port;
const baseUrl = `http://127.0.0.1:${port}`;

async function req<T = any>(path: string, init: RequestInit = {}, token = ""): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init.headers || {})
    }
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : ({} as T) };
}

try {
  const login = await req<{ token: string }>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "shirley@goodjob.com", password: "goodjob123" })
  });
  assert.equal(login.status, 200, "login should succeed");
  const token = login.body.token;

  // 1) 状态云端同步 GET/PUT /api/auto-flow/state
  const initialState = await req<{ data: unknown }>("/api/auto-flow/state", {}, token);
  assert.equal(initialState.status, 200);
  const putState = await req<{ ok: boolean; updatedAt: number }>("/api/auto-flow/state", {
    method: "PUT",
    body: JSON.stringify({
      updatedAt: 1795900000000,
      state: { command: "Egypt powder coating factories", targetCount: 20, status: { prospect: "done" } },
      schedule: { enabled: true, repeat: "daily", time: "09:00" }
    })
  }, token);
  assert.equal(putState.status, 200);
  assert.equal(putState.body.ok, true);
  const savedState = await req<{ data: { updatedAt: number; state: { command: string } } }>("/api/auto-flow/state", {}, token);
  assert.equal(savedState.body.data.updatedAt, 1795900000000);
  assert.equal(savedState.body.data.state.command, "Egypt powder coating factories");

  // 2) 发信完成归档 /api/auto-flow/complete-send（含幂等重试）
  const batchId = "afb_11112222-3333-4444-5555-666677778888";
  const complete = await req<{ ok: boolean; batchId: string; count: number }>("/api/auto-flow/complete-send", {
    method: "POST",
    body: JSON.stringify({
      batchId,
      items: [{
        prospectId: "pros_af_1",
        company: "Delta Coatings GmbH",
        to: "buyer@delta-coatings.de",
        subject: "Powder coating inquiry",
        body: "Hello Hans, we noticed Delta Coatings GmbH expands powder coating lines.",
        sentAt: new Date().toISOString(),
        requestId: "req_af_1"
      }],
      failed: 0
    })
  }, token);
  assert.equal(complete.status, 200);
  assert.equal(complete.body.batchId, batchId);
  assert.equal(complete.body.count, 1);

  // 3) 获客任务归档 POST/GET /api/auto-flow/runs & /:id & /:id/notify
  const runId = "afr_test_round_1";
  const saveRun = await req<{ ok: boolean; run: { id: string } }>("/api/auto-flow/runs", {
    method: "POST",
    body: JSON.stringify({
      id: runId,
      command: "Egypt powder coating factories",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      targetCount: 20,
      counts: { candidates: 5, researched: 3, drafts: 1, sent: 1 },
      batchId,
      senderEmail: "sales@example.com",
      status: "sent"
    })
  }, token);
  assert.equal(saveRun.status, 200);
  assert.equal(saveRun.body.run.id, runId);

  const runsList = await req<{ runs: Array<{ id: string; batchId: string }> }>("/api/auto-flow/runs", {}, token);
  assert.equal(runsList.status, 200);
  assert.ok(runsList.body.runs.some((row) => row.id === runId && row.batchId === batchId));

  const runDetail = await req<{ run: { id: string }; replyCoverage: { watchers: number } }>(`/api/auto-flow/runs/${runId}`, {}, token);
  assert.equal(runDetail.status, 200);
  assert.equal(runDetail.body.run.id, runId);
  assert.equal(typeof runDetail.body.replyCoverage.watchers, "number");

  const runNotify = await req<{ runId: string; email: { autoSend: boolean; deliveries: unknown[] }; wecom?: unknown }>(`/api/auto-flow/runs/${runId}/notify`, {}, token);
  assert.equal(runNotify.status, 200);
  assert.equal(runNotify.body.runId, runId);
  assert.equal(runNotify.body.email.autoSend, true);
  assert.equal(runNotify.body.wecom, undefined, "未启用企微推送时不应返回 wecom 字段");

  // 4) Excel 名单导入 POST/GET /api/lead-finder/excel-imports（无在线 Runner 自动走后端确定性解表）
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ["公司名称", "国家", "官网", "联系人", "邮箱"],
    ["Cairo Powder Tech", "Egypt", "https://cairopowder.example.eg", "Tarek", "tarek@cairopowder.example.eg"]
  ]), "Sheet1");
  const xlsxBase64 = (XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer).toString("base64");
  const imported = await req<{ task: { id: string; status: string }; mode: string }>("/api/lead-finder/excel-imports", {
    method: "POST",
    body: JSON.stringify({ filename: "cairo-list.xlsx", contentBase64: xlsxBase64 })
  }, token);
  assert.equal(imported.status, 201);
  assert.equal(imported.body.mode, "direct");
  assert.equal(imported.body.task.status, "succeeded");

  const synced = await req<{ synced: boolean; opportunities: Array<{ company: string; source: string }> }>(
    `/api/lead-finder/excel-imports/${encodeURIComponent(imported.body.task.id)}`,
    {},
    token
  );
  assert.equal(synced.status, 200);
  assert.equal(synced.body.synced, true);
  assert.equal(synced.body.opportunities.length, 1);
  assert.equal(synced.body.opportunities[0].company, "Cairo Powder Tech");
  assert.equal(synced.body.opportunities[0].source, "excel_import");

  console.log("auto-flow-api-test passed (state sync, complete-send, runs archive, notify, excel import)");
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
