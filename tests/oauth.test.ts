import { describe, expect, test } from "bun:test";
import { extractOAuthClientSecret } from "../lib/oauth.ts";

describe("extractOAuthClientSecret", () => {
  test("keeps adjacent secrets separate and returns the first exact client secret", () => {
    const first = "GOCSPX-aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const second = "GOCSPX-bbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    expect(extractOAuthClientSecret(`${first}${second}cloudcode-pa.sandbox.googleapis.com`)).toBe(first);
  });

  test("returns null when no client secret is present", () => {
    expect(extractOAuthClientSecret("cloudcode-pa.sandbox.googleapis.com")).toBeNull();
  });
});
