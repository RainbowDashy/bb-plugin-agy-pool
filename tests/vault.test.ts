import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { QuotaTracker, type QuotaFetchResult } from "../lib/usage.ts";
import { AccountVault } from "../lib/vault.ts";

function createFakeBb(filesDir: string): BbPluginApi {
  const kvStore = new Map<string, unknown>();
  return {
    storage: {
      experimental_directory: () => filesDir,
      kv: {
        get: async <T>(key: string) => kvStore.get(key) as T | undefined,
        set: async (key: string, value: unknown) => {
          kvStore.set(key, structuredClone(value));
        },
        delete: async (key: string) => {
          kvStore.delete(key);
        },
        list: async () => Array.from(kvStore.keys()),
      },
    },
    log: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  } as unknown as BbPluginApi;
}

describe("AccountVault invariants", () => {
  it("rejects mismatched email on re-auth without deleting the target account", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-vault-test-"));
    try {
      const bb = createFakeBb(dir);
      const vault = new AccountVault(bb);
      const a = await vault.upsertAccount({
        email: "alice@example.com",
        label: "Alice",
        tokenBase64: Buffer.from("tok-a").toString("base64"),
      });
      const b = await vault.upsertAccount({
        email: "bob@example.com",
        label: "Bob",
        tokenBase64: Buffer.from("tok-b").toString("base64"),
      });

      await assert.rejects(
        () =>
          vault.upsertAccount({
            accountId: a.id,
            email: "bob@example.com",
            label: "Alice",
            tokenBase64: Buffer.from("tok-b2").toString("base64"),
          }),
        /expected alice@example\.com/i,
      );

      const state = await vault.getState();
      assert.equal(state.accounts.length, 2);
      assert.equal(state.accounts.find((x) => x.id === a.id)?.label, "Alice");
      assert.equal(state.accounts.find((x) => x.id === b.id)?.label, "Bob");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never resurrects tokens for deleted accounts and persists clearAccountToken across reloads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-vault-test-"));
    try {
      const bb = createFakeBb(dir);
      const vault = new AccountVault(bb);
      const a = await vault.upsertAccount({
        email: "alice@example.com",
        tokenBase64: Buffer.from("tok-a").toString("base64"),
      });

      await vault.removeAccount(a.id);
      await vault.updateAccountToken(a.id, Buffer.from("stale-tok").toString("base64"));
      assert.equal(vault.hasValidToken(a.id), false);

      const b = await vault.upsertAccount({
        email: "bob@example.com",
        tokenBase64: Buffer.from("tok-b").toString("base64"),
      });
      assert.equal(vault.hasValidToken(b.id), true);
      vault.clearAccountToken(b.id);

      // Simulate restart with a fresh AccountVault instance reading the same storage.
      const reloaded = new AccountVault(bb);
      assert.equal(reloaded.hasValidToken(b.id), false);

      // Disk write-back must NOT resurrect an expired/cleared token for an account still in KV.
      await reloaded.updateAccountToken(b.id, Buffer.from("expired-disk-tok").toString("base64"));
      assert.equal(reloaded.hasValidToken(b.id), false);

      // Stale host write-back (appliedAt predating a newer re-auth) must NOT overwrite fresh token.
      const c = await reloaded.upsertAccount({
        email: "carol@example.com",
        tokenBase64: Buffer.from("fresh-tok").toString("base64"),
      });
      await reloaded.updateAccountToken(c.id, Buffer.from("old-host-tok").toString("base64"), {
        expectedAppliedAt: new Date(Date.now() - 60_000).toISOString(),
      });
      assert.equal(reloaded.getTokenBase64(c.id), Buffer.from("fresh-tok").toString("base64"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("QuotaTracker fences stale in-flight fetches after invalidate and clears token on authExpired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-quota-test-"));
    try {
      const bb = createFakeBb(dir);
      const vault = new AccountVault(bb);
      const acc = await vault.upsertAccount({
        email: "alice@example.com",
        tokenBase64: Buffer.from("tok-v1").toString("base64"),
      });

      let resolveStale!: (res: QuotaFetchResult) => void;
      const tracker = new QuotaTracker(
        vault,
        () =>
          new Promise<QuotaFetchResult>((resolve) => {
            resolveStale = resolve;
          }),
      );

      const inflight = tracker.getQuota(acc, true);
      // Re-auth arrives while the earlier fetch is still in flight.
      await vault.upsertAccount({
        accountId: acc.id,
        email: "alice@example.com",
        tokenBase64: Buffer.from("tok-v2").toString("base64"),
      });
      tracker.invalidate(acc.id);

      // Earlier fetch completes with an expired error / stale token; must NOT clobber v2 or cache!
      resolveStale({
        fetchedAt: new Date().toISOString(),
        buckets: [],
        error: "Sign-in expired",
        authExpired: true,
        updatedTokenBase64: Buffer.from("tok-stale").toString("base64"),
      });
      await inflight;

      assert.equal(vault.getTokenBase64(acc.id), Buffer.from("tok-v2").toString("base64"));
      assert.equal(tracker.getCached(acc.id), null);
      assert.equal(tracker.isAuthExpired(acc.id), false);

      // Now a non-stale authExpired result DOES clear the stored token durably.
      const tracker2 = new QuotaTracker(vault, async () => ({
        fetchedAt: new Date().toISOString(),
        buckets: [],
        error: "Sign-in expired",
        authExpired: true,
        updatedTokenBase64: null,
      }));
      await tracker2.getQuota(acc, true);
      assert.equal(vault.hasValidToken(acc.id), false);
      assert.equal(tracker2.isAuthExpired(acc.id), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
