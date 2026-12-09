import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { CLOUD_CODE_UPSTREAM } from "./oauth.js";
import type { AccountVault, PoolAccount } from "./vault.js";

export interface ProxyRequestRecord {
  at: string;
  threadId: string | null;
  accountId: string | null;
  accountEmail: string | null;
  path: string;
  model: string | null;
  status: number;
}

export interface ProxyStatus {
  listening: boolean;
  port: number | null;
  requestCount: number;
  lastRequest: ProxyRequestRecord | null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Parses `/t/<threadId>/<secret>/<rest...>` or `/host/<secret>/<rest...>`.
 * Returns null if secret is missing or invalid.
 */
function parseProxyRoute(
  rawUrl: string,
  expectedSecret: string,
): { threadId: string | null; upstreamPath: string } | null {
  const qIdx = rawUrl.indexOf("?");
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const search = qIdx === -1 ? "" : rawUrl.slice(qIdx);

  // /t/<threadId>/<secret>/...
  const threadMatch = pathname.match(/^\/t\/([^/]+)\/([^/]+)(\/.*)?$/u);
  if (threadMatch) {
    const [, rawThreadId, secret, rest = "/"] = threadMatch;
    if (!constantTimeEquals(secret, expectedSecret)) return null;
    return {
      threadId: decodeURIComponent(rawThreadId),
      upstreamPath: `${rest}${search}`,
    };
  }

  // /host/<secret>/...
  const hostMatch = pathname.match(/^\/host\/([^/]+)(\/.*)?$/u);
  if (hostMatch) {
    const [, secret, rest = "/"] = hostMatch;
    if (!constantTimeEquals(secret, expectedSecret)) return null;
    return {
      threadId: null,
      upstreamPath: `${rest}${search}`,
    };
  }

  return null;
}

function rewriteRequestJsonBody(
  body: Buffer,
  contentType: string | undefined,
  account: PoolAccount | null,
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
    if (account?.projectId && typeof parsed.project === "string" && parsed.project !== account.projectId) {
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

export class CloudCodeProxy {
  private readonly secret = randomBytes(18).toString("hex");
  private server: http.Server | null = null;
  private port: number | null = null;
  private requestCount = 0;
  private lastRequest: ProxyRequestRecord | null = null;

  constructor(
    private readonly bb: BbPluginApi,
    private readonly vault: AccountVault,
  ) {}

  async start(): Promise<void> {
    if (this.server) return;
    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = srv.address();
    this.port = typeof addr === "object" && addr ? addr.port : null;
    this.server = srv;
    this.bb.log.info(`Cloud Code proxy listening on 127.0.0.1:${this.port}`);
  }

  stop(): void {
    if (!this.server) return;
    try {
      this.server.close();
    } catch {
      // Ignore close errors.
    }
    this.server = null;
    this.port = null;
  }

  getStatus(): ProxyStatus {
    return {
      listening: this.server !== null && this.port !== null,
      port: this.port,
      requestCount: this.requestCount,
      lastRequest: this.lastRequest,
    };
  }

  buildCloudCodeUrl(threadId: string | null): string | null {
    if (this.port === null) return null;
    if (threadId) {
      return `http://127.0.0.1:${this.port}/t/${encodeURIComponent(threadId)}/${this.secret}`;
    }
    return `http://127.0.0.1:${this.port}/host/${this.secret}`;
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

      const account = await this.vault.resolveAccountForThread(route.threadId);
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

      const sendUpstream = async (forceRefresh: boolean): Promise<Response> => {
        const headers = { ...baseHeaders };
        if (account) {
          const accessToken = await this.vault.getAccessToken(account.id, forceRefresh);
          // Remove any incoming authorization header regardless of casing.
          for (const key of Object.keys(headers)) {
            if (key.toLowerCase() === "authorization") delete headers[key];
          }
          headers["Authorization"] = `Bearer ${accessToken}`;
        }

        const method = req.method ?? "POST";
        return fetch(`${CLOUD_CODE_UPSTREAM}${route.upstreamPath}`, {
          method,
          headers,
          body: ["POST", "PUT", "PATCH"].includes(method) ? new Uint8Array(body) : undefined,
        });
      };

      let upstreamRes = await sendUpstream(false);
      // If Google returns 401 on a pooled account, force-refresh its access token once and retry.
      if (account && upstreamRes.status === 401) {
        try {
          await upstreamRes.arrayBuffer();
        } catch {
          // Drain body before retrying.
        }
        upstreamRes = await sendUpstream(true);
      }

      this.requestCount += 1;
      this.lastRequest = {
        at: new Date().toISOString(),
        threadId: route.threadId,
        accountId: account?.id ?? null,
        accountEmail: account?.email ?? null,
        path: route.upstreamPath.split("?")[0] ?? route.upstreamPath,
        model,
        status: upstreamRes.status,
      };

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

      if (isStream && upstreamRes.body) {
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
      if (
        account &&
        upstreamRes.ok &&
        route.upstreamPath.startsWith("/v1internal:loadCodeAssist")
      ) {
        const discoveredProject = extractProjectFromLoadCodeAssist(respBuf);
        if (discoveredProject && discoveredProject !== account.projectId) {
          void this.vault.updateProjectId(account.id, discoveredProject);
        }
      }

      outHeaders["content-length"] = String(respBuf.length);
      res.writeHead(upstreamRes.status, outHeaders);
      res.end(respBuf);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.bb.log.warn(`Proxy request failed (${route.upstreamPath}): ${msg}`);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ error: { code: 502, message: `agy-pool proxy error: ${msg}` } }));
    }
  }
}
