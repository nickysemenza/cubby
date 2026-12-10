import { z } from "zod";

const count = z.int().nonnegative();
const timestamp = z.iso.datetime();

export const providerGateProvider = z.enum([
  "shop",
  "parcel",
  "gmail",
  "ai",
  "caldav",
]);

const providerGateStatus = z.enum([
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
