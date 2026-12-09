import { z } from "zod";
import { waitCause as kernelWaitCause } from "./field-provenance";

const count = z.int().nonnegative();
const timestamp = z.iso.datetime();

export const providerGateProvider = z.enum(["shop", "gmail", "ai", "caldav"]);
export type ProviderGateProvider = z.infer<typeof providerGateProvider>;

export const providerGateStatus = z.enum([
  "open",
  "rate_limited",
  "quiet_hours",
  "funding",
  "disconnected",
]);
export type ProviderGateStatus = z.infer<typeof providerGateStatus>;

export const providerGateState = z.object({
  gateKey: z.string().min(1),
  provider: providerGateProvider,
  label: z.string().min(1),
  connected: z.boolean(),
  status: providerGateStatus,
  blockedUntil: timestamp.nullable(),
  streak: count,
  upstream429Count: count,
  localDeferralCount: count,
  lastErrorDetail: z.string().nullable(),
  waitingRunCount: count,
  updatedAt: timestamp.nullable(),
});
export type ProviderGateState = z.infer<typeof providerGateState>;

export const activeRunStatus = z.enum([
  "running",
  "waiting",
  "held",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
]);

const activeRunSummary = z.object({
  runId: z.string().min(1),
  shortcode: z.string().min(1).nullable(),
  purpose: z.string().min(1),
  status: activeRunStatus,
  waitingCause: kernelWaitCause.nullable(),
  waitingGateKey: z.string().min(1).nullable(),
  waitingDetail: z.string().nullable(),
  retryAt: timestamp.nullable(),
  yieldedToDaylight: z.boolean(),
  updatedAt: timestamp,
  finishedAt: timestamp.nullable(),
});
export type ActiveRunSummary = z.infer<typeof activeRunSummary>;

const machineryDirtyStatus = z.object({
  neonHasDirty: z.boolean(),
  lastNotifiedAt: timestamp.nullable(),
  lastDrainedAt: timestamp.nullable(),
});
export type MachineryDirtyStatus = z.infer<typeof machineryDirtyStatus>;
