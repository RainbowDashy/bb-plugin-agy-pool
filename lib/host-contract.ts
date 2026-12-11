import { defineRpcContract, type ExperimentalHostSignals } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const hostAccountCredentialSchema = z
  .object({
    id: z.string(),
    email: z.string(),
    projectId: z.string().nullable(),
    accessToken: z.string(),
    expiresAtMs: z.number(),
  })
  .strict();

export const hostCredentialsSnapshotSchema = z
  .object({
    activeAccountId: z.string().nullable(),
    threadOverrides: z.record(z.string(), z.string()),
    accounts: z.array(hostAccountCredentialSchema),
  })
  .strict();

export type HostAccountCredential = z.infer<typeof hostAccountCredentialSchema>;
export type HostCredentialsSnapshot = z.infer<typeof hostCredentialsSnapshotSchema>;

export const hostContract = defineRpcContract({
  ensureProxy: {
    input: z
      .object({
        snapshot: hostCredentialsSnapshotSchema,
        preferredPort: z.number().int().min(1).max(65535).optional(),
        secret: z.string().min(16).optional(),
      })
      .strict(),
    output: z
      .object({
        port: z.number(),
        secret: z.string(),
      })
      .strict(),
  },
  syncCredentials: {
    input: z
      .object({
        snapshot: hostCredentialsSnapshotSchema,
      })
      .strict(),
    output: z
      .object({
        ok: z.boolean(),
      })
      .strict(),
  },
});

export const hostSignals = {
  tokenRefreshNeeded: {
    payload: z
      .object({
        accountId: z.string(),
      })
      .strict(),
  },
  requestRecorded: {
    payload: z
      .object({
        at: z.string(),
        threadId: z.string().nullable(),
        accountId: z.string().nullable(),
        accountEmail: z.string().nullable(),
        path: z.string(),
        model: z.string().nullable(),
        status: z.number(),
        discoveredProjectId: z.string().nullable(),
      })
      .strict(),
  },
} satisfies ExperimentalHostSignals;
