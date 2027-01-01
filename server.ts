import { randomUUID } from "node:crypto";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { AGY_FORCE_FILE_TOKEN_ENV } from "./lib/agy-cli.js";
import { hostContract, hostSignals, quotaBucketSchema } from "./lib/host-contract.js";
import {
  pickNextDueKeepalive,
  reconcileKeepaliveSchedule,
  rescheduleAccountAfterActivity,
  rescheduleAccountAfterTransientError,
  wasRecentlyTouched,
  type KeepaliveScheduleState,
} from "./lib/keepalive.js";
import { QuotaTracker } from "./lib/usage.js";
import { AccountVault } from "./lib/vault.js";

const STATE_CHANGED_CHANNEL = "agy-pool-changed";
const KEEPALIVE_KV_KEY = "keepalive-schedule-v1";
const CONTRIBUTE_ENV_SYNC_BUDGET_MS = 1_500;
const KEEPALIVE_MAX_SLEEP_MS = 60 * 60 * 1000; // 1 hour wakeup cap to handle laptop sleep/wake cleanly

const quotaSummarySchema = z.object({
  fetchedAt: z.string(),
  buckets: z.array(quotaBucketSchema),
  error: z.string().nullable(),
});

const accountViewSchema = z.object({
  id: z.string(),
  label: z.string(),
  email: z.string(),
  addedAt: z.string(),
  needsReauth: z.boolean(),
  quota: quotaSummarySchema.nullable(),
});

const pendingLoginViewSchema = z.object({
  id: z.string(),
  hostId: z.string(),
  label: z.string().nullable(),
  reauthAccountId: z.string().nullable(),
  authUrl: z.string(),
  createdAt: z.string(),
});

const hostSyncViewSchema = z.object({
  hostId: z.string(),
  name: z.string(),
  connected: z.boolean(),
  agyFound: z.boolean().nullable(),
  agyVersion: z.string().nullable(),
  syncedAccountId: z.string().nullable(),
  synced: z.boolean(),
  lastSyncedAt: z.string().nullable(),
  error: z.string().nullable(),
});

const stateViewSchema = z.object({
  enabled: z.boolean(),
  activeAccountId: z.string().nullable(),
  accounts: z.array(accountViewSchema),
  hosts: z.array(hostSyncViewSchema),
  pendingLogin: pendingLoginViewSchema.nullable(),
});

export type AccountView = z.infer<typeof accountViewSchema>;
export type HostSyncView = z.infer<typeof hostSyncViewSchema>;
export type PoolStateView = z.infer<typeof stateViewSchema>;

export const rpcContract = defineRpcContract({
  state_get: {
    input: z.null(),
    output: stateViewSchema,
  },
  login_start: {
    input: z
      .object({
        label: z.string().trim().max(80).optional(),
        reauthAccountId: z.string().min(1).optional(),
      })
      .optional(),
    output: pendingLoginViewSchema,
  },
  login_complete: {
    input: z.object({ redirectInput: z.string().min(1) }),
    output: accountViewSchema,
  },
  login_cancel: {
    input: z.null(),
    output: z.object({ cancelled: z.boolean() }),
  },
  account_import: {
    input: z
      .object({
        label: z.string().trim().max(80).optional(),
      })
      .optional(),
    output: accountViewSchema,
  },
  account_use: {
    input: z.object({
      accountId: z.string().nullable(),
    }),
    output: stateViewSchema,
  },
  account_rename: {
    input: z.object({
      accountId: z.string().min(1),
      label: z.string().trim().min(1).max(80),
    }),
    output: accountViewSchema,
  },
  account_remove: {
    input: z.object({ accountId: z.string().min(1) }),
    output: z.object({ removed: z.boolean() }),
  },
  usage_refresh: {
    input: z.object({ accountId: z.string().min(1).optional() }).optional(),
    output: stateViewSchema,
  },
  hosts_sync: {
    input: z.null(),
    output: stateViewSchema,
  },
});

interface PendingLoginState {
  id: string;
  hostId: string;
  label: string | null;
  reauthAccountId: string | null;
  authUrl: string;
  createdAt: string;
}

interface HostRuntimeStatus {
  agyFound: boolean | null;
  agyVersion: string | null;
  syncedAccountId: string | null;
  syncedRevision: number;
  lastSyncedAt: string | null;
  error: string | null;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    enabled: {
      type: "boolean",
      label: "Route Antigravity Provider + through Agy Pool",
      description:
        "Use the active Agy Pool file-backed account for Antigravity Provider + threads (sets AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1).",
      default: true,
    },
    includeBuiltinAntigravity: {
      type: "boolean",
      label: "Also route built-in Antigravity ACP",
      description:
        "Also apply the active Agy Pool account to BB's built-in acp-antigravity provider.",
      default: false,
    },
    keepaliveEnabled: {
      type: "boolean",
      label: "Keep inactive accounts alive in background",
      description:
        "Occasionally refresh inactive pooled accounts via `agy usage --json` on randomized 3–10 day intervals (staggered per account) so idle sessions stay fresh.",
      default: true,
    },
  });

  const vault = new AccountVault(bb);
  const hostClient = bb.hosts.experimental_client({
    contract: hostContract,
    experimental_signals: hostSignals,
  });

  let syncRevision = 1;
  let pendingLogin: PendingLoginState | null = null;
  const hostStatuses = new Map<string, HostRuntimeStatus>();
  const inflightHostSync = new Map<string, Promise<void>>();
  let keepaliveCache: KeepaliveScheduleState | null = null;
  let keepaliveWakeResolve: (() => void) | null = null;

  function wakeKeepalive(): void {
    const fn = keepaliveWakeResolve;
    keepaliveWakeResolve = null;
    fn?.();
  }

  async function loadKeepaliveState(): Promise<KeepaliveScheduleState> {
    if (keepaliveCache) return keepaliveCache;
    const saved = await bb.storage.kv.get<KeepaliveScheduleState>(KEEPALIVE_KV_KEY);
    if (saved && saved.version === 1 && saved.entries && typeof saved.entries === "object") {
      keepaliveCache = { version: 1, entries: { ...saved.entries } };
      return keepaliveCache;
    }
    keepaliveCache = { version: 1, entries: {} };
    return keepaliveCache;
  }

  async function saveKeepaliveState(next: KeepaliveScheduleState): Promise<void> {
    keepaliveCache = next;
    await bb.storage.kv.set(KEEPALIVE_KV_KEY, next);
  }

  async function bumpAccountKeepalive(accountId: string, markRun = false): Promise<void> {
    const current = await loadKeepaliveState();
    const updated = rescheduleAccountAfterActivity({
      state: current,
      accountId,
      nowMs: Date.now(),
      markRun,
    });
    await saveKeepaliveState(updated);
    wakeKeepalive();
  }

  function waitKeepalive(ms: number, signal: AbortSignal): Promise<void> {
    const bounded = Math.max(1_000, Math.min(ms, KEEPALIVE_MAX_SLEEP_MS));
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (keepaliveWakeResolve === done) keepaliveWakeResolve = null;
        resolve();
      };
      keepaliveWakeResolve = done;
      signal.addEventListener("abort", done, { once: true });
      const timer = setTimeout(done, bounded);
      timer.unref?.();
    });
  }

  function getOrInitHostStatus(hostId: string): HostRuntimeStatus {
    let status = hostStatuses.get(hostId);
    if (!status) {
      status = {
        agyFound: null,
        agyVersion: null,
        syncedAccountId: null,
        syncedRevision: 0,
        lastSyncedAt: null,
        error: null,
      };
      hostStatuses.set(hostId, status);
    }
    return status;
  }

  function notifyChanged(): void {
    bb.realtime.publish(STATE_CHANGED_CHANNEL, { at: Date.now() });
  }

  async function listHostsOrdered() {
    const hosts = await bb.sdk.hosts.list();
    // Prefer connected local/server hosts (route === null) before remote connected hosts.
    return [...hosts].sort((a, b) => {
      const aConn = a.status === "connected" ? 0 : 1;
      const bConn = b.status === "connected" ? 0 : 1;
      if (aConn !== bConn) return aConn - bConn;
      const aLocal = a.route === null ? 0 : 1;
      const bLocal = b.route === null ? 0 : 1;
      return aLocal - bLocal;
    });
  }

  async function resolveAgyHostId(): Promise<string> {
    const hosts = await listHostsOrdered();
    const connected = hosts.filter((h) => h.status === "connected");
    if (connected.length === 0) {
      throw new Error("No connected BB host available.");
    }

    // First prefer a host already known to have `agy`.
    for (const h of connected) {
      if (hostStatuses.get(h.id)?.agyFound === true) return h.id;
    }

    // Otherwise probe connected hosts in priority order until we find `agy`.
    for (const h of connected) {
      try {
        const probed = await hostClient.call("probe", {}, { hostId: h.id });
        const st = getOrInitHostStatus(h.id);
        st.agyFound = probed.agyFound;
        st.agyVersion = probed.agyVersion;
        if (probed.agyFound) return h.id;
      } catch {
        continue;
      }
    }

    throw new Error(
      "Could not find the Antigravity CLI (`agy`) on any connected BB host. Install `agy` first.",
    );
  }

  const quotaTracker = new QuotaTracker(vault, async (tokenBase64) => {
    const hostId = await resolveAgyHostId();
    return hostClient.call("fetchQuota", { tokenBase64 }, { hostId });
  });

  async function getEffectiveActiveTarget(): Promise<{
    accountId: string | null;
    email: string | null;
    tokenBase64: string | null;
  }> {
    const [{ enabled }, state] = await Promise.all([settings.get(), vault.getState()]);
    if (!enabled || !state.activeAccountId) {
      return { accountId: null, email: null, tokenBase64: null };
    }
    const tokenBase64 = vault.getTokenBase64(state.activeAccountId);
    if (!tokenBase64) {
      return { accountId: null, email: null, tokenBase64: null };
    }
    const account = state.accounts.find((a) => a.id === state.activeAccountId);
    return {
      accountId: state.activeAccountId,
      email: account?.email ?? null,
      tokenBase64,
    };
  }

  async function syncHost(hostId: string): Promise<void> {
    const existing = inflightHostSync.get(hostId);
    if (existing) {
      const seenRev = syncRevision;
      await existing;
      if (syncRevision === seenRev) {
        return;
      }
      return syncHost(hostId);
    }

    const status = getOrInitHostStatus(hostId);
    if (status.syncedRevision === syncRevision && status.error === null) {
      return;
    }

    let promise!: Promise<void>;
    promise = (async () => {
      try {
        while (true) {
          const targetRev = syncRevision;
          const target = await getEffectiveActiveTarget();
          if (status.agyFound === null) {
            try {
              const probed = await hostClient.call("probe", {}, { hostId });
              status.agyFound = probed.agyFound;
              status.agyVersion = probed.agyVersion;
            } catch {
              // Continue and let applyAccount report if host is unreachable.
            }
          }

          const applied = await hostClient.call("applyAccount", target, { hostId });
          if (
            applied.previousAccountId &&
            applied.previousAccountId !== applied.appliedAccountId &&
            applied.previousTokenBase64
          ) {
            await vault.updateAccountToken(
              applied.previousAccountId,
              applied.previousTokenBase64,
              { expectedAppliedAt: applied.previousAppliedAt },
            );
          }
          status.syncedAccountId = applied.appliedAccountId;
          status.syncedRevision = targetRev;
          status.lastSyncedAt = new Date().toISOString();
          status.error = null;

          if (syncRevision === targetRev) {
            break;
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        status.error = msg;
        bb.log.warn(`Failed to sync Agy Pool account to host ${hostId}: ${msg}`);
      } finally {
        if (inflightHostSync.get(hostId) === promise) {
          inflightHostSync.delete(hostId);
        }
      }
    })();

    inflightHostSync.set(hostId, promise);
    return promise;
  }

  async function syncAllHosts(): Promise<void> {
    syncRevision += 1;
    let hosts;
    try {
      hosts = await listHostsOrdered();
    } catch {
      return;
    }
    const connected = hosts.filter((h) => h.status === "connected");
    await Promise.allSettled(connected.map((h) => syncHost(h.id)));
    notifyChanged();
  }

  async function buildStateView(): Promise<PoolStateView> {
    const [{ enabled }, state, rawHosts] = await Promise.all([
      settings.get(),
      vault.getState(),
      listHostsOrdered().catch(() => []),
    ]);

    const target = await getEffectiveActiveTarget();
    const hosts: HostSyncView[] = rawHosts.map((h) => {
      const st = hostStatuses.get(h.id);
      const connected = h.status === "connected";
      const synced =
        connected &&
        st !== undefined &&
        st.error === null &&
        st.syncedRevision === syncRevision &&
        st.syncedAccountId === target.accountId;
      return {
        hostId: h.id,
        name: h.name,
        connected,
        agyFound: st?.agyFound ?? null,
        agyVersion: st?.agyVersion ?? null,
        syncedAccountId: st?.syncedAccountId ?? null,
        synced,
        lastSyncedAt: st?.lastSyncedAt ?? null,
        error: connected ? (st?.error ?? null) : null,
      };
    });

    return {
      enabled,
      activeAccountId: state.activeAccountId,
      accounts: state.accounts.map((a) => ({
        ...a,
        needsReauth: !vault.hasValidToken(a.id) || quotaTracker.isAuthExpired(a.id),
        quota: quotaTracker.getCached(a.id),
      })),
      hosts,
      pendingLogin: pendingLogin ? { ...pendingLogin } : null,
    };
  }

  async function contributeAgyEnv(hostId: string, reason: string) {
    const target = await getEffectiveActiveTarget();
    if (!target.accountId || !target.tokenBase64) {
      return [];
    }

    const st = hostStatuses.get(hostId);
    const needsSync =
      !st ||
      st.syncedRevision !== syncRevision ||
      st.syncedAccountId !== target.accountId ||
      st.error !== null;

    if (needsSync) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          syncHost(hostId),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, CONTRIBUTE_ENV_SYNC_BUDGET_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    return [
      {
        name: AGY_FORCE_FILE_TOKEN_ENV,
        value: "1",
        reason,
        recordValue: true,
      },
    ];
  }

  // Contribute AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 to antigravity-plus (and optionally acp-antigravity).
  bb.providers.experimental_contributeEnv("antigravity-plus", async ({ hostId }) => {
    const { enabled } = await settings.get();
    if (!enabled) return [];
    return contributeAgyEnv(
      hostId,
      "Use the active Agy Pool file-backed Google account for Antigravity Provider +",
    );
  });

  bb.providers.experimental_contributeEnv("acp-antigravity", async ({ hostId }) => {
    const { enabled, includeBuiltinAntigravity } = await settings.get();
    if (!enabled || !includeBuiltinAntigravity) return [];
    return contributeAgyEnv(
      hostId,
      "Use the active Agy Pool file-backed Google account for built-in Antigravity ACP",
    );
  });

  // Publish per-account quotas into BB's native Usage dashboard.
  quotaTracker.registerProviderUsageRpc(bb);

  const unsubscribeWorkerExit = hostClient.experimental_onWorkerExit(({ hostId }) => {
    if (pendingLogin?.hostId === hostId) {
      pendingLogin = null;
      notifyChanged();
    }
    const st = hostStatuses.get(hostId);
    if (st) {
      st.syncedRevision = 0;
    }
  });

  settings.onChange((next, prev) => {
    if (next.enabled !== prev.enabled) {
      void syncAllHosts();
    } else {
      notifyChanged();
    }
    wakeKeepalive();
  });

  bb.background.service("keepalive", {
    async start(signal) {
      // Run initial host sync/probe after factory registration completes.
      try {
        const target = await getEffectiveActiveTarget();
        if (target.accountId && target.tokenBase64) {
          await syncAllHosts();
        } else {
          const hosts = await listHostsOrdered();
          await Promise.allSettled(
            hosts
              .filter((h) => h.status === "connected")
              .map(async (h) => {
                try {
                  const probed = await hostClient.call("probe", {}, { hostId: h.id });
                  const st = getOrInitHostStatus(h.id);
                  st.agyFound = probed.agyFound;
                  st.agyVersion = probed.agyVersion;
                  st.syncedAccountId = probed.activeAccountId;
                  if (probed.activeAccountId === null) {
                    st.syncedRevision = syncRevision;
                  }
                } catch {
                  // Ignore startup probe errors for disconnected hosts.
                }
              }),
          );
          notifyChanged();
        }
      } catch {
        // Ignore startup sync errors; hosts will sync lazily when used.
      }

      let spreadOverdue = true;
      while (!signal.aborted) {
        try {
          const [{ keepaliveEnabled }, state] = await Promise.all([
            settings.get(),
            vault.getState(),
          ]);

          if (!keepaliveEnabled) {
            spreadOverdue = true;
            await waitKeepalive(KEEPALIVE_MAX_SLEEP_MS, signal);
            continue;
          }

          const readyAccounts = state.accounts.filter(
            (a) => vault.hasValidToken(a.id) && !quotaTracker.isAuthExpired(a.id),
          );
          const readyIds = readyAccounts.map((a) => a.id);
          const nowMs = Date.now();

          const currentSchedule = await loadKeepaliveState();
          const reconciled = reconcileKeepaliveSchedule({
            state: currentSchedule,
            readyAccountIds: readyIds,
            nowMs,
            spreadOverdue,
          });
          spreadOverdue = false;
          if (reconciled.changed) {
            await saveKeepaliveState(reconciled.state);
          }

          const nextDue = pickNextDueKeepalive({
            state: reconciled.state,
            readyAccountIds: readyIds,
            activeAccountId: state.activeAccountId,
          });

          if (!nextDue) {
            await waitKeepalive(KEEPALIVE_MAX_SLEEP_MS, signal);
            continue;
          }

          const waitMs = nextDue.dueAtMs - Date.now();
          if (waitMs > 1_000) {
            const plannedMs = Math.min(waitMs, KEEPALIVE_MAX_SLEEP_MS);
            const sleepStart = Date.now();
            await waitKeepalive(plannedMs, signal);
            // Detect laptop sleep/wake clock jumps so overdue accounts spread out gently instead of bursting.
            if (!signal.aborted && Date.now() - sleepStart > plannedMs + 5 * 60_000) {
              spreadOverdue = true;
            }
            continue;
          }

          if (signal.aborted) break;

          const account = readyAccounts.find((a) => a.id === nextDue.accountId);
          if (!account) continue;

          const cached = quotaTracker.getCached(account.id);
          const cachedAtMs = cached && !cached.error ? Date.parse(cached.fetchedAt) : null;
          const tokenUpdatedMs = vault.getTokenUpdatedAtMs(account.id);
          const lastTouchMs = Math.max(
            cachedAtMs && Number.isFinite(cachedAtMs) ? cachedAtMs : 0,
            tokenUpdatedMs ?? 0,
          );

          if (lastTouchMs > 0 && wasRecentlyTouched(lastTouchMs, Date.now())) {
            const pushed = rescheduleAccountAfterActivity({
              state: await loadKeepaliveState(),
              accountId: account.id,
              nowMs: Date.now(),
              markRun: false,
            });
            await saveKeepaliveState(pushed);
            continue;
          }

          const summary = await quotaTracker.getQuota(account, true);
          const afterNow = Date.now();
          if (quotaTracker.isAuthExpired(account.id)) {
            const nextState = rescheduleAccountAfterTransientError({
              state: await loadKeepaliveState(),
              accountId: account.id,
              nowMs: afterNow,
              error: summary.error ?? "Sign-in expired",
            });
            await saveKeepaliveState(nextState);
            bb.log.warn(
              `Background keep-alive found expired sign-in for ${account.label} <${account.email}>; re-sign in required.`,
            );
            notifyChanged();
          } else if (summary.error) {
            const nextState = rescheduleAccountAfterTransientError({
              state: await loadKeepaliveState(),
              accountId: account.id,
              nowMs: afterNow,
              error: summary.error,
            });
            await saveKeepaliveState(nextState);
            bb.log.debug(
              `Background keep-alive deferred for ${account.label} <${account.email}>: ${summary.error}`,
            );
          } else {
            const nextState = rescheduleAccountAfterActivity({
              state: await loadKeepaliveState(),
              accountId: account.id,
              nowMs: afterNow,
              markRun: true,
            });
            await saveKeepaliveState(nextState);
            const nextDays = (
              (nextState.entries[account.id]!.nextAtMs - afterNow) /
              (24 * 60 * 60 * 1000)
            ).toFixed(1);
            bb.log.info(
              `Background keep-alive refreshed ${account.label} <${account.email}> (next check in ~${nextDays}d).`,
            );
            notifyChanged();
          }
        } catch (err) {
          bb.log.warn(
            `Background keep-alive loop error: ${err instanceof Error ? err.message : String(err)}`,
          );
          await waitKeepalive(15 * 60_000, signal);
        }
      }
    },
  });

  async function cancelPendingLogin(): Promise<boolean> {
    const current = pendingLogin;
    pendingLogin = null;
    if (!current) return false;
    try {
      await hostClient.call("loginCancel", { loginId: current.id }, { hostId: current.hostId });
    } catch {
      // Host may have restarted or disconnected.
    }
    notifyChanged();
    return true;
  }

  async function startLogin(options?: { label?: string; reauthAccountId?: string }) {
    await cancelPendingLogin();
    const hostId = await resolveAgyHostId();
    const loginId = `login_${randomUUID().slice(0, 8)}`;

    let label = options?.label?.trim() || null;
    const reauthAccountId = options?.reauthAccountId ?? null;
    if (reauthAccountId && !label) {
      const state = await vault.getState();
      const target = state.accounts.find((a) => a.id === reauthAccountId);
      if (target) label = target.label;
    }

    const started = await hostClient.call("loginStart", { loginId }, { hostId });
    pendingLogin = {
      id: started.loginId,
      hostId,
      label,
      reauthAccountId,
      authUrl: started.authUrl,
      createdAt: new Date().toISOString(),
    };
    notifyChanged();
    return { ...pendingLogin };
  }

  async function completeLogin(redirectInput: string) {
    const current = pendingLogin;
    if (!current) {
      throw new Error("No sign-in is in progress. Click 'Add Google account' first.");
    }
    try {
      const completed = await hostClient.call(
        "loginComplete",
        { loginId: current.id, codeOrUrl: redirectInput },
        { hostId: current.hostId },
      );
      pendingLogin = null;

      const account = await vault.upsertAccount({
        accountId: current.reauthAccountId ?? undefined,
        email: completed.email,
        label: current.label ?? undefined,
        tokenBase64: completed.tokenBase64,
      });
      quotaTracker.invalidate(account.id);
      await bumpAccountKeepalive(account.id, false);
      await syncAllHosts();
      void quotaTracker.getQuota(account, true).then(() => notifyChanged());
      notifyChanged();
      return {
        ...account,
        needsReauth: false,
        quota: quotaTracker.getCached(account.id),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await cancelPendingLogin();
      throw new Error(message);
    }
  }

  async function importCurrentNativeAccount(label?: string) {
    const hostId = await resolveAgyHostId();
    const imported = await hostClient.call("importNativeToken", {}, { hostId });
    const account = await vault.upsertAccount({
      email: imported.email,
      label: label?.trim() || undefined,
      tokenBase64: imported.tokenBase64,
    });
    quotaTracker.invalidate(account.id);
    await bumpAccountKeepalive(account.id, false);
    await syncAllHosts();
    void quotaTracker.getQuota(account, true).then(() => notifyChanged());
    notifyChanged();
    return {
      ...account,
      needsReauth: false,
      quota: quotaTracker.getCached(account.id),
    };
  }

  bb.onDispose(() => {
    unsubscribeWorkerExit();
    if (pendingLogin) {
      const current = pendingLogin;
      pendingLogin = null;
      void hostClient
        .call("loginCancel", { loginId: current.id }, { hostId: current.hostId })
        .catch(() => {});
    }
  });

  // Frontend RPCs
  bb.rpc.register(rpcContract, {
    state_get: async () => {
      const state = await vault.getState();
      for (const account of state.accounts) {
        if (vault.hasValidToken(account.id) && !quotaTracker.getCached(account.id)) {
          void quotaTracker.getQuota(account, false).then(() => notifyChanged());
        }
      }
      return buildStateView();
    },
    login_start: async (input) => startLogin(input),
    login_complete: async ({ redirectInput }) => completeLogin(redirectInput),
    login_cancel: async () => ({ cancelled: await cancelPendingLogin() }),
    account_import: async (input) => importCurrentNativeAccount(input?.label),
    account_use: async ({ accountId }) => {
      const prevState = await vault.getState();
      await vault.setActiveAccount(accountId);
      if (prevState.activeAccountId && prevState.activeAccountId !== accountId) {
        await bumpAccountKeepalive(prevState.activeAccountId, false);
      }
      if (accountId) {
        await bumpAccountKeepalive(accountId, false);
      }
      await syncAllHosts();
      notifyChanged();
      return buildStateView();
    },
    account_rename: async ({ accountId, label }) => {
      const updated = await vault.renameAccount(accountId, label);
      notifyChanged();
      return {
        ...updated,
        needsReauth: !vault.hasValidToken(updated.id) || quotaTracker.isAuthExpired(updated.id),
        quota: quotaTracker.getCached(updated.id),
      };
    },
    account_remove: async ({ accountId }) => {
      const removed = await vault.removeAccount(accountId);
      if (removed) {
        quotaTracker.invalidate(removed.id);
        wakeKeepalive();
        await syncAllHosts();
        notifyChanged();
      }
      return { removed: removed !== null };
    },
    usage_refresh: async (input) => {
      const state = await vault.getState();
      const targets = (
        input?.accountId
          ? state.accounts.filter((a) => a.id === input.accountId)
          : state.accounts
      ).filter((a) => vault.hasValidToken(a.id));
      await Promise.all(
        targets.map(async (a) => {
          const summary = await quotaTracker.getQuota(a, true);
          if (!summary.error) {
            await bumpAccountKeepalive(a.id, false);
          }
        }),
      );
      notifyChanged();
      return buildStateView();
    },
    hosts_sync: async () => {
      await syncAllHosts();
      return buildStateView();
    },
  });

  // CLI: `bb agy-pool ...`
  bb.cli.register(
    defineCli({
      name: "agy-pool",
      summary: "Manage Google accounts and switch the active account for Antigravity Provider +",
      commands: {
        status: cliCommand({
          summary: "Show active account, host sync state, and stored accounts",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const view = await buildStateView();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(view, null, 2)}\n` };
            }
            const active = view.accounts.find((a) => a.id === view.activeAccountId);
            const activeDesc = active
              ? `${active.label} <${active.email}> (${active.id})${active.needsReauth ? " [re-sign in required]" : ""}`
              : "native agy login";
            const { keepaliveEnabled } = await settings.get();
            const schedule = await loadKeepaliveState();
            const readyCount = view.accounts.filter((a) => !a.needsReauth).length;
            const nextDue = keepaliveEnabled
              ? pickNextDueKeepalive({
                  state: schedule,
                  readyAccountIds: view.accounts.filter((a) => !a.needsReauth).map((a) => a.id),
                  activeAccountId: view.activeAccountId,
                })
              : null;
            const nextDueAccount = nextDue
              ? view.accounts.find((a) => a.id === nextDue.accountId)
              : null;
            const keepaliveLine = !keepaliveEnabled
              ? "Background keep-alive: disabled"
              : nextDue && nextDueAccount
                ? `Background keep-alive: enabled (next: ${nextDueAccount.label} at ${new Date(nextDue.dueAtMs).toISOString()})`
                : "Background keep-alive: enabled (no idle accounts scheduled)";
            const lines = [
              `Routing: ${view.enabled ? "enabled" : "disabled"}`,
              `Active account: ${activeDesc}`,
              `Stored accounts: ${view.accounts.length} (${readyCount} ready)`,
              keepaliveLine,
            ];
            if (view.hosts.length > 0) {
              lines.push("Hosts:");
              for (const h of view.hosts) {
                const stateStr = !h.connected
                  ? "offline"
                  : h.error
                    ? `error: ${h.error}`
                    : h.synced
                      ? `synced${h.agyVersion ? ` (agy ${h.agyVersion})` : ""}`
                      : "pending sync";
                lines.push(`  - ${h.name} (${h.hostId}): ${stateStr}`);
              }
            }
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "account list": cliCommand({
          summary: "List Google accounts and their 5h/7d quotas",
          options: {
            refresh: { type: "boolean", description: "Force refresh quotas via `agy usage --json`" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const state = await vault.getState();
            await Promise.all(
              state.accounts
                .filter((a) => vault.hasValidToken(a.id))
                .map((a) => quotaTracker.getQuota(a, options.refresh === true)),
            );
            const view = await buildStateView();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(view.accounts, null, 2)}\n` };
            }
            if (view.accounts.length === 0) {
              return {
                exitCode: 0,
                stdout:
                  "No accounts yet. Run `bb agy-pool account import` or `bb agy-pool account add`.\n",
              };
            }
            const lines = view.accounts.map((a) => {
              const marker = a.id === view.activeAccountId ? "*" : " ";
              const statusTag = a.needsReauth ? " [re-sign in required]" : "";
              const quotaStr = a.needsReauth
                ? "Run `bb agy-pool account add --reauth " + a.id + "` to sign in via `agy login`"
                : a.quota && a.quota.buckets.length > 0
                  ? a.quota.buckets.map((b) => `${b.label}: ${100 - b.usedPercent}% left`).join(" | ")
                  : a.quota?.error ?? "quota unavailable";
              return `${marker} ${a.id}  ${a.label} <${a.email}>${statusTag}\n    ${quotaStr}`;
            });
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "account import": cliCommand({
          summary: "Import the host's currently signed-in file-backed `agy` account",
          options: {
            label: { type: "string", description: "Optional friendly label" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            try {
              const account = await importCurrentNativeAccount(options.label);
              if (options.json) {
                return { exitCode: 0, stdout: `${JSON.stringify(account, null, 2)}\n` };
              }
              return {
                exitCode: 0,
                stdout: `Imported ${account.label} <${account.email}> (${account.id}).\n`,
              };
            } catch (err) {
              throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                code: "import_failed",
                hint: "Run `bb agy-pool account add` to sign in with Google directly.",
              });
            }
          },
        }),
        "account add": cliCommand({
          summary: "Start official `agy login --no-browser` sign-in to add or re-auth an account",
          options: {
            label: { type: "string", description: "Optional friendly label (e.g. work, personal)" },
            reauth: { type: "string", description: "Existing account ID or email to re-authenticate" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            let reauthAccountId: string | undefined;
            if (options.reauth) {
              const state = await vault.getState();
              const found = vault.findAccountInState(state, options.reauth);
              if (!found) {
                throw new PluginCliError(`Account not found: ${options.reauth}`, {
                  code: "account_not_found",
                  hint: "Run `bb agy-pool account list` to see available accounts.",
                });
              }
              reauthAccountId = found.id;
            }
            const login = await startLogin({ label: options.label, reauthAccountId });
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(login, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout:
                `Open this URL in your browser to sign in with Google:\n\n${login.authUrl}\n\n` +
                `After signing in, Google will display an authorization code.\n` +
                `Paste that code (or the full redirected URL) into:\n` +
                `  bb agy-pool account complete "<code-or-url>"\n`,
            };
          },
        }),
        "account complete": cliCommand({
          summary: "Complete a pending sign-in with the authorization code or callback URL",
          positionals: [
            { name: "codeOrUrl", description: "Authorization code or full callback URL", required: true },
          ],
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ positionals, options }) {
            if (!pendingLogin) {
              throw new PluginCliError("No sign-in is currently pending.", {
                code: "no_pending_login",
                hint: "Run `bb agy-pool account add` first.",
              });
            }
            const account = await completeLogin(positionals.codeOrUrl);
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(account, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout: `Signed in ${account.label} <${account.email}> (${account.id}) and synced to connected hosts.\n`,
            };
          },
        }),
        "account remove": cliCommand({
          summary: "Remove a Google account from the pool",
          positionals: [
            { name: "account", description: "Account ID, email, or label", required: true },
          ],
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ positionals, options }) {
            const removed = await vault.removeAccount(positionals.account);
            if (!removed) {
              throw new PluginCliError(`Account not found: ${positionals.account}`, {
                code: "account_not_found",
                hint: "Run `bb agy-pool account list` to see available accounts.",
              });
            }
            quotaTracker.invalidate(removed.id);
            wakeKeepalive();
            await syncAllHosts();
            notifyChanged();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify({ removed }, null, 2)}\n` };
            }
            return { exitCode: 0, stdout: `Removed ${removed.label} <${removed.email}>.\n` };
          },
        }),
        use: cliCommand({
          summary: "Switch the global active Google account across all hosts and threads",
          positionals: [
            {
              name: "account",
              description: "Account ID, email, label, or 'native' for the machine's default agy login",
              required: true,
            },
          ],
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ positionals, options }) {
            try {
              const prevState = await vault.getState();
              await vault.setActiveAccount(positionals.account);
              const nextState = await vault.getState();
              if (prevState.activeAccountId && prevState.activeAccountId !== nextState.activeAccountId) {
                await bumpAccountKeepalive(prevState.activeAccountId, false);
              }
              if (nextState.activeAccountId) {
                await bumpAccountKeepalive(nextState.activeAccountId, false);
              }
            } catch (err) {
              throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                code: "switch_failed",
                hint: "Run `bb agy-pool account list` to see ready accounts, or pass `native`.",
              });
            }
            await syncAllHosts();
            const view = await buildStateView();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(view, null, 2)}\n` };
            }
            const active = view.accounts.find((a) => a.id === view.activeAccountId);
            const syncedCount = view.hosts.filter((h) => h.synced).length;
            const connectedCount = view.hosts.filter((h) => h.connected).length;
            return {
              exitCode: 0,
              stdout: active
                ? `Switched active account to ${active.label} <${active.email}> (${syncedCount}/${connectedCount} connected hosts synced; antigravity-plus threads reload on next turn).\n`
                : `Switched to native agy login (${syncedCount}/${connectedCount} connected hosts synced).\n`,
            };
          },
        }),
        sync: cliCommand({
          summary: "Push the active account token to all connected BB hosts",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            await syncAllHosts();
            const view = await buildStateView();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(view.hosts, null, 2)}\n` };
            }
            const lines = view.hosts.map(
              (h) =>
                `${h.name}: ${!h.connected ? "offline" : h.error ? `error (${h.error})` : h.synced ? "synced" : "pending"}`,
            );
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
      },
    }),
  );

  bb.log.info("Agy Pool ready");
}
