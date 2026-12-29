import { buildActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  userId,
} from "@cubby/schemas/identifiers";
import {
  ACTIVE_TRACKING_REGISTRATION_STATUSES,
  PARCEL_AUTO_ADD_PAUSE_AT,
  PARCEL_CAP_WARNING_AT,
  type ParcelRegisterOutcome,
  type ParcelSyncSummaryOut,
  type ParcelSyncMode,
  type ShipmentTrackingRegistrationStatus,
} from "@cubby/schemas/parcel";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { and, eq, isNotNull } from "drizzle-orm";

import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { unsupportedParcelCarrierReason } from "~/domains/shipment/server/repo/parcel-carrier-map";
import { recordRepeatedParcelDeliveries } from "~/domains/shipment/server/repo/parcel-repeats";
import {
  shipmentForTrackingNumbers,
  shipmentIdForShortcode,
} from "~/domains/shipment/server/repo/tracking-links";
import {
  amazonDeliveryShipments,
  claimTrackingRegistration,
  hydrateAmazonParcelShipment,
  insertParcelSyncReceipt,
  isDeletedParcelRegistration,
  parcelDescriptionPrefix,
  reconcileUncertainRegistrations,
  recordTrackingProviderSync,
  recordTrackingRegistrationPause,
  recordTrackingRegistrationUnsupported,
  releaseTrackingRegistrationsForAccount,
  settleTrackingRegistration,
  trackingRegistration,
  trackingRegistrationCandidates,
  type TrackingRegistrationCandidate,
  type TrackingRegistrationCursor,
} from "~/domains/shipment/server/repo/tracking-registrations";
import {
  ParcelClient,
  patchParcelMeta,
  readParcelMeta,
  type ParcelAccountMeta,
  type ParcelAccountPort,
  type ParcelAddResult,
  type ParcelFetchTelemetry,
} from "~/domains/shipment/server/service/parcel/client";
import {
  normalizeParcelDelivery,
  type NormalizedParcelDelivery,
  type ParcelDelivery,
} from "~/domains/shipment/server/service/parcel/normalize";
import {
  ParcelTrackingProvider,
  type TrackingProvider,
} from "~/domains/shipment/server/service/parcel/provider";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";
import { externalAccountStub } from "~/server/generic/external-account/client";
import type { ExternalAccountState } from "~/server/generic/external-account/rpc";
import { createLogger } from "~/server/observability/log";

import { withParcelConnectionLock } from "./parcel-account";
import {
  cronGateParcelHouseholdDefault,
  type ParcelHouseholdDefault,
} from "./parcel-household-default";

const log = createLogger("parcel.sync");

/** Auto-registration looks at Shipments whose last scan is this recent. */
const REGISTRATION_LOOKBACK_DAYS = 14;
/** Adds per sync: well under Parcel's daily budget, spread across the day. */
const MAX_ADDS_PER_SYNC = 5;
/** Candidates read per page, and pages read per sync, while adds remain. */
const CANDIDATE_PAGE = 50;
const MAX_CANDIDATE_PAGES = 10;

/** The account object calls a Parcel sync makes. */
export type ParcelSyncAccount = ParcelAccountPort & {
  scheduleBurstAlarm(input: { ledgerPartyId: string }): Promise<unknown>;
  clearBurstAlarm(): Promise<void>;
};

export type ParcelSyncPorts = {
  /** The member's Parcel account object; defaults to the Worker binding. */
  account?: (ledgerPartyId: string) => ParcelSyncAccount | null;
  /** The household's one default member; defaults to `CronGateDO`. */
  householdDefault?: Pick<ParcelHouseholdDefault, "get">;
  fetch?: typeof fetch;
  telemetry?: ParcelFetchTelemetry;
  now?: () => Date;
  /** Records the deliveries that repeat retained evidence; the rest take the full write. */
  recordRepeats?: typeof recordRepeatedParcelDeliveries;
};

export type ParcelSyncSummary = Omit<ParcelSyncSummaryOut, "ledgerPartyId"> & {
  ledgerPartyId: string;
};

type ConnectedAccount = {
  ledgerPartyId: string;
  userId: string;
  account: ParcelSyncAccount;
  state: ExternalAccountState;
  meta: ParcelAccountMeta;
  /** The connection this sync runs under; a newer key or disconnect stales it. */
  generation: number;
  provider: TrackingProvider;
  recordRepeats: typeof recordRepeatedParcelDeliveries;
};

function forParcelGeneration<T>(
  db: Database,
  ledgerPartyId: string,
  account: ParcelSyncAccount,
  generation: number,
  write: (tx: Database) => Promise<T>,
): Promise<{ value: T } | null> {
  return withParcelConnectionLock(db, ledgerPartyId, async (tx) => {
    const state = await account.getAccountState();
    if (
      state.provider !== "parcel" ||
      !state.connected ||
      (readParcelMeta(state).connectionGeneration ?? 0) !== generation
    )
      return null;
    return { value: await write(tx) };
  });
}

function defaultAccount(ledgerPartyId: string): ParcelSyncAccount | null {
  // SAFETY: the stub's RPC methods return the ExternalAccountCoreRpc shapes;
  // every argument and result is structured-cloneable plain data.
  return externalAccountStub("parcel", ledgerPartyId);
}

type AccountDiscovery = {
  connected: ConnectedAccount[];
  /**
   * Members whose account object could not be read. Their Shipments wait for
   * the next sync rather than registering under someone else's account.
   */
  unreadable: Set<string>;
  /** The household default member, or null when none is set or it is unreadable. */
  defaultPartyId: string | null;
};

/**
 * Members with a connected Parcel account, optionally just one. A Parcel
 * account found disconnected releases every registration still bound to it,
 * and a connected one releases those bound to an older connection (a
 * replaced key), so public tracking pages poll those Shipments again.
 */
async function discoverAccounts(
  db: Database,
  ports: ParcelSyncPorts,
  now: Date,
  only?: string,
): Promise<AccountDiscovery> {
  const members = await getDb(db)
    .select({ id: ledgerParty.id, userId: ledgerParty.userId })
    .from(ledgerParty)
    .where(
      and(
        notDeleted(ledgerParty),
        eq(ledgerParty.kind, "member"),
        isNotNull(ledgerParty.userId),
        ...(only
          ? [eq(ledgerParty.id, parseEntityId("ledgerParty", only))]
          : []),
      ),
    );
  const discovery: AccountDiscovery = {
    connected: [],
    unreadable: new Set(),
    defaultPartyId: null,
  };
  for (const member of members) {
    if (!member.userId) continue;
    const account = (ports.account ?? defaultAccount)(member.id);
    if (!account) {
      discovery.unreadable.add(member.id);
      continue;
    }
    let state: ExternalAccountState;
    try {
      state = await account.getAccountState();
    } catch (error) {
      // SILENT: an unreachable account object skips this member's sync and defers its Shipments.
      discovery.unreadable.add(member.id);
      log.warn("parcel_account_unreachable", {
        ledgerPartyId: member.id,
        error: getErrorMessage(error),
      });
      continue;
    }
    if (state.provider !== "parcel") continue;
    const meta = readParcelMeta(state);
    const generation = meta.connectionGeneration ?? 0;
    if (!state.connected) {
      await releaseTrackingRegistrationsForAccount(db, {
        provider: "parcel",
        ledgerPartyId: member.id,
        beforeGeneration: generation,
        at: now,
      });
      continue;
    }
    await releaseTrackingRegistrationsForAccount(db, {
      provider: "parcel",
      ledgerPartyId: member.id,
      at: now,
      beforeGeneration: generation,
      reason: "The Parcel key changed; the new key's account reconciles it.",
    });
    const client = new ParcelClient(
      account,
      ports.fetch,
      ports.telemetry,
      async (write) =>
        (await forParcelGeneration(
          db,
          member.id,
          account,
          generation,
          write,
        )) !== null,
    );
    discovery.connected.push({
      ledgerPartyId: member.id,
      userId: member.userId,
      account,
      state,
      meta,
      generation,
      provider: new ParcelTrackingProvider(client),
      recordRepeats: ports.recordRepeats ?? recordRepeatedParcelDeliveries,
    });
  }
  try {
    discovery.defaultPartyId = await (
      ports.householdDefault ?? cronGateParcelHouseholdDefault
    ).get();
  } catch (error) {
    // SILENT: without the default, only purchasers' own accounts register this sync.
    log.warn("parcel_household_default_unreadable", {
      error: getErrorMessage(error),
    });
  }
  return discovery;
}

/**
 * The Shipment a Parcel delivery belongs to before its evidence is recorded:
 * an Amazon order delivery joins the one Shipment its exact (order, shipment
 * id) pair names (`ambiguous` when several could), a carrier delivery the one
 * Shipment carrying its tracking number as primary or alternate reference.
 * Null leaves matching to intake.
 */
async function existingShipment(
  db: Database,
  delivery: NormalizedParcelDelivery,
): Promise<{ id: string; shortcode: string | null } | "ambiguous" | null> {
  if (delivery.amazon) {
    const found = await amazonDeliveryShipments(db, delivery.amazon);
    if (found.length > 1) return "ambiguous";
    return found[0] ?? null;
  }
  if (!delivery.trackingNumber) return null;
  const found = await shipmentForTrackingNumbers(db, [delivery.trackingNumber]);
  return found ? { id: found.shipmentId, shortcode: null } : null;
}

/**
 * Records one delivery's scans and marks its Shipment `synced_from_provider`.
 * A delivery with scans counts only when intake accepted it onto a Shipment;
 * one held for review (or refused) marks nothing. A scanless delivery
 * (Parcel's empty completion) still marks the Shipment it already matches,
 * carrying the warning.
 */
async function syncDelivery(
  db: Database,
  connected: ConnectedAccount,
  delivery: NormalizedParcelDelivery,
  now: Date,
): Promise<"standalone" | "updated" | "unchanged" | "skipped" | "unmatched"> {
  const existing = await existingShipment(db, delivery);
  if (existing === "ambiguous") {
    log.info("parcel_delivery_ambiguous", {
      ledgerPartyId: connected.ledgerPartyId,
      carrierCode: delivery.carrierCode,
    });
    return "skipped";
  }
  if (
    !existing &&
    !delivery.amazon &&
    (await isDeletedParcelRegistration(db, {
      description: delivery.description,
      ledgerPartyId: connected.ledgerPartyId,
      carrierCode: delivery.carrierCode,
      trackingNumber: delivery.providerTrackingNumber,
    }))
  )
    return "skipped";
  let shipmentId = existing?.id ?? null;
  let outcome: "standalone" | "updated" | "unchanged" = "unchanged";
  if (delivery.packet) {
    const packet = {
      ...delivery.packet,
      shipmentId:
        existing?.shortcode && delivery.amazon
          ? parseShortcodeFor("shipment", existing.shortcode)
          : null,
    };
    const result = await recordShipmentEvidence(
      db,
      { source: delivery.source, purchaseId: null, shipments: [packet] },
      buildActorContext(userId.parse(connected.userId), "system"),
    );
    const [recorded] = result.shipmentIds;
    if (result.shipmentIds.length !== 1 || !recorded) return "unmatched";
    shipmentId = await shipmentIdForShortcode(db, recorded);
    outcome =
      !existing && shipmentId
        ? "standalone"
        : result.insertedObservations > 0
          ? "updated"
          : "unchanged";
  }
  if (!shipmentId) return "unmatched";
  if (delivery.amazon)
    await hydrateAmazonParcelShipment(db, {
      shipmentId,
      orderId: delivery.amazon.orderId,
      description: delivery.description,
    });
  await recordTrackingProviderSync(db, {
    shipmentId,
    provider: "parcel",
    ledgerPartyId: connected.ledgerPartyId,
    carrierCode: delivery.carrierCode,
    trackingNumber: delivery.providerTrackingNumber,
    statusCode: delivery.statusCode,
    emptyDeliveredWarning: delivery.emptyDeliveredWarning,
    connectionGeneration: connected.generation,
    at: now,
  });
  return outcome;
}

const emptySummary = (
  ledgerPartyId: string,
  mode: ParcelSyncMode,
): ParcelSyncSummary => ({
  ledgerPartyId,
  mode,
  deliveriesSeen: 0,
  registeredCount: 0,
  updatedShipments: 0,
  standaloneShipments: 0,
  upstream429Count: 0,
  localDeferralCount: 0,
  capWarning: false,
  burst: false,
  error: null,
  warnings: [],
});

/** Appends one failure to the receipt's error, keeping the first ones readable. */
function addError(summary: ParcelSyncSummary, error: string) {
  summary.error = summary.error ? `${summary.error} ${error}` : error;
  summary.error = summary.error.slice(0, 1_000);
}

/**
 * Pulls one member's recent Parcel deliveries into Shipment evidence. True
 * when the pull succeeded: only then may this sync add to the account, after
 * this pull has settled any earlier add whose outcome was unknown. A failed
 * or unreadable pull leaves the snapshot, cap and burst state as they were.
 */
async function pullAccount(
  db: Database,
  connected: ConnectedAccount,
  summary: ParcelSyncSummary,
  now: Date,
): Promise<boolean> {
  const pulled = await connected.provider.pullDeliveries({
    connectionGeneration: connected.generation,
  });
  if (pulled.kind === "deferred") {
    summary.localDeferralCount = 1;
    summary.error = `Parcel read deferred: ${pulled.reason}.`;
    return false;
  }
  if (pulled.kind === "failed") {
    summary.upstream429Count = pulled.httpStatus === 429 ? 1 : 0;
    summary.error = pulled.detail;
    return false;
  }
  summary.deliveriesSeen = pulled.deliveries.length;
  // Unreadable entries still occupy Parcel's store, so they count toward the cap.
  const count = pulled.deliveries.length + pulled.malformed;
  // `recent` lists only a window of the store, so a low count never proves
  // room: a confirmed cap stays until the member clears the gate or an add succeeds.
  const current = await forParcelGeneration(
    db,
    connected.ledgerPartyId,
    connected.account,
    connected.generation,
    async () => {
      connected.state = await patchParcelMeta(connected.account, {
        recentDeliveryCount: count,
        lastSyncedAtMs: now.getTime(),
      });
      connected.meta = readParcelMeta(connected.state);
    },
  );
  if (!current) {
    summary.localDeferralCount++;
    summary.error = "Parcel connection changed during the read.";
    return false;
  }
  summary.capWarning =
    count >= PARCEL_CAP_WARNING_AT || connected.meta.capReachedAtMs != null;
  const today = householdLocalDate(now);
  const externalAccountKey = `parcel:${connected.ledgerPartyId}`;
  const errors = new Map<number, string>();
  const noteError = (index: number, error: unknown) =>
    errors.set(index, getErrorMessage(error).slice(0, 200));
  const deliveries = new Map<
    NormalizedParcelDelivery,
    { raw: ParcelDelivery; index: number }
  >();
  for (const [index, raw] of pulled.deliveries.entries()) {
    try {
      // Normalizing sits inside the boundary: one malformed delivery never stops the rest.
      const delivery = normalizeParcelDelivery(raw, {
        externalAccountKey,
        capturedAt: now,
      });
      if (
        !delivery.delivered &&
        (delivery.outForDelivery ||
          (delivery.expectedDay !== null && delivery.expectedDay <= today))
      )
        summary.burst = true;
      deliveries.set(delivery, { raw, index });
    } catch (error) {
      // SILENT: one unreadable delivery is reported on the receipt; the rest still sync.
      noteError(index, error);
    }
  }
  await connected.recordRepeats(
    db,
    {
      ledgerPartyId: connected.ledgerPartyId,
      connectionGeneration: connected.generation,
      at: now,
    },
    [...deliveries.keys()],
    async (delivery) => {
      const { raw, index } = deliveries.get(delivery)!;
      try {
        const outcome = await syncDelivery(db, connected, delivery, now);
        if (outcome === "standalone") summary.standaloneShipments++;
        else if (outcome === "updated") summary.updatedShipments++;
        else if (outcome === "unmatched" && delivery.emptyDeliveredWarning)
          summary.warnings.push(
            `Parcel marks ${raw.carrier_code} …${delivery.providerTrackingNumber.slice(-4)} completed with no scans, and no Shipment carries it.`,
          );
      } catch (error) {
        // SILENT: one failed delivery is reported on the receipt; the rest still sync.
        noteError(index, error);
      }
    },
  );
  if (pulled.malformed)
    addError(
      summary,
      `Parcel listed ${pulled.malformed} unreadable deliveries.`,
    );
  if (errors.size)
    addError(
      summary,
      `${errors.size} deliveries failed: ${errors.get(Math.min(...errors.keys()))}`,
    );
  const stillCurrent = await forParcelGeneration(
    db,
    connected.ledgerPartyId,
    connected.account,
    connected.generation,
    async (tx) => {
      const reconciled = await reconcileUncertainRegistrations(tx, {
        provider: "parcel",
        ledgerPartyId: connected.ledgerPartyId,
        connectionGeneration: connected.generation,
        listed: pulled.deliveries.map((delivery) => delivery.tracking_number),
        complete: pulled.malformed === 0,
        at: now,
      });
      summary.registeredCount += reconciled.promoted;
      try {
        if (summary.burst)
          await connected.account.scheduleBurstAlarm({
            ledgerPartyId: connected.ledgerPartyId,
          });
        else await connected.account.clearBurstAlarm();
      } catch (error) {
        // SILENT: the hourly sync still covers the account without its burst alarm.
        log.warn("parcel_burst_alarm_failed", {
          ledgerPartyId: connected.ledgerPartyId,
          error: getErrorMessage(error),
        });
      }
    },
  );
  if (!stillCurrent) {
    // The older pull may have retained valid evidence after Settings released
    // its registrations. Release any rows it recreated, leaving newer rows alone.
    await releaseTrackingRegistrationsForAccount(db, {
      provider: "parcel",
      ledgerPartyId: connected.ledgerPartyId,
      beforeGeneration: connected.generation + 1,
      at: now,
    });
    summary.localDeferralCount++;
    addError(summary, "Parcel connection changed during the read.");
  }
  return stillCurrent !== null && pulled.malformed === 0;
}

/** Why auto-registration may not add to this account now, or null when it may. */
function addPause(connected: ConnectedAccount): string | null {
  if (connected.meta.capReachedAtMs != null) return CAP_PAUSE;
  if ((connected.meta.recentDeliveryCount ?? 0) >= PARCEL_AUTO_ADD_PAUSE_AT)
    return `Parcel holds ${connected.meta.recentDeliveryCount} deliveries, near its 200 cap; clear completed deliveries in Parcel (web.parcelapp.net).`;
  return null;
}

const CAP_PAUSE =
  "Parcel's delivery store is full; clear completed deliveries in Parcel (web.parcelapp.net).";

/**
 * Undelivered Shipments Parcel may track whose last scan (else creation) is
 * within the lookback, most recently active first, read page by page until
 * the caller stops. Trackingless, delivered and already-tracked Shipments are
 * filtered in SQL; a Shipment whose carrier Parcel cannot take is recorded
 * `unsupported`, so neither ever crowds an eligible one out of a page.
 */
async function* registrableShipments(
  db: Database,
  provider: TrackingProvider,
  now: Date,
  shipmentId?: string,
) {
  const sinceDay = shiftPlainDate(
    householdLocalDate(now),
    -REGISTRATION_LOOKBACK_DAYS,
  );
  let after: TrackingRegistrationCursor | null = null;
  for (let page = 0; page < MAX_CANDIDATE_PAGES; page++) {
    const candidates = await trackingRegistrationCandidates(db, {
      provider: "parcel",
      sinceDay,
      shipmentId,
      after,
      limit: CANDIDATE_PAGE,
    });
    for (const candidate of candidates) {
      const carrierCode = provider.carrierCodeFor({
        carrierName: candidate.carrierName,
        trackingNumber: candidate.trackingNumber,
      });
      if (carrierCode) yield { candidate, carrierCode };
      else
        await recordTrackingRegistrationUnsupported(db, {
          shipmentId: candidate.id,
          provider: "parcel",
          trackingNumber: candidate.trackingNumber,
          lastError: unsupportedParcelCarrierReason({
            carrierName: candidate.carrierName,
            trackingNumber: candidate.trackingNumber,
          }),
          at: now,
        });
    }
    const last = candidates.at(-1);
    if (!last || candidates.length < CANDIDATE_PAGE) return;
    after = { activityDay: last.activityDay, id: last.id };
  }
}

/**
 * The account a Shipment registers under: its purchaser's, else the
 * household default. A purchaser or default whose account object could not
 * be read defers the Shipment (`deferred`) instead of falling back to another
 * member's account.
 */
function routeAccount(
  candidate: TrackingRegistrationCandidate,
  discovery: AccountDiscovery,
): ConnectedAccount | "deferred" | null {
  const purchaser = candidate.purchaserPartyId;
  if (purchaser && discovery.unreadable.has(purchaser)) return "deferred";
  const own = discovery.connected.find(
    (account) => account.ledgerPartyId === purchaser,
  );
  if (own) return own;
  const fallback = discovery.defaultPartyId;
  if (!fallback) return null;
  if (discovery.unreadable.has(fallback)) return "deferred";
  return (
    discovery.connected.find((account) => account.ledgerPartyId === fallback) ??
    null
  );
}

type AttemptOutcome = { status: ParcelRegisterOutcome; detail: string };

/**
 * Settles one claimed add with what Parcel answered. A clean refusal before
 * storage (auth, rate) returns the row to `pending`; an answer that leaves
 * storage unknown (timeout, transport failure, a 5xx or a reply without
 * Parcel's envelope) settles `uncertain`, so the next successful pull decides
 * instead of a retry adding it twice. Returns the outcome and whether the
 * account takes no more adds this sync.
 */
function addOutcome(result: ParcelAddResult): {
  status: ShipmentTrackingRegistrationStatus;
  lastError: string | null;
  attempted: boolean;
  outcome: AttemptOutcome;
  block: boolean;
} {
  switch (result.kind) {
    case "registered":
      return {
        status: "registered",
        lastError: null,
        attempted: true,
        outcome: { status: "registered", detail: "Parcel stored it." },
        block: false,
      };
    case "rejected":
      return {
        status: "rejected",
        lastError: result.detail,
        attempted: true,
        outcome: { status: "rejected", detail: result.detail },
        block: false,
      };
    case "cap_reached":
      return {
        status: "paused_cap",
        lastError: result.detail,
        attempted: true,
        outcome: { status: "paused_cap", detail: result.detail },
        block: true,
      };
    case "deferred":
      return result.reason === "cap_paused"
        ? {
            status: "paused_cap",
            lastError: CAP_PAUSE,
            attempted: false,
            outcome: { status: "paused_cap", detail: CAP_PAUSE },
            block: true,
          }
        : {
            status: "pending",
            lastError: null,
            attempted: false,
            outcome: {
              status: "deferred",
              detail: `Parcel add deferred: ${result.reason}.`,
            },
            block: true,
          };
    case "failed": {
      const refusedBeforeStorage =
        result.httpStatus === 401 ||
        result.httpStatus === 403 ||
        result.httpStatus === 429;
      return {
        status: refusedBeforeStorage ? "pending" : "uncertain",
        lastError: result.detail,
        attempted: true,
        outcome: {
          status: "deferred",
          detail: refusedBeforeStorage
            ? result.detail
            : `Parcel's answer left the add unknown; the next sync checks it. ${result.detail}`,
        },
        block: true,
      };
    }
  }
}

/**
 * Adds active Shipments Parcel does not track yet, even ones Shop also
 * tracks, under the purchaser's account or the household default, and only
 * under an account in `addable` (one whose pull succeeded this sync, so its
 * unknown adds are already settled). Each add first claims the registration
 * atomically under the account's connection generation, and only that claim
 * may settle it. Automatic adds pause on the cap, checked again inside the
 * account object with the quota reservation; a manual add (`shipmentId`)
 * still tries, since a success is what proves the store has room again.
 * Returns the last attempt's outcome, for a manual add.
 */
async function autoRegister(
  db: Database,
  discovery: AccountDiscovery,
  summaries: Map<string, ParcelSyncSummary>,
  now: Date,
  options: { shipmentId?: string; addable: Map<string, number> | null },
): Promise<AttemptOutcome | null> {
  const anyProvider = discovery.connected[0]?.provider;
  if (!anyProvider) return null;
  const manual = options.shipmentId !== undefined;
  const blocked = new Set<string>();
  let added = 0;
  let last: AttemptOutcome | null = null;
  for await (const { candidate, carrierCode } of registrableShipments(
    db,
    anyProvider,
    now,
    options.shipmentId,
  )) {
    if (added >= MAX_ADDS_PER_SYNC) break;
    const connected = routeAccount(candidate, discovery);
    if (connected === "deferred") {
      last = {
        status: "deferred",
        detail: "The account that would take it could not be read.",
      };
      continue;
    }
    if (!connected) {
      last = {
        status: "no_account",
        detail:
          "Neither its purchaser nor the household default has Parcel connected.",
      };
      continue;
    }
    // A member-scoped or failed pull leaves this account's earlier adds unsettled.
    if (
      options.addable &&
      options.addable.get(connected.ledgerPartyId) !== connected.generation
    )
      continue;
    if (blocked.has(connected.ledgerPartyId)) continue;
    const summary = summaries.get(connected.ledgerPartyId);
    const target = {
      shipmentId: candidate.id,
      provider: "parcel" as const,
      ledgerPartyId: connected.ledgerPartyId,
      carrierCode,
      trackingNumber: candidate.trackingNumber,
      connectionGeneration: connected.generation,
      at: now,
    };
    const paused = manual ? null : addPause(connected);
    const current = await forParcelGeneration(
      db,
      connected.ledgerPartyId,
      connected.account,
      connected.generation,
      async (tx) => {
        if (paused) {
          await recordTrackingRegistrationPause(tx, {
            ...target,
            lastError: paused,
          });
          return null;
        }
        return claimTrackingRegistration(tx, target);
      },
    );
    if (!current) {
      last = { status: "deferred", detail: "The Parcel connection changed." };
      if (summary) summary.localDeferralCount++;
      blocked.add(connected.ledgerPartyId);
      continue;
    }
    if (paused) {
      if (summary) summary.capWarning = true;
      continue;
    }
    const token = current.value;
    // Another sync holds this Shipment, or a pull just found Parcel tracking it.
    if (!token) {
      last = {
        status: "ineligible",
        detail: "Another sync holds this Shipment's registration.",
      };
      continue;
    }
    added++;
    let result: ParcelAddResult;
    try {
      result = await connected.provider.registerShipment({
        trackingNumber: candidate.trackingNumber,
        carrierCode,
        description: `${parcelDescriptionPrefix}${candidate.shortcode}`,
        shipmentShortcode: candidate.shortcode,
        connectionGeneration: connected.generation,
        rejectIfCapPaused: !manual,
      });
    } catch (error) {
      // The add may have reached Parcel: the next successful pull decides.
      result = {
        kind: "failed",
        httpStatus: null,
        detail: getErrorMessage(error).slice(0, 500),
      };
    }
    const settled = addOutcome(result);
    const applied = await settleTrackingRegistration(db, {
      shipmentId: candidate.id,
      provider: "parcel",
      token,
      connectionGeneration: connected.generation,
      status: settled.status,
      lastError: settled.lastError,
      attempted: settled.attempted,
      at: now,
    });
    if (!applied) {
      last = {
        status: "deferred",
        detail: "The registration changed during the Parcel request.",
      };
      if (summary) summary.localDeferralCount++;
      continue;
    }
    last = settled.outcome;
    if (!settled.attempted) added--;
    if (settled.block) blocked.add(connected.ledgerPartyId);
    if (result.kind === "registered") {
      connected.meta = { ...connected.meta, capReachedAtMs: null };
      if (summary) summary.registeredCount++;
    } else if (
      result.kind === "cap_reached" ||
      settled.status === "paused_cap"
    ) {
      connected.meta = { ...connected.meta, capReachedAtMs: now.getTime() };
      if (summary) summary.capWarning = true;
    } else if (result.kind === "deferred") {
      if (summary) summary.localDeferralCount++;
    } else if (result.kind === "failed") {
      if (result.httpStatus === 429 && summary) summary.upstream429Count++;
      if (summary)
        addError(
          summary,
          `Add ${candidate.shortcode} ${settled.status === "uncertain" ? "left unknown" : "refused"}: ${result.detail.slice(0, 200)}`,
        );
    }
  }
  return last;
}

/**
 * One Parcel sync: pulls every connected member's recent deliveries (or just
 * one member's on a burst or a member's "Sync now"), records them as
 * `carrier_api` Shipment evidence, arms or clears each account's daytime
 * burst alarm, auto-registers new Shipments outside bursts under the pulled
 * accounts only, and keeps a `ParcelSyncReceipt` per pulled account.
 */
export async function runParcelSync(
  db: Database,
  mode: ParcelSyncMode,
  options: { ledgerPartyId?: string; runId?: string | null } = {},
  ports: ParcelSyncPorts = {},
): Promise<ParcelSyncSummary[]> {
  const now = ports.now?.() ?? new Date();
  const discovery = await discoverAccounts(
    db,
    ports,
    now,
    options.ledgerPartyId,
  );
  const summaries = new Map<string, ParcelSyncSummary>();
  const addable = new Map<string, number>();
  for (const connected of discovery.connected) {
    const summary = emptySummary(connected.ledgerPartyId, mode);
    summaries.set(connected.ledgerPartyId, summary);
    try {
      if (await pullAccount(db, connected, summary, now))
        addable.set(connected.ledgerPartyId, connected.generation);
    } catch (error) {
      // SILENT: one account's failed pull is on its receipt; the others still sync.
      addError(summary, getErrorMessage(error).slice(0, 300));
    }
  }
  if (mode !== "burst" && addable.size) {
    // Routing sees every connected account, so a purchaser's own account still
    // wins; only the accounts pulled above take adds.
    try {
      const routable = options.ledgerPartyId
        ? await discoverAccounts(db, ports, now)
        : discovery;
      await autoRegister(db, routable, summaries, now, { addable });
    } catch (error) {
      // SILENT: registration resumes on the next sync; the failure is on each pulled receipt.
      const detail = `Auto-registration failed: ${getErrorMessage(error).slice(0, 300)}`;
      for (const id of addable.keys()) addError(summaries.get(id)!, detail);
      log.error("parcel_auto_register_failed", { error: detail });
    }
  }
  for (const summary of summaries.values())
    await insertParcelSyncReceipt(db, {
      runId: options.runId ?? null,
      ledgerPartyId: summary.ledgerPartyId,
      mode: summary.mode,
      deliveriesSeen: summary.deliveriesSeen,
      registeredCount: summary.registeredCount,
      updatedShipments: summary.updatedShipments,
      standaloneShipments: summary.standaloneShipments,
      upstream429Count: summary.upstream429Count,
      localDeferralCount: summary.localDeferralCount,
      capWarning: summary.capWarning,
      error: summary.error,
      warning: summary.warnings.length
        ? `${summary.warnings.length} unplaced: ${summary.warnings.join(" ")}`.slice(
            0,
            1_000,
          )
        : null,
      completedAt: new Date(),
    });
  return [...summaries.values()];
}

const ACTIVE = new Set<ShipmentTrackingRegistrationStatus>(
  ACTIVE_TRACKING_REGISTRATION_STATUSES,
);

/**
 * Registers one Shipment with Parcel now (operator command or queued job) and
 * says exactly what happened: stored, already tracked, refused, paused on the
 * cap, deferred, not eligible, or no connected account to take it.
 */
export async function registerShipmentWithParcel(
  db: Database,
  shipmentId: string,
  ports: ParcelSyncPorts = {},
): Promise<AttemptOutcome> {
  const now = ports.now?.() ?? new Date();
  const discovery = await discoverAccounts(db, ports, now);
  const existing = await trackingRegistration(db, shipmentId, "parcel");
  if (
    existing?.ledgerPartyId &&
    discovery.unreadable.has(existing.ledgerPartyId) &&
    (ACTIVE.has(existing.status) ||
      existing.status === "rejected" ||
      existing.status === "uncertain")
  )
    return {
      status: "deferred",
      detail: "The account that took the registration could not be read.",
    };
  if (existing && ACTIVE.has(existing.status))
    return {
      status: "already_registered",
      detail: "Parcel already tracks this Shipment.",
    };
  if (existing?.status === "uncertain")
    return {
      status: "deferred",
      detail:
        "An earlier add's outcome is unknown; the next Parcel sync checks it before trying again.",
    };
  if (existing?.status === "rejected")
    return {
      status: "rejected",
      detail: existing.lastError ?? "Parcel refused this tracking number.",
    };
  if (!discovery.connected.length)
    return {
      status: "no_account",
      detail: "No household member has Parcel connected.",
    };
  const outcome = await autoRegister(db, discovery, new Map(), now, {
    shipmentId,
    addable: null,
  });
  if (outcome) return outcome;
  const after = await trackingRegistration(db, shipmentId, "parcel");
  return after?.status === "unsupported"
    ? {
        status: "ineligible",
        detail: "Parcel takes no carrier Cubby recognizes for this number.",
      }
    : {
        status: "ineligible",
        detail:
          "Only an undelivered incoming Shipment with a tracking number and a scan in the last two weeks can be added.",
      };
}

/** A member by shortcode, for a command that names whose account to sync. */
export async function parcelMemberForShortcode(
  db: Database,
  shortcode: string,
): Promise<{ id: string; shortcode: string } | null> {
  const [row] = await getDb(db)
    .select({ id: ledgerParty.id, shortcode: ledgerParty.shortcode })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.shortcode, shortcode),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  return row ?? null;
}
