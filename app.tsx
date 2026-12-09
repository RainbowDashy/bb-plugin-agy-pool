import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { AccountView, PoolStateView, rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

function usePoolState() {
  const rpc = useRpc<typeof rpcContract>();
  const [state, setState] = useState<PoolStateView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const report = useCallback((cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  const refetch = useCallback(() => {
    rpc.call("state_get", null).then((next) => {
      setState(next);
      setError(null);
    }, report);
  }, [rpc, report]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  useRealtime("agy-pool-changed", refetch);

  return { rpc, state, error, setError, report, refetch };
}

function formatResetTime(iso: string | null): string | null {
  if (!iso) return null;
  const diffMs = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "now";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function QuotaBar({
  label,
  usedPercent,
  resetsAt,
}: {
  label: string;
  usedPercent: number;
  resetsAt: string | null;
}) {
  const remaining = Math.max(0, Math.min(100, 100 - usedPercent));
  const reset = formatResetTime(resetsAt);
  const barColor =
    remaining <= 15
      ? "bg-destructive"
      : remaining <= 40
        ? "bg-amber-500"
        : "bg-emerald-500";

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono tabular-nums text-foreground">
          {remaining}% left{reset ? ` · ${reset}` : ""}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn("h-full rounded-full transition-all", barColor)}
          style={{ width: `${remaining}%` }}
        />
      </div>
    </div>
  );
}

function AccountCard({
  account,
  isActive,
  busy,
  onUse,
  onRemove,
}: {
  account: AccountView;
  isActive: boolean;
  busy: boolean;
  onUse: () => void;
  onRemove: () => void;
}) {
  return (
    <div
      className={cn(
        "rounded-lg border p-4 transition-colors",
        isActive ? "border-primary bg-card" : "border-border bg-card/60",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate font-medium text-foreground">{account.label}</span>
            {isActive && (
              <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                Active
              </span>
            )}
            {account.tier && (
              <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
                {account.tier}
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{account.email}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!isActive && (
            <Button size="sm" variant="default" disabled={busy} onClick={onUse}>
              Use
            </Button>
          )}
          <Button
            size="icon"
            variant="ghost"
            className="size-8 text-muted-foreground hover:text-destructive"
            aria-label={`Remove ${account.email}`}
            disabled={busy}
            onClick={onRemove}
          >
            <Icon name="Trash2" className="size-4" />
          </Button>
        </div>
      </div>

      {account.quota && account.quota.buckets.length > 0 ? (
        <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {account.quota.buckets.map((bucket) => (
            <QuotaBar
              key={bucket.id}
              label={bucket.label}
              usedPercent={bucket.usedPercent}
              resetsAt={bucket.resetsAt}
            />
          ))}
        </div>
      ) : account.quota?.error ? (
        <p className="mt-2.5 text-xs text-muted-foreground">{account.quota.error}</p>
      ) : (
        <p className="mt-2.5 text-xs text-muted-foreground">Loading quotas…</p>
      )}
    </div>
  );
}

function AgyPoolManager({ compact = false }: { compact?: boolean }) {
  const { rpc, state, error, setError, report, refetch } = usePoolState();
  const [busy, setBusy] = useState(false);
  const [labelInput, setLabelInput] = useState("");
  const [redirectInput, setRedirectInput] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const copyText = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
    }
    setCopiedLink(true);
    window.setTimeout(() => setCopiedLink(false), 2000);
  }, []);

  const handleStartLogin = async (options?: { openWindow?: boolean; copyToClipboard?: boolean }) => {
    const openWindow = options?.openWindow ?? true;
    const copyToClipboard = options?.copyToClipboard ?? false;
    setBusy(true);
    setError(null);
    try {
      const trimmedLabel = labelInput.trim();
      const login = await rpc.call(
        "login_start",
        trimmedLabel ? { label: trimmedLabel } : {},
      );
      setLabelInput("");
      if (copyToClipboard) {
        await copyText(login.authUrl);
      }
      if (openWindow) {
        window.open(login.authUrl, "_blank", "noopener,noreferrer");
      }
      refetch();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
    }
  };

  const handleStartLoginSubmit = (event: FormEvent) => {
    event.preventDefault();
    void handleStartLogin({ openWindow: true, copyToClipboard: false });
  };

  const handleCompleteLogin = async (event: FormEvent) => {
    event.preventDefault();
    if (!redirectInput.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await rpc.call("login_complete", { redirectInput: redirectInput.trim() });
      setRedirectInput("");
      refetch();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
    }
  };

  const handleCancelLogin = async () => {
    setBusy(true);
    try {
      await rpc.call("login_cancel", null);
      setRedirectInput("");
      refetch();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
    }
  };

  const handleUseAccount = async (accountId: string | null) => {
    setBusy(true);
    setError(null);
    try {
      await rpc.call("account_use", { accountId });
      refetch();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveAccount = async (accountId: string) => {
    setBusy(true);
    setError(null);
    try {
      await rpc.call("account_remove", { accountId });
      refetch();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshQuotas = async () => {
    setRefreshing(true);
    setError(null);
    try {
      await rpc.call("usage_refresh", {});
      refetch();
    } catch (cause) {
      report(cause);
    } finally {
      setRefreshing(false);
    }
  };

  const isNativeActive = state !== null && state.activeAccountId === null;

  return (
    <div className={cn("space-y-5", !compact && "mx-auto max-w-2xl px-6 py-8")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">
            Agy Pool
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Sign in with multiple Google accounts and switch the active account for{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">antigravity-plus</code>{" "}
            at any time—no restarts or Keychain swaps.
          </p>
        </div>

        <Button
          size="sm"
          variant="outline"
          disabled={refreshing || !state || state.accounts.length === 0}
          onClick={handleRefreshQuotas}
        >
          <Icon name="RefreshCw" className={cn("mr-1.5 size-3.5", refreshing && "animate-spin")} />
          Refresh quotas
        </Button>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      {/* Add account / pending OAuth flow */}
      <div className="rounded-lg border border-border bg-card p-4">
        {!state?.pendingLogin ? (
          <form onSubmit={handleStartLoginSubmit} className="flex flex-wrap items-center gap-2">
            <Input
              value={labelInput}
              onChange={(e) => setLabelInput(e.target.value)}
              placeholder="Optional label (e.g. personal, work)"
              className="min-w-44 flex-1"
              disabled={busy}
            />
            <Button type="submit" disabled={busy}>
              <Icon name="Plus" className="mr-1.5 size-4" />
              Add Google account
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void handleStartLogin({ openWindow: false, copyToClipboard: true })}
            >
              <Icon name="Copy" className="mr-1.5 size-4" />
              Copy sign-in link
            </Button>
          </form>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium text-foreground">
                Waiting for Google sign-in…
              </p>
              <Button size="sm" variant="ghost" onClick={handleCancelLogin} disabled={busy}>
                Cancel
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Open or share the sign-in link below. After signing in on Google&apos;s page, it will
              redirect to <code className="rounded bg-muted px-1">antigravity.google/oauth-callback</code>{" "}
              and show an authorization code—paste that code (or the full redirected URL) below.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" asChild>
                <a href={state.pendingLogin.authUrl} target="_blank" rel="noopener noreferrer">
                  Open Google sign-in
                </a>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void copyText(state.pendingLogin!.authUrl)}
              >
                <Icon name={copiedLink ? "Check" : "Copy"} className="mr-1.5 size-3.5" />
                {copiedLink ? "Copied!" : "Copy link"}
              </Button>
            </div>
            {state.pendingLogin.error && (
              <p className="text-xs text-destructive">{state.pendingLogin.error}</p>
            )}
            <form onSubmit={handleCompleteLogin} className="flex gap-2">
              <Input
                value={redirectInput}
                onChange={(e) => setRedirectInput(e.target.value)}
                placeholder="Paste authorization code or redirected URL"
                className="flex-1 text-xs"
                disabled={busy}
              />
              <Button type="submit" size="sm" disabled={busy || !redirectInput.trim()}>
                Complete
              </Button>
            </form>
          </div>
        )}
      </div>

      {/* Account list */}
      <div className="space-y-2.5">
        {state === null ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            Loading accounts…
          </div>
        ) : state.accounts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
            No pooled Google accounts yet. Add one above to get started.
          </div>
        ) : (
          state.accounts.map((account) => (
            <AccountCard
              key={account.id}
              account={account}
              isActive={state.activeAccountId === account.id}
              busy={busy}
              onUse={() => handleUseAccount(account.id)}
              onRemove={() => handleRemoveAccount(account.id)}
            />
          ))
        )}

        {/* Native agy login fallback */}
        {state && (
          <div
            className={cn(
              "flex items-center justify-between gap-3 rounded-lg border p-3.5",
              isNativeActive ? "border-primary bg-card" : "border-border/70 bg-card/40",
            )}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium text-foreground">
                  Native <code className="text-xs">agy</code> login
                </span>
                {isNativeActive && (
                  <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                    Active
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Pass requests through directly using your machine&apos;s default Keychain sign-in.
              </p>
            </div>
            {!isNativeActive && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => handleUseAccount(null)}
              >
                Use native
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Proxy status footer */}
      {state && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
          <span>
            Proxy:{" "}
            {state.proxy.listening
              ? `127.0.0.1:${state.proxy.port} · ${state.proxy.requestCount} reqs`
              : "ready (starts on first request)"}
          </span>
          {state.proxy.lastRequest && (
            <span className="truncate font-mono">
              Last: {state.proxy.lastRequest.status} {state.proxy.lastRequest.path} (
              {state.proxy.lastRequest.accountEmail ?? "native"})
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function AgyPoolNavPage() {
  return (
    <div className="h-full overflow-y-auto">
      <AgyPoolManager />
    </div>
  );
}

function AgyPoolSettingsSection() {
  return <AgyPoolManager compact />;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "accounts",
    title: "Agy Pool",
    icon: "Users",
    path: "accounts",
    component: AgyPoolNavPage,
  });

  app.slots.settingsSection({
    id: "accounts",
    title: "Google accounts",
    description: "Add Google accounts and manually switch the active account for Antigravity.",
    component: AgyPoolSettingsSection,
  });

  // Per-thread quick account switcher in thread menu for antigravity-plus threads.
  app.slots.experimental_threadAction({
    id: "switch-account",
    title: "Switch Agy account",
    icon: "Users",
    group: "settings",
    order: 90,
    useData: () => {
      const { rpc, state } = usePoolState();
      return { rpc, state };
    },
    item: ({ thread, data }) => {
      const { rpc, state } = data;
      if (!state || state.accounts.length === 0) return null;
      const override = state.threadOverrides[thread.id];
      const effectiveId = override === "native" ? null : (override ?? state.activeAccountId);
      const effectiveAccount = state.accounts.find((a) => a.id === effectiveId);
      const detail =
        override === "native"
          ? "Native agy (pinned)"
          : effectiveAccount
            ? `${effectiveAccount.label}${override ? " (pinned)" : ""}`
            : "Native agy";

      const choices = [
        ...state.accounts.map((a) => ({
          id: a.id,
          label: `${a.label} (${a.email})`,
          selected: effectiveId === a.id && override !== undefined,
        })),
        {
          id: "native",
          label: "Native agy login",
          selected: override === "native",
        },
        ...(override
          ? [
              {
                id: "default",
                label: "Use global default",
                selected: false,
              },
            ]
          : []),
      ];

      return {
        label: "Agy account",
        detail,
        icon: "Users",
        choices: {
          items: choices,
          hint: "Pins an account for this thread without restarting it.",
        },
        run: async ({ value }) => {
          if (!value) return;
          await rpc.call("account_use", {
            accountId: value === "default" ? null : value,
            threadId: thread.id,
          });
        },
      };
    },
  });
});
