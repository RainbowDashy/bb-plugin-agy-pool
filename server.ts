import { randomUUID } from "node:crypto";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  createHostedCallbackLogin,
  discoverAccountInfo,
  exchangeAuthCode,
  parseOAuthRedirectInput,
  type PendingLoginSession,
} from "./lib/oauth.js";
import { CloudCodeProxy } from "./lib/proxy.js";
import { QuotaTracker } from "./lib/usage.js";
import { AccountVault } from "./lib/vault.js";

const STATE_CHANGED_CHANNEL = "agy-pool-changed";

const quotaBucketSchema = z.object({
  id: z.string(),
  label: z.string(),
  window: z.enum(["5h", "7d", "other"]),
  usedPercent: z.number(),
  remainingFraction: z.number(),
  resetsAt: z.string().nullable(),
});

const quotaSummarySchema = z.object({
  fetchedAt: z.string(),
  buckets: z.array(quotaBucketSchema),
  error: z.string().nullable(),
});

const accountViewSchema = z.object({
  id: z.string(),
  label: z.string(),
  email: z.string(),
  projectId: z.string().nullable(),
  tier: z.string().nullable(),
  addedAt: z.string(),
  quota: quotaSummarySchema.nullable(),
});

const pendingLoginViewSchema = z.object({
  id: z.string(),
  authUrl: z.string(),
  redirectUri: z.string(),
  createdAt: z.string(),
  error: z.string().nullable(),
});

const proxyStatusSchema = z.object({
  listening: z.boolean(),
  port: z.number().nullable(),
  requestCount: z.number(),
  lastRequest: z
    .object({
      at: z.string(),
      threadId: z.string().nullable(),
      accountId: z.string().nullable(),
      accountEmail: z.string().nullable(),
      path: z.string(),
      model: z.string().nullable(),
      status: z.number(),
    })
    .nullable(),
});

const stateViewSchema = z.object({
  enabled: z.boolean(),
  activeAccountId: z.string().nullable(),
  threadOverrides: z.record(z.string(), z.string()),
  accounts: z.array(accountViewSchema),
  proxy: proxyStatusSchema,
  pendingLogin: pendingLoginViewSchema.nullable(),
});

export type AccountView = z.infer<typeof accountViewSchema>;
export type PoolStateView = z.infer<typeof stateViewSchema>;

export const rpcContract = defineRpcContract({
  state_get: {
    input: z.null(),
    output: stateViewSchema,
  },
  login_start: {
    input: z.object({ label: z.string().trim().max(80).optional() }).optional(),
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
  account_use: {
    input: z.object({
      accountId: z.string().nullable(),
      threadId: z.string().min(1).optional(),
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
});

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    enabled: {
      type: "boolean",
      label: "Route Antigravity Provider + through Agy Pool",
      description:
        "Inject CLOUD_CODE_URL into Antigravity Provider + threads so they use the active pooled account.",
      default: true,
    },
    includeBuiltinAntigravity: {
      type: "boolean",
      label: "Also route built-in Antigravity ACP",
      description:
        "Also inject CLOUD_CODE_URL into BB's built-in acp-antigravity provider.",
      default: false,
    },
  });

  const vault = new AccountVault(bb);
  const proxy = new CloudCodeProxy(bb, vault);
  const quotaTracker = new QuotaTracker(vault);

  await proxy.start();

  let pendingLogin: (PendingLoginSession & { error: string | null }) | null = null;

  function notifyChanged(): void {
    bb.realtime.publish(STATE_CHANGED_CHANNEL, { at: Date.now() });
  }

  function closePendingLogin(): void {
    pendingLogin = null;
  }

  async function finalizeLogin(session: PendingLoginSession, code: string, stateParam: string | null) {
    if (stateParam !== null && stateParam !== session.state) {
      throw new Error("OAuth state mismatch. Please start sign-in again.");
    }
    const tokens = await exchangeAuthCode({
      code,
      redirectUri: session.redirectUri,
      codeVerifier: session.codeVerifier,
    });
    const info = await discoverAccountInfo(tokens.accessToken);
    const account = await vault.upsertAccount({
      email: info.email,
      label: session.label,
      projectId: info.projectId,
      tier: info.tier,
      tokens,
    });
    closePendingLogin();
    // Pre-fetch quota in background so UI updates immediately.
    void quotaTracker.getQuota(account, true).then(() => notifyChanged());
    notifyChanged();
    return account;
  }

  async function startLogin(label?: string) {
    closePendingLogin();
    const id = `login_${randomUUID().slice(0, 8)}`;
    const session = createHostedCallbackLogin({ id, label });
    pendingLogin = { ...session, error: null };
    notifyChanged();
    return {
      id: pendingLogin.id,
      authUrl: pendingLogin.authUrl,
      redirectUri: pendingLogin.redirectUri,
      createdAt: pendingLogin.createdAt,
      error: pendingLogin.error,
    };
  }

  async function buildStateView(): Promise<PoolStateView> {
    const [{ enabled }, state] = await Promise.all([settings.get(), vault.getState()]);
    return {
      enabled,
      activeAccountId: state.activeAccountId,
      threadOverrides: state.threadOverrides,
      accounts: state.accounts.map((a) => ({
        ...a,
        quota: quotaTracker.getCached(a.id),
      })),
      proxy: proxy.getStatus(),
      pendingLogin: pendingLogin
        ? {
            id: pendingLogin.id,
            authUrl: pendingLogin.authUrl,
            redirectUri: pendingLogin.redirectUri,
            createdAt: pendingLogin.createdAt,
            error: pendingLogin.error,
          }
        : null,
    };
  }

  // Contribute CLOUD_CODE_URL to antigravity-plus (and optionally acp-antigravity).
  bb.providers.experimental_contributeEnv("antigravity-plus", async ({ threadId }) => {
    const { enabled } = await settings.get();
    if (!enabled) return [];
    const url = proxy.buildCloudCodeUrl(threadId);
    if (!url) return [];
    return [
      {
        name: "CLOUD_CODE_URL",
        value: url,
        reason: "Route Antigravity Provider + requests through Agy Pool",
      },
    ];
  });

  bb.providers.experimental_contributeEnv("acp-antigravity", async ({ threadId }) => {
    const { enabled, includeBuiltinAntigravity } = await settings.get();
    if (!enabled || !includeBuiltinAntigravity) return [];
    const url = proxy.buildCloudCodeUrl(threadId);
    if (!url) return [];
    return [
      {
        name: "CLOUD_CODE_URL",
        value: url,
        reason: "Route built-in Antigravity ACP requests through Agy Pool",
      },
    ];
  });

  // Publish per-account quotas into BB's native Usage dashboard.
  quotaTracker.registerProviderUsageRpc(bb);

  // Clean up thread overrides when threads are deleted.
  bb.events.on("thread.deleted", ({ thread }) => {
    void vault.clearThreadOverride(thread.id).then(() => notifyChanged());
  });

  settings.onChange(() => {
    notifyChanged();
  });

  bb.onDispose(() => {
    closePendingLogin();
    proxy.stop();
  });

  // Frontend RPCs
  bb.rpc.register(rpcContract, {
    state_get: async () => {
      const state = await vault.getState();
      // Kick off background quota fetch for any uncached account.
      for (const account of state.accounts) {
        if (!quotaTracker.getCached(account.id)) {
          void quotaTracker.getQuota(account, false).then(() => notifyChanged());
        }
      }
      return buildStateView();
    },
    login_start: async (input) => startLogin(input?.label),
    login_complete: async ({ redirectInput }) => {
      if (!pendingLogin) {
        throw new Error("No sign-in is in progress. Click 'Add Google account' first.");
      }
      const { code, state } = parseOAuthRedirectInput(redirectInput);
      const account = await finalizeLogin(pendingLogin, code, state);
      return { ...account, quota: quotaTracker.getCached(account.id) };
    },
    login_cancel: async () => {
      const had = pendingLogin !== null;
      closePendingLogin();
      notifyChanged();
      return { cancelled: had };
    },
    account_use: async ({ accountId, threadId }) => {
      await vault.setActiveAccount(accountId, threadId);
      notifyChanged();
      return buildStateView();
    },
    account_rename: async ({ accountId, label }) => {
      const updated = await vault.renameAccount(accountId, label);
      notifyChanged();
      return { ...updated, quota: quotaTracker.getCached(updated.id) };
    },
    account_remove: async ({ accountId }) => {
      const removed = await vault.removeAccount(accountId);
      if (removed) {
        quotaTracker.invalidate(removed.id);
        notifyChanged();
      }
      return { removed: removed !== null };
    },
    usage_refresh: async (input) => {
      const state = await vault.getState();
      const targets = input?.accountId
        ? state.accounts.filter((a) => a.id === input.accountId)
        : state.accounts;
      await Promise.all(targets.map((a) => quotaTracker.getQuota(a, true)));
      notifyChanged();
      return buildStateView();
    },
  });

  // CLI: `bb agy-pool ...`
  bb.cli.register(
    defineCli({
      name: "agy-pool",
      summary: "Manage Google accounts and manually switch the active account for Antigravity Provider +",
      commands: {
        status: cliCommand({
          summary: "Show active account, proxy status, and recent request",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const view = await buildStateView();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(view, null, 2)}\n` };
            }
            const active = view.accounts.find((a) => a.id === view.activeAccountId);
            const lines = [
              `Routing: ${view.enabled ? "enabled" : "disabled"}`,
              `Proxy: ${view.proxy.listening ? `127.0.0.1:${view.proxy.port}` : "stopped"} (${view.proxy.requestCount} requests)`,
              `Active account: ${active ? `${active.label} <${active.email}> (${active.id})` : "native agy login (pass-through)"}`,
              `Stored accounts: ${view.accounts.length}`,
            ];
            if (view.proxy.lastRequest) {
              const r = view.proxy.lastRequest;
              lines.push(
                `Last request: ${r.status} ${r.path}${r.model ? ` [${r.model}]` : ""} via ${r.accountEmail ?? "native"}`,
              );
            }
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "account list": cliCommand({
          summary: "List logged-in Google accounts and their quotas",
          options: {
            refresh: { type: "boolean", description: "Force refresh quotas from Cloud Code" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const state = await vault.getState();
            await Promise.all(
              state.accounts.map((a) => quotaTracker.getQuota(a, options.refresh === true)),
            );
            const view = await buildStateView();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(view.accounts, null, 2)}\n` };
            }
            if (view.accounts.length === 0) {
              return {
                exitCode: 0,
                stdout: "No pooled accounts yet. Run `bb agy-pool account add` to sign in.\n",
              };
            }
            const lines = view.accounts.map((a) => {
              const marker = a.id === view.activeAccountId ? "*" : " ";
              const quotaStr =
                a.quota && a.quota.buckets.length > 0
                  ? a.quota.buckets.map((b) => `${b.label}: ${100 - b.usedPercent}% left`).join(" | ")
                  : a.quota?.error ?? "quota unavailable";
              return `${marker} ${a.id}  ${a.label} <${a.email}>${a.tier ? ` [${a.tier}]` : ""}\n    ${quotaStr}`;
            });
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        "account add": cliCommand({
          summary: "Start Google OAuth sign-in to add an account to the pool",
          options: {
            label: { type: "string", description: "Optional friendly label (e.g. work, personal)" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ options }) {
            const login = await startLogin(options.label);
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(login, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout:
                `Open this URL in your browser to sign in with Google:\n\n${login.authUrl}\n\n` +
                `Google will redirect to ${login.redirectUri} and display an authorization code.\n` +
                `Paste that code (or the full redirected URL) into:\n` +
                `  bb agy-pool account complete "<code-or-url>"\n`,
            };
          },
        }),
        "account complete": cliCommand({
          summary: "Complete a pending sign-in by pasting the redirected URL or auth code",
          positionals: [
            { name: "redirectUrl", description: "Full redirected URL or OAuth code", required: true },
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
            const { code, state } = parseOAuthRedirectInput(positionals.redirectUrl);
            const account = await finalizeLogin(pendingLogin, code, state);
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(account, null, 2)}\n` };
            }
            return {
              exitCode: 0,
              stdout: `Added account ${account.label} <${account.email}> (${account.id}).\n`,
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
            notifyChanged();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify({ removed }, null, 2)}\n` };
            }
            return { exitCode: 0, stdout: `Removed ${removed.label} <${removed.email}>.\n` };
          },
        }),
        use: cliCommand({
          summary: "Switch the active Google account (globally or for one thread)",
          positionals: [
            {
              name: "account",
              description: "Account ID, email, label, 'native' (pass-through), or 'default' (clear thread pin)",
              required: true,
            },
          ],
          options: {
            thread: {
              type: "string",
              description: "Pin the account only for this thread ID instead of changing the global default",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run({ positionals, options }) {
            const target = positionals.account;
            let nextState;
            try {
              nextState = await vault.setActiveAccount(
                target === "default" ? null : target,
                options.thread,
              );
            } catch (err) {
              throw new PluginCliError(err instanceof Error ? err.message : String(err), {
                code: "account_not_found",
                hint: "Run `bb agy-pool account list` to see available accounts, or pass `native`.",
              });
            }
            notifyChanged();
            if (options.json) {
              return { exitCode: 0, stdout: `${JSON.stringify(nextState, null, 2)}\n` };
            }
            if (options.thread) {
              const pinned = nextState.threadOverrides[options.thread];
              const acc = nextState.accounts.find((a) => a.id === pinned);
              const desc =
                pinned === undefined
                  ? "global default"
                  : pinned === "native"
                    ? "native agy login"
                    : `${acc?.label ?? pinned} <${acc?.email ?? ""}>`;
              return { exitCode: 0, stdout: `Thread ${options.thread} now uses: ${desc}.\n` };
            }
            const active = nextState.accounts.find((a) => a.id === nextState.activeAccountId);
            return {
              exitCode: 0,
              stdout: active
                ? `Active account switched to ${active.label} <${active.email}> (${active.id}).\n`
                : "Switched to native agy login (pass-through).\n",
            };
          },
        }),
      },
    }),
  );

  bb.log.info("Agy Pool ready");
}
