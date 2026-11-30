import assert from "node:assert/strict";
import {
  filterLogsForSenderMailbox,
  outboundBounceGuardSettings,
  outboundBounceStats,
  setOutboundBounceGuardRuntime
} from "./server-core.js";

const now = Date.parse("2026-11-22T12:00:00Z");
const day = 86_400_000;
const logs = (sent: number, bounced: number, ageDays = 1) =>
  Array.from({ length: sent }, (_, index) => ({
    sentAt: new Date(now - ageDays * day).toISOString(),
    bouncedAt: index < bounced ? new Date(now - ageDays * day + 1000).toISOString() : undefined
  }));

// 默认（env 兜底）：开启、10%、7 天、20 封
setOutboundBounceGuardRuntime("");
assert.deepEqual(
  { ...outboundBounceGuardSettings(), source: undefined },
  { enabled: true, maxBouncePercent: 10, windowDays: 7, minSample: 20, source: undefined }
);
const triggeredStats = outboundBounceStats(logs(26, 3), now);
assert.equal(triggeredStats.triggered, true, "26 封 3 退 = 11.5% 应触发");
assert.ok(triggeredStats.unlockAt, "触发风控时应给出预计解除时间");
assert.ok(triggeredStats.unlockInMs > 0, "触发风控时解除倒计时应大于 0");
// 1 天前发的 26 封（含 3 退），7 天窗口 => 6 天后最早批次移出窗口解除风控
assert.equal(triggeredStats.unlockInMs, 6 * day);
const notTriggered = outboundBounceStats(logs(19, 3), now);
assert.equal(notTriggered.triggered, false, "样本不足 20 封不判定");
assert.equal(notTriggered.unlockAt, "");
assert.equal(notTriggered.unlockInMs, 0);

// 混合时间：6.99 天前 1 封正常信（10 分钟后滑出窗口）+ 5 天前 2 封退信 + 1 天前 17 封正常信（共 20 封、2 退 = 10% 触发）
// 10 分钟后虽然样本暂时跌到 19 封，但仍有 2 封退信（再发 1 封就立刻 2/20 = 10% 重新熔断），
// 因此可持续发信解除时间必须算到 2 天后（首封退信滚出窗口、退信率降到 1/20 = 5% < 10%），而不是 10 分钟！
const sustainableLogs = [
  { sentAt: new Date(now - 7 * day + 10 * 60_000).toISOString() },
  ...Array.from({ length: 2 }, () => ({ sentAt: new Date(now - 5 * day).toISOString(), bouncedAt: new Date(now - 5 * day + 1000).toISOString() })),
  ...Array.from({ length: 17 }, () => ({ sentAt: new Date(now - 1 * day).toISOString() }))
];
const sustainableStats = outboundBounceStats(sustainableLogs, now);
assert.equal(sustainableStats.triggered, true);
assert.equal(sustainableStats.unlockInMs, 2 * day, "解除倒计时必须算到退信滚出窗口、真正可持续发信的时刻");

// 单邮箱独立统计：两个邮箱各 10 封不得合并成 20 封触发；A 邮箱风控不得连累 B 邮箱
const twoMailboxLogs = [
  ...Array.from({ length: 10 }, () => ({ senderEmail: "sales@a.org", sentAt: new Date(now - day).toISOString() })),
  ...Array.from({ length: 10 }, (_, idx) => ({
    senderEmail: "sales@b.top",
    sentAt: new Date(now - day).toISOString(),
    bouncedAt: idx < 2 ? new Date(now - day + 1000).toISOString() : undefined
  }))
];
const logsA = filterLogsForSenderMailbox(twoMailboxLogs, "sales@a.org", "sales@a.org");
const logsB = filterLogsForSenderMailbox(twoMailboxLogs, "sales@b.top", "sales@a.org");
assert.equal(logsA.length, 10);
assert.equal(logsB.length, 10);
assert.equal(outboundBounceStats(logsA, now).triggered, false, "A 邮箱仅 10 封且 0 退信，不应触发");
assert.equal(outboundBounceStats(logsB, now).triggered, false, "B 邮箱仅 10 封不足单箱最小样本 20，不应与 A 合并累计");

const isolatedTriggerLogs = [
  ...Array.from({ length: 20 }, () => ({ senderEmail: "sales@a.org", sentAt: new Date(now - day).toISOString() })),
  ...Array.from({ length: 20 }, (_, idx) => ({
    senderEmail: "sales@b.top",
    sentAt: new Date(now - day).toISOString(),
    bouncedAt: idx < 3 ? new Date(now - day + 1000).toISOString() : undefined
  }))
];
assert.equal(
  outboundBounceStats(filterLogsForSenderMailbox(isolatedTriggerLogs, "sales@a.org", "sales@a.org"), now).triggered,
  false,
  "B 邮箱触发退信风控不得影响 0 退信的 A 邮箱"
);
assert.equal(
  outboundBounceStats(filterLogsForSenderMailbox(isolatedTriggerLogs, "sales@b.top", "sales@a.org"), now).triggered,
  true,
  "B 邮箱达到单箱 20 封且退信率 15% 应独立触发"
);

// 调高阈值：11.5% < 15% 放行
setOutboundBounceGuardRuntime(JSON.stringify({ enabled: true, maxBouncePercent: 15, windowDays: 7, minSample: 20 }));
assert.equal(outboundBounceStats(logs(26, 3), now).triggered, false);
assert.equal(outboundBounceGuardSettings().source, "app_settings");

// 关闭：再高的退信率也放行，但统计照常给出
setOutboundBounceGuardRuntime(JSON.stringify({ enabled: false, maxBouncePercent: 10, windowDays: 7, minSample: 1 }));
const off = outboundBounceStats(logs(10, 9), now);
assert.equal(off.triggered, false);
assert.equal(off.bounced, 9);

// 窗口外的退信不计入
setOutboundBounceGuardRuntime(JSON.stringify({ enabled: true, maxBouncePercent: 10, windowDays: 3, minSample: 1 }));
assert.equal(outboundBounceStats([...logs(5, 5, 10), ...logs(5, 0, 1)], now).triggered, false);

// 坏数据回落 env
setOutboundBounceGuardRuntime("{not json");
assert.equal(outboundBounceGuardSettings().source, "env");

setOutboundBounceGuardRuntime("");
console.log("Outbound bounce guard tests passed");
process.exit(0);
