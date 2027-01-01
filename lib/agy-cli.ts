import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

export const AGY_FORCE_FILE_TOKEN_ENV = "AGY_CLI_FORCE_FILE_TOKEN_STORAGE";
export const AGY_TOKEN_FILENAME = "antigravity-oauth-token";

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

export function resolveAgyAppDataDir(homeDir: string = homedir()): string {
  return join(homeDir, ".gemini", "antigravity-cli");
}

export function resolveAgyTokenPath(homeDir: string = homedir()): string {
  return join(resolveAgyAppDataDir(homeDir), AGY_TOKEN_FILENAME);
}

export function resolveAgyAuthStatePath(homeDir: string = homedir()): string {
  return join(resolveAgyAppDataDir(homeDir), "cache", "acp-auth-state.json");
}

export function findAgyBinary(homeDir: string = homedir()): string | null {
  const exe = process.platform === "win32" ? "agy.exe" : "agy";
  const candidateDirs: string[] = [];

  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) {
      candidateDirs.push(resolve(process.env.LOCALAPPDATA, "agy", "bin"));
    }
    candidateDirs.push(resolve(homeDir, "AppData", "Local", "agy", "bin"));
  } else {
    candidateDirs.push(resolve(homeDir, ".local", "bin"));
    if (process.platform === "darwin") {
      candidateDirs.push("/opt/homebrew/bin");
    }
    candidateDirs.push("/usr/local/bin");
  }

  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed) candidateDirs.push(trimmed);
  }

  const seen = new Set<string>();
  for (const dir of candidateDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, exe);
    try {
      if (!statSync(candidate).isFile()) continue;
      if (process.platform !== "win32") {
        accessSync(candidate, constants.X_OK);
      }
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export function atomicWriteFile(filePath: string, data: Buffer | string, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", mode);
  try {
    try {
      if (typeof data === "string") {
        writeFileSync(fd, data, "utf8");
      } else {
        writeFileSync(fd, data);
      }
    } finally {
      closeSync(fd);
    }
    renameSync(temp, filePath);
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Already renamed into place.
    }
  }
}

export function parseAgyLoginStatus(output: string): {
  signedIn: boolean;
  email: string | null;
} {
  const match = output.match(/signed in as\s+([^\s()]+@[^\s()]+)/iu);
  if (match?.[1]) {
    return { signedIn: true, email: match[1].trim() };
  }
  if (/signed in/iu.test(output) && !/not signed in/iu.test(output)) {
    return { signedIn: true, email: null };
  }
  return { signedIn: false, email: null };
}

export function extractAuthUrlFromLoginOutput(output: string): string | null {
  const oauthMatch = output.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s"'<>]+/u);
  if (oauthMatch?.[0]) return oauthMatch[0].trim();
  const genericMatch = output.match(/https:\/\/[^\s"'<>]*oauth[^\s"'<>]*/iu);
  return genericMatch?.[0]?.trim() ?? null;
}

export function normalizeLoginCodeInput(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Paste the authorization code or full callback URL.");
  }
  if (trimmed.includes("\n") || trimmed.includes("\r")) {
    const firstLine = trimmed
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find(Boolean);
    if (!firstLine) {
      throw new Error("Paste the authorization code or full callback URL.");
    }
    return firstLine;
  }
  return trimmed;
}

function shortenGroupName(groupName: string): string {
  const lower = groupName.trim().toLowerCase();
  if (lower === "gemini models") return "Gemini";
  if (lower === "claude and gpt models") return "Claude/GPT";
  if (lower === "gemini 4 argon") return "Argon";
  return groupName.replace(/\s+models$/iu, "").trim();
}

function normalizeWindow(win: string | undefined, name: string): "5h" | "7d" | "other" {
  const w = (win ?? "").trim().toLowerCase();
  const n = name.trim().toLowerCase();
  if (w === "5h" || w === "five-hour" || n.includes("five hour") || n.includes("5-hour") || n.includes("5h")) {
    return "5h";
  }
  if (w === "weekly" || w === "7d" || n.includes("weekly") || n.includes("7d")) {
    return "7d";
  }
  return "other";
}

function parseResetIso(rawReset: string | null | undefined): string | null {
  if (!rawReset) return null;
  const trimmed = rawReset.trim();
  if (!trimmed || trimmed.startsWith("1970-01-01")) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= 0) return null;
  return parsed.toISOString();
}

function sortBuckets(buckets: QuotaBucket[]): QuotaBucket[] {
  const rank = (w: QuotaBucket["window"]) => (w === "5h" ? 0 : w === "7d" ? 1 : 2);
  return [...buckets].sort((a, b) => rank(a.window) - rank(b.window));
}

function parseTsvQuotaResponse(responseText: string): QuotaBucket[] {
  const grouped = new Map<string, QuotaBucket[]>();
  for (const rawLine of responseText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;
    const pctMatch = cols[2]?.match(/(\d+(?:\.\d+)?)\s*%/u);
    if (!pctMatch) continue;
    const remainingPct = Math.min(100, Math.max(0, Number(pctMatch[1])));
    const remaining = remainingPct / 100;
    const usedPercent = Math.min(100, Math.max(0, Math.round(100 - remainingPct)));
    const shortGroup = shortenGroupName(cols[0] || "Quota");
    const bucketName = cols[1] || "";
    const win = normalizeWindow(undefined, bucketName);
    const label = win === "other" ? `${shortGroup} ${bucketName}`.trim() : `${shortGroup} ${win}`;
    const list = grouped.get(shortGroup) ?? [];
    list.push({
      id: `${shortGroup.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}-${win}`,
      label,
      window: win,
      usedPercent,
      remainingFraction: remaining,
      resetsAt: parseResetIso(cols[3]),
    });
    grouped.set(shortGroup, list);
  }
  const result: QuotaBucket[] = [];
  for (const list of grouped.values()) {
    result.push(...sortBuckets(list));
  }
  return result;
}

export function parseAgyUsageJson(rawStdout: string, fetchedAt = new Date().toISOString()): AccountQuotaSummary {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return { fetchedAt, buckets: [], error: "Empty output from `agy usage --json`" };
  }

  let jsonText = trimmed;
  if (!jsonText.startsWith("{")) {
    const idx = jsonText.indexOf("{");
    if (idx !== -1) jsonText = jsonText.slice(idx);
  }

  let parsed: {
    status?: string;
    response?: string;
    error?: string;
    command?: {
      name?: string;
      data?: {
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
    };
  };

  try {
    parsed = JSON.parse(jsonText) as typeof parsed;
  } catch {
    return { fetchedAt, buckets: [], error: "Could not parse `agy usage --json` output" };
  }

  if (parsed.status && parsed.status.toUpperCase() !== "SUCCESS") {
    return {
      fetchedAt,
      buckets: [],
      error: parsed.error || parsed.response || `agy usage returned ${parsed.status}`,
    };
  }

  const groups = parsed.command?.data?.groups;
  if (Array.isArray(groups) && groups.length > 0) {
    const buckets: QuotaBucket[] = [];
    for (const group of groups) {
      const shortGroup = shortenGroupName(group.displayName ?? group.name ?? "Quota");
      const groupBuckets: QuotaBucket[] = [];
      for (const b of group.buckets ?? []) {
        const rawFrac = b.remainingFraction ?? b.remaining_fraction;
        if (b.disabled || typeof rawFrac !== "number" || !Number.isFinite(rawFrac)) continue;
        const remaining = Math.min(1, Math.max(0, rawFrac));
        const usedPercent = Math.min(100, Math.max(0, Math.round((1 - remaining) * 100)));
        const bucketName = b.displayName ?? b.name ?? "";
        const win = normalizeWindow(b.window, bucketName);
        const label = win === "other" ? `${shortGroup} ${bucketName}`.trim() : `${shortGroup} ${win}`;
        groupBuckets.push({
          id: b.bucketId ?? b.id ?? `${shortGroup.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}-${win}`,
          label,
          window: win,
          usedPercent,
          remainingFraction: remaining,
          resetsAt: parseResetIso(b.resetTime ?? b.reset_time),
        });
      }
      buckets.push(...sortBuckets(groupBuckets));
    }
    return { fetchedAt, buckets, error: null };
  }

  if (typeof parsed.response === "string" && parsed.response.trim()) {
    const tsvBuckets = parseTsvQuotaResponse(parsed.response);
    if (tsvBuckets.length > 0) {
      return { fetchedAt, buckets: tsvBuckets, error: null };
    }
  }

  return { fetchedAt, buckets: [], error: "No quota windows reported by `agy usage`" };
}

export function classifyAgyError(raw: string): string {
  const clean = raw.replace(/\s+/gu, " ").trim();
  if (/please sign in|not signed in|unauthenticated|invalid_grant|invalid_client|token.*expired/iu.test(clean)) {
    return "Sign-in expired — click Re-sign in to refresh this account";
  }
  if (/enoent|not found/iu.test(clean)) {
    return "Antigravity CLI (`agy`) not found on host";
  }
  return clean.slice(0, 200) || "Failed to query `agy usage`";
}
