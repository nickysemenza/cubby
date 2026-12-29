import { z } from "zod";
import {
  ledgerPartyShortcode,
  runShortcode,
  shipmentShortcode,
} from "./identifier-fields";

const count = z.int().nonnegative();
const timestamp = z.iso.datetime();

/** Tracking APIs Cubby registers Shipments with and pulls scans from. */
export const trackingApiProvider = z.enum(["parcel"]);
export type TrackingApiProvider = z.infer<typeof trackingApiProvider>;

/**
 * Parcel (`parcelapp.net`) carrier codes Cubby registers or reads. `amzlus`
 * (Amazon Logistics) is read-only: Parcel syncs it from the member's own
 * Amazon login and rejects it on `add-delivery`.
 */
const parcelCarrierCode = z.enum([
  "usps",
  "ups",
  "upsmi",
  "fedex",
  "dhl",
  "dhlgm",
  "gofous",
  "cirro",
  "uniuni",
  "speedx",
  "ont",
  "laser",
  "veho",
  "bettert",
  "gso",
  "pbi",
  "aliex",
  "swiship",
  "amzlus",
  "yanwen",
]);
export type ParcelCarrierCode = z.infer<typeof parcelCarrierCode>;

/** The carrier name a Parcel code stands for, as Cubby's carrier Vendors spell it. */
const PARCEL_CARRIER_NAMES: Record<ParcelCarrierCode, string> = {
  usps: "USPS",
  ups: "UPS",
  upsmi: "UPS Mail Innovations",
  fedex: "FedEx",
  dhl: "DHL",
  dhlgm: "DHL eCommerce",
  gofous: "GOFO",
  cirro: "CIRRO",
  uniuni: "UniUni",
  speedx: "SpeedX",
  ont: "OnTrac",
  laser: "LaserShip",
  veho: "Veho",
  bettert: "Better Trucks",
  gso: "GLS",
  pbi: "Pitney Bowes",
  aliex: "AliExpress",
  swiship: "Amazon Shipping",
  amzlus: "Amazon Logistics",
  yanwen: "Yanwen",
};

/** The carrier name for a Parcel carrier code, or null for an unknown code. */
export function parcelCarrierName(code: string): string | null {
  const parsed = parcelCarrierCode.safeParse(code);
  return parsed.success ? PARCEL_CARRIER_NAMES[parsed.data] : null;
}

/**
 * Where a Shipment stands with a tracking API. `synced_from_provider` is a
 * delivery the member already tracked there (Amazon, or one added by hand);
 * `uncertain` sent an add whose outcome never came back (a timeout, transport
 * failure or ambiguous reply), so it waits for the next pull to show whether
 * Parcel stored it instead of adding it twice; `paused_cap` waits for the
 * member to clear Parcel's 200-delivery store; `disconnected` was tracked by
 * an account that is no longer connected (or whose key changed), so tracking
 * pages poll it again until a connected account picks it up.
 */
export const shipmentTrackingRegistrationStatus = z.enum([
  "pending",
  "uncertain",
  "registered",
  "synced_from_provider",
  "unsupported",
  "rejected",
  "paused_cap",
  "disconnected",
]);
export type ShipmentTrackingRegistrationStatus = z.infer<
  typeof shipmentTrackingRegistrationStatus
>;

/** Registrations the tracking API keeps polling; tracking pages stand down for them. */
export const ACTIVE_TRACKING_REGISTRATION_STATUSES = [
  "registered",
  "synced_from_provider",
] as const satisfies readonly ShipmentTrackingRegistrationStatus[];

/** Hourly cron, the 15-minute daytime burst, or a member's "Sync now". */
const parcelSyncMode = z.enum(["hourly", "burst", "manual"]);
export type ParcelSyncMode = z.infer<typeof parcelSyncMode>;

/** Parcel's documented store limit and the levels where Cubby warns and pauses. */
export const PARCEL_STORED_DELIVERY_CAP = 200;
export const PARCEL_CAP_WARNING_AT = 160;
export const PARCEL_AUTO_ADD_PAUSE_AT = 195;

/** One quota window on a member's Parcel account. */
const parcelQuotaBucketStatus = z.object({
  bucketKey: z.enum(["parcel:read", "parcel:add"]),
  limit: count,
  used: count,
  remaining: count,
  windowMs: z.int().positive(),
  alignment: z.enum(["rolling", "utc_day"]),
  resetAt: timestamp.nullable(),
});
export type ParcelQuotaBucketStatus = z.infer<typeof parcelQuotaBucketStatus>;

/**
 * The calling member's Parcel connection as Account Settings shows it. The
 * API key never leaves the account object: this is everything but the key.
 */
export const parcelStatusOut = z.object({
  connected: z.boolean(),
  accountLabel: z.string().nullable(),
  isHouseholdDefault: z.boolean(),
  /** Deliveries the last `recent` read listed; a lower bound on Parcel's store. */
  recentDeliveryCount: count.nullable(),
  /** Near (>= 160) or at Parcel's 200-delivery cap. */
  capWarning: z.boolean(),
  /** When an add found the store full; automatic adds pause until it clears. */
  capReachedAt: timestamp.nullable(),
  /** Whether the 15-minute daytime burst poll is armed. */
  burstActive: z.boolean(),
  burstUntil: timestamp.nullable(),
  /** Why the connection needs attention (rate limit, auth refusal), or null. */
  issue: z.string().nullable(),
  /** Milliseconds until the provider gate admits a call; 0 while open. */
  retryAfterMs: count,
  quotas: z.object({
    read: parcelQuotaBucketStatus,
    add: parcelQuotaBucketStatus,
  }),
  lastSyncedAt: timestamp.nullable(),
});
export type ParcelStatusOut = z.infer<typeof parcelStatusOut>;

export const parcelConnectInput = z.strictObject({
  apiKey: z
    .string()
    .trim()
    .min(16)
    .max(200)
    .regex(/^\S+$/u, "Paste the API key without spaces.")
    .describe("The Parcel API key from web.parcelapp.net → Settings → API."),
  accountLabel: z.string().trim().min(1).max(120).optional(),
  /** Omitted keeps the stored choice, so updating a key never drops the default. */
  isHouseholdDefault: z
    .boolean()
    .optional()
    .describe(
      "Register every household Shipment under this account when its purchaser has none.",
    ),
});
export type ParcelConnectInput = z.infer<typeof parcelConnectInput>;

/** One completed Parcel sync; the receipt row's own id stays storage-only. */
const parcelSyncReceiptOut = z.object({
  runId: runShortcode.nullable(),
  ledgerPartyId: ledgerPartyShortcode,
  mode: parcelSyncMode,
  deliveriesSeen: count,
  registeredCount: count,
  updatedShipments: count,
  standaloneShipments: count,
  upstream429Count: count,
  localDeferralCount: count,
  capWarning: z.boolean(),
  error: z.string().nullable(),
  /** Deliveries the sync could not place, such as a scanless completion with no Shipment. */
  warning: z.string().nullable(),
  completedAt: timestamp,
});

/** One member's Parcel sync, as "Sync now" reports it. */
export const parcelSyncSummaryOut = z.object({
  ledgerPartyId: ledgerPartyShortcode,
  mode: parcelSyncMode,
  deliveriesSeen: count,
  registeredCount: count,
  updatedShipments: count,
  standaloneShipments: count,
  upstream429Count: count,
  localDeferralCount: count,
  capWarning: z.boolean(),
  burst: z.boolean(),
  error: z.string().nullable(),
  /** Deliveries the sync could not place, such as a scanless completion with no Shipment. */
  warnings: z.array(z.string()),
});
export type ParcelSyncSummaryOut = z.infer<typeof parcelSyncSummaryOut>;

/** `/system/sources`: every connected Parcel account and its recent syncs. */
export const parcelTimeline = z.object({
  connectedMembers: count,
  /** Members whose Parcel account object could not be read; their state is unknown. */
  unavailableAccounts: count,
  activeRetryAt: timestamp.nullable(),
  totalUpstream429s: count,
  totalLocalDeferrals: count,
  /** Members whose Parcel store is near or at its 200-delivery cap. */
  capWarningAccounts: z.array(
    z.object({
      ledgerPartyId: ledgerPartyShortcode,
      recentDeliveryCount: count.nullable(),
      capReachedAt: timestamp.nullable(),
    }),
  ),
  /** Quota use summed across connected accounts. */
  activeQuota: z.object({
    readUsed: count,
    readLimit: count,
    addUsed: count,
    addLimit: count,
  }),
  recentReceipts: z.array(parcelSyncReceiptOut),
});

/**
 * What "Register in Parcel" did: `registered` (Parcel stored it now),
 * `already_registered` (Parcel already tracks it), `ineligible` (delivered,
 * stale, an unsupported carrier or another sync holds it), `rejected` (Parcel
 * refused the number), `paused_cap` (the store is full), `deferred` (rate
 * limit, quota, an unreadable account or an add whose outcome is unknown) or
 * `no_account` (no connected account can take it).
 */
export const parcelRegisterOutcome = z.enum([
  "registered",
  "already_registered",
  "ineligible",
  "rejected",
  "paused_cap",
  "deferred",
  "no_account",
]);
export type ParcelRegisterOutcome = z.infer<typeof parcelRegisterOutcome>;

/** A Shipment's tracking-API registration, as `shipment.operator` reports it. */
export const shipmentTrackingRegistrationSummary = z.object({
  shipmentId: shipmentShortcode,
  provider: trackingApiProvider,
  ledgerPartyId: ledgerPartyShortcode.nullable(),
  carrierCode: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  status: shipmentTrackingRegistrationStatus,
  registeredAt: timestamp.nullable(),
  lastSyncedAt: timestamp.nullable(),
  lastParcelStatusCode: z.int().min(0).max(8).nullable(),
  emptyDeliveredWarning: z.boolean(),
  lastError: z.string().nullable(),
  attemptCount: count,
});
export type ShipmentTrackingRegistrationSummary = z.infer<
  typeof shipmentTrackingRegistrationSummary
>;
