import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_KEEPALIVE_INTERVAL_MS,
  MIN_ACCOUNT_STAGGER_MS,
  MIN_KEEPALIVE_INTERVAL_MS,
  MIN_OVERDUE_DELAY_MS,
  MAX_OVERDUE_DELAY_MS,
  applyAccountStagger,
  pickNextDueKeepalive,
  pickNextKeepaliveIntervalMs,
  reconcileKeepaliveSchedule,
  rescheduleAccountAfterActivity,
  rescheduleAccountAfterTransientError,
  wasRecentlyTouched,
  type KeepaliveScheduleState,
} from "../lib/keepalive.ts";

describe("keepalive scheduling", () => {
  it("generates varied intervals strictly within 3 to 10 days", () => {
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };

    const results = new Set<number>();
    for (let i = 0; i < 20; i += 1) {
      const interval = pickNextKeepaliveIntervalMs(rand);
      assert.ok(interval >= MIN_KEEPALIVE_INTERVAL_MS, `too short: ${interval}`);
      assert.ok(interval <= MAX_KEEPALIVE_INTERVAL_MS, `too long: ${interval}`);
      results.add(interval);
    }
    assert.ok(results.size >= 15, `expected varied intervals, got ${results.size} distinct`);
  });

  it("staggers accounts so no two accounts fire within 4 hours of each other", () => {
    const base = 1_800_000_000_000;
    const staggered = applyAccountStagger(base + 30 * 60_000, [base], () => 0.5);
    assert.ok(
      staggered - base >= MIN_ACCOUNT_STAGGER_MS,
      `expected >= 4h spacing, got ${(staggered - base) / 3600_000}h`,
    );
  });

  it("spreads overdue entries on startup/wake and staggers multiple overdue accounts", () => {
    const now = 1_800_000_000_000;
    const initial: KeepaliveScheduleState = {
      version: 1,
      entries: {
        acc_1: { nextAtMs: now - 60_000, lastRunAtMs: null, lastError: null },
        acc_2: { nextAtMs: now - 120_000, lastRunAtMs: null, lastError: null },
      },
    };
    const { state, changed } = reconcileKeepaliveSchedule({
      state: initial,
      readyAccountIds: ["acc_1", "acc_2"],
      nowMs: now,
      spreadOverdue: true,
      rand: () => 0.5,
    });
    assert.equal(changed, true);
    const delay1 = state.entries.acc_1!.nextAtMs - now;
    const delay2 = state.entries.acc_2!.nextAtMs - now;
    assert.ok(delay1 >= MIN_OVERDUE_DELAY_MS && delay1 <= MAX_OVERDUE_DELAY_MS);
    assert.ok(
      Math.abs(state.entries.acc_2!.nextAtMs - state.entries.acc_1!.nextAtMs) >= MIN_ACCOUNT_STAGGER_MS,
      "multiple overdue accounts should be staggered at least 4h apart",
    );
    assert.ok(delay2 > delay1);
  });

  it("skips the currently active account when picking the next due keepalive", () => {
    const now = 1_800_000_000_000;
    const state: KeepaliveScheduleState = {
      version: 1,
      entries: {
        acc_active: { nextAtMs: now + 1_000, lastRunAtMs: null, lastError: null },
        acc_idle: { nextAtMs: now + 50_000, lastRunAtMs: null, lastError: null },
      },
    };
    const due = pickNextDueKeepalive({
      state,
      readyAccountIds: ["acc_active", "acc_idle"],
      activeAccountId: "acc_active",
    });
    assert.deepEqual(due, { accountId: "acc_idle", dueAtMs: now + 50_000 });
  });

  it("reschedules after activity and transient errors cleanly", () => {
    const now = 1_800_000_000_000;
    const base: KeepaliveScheduleState = { version: 1, entries: {} };
    const afterAct = rescheduleAccountAfterActivity({
      state: base,
      accountId: "acc_1",
      nowMs: now,
      markRun: true,
      rand: () => 0.3,
    });
    assert.equal(afterAct.entries.acc_1?.lastRunAtMs, now);
    assert.ok(afterAct.entries.acc_1!.nextAtMs - now >= MIN_KEEPALIVE_INTERVAL_MS);

    const afterErr = rescheduleAccountAfterTransientError({
      state: afterAct,
      accountId: "acc_1",
      nowMs: now,
      error: "host offline",
      rand: () => 0.2,
    });
    assert.equal(afterErr.entries.acc_1?.lastError, "host offline");
    assert.ok(afterErr.entries.acc_1!.nextAtMs > now);
    assert.equal(wasRecentlyTouched(now - 60_000, now), true);
    assert.equal(wasRecentlyTouched(now - 48 * 3600_000, now), false);
  });
});
