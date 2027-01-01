import { randomBytes } from "node:crypto";

export const MIN_KEEPALIVE_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
export const MAX_KEEPALIVE_INTERVAL_MS = 10 * 24 * 60 * 60 * 1000; // 10 days
export const RECENT_ACTIVITY_SKIP_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MIN_ACCOUNT_STAGGER_MS = 4 * 60 * 60 * 1000; // 4 hours
export const MAX_ACCOUNT_STAGGER_MS = 18 * 60 * 60 * 1000; // 18 hours
export const MIN_OVERDUE_DELAY_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_OVERDUE_DELAY_MS = 45 * 60 * 1000; // 45 minutes
export const MIN_ERROR_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6 hours
export const MAX_ERROR_BACKOFF_MS = 18 * 60 * 60 * 1000; // 18 hours

export interface KeepaliveEntry {
  nextAtMs: number;
  lastRunAtMs: number | null;
  lastError: string | null;
}

export interface KeepaliveScheduleState {
  version: 1;
  entries: Record<string, KeepaliveEntry>;
}

export type RandomFn = () => number;

export function cryptoRandomUnit(): number {
  const bytes = randomBytes(4);
  const uint = bytes.readUInt32BE(0);
  return uint / 0x1_0000_0000;
}

export function randomBetween(minMs: number, maxMs: number, rand: RandomFn = cryptoRandomUnit): number {
  if (maxMs <= minMs) return Math.round(minMs);
  const u = Math.min(0.999999999, Math.max(0, rand()));
  return Math.round(minMs + u * (maxMs - minMs));
}

/**
 * Picks a natural, irregular keep-alive interval between 3 and 10 days,
 * avoiding fixed periodic patterns and round hour boundaries.
 */
export function pickNextKeepaliveIntervalMs(rand: RandomFn = cryptoRandomUnit): number {
  // Blend two draws slightly toward the broad middle while keeping full [3d, 10d] coverage
  // and irregular minute/second offsets.
  const u = rand() < 0.7 ? rand() : (rand() + rand()) / 2;
  const clamped = Math.min(0.999999999, Math.max(0, u));
  return Math.round(
    MIN_KEEPALIVE_INTERVAL_MS + clamped * (MAX_KEEPALIVE_INTERVAL_MS - MIN_KEEPALIVE_INTERVAL_MS),
  );
}

/**
 * Adjusts a candidate timestamp so it never falls too close to any other account's
 * scheduled keep-alive (prevents back-to-back multi-account bursts).
 */
export function applyAccountStagger(
  candidateMs: number,
  otherScheduledMs: readonly number[],
  rand: RandomFn = cryptoRandomUnit,
): number {
  let target = candidateMs;
  const sorted = [...otherScheduledMs].sort((a, b) => a - b);
  for (let pass = 0; pass < 8; pass += 1) {
    const clash = sorted.find((other) => Math.abs(target - other) < MIN_ACCOUNT_STAGGER_MS);
    if (clash === undefined) break;
    target = Math.max(target, clash) + randomBetween(MIN_ACCOUNT_STAGGER_MS, MAX_ACCOUNT_STAGGER_MS, rand);
  }
  return target;
}

export function reconcileKeepaliveSchedule(params: {
  state: KeepaliveScheduleState;
  readyAccountIds: readonly string[];
  nowMs: number;
  spreadOverdue?: boolean;
  rand?: RandomFn;
}): { state: KeepaliveScheduleState; changed: boolean } {
  const rand = params.rand ?? cryptoRandomUnit;
  const readySet = new Set(params.readyAccountIds);
  const nextEntries: Record<string, KeepaliveEntry> = {};
  const overdueIds: string[] = [];
  let changed = false;

  // Keep valid entries for still-ready accounts.
  for (const [id, entry] of Object.entries(params.state.entries)) {
    if (!readySet.has(id)) {
      changed = true;
      continue;
    }
    let nextAtMs = entry.nextAtMs;
    if (!Number.isFinite(nextAtMs) || nextAtMs <= 0) {
      nextAtMs = params.nowMs + pickNextKeepaliveIntervalMs(rand);
      changed = true;
    } else if (params.spreadOverdue && nextAtMs <= params.nowMs) {
      overdueIds.push(id);
    }
    nextEntries[id] = {
      nextAtMs,
      lastRunAtMs: entry.lastRunAtMs ?? null,
      lastError: entry.lastError ?? null,
    };
  }

  // Spread overdue accounts on startup or after sleep/wake so they never fire in a burst,
  // and stagger multiple overdue accounts apart from one another.
  if (overdueIds.length > 0) {
    const nonOverdueScheduled = Object.entries(nextEntries)
      .filter(([id]) => !overdueIds.includes(id))
      .map(([, e]) => e.nextAtMs);
    const assigned = [...nonOverdueScheduled];
    for (let i = 0; i < overdueIds.length; i += 1) {
      const id = overdueIds[i]!;
      const base =
        i === 0
          ? params.nowMs + randomBetween(MIN_OVERDUE_DELAY_MS, MAX_OVERDUE_DELAY_MS, rand)
          : applyAccountStagger(
              params.nowMs + randomBetween(MIN_OVERDUE_DELAY_MS, MAX_OVERDUE_DELAY_MS, rand),
              assigned,
              rand,
            );
      nextEntries[id] = {
        ...nextEntries[id]!,
        nextAtMs: base,
      };
      assigned.push(base);
      changed = true;
    }
  }

  // Assign staggered initial schedules to newly ready accounts.
  for (const id of params.readyAccountIds) {
    if (nextEntries[id]) continue;
    const others = Object.values(nextEntries).map((e) => e.nextAtMs);
    const candidate = params.nowMs + pickNextKeepaliveIntervalMs(rand);
    nextEntries[id] = {
      nextAtMs: applyAccountStagger(candidate, others, rand),
      lastRunAtMs: null,
      lastError: null,
    };
    changed = true;
  }

  return { state: { version: 1, entries: nextEntries }, changed };
}

export function rescheduleAccountAfterActivity(params: {
  state: KeepaliveScheduleState;
  accountId: string;
  nowMs: number;
  markRun: boolean;
  rand?: RandomFn;
}): KeepaliveScheduleState {
  const rand = params.rand ?? cryptoRandomUnit;
  const others = Object.entries(params.state.entries)
    .filter(([id]) => id !== params.accountId)
    .map(([, e]) => e.nextAtMs);
  const candidate = params.nowMs + pickNextKeepaliveIntervalMs(rand);
  const prev = params.state.entries[params.accountId];
  return {
    version: 1,
    entries: {
      ...params.state.entries,
      [params.accountId]: {
        nextAtMs: applyAccountStagger(candidate, others, rand),
        lastRunAtMs: params.markRun ? params.nowMs : (prev?.lastRunAtMs ?? null),
        lastError: null,
      },
    },
  };
}

export function rescheduleAccountAfterTransientError(params: {
  state: KeepaliveScheduleState;
  accountId: string;
  nowMs: number;
  error: string;
  rand?: RandomFn;
}): KeepaliveScheduleState {
  const rand = params.rand ?? cryptoRandomUnit;
  const prev = params.state.entries[params.accountId];
  const others = Object.entries(params.state.entries)
    .filter(([id]) => id !== params.accountId)
    .map(([, e]) => e.nextAtMs);
  const candidate = params.nowMs + randomBetween(MIN_ERROR_BACKOFF_MS, MAX_ERROR_BACKOFF_MS, rand);
  return {
    version: 1,
    entries: {
      ...params.state.entries,
      [params.accountId]: {
        nextAtMs: applyAccountStagger(candidate, others, rand),
        lastRunAtMs: prev?.lastRunAtMs ?? null,
        lastError: params.error,
      },
    },
  };
}

export function pickNextDueKeepalive(params: {
  state: KeepaliveScheduleState;
  readyAccountIds: readonly string[];
  activeAccountId: string | null;
}): { accountId: string; dueAtMs: number } | null {
  let best: { accountId: string; dueAtMs: number } | null = null;
  for (const id of params.readyAccountIds) {
    // Active account is already in normal use; only schedule keep-alive for inactive accounts.
    if (id === params.activeAccountId) continue;
    const entry = params.state.entries[id];
    if (!entry) continue;
    if (!best || entry.nextAtMs < best.dueAtMs) {
      best = { accountId: id, dueAtMs: entry.nextAtMs };
    }
  }
  return best;
}

export function wasRecentlyTouched(
  lastTouchMs: number | null | undefined,
  nowMs: number,
): boolean {
  return (
    typeof lastTouchMs === "number" &&
    Number.isFinite(lastTouchMs) &&
    nowMs - lastTouchMs < RECENT_ACTIVITY_SKIP_MS
  );
}
