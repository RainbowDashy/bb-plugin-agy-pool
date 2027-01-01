import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { atomicWriteFile } from "./agy-cli.ts";

export interface PoolAccount {
  id: string;
  label: string;
  email: string;
  addedAt: string;
}

export interface PoolState {
  accounts: PoolAccount[];
  /** Global active account ID, or null to use the host's native `agy` login. */
  activeAccountId: string | null;
}

interface StoredTokenV2 {
  tokenBase64: string;
  updatedAt: string;
}

interface TokenFileV2 {
  version: 2;
  tokens: Record<string, StoredTokenV2>;
}

const STATE_KV_KEY = "pool-state-v1";

export class AccountVault {
  private readonly bb: BbPluginApi;
  private readonly tokensPath: string;
  private stateCache: PoolState | null = null;
  private tokensCache: TokenFileV2 | null = null;

  constructor(bb: BbPluginApi) {
    this.bb = bb;
    const filesDir = bb.storage.experimental_directory();
    this.tokensPath = join(filesDir, "tokens.json");
  }

  private readTokensFile(): TokenFileV2 {
    if (this.tokensCache) return this.tokensCache;
    if (!existsSync(this.tokensPath)) {
      this.tokensCache = { version: 2, tokens: {} };
      return this.tokensCache;
    }
    try {
      const raw = JSON.parse(readFileSync(this.tokensPath, "utf8")) as {
        version?: number;
        tokens?: Record<string, unknown>;
      };
      if (raw?.version === 2 && raw.tokens && typeof raw.tokens === "object") {
        const cleaned: Record<string, StoredTokenV2> = {};
        for (const [id, entry] of Object.entries(raw.tokens)) {
          const e = entry as Partial<StoredTokenV2> | null;
          if (e && typeof e.tokenBase64 === "string" && e.tokenBase64.length > 0) {
            cleaned[id] = {
              tokenBase64: e.tokenBase64,
              updatedAt: typeof e.updatedAt === "string" ? e.updatedAt : new Date().toISOString(),
            };
          }
        }
        this.tokensCache = { version: 2, tokens: cleaned };
        return this.tokensCache;
      }
      if (raw?.version === 1) {
        // Legacy v0.1.x tokens used the retired OAuth client secret and cannot be reused.
        // Keep account metadata intact in KV so the user can re-sign in with one click.
        this.bb.log.info(
          "Detected legacy v1 token store; accounts will show as needing native `agy` re-sign-in.",
        );
      }
    } catch (err) {
      this.bb.log.warn(
        `Could not read tokens.json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.tokensCache = { version: 2, tokens: {} };
    return this.tokensCache;
  }

  private writeTokensFile(data: TokenFileV2): void {
    this.tokensCache = data;
    atomicWriteFile(this.tokensPath, `${JSON.stringify(data, null, 2)}\n`, 0o600);
  }

  async getState(): Promise<PoolState> {
    if (this.stateCache) return this.stateCache;
    const saved = await this.bb.storage.kv.get<{
      accounts?: Array<Partial<PoolAccount>>;
      activeAccountId?: unknown;
    }>(STATE_KV_KEY);
    const accounts: PoolAccount[] = Array.isArray(saved?.accounts)
      ? saved.accounts
          .filter(
            (a): a is PoolAccount =>
              Boolean(a && typeof a.id === "string" && typeof a.email === "string"),
          )
          .map((a) => ({
            id: a.id,
            label: typeof a.label === "string" && a.label.trim() ? a.label.trim() : a.email.split("@")[0] || a.id,
            email: a.email,
            addedAt: typeof a.addedAt === "string" ? a.addedAt : new Date().toISOString(),
          }))
      : [];
    const rawActive = typeof saved?.activeAccountId === "string" ? saved.activeAccountId : null;
    const activeAccountId = rawActive && accounts.some((a) => a.id === rawActive) ? rawActive : null;
    const state: PoolState = { accounts, activeAccountId };
    this.stateCache = state;
    return state;
  }

  private async saveState(state: PoolState): Promise<void> {
    this.stateCache = state;
    await this.bb.storage.kv.set(STATE_KV_KEY, state);
  }

  hasValidToken(accountId: string): boolean {
    const entry = this.readTokensFile().tokens[accountId];
    return Boolean(entry && entry.tokenBase64.length > 0);
  }

  getTokenBase64(accountId: string): string | null {
    return this.readTokensFile().tokens[accountId]?.tokenBase64 ?? null;
  }

  getTokenUpdatedAtMs(accountId: string): number | null {
    const raw = this.readTokensFile().tokens[accountId]?.updatedAt;
    if (!raw) return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }

  async updateAccountToken(
    accountId: string,
    tokenBase64: string,
    options?: { expectedAppliedAt?: string | null },
  ): Promise<void> {
    if (!tokenBase64) return;
    const state = await this.getState();
    // Never resurrect a token for a removed account or an expired/cleared account.
    if (!state.accounts.some((a) => a.id === accountId)) return;
    const file = this.readTokensFile();
    const existing = file.tokens[accountId];
    if (!existing) return;
    if (options?.expectedAppliedAt) {
      const appliedMs = Date.parse(options.expectedAppliedAt);
      const updatedMs = Date.parse(existing.updatedAt);
      if (Number.isFinite(appliedMs) && Number.isFinite(updatedMs) && appliedMs < updatedMs) {
        return;
      }
    }
    if (existing.tokenBase64 === tokenBase64) return;
    file.tokens[accountId] = {
      tokenBase64,
      updatedAt: new Date().toISOString(),
    };
    this.writeTokensFile(file);
  }

  clearAccountToken(accountId: string): void {
    const file = this.readTokensFile();
    if (!(accountId in file.tokens)) return;
    delete file.tokens[accountId];
    this.writeTokensFile(file);
  }

  async upsertAccount(params: {
    accountId?: string;
    email: string;
    label?: string;
    tokenBase64: string;
  }): Promise<PoolAccount> {
    const state = await this.getState();
    const byId = params.accountId
      ? state.accounts.find((a) => a.id === params.accountId)
      : undefined;

    if (params.accountId && byId && byId.email.toLowerCase() !== params.email.toLowerCase()) {
      throw new Error(
        `Signed in as ${params.email}, but expected ${byId.email}. Use 'Add Google account' to add a different account.`,
      );
    }

    const byEmail = state.accounts.find(
      (a) => a.email.toLowerCase() === params.email.toLowerCase(),
    );
    const existing = byId ?? byEmail;
    const id = existing?.id ?? `acc_${randomUUID().slice(0, 8)}`;
    const label =
      params.label?.trim() ||
      existing?.label ||
      params.email.split("@")[0] ||
      id;

    const account: PoolAccount = {
      id,
      label,
      email: params.email,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
    };

    const nextAccounts = existing
      ? state.accounts.map((a) => (a.id === id ? account : a))
      : [...state.accounts, account];

    const tokenFile = this.readTokensFile();
    tokenFile.tokens[id] = {
      tokenBase64: params.tokenBase64,
      updatedAt: new Date().toISOString(),
    };
    this.writeTokensFile(tokenFile);

    // Activate automatically if nothing valid is currently active.
    const currentActiveValid =
      state.activeAccountId !== null &&
      nextAccounts.some((a) => a.id === state.activeAccountId) &&
      Boolean(tokenFile.tokens[state.activeAccountId]);
    const activeAccountId = currentActiveValid ? state.activeAccountId : id;

    await this.saveState({
      accounts: nextAccounts,
      activeAccountId,
    });
    return account;
  }

  async renameAccount(accountId: string, label: string): Promise<PoolAccount> {
    const trimmed = label.trim();
    if (!trimmed) throw new Error("Label cannot be empty");
    const state = await this.getState();
    const target = state.accounts.find((a) => a.id === accountId);
    if (!target) throw new Error(`Account not found: ${accountId}`);
    const updated: PoolAccount = { ...target, label: trimmed };
    await this.saveState({
      ...state,
      accounts: state.accounts.map((a) => (a.id === accountId ? updated : a)),
    });
    return updated;
  }

  async removeAccount(idOrEmail: string): Promise<PoolAccount | null> {
    const state = await this.getState();
    const target = this.findAccountInState(state, idOrEmail);
    if (!target) return null;

    const nextAccounts = state.accounts.filter((a) => a.id !== target.id);
    const tokenFile = this.readTokensFile();
    delete tokenFile.tokens[target.id];
    this.writeTokensFile(tokenFile);

    let nextActive = state.activeAccountId;
    if (nextActive === target.id) {
      const nextReady = nextAccounts.find((a) => Boolean(tokenFile.tokens[a.id]));
      nextActive = nextReady?.id ?? null;
    }

    await this.saveState({
      accounts: nextAccounts,
      activeAccountId: nextActive,
    });
    return target;
  }

  async setActiveAccount(idOrEmailOrNative: string | null): Promise<PoolState> {
    const state = await this.getState();
    if (idOrEmailOrNative === null || idOrEmailOrNative === "native") {
      const next: PoolState = { ...state, activeAccountId: null };
      await this.saveState(next);
      return next;
    }

    const account = this.findAccountInState(state, idOrEmailOrNative);
    if (!account) throw new Error(`Account not found: ${idOrEmailOrNative}`);
    if (!this.hasValidToken(account.id)) {
      throw new Error(
        `Account ${account.label} <${account.email}> needs to be re-signed in before switching to it.`,
      );
    }
    const next: PoolState = { ...state, activeAccountId: account.id };
    await this.saveState(next);
    return next;
  }

  findAccountInState(state: PoolState, query: string): PoolAccount | null {
    const q = query.trim().toLowerCase();
    return (
      state.accounts.find((a) => a.id.toLowerCase() === q) ??
      state.accounts.find((a) => a.email.toLowerCase() === q) ??
      state.accounts.find((a) => a.label.toLowerCase() === q) ??
      null
    );
  }
}
