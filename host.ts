import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  hostContract,
  hostSignals,
  type HostAccountCredential,
  type HostCredentialsSnapshot,
} from "./lib/host-contract.js";
import { CLOUD_CODE_UPSTREAM } from "./lib/oauth.js";

const ACCESS_TOKEN_REFRESH_MARGIN_MS = 120_000;
const TOKEN_REFRESH_WAIT_TIMEOUT_MS = 4_000;

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Parses `/t/<threadId>/<secret>/<rest...>`, `/h/<accountTag>/<secret>/<rest...>`,
 * or legacy `/host/<secret>/<rest...>`.
 * Returns null if secret is missing or invalid.
 */
function parseProxyRoute(
  rawUrl: string,
  expectedSecret: string,
): { threadId: string | null; accountHint: string | null; upstreamPath: string } | null {
  const qIdx = rawUrl.indexOf("?");
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const search = qIdx === -1 ? "" : rawUrl.slice(qIdx);

  const threadMatch = pathname.match(/^\/t\/([^/]+)\/([^/]+)(\/.*)?$/u);
  if (threadMatch) {
    const [, rawThreadId, secret, rest = "/"] = threadMatch;
    if (!constantTimeEquals(secret, expectedSecret)) return null;
    return {
      threadId: decodeURIComponent(rawThreadId),
      accountHint: null,
      upstreamPath: `${rest}${search}`,
    };
  }

  const hostAccountMatch = pathname.match(/^\/h\/([^/]+)\/([^/]+)(\/.*)?$/u);
  if (hostAccountMatch) {
    const [, rawAccountTag, secret, rest = "/"] = hostAccountMatch;
    if (!constantTimeEquals(secret, expectedSecret)) return null;
    return {
      threadId: null,
      accountHint: decodeURIComponent(rawAccountTag),
      upstreamPath: `${rest}${search}`,
    };
  }

  const hostMatch = pathname.match(/^\/host\/([^/]+)(\/.*)?$/u);
  if (hostMatch) {
    const [, secret, rest = "/"] = hostMatch;
    if (!constantTimeEquals(secret, expectedSecret)) return null;
    return {
      threadId: null,
      accountHint: null,
      upstreamPath: `${rest}${search}`,
    };
  }

  return null;
}

function rewriteRequestJsonBody(
  body: Buffer,
  contentType: string | undefined,
  account: HostAccountCredential | null,
): { body: Buffer; model: string | null } {
  if (body.length === 0) return { body, model: null };
  const isJson = !contentType || contentType.toLowerCase().includes("json");
  if (!isJson) return { body, model: null };

  try {
    const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { body, model: null };
    }
    const model = typeof parsed.model === "string" ? parsed.model : null;
    if (
      account?.projectId &&
      typeof parsed.project === "string" &&
      parsed.project !== account.projectId
    ) {
      parsed.project = account.projectId;
      return { body: Buffer.from(JSON.stringify(parsed), "utf8"), model };
    }
    return { body, model };
  } catch {
    return { body, model: null };
  }
}

function extractProjectFromLoadCodeAssist(respBuf: Buffer): string | null {
  try {
    const parsed = JSON.parse(respBuf.toString("utf8")) as {
      cloudaicompanionProject?: string | { id?: string };
    };
    if (typeof parsed.cloudaicompanionProject === "string" && parsed.cloudaicompanionProject.trim()) {
      return parsed.cloudaicompanionProject.trim();
    }
    if (
      parsed.cloudaicompanionProject &&
      typeof parsed.cloudaicompanionProject === "object" &&
      typeof parsed.cloudaicompanionProject.id === "string" &&
      parsed.cloudaicompanionProject.id.trim()
    ) {
      return parsed.cloudaicompanionProject.id.trim();
    }
  } catch {
    // Ignore parse errors.
  }
  return null;
}

type EmitSignalFn = <K extends keyof typeof hostSignals>(
  name: K,
  payload: (typeof hostSignals)[K]["payload"]["_output"],
) => Promise<void>;

class HostCloudCodeProxy {
  private secret = randomBytes(18).toString("hex");
  private server: http.Server | null = null;
  private port: number | null = null;
  private retainLease: { dispose(): void } | null = null;
  private emitSignal: EmitSignalFn | null = null;
  private snapshot: HostCredentialsSnapshot = {
    activeAccountId: null,
    threadOverrides: {},
    accounts: [],
  };
  private readonly refreshWaiters = new Map<
    string,
    Set<{ prevToken: string; resolve: (account: HostAccountCredential | null) => void }>
  >();

  updateSnapshot(next: HostCredentialsSnapshot): void {
    this.snapshot = next;
    for (const [accountId, waiters] of this.refreshWaiters.entries()) {
      const updated = next.accounts.find((a) => a.id === accountId) ?? null;
      for (const waiter of Array.from(waiters)) {
        if (!updated || updated.accessToken !== waiter.prevToken) {
          waiters.delete(waiter);
          waiter.resolve(updated);
        }
      }
      if (waiters.size === 0) {
        this.refreshWaiters.delete(accountId);
      }
    }
  }

  isListening(): boolean {
    return this.server !== null && this.port !== null && this.server.listening;
  }

  private listenOnPort(port: number): Promise<http.Server> {
    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    return new Promise<http.Server>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(port, "127.0.0.1", () => {
        srv.removeListener("error", reject);
        resolve(srv);
      });
    });
  }

  private async bindServer(preferredPort?: number): Promise<http.Server> {
    if (preferredPort) {
      const retryDelaysMs = [50, 100, 200, 400, 600];
      for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
        try {
          return await this.listenOnPort(preferredPort);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code === "EADDRINUSE" && attempt < retryDelaysMs.length) {
            await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
            continue;
          }
          if (code === "EADDRINUSE" || code === "EACCES") {
            break;
          }
          throw err;
        }
      }
    }
    return this.listenOnPort(0);
  }

  async ensureStarted(params: {
    preferredPort?: number;
    secret?: string;
    retainWorker: () => { dispose(): void };
    emitSignal: EmitSignalFn;
    lifecycleSignal: AbortSignal;
  }): Promise<{ port: number; secret: string }> {
    this.emitSignal = params.emitSignal;
    if (this.server && this.port !== null && this.server.listening) {
      return { port: this.port, secret: this.secret };
    }

    if (params.secret) {
      this.secret = params.secret;
    }

    const srv = await this.bindServer(params.preferredPort);
    const addr = srv.address();
    if (!addr || typeof addr !== "object") {
      srv.close();
      throw new Error("Could not determine host proxy port");
    }

    this.server = srv;
    this.port = addr.port;
    this.retainLease = params.retainWorker();
    params.lifecycleSignal.addEventListener("abort", () => this.stop(), { once: true });

    return { port: this.port, secret: this.secret };
  }

  stop(): void {
    if (this.server) {
      try {
        this.server.close();
        this.server.closeAllConnections?.();
      } catch {
        // Ignore close errors.
      }
      this.server = null;
      this.port = null;
    }
    if (this.retainLease) {
      try {
        this.retainLease.dispose();
      } catch {
        // Ignore lease disposal errors.
      }
      this.retainLease = null;
    }
    for (const waiters of this.refreshWaiters.values()) {
      for (const w of waiters) w.resolve(null);
    }
    this.refreshWaiters.clear();
  }

  private resolveAccount(
    threadId: string | null,
    accountHint: string | null,
  ): HostAccountCredential | null {
    const override = threadId ? this.snapshot.threadOverrides[threadId] : undefined;
    if (override === "native") return null;
    if (override) {
      return this.snapshot.accounts.find((a) => a.id === override) ?? null;
    }
    if (accountHint === "native") return null;
    if (accountHint) {
      const hinted = this.snapshot.accounts.find((a) => a.id === accountHint);
      if (hinted) return hinted;
    }
    const targetId = this.snapshot.activeAccountId;
    if (!targetId) return null;
    return this.snapshot.accounts.find((a) => a.id === targetId) ?? null;
  }

  private async requestTokenRefresh(
    account: HostAccountCredential,
  ): Promise<HostAccountCredential | null> {
    if (!this.emitSignal) return account;
    const prevToken = account.accessToken;

    const waitPromise = new Promise<HostAccountCredential | null>((resolve) => {
      let set = this.refreshWaiters.get(account.id);
      if (!set) {
        set = new Set();
        this.refreshWaiters.set(account.id, set);
      }
      const entry = {
        prevToken,
        resolve: (updated: HostAccountCredential | null) => {
          clearTimeout(timer);
          resolve(updated);
        },
      };
      const timer = setTimeout(() => {
        set?.delete(entry);
        if (set && set.size === 0) this.refreshWaiters.delete(account.id);
        resolve(this.snapshot.accounts.find((a) => a.id === account.id) ?? null);
      }, TOKEN_REFRESH_WAIT_TIMEOUT_MS);
      set.add(entry);
    });

    void this.emitSignal("tokenRefreshNeeded", { accountId: account.id }).catch(() => {});
    return waitPromise;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    const route = parseProxyRoute(rawUrl, this.secret);
    if (!route) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }

    try {
      const bodyChunks: Buffer[] = [];
      for await (const chunk of req) {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(bodyChunks);

      let account = this.resolveAccount(route.threadId, route.accountHint);
      if (account && account.expiresAtMs - Date.now() <= ACCESS_TOKEN_REFRESH_MARGIN_MS) {
        const refreshed = await this.requestTokenRefresh(account);
        if (refreshed) account = refreshed;
      }

      const { body, model } = rewriteRequestJsonBody(
        rawBody,
        req.headers["content-type"],
        account,
      );

      const baseHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const kl = k.toLowerCase();
        if (["host", "connection", "content-length", "transfer-encoding"].includes(kl)) continue;
        if (typeof v === "string") baseHeaders[k] = v;
        else if (Array.isArray(v)) baseHeaders[k] = v.join(", ");
      }

      const sendUpstream = async (
        targetAccount: HostAccountCredential | null,
      ): Promise<Response> => {
        const headers = { ...baseHeaders };
        if (targetAccount) {
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === "authorization") delete headers[key];
          }
          headers["Authorization"] = `Bearer ${targetAccount.accessToken}`;
        }

        const method = req.method ?? "POST";
        return fetch(`${CLOUD_CODE_UPSTREAM}${route.upstreamPath}`, {
          method,
          headers,
          body: ["POST", "PUT", "PATCH"].includes(method) ? new Uint8Array(body) : undefined,
        });
      };

      let upstreamRes = await sendUpstream(account);
      if (account && upstreamRes.status === 401) {
        try {
          await upstreamRes.arrayBuffer();
        } catch {
          // Drain body before retrying.
        }
        const refreshed = await this.requestTokenRefresh(account);
        if (refreshed) {
          account = refreshed;
          upstreamRes = await sendUpstream(account);
        }
      }

      const outHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((v, k) => {
        const kl = k.toLowerCase();
        if (["transfer-encoding", "connection", "content-encoding", "content-length"].includes(kl)) {
          return;
        }
        outHeaders[k] = v;
      });

      const ctype = upstreamRes.headers.get("content-type") ?? "";
      const isStream =
        ctype.toLowerCase().includes("text/event-stream") ||
        route.upstreamPath.includes("alt=sse");

      const reportTelemetry = (discoveredProjectId: string | null) => {
        if (!this.emitSignal) return;
        void this.emitSignal("requestRecorded", {
          at: new Date().toISOString(),
          threadId: route.threadId,
          accountId: account?.id ?? null,
          accountEmail: account?.email ?? null,
          path: route.upstreamPath.split("?")[0] ?? route.upstreamPath,
          model,
          status: upstreamRes.status,
          discoveredProjectId,
        }).catch(() => {});
      };

      if (isStream && upstreamRes.body) {
        reportTelemetry(null);
        res.writeHead(upstreamRes.status, outHeaders);
        const reader = upstreamRes.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) res.write(value);
          }
        } finally {
          reader.releaseLock();
        }
        res.end();
        return;
      }

      const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
      let discoveredProjectId: string | null = null;
      if (
        account &&
        upstreamRes.ok &&
        route.upstreamPath.startsWith("/v1internal:loadCodeAssist")
      ) {
        const discovered = extractProjectFromLoadCodeAssist(respBuf);
        if (discovered && discovered !== account.projectId) {
          discoveredProjectId = discovered;
        }
      }
      reportTelemetry(discoveredProjectId);

      outHeaders["content-length"] = String(respBuf.length);
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(respBuf);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ error: { code: 502, message: `agy-pool host proxy error: ${msg}` } }));
    }
  }
}

const proxy = new HostCloudCodeProxy();

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    ensureProxy: async ({ snapshot, preferredPort, secret }, context) => {
      proxy.updateSnapshot(snapshot);
      return proxy.ensureStarted({
        preferredPort,
        secret,
        retainWorker: () => context.experimental_retainWorker(),
        emitSignal: (name, payload) => context.experimental_emitSignal(name, payload),
        lifecycleSignal: context.lifecycle.signal,
      });
    },
    syncCredentials: async ({ snapshot }) => {
      proxy.updateSnapshot(snapshot);
      return { ok: proxy.isListening() };
    },
  },
  dispose: async () => {
    proxy.stop();
  },
});
