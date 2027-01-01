import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { AccountQuotaSummary } from "./agy-cli.ts";
import type { AccountVault, PoolAccount } from "./vault.ts";

const USAGE_OK_TTL_MS = 60_000;
const USAGE_ERROR_TTL_MS = 30_000;

const providerUsageWindowSchema = z.object({
  label: z.string(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().nullable(),
});

const providerUsageResourceSchema = z.object({
  id: z.string(),
  accountKey: z.string().nullable(),
  providerId: z.string(),
  label: z.string(),
  scope: z.object({
    kind: z.literal("pool"),
    poolId: z.string(),
    poolName: z.string(),
  }),
});

const providerUsageObservationSchema = z.object({
  resourceId: z.string(),
  accountKey: z.string().nullable(),
  providerId: z.string(),
  label: z.string(),
  planLabel: z.string().nullable(),
  status: z.enum(["ok", "unavailable", "error"]),
  statusMessage: z.string().nullable(),
  fetchedAt: z.string(),
  windows: z.array(providerUsageWindowSchema),
});

export const providerUsageRpcContract = defineRpcContract({
  "provider-usage.v1.listResources": {
    input: z.object({}).optional(),
    output: z.object({
      resources: z.array(providerUsageResourceSchema),
    }),
  },
  "provider-usage.v1.getResource": {
    input: z.object({
      resourceId: z.string().min(1),
      refresh: z.boolean().optional(),
    }),
    output: providerUsageObservationSchema,
  },
});

export interface QuotaFetchResult {
  fetchedAt: string;
  buckets: AccountQuotaSummary["buckets"];
  error: string | null;
  authExpired: boolean;
  updatedTokenBase64: string | null;
}

export type FetchQuotaFn = (tokenBase64: string) => Promise<QuotaFetchResult>;

export class QuotaTracker {
  private readonly vault: AccountVault;
  private readonly fetchQuotaFromHost: FetchQuotaFn;
  private readonly cache = new Map<
    string,
    { summary: AccountQuotaSummary; cachedAtMs: number; authExpired: boolean }
  >();
  private readonly inflight = new Map<string, Promise<AccountQuotaSummary>>();
  private readonly generations = new Map<string, number>();

  constructor(vault: AccountVault, fetchQuotaFromHost: FetchQuotaFn) {
    this.vault = vault;
    this.fetchQuotaFromHost = fetchQuotaFromHost;
  }

  getCached(accountId: string): AccountQuotaSummary | null {
    return this.cache.get(accountId)?.summary ?? null;
  }

  isAuthExpired(accountId: string): boolean {
    return this.cache.get(accountId)?.authExpired === true;
  }

  invalidate(accountId?: string): void {
    if (accountId) {
      this.generations.set(accountId, (this.generations.get(accountId) ?? 0) + 1);
      this.cache.delete(accountId);
      this.inflight.delete(accountId);
    } else {
      for (const id of new Set([...this.cache.keys(), ...this.inflight.keys(), ...this.generations.keys()])) {
        this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
      }
      this.cache.clear();
      this.inflight.clear();
    }
  }

  async getQuota(account: PoolAccount, refresh = false): Promise<AccountQuotaSummary> {
    const tokenBase64 = this.vault.getTokenBase64(account.id);
    if (!tokenBase64) {
      return {
        fetchedAt: new Date().toISOString(),
        buckets: [],
        error: "Re-sign in required (upgraded to native `agy` login)",
      };
    }

    const existing = this.cache.get(account.id);
    if (!refresh && existing) {
      const ttl = existing.summary.error ? USAGE_ERROR_TTL_MS : USAGE_OK_TTL_MS;
      if (Date.now() - existing.cachedAtMs < ttl) {
        return existing.summary;
      }
    }

    const pending = this.inflight.get(account.id);
    if (pending) return pending;

    const generation = this.generations.get(account.id) ?? 0;

    let promise!: Promise<AccountQuotaSummary>;
    promise = (async () => {
      try {
        const res = await this.fetchQuotaFromHost(tokenBase64);
        const stale = (this.generations.get(account.id) ?? 0) !== generation;
        if (stale) {
          return {
            fetchedAt: res.fetchedAt,
            buckets: res.buckets,
            error: res.error,
          };
        }
        if (res.authExpired) {
          // Persist expired state so restarts and transient refresh errors don't keep retrying.
          this.vault.clearAccountToken(account.id);
        } else if (res.updatedTokenBase64) {
          await this.vault.updateAccountToken(account.id, res.updatedTokenBase64);
        }
        const summary: AccountQuotaSummary = {
          fetchedAt: res.fetchedAt,
          buckets: res.buckets,
          error: res.error,
        };
        this.cache.set(account.id, {
          summary,
          cachedAtMs: Date.now(),
          authExpired: res.authExpired,
        });
        return summary;
      } catch (err) {
        const summary: AccountQuotaSummary = {
          fetchedAt: new Date().toISOString(),
          buckets: [],
          error: err instanceof Error ? err.message : String(err),
        };
        if ((this.generations.get(account.id) ?? 0) === generation) {
          this.cache.set(account.id, {
            summary,
            cachedAtMs: Date.now(),
            authExpired: false,
          });
        }
        return summary;
      } finally {
        if (this.inflight.get(account.id) === promise) {
          this.inflight.delete(account.id);
        }
      }
    })();

    this.inflight.set(account.id, promise);
    return promise;
  }

  registerProviderUsageRpc(bb: BbPluginApi): void {
    bb.rpc.register(
      providerUsageRpcContract,
      {
        "provider-usage.v1.listResources": async () => {
          const state = await this.vault.getState();
          return {
            resources: state.accounts
              .filter((account) => this.vault.hasValidToken(account.id))
              .map((account) => ({
                id: account.id,
                accountKey: account.email,
                providerId: "antigravity-plus",
                label:
                  account.label === account.email
                    ? account.email
                    : `${account.label} (${account.email})`,
                scope: {
                  kind: "pool" as const,
                  poolId: "agy-pool",
                  poolName: "Agy Pool",
                },
              })),
          };
        },
        "provider-usage.v1.getResource": async ({ resourceId, refresh }) => {
          const state = await this.vault.getState();
          const account = state.accounts.find((a) => a.id === resourceId);
          if (!account) {
            return {
              resourceId,
              accountKey: null,
              providerId: "antigravity-plus",
              label: resourceId,
              planLabel: null,
              status: "unavailable" as const,
              statusMessage: "Account not found in Agy Pool",
              fetchedAt: new Date().toISOString(),
              windows: [],
            };
          }
          if (!this.vault.hasValidToken(account.id)) {
            return {
              resourceId: account.id,
              accountKey: account.email,
              providerId: "antigravity-plus",
              label:
                account.label === account.email
                  ? account.email
                  : `${account.label} (${account.email})`,
              planLabel: null,
              status: "unavailable" as const,
              statusMessage: "Re-sign in required",
              fetchedAt: new Date().toISOString(),
              windows: [],
            };
          }
          const summary = await this.getQuota(account, refresh === true);
          return {
            resourceId: account.id,
            accountKey: account.email,
            providerId: "antigravity-plus",
            label:
              account.label === account.email
                ? account.email
                : `${account.label} (${account.email})`,
            planLabel: null,
            status: summary.error ? ("error" as const) : ("ok" as const),
            statusMessage: summary.error,
            fetchedAt: summary.fetchedAt,
            windows: summary.buckets.map((b) => ({
              label: b.label,
              usedPercent: b.usedPercent,
              resetsAt: b.resetsAt,
            })),
          };
        },
      },
      {
        experimental_discoverable: true,
        experimental_description:
          "Per-account Gemini and Claude/GPT quota windows for Agy Pool accounts.",
      },
    );
  }
}
