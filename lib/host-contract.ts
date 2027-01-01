import { defineRpcContract, type ExperimentalHostSignals } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const quotaBucketSchema = z.object({
  id: z.string(),
  label: z.string(),
  window: z.enum(["5h", "7d", "other"]),
  usedPercent: z.number(),
  remainingFraction: z.number(),
  resetsAt: z.string().nullable(),
});

export const hostContract = defineRpcContract({
  probe: {
    input: z.object({}).strict(),
    output: z
      .object({
        agyFound: z.boolean(),
        agyPath: z.string().nullable(),
        agyVersion: z.string().nullable(),
        activeAccountId: z.string().nullable(),
      })
      .strict(),
    experimental_retryable: true,
  },
  importNativeToken: {
    input: z.object({}).strict(),
    output: z
      .object({
        email: z.string(),
        tokenBase64: z.string().min(1),
      })
      .strict(),
  },
  loginStart: {
    input: z
      .object({
        loginId: z.string().min(1),
      })
      .strict(),
    output: z
      .object({
        loginId: z.string(),
        authUrl: z.string().url(),
      })
      .strict(),
  },
  loginComplete: {
    input: z
      .object({
        loginId: z.string().min(1),
        codeOrUrl: z.string().min(1),
      })
      .strict(),
    output: z
      .object({
        email: z.string(),
        tokenBase64: z.string().min(1),
      })
      .strict(),
  },
  loginCancel: {
    input: z
      .object({
        loginId: z.string().min(1).optional(),
      })
      .strict(),
    output: z
      .object({
        cancelled: z.boolean(),
      })
      .strict(),
  },
  applyAccount: {
    input: z
      .object({
        accountId: z.string().nullable(),
        email: z.string().nullable(),
        tokenBase64: z.string().min(1).nullable(),
      })
      .strict(),
    output: z
      .object({
        appliedAccountId: z.string().nullable(),
        previousAccountId: z.string().nullable(),
        previousAppliedAt: z.string().nullable(),
        previousTokenBase64: z.string().nullable(),
      })
      .strict(),
  },
  fetchQuota: {
    input: z
      .object({
        tokenBase64: z.string().min(1),
      })
      .strict(),
    output: z
      .object({
        fetchedAt: z.string(),
        buckets: z.array(quotaBucketSchema),
        error: z.string().nullable(),
        authExpired: z.boolean(),
        updatedTokenBase64: z.string().nullable(),
      })
      .strict(),
    experimental_retryable: true,
  },
});

export const hostSignals = {} satisfies ExperimentalHostSignals;
