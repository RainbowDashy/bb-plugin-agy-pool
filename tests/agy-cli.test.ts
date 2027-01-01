import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyAgyError,
  extractAuthUrlFromLoginOutput,
  normalizeLoginCodeInput,
  parseAgyLoginStatus,
  parseAgyUsageJson,
} from "../lib/agy-cli.ts";

describe("parseAgyLoginStatus", () => {
  it("extracts email from standard agy login --status output", () => {
    const res = parseAgyLoginStatus("Signed in as alice@example.com (Google OAuth).\n");
    assert.deepEqual(res, { signedIn: true, email: "alice@example.com" });
  });

  it("reports signed out on error text", () => {
    const res = parseAgyLoginStatus("Error: not signed in; run 'agy login' to sign in\n");
    assert.deepEqual(res, { signedIn: false, email: null });
  });
});

describe("extractAuthUrlFromLoginOutput", () => {
  it("extracts Google OAuth URL from agy login --no-browser output", () => {
    const sample = [
      "Open this URL in a browser to sign in with Google:",
      "",
      "  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=123.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",
      "",
      "Paste the authorization code (or full callback URL) and press enter:",
    ].join("\n");
    assert.equal(
      extractAuthUrlFromLoginOutput(sample),
      "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=123.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",
    );
  });

  it("returns null when no URL is present", () => {
    assert.equal(extractAuthUrlFromLoginOutput("Starting login..."), null);
  });
});

describe("normalizeLoginCodeInput", () => {
  it("trims whitespace and rejects empty input", () => {
    assert.equal(normalizeLoginCodeInput("  4/0AbcDef  \n"), "4/0AbcDef");
    assert.throws(() => normalizeLoginCodeInput("   "));
  });

  it("preserves full callback URLs", () => {
    const url = "https://antigravity.google/oauth-callback?state=abc&code=4/0XYZ";
    assert.equal(normalizeLoginCodeInput(` ${url} `), url);
  });
});

describe("parseAgyUsageJson", () => {
  it("parses structured command.data.groups with 5h ordered before 7d", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.677,
                  reset_time: "2027-01-04T01:00:14Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.916,
                  reset_time: "2026-12-31T09:15:31Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.5,
                },
              ],
            },
          ],
        },
      },
    });

    const summary = parseAgyUsageJson(raw, "2026-12-31T06:00:00.000Z");
    assert.equal(summary.error, null);
    assert.equal(summary.buckets.length, 4);
    assert.equal(summary.buckets[0]?.label, "Gemini 5h");
    assert.equal(summary.buckets[0]?.usedPercent, 8);
    assert.equal(summary.buckets[0]?.resetsAt, "2026-12-31T09:15:31.000Z");
    assert.equal(summary.buckets[1]?.label, "Gemini 7d");
    assert.equal(summary.buckets[1]?.usedPercent, 32);
    assert.equal(summary.buckets[2]?.label, "Claude/GPT 5h");
    assert.equal(summary.buckets[2]?.usedPercent, 50);
    assert.equal(summary.buckets[3]?.label, "Claude/GPT 7d");
    assert.equal(summary.buckets[3]?.usedPercent, 0);
  });

  it("falls back to TSV response when command.data.groups is absent", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      response:
        "Gemini Models\tWeekly Limit Remaining\t70%\t2027-01-04T01:00:14Z\n" +
        "Gemini Models\tFive Hour Limit Remaining\t95%\t2026-12-31T09:15:31Z\n",
    });
    const summary = parseAgyUsageJson(raw, "2026-12-31T06:00:00.000Z");
    assert.equal(summary.error, null);
    assert.equal(summary.buckets.length, 2);
    assert.equal(summary.buckets[0]?.label, "Gemini 5h");
    assert.equal(summary.buckets[0]?.usedPercent, 5);
    assert.equal(summary.buckets[1]?.label, "Gemini 7d");
    assert.equal(summary.buckets[1]?.usedPercent, 30);
  });
});

describe("classifyAgyError", () => {
  it("classifies signed-out errors clearly", () => {
    assert.match(
      classifyAgyError("Error: Please sign in to view account usage."),
      /Sign-in expired/i,
    );
  });
});
