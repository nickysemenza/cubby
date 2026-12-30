import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  ACTIVE_TRACKING_REGISTRATION_STATUSES,
  type ParcelSyncMode,
  shipmentTrackingRegistrationStatus,
  shipmentTrackingRegistrationSummary,
  type ShipmentTrackingRegistrationStatus,
  type ShipmentTrackingRegistrationSummary,
  type TrackingApiProvider,
} from "@cubby/schemas/parcel";
import {
  extractedCaptureEvidenceSchema,
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import {
  shipmentPurpose,
  shipmentTrackingComparisonKey,
} from "@cubby/schemas/shipment-fields";
import type { SyncActivityDay } from "@cubby/schemas/sync-activity";
import { HOUSEHOLD_TIMEZONE } from "@cubby/schemas/values/client-constants";
import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { isPlaceholderShipmentName } from "~/domains/shipment/labels";
import { carrierCaptureEvidence } from "~/domains/shipment/server/repo/carrier-evidence";
import {
  parcelAmazonPackageKey,
  vendorPackageLink,
} from "~/domains/shipment/server/repo/carrier-recognition";
import { shipmentObservationDaySql } from "~/domains/shipment/server/repo/delivery-state";
import { linkShipmentFromSources } from "~/domains/shipment/server/repo/evidence-intake";
import { withSharedShipmentWrites } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { updateShipmentWhere } from "~/domains/shipment/server/repo/shipment-mutations";
import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import { denseSyncDays, syncActivityFrom } from "~/lib/sync-activity";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  householdDayOfInstantSql,
  textArrayParam,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import {
  ledgerParty,
  parcelSyncReceipt,
  shipment,
  shipmentTrackingRegistration,
} from "~/server/db/schema";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";

import { shipmentTrackingComparisonKeySql } from "./shipment-identity-sql";

export type TrackingRegistrationRow =
  typeof shipmentTrackingRegistration.$inferSelect;

/**
 * Registrations auto-registration may (re)try: none yet, waiting, paused on
 * the cap, or left behind by a disconnected account.
 */
const RETRYABLE_STATUSES = [
  "pending",
  "paused_cap",
  "disconnected",
] as const satisfies readonly ShipmentTrackingRegistrationStatus[];

/**
 * Registrations whose outcome belongs to a specific account connection.
 * Disconnecting the account or replacing its key releases them.
 */
const CONNECTION_BOUND_STATUSES = [
  "pending",
  "uncertain",
  "registered",
  "synced_from_provider",
  "paused_cap",
  "rejected",
] as const satisfies readonly ShipmentTrackingRegistrationStatus[];

/** A claim older than this belongs to a sync that died mid-call; another may take it. */
const CLAIM_TTL_MS = 10 * 60_000;

const activeStatus = () =>
  sql`${shipmentTrackingRegistration.status} IN (${sqlEnumList(shipmentTrackingRegistrationStatus, ACTIVE_TRACKING_REGISTRATION_STATUSES)})`;

/** `trackingRegistrationCandidates` decides when an `unsupported` one is tried again. */
const retryable = () =>
  sql`${shipmentTrackingRegistration.status} IN (${sqlEnumList(shipmentTrackingRegistrationStatus, [...RETRYABLE_STATUSES, "unsupported"])})`;

export const parcelDescriptionPrefix = "Cubby ";

// Parcel can retain a delivery across reconnects or after an add times out.
// Match the exact Cubby label, member, carrier and number regardless of the
// local registration lifecycle. A tracking number alone can be reused.
export async function isDeletedParcelRegistration(
  db: Database,
  input: {
    description: string | null;
    ledgerPartyId: string;
    carrierCode: string;
    trackingNumber: string;
  },
) {
  if (!input.description?.startsWith(parcelDescriptionPrefix)) return false;
  const registration = shipmentTrackingRegistration;
  const [row] = await getDb(db)
    .select({ id: shipment.id })
    .from(shipment)
    .innerJoin(registration, eq(registration.shipmentId, shipment.id))
    .where(
      and(
        eq(
          shipment.shortcode,
          input.description.slice(parcelDescriptionPrefix.length),
        ),
        isNotNull(shipment.deletedAt),
        eq(registration.provider, "parcel"),
        eq(
          registration.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        eq(registration.carrierCode, input.carrierCode),
        eq(registration.trackingNumber, input.trackingNumber),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function trackingRegistration(
  db: Database,
  shipmentId: string,
  provider: TrackingApiProvider,
): Promise<TrackingRegistrationRow | null> {
  const [row] = await getDb(db)
    .select()
    .from(shipmentTrackingRegistration)
    .where(
      and(
        eq(
          shipmentTrackingRegistration.shipmentId,
          parseEntityId("shipment", shipmentId),
        ),
        eq(shipmentTrackingRegistration.provider, provider),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** A Shipment's tracking-API registrations, named by shortcodes, for reports and commands. */
export async function shipmentTrackingRegistrations(
  db: Database,
  shipmentId: string,
): Promise<ShipmentTrackingRegistrationSummary[]> {
  const rows = await getDb(db)
    .select({
      registration: shipmentTrackingRegistration,
      shipmentShortcode: shipment.shortcode,
      ledgerPartyShortcode: ledgerParty.shortcode,
    })
    .from(shipmentTrackingRegistration)
    .innerJoin(
      shipment,
      eq(shipment.id, shipmentTrackingRegistration.shipmentId),
    )
    .leftJoin(
      ledgerParty,
      eq(ledgerParty.id, shipmentTrackingRegistration.ledgerPartyId),
    )
    .where(
      eq(
        shipmentTrackingRegistration.shipmentId,
        parseEntityId("shipment", shipmentId),
      ),
    )
    .orderBy(shipmentTrackingRegistration.provider)
    .limit(10);
  return rows.map(({ registration, shipmentShortcode, ledgerPartyShortcode }) =>
    shipmentTrackingRegistrationSummary.parse({
      shipmentId: shipmentShortcode,
      provider: registration.provider,
      ledgerPartyId: ledgerPartyShortcode,
      carrierCode: registration.carrierCode,
      trackingNumber: registration.trackingNumber,
      status: registration.status,
      registeredAt: registration.registeredAt?.toISOString() ?? null,
      lastSyncedAt: registration.lastSyncedAt?.toISOString() ?? null,
      lastParcelStatusCode: registration.lastParcelStatusCode,
      emptyDeliveredWarning: registration.emptyDeliveredWarning,
      lastError: registration.lastError,
      attemptCount: registration.attemptCount,
    }),
  );
}

type TrackingProviderSync = {
  shipmentId: string;
  carrierCode: string;
  trackingNumber: string;
  statusCode: number;
  emptyDeliveredWarning: boolean;
};

/**
 * A provider pull saw these Shipments, each named once: keep their latest
 * status codes and empty-completed warnings. A registration Cubby made stays
 * `registered`; any other state becomes `synced_from_provider`, since the
 * provider now tracks it.
 */
export async function recordTrackingProviderSyncs(
  db: Database,
  account: {
    provider: TrackingApiProvider;
    ledgerPartyId: string;
    connectionGeneration: number;
    at: Date;
  },
  synced: readonly TrackingProviderSync[],
) {
  if (!synced.length) return;
  // An active registration on another member's account keeps that account.
  const keepsAccount = sql`${activeStatus()} AND ${shipmentTrackingRegistration.ledgerPartyId} IS NOT NULL AND ${shipmentTrackingRegistration.ledgerPartyId} <> excluded."ledgerPartyId"`;
  const sameAccount = sql`${shipmentTrackingRegistration.ledgerPartyId} = excluded."ledgerPartyId"`;
  const olderConnection = sql`(${sameAccount} AND excluded."connectionGeneration" < ${shipmentTrackingRegistration.connectionGeneration})`;
  const newerConnection = sql`(${sameAccount} AND excluded."connectionGeneration" > ${shipmentTrackingRegistration.connectionGeneration})`;
  await getDb(db)
    .insert(shipmentTrackingRegistration)
    .values(
      // The row order `lockedRegistrationIds` also takes, so neither waits on the other in a cycle.
      synced
        .toSorted((a, b) => (a.shipmentId < b.shipmentId ? -1 : 1))
        .map((row) => ({
          shipmentId: parseEntityId("shipment", row.shipmentId),
          provider: account.provider,
          ledgerPartyId: account.ledgerPartyId,
          carrierCode: row.carrierCode,
          trackingNumber: row.trackingNumber,
          connectionGeneration: account.connectionGeneration,
          status: "synced_from_provider" as const,
          lastSyncedAt: account.at,
          lastParcelStatusCode: row.statusCode,
          emptyDeliveredWarning: row.emptyDeliveredWarning,
          createdAt: account.at,
          updatedAt: account.at,
        })),
    )
    .onConflictDoUpdate({
      target: [
        shipmentTrackingRegistration.shipmentId,
        shipmentTrackingRegistration.provider,
      ],
      set: {
        status: sql`CASE WHEN ${shipmentTrackingRegistration.status} = ${sqlEnumConstant(shipmentTrackingRegistrationStatus, "registered")} THEN ${shipmentTrackingRegistration.status} ELSE ${sqlEnumConstant(shipmentTrackingRegistrationStatus, "synced_from_provider")} END`,
        // An active registration keeps its account; any other row moves to the account that sees it.
        ledgerPartyId: sql`CASE WHEN ${activeStatus()} THEN coalesce(${shipmentTrackingRegistration.ledgerPartyId}, excluded."ledgerPartyId") ELSE excluded."ledgerPartyId" END`,
        connectionGeneration: sql`CASE WHEN ${keepsAccount} THEN ${shipmentTrackingRegistration.connectionGeneration} ELSE excluded."connectionGeneration" END`,
        carrierCode: sql`coalesce(${shipmentTrackingRegistration.carrierCode}, excluded."carrierCode")`,
        trackingNumber: sql`coalesce(${shipmentTrackingRegistration.trackingNumber}, excluded."trackingNumber")`,
        // The provider tracks it now; any in-flight add may no longer settle it.
        claimToken: null,
        claimedAt: null,
        lastSyncedAt: sql`excluded."lastSyncedAt"`,
        lastParcelStatusCode: sql`excluded."lastParcelStatusCode"`,
        emptyDeliveredWarning: sql`excluded."emptyDeliveredWarning"`,
        lastError: null,
        updatedAt: sql`excluded."updatedAt"`,
      },
      // Equal times still follow the order Parcel listed within this pull.
      setWhere: sql`${olderConnection} IS NOT TRUE AND (
        ${shipmentTrackingRegistration.lastSyncedAt} IS NULL
        OR ${shipmentTrackingRegistration.lastSyncedAt} <= excluded."lastSyncedAt"
        OR ${newerConnection}
      )`,
    });
}

/** {@link recordTrackingProviderSyncs} for one Shipment. */
export const recordTrackingProviderSync = (
  db: Database,
  {
    provider,
    ledgerPartyId,
    connectionGeneration,
    at,
    ...synced
  }: Parameters<typeof recordTrackingProviderSyncs>[1] & TrackingProviderSync,
) =>
  recordTrackingProviderSyncs(
    db,
    { provider, ledgerPartyId, connectionGeneration, at },
    [synced],
  );

/** Locks the matching registrations in Shipment order before a multi-row update. */
const lockedRegistrationIds = (db: Database, where: SQL | undefined) =>
  inArray(
    shipmentTrackingRegistration.id,
    getDb(db)
      .select({ id: shipmentTrackingRegistration.id })
      .from(shipmentTrackingRegistration)
      .where(where)
      .orderBy(shipmentTrackingRegistration.shipmentId)
      .for("update"),
  );

type RegistrationTarget = {
  shipmentId: string;
  provider: TrackingApiProvider;
  ledgerPartyId: string;
  carrierCode: string;
  trackingNumber: string;
  /** The account connection the work runs under. */
  connectionGeneration: number;
  at: Date;
};

/**
 * Claims the Shipment's registration before an `add-delivery` call: inserts a
 * `pending` row, or takes over one that is retryable and not held by another
 * live sync, in one statement. Returns the claim token that alone may settle
 * the row, or null when another sync holds it or it is already tracked.
 */
export async function claimTrackingRegistration(
  db: Database,
  input: RegistrationTarget,
): Promise<string | null> {
  const token = crypto.randomUUID();
  const staleBefore = new Date(input.at.getTime() - CLAIM_TTL_MS);
  const rows = await getDb(db)
    .insert(shipmentTrackingRegistration)
    .values({
      shipmentId: parseEntityId("shipment", input.shipmentId),
      provider: input.provider,
      ledgerPartyId: input.ledgerPartyId,
      carrierCode: input.carrierCode,
      trackingNumber: input.trackingNumber,
      connectionGeneration: input.connectionGeneration,
      status: "pending",
      claimToken: token,
      claimedAt: input.at,
      createdAt: input.at,
      updatedAt: input.at,
    })
    .onConflictDoUpdate({
      target: [
        shipmentTrackingRegistration.shipmentId,
        shipmentTrackingRegistration.provider,
      ],
      set: {
        status: "pending",
        ledgerPartyId: input.ledgerPartyId,
        carrierCode: input.carrierCode,
        trackingNumber: input.trackingNumber,
        connectionGeneration: input.connectionGeneration,
        claimToken: token,
        claimedAt: input.at,
        updatedAt: input.at,
      },
      // Column-mapped comparison: a raw Date parameter would lose UTC against this `timestamp`.
      setWhere: and(
        retryable(),
        or(
          isNull(shipmentTrackingRegistration.claimToken),
          lt(shipmentTrackingRegistration.claimedAt, staleBefore),
        ),
      ),
    })
    .returning({ claimToken: shipmentTrackingRegistration.claimToken });
  return rows[0]?.claimToken === token ? token : null;
}

/**
 * Settles a claimed registration with its `add-delivery` outcome. Fenced on
 * the claim token, the connection generation and `pending` status, so a late
 * outcome can never overwrite `registered` or `synced_from_provider` that a
 * newer sync or pull wrote, nor land after a disconnect or key replacement
 * released the claim. `attempted` is false when nothing left the Worker.
 */
export async function settleTrackingRegistration(
  db: Database,
  input: {
    shipmentId: string;
    provider: TrackingApiProvider;
    token: string;
    connectionGeneration: number;
    status: ShipmentTrackingRegistrationStatus;
    lastError: string | null;
    attempted: boolean;
    at: Date;
  },
): Promise<boolean> {
  const rows = await getDb(db)
    .update(shipmentTrackingRegistration)
    .set({
      status: input.status,
      registeredAt:
        input.status === "registered"
          ? input.at
          : sql`${shipmentTrackingRegistration.registeredAt}`,
      lastError: input.lastError,
      attemptCount: sql`${shipmentTrackingRegistration.attemptCount} + ${input.attempted ? 1 : 0}`,
      claimToken: null,
      claimedAt: null,
      updatedAt: input.at,
    })
    .where(
      and(
        eq(
          shipmentTrackingRegistration.shipmentId,
          parseEntityId("shipment", input.shipmentId),
        ),
        eq(shipmentTrackingRegistration.provider, input.provider),
        eq(shipmentTrackingRegistration.claimToken, input.token),
        eq(
          shipmentTrackingRegistration.connectionGeneration,
          input.connectionGeneration,
        ),
        eq(shipmentTrackingRegistration.status, "pending"),
      ),
    )
    .returning({ id: shipmentTrackingRegistration.id });
  return rows.length > 0;
}

/**
 * Auto-add paused for the account's store cap: no request was made, so no
 * attempt counts. Never overwrites an active registration or a live claim.
 */
export async function recordTrackingRegistrationPause(
  db: Database,
  input: RegistrationTarget & { lastError: string },
) {
  await getDb(db)
    .insert(shipmentTrackingRegistration)
    .values({
      shipmentId: parseEntityId("shipment", input.shipmentId),
      provider: input.provider,
      ledgerPartyId: input.ledgerPartyId,
      carrierCode: input.carrierCode,
      trackingNumber: input.trackingNumber,
      connectionGeneration: input.connectionGeneration,
      status: "paused_cap",
      lastError: input.lastError,
      createdAt: input.at,
      updatedAt: input.at,
    })
    .onConflictDoUpdate({
      target: [
        shipmentTrackingRegistration.shipmentId,
        shipmentTrackingRegistration.provider,
      ],
      set: {
        status: "paused_cap",
        ledgerPartyId: input.ledgerPartyId,
        carrierCode: input.carrierCode,
        trackingNumber: input.trackingNumber,
        connectionGeneration: input.connectionGeneration,
        lastError: input.lastError,
        updatedAt: input.at,
      },
      setWhere: and(
        retryable(),
        isNull(shipmentTrackingRegistration.claimToken),
      ),
    });
}

/**
 * The account's connection ended (disconnected, or its key replaced): every
 * registration still bound to it (pending, uncertain, paused, registered or
 * synced) becomes `disconnected` and loses any in-flight claim, so public
 * tracking pages poll those Shipments again and a connected account (or the
 * new key's store) reconciles them afresh. Only rows
 * bound to an earlier connection are released. Returns
 * how many were released.
 */
export async function releaseTrackingRegistrationsForAccount(
  db: Database,
  input: {
    provider: TrackingApiProvider;
    ledgerPartyId: string;
    at: Date;
    beforeGeneration: number;
    reason?: string;
  },
): Promise<number> {
  const rows = await getDb(db)
    .update(shipmentTrackingRegistration)
    .set({
      status: "disconnected",
      lastError: input.reason ?? "The tracking account was disconnected.",
      claimToken: null,
      claimedAt: null,
      updatedAt: input.at,
    })
    .where(
      lockedRegistrationIds(
        db,
        and(
          eq(shipmentTrackingRegistration.provider, input.provider),
          eq(shipmentTrackingRegistration.ledgerPartyId, input.ledgerPartyId),
          inArray(
            shipmentTrackingRegistration.status,
            CONNECTION_BOUND_STATUSES,
          ),
          or(
            isNull(shipmentTrackingRegistration.connectionGeneration),
            lt(
              shipmentTrackingRegistration.connectionGeneration,
              input.beforeGeneration,
            ),
          ),
        ),
      ),
    )
    .returning({ id: shipmentTrackingRegistration.id });
  return rows.length;
}

/**
 * After a successful pull, settles this account's `uncertain` adds: one whose
 * tracking number Parcel now lists becomes `synced_from_provider`; one Parcel
 * does not list returns to `pending`, so a later sync may add it safely.
 * Returns how many were promoted and released.
 */
export async function reconcileUncertainRegistrations(
  db: Database,
  input: {
    provider: TrackingApiProvider;
    ledgerPartyId: string;
    connectionGeneration: number;
    /** Every tracking number the pull listed, as the provider spells it. */
    listed: readonly string[];
    complete: boolean;
    at: Date;
  },
): Promise<{ promoted: number; released: number }> {
  const listed = [
    ...new Set(input.listed.map(shipmentTrackingComparisonKey).filter(Boolean)),
  ];
  const scope = and(
    eq(shipmentTrackingRegistration.provider, input.provider),
    eq(shipmentTrackingRegistration.ledgerPartyId, input.ledgerPartyId),
    eq(shipmentTrackingRegistration.status, "uncertain"),
    eq(
      shipmentTrackingRegistration.connectionGeneration,
      input.connectionGeneration,
    ),
  );
  const isListed = sql`${shipmentTrackingComparisonKeySql(shipmentTrackingRegistration.trackingNumber)} = ANY(${textArrayParam(listed)})`;
  const promoted = await getDb(db)
    .update(shipmentTrackingRegistration)
    .set({
      status: "synced_from_provider",
      lastError: null,
      lastSyncedAt: input.at,
      updatedAt: input.at,
    })
    .where(lockedRegistrationIds(db, and(scope, isListed)))
    .returning({ id: shipmentTrackingRegistration.id });
  if (!input.complete) return { promoted: promoted.length, released: 0 };
  const released = await getDb(db)
    .update(shipmentTrackingRegistration)
    .set({
      status: "pending",
      lastError: "Parcel never listed this add; it will be retried.",
      updatedAt: input.at,
    })
    .where(lockedRegistrationIds(db, and(scope, sql`NOT (${isListed})`)))
    .returning({ id: shipmentTrackingRegistration.id });
  return { promoted: promoted.length, released: released.length };
}

/**
 * The provider cannot take this Shipment's carrier: recorded `unsupported`
 * with no attempt, so it stops filling candidate pages until its tracking
 * number or carrier changes. Never overwrites an active row or a live claim.
 */
export async function recordTrackingRegistrationUnsupported(
  db: Database,
  input: {
    shipmentId: string;
    provider: TrackingApiProvider;
    trackingNumber: string;
    lastError?: string;
    at: Date;
  },
) {
  const lastError =
    input.lastError ?? "No registrable carrier is recognized for this number.";
  await getDb(db)
    .insert(shipmentTrackingRegistration)
    .values({
      shipmentId: parseEntityId("shipment", input.shipmentId),
      provider: input.provider,
      trackingNumber: input.trackingNumber,
      status: "unsupported",
      lastError,
      createdAt: input.at,
      updatedAt: input.at,
    })
    .onConflictDoUpdate({
      target: [
        shipmentTrackingRegistration.shipmentId,
        shipmentTrackingRegistration.provider,
      ],
      set: {
        status: "unsupported",
        trackingNumber: input.trackingNumber,
        lastError,
        updatedAt: input.at,
      },
      setWhere: and(
        retryable(),
        isNull(shipmentTrackingRegistration.claimToken),
      ),
    });
}

const AMAZON_PLACEHOLDER_NAMES = new Set([
  "Package",
  "Amazon Logistics",
  "Amazon Shipping",
]);

/** What an Amazon delivery still adds to its Shipment: a missing order id, or a name over a placeholder. */
export function amazonShipmentPatch(
  row: Pick<typeof shipment.$inferSelect, "name" | "orderId">,
  input: { orderId: string; description: string | null },
): { orderId?: string; name?: string } {
  const nextName =
    AMAZON_PLACEHOLDER_NAMES.has(row.name) ||
    isPlaceholderShipmentName(row.name)
      ? input.description
      : null;
  return {
    ...(row.orderId === null ? { orderId: input.orderId } : {}),
    ...(nextName && nextName !== row.name ? { name: nextName } : {}),
  };
}

/**
 * Fills missing `orderId` and untitled placeholder names on a Shipment backed
 * by an Amazon `amzlus` Parcel delivery, then tries order-id Purchase linking.
 * Existing `orderId` values and non-placeholder names are never overwritten.
 * Reads under the locks it writes with, so a Purchase merged meanwhile is not
 * linked. Opens its own transaction.
 */
export function hydrateAmazonParcelShipment(
  db: Database,
  input: {
    shipmentId: string;
    orderId: string;
    description: string | null;
  },
): Promise<void> {
  return withSharedShipmentWrites(db, async (tx) => {
    const id = parseEntityId("shipment", input.shipmentId);
    const [row] = await getDb(tx)
      .select({
        id: shipment.id,
        name: shipment.name,
        orderId: shipment.orderId,
        purchaseId: shipment.purchaseId,
        purchaseAssociationReviewed: shipment.purchaseAssociationReviewed,
      })
      .from(shipment)
      .where(and(eq(shipment.id, id), notDeleted(shipment)))
      .limit(1);
    if (!row) return;
    const patch = amazonShipmentPatch(row, input);
    if (Object.keys(patch).length > 0)
      await updateShipmentWhere(tx, patch, eq(shipment.id, id));
    if (row.purchaseId === null && !row.purchaseAssociationReviewed)
      await linkShipmentFromSources(
        tx,
        { id: row.id, orderId: row.orderId ?? input.orderId },
        [input.orderId],
      );
  });
}

const REGISTRATION_RANK: Record<ShipmentTrackingRegistrationStatus, number> = {
  registered: 6,
  synced_from_provider: 5,
  uncertain: 4,
  pending: 3,
  paused_cap: 2,
  disconnected: 1,
  rejected: 1,
  unsupported: 0,
};

/**
 * Inside a Shipment merge: moves the retired Shipment's tracking-API
 * registrations onto the survivor. Where both hold one for a provider, the
 * stronger state wins (an active registration over a refused or disconnected
 * one; the survivor's on a tie), the empty-completed warning carries over from
 * either, and the other row is deleted, so nothing stays on the retired one.
 */
export async function mergeTrackingRegistrations(
  db: Database,
  input: { sourceId: string; targetId: string; at: Date },
) {
  const sourceId = parseEntityId("shipment", input.sourceId);
  const targetId = parseEntityId("shipment", input.targetId);
  const rows = await getDb(db)
    .select()
    .from(shipmentTrackingRegistration)
    .where(
      inArray(shipmentTrackingRegistration.shipmentId, [sourceId, targetId]),
    )
    .for("update");
  for (const retired of rows.filter((row) => row.shipmentId === sourceId)) {
    const kept = rows.find(
      (row) => row.shipmentId === targetId && row.provider === retired.provider,
    );
    const warning =
      retired.emptyDeliveredWarning || (kept?.emptyDeliveredWarning ?? false);
    if (
      kept &&
      REGISTRATION_RANK[kept.status] >= REGISTRATION_RANK[retired.status]
    ) {
      await getDb(db)
        .delete(shipmentTrackingRegistration)
        .where(eq(shipmentTrackingRegistration.id, retired.id));
      await getDb(db)
        .update(shipmentTrackingRegistration)
        .set({ emptyDeliveredWarning: warning, updatedAt: input.at })
        .where(eq(shipmentTrackingRegistration.id, kept.id));
      continue;
    }
    if (kept)
      await getDb(db)
        .delete(shipmentTrackingRegistration)
        .where(eq(shipmentTrackingRegistration.id, kept.id));
    await getDb(db)
      .update(shipmentTrackingRegistration)
      .set({
        shipmentId: targetId,
        emptyDeliveredWarning: warning,
        updatedAt: input.at,
      })
      .where(eq(shipmentTrackingRegistration.id, retired.id));
  }
}

const candidateRow = z.object({
  id: z.string(),
  shortcode: z.string(),
  trackingNumber: z.string(),
  carrierName: z.string().nullable(),
  purchaserPartyId: z.string().nullable(),
  activityDay: z.string(),
});
export type TrackingRegistrationCandidate = z.infer<typeof candidateRow>;
export type TrackingRegistrationCursor = { activityDay: string; id: string };

/**
 * One page of live incoming tracked Shipments this provider does not track
 * yet (no registration, or one that waits, is paused on the cap or was left
 * by a disconnected account; an `unsupported` one only once its number or
 * carrier changed), whose last dated scan (else creation day) is on or after
 * `sinceDay`, ordered by that activity, newest first. Trackingless,
 * delivered, cancelled, returned and stale Shipments are all excluded in SQL,
 * so a backlog of them never fills a page; page on with the last row's cursor.
 */
export async function trackingRegistrationCandidates(
  db: Database,
  input: {
    provider: TrackingApiProvider;
    sinceDay: string;
    shipmentId?: string;
    after?: TrackingRegistrationCursor | null;
    limit: number;
  },
): Promise<TrackingRegistrationCandidate[]> {
  const after = input.after ?? null;
  const rows = await getDb(db).execute(
    sql`SELECT * FROM (
      SELECT s.id::text AS id, s.shortcode, s."trackingNumber",
        v.name AS "carrierName",
        coalesce(p."purchaserOverrideId", va."ledgerPartyId")::text AS "purchaserPartyId",
        coalesce(t."lastEventDay",
          ((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date)::text AS "activityDay"
      FROM "Shipment" s
      LEFT JOIN "Vendor" v ON v.id = s."carrierId"
      LEFT JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      LEFT JOIN "ShipmentTrackingRegistration" r
        ON r."shipmentId" = s.id AND r.provider = ${input.provider}
      CROSS JOIN LATERAL (
        SELECT max(e.day) FILTER (WHERE NOT e.forecast) AS "lastEventDay",
          coalesce(bool_or(NOT e.forecast AND e.kind IN (${shipmentEventKind.enum.delivered}, ${shipmentEventKind.enum.cancelled}, ${shipmentEventKind.enum.returned})), false) AS closed
        FROM (
          SELECT o.event->>'kind' AS kind,
            coalesce(o.event->>'timeBasis', '') = ${shipmentTimeBasis.enum.estimate} AS forecast,
            ${shipmentObservationDaySql} AS day
          FROM "ShipmentObservation" o
          WHERE o."shipmentId" = s.id AND o."supersededById" IS NULL
        ) e
      ) t
      WHERE ${notDeleted("s")}
        AND s."trackingNumber" IS NOT NULL
        AND s.purpose = ${sqlEnumConstant(shipmentPurpose, "incoming")}
        AND (r.id IS NULL OR r.status IN (${sqlEnumList(shipmentTrackingRegistrationStatus, RETRYABLE_STATUSES)})
          OR (r.status = ${sqlEnumConstant(shipmentTrackingRegistrationStatus, "unsupported")}
            AND (r."trackingNumber" IS DISTINCT FROM s."trackingNumber" OR r."updatedAt" < s."updatedAt")))
        AND (${input.shipmentId ?? null}::uuid IS NULL OR s.id = ${input.shipmentId ?? null}::uuid)
        AND NOT t.closed
    ) c
    WHERE c."activityDay"::date >= ${input.sinceDay}::date
      AND (${after?.activityDay ?? null}::date IS NULL
        OR (c."activityDay"::date, c.id::uuid) < (${after?.activityDay ?? null}::date, ${after?.id ?? null}::uuid))
    ORDER BY c."activityDay"::date DESC, c.id::uuid DESC
    LIMIT ${input.limit}`,
    "objects",
  );
  return z.array(candidateRow).parse(rows);
}

const AMAZON_PACKAGE_ROW = z.object({
  id: z.string(),
  shortcode: z.string(),
  packageKey: z.string(),
  sourceKey: z.string(),
  onOrder: z.boolean(),
});

type AmazonShipmentRef = { id: string; shortcode: string };

/** Lowercase alphanumeric tokens of a source package key. */
const keyTokens = (key: string) =>
  key
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** True when `needle`'s tokens appear contiguously in `haystack`'s. */
function containsTokens(
  haystack: readonly string[],
  needle: readonly string[],
) {
  if (!needle.length) return false;
  for (let at = 0; at + needle.length <= haystack.length; at++)
    if (needle.every((token, offset) => haystack[at + offset] === token))
      return true;
  return false;
}

/**
 * The Amazon shipment ids each Shipment's retained evidence names for this
 * order: Parcel's own `amazon:<order>:<shipment>` keys, `shipmentId=` keys and
 * the progress-tracker links its retained Email originals carry.
 */
async function knownAmazonShipmentIds(
  db: Database,
  orderId: string,
  shipmentIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const known = new Map<string, Set<string>>(
    shipmentIds.map((id) => [id, new Set<string>()]),
  );
  if (!shipmentIds.length) return known;
  const rows = z
    .array(
      z.object({
        shipmentId: z.string(),
        packageKey: z.string(),
        sourceKey: z.string(),
        source: z.json(),
        originalContent: z.json().nullable(),
        extractedEvidence: z.json().nullable(),
      }),
    )
    .parse(
      await getDb(db).execute(
        sql`SELECT sp."shipmentId"::text AS "shipmentId", sp."packageKey", sp."sourceKey", c.source, c."originalContent", c."extractedEvidence"
        FROM "ShipmentSourcePackage" sp
        LEFT JOIN LATERAL (
          SELECT c.source, c."originalContent", c."extractedEvidence" FROM "ShipmentSourceCapture" c
          WHERE c."sourceKey" = sp."sourceKey" ORDER BY c."createdAt" DESC LIMIT 1
        ) c ON true
        WHERE sp."shipmentId" = ANY(${uuidArrayParam(shipmentIds)})`,
        "objects",
      ),
    );
  const parcelKey = new RegExp(
    // oxlint-disable-next-line cubby/no-ad-hoc-order-key -- keeps pattern characters out of the expression; the key itself is stored as printed
    `^amazon:${orderId.replace(/[^0-9-]/gu, "")}:([^:]+)$`,
    "u",
  );
  for (const row of rows) {
    const ids = known.get(row.shipmentId);
    if (!ids) continue;
    const own = parcelKey.exec(row.packageKey)?.[1];
    if (
      own &&
      own !== "order" &&
      row.sourceKey.startsWith("carrier_api:parcel:")
    )
      ids.add(own);
    const keyed = /shipmentId[=:]([A-Za-z0-9]+)/u.exec(row.packageKey)?.[1];
    if (keyed && row.packageKey.includes(orderId)) ids.add(keyed);
    for (const linked of retainedLinks(row))
      if (linked.order === orderId) ids.add(linked.shipmentId);
  }
  return known;
}

/** The Amazon progress-tracker parcels a retained capture links. */
function retainedLinks(row: {
  source: unknown;
  originalContent: unknown;
  extractedEvidence?: unknown;
}) {
  const source = z
    .object({ kind: z.string() })
    .catchall(z.unknown())
    .safeParse(row.source).data;
  if (!source) return [];
  const extractedEvidence =
    extractedCaptureEvidenceSchema.nullable().safeParse(row.extractedEvidence)
      .data ?? null;
  const original =
    z
      .object({
        bodyText: z.string().nullish(),
        bodyHtml: z.string().nullish(),
      })
      .nullable()
      .safeParse(row.originalContent).data ?? null;
  return carrierCaptureEvidence({
    source: {
      kind: source.kind,
      content: typeof source.content === "string" ? source.content : null,
    },
    extractedEvidence,
    originalContent: original,
  }).links.flatMap(({ href }) => {
    const linked = vendorPackageLink(href);
    return linked ? [linked] : [];
  });
}

/**
 * Live Shipments one Amazon box (`orderId`, `shipmentId`) can only be. Exact
 * first: Parcel's own `amazon:<order>:<shipment>` key wins outright; else a
 * retained package whose key names the shipment id as a whole token and whose
 * evidence names the same order (a progress-tracker link with this order and
 * shipment id, the order id spelled in the key, or the Shipment's own order).
 * A substring never counts, so `ABC1` never matches `ABC12`. Without an exact
 * match an order's Shipment joins only when its retained evidence (a
 * progress-tracker link) names this shipment id; an unboxed Shipment on the
 * order never does, so two boxes on one order never share a Shipment.
 */
export async function amazonDeliveryShipments(
  db: Database,
  input: { orderId: string; shipmentId: string | null },
): Promise<AmazonShipmentRef[]> {
  const { orderId, shipmentId } = input;
  if (shipmentId) {
    const own = z
      .array(z.object({ id: z.string(), shortcode: z.string() }))
      .parse(
        await getDb(db).execute(
          sql`SELECT DISTINCT s.id::text AS id, s.shortcode
        FROM "ShipmentSourcePackage" sp
        JOIN "Shipment" s ON s.id = sp."shipmentId" AND ${notDeleted("s")}
        WHERE sp."packageKey" = ${parcelAmazonPackageKey(orderId, shipmentId)}
          AND sp."sourceKey" LIKE 'carrier_api:parcel:%'`,
          "objects",
        ),
      );
    if (own.length) return own;
    const rows = z.array(AMAZON_PACKAGE_ROW).parse(
      await getDb(db).execute(
        sql`SELECT DISTINCT s.id::text AS id, s.shortcode, sp."packageKey", sp."sourceKey",
          coalesce(s."orderId" = ${orderId} OR p."orderId" = ${orderId}, false) AS "onOrder"
        FROM "ShipmentSourcePackage" sp
        JOIN "Shipment" s ON s.id = sp."shipmentId" AND ${notDeleted("s")}
        LEFT JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
        WHERE regexp_split_to_array(lower(sp."packageKey"), '[^[:alnum:]]+') @> ARRAY[lower(${shipmentId})]::text[]`,
        "objects",
      ),
    );
    const orderTokens = keyTokens(orderId);
    const linkedIds = new Set<string>();
    const keyedRows = rows.filter((row) => {
      // The exact three-part spelling is reserved for Parcel. Other sources
      // can only match that spelling through a retained package link.
      if (/^amazon:[^:]+:[^:]+$/iu.test(row.packageKey)) return false;
      if (row.onOrder) return true;
      return containsTokens(keyTokens(row.packageKey), orderTokens);
    });
    for (const id of await linkedShipments(db, rows, orderId, shipmentId))
      linkedIds.add(id);
    const exact = unique([
      ...keyedRows,
      ...rows.filter((row) => linkedIds.has(row.id)),
    ]);
    if (exact.length) return exact;
  }
  const onOrder = z
    .array(z.object({ id: z.string(), shortcode: z.string() }))
    .parse(
      await getDb(db).execute(
        sql`SELECT DISTINCT s.id::text AS id, s.shortcode
        FROM "Shipment" s
        LEFT JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
        WHERE ${notDeleted("s")}
          AND s.purpose = ${sqlEnumConstant(shipmentPurpose, "incoming")}
          AND (s."orderId" = ${orderId} OR p."orderId" = ${orderId})`,
        "objects",
      ),
    );
  if (!shipmentId) return onOrder;
  // A named box joins an order's Shipment only when that Shipment's retained
  // evidence names this exact shipment id: an unboxed Shipment on the order may
  // be a sibling box, so the order alone never decides.
  const known = await knownAmazonShipmentIds(
    db,
    orderId,
    onOrder.map((row) => row.id),
  );
  return onOrder.filter((row) => known.get(row.id)?.has(shipmentId));
}

function unique(rows: readonly AmazonShipmentRef[]): AmazonShipmentRef[] {
  return [
    ...new Map(
      rows.map((row) => [row.id, { id: row.id, shortcode: row.shortcode }]),
    ).values(),
  ];
}

/** Shipments among `rows` whose retained Email links name exactly this order and box. */
async function linkedShipments(
  db: Database,
  rows: readonly { id: string; sourceKey: string }[],
  orderId: string,
  shipmentId: string,
): Promise<string[]> {
  const sourceKeys = [...new Set(rows.map((row) => row.sourceKey))];
  if (!sourceKeys.length) return [];
  const captures = z
    .array(
      z.object({
        sourceKey: z.string(),
        source: z.json(),
        originalContent: z.json().nullable(),
        extractedEvidence: z.json().nullable(),
      }),
    )
    .parse(
      await getDb(db).execute(
        sql`SELECT c."sourceKey", c.source, c."originalContent", c."extractedEvidence"
        FROM "ShipmentSourceCapture" c
        WHERE c."sourceKey" = ANY(${textArrayParam(sourceKeys)})`,
        "objects",
      ),
    );
  const matching = new Set(
    captures
      .filter((capture) =>
        retainedLinks(capture).some(
          (linked) =>
            linked.order === orderId && linked.shipmentId === shipmentId,
        ),
      )
      .map((capture) => capture.sourceKey),
  );
  return rows.filter((row) => matching.has(row.sourceKey)).map((row) => row.id);
}

export async function insertParcelSyncReceipt(
  db: Database,
  receipt: {
    runId: string | null;
    ledgerPartyId: string;
    mode: ParcelSyncMode;
    deliveriesSeen: number;
    registeredCount: number;
    updatedShipments: number;
    standaloneShipments: number;
    upstream429Count: number;
    localDeferralCount: number;
    capWarning: boolean;
    error: string | null;
    warning: string | null;
    completedAt: Date;
  },
) {
  await getDb(db).insert(parcelSyncReceipt).values(receipt);
}

/**
 * Syncs that read one member's account, per household day. A deferred or failed
 * read leaves a receipt too, with an error and no deliveries.
 */
export async function readParcelSyncDays(
  db: Database,
  ledgerPartyId: string,
): Promise<SyncActivityDay[]> {
  const today = householdLocalDate();
  const rows = await getDb(db)
    .select({
      day: householdDayOfInstantSql(parcelSyncReceipt.completedAt),
      count: sql<number>`count(*)::int`,
    })
    .from(parcelSyncReceipt)
    .where(
      and(
        eq(parcelSyncReceipt.ledgerPartyId, ledgerPartyId),
        or(
          isNull(parcelSyncReceipt.error),
          gt(parcelSyncReceipt.deliveriesSeen, 0),
        ),
        gte(
          parcelSyncReceipt.completedAt,
          householdDateTime(syncActivityFrom(today)),
        ),
      ),
    )
    .groupBy(sql`1`);
  return denseSyncDays(new Map(rows.map((r) => [r.day, r.count])), today);
}
