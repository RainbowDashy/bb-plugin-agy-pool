import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  AGY_FORCE_FILE_TOKEN_ENV,
  atomicWriteFile,
  classifyAgyError,
  extractAuthUrlFromLoginOutput,
  findAgyBinary,
  normalizeLoginCodeInput,
  parseAgyLoginStatus,
  parseAgyUsageJson,
  resolveAgyAppDataDir,
  resolveAgyAuthStatePath,
  resolveAgyTokenPath,
} from "./lib/agy-cli.js";
import { hostContract, hostSignals } from "./lib/host-contract.js";

const execFileAsync = promisify(execFile);

const LOGIN_START_TIMEOUT_MS = 12_000;
const LOGIN_COMPLETE_TIMEOUT_MS = 25_000;
const LOGIN_SESSION_TTL_MS = 10 * 60_000;
const QUOTA_TIMEOUT_MS = 18_000;
const STATUS_TIMEOUT_MS = 8_000;

interface PendingLoginProcess {
  loginId: string;
  agyPath: string;
  tempHome: string;
  proc: ChildProcess;
  output: string;
  stderr: string;
  exited: boolean;
  exitCode: number | null;
  retainLease: { dispose(): void };
  ttlTimer: ReturnType<typeof setTimeout>;
  lifecycleSignal: AbortSignal;
  onLifecycleAbort: () => void;
}

interface ActiveAccountMarker {
  accountId: string;
  email: string | null;
  appliedAt: string;
}

let pendingLogin: PendingLoginProcess | null = null;
let applyQueue: Promise<void> = Promise.resolve();

function isolatedAgyEnv(tempHome: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: tempHome,
    ...(process.platform === "win32" ? { USERPROFILE: tempHome } : {}),
    [AGY_FORCE_FILE_TOKEN_ENV]: "1",
  };
}

function activeMarkerPath(dataDir: string): string {
  return join(dataDir, "active-account.json");
}

function nativeBackupPath(dataDir: string): string {
  return join(dataDir, "native-backup.token");
}

function readActiveMarker(dataDir: string): ActiveAccountMarker | null {
  const path = activeMarkerPath(dataDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ActiveAccountMarker>;
    if (parsed && typeof parsed.accountId === "string" && parsed.accountId.length > 0) {
      return {
        accountId: parsed.accountId,
        email: typeof parsed.email === "string" ? parsed.email : null,
        appliedAt: typeof parsed.appliedAt === "string" ? parsed.appliedAt : new Date().toISOString(),
      };
    }
  } catch {
    // Ignore corrupt marker.
  }
  return null;
}

function cleanupPendingLogin(): void {
  const current = pendingLogin;
  if (!current) return;
  pendingLogin = null;
  clearTimeout(current.ttlTimer);
  current.lifecycleSignal.removeEventListener("abort", current.onLifecycleAbort);
  try {
    if (!current.exited && !current.proc.killed) {
      current.proc.kill("SIGTERM");
    }
  } catch {
    // Ignore kill errors.
  }
  try {
    rmSync(current.tempHome, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
  try {
    current.retainLease.dispose();
  } catch {
    // Ignore lease disposal errors.
  }
}

async function runAgyStatus(
  agyPath: string,
  env: NodeJS.ProcessEnv,
): Promise<{ signedIn: boolean; email: string | null; raw: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(agyPath, ["login", "--status"], {
      env,
      timeout: STATUS_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    const combined = `${stdout}\n${stderr}`;
    return { ...parseAgyLoginStatus(combined), raw: combined.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`;
    return { ...parseAgyLoginStatus(combined), raw: combined.trim() };
  }
}

async function runAgyVersion(agyPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(agyPath, ["--version"], {
      timeout: 5_000,
      maxBuffer: 256 * 1024,
    });
    const line = stdout.trim().split(/\r?\n/u)[0]?.trim();
    return line || null;
  } catch {
    return null;
  }
}

function touchAgyAuthStateAndClearAccountCaches(accountId: string | null): void {
  const appDataDir = resolveAgyAppDataDir();
  const cacheDir = join(appDataDir, "cache");
  for (const staleFile of ["default_project_id.txt", "onboarding.json"]) {
    try {
      unlinkSync(join(cacheDir, staleFile));
    } catch {
      // Ignore missing cache files.
    }
  }
  const authStatePayload = JSON.stringify({
    source: "agy-pool",
    accountId: accountId ?? "native",
    switchedAt: new Date().toISOString(),
    nonce: randomBytes(8).toString("hex"),
  });
  atomicWriteFile(resolveAgyAuthStatePath(), `${authStatePayload}\n`, 0o600);
}

function enqueueApply<T>(task: () => Promise<T>): Promise<T> {
  const next = applyQueue.then(task, task);
  applyQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    probe: async (_input, context) => {
      const agyPath = findAgyBinary();
      const agyVersion = agyPath ? await runAgyVersion(agyPath) : null;
      const marker = readActiveMarker(context.experimental_paths.dataDir);
      return {
        agyFound: agyPath !== null,
        agyPath,
        agyVersion,
        activeAccountId: marker?.accountId ?? null,
      };
    },

    importNativeToken: async () => {
      const agyPath = findAgyBinary();
      if (!agyPath) {
        throw new Error("Antigravity CLI (`agy`) not found on this host.");
      }
      const tokenPath = resolveAgyTokenPath();
      if (!existsSync(tokenPath)) {
        throw new Error(
          "No file-backed `agy` token found at ~/.gemini/antigravity-cli/antigravity-oauth-token. " +
            "Use 'Add Google account' to sign in directly.",
        );
      }
      const tokenBuf = readFileSync(tokenPath);
      if (tokenBuf.length === 0) {
        throw new Error("Existing `agy` token file is empty. Use 'Add Google account' instead.");
      }
      const status = await runAgyStatus(agyPath, {
        ...process.env,
        [AGY_FORCE_FILE_TOKEN_ENV]: "1",
      });
      if (!status.signedIn) {
        throw new Error(
          `Existing file token is not signed in (${status.raw || "run 'agy login'"}). Use 'Add Google account' instead.`,
        );
      }
      return {
        email: status.email ?? "unknown@google",
        tokenBase64: tokenBuf.toString("base64"),
      };
    },

    loginStart: async ({ loginId }, context) => {
      const agyPath = findAgyBinary();
      if (!agyPath) {
        throw new Error("Antigravity CLI (`agy`) not found on this host.");
      }

      cleanupPendingLogin();

      const tempHome = join(context.experimental_paths.tempDir, `login-${randomUUID().slice(0, 8)}`);
      mkdirSync(tempHome, { recursive: true, mode: 0o700 });

      const proc = spawn(agyPath, ["login", "--no-browser"], {
        env: isolatedAgyEnv(tempHome),
        stdio: ["pipe", "pipe", "pipe"],
      });
      proc.stdin?.on("error", () => {
        // Ignore EPIPE if child exits before stdin closes.
      });

      const retainLease = context.experimental_retainWorker();
      const ttlTimer = setTimeout(() => {
        if (pendingLogin?.loginId === loginId) {
          cleanupPendingLogin();
        }
      }, LOGIN_SESSION_TTL_MS);
      ttlTimer.unref?.();

      const onLifecycleAbort = () => cleanupPendingLogin();
      const session: PendingLoginProcess = {
        loginId,
        agyPath,
        tempHome,
        proc,
        output: "",
        stderr: "",
        exited: false,
        exitCode: null,
        retainLease,
        ttlTimer,
        lifecycleSignal: context.lifecycle.signal,
        onLifecycleAbort,
      };
      pendingLogin = session;

      context.lifecycle.signal.addEventListener("abort", onLifecycleAbort, {
        once: true,
      });

      const authUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn();
        };

        const timer = setTimeout(() => {
          finish(() => {
            cleanupPendingLogin();
            rejectUrl(
              new Error(
                `Timed out waiting for \`agy login --no-browser\` sign-in link. Output: ${(session.output + " " + session.stderr).trim().slice(0, 200)}`,
              ),
            );
          });
        }, LOGIN_START_TIMEOUT_MS);

        const checkOutput = () => {
          const url = extractAuthUrlFromLoginOutput(`${session.output}\n${session.stderr}`);
          if (url) {
            finish(() => resolveUrl(url));
          }
        };

        proc.stdout?.on("data", (chunk: Buffer | string) => {
          session.output += chunk.toString();
          checkOutput();
        });
        proc.stderr?.on("data", (chunk: Buffer | string) => {
          session.stderr += chunk.toString();
          checkOutput();
        });
        proc.once("error", (err) => {
          session.exited = true;
          finish(() => {
            cleanupPendingLogin();
            rejectUrl(new Error(`Could not run \`agy login --no-browser\`: ${err.message}`));
          });
        });
        proc.once("close", (code) => {
          session.exited = true;
          session.exitCode = code;
          finish(() => {
            const detail = (session.stderr || session.output).trim().slice(0, 300);
            cleanupPendingLogin();
            rejectUrl(
              new Error(
                `\`agy login --no-browser\` exited early (code ${code ?? "unknown"})${detail ? `: ${detail}` : ""}`,
              ),
            );
          });
        });
      });

      return { loginId, authUrl };
    },

    loginComplete: async ({ loginId, codeOrUrl }) => {
      const session = pendingLogin;
      if (!session || session.loginId !== loginId) {
        throw new Error("Sign-in session expired or was cancelled. Click 'Add Google account' again.");
      }
      if (session.exited) {
        const detail = (session.stderr || session.output).trim().slice(0, 300);
        cleanupPendingLogin();
        throw new Error(
          `Sign-in process already ended${detail ? `: ${detail}` : ""}. Start sign-in again.`,
        );
      }

      const cleanedInput = normalizeLoginCodeInput(codeOrUrl);
      const { agyPath, tempHome, proc } = session;
      clearTimeout(session.ttlTimer);

      try {
        await new Promise<void>((resolveExit, rejectExit) => {
          let settled = false;
          const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn();
          };

          const timer = setTimeout(() => {
            finish(() => rejectExit(new Error("Timed out waiting for `agy login` to complete.")));
          }, LOGIN_COMPLETE_TIMEOUT_MS);

          proc.once("error", (err) => {
            session.exited = true;
            finish(() => rejectExit(err));
          });
          proc.once("close", (code) => {
            session.exited = true;
            session.exitCode = code;
            if (code === 0) {
              finish(() => resolveExit());
            } else {
              const detail = (session.stderr || session.output).trim().slice(0, 300);
              finish(() =>
                rejectExit(
                  new Error(
                    `Google sign-in failed (exit ${code ?? "unknown"})${detail ? `: ${detail}` : ""}`,
                  ),
                ),
              );
            }
          });

          proc.stdin?.write(`${cleanedInput}\n`);
          proc.stdin?.end();
        });

        const tokenPath = resolveAgyTokenPath(tempHome);
        if (!existsSync(tokenPath)) {
          throw new Error(
            "`agy login` finished without writing an OAuth token file. Ensure `agy` is up to date.",
          );
        }
        const tokenBuf = readFileSync(tokenPath);
        if (tokenBuf.length === 0) {
          throw new Error("`agy login` wrote an empty OAuth token file.");
        }

        const status = await runAgyStatus(agyPath, isolatedAgyEnv(tempHome));
        return {
          email: status.email ?? "unknown@google",
          tokenBase64: tokenBuf.toString("base64"),
        };
      } finally {
        cleanupPendingLogin();
      }
    },

    loginCancel: async ({ loginId }) => {
      if (!pendingLogin) return { cancelled: false };
      if (loginId && pendingLogin.loginId !== loginId) return { cancelled: false };
      cleanupPendingLogin();
      return { cancelled: true };
    },

    applyAccount: async ({ accountId, email, tokenBase64 }, context) => {
      return enqueueApply(async () => {
        const dataDir = context.experimental_paths.dataDir;
        const tokenPath = resolveAgyTokenPath(homedir());
        const backupPath = nativeBackupPath(dataDir);
        const markerPath = activeMarkerPath(dataDir);
        const prevMarker = readActiveMarker(dataDir);

        let previousAccountId: string | null = null;
        let previousAppliedAt: string | null = null;
        let previousTokenBase64: string | null = null;
        let currentDiskBuf: Buffer | null = null;

        if (existsSync(tokenPath)) {
          try {
            const buf = readFileSync(tokenPath);
            if (buf.length > 0) currentDiskBuf = buf;
          } catch {
            // Non-fatal if unreadable.
          }
        }

        // Only capture the prior disk token when switching away from a different pooled account
        // (never overwrite a freshly re-authenticated token for the same accountId).
        if (prevMarker && prevMarker.accountId !== accountId && currentDiskBuf) {
          previousAccountId = prevMarker.accountId;
          previousAppliedAt = prevMarker.appliedAt;
          previousTokenBase64 = currentDiskBuf.toString("base64");
        }

        if (accountId && tokenBase64) {
          const nextBuf = Buffer.from(tokenBase64, "base64");
          if (nextBuf.length === 0) {
            throw new Error("Refusing to write empty token file.");
          }

          // No-op if the exact same account and identical token bytes are already applied:
          // avoids unnecessary antigravity-plus worker recycles.
          if (prevMarker?.accountId === accountId && currentDiskBuf?.equals(nextBuf)) {
            return {
              appliedAccountId: accountId,
              previousAccountId: null,
              previousAppliedAt: null,
              previousTokenBase64: null,
            };
          }

          // Back up original native file token once before our first pool overwrite (critical on Linux).
          // Fail loudly if the backup fails so we never silently destroy the user's native login.
          if (!prevMarker && currentDiskBuf && !existsSync(backupPath)) {
            atomicWriteFile(backupPath, currentDiskBuf, 0o600);
          }

          atomicWriteFile(tokenPath, nextBuf, 0o600);
          touchAgyAuthStateAndClearAccountCaches(accountId);
          atomicWriteFile(
            markerPath,
            `${JSON.stringify({ accountId, email, appliedAt: new Date().toISOString() }, null, 2)}\n`,
            0o600,
          );
          return {
            appliedAccountId: accountId,
            previousAccountId,
            previousAppliedAt,
            previousTokenBase64,
          };
        }

        // Switching back to native agy login.
        const hasBackup = existsSync(backupPath);
        if (!prevMarker && !hasBackup) {
          return {
            appliedAccountId: null,
            previousAccountId: null,
            previousAppliedAt: null,
            previousTokenBase64: null,
          };
        }

        if (hasBackup) {
          const backupBuf = readFileSync(backupPath);
          if (backupBuf.length > 0) {
            atomicWriteFile(tokenPath, backupBuf, 0o600);
          }
          unlinkSync(backupPath);
        } else if (prevMarker) {
          // No prior native file existed before pool activation (e.g. macOS Keychain-only or fresh Linux host):
          // remove the pooled token file so it neither stays active nor poisons future native backups.
          try {
            unlinkSync(tokenPath);
          } catch {
            // Ignore ENOENT.
          }
        }
        try {
          unlinkSync(markerPath);
        } catch {
          // Ignore missing marker.
        }
        touchAgyAuthStateAndClearAccountCaches(null);
        return {
          appliedAccountId: null,
          previousAccountId,
          previousAppliedAt,
          previousTokenBase64,
        };
      });
    },

    fetchQuota: async ({ tokenBase64 }, context) => {
      const fetchedAt = new Date().toISOString();
      const agyPath = findAgyBinary();
      if (!agyPath) {
        return {
          fetchedAt,
          buckets: [],
          error: "Antigravity CLI (`agy`) not found on host",
          authExpired: false,
          updatedTokenBase64: null,
        };
      }

      const tempHome = join(context.experimental_paths.tempDir, `quota-${randomUUID().slice(0, 8)}`);
      const tokenPath = resolveAgyTokenPath(tempHome);
      const originalBuf = Buffer.from(tokenBase64, "base64");

      try {
        mkdirSync(tempHome, { recursive: true, mode: 0o700 });
        atomicWriteFile(tokenPath, originalBuf, 0o600);

        const { stdout } = await execFileAsync(agyPath, ["usage", "--json"], {
          env: isolatedAgyEnv(tempHome),
          timeout: QUOTA_TIMEOUT_MS,
          maxBuffer: 2 * 1024 * 1024,
        });

        const parsed = parseAgyUsageJson(stdout, fetchedAt);

        let updatedTokenBase64: string | null = null;
        if (existsSync(tokenPath)) {
          const afterBuf = readFileSync(tokenPath);
          if (afterBuf.length > 0 && !afterBuf.equals(originalBuf)) {
            updatedTokenBase64 = afterBuf.toString("base64");
          }
        }

        const authExpired = Boolean(
          parsed.error && /sign in|unauthenticated|expired/iu.test(parsed.error),
        );
        return {
          fetchedAt: parsed.fetchedAt,
          buckets: parsed.buckets,
          error: parsed.error,
          authExpired,
          updatedTokenBase64,
        };
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        const combined = `${e.stderr ?? ""}\n${e.stdout ?? ""}\n${e.message ?? ""}`;
        const friendly = classifyAgyError(combined);
        const authExpired = /sign-in expired|not signed in|please sign in|unauthenticated|invalid_grant/iu.test(
          `${friendly} ${combined}`,
        );
        return {
          fetchedAt,
          buckets: [],
          error: friendly,
          authExpired,
          updatedTokenBase64: null,
        };
      } finally {
        try {
          rmSync(tempHome, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors.
        }
      }
    },
  },
  dispose: async () => {
    cleanupPendingLogin();
  },
});
