import { createHash, randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

export const CLOUD_CODE_UPSTREAM = "https://daily-cloudcode-pa.googleapis.com";
export const CLOUD_CODE_USER_AGENT = "antigravity/cli/1.5.27 (aidev_client; os_type=darwin; arch=arm64)";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
export const ANTIGRAVITY_REDIRECT_URI = "https://antigravity.google/oauth-callback";

interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
}

let cachedOAuthClient: OAuthClientConfig | null = null;

export function extractOAuthClientSecret(text: string): string | null {
  // Go's binary string table can place two client secrets back to back. The
  // fixed 35-character shape keeps the first secret from consuming the next
  // one and avoids tying discovery to an adjacent hostname.
  return text.match(/GOCSPX-[A-Za-z0-9_-]{28}/)?.[0] ?? null;
}

function resolveAgyBinaryPath(): string | null {
  const exe = process.platform === "win32" ? "agy.exe" : "agy";
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = join(trimmed, exe);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch {
      continue;
    }
  }
  const fallback =
    process.platform === "win32"
      ? resolve(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "agy", "bin", "agy.exe")
      : resolve(homedir(), ".local", "bin", "agy");
  try {
    if (statSync(fallback).isFile()) {
      accessSync(fallback, constants.X_OK);
      return fallback;
    }
  } catch {
    return null;
  }
  return null;
}

function discoverOAuthClientFromAgyBinary(binaryPath: string): OAuthClientConfig {
  const size = statSync(binaryPath).size;
  const fd = openSync(binaryPath, "r");
  const CHUNK = 8 * 1024 * 1024;
  const OVERLAP = 256;
  const buf = Buffer.allocUnsafe(CHUNK + OVERLAP);
  let pos = 0;
  let clientId: string | null = null;
  let clientSecret: string | null = null;

  try {
    while (pos < size && (!clientId || !clientSecret)) {
      const n = readSync(fd, buf, 0, CHUNK + OVERLAP, pos);
      if (n <= 0) break;
      const text = buf.subarray(0, n).toString("latin1");
      if (!clientId) {
        const idMatches = text.match(/[0-9]{10,16}-[a-z0-9]{20,40}\.apps\.googleusercontent\.com/g);
        if (idMatches) {
          // Prefer the primary Antigravity Desktop OAuth client (non-secondary).
          clientId = idMatches.find((m) => m.startsWith("1071006060591-")) ?? idMatches[0] ?? null;
        }
      }
      if (!clientSecret) {
        clientSecret = extractOAuthClientSecret(text);
      }
      pos += CHUNK;
    }
  } finally {
    closeSync(fd);
  }

  if (!clientId || !clientSecret) {
    throw new Error(
      "Could not discover Antigravity OAuth client parameters from the local `agy` binary. " +
        "Ensure `agy` is installed, or set AGY_POOL_OAUTH_CLIENT_ID and AGY_POOL_OAUTH_CLIENT_SECRET.",
    );
  }
  return { clientId, clientSecret };
}

export function getOAuthClientConfig(): OAuthClientConfig {
  const envId = process.env.AGY_POOL_OAUTH_CLIENT_ID?.trim();
  const envSecret = process.env.AGY_POOL_OAUTH_CLIENT_SECRET?.trim();
  if (envId && envSecret) {
    return { clientId: envId, clientSecret: envSecret };
  }
  if (cachedOAuthClient) return cachedOAuthClient;
  const agyPath = resolveAgyBinaryPath();
  if (!agyPath) {
    throw new Error(
      "Could not find the `agy` CLI binary on PATH or in ~/.local/bin/agy. " +
        "Install Antigravity CLI first, or set AGY_POOL_OAUTH_CLIENT_ID and AGY_POOL_OAUTH_CLIENT_SECRET.",
    );
  }
  cachedOAuthClient = discoverOAuthClientFromAgyBinary(agyPath);
  return cachedOAuthClient;
}

const OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
  "openid",
].join(" ");

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  scope?: string;
}

export interface DiscoveredAccountInfo {
  email: string;
  name: string | null;
  projectId: string | null;
  tier: string | null;
}

export interface QuotaBucket {
  id: string;
  label: string;
  window: "5h" | "7d" | "other";
  usedPercent: number;
  remainingFraction: number;
  resetsAt: string | null;
}

export interface AccountQuotaSummary {
  fetchedAt: string;
  buckets: QuotaBucket[];
  error: string | null;
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

export function generatePkce(): { verifier: string; challenge: string; state: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const state = base64Url(randomBytes(24));
  return { verifier, challenge, state };
}

export function buildAuthUrl(params: {
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const { clientId } = getOAuthClientConfig();
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", OAUTH_SCOPES);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent select_account");
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export async function exchangeAuthCode(params: {
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<OAuthTokens> {
  const { clientId, clientSecret } = getOAuthClientConfig();
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code: params.code,
    redirect_uri: params.redirectUri,
    grant_type: "authorization_code",
    code_verifier: params.codeVerifier,
  });

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Google token exchange failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const data = JSON.parse(text) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!data.access_token || !data.refresh_token) {
    throw new Error("Google did not return a refresh_token. Try signing in again with consent.");
  }
  const expiresInSec = typeof data.expires_in === "number" ? data.expires_in : 3600;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAtMs: Date.now() + expiresInSec * 1000,
    scope: data.scope,
  };
}

export async function refreshAccessToken(refreshToken: string): Promise<{
  accessToken: string;
  expiresAtMs: number;
  refreshToken?: string;
}> {
  const { clientId, clientSecret } = getOAuthClientConfig();
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });

  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Google token refresh failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const data = JSON.parse(text) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!data.access_token) {
    throw new Error("Google token refresh returned no access_token");
  }
  const expiresInSec = typeof data.expires_in === "number" ? data.expires_in : 3600;
  return {
    accessToken: data.access_token,
    expiresAtMs: Date.now() + expiresInSec * 1000,
    refreshToken: data.refresh_token,
  };
}

export async function discoverAccountInfo(accessToken: string): Promise<DiscoveredAccountInfo> {
  let email = "";
  let name: string | null = null;

  try {
    const userRes = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (userRes.ok) {
      const info = (await userRes.json()) as { email?: string; name?: string };
      if (typeof info.email === "string") email = info.email;
      if (typeof info.name === "string" && info.name.trim()) name = info.name.trim();
    }
  } catch {
    // Non-fatal; continue to loadCodeAssist.
  }

  let projectId: string | null = null;
  let tier: string | null = null;

  const loadRes = await fetch(`${CLOUD_CODE_UPSTREAM}/v1internal:loadCodeAssist`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": CLOUD_CODE_USER_AGENT,
    },
    body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
  });

  if (loadRes.ok) {
    const data = (await loadRes.json()) as {
      cloudaicompanionProject?: string | { id?: string };
      paidTier?: { name?: string; id?: string };
      currentTier?: { name?: string; id?: string };
    };
    if (typeof data.cloudaicompanionProject === "string" && data.cloudaicompanionProject.trim()) {
      projectId = data.cloudaicompanionProject.trim();
    } else if (
      data.cloudaicompanionProject &&
      typeof data.cloudaicompanionProject === "object" &&
      typeof data.cloudaicompanionProject.id === "string"
    ) {
      projectId = data.cloudaicompanionProject.id.trim();
    }
    tier =
      data.paidTier?.name ??
      data.currentTier?.name ??
      data.paidTier?.id ??
      data.currentTier?.id ??
      null;
  }

  return {
    email: email || "unknown@google",
    name,
    projectId,
    tier,
  };
}

function shortenGroupName(groupName: string): string {
  const lower = groupName.trim().toLowerCase();
  if (lower === "gemini models") return "Gemini";
  if (lower === "claude and gpt models") return "Claude/GPT";
  if (lower === "gemini 4 argon") return "Argon";
  return groupName.replace(/\s+models$/i, "").trim();
}

function normalizeWindow(win: string | undefined, name: string): "5h" | "7d" | "other" {
  const w = (win ?? "").trim().toLowerCase();
  const n = name.trim().toLowerCase();
  if (w === "5h" || w === "five-hour" || n.startsWith("five hour")) return "5h";
  if (w === "weekly" || n.includes("weekly")) return "7d";
  return "other";
}

export async function fetchAccountQuota(
  accessToken: string,
  projectId: string | null,
): Promise<AccountQuotaSummary> {
  const fetchedAt = new Date().toISOString();
  if (!projectId) {
    return { fetchedAt, buckets: [], error: "No Cloud Code project ID for this account" };
  }
  try {
    const res = await fetch(`${CLOUD_CODE_UPSTREAM}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "User-Agent": CLOUD_CODE_USER_AGENT,
      },
      body: JSON.stringify({ project: projectId }),
    });
    if (!res.ok) {
      return { fetchedAt, buckets: [], error: `Quota request failed (${res.status})` };
    }
    const data = (await res.json()) as {
      groups?: Array<{
        displayName?: string;
        name?: string;
        buckets?: Array<{
          bucketId?: string;
          id?: string;
          displayName?: string;
          name?: string;
          window?: string;
          remainingFraction?: number;
          remaining_fraction?: number;
          disabled?: boolean;
          resetTime?: string | null;
          reset_time?: string | null;
        }>;
      }>;
    };

    const buckets: QuotaBucket[] = [];
    for (const group of data.groups ?? []) {
      const shortGroup = shortenGroupName(group.displayName ?? group.name ?? "Quota");
      const rawBuckets = (group.buckets ?? []).filter((b) => {
        const frac = b.remainingFraction ?? b.remaining_fraction;
        return !b.disabled && typeof frac === "number";
      });
      // Put 5h before 7d for each group (matches antigravity-plus ordering).
      rawBuckets.sort((a, b) => {
        const wa = normalizeWindow(a.window, a.displayName ?? a.name ?? "");
        const wb = normalizeWindow(b.window, b.displayName ?? b.name ?? "");
        const rank = (w: string) => (w === "5h" ? 0 : w === "7d" ? 1 : 2);
        return rank(wa) - rank(wb);
      });
      for (const b of rawBuckets) {
        const rawFrac = b.remainingFraction ?? b.remaining_fraction ?? 0;
        const remaining = Math.min(1, Math.max(0, rawFrac));
        const usedPercent = Math.min(100, Math.max(0, Math.round((1 - remaining) * 100)));
        const bucketName = b.displayName ?? b.name ?? "";
        const win = normalizeWindow(b.window, bucketName);
        const label = win === "other" ? `${shortGroup} ${bucketName}`.trim() : `${shortGroup} ${win}`;
        const rawReset = b.resetTime ?? b.reset_time;
        let resetsAt: string | null = null;
        if (rawReset) {
          const parsed = new Date(rawReset);
          if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > 0) {
            resetsAt = parsed.toISOString();
          }
        }
        buckets.push({
          id: b.bucketId ?? b.id ?? `${shortGroup.toLowerCase()}-${win}`,
          label,
          window: win,
          usedPercent,
          remainingFraction: remaining,
          resetsAt,
        });
      }
    }
    return { fetchedAt, buckets, error: null };
  } catch (err) {
    return {
      fetchedAt,
      buckets: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface PendingLoginSession {
  id: string;
  label?: string;
  authUrl: string;
  redirectUri: string;
  state: string;
  codeVerifier: string;
  createdAt: string;
}

/**
 * Starts the exact same PKCE OAuth flow that `agy acp --login` uses:
 * redirects to https://antigravity.google/oauth-callback so Google's hosted
 * page shows a copyable authorization code (works identically locally, remotely,
 * and on mobile without opening a local callback port).
 */
export function createHostedCallbackLogin(params: {
  id: string;
  label?: string;
}): PendingLoginSession {
  const { verifier, challenge, state } = generatePkce();
  const redirectUri = ANTIGRAVITY_REDIRECT_URI;
  const authUrl = buildAuthUrl({ redirectUri, state, codeChallenge: challenge });

  return {
    id: params.id,
    label: params.label,
    authUrl,
    redirectUri,
    state,
    codeVerifier: verifier,
    createdAt: new Date().toISOString(),
  };
}

export function parseOAuthRedirectInput(input: string): { code: string; state: string | null } {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Empty redirect URL or authorization code");
  try {
    const parsed = new URL(trimmed);
    const code = parsed.searchParams.get("code");
    const state = parsed.searchParams.get("state");
    if (!code) throw new Error("No ?code= parameter found in the pasted URL");
    return { code, state };
  } catch (err) {
    if (trimmed.includes("://")) {
      throw err instanceof Error ? err : new Error("Invalid redirect URL");
    }
    // Allow raw authorization code if user pasted just the code.
    return { code: trimmed, state: null };
  }
}
