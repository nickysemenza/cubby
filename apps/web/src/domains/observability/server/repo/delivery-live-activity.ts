import {
  deliveryActivityState,
  deliveryLiveActivityContentState,
  type DeliveryLiveActivityContentState,
  type DeliveryLiveActivityItem,
  type DeliveryActivityStatusTone,
} from "@cubby/schemas/device-fields";
import type {
  DeviceInstallId,
  LedgerPartyId,
  LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { HouseholdPulse } from "@cubby/schemas/observability";
import { APPLE_APP_IDENTITIES } from "@cubby/schemas/values/apple-app-identity";
import { and, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { householdLocalDate, quietHoursEnd } from "~/lib/household-date";
import { getApnsCredentials } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { session } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  deliveryLiveActivityRegistration,
  device,
  deviceInstall,
  ledgerParty,
} from "~/server/db/schema";
import {
  apnsJwt,
  DEAD_TOKEN_REASONS,
  fetchApns,
  redactPushToken,
  withTokensScrubbed,
  type ApnsCredentials,
  type ApnsOutcome,
  type ApnsTransport,
} from "~/server/generic/push/repo/apns";

import { readArrivals } from "./pulse-evidence";

/** Both iOS Debug and Release embed CubbyLiveActivity under the production bundle identity. */
const APNS_DELIVERY_LIVE_ACTIVITY_TOPIC = `${APPLE_APP_IDENTITIES.production.bundleIdentifier}.push-type.liveactivity`;
const MAX_VISIBLE_ITEMS = 3;
const MAX_APNS_PAYLOAD_BYTES = 4096;
const START_PENDING_GRACE_MS = 90_000;
const STALE_AFTER_SECONDS = 4 * 60 * 60;
const DELIVERED_DISMISSAL_SECONDS = 15 * 60;

type ArrivalItem = NonNullable<HouseholdPulse["data"]>["arriving"][number];
type HouseholdDeliveredItem = NonNullable<
  HouseholdPulse["data"]
>["householdDeliveredToday"][number];

const CARRIER_STATUS_LABELS: Record<string, string> = {
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  delayed: "Delayed",
  delivery_attempt: "Delayed",
  exception: "Exception",
  in_transit: "In transit",
  carrier_possession: "In transit",
  vendor_shipped: "Shipped",
  label_created: "Label created",
  unknown: "In transit",
};

/** Normalize carrier names to compact asset/badge slugs shared with Swift. */
export function normalizeCarrierCode(
  carrier: string | null | undefined,
): string | null {
  const lower = carrier?.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes("ups")) return "ups";
  if (lower.includes("usps") || lower.includes("postal")) return "usps";
  if (lower.includes("fedex")) return "fedex";
  if (lower.includes("amazon") || lower.includes("amzl")) return "amazon";
  if (lower.includes("dhl")) return "dhl";
  if (lower.includes("ontrac")) return "ontrac";
  if (lower.includes("lasership")) return "lasership";
  if (lower.includes("gofo")) return "gofo";
  if (lower.includes("uniuni")) return "uniuni";
  if (lower.includes("veho")) return "veho";
  if (lower.includes("speedx")) return "speedx";
  return null;
}

/** Exact FNV-1a 64-bit hash matching `HouseholdPulseSnapshot.Delivery.thumbnailKey`. */
export function deliveryThumbnailKey(
  shipmentShortcode: string,
  imageUrl: string | null | undefined,
): string | null {
  const url = imageUrl?.trim();
  if (!url) return null;
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(url)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return `${shipmentShortcode}#${hash.toString(16)}`;
}

function formatHouseholdClock(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const formatted = formatInstant(iso, "clock");
  return formatted === "Invalid Date" ? null : formatted;
}

function formatWeekdayMonthDay(day: string | null | undefined): string | null {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return null;
  const formatted = formatCalendarDay(day, "weekdayMonthDay");
  return formatted === day ? null : formatted;
}

function compactEtaWindow(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(" – ");
  if (parts.length !== 2) return trimmed;
  const startRaw = parts[0]!.trim();
  const endRaw = parts[1]!.trim();
  if (!startRaw || !endRaw) return trimmed;
  const meridiemOf = (token: string) => {
    const match = /\s+(AM|PM)$/iu.exec(token);
    return match ? match[1]!.toUpperCase() : null;
  };
  const startMeridiem = meridiemOf(startRaw);
  const endMeridiem = meridiemOf(endRaw);
  const start =
    startMeridiem && startMeridiem === endMeridiem
      ? startRaw.replace(/\s+(?:AM|PM)$/iu, "").trim()
      : startRaw;
  return `${start}–${endRaw}`;
}

function trackingSuffix(tracking: string | null | undefined): string | null {
  if (!tracking) return null;
  const alnum = tracking.replace(/[^A-Za-z0-9]/gu, "");
  return alnum.length > 4 ? alnum.slice(-4) : null;
}

function isDueOnDay(item: ArrivalItem, day: string): boolean {
  if (!item.etaDate) return false;
  if (item.etaDate === day) return true;
  if (item.etaFrom && item.etaFrom <= day && day <= item.etaDate) return true;
  return false;
}

function toEpochSeconds(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function resolveOwnItemStatus(params: {
  item: ArrivalItem;
  title: string;
  vendorContext: string | null;
  carrierName: string | null;
  todayDay: string;
  statusDisplayLabel: string;
}): {
  statusPill: string;
  statusTone: DeliveryActivityStatusTone;
  subtitleParts: (string | null | undefined)[];
} {
  const {
    item,
    title,
    vendorContext,
    carrierName,
    todayDay,
    statusDisplayLabel,
  } = params;
  const deliveredClock = item.convergence.delivered
    ? formatHouseholdClock(item.deliveredAt)
    : null;
  const compactWindow = item.convergence.delivered
    ? null
    : compactEtaWindow(item.etaWindow);
  const contextOrCarrier =
    vendorContext ??
    (carrierName && carrierName !== title ? carrierName : null);

  if (item.convergence.delivered) {
    const receivableCount = item.receivable.length;
    return {
      statusPill:
        receivableCount > 0
          ? `Receive ${receivableCount}`
          : (deliveredClock ?? "Delivered"),
      statusTone: "delivered",
      subtitleParts: [
        vendorContext,
        receivableCount > 0 && deliveredClock
          ? `Delivered ${deliveredClock}`
          : "Delivered",
        !vendorContext ? carrierName : null,
      ],
    };
  }
  if (item.delayed) {
    const delayDay =
      item.etaDate && item.etaDate !== todayDay
        ? formatWeekdayMonthDay(item.etaDate)
        : null;
    return {
      statusPill: delayDay ?? "Delayed",
      statusTone: "delayed",
      subtitleParts: [contextOrCarrier, item.delayReason ?? "Delayed"],
    };
  }
  if (item.outForDelivery) {
    return {
      statusPill: compactWindow ?? "Out today",
      statusTone: "active",
      subtitleParts: [
        contextOrCarrier,
        "Out for delivery",
        item.latestLocation,
      ],
    };
  }
  const etaDay =
    item.etaDate && item.etaDate !== todayDay
      ? formatWeekdayMonthDay(item.etaDate)
      : null;
  return {
    statusPill: compactWindow ?? etaDay ?? statusDisplayLabel,
    statusTone: "muted",
    subtitleParts: [contextOrCarrier, statusDisplayLabel, item.latestLocation],
  };
}

function buildOwnActivityItem(
  item: ArrivalItem,
  todayDay: string,
): DeliveryLiveActivityItem {
  const title = item.itemSummary?.trim() || item.vendorName;
  const vendorContext =
    item.itemSummary?.trim() &&
    item.vendorName.trim().toLowerCase() !==
      item.itemSummary.trim().toLowerCase()
      ? item.vendorName.trim()
      : null;
  const resolvedUrl =
    item.imageUrl?.trim() || item.carrierImageUrl?.trim() || null;
  const thumbnailKey = deliveryThumbnailKey(
    item.shipmentShortcode,
    resolvedUrl,
  );
  const isCarrierLogo =
    Boolean(item.carrierImageUrl?.trim()) &&
    resolvedUrl === item.carrierImageUrl?.trim();
  const isLogoThumbnail =
    thumbnailKey !== null &&
    (isCarrierLogo ||
      (item.imageIsBrandMark && Boolean(item.imageUrl?.trim())));
  const carrierName = item.carrier?.trim() || null;
  const statusDisplayLabel =
    CARRIER_STATUS_LABELS[
      item.convergence.delivered
        ? "delivered"
        : item.delayed
          ? "delayed"
          : item.outForDelivery
            ? "out_for_delivery"
            : item.status
    ] ?? "In transit";

  const { statusPill, statusTone, subtitleParts } = resolveOwnItemStatus({
    item,
    title,
    vendorContext,
    carrierName,
    todayDay,
    statusDisplayLabel,
  });

  const dedupedSubtitle = subtitleParts
    .map((p) => p?.trim())
    .filter((p): p is string => Boolean(p))
    .filter(
      (part, idx, arr) =>
        part.toLowerCase() !== title.toLowerCase() &&
        arr.findIndex((other) => other.toLowerCase() === part.toLowerCase()) ===
          idx,
    );

  const windowStartEpoch =
    !item.convergence.delivered && !item.delayed
      ? toEpochSeconds(item.etaWindowStart)
      : null;
  const windowEndEpoch =
    !item.convergence.delivered && !item.delayed
      ? toEpochSeconds(item.etaWindowEnd)
      : null;
  const validWindow =
    windowStartEpoch !== null &&
    windowEndEpoch !== null &&
    windowStartEpoch < windowEndEpoch;

  const boxContents =
    item.items.length > 1
      ? `In this box: ${item.items
          .map((line) =>
            line.quantity && line.quantity > 1
              ? `${line.name} ×${line.quantity}`
              : line.name,
          )
          .join(", ")}`
      : null;

  return {
    shipmentShortcode: item.shipmentShortcode,
    title,
    trackingSuffix: null,
    subtitle: dedupedSubtitle.length ? dedupedSubtitle.join(" · ") : null,
    statusText: statusDisplayLabel,
    statusPill,
    statusTone,
    carrierCode: normalizeCarrierCode(carrierName),
    delivered: item.convergence.delivered,
    outForDelivery: item.outForDelivery,
    delayed: item.delayed,
    anonymized: false,
    contents: boxContents,
    windowStartEpoch: validWindow ? windowStartEpoch : null,
    windowEndEpoch: validWindow ? windowEndEpoch : null,
    thumbnailKey,
    isLogoThumbnail,
    destination: `cubby://entity/${item.shipmentShortcode}`,
  };
}

function buildHouseholdActivityItem(
  item: HouseholdDeliveredItem,
): DeliveryLiveActivityItem {
  const clock = formatHouseholdClock(item.deliveredAt);
  const carrierName = item.carrier?.trim() || null;
  return {
    shipmentShortcode: item.id,
    title: `Package for ${item.recipientFirstName}`,
    trackingSuffix: null,
    subtitle: ["Delivered", carrierName].filter(Boolean).join(" · "),
    statusText: "Delivered",
    statusPill: clock ?? "Delivered",
    statusTone: "delivered",
    carrierCode: normalizeCarrierCode(carrierName),
    delivered: true,
    outForDelivery: false,
    delayed: false,
    anonymized: true,
    contents: null,
    windowStartEpoch: null,
    windowEndEpoch: null,
    thumbnailKey: null,
    isLogoThumbnail: false,
    destination: "cubby://today",
  };
}

type DeliveryLiveActivityPlan =
  | { kind: "none" }
  | { kind: "endImmediate" }
  | {
      kind: "endDelivered";
      state: DeliveryLiveActivityContentState;
      semanticKey: string;
    }
  | {
      kind: "active";
      hasOutForDelivery: boolean;
      state: DeliveryLiveActivityContentState;
      semanticKey: string;
    };

/**
 * Pure projection of today's member + anonymized household deliveries into the
 * consolidated Live Activity state. Starts only for out-for-delivery shipments;
 * stays active across mixed/delayed/delivered states; ends with a 15m summary
 * once all active packages are delivered.
 */
export function buildDeliveryLiveActivityPlan(
  arriving: readonly ArrivalItem[],
  householdDeliveredToday: readonly HouseholdDeliveredItem[],
  hasRunningActivity: boolean,
  now: Date,
): DeliveryLiveActivityPlan {
  const todayDay = householdLocalDate(now);
  const seen = new Set<string>();
  const outForDelivery: ArrivalItem[] = [];
  const delayed: ArrivalItem[] = [];
  const dueToday: ArrivalItem[] = [];
  const ownDeliveredToday: ArrivalItem[] = [];

  for (const item of arriving) {
    if (!item.mine || seen.has(item.shipmentShortcode)) continue;
    seen.add(item.shipmentShortcode);
    if (item.convergence.delivered) {
      if (!item.statusDay || item.statusDay === todayDay) {
        ownDeliveredToday.push(item);
      }
    } else if (item.outForDelivery) {
      outForDelivery.push(item);
    } else if (item.delayed) {
      delayed.push(item);
    } else if (isDueOnDay(item, todayDay)) {
      dueToday.push(item);
    }
  }

  const otherDeliveredToday = householdDeliveredToday.filter(
    (entry) => entry.statusDay === todayDay,
  );
  const totalDelivered = ownDeliveredToday.length + otherDeliveredToday.length;
  const hasActive =
    outForDelivery.length > 0 || (hasRunningActivity && delayed.length > 0);
  const updatedAtEpoch = Math.floor(now.getTime() / 1000);

  const finalize = (
    rawItems: DeliveryLiveActivityItem[],
    rawTrackingByCode: Map<string, string | null>,
    counts: {
      totalCount: number;
      outForDeliveryCount: number;
      deliveredCount: number;
      delayedCount: number;
      allDelivered: boolean;
    },
  ) => {
    const visible = rawItems.slice(0, MAX_VISIBLE_ITEMS).map((row) => {
      if (row.anonymized) return row;
      const duplicateTitle = rawItems
        .slice(0, MAX_VISIBLE_ITEMS)
        .some(
          (other) =>
            other.shipmentShortcode !== row.shipmentShortcode &&
            !other.anonymized &&
            other.title === row.title,
        );
      return duplicateTitle
        ? {
            ...row,
            trackingSuffix:
              trackingSuffix(rawTrackingByCode.get(row.shipmentShortcode)) ??
              null,
          }
        : row;
    });

    const state = deliveryLiveActivityContentState.parse({
      items: visible,
      totalCount: counts.totalCount,
      outForDeliveryCount: counts.outForDeliveryCount,
      deliveredCount: counts.deliveredCount,
      delayedCount: counts.delayedCount,
      allDelivered: counts.allDelivered,
      updatedAtEpoch,
    });
    // Exclude `updatedAtEpoch` from semantic deduplication so unchanged states never spam APNs.
    const semanticKey = JSON.stringify({ ...state, updatedAtEpoch: null });
    return { state, semanticKey };
  };

  const trackingByCode = new Map(
    arriving.map((a) => [a.shipmentShortcode, a.trackingNumber ?? null]),
  );

  if (hasActive) {
    const orderedItems: DeliveryLiveActivityItem[] = [
      ...outForDelivery.map((item) => buildOwnActivityItem(item, todayDay)),
      ...ownDeliveredToday.map((item) => buildOwnActivityItem(item, todayDay)),
      ...otherDeliveredToday.map(buildHouseholdActivityItem),
      ...delayed.map((item) => buildOwnActivityItem(item, todayDay)),
      ...dueToday.map((item) => buildOwnActivityItem(item, todayDay)),
    ];
    const { state, semanticKey } = finalize(orderedItems, trackingByCode, {
      totalCount: orderedItems.length,
      outForDeliveryCount: outForDelivery.length,
      deliveredCount: totalDelivered,
      delayedCount: delayed.length,
      allDelivered: false,
    });
    return {
      kind: "active",
      hasOutForDelivery: outForDelivery.length > 0,
      state,
      semanticKey,
    };
  }

  if (!hasRunningActivity) return { kind: "none" };

  if (totalDelivered > 0) {
    const deliveredItems: DeliveryLiveActivityItem[] = [
      ...ownDeliveredToday.map((item) => buildOwnActivityItem(item, todayDay)),
      ...otherDeliveredToday.map(buildHouseholdActivityItem),
    ];
    const { state, semanticKey } = finalize(deliveredItems, trackingByCode, {
      totalCount: deliveredItems.length,
      outForDeliveryCount: 0,
      deliveredCount: deliveredItems.length,
      delayedCount: 0,
      allDelivered: true,
    });
    return { kind: "endDelivered", state, semanticKey };
  }

  return { kind: "endImmediate" };
}

function fitApnsPayload(
  buildBody: (
    state: DeliveryLiveActivityContentState,
  ) => Record<string, unknown>,
  initialState: DeliveryLiveActivityContentState,
): string {
  const encoder = new TextEncoder();
  let state: DeliveryLiveActivityContentState = initialState;
  const encode = (candidate: DeliveryLiveActivityContentState) =>
    JSON.stringify(buildBody(candidate));

  let body = encode(state);
  if (encoder.encode(body).length <= MAX_APNS_PAYLOAD_BYTES) return body;

  // Step 1: drop optional box contents lines.
  state = {
    ...state,
    items: state.items.map((item) => ({ ...item, contents: null })),
  };
  body = encode(state);
  if (encoder.encode(body).length <= MAX_APNS_PAYLOAD_BYTES) return body;

  // Step 2: truncate subtitles & titles cleanly.
  state = {
    ...state,
    items: state.items.map((item) => ({
      ...item,
      title: item.title.slice(0, 60),
      subtitle: item.subtitle ? item.subtitle.slice(0, 60) : null,
    })),
  };
  body = encode(state);
  if (encoder.encode(body).length <= MAX_APNS_PAYLOAD_BYTES) return body;

  // Step 3: trim visible items down to 1 if still over budget.
  while (state.items.length > 1) {
    state = { ...state, items: state.items.slice(0, state.items.length - 1) };
    body = encode(state);
    if (encoder.encode(body).length <= MAX_APNS_PAYLOAD_BYTES) return body;
  }
  return body;
}

type SyncPorts = {
  transport?: ApnsTransport;
  credentials?: ApnsCredentials;
  now?: Date;
};

type LiveRegistrationRow = {
  id: string;
  deviceId: DeviceInstallId;
  userId: string;
  sessionId: string;
  generation: string;
  apnsEnvironment: "development" | "production";
  appIdentity: keyof typeof APPLE_APP_IDENTITIES;
  pushToStartToken: string | null;
  activityToken: string | null;
  activitySessionId: string | null;
  activityState: "idle" | "starting" | "active" | "dismissed";
  startRequestedAt: Date | null;
  dismissedStateKey: string | null;
  lastStateKey: string | null;
  ledgerPartyId: LedgerPartyId;
  memberShortcode: LedgerPartyShortcode;
};

async function loadLiveRegistrations(
  db: Database,
): Promise<LiveRegistrationRow[]> {
  const di = alias(deviceInstall, "di");
  const d = alias(device, "d");
  const lp = alias(ledgerParty, "lp");
  const rows = await getDb(db)
    .select({
      id: deliveryLiveActivityRegistration.id,
      deviceId: deliveryLiveActivityRegistration.deviceId,
      userId: deliveryLiveActivityRegistration.userId,
      sessionId: deliveryLiveActivityRegistration.sessionId,
      generation: deliveryLiveActivityRegistration.generation,
      apnsEnvironment: deliveryLiveActivityRegistration.apnsEnvironment,
      appIdentity: deliveryLiveActivityRegistration.appIdentity,
      pushToStartToken: deliveryLiveActivityRegistration.pushToStartToken,
      activityToken: deliveryLiveActivityRegistration.activityToken,
      activitySessionId: deliveryLiveActivityRegistration.activitySessionId,
      activityState: deliveryLiveActivityRegistration.activityState,
      startRequestedAt: deliveryLiveActivityRegistration.startRequestedAt,
      dismissedStateKey: deliveryLiveActivityRegistration.dismissedStateKey,
      lastStateKey: deliveryLiveActivityRegistration.lastStateKey,
      ledgerPartyId: d.ledgerPartyId,
      memberShortcode: lp.shortcode,
    })
    .from(deliveryLiveActivityRegistration)
    .innerJoin(
      di,
      and(eq(di.id, deliveryLiveActivityRegistration.deviceId), notDeleted(di)),
    )
    .innerJoin(d, and(eq(d.id, di.deviceId), notDeleted(d)))
    .innerJoin(
      lp,
      and(
        eq(lp.id, d.ledgerPartyId),
        eq(lp.userId, deliveryLiveActivityRegistration.userId),
        notDeleted(lp),
      ),
    )
    .innerJoin(
      session,
      and(
        eq(session.id, deliveryLiveActivityRegistration.sessionId),
        eq(session.userId, deliveryLiveActivityRegistration.userId),
        sql`${session.expiresAt} > now()`,
      ),
    );
  return rows.flatMap((row) =>
    row.ledgerPartyId
      ? [
          {
            ...row,
            ledgerPartyId: row.ledgerPartyId,
            memberShortcode: parseShortcodeFor(
              "ledgerParty",
              row.memberShortcode,
            ),
          },
        ]
      : [],
  );
}

/**
 * The semantic key that would start this member's delivery Activity right now, or
 * null when nothing is out for delivery. Recorded as the dismissed state at the
 * moment of dismissal, so it must match the key `syncDeliveryLiveActivities` compares.
 */
export async function currentDeliveryStateKey(
  db: Database,
  member: { id: LedgerPartyId; shortcode: LedgerPartyShortcode },
  now: Date,
): Promise<string | null> {
  const arrivals = await readArrivals(db, member, now);
  const plan = buildDeliveryLiveActivityPlan(
    arrivals.arriving,
    arrivals.householdDeliveredToday,
    false,
    now,
  );
  return plan.kind === "active" ? plan.semanticKey : null;
}

/**
 * Reconcile every registered iOS install's consolidated delivery Live Activity
 * over APNs (`start`, `update`, `end`). Reads arrivals once per household
 * member and atomically claims start sessions to prevent duplicate starts.
 * Returns the earliest follow-up wake time when work is deferred by quiet hours,
 * pending start tokens, or transient APNs errors.
 */
export async function syncDeliveryLiveActivities(
  db: Database,
  ports: SyncPorts = {},
): Promise<{ sent: number; nextWakeAt: Date | null }> {
  const now = ports.now ?? new Date();
  const registrations = await loadLiveRegistrations(db);
  if (registrations.length === 0) return { sent: 0, nextWakeAt: null };

  const arrivalsByMember = new Map<
    LedgerPartyShortcode,
    Awaited<ReturnType<typeof readArrivals>>
  >();
  for (const reg of registrations) {
    if (!arrivalsByMember.has(reg.memberShortcode)) {
      arrivalsByMember.set(
        reg.memberShortcode,
        await readArrivals(
          db,
          { id: reg.ledgerPartyId, shortcode: reg.memberShortcode },
          now,
        ),
      );
    }
  }

  const credentials = ports.credentials ?? getApnsCredentials();
  const transport = ports.transport ?? fetchApns;
  const quietUntil = quietHoursEnd(now);
  let sent = 0;
  let nextWakeAt: Date | null = null;
  const trackWake = (candidate: Date) => {
    if (!nextWakeAt || candidate < nextWakeAt) nextWakeAt = candidate;
  };

  for (const reg of registrations) {
    const arrivals = arrivalsByMember.get(reg.memberShortcode);
    if (!arrivals) continue;
    const secrets = [reg.pushToStartToken, reg.activityToken].filter(
      (token): token is string => Boolean(token),
    );
    const result = await withTokensScrubbed(secrets, () =>
      reconcileInstallActivity(
        db,
        reg,
        arrivals,
        now,
        quietUntil,
        credentials,
        transport,
      ),
    );
    if (result.sent) sent += 1;
    if (result.nextWakeAt) trackWake(result.nextWakeAt);
  }

  return { sent, nextWakeAt };
}

/**
 * Matches the registration only while it still holds the session this pass read, so a
 * slow APNs result never lands on a later Activity. Every write that changes
 * `activityState` must also set a new `generation`: idle and dismissed rows have no
 * session to tell them apart.
 */
function stillHeld(reg: LiveRegistrationRow) {
  return and(
    eq(deliveryLiveActivityRegistration.id, reg.id),
    eq(deliveryLiveActivityRegistration.generation, reg.generation),
    reg.activitySessionId === null
      ? isNull(deliveryLiveActivityRegistration.activitySessionId)
      : eq(
          deliveryLiveActivityRegistration.activitySessionId,
          reg.activitySessionId,
        ),
  );
}

async function reconcileInstallActivity(
  db: Database,
  reg: LiveRegistrationRow,
  arrivals: Awaited<ReturnType<typeof readArrivals>>,
  now: Date,
  quietUntil: Date | null,
  credentials: ApnsCredentials | undefined,
  transport: ApnsTransport,
): Promise<{ sent: boolean; nextWakeAt: Date | null }> {
  const startPending =
    reg.activityState === "starting" &&
    reg.startRequestedAt !== null &&
    now.getTime() - reg.startRequestedAt.getTime() < START_PENDING_GRACE_MS;

  const hasRunning = Boolean(reg.activityToken) || startPending;
  const plan = buildDeliveryLiveActivityPlan(
    arrivals.arriving,
    arrivals.householdDeliveredToday,
    hasRunning,
    now,
  );

  // Nothing active and nothing running: clear a prior dismissal so tomorrow can start cleanly.
  if (plan.kind === "none") {
    if (reg.activityState !== "idle" || reg.dismissedStateKey !== null) {
      await getDb(db)
        .update(deliveryLiveActivityRegistration)
        .set({
          generation: crypto.randomUUID(),
          activityState: "idle",
          activityToken: null,
          activitySessionId: null,
          startRequestedAt: null,
          dismissedStateKey: null,
          lastStateKey: null,
          nextAttemptAt: null,
          updatedAt: now,
        })
        .where(stillHeld(reg));
    }
    return { sent: false, nextWakeAt: null };
  }

  // Wait briefly for iOS to hand back the per-activity update token after a push-to-start.
  if (startPending && !reg.activityToken) {
    const retryAt = new Date(
      reg.startRequestedAt!.getTime() + START_PENDING_GRACE_MS,
    );
    await getDb(db)
      .update(deliveryLiveActivityRegistration)
      .set({ nextAttemptAt: retryAt, updatedAt: now })
      .where(stillHeld(reg));
    return { sent: false, nextWakeAt: retryAt };
  }

  const timestamp = Math.floor(now.getTime() / 1000);

  // Ending an existing Activity is allowed even during quiet hours.
  if (plan.kind === "endDelivered" || plan.kind === "endImmediate") {
    if (!reg.activityToken) return { sent: false, nextWakeAt: null };
    if (!credentials) {
      await recordError(
        db,
        reg,
        "APNs credentials are not configured.",
        null,
        now,
      );
      return { sent: false, nextWakeAt: null };
    }
    const finalState: DeliveryLiveActivityContentState =
      plan.kind === "endDelivered"
        ? plan.state
        : {
            items: [],
            totalCount: 0,
            outForDeliveryCount: 0,
            deliveredCount: 0,
            delayedCount: 0,
            allDelivered: true,
            updatedAtEpoch: timestamp,
          };
    const dismissalDate =
      plan.kind === "endDelivered"
        ? timestamp + DELIVERED_DISMISSAL_SECONDS
        : timestamp;
    const body = fitApnsPayload(
      (state) => ({
        aps: {
          timestamp,
          event: "end",
          "content-state": state,
          "dismissal-date": dismissalDate,
        },
      }),
      finalState,
    );
    return deliverAndRecord(db, reg, {
      mode: "end",
      token: reg.activityToken,
      priority: "10",
      body,
      semanticKey: plan.kind === "endDelivered" ? plan.semanticKey : null,
      now,
      credentials,
      transport,
    });
  }

  // Active plan: defer starts and updates during quiet hours until 7:00 AM household time.
  if (quietUntil) {
    await getDb(db)
      .update(deliveryLiveActivityRegistration)
      .set({ nextAttemptAt: quietUntil, updatedAt: now })
      .where(stillHeld(reg));
    return { sent: false, nextWakeAt: quietUntil };
  }

  // Active update path: an Activity is already running with an update push token.
  if (reg.activityToken) {
    if (reg.lastStateKey === plan.semanticKey) {
      return { sent: false, nextWakeAt: null };
    }
    if (!credentials) {
      await recordError(
        db,
        reg,
        "APNs credentials are not configured.",
        null,
        now,
      );
      return { sent: false, nextWakeAt: null };
    }
    const body = fitApnsPayload(
      (state) => ({
        aps: {
          timestamp,
          event: "update",
          "content-state": state,
          "stale-date": timestamp + STALE_AFTER_SECONDS,
        },
      }),
      plan.state,
    );
    return deliverAndRecord(db, reg, {
      mode: "update",
      token: reg.activityToken,
      priority: "10",
      body,
      semanticKey: plan.semanticKey,
      now,
      credentials,
      transport,
    });
  }

  // Push-to-start path: only start when at least one shipment is out for delivery.
  if (!reg.pushToStartToken || !plan.hasOutForDelivery) {
    return { sent: false, nextWakeAt: null };
  }
  if (
    reg.activityState === "dismissed" &&
    reg.dismissedStateKey === plan.semanticKey
  ) {
    return { sent: false, nextWakeAt: null };
  }
  // If APNs already accepted a push-to-start for this exact state, wait for the
  // device's update token (or a new semantic state) instead of re-alerting.
  if (
    reg.activityState === "starting" &&
    reg.lastStateKey === plan.semanticKey
  ) {
    return { sent: false, nextWakeAt: null };
  }
  if (!credentials) {
    await recordError(
      db,
      reg,
      "APNs credentials are not configured.",
      null,
      now,
    );
    return { sent: false, nextWakeAt: null };
  }

  // Atomically claim a new start session before calling APNs so concurrent jobs cannot double-start.
  const claimedSessionId = crypto.randomUUID();
  const claimedReg: LiveRegistrationRow = {
    ...reg,
    generation: crypto.randomUUID(),
    activityState: "starting",
    activitySessionId: claimedSessionId,
    startRequestedAt: now,
    lastStateKey: null,
  };
  const claimed = await withTransactionDatabase(db, async (tx) => {
    const updated = await getDb(tx)
      .update(deliveryLiveActivityRegistration)
      .set({
        generation: claimedReg.generation,
        activityState: "starting",
        activitySessionId: claimedSessionId,
        startRequestedAt: now,
        // The previous session's state; set again once APNs accepts this start.
        lastStateKey: null,
        nextAttemptAt: null,
        updatedAt: now,
      })
      .where(
        and(
          stillHeld(reg),
          sql`${deliveryLiveActivityRegistration.activityToken} IS NULL`,
          sql`(${deliveryLiveActivityRegistration.activityState} <> ${deliveryActivityState.enum.starting} OR ${deliveryLiveActivityRegistration.startRequestedAt} IS NULL OR (${deliveryLiveActivityRegistration.startRequestedAt} <= ${new Date(now.getTime() - START_PENDING_GRACE_MS)} AND ${deliveryLiveActivityRegistration.lastStateKey} IS DISTINCT FROM ${plan.semanticKey}))`,
        ),
      )
      .returning({ id: deliveryLiveActivityRegistration.id });
    return updated.length > 0;
  });
  if (!claimed) return { sent: false, nextWakeAt: null };

  const firstItem = plan.state.items[0];
  const outCount = plan.state.outForDeliveryCount ?? plan.state.totalCount;
  const startTitle =
    outCount === 1 ? "Out for delivery" : `${outCount} out for delivery`;
  const startBody = firstItem
    ? [firstItem.title, firstItem.statusPill].filter(Boolean).join(" · ")
    : "Tracking today's deliveries";

  // Apple requires `alert` on `event: "start"` and `input-push-token: 1` on iOS 18+ to receive an update token.
  // Omit `sound` so it does not double-chime alongside milestone alert pushes.
  const body = fitApnsPayload(
    (state) => ({
      aps: {
        timestamp,
        event: "start",
        "input-push-token": 1,
        "attributes-type": "DeliveryActivityAttributes",
        attributes: { sessionID: claimedSessionId },
        "content-state": state,
        "stale-date": timestamp + STALE_AFTER_SECONDS,
        alert: {
          title: startTitle,
          body: startBody.slice(0, 200),
        },
      },
    }),
    plan.state,
  );

  return deliverAndRecord(db, claimedReg, {
    mode: "start",
    token: reg.pushToStartToken,
    priority: "10",
    body,
    semanticKey: plan.semanticKey,
    now,
    credentials,
    transport,
  });
}

async function deliverAndRecord(
  db: Database,
  reg: LiveRegistrationRow,
  params: {
    mode: "start" | "update" | "end";
    token: string;
    priority: "5" | "10";
    body: string;
    semanticKey: string | null;
    now: Date;
    credentials: ApnsCredentials;
    transport: ApnsTransport;
  },
): Promise<{ sent: boolean; nextWakeAt: Date | null }> {
  const timestamp = Math.floor(params.now.getTime() / 1000);
  let outcome: ApnsOutcome;
  try {
    outcome = await params.transport({
      environment: reg.apnsEnvironment,
      pushToken: params.token,
      headers: {
        authorization: `bearer ${await apnsJwt(params.credentials, timestamp)}`,
        "apns-push-type": "liveactivity",
        "apns-topic": APNS_DELIVERY_LIVE_ACTIVITY_TOPIC,
        "apns-priority": params.priority,
      },
      body: params.body,
    });
  } catch (error) {
    outcome = {
      status: 0,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const delivered = outcome.status === 200;
  const dead =
    outcome.status === 410 ||
    (outcome.reason !== null && DEAD_TOKEN_REASONS.has(outcome.reason));

  if (delivered) {
    await getDb(db)
      .update(deliveryLiveActivityRegistration)
      .set({
        lastStateKey: params.mode === "end" ? null : params.semanticKey,
        lastSentAt: params.now,
        lastError: null,
        nextAttemptAt: null,
        ...(params.mode === "end"
          ? {
              activityToken: null,
              activitySessionId: null,
              generation: crypto.randomUUID(),
              activityState: "idle" as const,
              startRequestedAt: null,
              dismissedStateKey: null,
            }
          : {}),
        updatedAt: params.now,
      })
      .where(stillHeld(reg));
    return {
      sent: true,
      nextWakeAt: null,
    };
  }

  const errorText = redactPushToken(
    `APNs ${outcome.status}: ${outcome.reason ?? "request refused"}`,
    params.token,
  );
  if (dead) {
    await getDb(db)
      .update(deliveryLiveActivityRegistration)
      .set({
        lastError: errorText,
        nextAttemptAt: null,
        ...(params.mode === "start"
          ? {
              pushToStartToken: null,
              generation: crypto.randomUUID(),
              activityState: "idle" as const,
              activitySessionId: null,
              startRequestedAt: null,
            }
          : {
              activityToken: null,
              activitySessionId: null,
              generation: crypto.randomUUID(),
              activityState: "idle" as const,
              startRequestedAt: null,
              lastStateKey: null,
            }),
        updatedAt: params.now,
      })
      .where(stillHeld(reg));
    return { sent: false, nextWakeAt: null };
  }

  // Transient APNs error: release start claim if starting and schedule a 60s retry.
  const retryAt = new Date(params.now.getTime() + 60_000);
  await getDb(db)
    .update(deliveryLiveActivityRegistration)
    .set({
      lastError: errorText,
      nextAttemptAt: retryAt,
      ...(params.mode === "start"
        ? {
            generation: crypto.randomUUID(),
            activityState: "idle" as const,
            activitySessionId: null,
            startRequestedAt: null,
          }
        : {}),
      updatedAt: params.now,
    })
    .where(stillHeld(reg));
  return { sent: false, nextWakeAt: retryAt };
}

async function recordError(
  db: Database,
  reg: LiveRegistrationRow,
  message: string,
  nextAttemptAt: Date | null,
  now: Date,
) {
  await getDb(db)
    .update(deliveryLiveActivityRegistration)
    .set({ lastError: message, nextAttemptAt, updatedAt: now })
    .where(stillHeld(reg));
}
