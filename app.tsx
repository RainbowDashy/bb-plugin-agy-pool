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

function summarizeAccountQuota(account: AccountView): string | null {
  if (account.needsReauth) return "re-sign in required";
  const buckets = account.quota?.buckets ?? [];
  if (buckets.length === 0) return null;
  const gemini = buckets.filter((b) => b.label.toLowerCase().startsWith("gemini"));
  const chosen = gemini.length > 0 ? gemini : buckets.slice(0, 2);
  return chosen
    .slice(0, 2)
    .map((b) => {
      const rem = Math.max(0, Math.min(100, 100 - b.usedPercent));
      const win = b.window === "other" ? b.label : b.window;
      return `${rem}% ${win}`;
    })
    .join(" · ");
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
  isSelected,
  busy,
  onUse,
  onReauth,
  onRename,
  onRemove,
}: {
  account: AccountView;
  isActive: boolean;
  isSelected: boolean;
  busy: boolean;
  onUse: () => void;
  onReauth: () => void;
  onRename: (label: string) => Promise<void>;
  onRemove: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draftLabel, setDraftLabel] = useState(account.label);

  useEffect(() => {
    setDraftLabel(account.label);
  }, [account.label]);

  const handleRenameSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draftLabel.trim();
    if (!trimmed || trimmed === account.label) {
      setEditing(false);
      return;
    }
    await onRename(trimmed);
    setEditing(false);
  };

  return (
    <div
      className={cn(
        "rounded-lg border p-4 transition-colors",
        account.needsReauth
          ? "border-amber-500/40 bg-card/80"
          : isActive
            ? "border-primary bg-card"
            : "border-border bg-card/60",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          {editing ? (
            <form onSubmit={handleRenameSubmit} className="flex items-center gap-1.5">
              <Input
                value={draftLabel}
                onChange={(e) => setDraftLabel(e.target.value)}
                className="h-7 max-w-52 text-xs"
                autoFocus
                disabled={busy}
              />
              <Button type="submit" size="sm" variant="default" className="h-7 px-2 text-xs" disabled={busy}>
                Save
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs"
                onClick={() => {
                  setDraftLabel(account.label);
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate font-medium text-foreground">{account.label}</span>
              {isActive && !account.needsReauth && (
                <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                  Active
                </span>
              )}
              {!isActive && isSelected && !account.needsReauth && (
                <span className="rounded-full border border-border px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                  Selected (paused)
                </span>
              )}
              {account.needsReauth && (
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                  Re-sign in required
                </span>
              )}
            </div>
          )}
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{account.email}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {account.needsReauth ? (
            <Button size="sm" variant="default" disabled={busy} onClick={onReauth}>
              Re-sign in
            </Button>
          ) : (
            !isSelected && (
              <Button size="sm" variant="default" disabled={busy} onClick={onUse}>
                Use
              </Button>
            )
          )}
          <Button
            size="icon"
            variant="ghost"
            className="size-8 text-muted-foreground hover:text-foreground"
            aria-label={`Rename ${account.label}`}
            disabled={busy}
            onClick={() => setEditing((v) => !v)}
          >
            <Icon name="Pencil" className="size-3.5" />
          </Button>
          {!account.needsReauth && (
            <Button
              size="icon"
              variant="ghost"
              className="size-8 text-muted-foreground hover:text-foreground"
              aria-label={`Re-sign in ${account.email}`}
              disabled={busy}
              onClick={onReauth}
            >
              <Icon name="KeyRound" className="size-3.5" />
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

      {account.needsReauth ? (
        <p className="mt-2.5 text-xs text-muted-foreground">
          Sign in again with native <code className="rounded bg-muted px-1">agy login</code> to
          restore quota tracking and account switching.
        </p>
      ) : account.quota && account.quota.buckets.length > 0 ? (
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
  const [syncingHosts, setSyncingHosts] = useState(false);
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

  const handleStartLogin = async (options?: {
    openWindow?: boolean;
    copyToClipboard?: boolean;
    reauthAccountId?: string;
    label?: string;
  }) => {
    const openWindow = options?.openWindow ?? true;
    const copyToClipboard = options?.copyToClipboard ?? false;
    setBusy(true);
    setError(null);
    try {
      const trimmedLabel = (options?.label ?? labelInput).trim();
      const login = await rpc.call("login_start", {
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
        ...(options?.reauthAccountId ? { reauthAccountId: options.reauthAccountId } : {}),
      });
      if (!options?.reauthAccountId) setLabelInput("");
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

  const handleImportCurrent = async () => {
    setBusy(true);
    setError(null);
    try {
      const trimmedLabel = labelInput.trim();
      await rpc.call("account_import", trimmedLabel ? { label: trimmedLabel } : {});
      setLabelInput("");
      refetch();
    } catch (cause) {
      report(cause);
    } finally {
      setBusy(false);
    }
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

  const handleRenameAccount = async (accountId: string, label: string) => {
    setBusy(true);
    setError(null);
    try {
      await rpc.call("account_rename", { accountId, label });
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

  const handleSyncHosts = async () => {
    setSyncingHosts(true);
    setError(null);
    try {
      await rpc.call("hosts_sync", null);
      refetch();
    } catch (cause) {
      report(cause);
    } finally {
      setSyncingHosts(false);
    }
  };

  const readyAccounts = state?.accounts.filter((a) => !a.needsReauth) ?? [];
  const routingEnabled = state?.enabled ?? true;
  const isNativeActive = state !== null && (!routingEnabled || state.activeAccountId === null);

  return (
    <div className={cn("space-y-5", !compact && "mx-auto max-w-2xl px-6 py-8")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-foreground">
            Agy Pool
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Switch the active Google account for{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">antigravity-plus</code>{" "}
            across all hosts using native <code className="rounded bg-muted px-1 py-0.5 text-xs">agy</code>{" "}
            file-token auth—existing and forked threads reload seamlessly on their next turn.
          </p>
        </div>

        <Button
          size="sm"
          variant="outline"
          disabled={refreshing || readyAccounts.length === 0}
          onClick={handleRefreshQuotas}
        >
          <Icon name="RefreshCw" className={cn("mr-1.5 size-3.5", refreshing && "animate-spin")} />
          Refresh quotas
        </Button>
      </div>

      {state && !state.enabled && (
        <div
          role="status"
          className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          Agy Pool routing is currently disabled in plugin settings. Threads use each host&apos;s
          native <code className="rounded bg-muted px-1">agy</code> login until re-enabled.
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      {/* Add account / pending native agy login flow */}
      <div className="rounded-lg border border-border bg-card p-4">
        {!state?.pendingLogin ? (
          <form onSubmit={handleStartLoginSubmit} className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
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
                Copy link
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void handleImportCurrent()}
              >
                <Icon name="Download" className="mr-1.5 size-4" />
                Import current agy
              </Button>
            </div>
          </form>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium text-foreground">
                {state.pendingLogin.reauthAccountId
                  ? `Re-authenticating ${state.pendingLogin.label ?? "account"}…`
                  : "Waiting for Google sign-in…"}
              </p>
              <Button size="sm" variant="ghost" onClick={handleCancelLogin} disabled={busy}>
                Cancel
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Sign in through <code className="rounded bg-muted px-1">agy login --no-browser</code>{" "}
              using the link below, then paste the authorization code (or full{" "}
              <code className="rounded bg-muted px-1">antigravity.google/oauth-callback</code> URL)
              from Google&apos;s page.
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
            <form onSubmit={handleCompleteLogin} className="flex gap-2">
              <Input
                value={redirectInput}
                onChange={(e) => setRedirectInput(e.target.value)}
                placeholder="Paste authorization code or callback URL"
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
            No accounts yet. Click <strong>Import current agy</strong> or{" "}
            <strong>Add Google account</strong> above.
          </div>
        ) : (
          state.accounts.map((account) => (
            <AccountCard
              key={account.id}
              account={account}
              isActive={routingEnabled && state.activeAccountId === account.id}
              isSelected={state.activeAccountId === account.id}
              busy={busy}
              onUse={() => handleUseAccount(account.id)}
              onReauth={() =>
                void handleStartLogin({
                  openWindow: true,
                  reauthAccountId: account.id,
                  label: account.label,
                })
              }
              onRename={(label) => handleRenameAccount(account.id, label)}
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
                Use each machine&apos;s own default <code className="text-[11px]">agy</code> sign-in
                without pool switching.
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

      {/* Host sync footer */}
      {state && state.hosts.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Hosts:</span>
            {state.hosts.map((host) => (
              <span
                key={host.hostId}
                className={cn(
                  "inline-flex items-center gap-1.5",
                  host.error && "text-destructive",
                )}
                title={host.error ?? (host.agyVersion ? `agy ${host.agyVersion}` : undefined)}
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    !host.connected
                      ? "bg-muted-foreground/40"
                      : host.error
                        ? "bg-destructive"
                        : host.synced
                          ? "bg-emerald-500"
                          : "bg-amber-500",
                  )}
                />
                <span>{host.name}</span>
              </span>
            ))}
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            disabled={syncingHosts}
            onClick={handleSyncHosts}
          >
            <Icon name="RefreshCw" className={cn("mr-1 size-3", syncingHosts && "animate-spin")} />
            Sync hosts
          </Button>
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
    description: "Add Google accounts and switch the active account for Antigravity Provider +.",
    component: AgyPoolSettingsSection,
  });

  // Quick global account switcher in thread menu with inline quota summary.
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
    item: ({ data }) => {
      const { rpc, state } = data;
      if (!state || !state.enabled) return null;
      const readyAccounts = state.accounts.filter((a) => !a.needsReauth);
      if (readyAccounts.length === 0) return null;

      const selectedAccount =
        state.activeAccountId === null
          ? null
          : (state.accounts.find((a) => a.id === state.activeAccountId) ?? null);
      const selectedQuota = selectedAccount ? summarizeAccountQuota(selectedAccount) : null;
      const detail = selectedAccount
        ? selectedQuota
          ? `${selectedAccount.label} (${selectedQuota})`
          : selectedAccount.label
        : "Native agy";

      const choices = [
        ...readyAccounts.map((a) => {
          const q = summarizeAccountQuota(a);
          return {
            id: a.id,
            label: q ? `${a.label} — ${q}` : `${a.label} (${a.email})`,
            selected: state.activeAccountId === a.id,
          };
        }),
        {
          id: "native",
          label: "Native agy login",
          selected: state.activeAccountId === null,
        },
      ];

      return {
        label: "Agy account",
        detail,
        icon: "Users",
        choices: {
          items: choices,
          hint: "Switches the active Google account globally; existing threads reload on their next turn.",
        },
        run: async ({ value }) => {
          if (!value) return;
          await rpc.call("account_use", {
            accountId: value === "native" ? null : value,
          });
        },
      };
    },
  });
});
