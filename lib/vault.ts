import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { refreshAccessToken, type OAuthTokens } from "./oauth.js";

export interface PoolAccount {
  id: string;
  label: string;
  email: string;
  projectId: string | null;
  tier: string | null;
  addedAt: string;
}

export interface PoolState {
  accounts: PoolAccount[];
  /** Global active account ID, or null to pass through to native `agy` login. */
  activeAccountId: string | null;
  /** Optional per-thread override: accountId, or "native" to bypass pool for that thread. */
  threadOverrides: Record<string, string>;
}

interface StoredTokenEntry {
  refreshToken: string;
  accessToken?: string;
  expiresAtMs?: number;
}

interface TokenFile {
  version: 1;
  tokens: Record<string, StoredTokenEntry>;
}

const STATE_KV_KEY = "pool-state-v1";
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 120_000;

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(temp, filePath);
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Already renamed.
    }
  }
}

export class AccountVault {
  private readonly tokensPath: string;
  private readonly inflightRefresh = new Map<string, Promise<{ accessToken: string; expiresAtMs: number }>>();
  private stateCache: PoolState | null = null;
  private tokensCache: TokenFile | null = null;

  constructor(private readonly bb: BbPluginApi) {
    const filesDir = bb.storage.experimental_directory();
    this.tokensPath = join(filesDir, "tokens.json");
  }

  private readTokensFile(): TokenFile {
    if (this.tokensCache) return this.tokensCache;
    if (!existsSync(this.tokensPath)) {
      this.tokensCache = { version: 1, tokens: {} };
      return this.tokensCache;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.tokensPath, "utf8")) as TokenFile;
      if (parsed && parsed.version === 1 && parsed.tokens && typeof parsed.tokens === "object") {
        this.tokensCache = parsed;
        return parsed;
      }
    } catch (err) {
      this.bb.log.warn(`Could not read tokens.json: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.tokensCache = { version: 1, tokens: {} };
    return this.tokensCache;
  }

  private writeTokensFile(data: TokenFile): void {
    this.tokensCache = data;
    atomicWriteJson(this.tokensPath, data);
  }

  async getState(): Promise<PoolState> {
    if (this.stateCache) return this.stateCache;
    const saved = await this.bb.storage.kv.get<PoolState>(STATE_KV_KEY);
    const state: PoolState = {
      accounts: Array.isArray(saved?.accounts) ? saved.accounts : [],
      activeAccountId: typeof saved?.activeAccountId === "string" ? saved.activeAccountId : null,
      threadOverrides:
        saved?.threadOverrides && typeof saved.threadOverrides === "object"
          ? { ...saved.threadOverrides }
          : {},
    };
    this.stateCache = state;
    return state;
  }

  private async saveState(state: PoolState): Promise<void> {
    this.stateCache = state;
    await this.bb.storage.kv.set(STATE_KV_KEY, state);
  }

  async upsertAccount(params: {
    email: string;
    label?: string;
    projectId: string | null;
    tier: string | null;
    tokens: OAuthTokens;
  }): Promise<PoolAccount> {
    const state = await this.getState();
    const existing = state.accounts.find(
      (a) => a.email.toLowerCase() === params.email.toLowerCase(),
    );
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
      projectId: params.projectId ?? existing?.projectId ?? null,
      tier: params.tier ?? existing?.tier ?? null,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
    };

    const nextAccounts = existing
      ? state.accounts.map((a) => (a.id === id ? account : a))
      : [...state.accounts, account];

    const tokenFile = this.readTokensFile();
    tokenFile.tokens[id] = {
      refreshToken: params.tokens.refreshToken,
      accessToken: params.tokens.accessToken,
      expiresAtMs: params.tokens.expiresAtMs,
    };
    this.writeTokensFile(tokenFile);

    // If this is the first account added and nothing is active yet, activate it.
    const activeAccountId = state.activeAccountId ?? id;
    await this.saveState({
      ...state,
      accounts: nextAccounts,
      activeAccountId,
    });
    return account;
  }

  async updateProjectId(accountId: string, projectId: string): Promise<void> {
    await this.updateAccountProfile(accountId, { projectId });
  }

  async updateAccountProfile(
    accountId: string,
    patch: { projectId?: string | null; tier?: string | null },
  ): Promise<void> {
    const state = await this.getState();
    const target = state.accounts.find((a) => a.id === accountId);
    if (!target) return;
    const nextProjectId =
      typeof patch.projectId === "string" && patch.projectId.trim()
        ? patch.projectId.trim()
        : target.projectId;
    const nextTier =
      typeof patch.tier === "string" && patch.tier.trim()
        ? patch.tier.trim()
        : target.tier;
    if (nextProjectId === target.projectId && nextTier === target.tier) return;
    await this.saveState({
      ...state,
      accounts: state.accounts.map((a) =>
        a.id === accountId ? { ...a, projectId: nextProjectId, tier: nextTier } : a,
      ),
    });
  }

  async renameAccount(accountId: string, label: string): Promise<PoolAccount> {
    const trimmed = label.trim();
    if (!trimmed) throw new Error("Label cannot be empty");
    const state = await this.getState();
    const target = state.accounts.find((a) => a.id === accountId);
    if (!target) throw new Error(`Account not found: ${accountId}`);
    const updated = { ...target, label: trimmed };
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
    const nextActive =
      state.activeAccountId === target.id ? (nextAccounts[0]?.id ?? null) : state.activeAccountId;
    const nextOverrides: Record<string, string> = {};
    for (const [tid, aid] of Object.entries(state.threadOverrides)) {
      if (aid !== target.id) nextOverrides[tid] = aid;
    }

    const tokenFile = this.readTokensFile();
    delete tokenFile.tokens[target.id];
    this.writeTokensFile(tokenFile);

    await this.saveState({
      accounts: nextAccounts,
      activeAccountId: nextActive,
      threadOverrides: nextOverrides,
    });
    return target;
  }

  async setActiveAccount(idOrEmailOrNative: string | null, threadId?: string): Promise<PoolState> {
    const state = await this.getState();

    if (threadId) {
      const nextOverrides = { ...state.threadOverrides };
      if (idOrEmailOrNative === null || idOrEmailOrNative === "default") {
        delete nextOverrides[threadId];
      } else if (idOrEmailOrNative === "native") {
        nextOverrides[threadId] = "native";
      } else {
        const account = this.findAccountInState(state, idOrEmailOrNative);
        if (!account) throw new Error(`Account not found: ${idOrEmailOrNative}`);
        nextOverrides[threadId] = account.id;
      }
      const next = { ...state, threadOverrides: nextOverrides };
      await this.saveState(next);
      return next;
    }

    if (idOrEmailOrNative === null || idOrEmailOrNative === "native") {
      const next = { ...state, activeAccountId: null };
      await this.saveState(next);
      return next;
    }

    const account = this.findAccountInState(state, idOrEmailOrNative);
    if (!account) throw new Error(`Account not found: ${idOrEmailOrNative}`);
    const next = { ...state, activeAccountId: account.id };
    await this.saveState(next);
    return next;
  }

  async clearThreadOverride(threadId: string): Promise<void> {
    const state = await this.getState();
    if (!(threadId in state.threadOverrides)) return;
    const nextOverrides = { ...state.threadOverrides };
    delete nextOverrides[threadId];
    await this.saveState({ ...state, threadOverrides: nextOverrides });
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

  /**
   * Resolves which pooled account handles a given threadId (or null for native pass-through).
   */
  async resolveAccountForThread(threadId: string | null): Promise<PoolAccount | null> {
    const state = await this.getState();
    const override = threadId ? state.threadOverrides[threadId] : undefined;
    if (override === "native") return null;
    const targetId = override ?? state.activeAccountId;
    if (!targetId) return null;
    return state.accounts.find((a) => a.id === targetId) ?? null;
  }

  async getAccessToken(accountId: string, forceRefresh = false): Promise<string> {
    const { accessToken } = await this.getAccessTokenWithExpiry(accountId, forceRefresh);
    return accessToken;
  }

  async getAccessTokenWithExpiry(
    accountId: string,
    forceRefresh = false,
  ): Promise<{ accessToken: string; expiresAtMs: number }> {
    const tokenFile = this.readTokensFile();
    const entry = tokenFile.tokens[accountId];
    if (!entry?.refreshToken) {
      throw new Error(`No OAuth refresh token stored for account ${accountId}`);
    }

    if (
      !forceRefresh &&
      entry.accessToken &&
      typeof entry.expiresAtMs === "number" &&
      entry.expiresAtMs - Date.now() > ACCESS_TOKEN_REFRESH_MARGIN_MS
    ) {
      return { accessToken: entry.accessToken, expiresAtMs: entry.expiresAtMs };
    }

    const existing = this.inflightRefresh.get(accountId);
    if (existing) return existing;

    const promise = (async () => {
      try {
        const refreshed = await refreshAccessToken(entry.refreshToken);
        const latestFile = this.readTokensFile();
        latestFile.tokens[accountId] = {
          refreshToken: refreshed.refreshToken ?? entry.refreshToken,
          accessToken: refreshed.accessToken,
          expiresAtMs: refreshed.expiresAtMs,
        };
        this.writeTokensFile(latestFile);
        return { accessToken: refreshed.accessToken, expiresAtMs: refreshed.expiresAtMs };
      } finally {
        this.inflightRefresh.delete(accountId);
      }
    })();

    this.inflightRefresh.set(accountId, promise);
    return promise;
  }
}
