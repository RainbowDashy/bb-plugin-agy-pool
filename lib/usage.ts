import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { discoverAccountInfo, fetchAccountQuota, type AccountQuotaSummary } from "./oauth.js";
import type { AccountVault, PoolAccount } from "./vault.js";

const USAGE_CACHE_TTL_MS = 60_000;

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

export class QuotaTracker {
  private readonly cache = new Map<string, { summary: AccountQuotaSummary; cachedAtMs: number }>();
  private readonly inflight = new Map<string, Promise<AccountQuotaSummary>>();

  constructor(private readonly vault: AccountVault) {}

  getCached(accountId: string): AccountQuotaSummary | null {
    return this.cache.get(accountId)?.summary ?? null;
  }

  invalidate(accountId?: string): void {
    if (accountId) this.cache.delete(accountId);
    else this.cache.clear();
  }

  async getQuota(account: PoolAccount, refresh = false): Promise<AccountQuotaSummary> {
    const existing = this.cache.get(account.id);
    if (!refresh && existing && Date.now() - existing.cachedAtMs < USAGE_CACHE_TTL_MS) {
      return existing.summary;
    }

    const pending = this.inflight.get(account.id);
    if (pending) return pending;

    const promise = (async () => {
      try {
        const accessToken = await this.vault.getAccessToken(account.id);
        let projectId = account.projectId;
        if (!projectId) {
          const info = await discoverAccountInfo(accessToken);
          projectId = info.projectId;
          if (info.projectId || info.tier) {
            await this.vault.updateAccountProfile(account.id, {
              projectId: info.projectId,
              tier: info.tier,
            });
          }
        }
        const summary = await fetchAccountQuota(accessToken, projectId);
        this.cache.set(account.id, { summary, cachedAtMs: Date.now() });
        return summary;
      } catch (err) {
        const summary: AccountQuotaSummary = {
          fetchedAt: new Date().toISOString(),
          buckets: [],
          error: err instanceof Error ? err.message : String(err),
        };
        this.cache.set(account.id, { summary, cachedAtMs: Date.now() });
        return summary;
      } finally {
        this.inflight.delete(account.id);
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
            resources: state.accounts.map((account) => ({
              id: account.id,
              accountKey: account.email,
              providerId: "antigravity-plus",
              label: account.label === account.email ? account.email : `${account.label} (${account.email})`,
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
          const summary = await this.getQuota(account, refresh === true);
          return {
            resourceId: account.id,
            accountKey: account.email,
            providerId: "antigravity-plus",
            label: account.label === account.email ? account.email : `${account.label} (${account.email})`,
            planLabel: account.tier,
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
        experimental_description: "Per-account Gemini and Claude/GPT quota windows for Agy Pool accounts.",
      },
    );
  }
}
