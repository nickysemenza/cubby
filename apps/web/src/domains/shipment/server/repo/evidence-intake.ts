import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type EmailId,
  type PurchaseId,
  type ShopOrderId,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  recordShipmentEvidenceInput,
  retainedShipmentEvidence,
  shipmentObservationInput,
  datedShipmentEventTime,
  type ExtractedCaptureEvidence,
  type RecordShipmentEvidenceInput,
  type ShipmentEvidence,
  type ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import {
  SHIPMENT_IDENTITY_PERIOD_DAYS,
  shipmentPurpose,
  type ShipmentPurpose,
} from "@cubby/schemas/shipment-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, desc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import {
  readRetainedMail,
  readRetainedMailIdentity,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import { gmailExecutionPolicy } from "~/domains/purchase-import/server/repo/gmail/execution-policy";
import { loadImportScope } from "~/domains/purchase-import/server/repo/import-scope";
import { readEmailMailKeys } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { assertMailRunMembership } from "~/domains/purchase-import/server/repo/mail-run-membership";
import { assertMailSourceIdentityReady } from "~/domains/purchase-import/server/repo/mail-source-identity";
import { ORDER_SOURCE_DESCRIPTORS } from "~/domains/purchase-money/server/policy/order-source-descriptors";
import {
  dirtyEmailStatesForFulfillmentLink,
  propagateShipmentPurchaseToShopOrders,
  purchaseOwnerMatchesParty,
  resolveShipmentPurchaseFromSources,
  shipmentPurchaseSources,
} from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { closePacketReview } from "~/domains/run/server/repo/import-review-gaps";
import { runPurposePolicy } from "~/domains/run/server/repo/purpose-policy";
import {
  carrierNotificationSql,
  shopTrackingOnlySql,
} from "~/domains/shipment/server/policy/carrier-notification";
import { observationTrackingConflict } from "~/domains/shipment/server/policy/observation-tracking";
import {
  buildCaptureSearchText,
  extractEmailCaptureEvidence,
  putShipmentCaptureContent,
} from "~/domains/shipment/server/repo/capture-content-storage";
import {
  assessCarrierPacket,
  carrierCaptureEvidence,
  carrierClaimsConflict,
  carrierFormatExcludes,
  deliveryFieldCodes,
  loadCarrierHistory,
  resolveCarrierName,
  withoutDeliveryFieldCarrier,
} from "~/domains/shipment/server/repo/carrier-evidence";
import {
  carrierFamilyName,
  normalizeTrackingNumber,
  parcelAmazonPackageKey,
  trackingIdentityNumber,
  vendorPackageLink,
} from "~/domains/shipment/server/repo/carrier-recognition";
import {
  shipmentCarrierKeySql,
  shipmentEventDaySql,
  shipmentIdentityCandidatesSql,
  shipmentIdentityWindowSql,
  shipmentTrackingKeySql,
} from "~/domains/shipment/server/repo/shipment-identity-sql";
import {
  insertShipmentObservationWithIdentity,
  supersedeShipmentObservationsWithIdentity,
  touchShipmentObservationSeenAt,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import {
  appendShipmentHeader,
  updateShipmentWhere,
} from "~/domains/shipment/server/repo/shipment-mutations";
import { shopShipmentCaptures } from "~/domains/shop/server/policy/shipments";
import { resolveProductBrand } from "~/domains/vendor/server/repo/product-brand";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { requested, requestedRows } from "~/server/db/helpers/requested";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  email,
  ledgerParty,
  purchase,
  run,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shopOrder,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { resolveEntityIdentity } from "~/server/entity-kernel/repo/entity-identity";
import {
  assertNotFuture,
  constraintViolation,
} from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { admitShipmentMilestoneAlerts } from "~/server/generic/push/repo/admission";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { deduplicateShipmentTrackingReferences } from "./carrier-references";
import { CARRIER_FIELD, SOURCE_BINDING_AMBIGUITY_INPUT } from "./packet-gaps";
import { canonicalShipment, shipmentEvidenceRef } from "./timeline";

// Pending preparations retain their literal provenance. This private Email ingress
// still requires dated observations and shares all source/identity/write enforcement.
export const retainedRecordInput = z.strictObject({
  ...recordShipmentEvidenceInput.shape,
  source: recordShipmentEvidenceInput.shape.source.options[0],
  shipments: z
    .array(
      retainedShipmentEvidence.safeExtend({
        purpose: shipmentPurpose,
        observations: z
          .array(
            shipmentObservationInput
              .extend({ time: datedShipmentEventTime })
              .refine(
                (event) =>
                  event.timeBasis !== "notification_received" ||
                  event.time.kind === "date",
                "Notification fallback uses its calendar date at date-only precision.",
              ),
          )
          .min(1)
          .max(500),
      }),
    )
    .min(1)
    .max(50),
});

export type ShipmentWriterInput = Omit<
  RecordShipmentEvidenceInput,
  "shipments"
> &
  Pick<z.infer<typeof retainedRecordInput>, "shipments">;

type ShipmentRow = typeof shipment.$inferSelect;
type ObservationRow = typeof shipmentObservation.$inferSelect;
type SourcePackageRow = typeof shipmentSourcePackage.$inferSelect;
type SubmittedPacket = ShipmentWriterInput["shipments"][number];

const identityCandidateSchema = z.object({
  id: z.uuid(),
  shortcode: z.string(),
  purchase_id: z.uuid().nullable(),
  first_day: z.string().nullable(),
  last_day: z.string().nullable(),
  carrier_conflict: z.boolean(),
});

const identityWindowSchema = z.object({
  first: z.string().nullable(),
  last: z.string().nullable(),
});

type IdentityCandidate = z.infer<typeof identityCandidateSchema>;
type IdentityWindow = z.infer<typeof identityWindowSchema>;

export const canonical = (value: unknown) =>
  canonicalJson(jsonSnapshot.parse(value));

/** Same digest as `sha256Hex(canonical(value))`; stored fingerprints keep their bytes. */
export const canonicalDigest = (value: unknown) =>
  sha256CanonicalJson(jsonSnapshot.parse(value));

export const shipmentPurposesDisagree = (
  first: ShipmentPurpose,
  second: ShipmentPurpose,
) => first !== "unknown" && second !== "unknown" && first !== second;

const withinIdentityPeriod = (days: readonly (string | null)[]) => {
  const dates = days
    .filter((day) => day !== null)
    .map((day) => Date.parse(day));
  return (
    dates.length > 0 &&
    Math.max(...dates) - Math.min(...dates) <=
      SHIPMENT_IDENTITY_PERIOD_DAYS * 86400000
  );
};

const sourcePackageSpelling = (key: string) =>
  key.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, "") || key;

export class ShipmentLockSetChangedError extends Error {
  readonly missingKeys: readonly string[];

  constructor(message: string, missingKeys: readonly string[]) {
    super(message);
    this.name = "ShipmentLockSetChangedError";
    this.missingKeys = missingKeys;
  }
}

const lockStateSchema = z.object({
  mode: z.string(),
  held: z.string(),
});

const trackingClosureSchema = z.object({
  tk: z.string(),
});

async function loadShipmentTrackingClosure(
  db: Database,
  seedKeys: readonly string[],
): Promise<string[]> {
  const rows = z.array(trackingClosureSchema).parse(
    await getDb(db).execute(
      sql`WITH RECURSIVE seed(tk) AS (
            SELECT DISTINCT ${shipmentTrackingKeySql(sql`raw_key`)}
            FROM unnest(${textArrayParam(seedKeys)}) AS raw_key
            WHERE nullif(regexp_replace(raw_key, '[[:space:]]', '', 'g'), '') IS NOT NULL
          ),
          closure(tk) AS (
            SELECT tk FROM seed WHERE tk IS NOT NULL AND tk <> ''
            UNION
            SELECT sibling."trackingKey"
            FROM closure c
            JOIN "ShipmentTrackingKey" hit ON hit."trackingKey" = c.tk
            JOIN "ShipmentTrackingKey" sibling ON sibling."shipmentId" = hit."shipmentId"
          )
          SELECT tk FROM closure ORDER BY tk COLLATE "C"`,
      "objects",
    ),
  );
  return rows.map((row) => row.tk);
}

// Intake and explicit corrections use two-tier shipment advisory locks:
// per-tracking-key intakes take shared coarse + transitive sibling fine keys in
// byte-wise COLLATE "C" order and revalidate after waiting; whole-graph merges
// take the exclusive coarse lock.
export async function lockShipmentWrites(
  db: Database,
  trackingKeys?: readonly string[],
) {
  const q = getDb(db);
  if (trackingKeys && trackingKeys.length > 0) {
    const normalized = [
      ...new Set(
        trackingKeys
          .map((value) => trackingIdentityNumber(value))
          .filter((value) => value.length > 0),
      ),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (normalized.length > 0) {
      const [state] = z.array(lockStateSchema).parse(
        await q.execute(
          sql`SELECT coalesce(current_setting('cubby.ship_lock_mode', true), '') AS mode,
                     coalesce(current_setting('cubby.ship_locked_keys', true), '') AS held`,
          "objects",
        ),
      );
      if (state?.mode === "exclusive") return;

      if (state?.mode === "per_key") {
        const initial = await loadShipmentTrackingClosure(db, normalized);
        if (initial.length === 0) return;
        const held = new Set(state.held.split("\n").filter(Boolean));
        const missing = initial.filter((key) => !held.has(key));
        if (missing.length > 0) {
          throw new ShipmentLockSetChangedError(
            "Shipment per-key lock set is incomplete",
            missing,
          );
        }
        return;
      }

      await q.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended('shipment-evidence-intake', 0))`,
      );
      const initial = await loadShipmentTrackingClosure(db, normalized);
      if (initial.length === 0) return;

      await q.execute(
        sql`WITH ordered AS MATERIALIZED (
              SELECT tk
              FROM unnest(${textArrayParam(initial)}) WITH ORDINALITY AS u(tk, ord)
              ORDER BY ord
            )
            SELECT pg_advisory_xact_lock(hashtextextended('shipment-tracking-key:' || tk, 0))
            FROM ordered`,
      );

      const after = await loadShipmentTrackingClosure(db, initial);
      const initialSet = new Set(initial);
      const missing = after.filter((key) => !initialSet.has(key));
      if (missing.length > 0) {
        throw new ShipmentLockSetChangedError(
          "Shipment tracking lock set expanded while waiting",
          missing,
        );
      }

      await q.execute(
        sql`SELECT set_config('cubby.ship_lock_mode', 'per_key', true),
                   set_config('cubby.ship_locked_keys', ${initial.join("\n")}, true)`,
      );
      return;
    }
  }
  await acquireMoneyLock(q);
  await q.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended('shipment-evidence-intake', 0)),
               set_config('cubby.ship_lock_mode', 'exclusive', true)`,
  );
}

export async function carrierReference(
  db: Database,
  code: ShipmentEvidence["carrierId"],
  name: string | null,
) {
  const identity = code ? await resolveEntityIdentity(db, code) : null;
  const carrierCode =
    identity?.state === "redirected" &&
    identity.kind === "vendor" &&
    !identity.canonicalDeletedAt
      ? parseShortcodeFor("vendor", identity.canonicalShortcode)
      : (code ?? (await resolveCarrierName(db, name))?.code ?? null);
  if (code && carrierCode && name?.trim()) {
    const [claimed] = await getDb(db)
      .select({ name: vendor.name, aliases: vendor.aliases })
      .from(vendor)
      .where(and(eq(vendor.shortcode, carrierCode), notDeleted(vendor)))
      .for("share");
    const literal = name.trim().toLowerCase();
    const family = carrierFamilyName(literal);
    // A service label ("FedEx SmartPost") agrees with its carrier family's Vendor.
    if (
      claimed &&
      ![claimed.name, ...claimed.aliases].some(
        (alias) =>
          alias.trim().toLowerCase() === literal ||
          (family !== null && carrierFamilyName(alias) === family),
      )
    )
      return constraintViolation(
        `Carrier reference ${carrierCode} is ${claimed.name}, but carrierName "${name.trim()}" names another carrier. Pass carrierId null to resolve the carrier from its printed name, or verify the Vendor identity or its alias.`,
      );
  }
  return {
    code: carrierCode,
    id: carrierCode
      ? await withTransaction(db, (tx) => resolveProductBrand(tx, carrierCode))
      : null,
  };
}

export async function purchaseReference(
  db: Database,
  code: RecordShipmentEvidenceInput["purchaseId"],
) {
  if (!code) return null;
  const id = await resolveOrThrow(db, "purchase", code);
  const [row] = await getDb(db)
    .select({ id: purchase.id })
    .from(purchase)
    .where(and(eq(purchase.id, id), notDeleted(purchase)))
    .for("share")
    .limit(1);
  if (!row)
    return constraintViolation(
      "The Purchase changed during shipment intake; read it again.",
    );
  return row.id;
}

// Ownership is checked on the Purchase's effective owner (purchaserOverrideId
// falling back to purchasing VendorAccount), never inferred from who paid.
async function purchaseSourceOwner(db: Database, id: PurchaseId) {
  const [row] = await getDb(db)
    .select({
      purchaserOverrideId: purchase.purchaserOverrideId,
      accountPartyId: vendorAccount.ledgerPartyId,
    })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(and(eq(purchase.id, id), notDeleted(purchase)))
    .for("share", { of: purchase });
  return row;
}

export async function assertPurchaseSourceOwner(
  db: Database,
  id: PurchaseId | null,
  ownerId: string | null,
) {
  if (!id || !ownerId) return;
  const row = await purchaseSourceOwner(db, id);
  if (!row)
    return constraintViolation("The Shipment's Purchase is no longer live.");
  if (
    !purchaseOwnerMatchesParty({
      purchaserOverrideId: row.purchaserOverrideId,
      accountPartyId: row.accountPartyId,
      partyId: ownerId,
    })
  )
    constraintViolation(
      "The shipment Email and Purchase belong to different members.",
    );
}

async function shipmentSourceOwners(db: Database, shipmentId: string) {
  const sources = await getDb(db)
    .select({
      ownerId: sql<
        string | null
      >`coalesce(${email.ledgerPartyId}, ${shopOrder.ledgerPartyId})`,
    })
    .from(shipmentObservation)
    .innerJoin(
      shipmentSourceCapture,
      eq(shipmentSourceCapture.id, shipmentObservation.sourceCaptureId),
    )
    .leftJoin(email, eq(email.id, shipmentSourceCapture.emailId))
    .leftJoin(shopOrder, eq(shopOrder.id, shipmentSourceCapture.shopOrderId))
    .where(
      eq(shipmentObservation.shipmentId, parseEntityId("shipment", shipmentId)),
    );
  return [
    ...new Set(
      sources.flatMap((source) => (source.ownerId ? [source.ownerId] : [])),
    ),
  ];
}

/** Interactive decisions still respect merchant and checkout account ownership. */
export async function assertMemberShipmentAssociation(
  db: Database,
  row: ShipmentRow,
  purchaseId: PurchaseId | null,
) {
  if (!purchaseId) return;
  for (const source of await shipmentPurchaseSources(db, row)) {
    if (
      source.carrierOnly &&
      (row.purpose === "incoming" || row.purpose === "unknown")
    )
      continue;
    await assertPurchaseSourceOwner(db, purchaseId, source.ownerId);
  }
}

export async function assertShipmentAssociation(
  db: Database,
  shipmentId: string,
  purchaseId: PurchaseId | null,
) {
  if (!purchaseId) return;
  for (const ownerId of await shipmentSourceOwners(db, shipmentId))
    await assertPurchaseSourceOwner(db, purchaseId, ownerId);
}

/**
 * Days a carrier's wall-clock (`local`) or day-only (`date`) event may run
 * ahead of the household's own day: carriers print their local time without
 * an offset, so a scan east of the household can land on a later day.
 */
const WALL_CLOCK_FUTURE_DAYS = 2;

/**
 * A forecast names a future moment; every completed event must be in the
 * past. An `instant` is checked to the millisecond, a `local` or `date` event
 * by its day against two days past the household's today.
 */
function assertObservedTimesPast(
  input: Pick<ShipmentWriterInput, "shipments">,
  now: Date = new Date(),
) {
  const latestDay = shiftPlainDate(
    householdLocalDate(now),
    WALL_CLOCK_FUTURE_DAYS,
  );
  for (const packet of input.shipments)
    for (const observation of packet.observations) {
      if (observation.timeBasis === "estimate") continue;
      const time = observation.time;
      if (time.kind === "instant")
        assertNotFuture("observation.time", time.value, now);
      else if (
        (time.kind === "local" || time.kind === "date") &&
        time.value.slice(0, 10) > latestDay
      )
        constraintViolation(
          `observation.time ${time.value} is after ${latestDay}; only an estimate may name a future day.`,
        );
    }
}

/**
 * A tracking API pull is the household's own carrier evidence, not a Run's
 * write. One delivery on one provider account names its capture, and the
 * content checksum makes an unchanged re-poll repeat rather than insert.
 */
async function carrierApiCaptureKey(
  source: Extract<ShipmentWriterInput["source"], { kind: "carrier_api" }>,
  actor: ActorContext,
) {
  if (actor.runId)
    return constraintViolation(
      "Tracking API evidence is recorded by its provider sync, not a Run.",
    );
  assertNotFuture("capturedAt", source.capturedAt);
  return {
    sourceKey: `carrier_api:${source.provider}:${source.externalAccountKey}:${source.carrierCode}:${source.trackingNumber}`,
    checksum: await sha256Hex(source.content),
  };
}

type PreparedCapture = {
  extractedEvidence: ExtractedCaptureEvidence;
  contentObjectKey: string;
};

/**
 * Email capture content extracted and uploaded before the money lock, bound
 * to `(sourceKey, checksum, originalContentKey)`. Binding to `OrderMail`'s
 * `contentObjectKey` prevents a disposed Email body (whose key becomes null
 * without changing `rawChecksum`) from ever resurrecting pre-disposal content.
 * A miss (another isolate, an eviction, or disposal) falls back to the in-lock
 * path.
 */
const PREPARED_CAPTURE_LIMIT = 16;
const preparedCaptures = new Map<string, PreparedCapture>();
const capturePreparationKey = (
  sourceKey: string,
  checksum: string,
  originalContentKey: string,
) => `${sourceKey}\n${checksum}\n${originalContentKey}`;

async function captureExists(
  db: Database,
  sourceKey: string,
  checksum: string,
) {
  const [existing] = await getDb(db)
    .select({ id: shipmentSourceCapture.id })
    .from(shipmentSourceCapture)
    .where(
      and(
        eq(shipmentSourceCapture.sourceKey, sourceKey),
        eq(shipmentSourceCapture.checksum, checksum),
      ),
    )
    .limit(1);
  return existing !== undefined;
}

/**
 * Before a writer takes `cubby:money`: read a new Email capture's original,
 * extract its evidence and upload it to R2 without any lock, so the locked
 * write only inserts the row. Best effort and unlocked: it proves nothing, and
 * {@link retainSourceCapture} re-checks ownership, checksum and existence
 * inside the transaction. Other sources carry their content inline.
 */
export async function prepareSourceCapture(
  db: Database,
  source: ShipmentWriterInput["source"],
  actor: ActorContext,
): Promise<void> {
  if (source.kind !== "email") return;
  const emailId = await resolveOrThrow(db, "email", source.emailId);
  const sourceKey = `email:${emailId}`;
  const [message] = await getDb(db)
    .select({
      orderMailId: email.orderMailId,
      keyed: sql<boolean>`${email.orderKeys} IS NOT NULL AND ${email.mailKeysChecksum} IS NOT DISTINCT FROM ${email.checksum}`,
    })
    .from(email)
    .where(and(eq(email.id, emailId), notDeleted(email)))
    .limit(1);
  if (!message?.orderMailId) return;
  const parties = await getDb(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.userId, actor.userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    );
  if (!parties.length) return;
  const [identity] = await readRetainedMailIdentity(db, {
    ledgerPartyIds: parties.map((row) => row.id),
    orderMailIds: [message.orderMailId],
  });
  if (
    !identity ||
    identity.rawChecksum !== source.checksum ||
    identity.contentObjectKey === null
  )
    return;
  const key = capturePreparationKey(
    sourceKey,
    source.checksum,
    identity.contentObjectKey,
  );
  const captured =
    preparedCaptures.has(key) ||
    (await captureExists(db, sourceKey, source.checksum));
  if (captured && message.keyed) return;
  const [original] = await readRetainedMail(db, {
    ledgerPartyIds: parties.map((row) => row.id),
    orderMailIds: [message.orderMailId],
  });
  if (
    !original ||
    original.rawChecksum !== source.checksum ||
    original.contentObjectKey !== identity.contentObjectKey
  )
    return;
  // Unkeyed Emails are keyed (and stored) here, as a claim would, so the
  // locked packet linker reads the stored keys instead of the original.
  if (!message.keyed) await readEmailMailKeys(db, original);
  if (captured) return;
  const prepared = {
    extractedEvidence: extractEmailCaptureEvidence(original.content),
    contentObjectKey: await putShipmentCaptureContent(original.content),
  };
  preparedCaptures.delete(key);
  preparedCaptures.set(key, prepared);
  for (const oldest of preparedCaptures.keys()) {
    if (preparedCaptures.size <= PREPARED_CAPTURE_LIMIT) break;
    preparedCaptures.delete(oldest);
  }
}

/** Test seam: forget prepared captures. */
export function clearPreparedSourceCaptures() {
  preparedCaptures.clear();
}

async function insertOrLoadSourceCapture(
  db: Database,
  input: {
    sourceKey: string;
    checksum: string;
    source: ShipmentWriterInput["source"];
    /** Loads the retained original; called only to create a new capture. */
    originalContent: (() => Promise<RetainedMail["content"]>) | null;
    /** Locked `OrderMail.contentObjectKey`; null when the body was disposed. */
    originalContentKey: string | null;
    emailId: EmailId | null;
    shopOrderId: ShopOrderId | null;
    actorUserId: string;
  },
) {
  const [existing] = await getDb(db)
    .select()
    .from(shipmentSourceCapture)
    .where(
      and(
        eq(shipmentSourceCapture.sourceKey, input.sourceKey),
        eq(shipmentSourceCapture.checksum, input.checksum),
      ),
    );
  if (existing) return existing;

  let extractedEvidence = null;
  let contentObjectKey: string | null = null;
  if (input.originalContent) {
    // Prepared outside the lock (`prepareSourceCapture`), revalidated against
    // the locked `contentObjectKey` so disposed bodies never use cached data.
    const prepared =
      input.originalContentKey !== null
        ? preparedCaptures.get(
            capturePreparationKey(
              input.sourceKey,
              input.checksum,
              input.originalContentKey,
            ),
          )
        : undefined;
    if (prepared) ({ extractedEvidence, contentObjectKey } = prepared);
    else {
      const content = await input.originalContent();
      extractedEvidence = extractEmailCaptureEvidence(content);
      contentObjectKey = await putShipmentCaptureContent(content);
    }
  }
  const searchText = buildCaptureSearchText(
    {
      content: "content" in input.source ? input.source.content : null,
      url: "url" in input.source ? input.source.url : null,
    },
    extractedEvidence,
  );
  await getDb(db)
    .insert(shipmentSourceCapture)
    .values({
      sourceKey: input.sourceKey,
      checksum: input.checksum,
      source: input.source,
      originalContent: null,
      contentObjectKey,
      extractedEvidence,
      searchText,
      emailId: input.emailId,
      shopOrderId: input.shopOrderId,
      actorUserId: input.actorUserId,
    })
    .onConflictDoNothing({
      target: [shipmentSourceCapture.sourceKey, shipmentSourceCapture.checksum],
    });
  const [capture] = await getDb(db)
    .select()
    .from(shipmentSourceCapture)
    .where(
      and(
        eq(shipmentSourceCapture.sourceKey, input.sourceKey),
        eq(shipmentSourceCapture.checksum, input.checksum),
      ),
    );
  if (!capture) throw new Error("Shipment source capture was not retained.");
  return capture;
}

/** Retain the verified source capture and return its owner and notification date facts. */
export async function retainSourceCapture(
  db: Database,
  input: ShipmentWriterInput,
  actor: ActorContext,
  authority?: "discovery",
) {
  assertObservedTimesPast(input);
  const source = input.source;
  let emailId: EmailId | null = null;
  let shopOrderId: ShopOrderId | null = null;
  let ownerId: string | null = null;
  let sourceKey: string;
  let checksum: string;
  let originalContent: (() => Promise<RetainedMail["content"]>) | null = null;
  let originalContentKey: string | null = null;
  let notificationDate: string | null = null;
  if (source.kind === "email") {
    emailId = await resolveOrThrow(db, "email", source.emailId);
    const [message] = await getDb(db)
      .select()
      .from(email)
      .where(and(eq(email.id, emailId), notDeleted(email)))
      .for("share");
    if (!message?.orderMailId)
      return constraintViolation(
        "Shipment Email requires a retained original.",
      );
    const parties = await getDb(db)
      .select({ id: ledgerParty.id })
      .from(ledgerParty)
      .where(
        and(
          eq(ledgerParty.userId, actor.userId),
          eq(ledgerParty.kind, "member"),
          notDeleted(ledgerParty),
        ),
      );
    // Identity only: the original's content is an R2 read, needed just to
    // create a capture that was not prepared before the lock.
    const [original] = await readRetainedMailIdentity(
      db,
      {
        ledgerPartyIds: parties.map((row) => row.id),
        orderMailIds: [message.orderMailId],
      },
      "share",
    );
    if (!original || original.rawChecksum !== source.checksum)
      return constraintViolation(
        "Shipment Email is foreign, missing or changed; read its original again.",
      );
    await assertMailSourceIdentityReady(getDb(db), original);
    if (actor.runId) {
      const scope = await loadImportScope(db, actor.runId, actor);
      if (
        scope.ledgerPartyId !== original.ledgerPartyId ||
        scope.status !== "running"
      )
        return constraintViolation(
          "The active import Run does not own this Email or is not running.",
        );
      const mailSources = runPurposePolicy(scope.purpose).mailSources;
      if (mailSources === "admitted")
        await assertMailRunMembership(getDb(db), actor.runId, original.id);
      else if (mailSources !== "owner") {
        if (
          authority !== "discovery" ||
          scope.purpose !== "mail_discovery" ||
          (await gmailExecutionPolicy(db, actor.runId, original)) !== "import"
        )
          return constraintViolation(
            "This Run cannot record shipment evidence.",
          );
      }
    }
    ownerId = original.ledgerPartyId;
    originalContentKey = original.contentObjectKey;
    originalContent = async () => {
      const [retained] = await readRetainedMail(db, {
        ledgerPartyIds: [original.ledgerPartyId],
        orderMailIds: [original.id],
      });
      if (!retained)
        throw new Error("Shipment Email original was not retained.");
      return retained.content;
    };
    notificationDate = message.receivedAt
      ? householdLocalDate(message.receivedAt)
      : null;
    sourceKey = `email:${emailId}`;
    checksum = source.checksum;
  } else if (source.kind === "shop_order") {
    if (
      !actor.runId ||
      !ORDER_SOURCE_DESCRIPTORS.shop_order.shipmentTrust.allowsRunCapture
    )
      return constraintViolation(
        "Shop shipment evidence requires its active Shop sync Run.",
      );
    const [row] = await getDb(db)
      .select({
        id: shopOrder.id,
        owner: shopOrder.ledgerPartyId,
        trackingOnly: shopTrackingOnlySql(sql`"ShopOrder"`),
        payload: shopOrder.rawPayload,
        capturedAt: shopOrder.lastSyncedAt,
        purchaseCode: purchase.shortcode,
      })
      .from(shopOrder)
      .innerJoin(
        run,
        and(
          eq(run.id, actor.runId),
          eq(run.actorUserId, actor.userId),
          eq(run.ledgerPartyId, shopOrder.ledgerPartyId),
          eq(run.purpose, "shop_sync"),
          eq(run.status, "running"),
          notDeleted(run),
          isNull(run.retiredAt),
        ),
      )
      .leftJoin(
        purchase,
        and(eq(shopOrder.linkedPurchaseId, purchase.id), notDeleted(purchase)),
      )
      .where(
        and(eq(shopOrder.shortcode, source.shopOrderId), notDeleted(shopOrder)),
      )
      .for("share", { of: [shopOrder, run] });
    if (!row)
      return constraintViolation(
        "This Shop sync Run does not own the order or is no longer running.",
      );
    const payload = z.record(z.string(), z.json()).parse(row.payload);
    const expected = shopShipmentCaptures(
      payload,
      row.capturedAt,
      source.shopOrderId,
    );
    const submitted = canonical({ source, shipments: input.shipments });
    if (
      input.purchaseId !== row.purchaseCode ||
      !expected.some((packet) => canonical(packet) === submitted)
    )
      return constraintViolation(
        "Shop shipment evidence must match the retained Shop order snapshot.",
      );
    assertNotFuture("capturedAt", source.capturedAt);
    shopOrderId = row.id;
    ownerId = row.trackingOnly ? null : row.owner;
    sourceKey = `shop_order:${source.shopOrderId}`;
    checksum = await canonicalDigest({
      number: source.trackingNumber,
      carrier: source.carrierName,
      content: source.content,
    });
  } else if (source.kind === "carrier_api") {
    ({ sourceKey, checksum } = await carrierApiCaptureKey(source, actor));
  } else {
    if (actor.runId)
      return constraintViolation(
        "Unattended mail processing cannot submit interactive shipment captures.",
      );
    assertNotFuture("capturedAt", source.capturedAt);
    const sms =
      source.kind === "sms_export" || source.kind === "sms_message"
        ? source
        : null;
    if (sms && sms.sentAt.kind === "instant")
      assertNotFuture("sentAt", sms.sentAt.value);
    sourceKey =
      source.kind === "tracking_page"
        ? `tracking_page:${actor.userId}:${source.url}:${source.externalKey}`
        : `${source.kind}:${actor.userId}:${source.externalKey}`;
    checksum = await sha256Hex(
      sms
        ? canonical({
            sender: sms.sender,
            sentAt: sms.sentAt,
            content: sms.content,
          })
        : source.content,
    );
    if (sms) {
      notificationDate =
        sms.sentAt.kind === "instant"
          ? householdLocalDate(new Date(sms.sentAt.value))
          : sms.sentAt.kind === "date" || sms.sentAt.kind === "local"
            ? sms.sentAt.value.slice(0, 10)
            : null;
      const prior = await getDb(db)
        .select({ checksum: shipmentSourceCapture.checksum })
        .from(shipmentSourceCapture)
        .where(eq(shipmentSourceCapture.sourceKey, sourceKey))
        .limit(1);
      if (prior[0] && prior[0].checksum !== checksum)
        return constraintViolation(
          source.kind === "sms_export"
            ? "The exported SMS source changed; review its original instead of replacing it."
            : "The SMS message source changed; review its original instead of replacing it.",
        );
    }
  }
  const capture = await insertOrLoadSourceCapture(db, {
    sourceKey,
    checksum,
    source,
    originalContent,
    originalContentKey,
    emailId,
    shopOrderId,
    actorUserId: actor.userId,
  });
  if (capture.source.kind === "shop_order") {
    // A replay of an undated snapshot retains the day Cubby first received it.
    notificationDate = householdLocalDate(new Date(capture.source.capturedAt));
    for (const packet of input.shipments)
      for (const observation of packet.observations)
        if (observation.timeBasis === "notification_received")
          observation.time = { kind: "date", value: notificationDate };
  }
  for (const packet of input.shipments)
    for (const observation of packet.observations)
      if (
        observation.timeBasis === "notification_received" &&
        (source.kind === "tracking_page" ||
          notificationDate === null ||
          observation.time.kind !== "date" ||
          observation.time.value !== notificationDate)
      )
        constraintViolation(
          source.kind === "tracking_page" || notificationDate === null
            ? "This source has no notification date; use timeBasis stated_event with the event's printed date."
            : `Notification fallback must use the source notification's Los Angeles calendar date: time {"kind":"date","value":"${notificationDate}"}.`,
        );
  return { capture, sourceKey, emailId, ownerId, notificationDate };
}

/** Parcels the retained original links that this source key names. The key is extractor
 * text and cannot prove anything alone: counters, labels and order ids can share its
 * spelling. Without a retained link (tracking pages, SMS) a package stays source-local.
 */
function retainedPackages(
  capture: Parameters<typeof carrierCaptureEvidence>[0],
  packageKey: string,
) {
  const tokens = packageKey.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  const packages = new Map<
    string,
    NonNullable<ReturnType<typeof vendorPackageLink>>
  >();
  for (const { href } of carrierCaptureEvidence(capture).links) {
    const linked = vendorPackageLink(href);
    if (!linked) continue;
    const at = tokens.indexOf(linked.shipmentId.toLowerCase());
    // Index follows the shipment id, with or without one label: `id=X:index=0`.
    if (
      at >= 0 &&
      (tokens[at + 1] === linked.index || tokens[at + 2] === linked.index)
    )
      packages.set(canonical(linked), linked);
  }
  return packages;
}

/** The item list a notice states for its only parcel of this shipment, or null. Equal
 * lists never identify a parcel: two boxes can hold identical lists, and a source can
 * repeat its order's items. Amazon can also renumber one parcel between its notices, so
 * they only hold a packet for review rather than guess either way. A single line or a
 * grouped notice is too weak to raise that review.
 */
function retainedParcelItems(
  capture: Parameters<typeof carrierCaptureEvidence>[0],
  parcel: { order: string; shipmentId: string },
) {
  const { links, texts } = carrierCaptureEvidence(capture);
  const indexes = new Set(
    links.flatMap(({ href }) => {
      const linked = vendorPackageLink(href);
      return linked?.order === parcel.order &&
        linked.shipmentId === parcel.shipmentId
        ? [linked.index]
        : [];
    }),
  );
  if (indexes.size !== 1) return null;
  for (const text of texts) {
    const lines = [
      ...text.matchAll(
        /^[ \t]*\* +(.+?)[ \t]*$\s*^[ \t]*Quantity: *(\d+)[ \t]*$/gmu,
      ),
    ].map(([, name, quantity]) => ({
      name: name?.toLowerCase(),
      quantity,
    }));
    if (new Set(lines.map(({ name }) => name)).size >= 2)
      return canonical(
        [...lines].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")),
      );
  }
  return null;
}

/**
 * Parcel's exact `amazon:<order>:<shipment>` keys this packet's parcels can
 * claim. Parcel keys a box by order and shipment id alone, so a key counts only
 * when the retained original links exactly one `packageIndex` for that pair:
 * several parcels sharing one shipment id stay distinct Shipments.
 */
function providerPackageKeys(
  capture: Parameters<typeof carrierCaptureEvidence>[0],
  packages: ReadonlyMap<
    string,
    NonNullable<ReturnType<typeof vendorPackageLink>>
  >,
) {
  const indexes = new Map<string, Set<string>>();
  for (const { href } of carrierCaptureEvidence(capture).links) {
    const linked = vendorPackageLink(href);
    if (!linked) continue;
    const key = parcelAmazonPackageKey(linked.order, linked.shipmentId);
    indexes.set(key, (indexes.get(key) ?? new Set()).add(linked.index));
  }
  return new Set(
    [...packages.values()]
      .map(({ order, shipmentId }) => parcelAmazonPackageKey(order, shipmentId))
      .filter((key) => indexes.get(key)?.size === 1)
      .map((key) => key.toLowerCase()),
  );
}

/** The live Shipment another retained source links to the same parcel. Each candidate
 * must fit this packet before it counts: a parcel id reused in a separate period is no
 * rival. None fits: a separate Shipment. Several fit, or any fitting Shipment lists the
 * same items under another parcel number: "ambiguous", never a guess. `providerKeyOnly`
 * consults only Parcel's exact `amazon:<order>:<shipment>` key, for a packet whose own
 * carrier number already settles every other match.
 */
async function retainedPackageShipment(
  db: Database,
  input: {
    capture: typeof shipmentSourceCapture.$inferSelect;
    ownerId: string | null;
    packageKey: string;
    purpose: ShipmentPurpose;
    purchaseId: PurchaseId | null;
    window: IdentityWindow;
    providerKeyOnly?: boolean;
  },
) {
  const packages = retainedPackages(input.capture, input.packageKey);
  if (!packages.size) return undefined;
  const providerKeys = providerPackageKeys(input.capture, packages);
  if (input.providerKeyOnly && !providerKeys.size) return undefined;
  const spelling = sourcePackageSpelling(input.packageKey);
  const packageIds = requestedRows(
    [...packages.values()].map(({ shipmentId }) => ({
      id: shipmentId.toLowerCase(),
    })),
    { id: "text" },
    "requested_package",
  );
  const bound = await getDb(db)
    .select({
      id: shipment.id,
      shortcode: shipment.shortcode,
      purchaseId: shipment.purchaseId,
      purpose: shipment.purpose,
      packageKey: shipmentSourcePackage.packageKey,
      source: shipmentSourceCapture.source,
      originalContent: shipmentSourceCapture.originalContent,
      extractedEvidence: shipmentSourceCapture.extractedEvidence,
    })
    .from(shipmentSourcePackage)
    .innerJoin(shipment, eq(shipment.id, shipmentSourcePackage.shipmentId))
    .innerJoin(
      shipmentSourceCapture,
      eq(shipmentSourceCapture.sourceKey, shipmentSourcePackage.sourceKey),
    )
    .innerJoin(
      sql`LATERAL (SELECT 1 FROM ${packageIds.from} WHERE
        lower(regexp_replace(${shipmentSourcePackage.packageKey}, '[^[:alnum:]]', '', 'g')) = ${spelling}
        OR position(${packageIds.col("id")} in lower(${shipmentSourcePackage.packageKey})) > 0
        LIMIT 1) matched_package`,
      sql`true`,
    )
    .where(
      and(
        notDeleted(shipment),
        ne(shipmentSourcePackage.sourceKey, input.capture.sourceKey),
      ),
    );
  // A tracking API names an Amazon box by Parcel's exact `amazon:<order>:<shipment>`
  // key, with no link to retain: that key alone proves the same parcel.
  const sameParcel = (row: (typeof bound)[number]) =>
    providerKeys.has(row.packageKey.toLowerCase()) ||
    (!input.providerKeyOnly &&
      sourcePackageSpelling(row.packageKey) === spelling &&
      [...retainedPackages(row, row.packageKey).keys()].some((key) =>
        packages.has(key),
      ));
  const listsSameItems = (row: (typeof bound)[number]) =>
    [...packages.values()].some((parcel) => {
      const items = retainedParcelItems(input.capture, parcel);
      return (
        items !== null &&
        [...retainedPackages(row, row.packageKey).values()].some(
          (other) =>
            other.order === parcel.order &&
            other.shipmentId === parcel.shipmentId &&
            retainedParcelItems(row, other) === items,
        )
      );
    });
  const proven = new Map(bound.filter(sameParcel).map((row) => [row.id, row]));
  const reviewCandidates = input.providerKeyOnly
    ? []
    : bound.filter((row) => !proven.has(row.id) && listsSameItems(row));
  const fits = async (candidate: (typeof bound)[number]) => {
    if (
      shipmentPurposesDisagree(input.purpose, candidate.purpose) ||
      (input.purchaseId &&
        candidate.purchaseId &&
        candidate.purchaseId !== input.purchaseId)
    )
      return false;
    const purchaseOwner = candidate.purchaseId
      ? await purchaseSourceOwner(db, candidate.purchaseId)
      : null;
    if (
      (candidate.purchaseId && !purchaseOwner) ||
      (purchaseOwner &&
        input.ownerId &&
        !purchaseOwnerMatchesParty({
          purchaserOverrideId: purchaseOwner.purchaserOverrideId,
          accountPartyId: purchaseOwner.accountPartyId,
          partyId: input.ownerId,
        })) ||
      (await shipmentSourceOwners(db, candidate.id)).some(
        (ownerId) => ownerId !== input.ownerId,
      )
    )
      return false;
    const period = identityWindowSchema.parse(
      (
        await getDb(db).execute(
          sql`SELECT first_day::text AS first, last_day::text AS last FROM ${shipmentIdentityWindowSql(sql`${candidate.id}::uuid`)} w`,
          "objects",
        )
      )[0],
    );
    return Boolean(
      period.first &&
      input.window.first &&
      withinIdentityPeriod([
        input.window.first,
        input.window.last,
        period.first,
        period.last,
      ]),
    );
  };
  for (const candidate of reviewCandidates)
    if (await fits(candidate)) return "ambiguous" as const;
  const fitting = [];
  for (const candidate of proven.values())
    if (await fits(candidate)) fitting.push(candidate);
  const [match, rival] = fitting;
  if (rival) return "ambiguous" as const;
  return match ? canonicalShipment(db, match.shortcode) : undefined;
}

async function loadIdentityCandidates(
  db: Database,
  references: readonly { number: string; carrier: string | null }[],
  observations: readonly ShipmentObservationInput[],
  notificationDate: string | null,
) {
  const dates = await getDb(db).execute(
    sql`SELECT
    min(${shipmentEventDaySql(sql`e`)})::text AS first, max(${shipmentEventDaySql(sql`e`)})::text AS last
    FROM jsonb_array_elements(${JSON.stringify(observations)}::jsonb) e`,
    "objects",
  );
  const observedWindow = identityWindowSchema.parse(dates[0]);
  const window = {
    first: observedWindow.first ?? notificationDate,
    last: observedWindow.last ?? notificationDate,
  };
  const resolvedRefsExpr = sql`(SELECT coalesce(jsonb_agg(jsonb_build_object('trackingNumber', r->>'trackingNumber',
      'carrier', ${shipmentCarrierKeySql(sql`r->>'carrier'`)})), '[]'::jsonb)
     FROM jsonb_array_elements(${JSON.stringify(references.map((ref) => ({ trackingNumber: ref.number, carrier: ref.carrier })))}::jsonb) r)`;
  const result = await getDb(db).execute(
    sql`SELECT id, shortcode, purchase_id,
    first_day::text, last_day::text, carrier_conflict FROM ${shipmentIdentityCandidatesSql(resolvedRefsExpr, sql`${window.first}::date`, sql`${window.last}::date`)} c`,
    "objects",
  );
  return {
    window,
    candidates: z.array(identityCandidateSchema).parse(result),
  };
}

/** Select a retained revision using the same ordering for replay and admission. */
function selectObservationRevision(input: {
  versions: readonly ObservationRow[];
  current: ObservationRow | undefined;
  fingerprint: string;
  literalFingerprint: string;
  observedAt: Date;
  revisesFromSameCapture: boolean;
}) {
  const { current, observedAt } = input;
  const matching = input.versions
    .filter(
      (version) =>
        version.fingerprint === input.fingerprint ||
        (version.event.timeBasis === undefined &&
          version.fingerprint === input.literalFingerprint),
    )
    .sort((a, b) => b.firstSeenAt.getTime() - a.firstSeenAt.getTime());
  const prior =
    matching.find((version) => version.firstSeenAt <= observedAt) ??
    matching.at(-1);
  const restored =
    prior?.supersededById &&
    current &&
    !current.memberReviewed &&
    observedAt >= current.lastSeenAt &&
    observedAt > prior.lastSeenAt;
  const keepCurrent =
    current &&
    (current.memberReviewed ||
      (prior && !restored) ||
      (input.revisesFromSameCapture
        ? current.lastSeenAt > observedAt
        : current.lastSeenAt >= observedAt));
  const canSupersede =
    !current ||
    (!current.memberReviewed &&
      (input.revisesFromSameCapture
        ? current.lastSeenAt <= observedAt
        : current.lastSeenAt < observedAt));
  return { prior, restored, keepCurrent, canSupersede };
}

// Without wording, carrier or place: what must agree for one source to restate an event.
const restatedEvent = (event: ShipmentObservationInput) =>
  canonical({
    kind: event.kind,
    time: event.time,
    forecast: event.timeBasis === "estimate",
    trackingNumber: normalizeTrackingNumber(event.trackingNumber ?? ""),
  });
const eventPlace = (event: ShipmentObservationInput) =>
  event.location?.trim().toLowerCase() ?? null;

/**
 * Occurrence identities for one packet, keeping stored keys and fingerprints. A keyless
 * identity hashes the submitted wording and carrier hints, so re-reading identical source
 * content under a new extraction looks like a new event. Only that same capture can revise
 * an occurrence, and only when exactly one unclaimed occurrence and one unmatched
 * observation restate each other, first apart from carrier hints and then apart from
 * wording. Anything else stays a separate event: same-day occurrences are never guessed.
 */
async function resolveObservationIdentities(
  supported: ReadonlySet<string>,
  observations: readonly ShipmentObservationInput[],
  history: readonly ObservationRow[],
) {
  const occurrences = new Map<string, number>();
  const identified: Array<{
    observation: ShipmentObservationInput;
    fingerprint: string;
    literalFingerprint: string;
    occurrenceKey: string;
    revisesFromSameCapture: boolean;
  }> = [];
  for (const observation of observations) {
    const fingerprint = await canonicalDigest(observation);
    const { timeBasis: _timeBasis, ...literalObservation } = observation;
    const literalFingerprint = await canonicalDigest(literalObservation);
    const ordinal = occurrences.get(literalFingerprint) ?? 0;
    occurrences.set(literalFingerprint, ordinal + 1);
    identified.push({
      observation,
      fingerprint,
      literalFingerprint,
      occurrenceKey: observation.sourceEventKey
        ? `event:${observation.sourceEventKey}`
        : `content:${literalFingerprint}:${ordinal}`,
      // A re-extraction of an unchanged source can enrich an existing estimate
      // at the same observed time without creating a second live occurrence.
      revisesFromSameCapture:
        Boolean(observation.estimateBounds) &&
        history.some(
          (version) =>
            version.occurrenceKey === `event:${observation.sourceEventKey}` &&
            version.event.timeBasis === "estimate" &&
            !version.supersededById &&
            !version.event.estimateBounds,
        ),
    });
  }
  const known = new Set(history.map((version) => version.occurrenceKey));
  const claimed = new Set(
    identified
      .map(({ occurrenceKey }) => occurrenceKey)
      .filter((key) => known.has(key)),
  );
  const sourceVersions = history.filter(
    (version) => version.sourceEventKey === null && !version.memberReviewed,
  );
  const unmatched = () =>
    identified.filter(
      ({ observation, occurrenceKey }) =>
        observation.sourceEventKey === null && !claimed.has(occurrenceKey),
    );
  // An earlier correction already holds this wording under the original occurrence.
  for (const entry of unmatched()) {
    const revised = sourceVersions.find(
      (version) =>
        !claimed.has(version.occurrenceKey) &&
        (version.fingerprint === entry.fingerprint ||
          (version.event.timeBasis === undefined &&
            version.fingerprint === entry.literalFingerprint)),
    );
    if (!revised) continue;
    entry.occurrenceKey = revised.occurrenceKey;
    claimed.add(revised.occurrenceKey);
  }
  if (!sourceVersions.length || !unmatched().length) return identified;
  for (const restated of [
    (event: ShipmentObservationInput) =>
      canonical([restatedEvent(event), eventPlace(event), event.rawStatus]),
    restatedEvent,
  ]) {
    const pending = unmatched();
    for (const entry of pending) {
      const key = restated(entry.observation);
      const open = new Map(
        sourceVersions
          .filter(
            (version) =>
              supported.has(version.id) &&
              !claimed.has(version.occurrenceKey) &&
              restated(version.event) === key,
          )
          .map((version) => [version.occurrenceKey, version.event]),
      );
      const [only, rival] = open.entries();
      if (
        !only ||
        rival ||
        pending.filter(
          (other) =>
            restated(other.observation) === key &&
            !claimed.has(other.occurrenceKey),
        ).length !== 1
      )
        continue;
      const [occurrenceKey, event] = only;
      const [stored, submitted] = [
        eventPlace(event),
        eventPlace(entry.observation),
      ];
      if (stored && submitted && stored !== submitted) continue;
      entry.occurrenceKey = occurrenceKey;
      entry.revisesFromSameCapture = true;
      claimed.add(occurrenceKey);
    }
  }
  return identified;
}

function evaluateCarrierCorrection(input: {
  row: Pick<ShipmentRow, "id" | "carrierId" | "trackingNumber"> | undefined;
  carrierId: ShipmentRow["carrierId"];
  number: string | null;
  sourceBindingAmbiguous: boolean;
  explicitConflict: boolean;
  historyTruncated: boolean;
  historyConflict: boolean;
  supported: boolean;
  candidates: readonly Pick<IdentityCandidate, "id" | "carrier_conflict">[];
  /** A carrier assignment on the Shipment is in force: its carrier is settled. */
  carrierRuled: boolean;
}) {
  const { row, number } = input;
  const bindingIssue = input.sourceBindingAmbiguous
    ? SOURCE_BINDING_AMBIGUITY_INPUT
    : null;
  // A ruled carrier answers every carrier-claim disagreement; the Shipment
  // reconciler applies it, so this pass neither raises nor corrects one.
  if (row && input.carrierRuled)
    return {
      carrierIssue: bindingIssue,
      correctingCarrier: false,
      carrierConflict: false,
    };
  let carrierIssue: string | null =
    bindingIssue ??
    (input.explicitConflict
      ? "Explicit package-specific carrier claims conflict; retain them for handoff review."
      : null);
  if (input.historyTruncated)
    carrierIssue =
      "Carrier evidence exceeds the bounded history scan; review before correction.";
  else if (input.historyConflict)
    carrierIssue =
      "Conflicting explicit carrier evidence may describe a handoff; review before association or correction.";
  let correctingCarrier = false;
  if (
    row &&
    input.carrierId &&
    row.carrierId &&
    row.carrierId !== input.carrierId &&
    (!row.trackingNumber ||
      trackingIdentityNumber(row.trackingNumber) ===
        trackingIdentityNumber(number ?? ""))
  ) {
    if (input.supported) correctingCarrier = !carrierIssue;
    else
      carrierIssue ??=
        "Carrier claims disagree; inspect the retained source before replacing the stored carrier.";
  }
  if (
    row &&
    input.candidates.some(
      (candidate) => candidate.id === row.id && candidate.carrier_conflict,
    ) &&
    !correctingCarrier
  )
    carrierIssue ??=
      "Nearby tracking evidence has conflicting carrier identity; review before association.";
  return {
    carrierIssue,
    correctingCarrier,
    carrierConflict: carrierIssue !== null && carrierIssue !== bindingIssue,
  };
}

/** Whether a carrier assignment (set or none) on the Shipment is in force. */
async function carrierRuled(db: Database, shipmentId: string) {
  const [newest] = z.array(z.object({ kind: z.string() })).parse(
    await getDb(db).execute(
      sql`SELECT d.kind FROM "DecisionCurrentState" d
          WHERE d.channel = ${"assignment"} AND d.subject = ${`shipment:${shipmentId}`}
            AND d.slot = ${CARRIER_FIELD}`,
      "objects",
    ),
  );
  return !!newest && newest.kind !== "release";
}

/**
 * Retired under ADR 0036: `ScopeState` / `WorkItem` shipment packet gaps are
 * no longer projected.
 */
async function retireCarrierConflicts(_db: Database, _shipmentId: string) {
  return;
}

function evaluatePacketAdmission(input: {
  row: ShipmentRow | undefined;
  identity: { window: IdentityWindow; candidates: IdentityCandidate[] };
  references: readonly { number: string; carrier: string | null }[];
  distinctPackageEvidence: ShipmentEvidence["distinctPackageEvidence"];
  purchaseId: ShipmentRow["purchaseId"];
  existingDates: IdentityWindow | null;
  carrierIssue: string | null;
  retainedPackageAmbiguous: boolean;
  correctingCarrier: boolean;
  projectedCollision: boolean;
}) {
  const {
    row,
    identity,
    references,
    distinctPackageEvidence,
    purchaseId,
    existingDates,
    carrierIssue,
    retainedPackageAmbiguous,
    correctingCarrier,
    projectedCollision,
  } = input;
  const possible = identity.candidates.filter(
    (candidate) =>
      candidate.id !== row?.id && (!row || !candidate.carrier_conflict),
  );
  const candidate = !row && possible.length === 1 ? possible[0] : undefined;
  let ambiguity: string | null =
    carrierIssue ??
    (retainedPackageAmbiguous
      ? "Retained sources cannot prove which nearby Shipment is this linked parcel; review them before associating it."
      : null);
  if (
    !row &&
    possible.length > 0 &&
    references.length &&
    distinctPackageEvidence
  )
    ambiguity =
      "A separate-package claim under a tracking reference requires member review; the source is retained without creating another Shipment.";
  else if (
    references.length &&
    (!identity.window.first ||
      !withinIdentityPeriod([identity.window.first, identity.window.last]))
  )
    ambiguity =
      "Tracking identity needs non-estimated source-event dates within one 60-day period.";
  else if (
    references.length &&
    existingDates &&
    (!existingDates.first ||
      !withinIdentityPeriod([
        identity.window.first,
        identity.window.last,
        existingDates.first,
        existingDates.last,
      ]))
  )
    ambiguity =
      "The proposed evidence spans separate shipping periods; review its source-package association.";
  else if (possible.length > (row ? 0 : 1))
    ambiguity =
      "Multiple nearby Shipments share this tracking reference; review and merge the retained evidence.";
  else if (
    candidate &&
    (candidate.carrier_conflict ||
      !candidate.first_day ||
      !withinIdentityPeriod([
        identity.window.first,
        identity.window.last,
        candidate.first_day,
        candidate.last_day,
      ]) ||
      (purchaseId &&
        candidate.purchase_id &&
        candidate.purchase_id !== purchaseId))
  )
    ambiguity =
      "Nearby tracking evidence has conflicting carrier, Purchase, or shipping-period identity; review it before association.";
  if (correctingCarrier && (possible.length || projectedCollision))
    ambiguity =
      "Carrier correction collides with another Shipment identity; review without automatic merging.";
  return { candidate, ambiguity };
}

async function projectCarrierReferences(
  db: Database,
  input: {
    row: ShipmentRow;
    carrier: Awaited<ReturnType<typeof carrierReference>>;
    number: string | null;
    carrierName: string | null;
    extraTrackingNumbers: ShipmentRow["extraTrackingNumbers"];
    correctingCarrier: boolean;
  },
) {
  const { row, carrier, number, extraTrackingNumbers, correctingCarrier } =
    input;
  const [previousCarrier] =
    correctingCarrier && row.carrierId
      ? await getDb(db)
          .select({ shortcode: vendor.shortcode })
          .from(vendor)
          .where(eq(vendor.id, row.carrierId))
      : [];
  const refs = [
    ...row.extraTrackingNumbers.filter(
      (ref) =>
        !correctingCarrier ||
        !(
          ref.carrierId === previousCarrier?.shortcode &&
          trackingIdentityNumber(ref.trackingNumber) ===
            trackingIdentityNumber(number ?? "")
        ),
    ),
    ...extraTrackingNumbers,
  ];
  const adoptedCarrier = correctingCarrier
    ? carrier.id
    : !row.trackingNumber
      ? (carrier.id ?? row.carrierId)
      : (row.carrierId ??
        (trackingIdentityNumber(row.trackingNumber) ===
        trackingIdentityNumber(number ?? "")
          ? carrier.id
          : null));
  if (
    number &&
    row.trackingNumber &&
    (trackingIdentityNumber(row.trackingNumber) !==
      trackingIdentityNumber(number) ||
      (adoptedCarrier && carrier.id && adoptedCarrier !== carrier.id))
  )
    refs.push({
      carrierId: carrier.code,
      carrierName: input.carrierName,
      trackingNumber: number,
    });
  const trackingNumber = row.trackingNumber ?? number;
  return {
    carrierId: adoptedCarrier,
    trackingNumber,
    extraTrackingNumbers: await deduplicateShipmentTrackingReferences(db, {
      trackingNumber,
      carrierId: adoptedCarrier,
      extraTrackingNumbers: refs,
    }),
  };
}

async function resolveSourceBinding(
  db: Database,
  sourceKey: string,
  packageKey: string,
  sourceShipmentKey: string | null,
  number: string | null,
) {
  const database = getDb(db);
  const sourcePackages = await database
    .select()
    .from(shipmentSourcePackage)
    .where(eq(shipmentSourcePackage.sourceKey, sourceKey));
  const respelled = sourcePackages.filter(
    (known) =>
      sourcePackageSpelling(known.packageKey) ===
      sourcePackageSpelling(packageKey),
  );
  let binding: SourcePackageRow | undefined =
    sourcePackages.find((known) => known.packageKey === packageKey) ??
    (respelled.length === 1 ? respelled[0] : undefined);
  let ambiguous = !binding && respelled.length > 1;
  if (!binding && !sourceShipmentKey && number) {
    const prior = await database
      .select({ binding: shipmentSourcePackage })
      .from(shipmentSourcePackage)
      .innerJoin(
        shipmentObservation,
        eq(shipmentObservation.sourcePackageId, shipmentSourcePackage.id),
      )
      .where(
        and(
          eq(shipmentSourcePackage.sourceKey, sourceKey),
          sql`${shipmentTrackingKeySql(sql`${shipmentObservation.event}->>'trackingNumber'`)} = ${shipmentTrackingKeySql(sql`${number}`)}`,
        ),
      );
    const packets = await database
      .select({ binding: shipmentSourcePackage })
      .from(shipmentSourcePackage)
      .innerJoin(shipment, eq(shipment.id, shipmentSourcePackage.shipmentId))
      .where(
        and(
          eq(shipmentSourcePackage.sourceKey, sourceKey),
          sql`(${shipmentTrackingKeySql(shipment.trackingNumber)} = ${shipmentTrackingKeySql(sql`${number}`)} OR EXISTS (SELECT 1 FROM jsonb_array_elements(${shipment.extraTrackingNumbers}) ref WHERE ${shipmentTrackingKeySql(sql`ref->>'trackingNumber'`)} = ${shipmentTrackingKeySql(sql`${number}`)}))`,
        ),
      );
    const unique = [
      ...new Map(
        [...prior, ...packets].map(({ binding: row }) => [row.id, row]),
      ).values(),
    ];
    binding = unique.length === 1 ? unique[0] : undefined;
    ambiguous ||= unique.length > 1;
  }
  return { sourcePackages, binding, ambiguous };
}

export type PacketState = {
  insertedEvidence: Map<ShipmentRow["id"], string[]>;
  shipmentIds: ShortcodeFor<"shipment">[];
  unresolvedPackages: { sourceShipmentKey: string | null; reason: string }[];
  insertedObservations: number;
  repeatedObservations: number;
};

export type PacketContext = {
  input: ShipmentWriterInput;
  actor: ActorContext;
  capture: typeof shipmentSourceCapture.$inferSelect;
  sourceKey: string;
  ownerId: string | null;
  notificationDate: string | null;
  purchaseId: PurchaseId | null;
  observedAt: Date;
  sourceEvidence: ReturnType<typeof carrierCaptureEvidence>;
  deliveryCodes: ReturnType<typeof deliveryFieldCodes>;
  submitted: SubmittedPacket;
};

async function resolveExtraTrackingNumbers(
  tdb: Database,
  input: {
    packet: SubmittedPacket;
    suggestion: Awaited<ReturnType<typeof assessCarrierPacket>>;
    row: ShipmentRow | undefined;
    bound: boolean;
    boundCarrier: { code: string; name: string } | undefined;
  },
): Promise<ShipmentRow["extraTrackingNumbers"]> {
  const { packet, suggestion, row, bound, boundCarrier } = input;
  const extraTrackingNumbers: ShipmentRow["extraTrackingNumbers"] = [];
  for (const extra of packet.extraTrackingNumbers) {
    const extraNumber = normalizeTrackingNumber(extra.trackingNumber);
    const supported = suggestion.forReference(extraNumber).carrier;
    const retained =
      bound && row
        ? [
            ...(row.trackingNumber &&
            trackingIdentityNumber(row.trackingNumber) ===
              trackingIdentityNumber(extraNumber) &&
            boundCarrier
              ? [
                  {
                    carrierId: parseShortcodeFor("vendor", boundCarrier.code),
                    carrierName: boundCarrier.name,
                  },
                ]
              : []),
            ...row.extraTrackingNumbers.filter(
              (ref) =>
                trackingIdentityNumber(ref.trackingNumber) ===
                  trackingIdentityNumber(extraNumber) && ref.carrierId,
            ),
          ]
        : [];
    const known = [...new Set(retained.map((ref) => ref.carrierId))];
    const intermediary = packet.carrierClaims?.some(
      (claim) =>
        claim.role === "intermediary" &&
        normalizeTrackingNumber(claim.trackingNumber) === extraNumber,
    );
    const carrierCode = supported
      ? (await carrierReference(tdb, supported.code, null)).code
      : retained.length
        ? known.length === 1
          ? (known[0] ?? null)
          : null
        : intermediary
          ? null
          : (await carrierReference(tdb, extra.carrierId, extra.carrierName))
              .code;
    extraTrackingNumbers.push({
      carrierId: carrierCode,
      carrierName:
        supported?.name ?? retained[0]?.carrierName ?? extra.carrierName,
      trackingNumber: extraNumber,
    });
  }
  return extraTrackingNumbers;
}

async function prepareShipmentPacket(
  tdb: Database,
  context: PacketContext,
  state: PacketState,
) {
  const {
    capture,
    sourceKey,
    purchaseId,
    observedAt,
    sourceEvidence,
    deliveryCodes,
    submitted,
  } = context;
  const database = getDb(tdb);
  // Keys, fingerprints and observation identities keep the submitted hints, so
  // retained extractions replay onto their existing bindings and revisions.
  const extraHints: typeof submitted.extraTrackingNumbers = [];
  for (const extra of submitted.extraTrackingNumbers)
    extraHints.push(
      await withoutDeliveryFieldCarrier(tdb, extra, deliveryCodes),
    );
  const packet = {
    ...submitted,
    ...(await withoutDeliveryFieldCarrier(
      tdb,
      {
        carrierId: submitted.carrierId,
        carrierName: submitted.carrierName,
      },
      deliveryCodes,
    )),
    extraTrackingNumbers: extraHints,
  };
  if (packet.carrierId)
    await carrierReference(tdb, packet.carrierId, packet.carrierName);
  const suggestion = await assessCarrierPacket(
    tdb,
    packet,
    sourceEvidence,
    deliveryCodes,
  );
  // Explicit source attribution wins over extraction; normal extracted Vendor names
  // still populate a new/missing carrier without a separate proof ledger.
  const number = packet.trackingNumber
    ? normalizeTrackingNumber(packet.trackingNumber)
    : null;
  const primaryIntermediary = packet.carrierClaims?.some(
    (claim) =>
      claim.role === "intermediary" &&
      normalizeTrackingNumber(claim.trackingNumber) ===
        normalizeTrackingNumber(packet.trackingNumber ?? ""),
  );
  let carrier = suggestion.primary.carrier
    ? await carrierReference(tdb, suggestion.primary.carrier.code, null)
    : primaryIntermediary ||
        // A USPS name on a FedEx-only number is last-mile handoff, not the carrier.
        (!packet.carrierId &&
          number !== null &&
          carrierFormatExcludes([packet.carrierName], number))
      ? { id: null, code: null }
      : await carrierReference(tdb, packet.carrierId, packet.carrierName);
  const packageKey =
    packet.sourceShipmentKey ??
    packet.shipmentId ??
    `${submitted.carrierId ?? submitted.carrierName ?? "unknown"}:${number}`;
  let row = packet.shipmentId
    ? await canonicalShipment(tdb, packet.shipmentId)
    : undefined;
  const {
    sourcePackages,
    binding,
    ambiguous: sourceBindingAmbiguous,
  } = await resolveSourceBinding(
    tdb,
    sourceKey,
    packageKey,
    packet.sourceShipmentKey,
    number,
  );
  // Re-extraction can rename a retired template to any key. Tracked siblings still
  // apply; an unbound trackingless packet in this source stays visible instead.
  if (!binding && !row && !number && sourcePackages.length) {
    const ids = requested(
      sourcePackages.map((known) => ({
        entity: "shipment",
        id: known.shipmentId,
      })),
    );
    const [retired] = await database
      .select({ id: shipment.id })
      .from(shipment)
      .where(
        and(
          ids.match({ entity: "shipment", id: sql`${shipment.id}` }),
          isNotNull(shipment.deletedAt),
        ),
      )
      .limit(1);
    if (retired) {
      state.unresolvedPackages.push({
        sourceShipmentKey: packet.sourceShipmentKey,
        reason:
          "This source has a retired package; review this trackingless packet before creating another Shipment.",
      });
      return;
    }
  }
  if (binding) {
    const [bound] = await database
      .select()
      .from(shipment)
      .where(eq(shipment.id, binding.shipmentId));
    if (!bound)
      return constraintViolation("The source package reference is missing.");
    // Merges and reassignment move bindings, so a deleted target is a member's
    // retirement. The capture stays; sibling packets in this source still apply.
    if (bound.deletedAt && !row) {
      state.unresolvedPackages.push({
        sourceShipmentKey: packet.sourceShipmentKey,
        reason:
          "This source package was retired; its original source remains retained and no Shipment was restored.",
      });
      return;
    }
    const resolved = await canonicalShipment(tdb, bound.shortcode);
    if (row && row.id !== resolved.id)
      return constraintViolation(
        "This source package already belongs to another Shipment; explicitly reassign it.",
      );
    row = resolved;
  }
  if (row && purchaseId && (packet.shipmentId || row.purchaseId !== purchaseId))
    await assertShipmentAssociation(tdb, row.id, purchaseId);
  const [boundCarrier] =
    row?.carrierId && binding
      ? await database
          .select({ code: vendor.shortcode, name: vendor.name })
          .from(vendor)
          .where(eq(vendor.id, row.carrierId))
      : [];
  // Replay follows the existing package assignment; an unsubstantiated re-extraction
  // cannot restore an old guess or invent an additional handoff.
  if (boundCarrier && row && !suggestion.primary.carrier)
    carrier = {
      id: row.carrierId,
      code: parseShortcodeFor("vendor", boundCarrier.code),
    };
  const extraTrackingNumbers = await resolveExtraTrackingNumbers(tdb, {
    packet,
    suggestion,
    row,
    bound: Boolean(binding),
    boundCarrier,
  });
  const primaryCarrierCode =
    carrier.code ??
    (row?.trackingNumber &&
    trackingIdentityNumber(row.trackingNumber) ===
      trackingIdentityNumber(number ?? "")
      ? (boundCarrier?.code ?? null)
      : null);
  const references = [
    ...(number ? [{ number, carrier: primaryCarrierCode }] : []),
    ...extraTrackingNumbers.map((ref) => ({
      number: ref.trackingNumber,
      carrier: ref.carrierId,
    })),
  ];
  const history = binding
    ? await database
        .select()
        .from(shipmentObservation)
        .where(eq(shipmentObservation.sourcePackageId, binding.id))
    : [];
  // Restatement only considers unreviewed source versions; skip the read when none exist.
  let supported = new Set<string>();
  if (
    history.some(
      (version) => version.sourceEventKey === null && !version.memberReviewed,
    )
  ) {
    const ids = requested(
      history.map((entry) => ({ entity: "shipmentObservation", id: entry.id })),
    );
    const captureRows = await database
      .select({ id: shipmentObservationCapture.observationId })
      .from(shipmentObservationCapture)
      .where(
        and(
          eq(shipmentObservationCapture.captureId, capture.id),
          ids.match({
            entity: "shipmentObservation",
            id: sql`${shipmentObservationCapture.observationId}`,
          }),
        ),
      );
    supported = new Set(captureRows.map((entry) => entry.id));
  }
  const identified = await resolveObservationIdentities(
    supported,
    packet.observations,
    history,
  );
  // Period admission uses the revision replay will retain.
  const effectiveObservations = identified.map((key) => {
    const versions = history
      .filter((version) => version.occurrenceKey === key.occurrenceKey)
      .sort((a, b) => b.firstSeenAt.getTime() - a.firstSeenAt.getTime());
    const current = versions.find((version) => !version.supersededById);
    const { keepCurrent } = selectObservationRevision({
      versions,
      current,
      fingerprint: key.fingerprint,
      literalFingerprint: key.literalFingerprint,
      observedAt,
      revisesFromSameCapture: key.revisesFromSameCapture,
    });
    return keepCurrent && current ? current.event : key.observation;
  });
  return {
    packet,
    suggestion,
    carrier,
    number,
    packageKey,
    row,
    binding,
    sourceBindingAmbiguous,
    extraTrackingNumbers,
    references,
    identified,
    effectiveObservations,
  };
}

// oxlint-disable-next-line complexity -- Candidate locks, evidence revalidation, and write admission follow the shipment transaction order.
async function admitAndWriteShipment(
  tdb: Database,
  context: PacketContext,
  prepared: NonNullable<Awaited<ReturnType<typeof prepareShipmentPacket>>>,
  state: PacketState,
) {
  const {
    input,
    actor,
    capture,
    sourceKey,
    ownerId,
    notificationDate,
    purchaseId,
    submitted,
  } = context;
  const database = getDb(tdb);
  const {
    packet,
    suggestion,
    carrier,
    number,
    packageKey,
    binding,
    sourceBindingAmbiguous,
    extraTrackingNumbers,
    references,
    effectiveObservations,
  } = prepared;
  let { row } = prepared;
  const identity = await loadIdentityCandidates(
    tdb,
    references,
    effectiveObservations,
    notificationDate,
  );
  // Resolve the final candidate before source and complete-period checks, including additional references.
  if (
    !row &&
    !packet.distinctPackageEvidence &&
    identity.candidates.length === 1 &&
    identity.candidates[0]
  ) {
    const proposed = await canonicalShipment(
      tdb,
      identity.candidates[0].shortcode,
    );
    if (
      !purchaseId ||
      !proposed.purchaseId ||
      proposed.purchaseId === purchaseId
    )
      row = proposed;
  }
  let retainedPackageAmbiguous = false;
  if (!row && packet.sourceShipmentKey) {
    // A numbered notice still joins the box Parcel already tracks by its exact
    // `amazon:<order>:<shipment>` key, which carries no carrier number to match.
    const retained = await retainedPackageShipment(tdb, {
      capture,
      ownerId,
      packageKey: packet.sourceShipmentKey,
      purpose: packet.purpose,
      purchaseId,
      window: identity.window,
      providerKeyOnly: Boolean(number),
    });
    retainedPackageAmbiguous = retained === "ambiguous";
    if (retained !== "ambiguous") row = retained;
  }
  // An untracked status notice for a Purchase that already has live Shipments
  // updates the sole matching Shipment or routes to review when multiple tracked
  // packages exist, rather than minting a phantom tracking-less "Package" row.
  if (
    !row &&
    !number &&
    !retainedPackageAmbiguous &&
    !packet.distinctPackageEvidence &&
    purchaseId
  ) {
    const existingOnPurchase = (
      await database
        .select()
        .from(shipment)
        .where(and(eq(shipment.purchaseId, purchaseId), notDeleted(shipment)))
    ).filter(
      (candidateRow) =>
        !shipmentPurposesDisagree(candidateRow.purpose, packet.purpose),
    );
    if (existingOnPurchase.length === 1 && existingOnPurchase[0]) {
      row = existingOnPurchase[0];
    } else if (
      existingOnPurchase.length > 1 &&
      existingOnPurchase.some((candidateRow) => candidateRow.trackingNumber)
    ) {
      retainedPackageAmbiguous = true;
    }
  }
  const existingDates = row
    ? identityWindowSchema.parse(
        (
          await database.execute(
            sql`SELECT first_day::text AS first, last_day::text AS last FROM ${shipmentIdentityWindowSql(sql`${row.id}::uuid`)} w`,
            "objects",
          )
        )[0],
      )
    : null;
  const carrierHistory =
    row || references.length
      ? await loadCarrierHistory(tdb, {
          ...(row ? { shipmentId: row.id } : { window: identity.window }),
          references: references.map((ref) => ref.number),
        })
      : null;
  const { carrierIssue, correctingCarrier } = evaluateCarrierCorrection({
    row,
    carrierId: carrier.id,
    number,
    sourceBindingAmbiguous,
    explicitConflict: carrierClaimsConflict(suggestion.explicit),
    historyTruncated: carrierHistory?.truncated ?? false,
    historyConflict: carrierHistory
      ? carrierClaimsConflict([
          ...suggestion.explicit,
          ...carrierHistory.claims,
        ])
      : false,
    supported: Boolean(suggestion.primary.carrier),
    candidates: identity.candidates,
    carrierRuled: row ? await carrierRuled(tdb, row.id) : false,
  });
  const currentRowId = row?.id;
  const projection = row
    ? await projectCarrierReferences(tdb, {
        row,
        carrier,
        number,
        extraTrackingNumbers,
        correctingCarrier,
        carrierName: suggestion.primary.carrier?.name ?? null,
      })
    : null;
  let projectedCollision = false;
  if (row && projection && correctingCarrier) {
    const [primaryCarrier] = projection.carrierId
      ? await database
          .select({ code: vendor.shortcode })
          .from(vendor)
          .where(eq(vendor.id, projection.carrierId))
      : [];
    const completeReferences = [
      ...(projection.trackingNumber
        ? [
            {
              number: normalizeTrackingNumber(projection.trackingNumber),
              carrier: primaryCarrier?.code ?? null,
            },
          ]
        : []),
      ...projection.extraTrackingNumbers.map((ref) => ({
        number: normalizeTrackingNumber(ref.trackingNumber),
        carrier: ref.carrierId,
      })),
    ];
    const complete = await loadIdentityCandidates(
      tdb,
      completeReferences,
      effectiveObservations,
      notificationDate,
    );
    projectedCollision = complete.candidates.some(
      (candidate) =>
        candidate.id !== currentRowId && !candidate.carrier_conflict,
    );
  }
  const { candidate, ambiguity } = evaluatePacketAdmission({
    row,
    identity,
    references,
    distinctPackageEvidence: packet.distinctPackageEvidence,
    purchaseId,
    existingDates,
    carrierIssue,
    retainedPackageAmbiguous,
    correctingCarrier,
    projectedCollision,
  });
  if (
    ambiguity ||
    observationTrackingConflict(
      projection ?? { trackingNumber: number, extraTrackingNumbers },
      // Replay may store a submitted scan as superseded. Validate that scan
      // even when period checks use the retained revision.
      packet.observations,
    )
  ) {
    state.unresolvedPackages.push({
      sourceShipmentKey: packet.sourceShipmentKey,
      reason:
        ambiguity ??
        "An observation names a tracking number outside this parcel. Check the parcel and its handoff numbers.",
    });
    return;
  }
  if (candidate)
    return constraintViolation(
      "The final Shipment candidate must pass source and identity checks before association.",
    );
  if (
    row &&
    !row.purchaseAssociationReviewed &&
    purchaseId &&
    row.purchaseId &&
    row.purchaseId !== purchaseId
  )
    return constraintViolation(
      "The Shipment belongs to another Purchase; explicitly reassign it.",
    );
  const exactCandidate = Boolean(
    row?.trackingNumber &&
    number &&
    number.length >= 8 &&
    /\d/u.test(number) &&
    trackingIdentityNumber(row.trackingNumber) ===
      trackingIdentityNumber(number) &&
    !packet.shipmentId &&
    !packet.distinctPackageEvidence &&
    extraTrackingNumbers.length === 0 &&
    !correctingCarrier &&
    identity.candidates.length === 1 &&
    identity.candidates.some(
      (candidate) => candidate.id === row?.id && !candidate.carrier_conflict,
    ),
  );
  const incoming =
    packet.purpose === "incoming" || packet.purpose === "unknown";
  const carrierNotice = Boolean(
    number &&
    capture.emailId &&
    (await isCarrierNotification(
      tdb,
      capture.emailId,
      number,
      capture.checksum,
    )),
  );
  const mayAttachCarrierNotice =
    carrierNotice &&
    incoming &&
    !purchaseId &&
    exactCandidate &&
    row &&
    (row.purpose === "incoming" || row.purpose === "unknown");
  if (row && !mayAttachCarrierNotice)
    await assertPurchaseSourceOwner(tdb, row.purchaseId, ownerId);
  if (row && purchaseId && row.purchaseId !== purchaseId) {
    const exactMerchantMatch =
      exactCandidate &&
      incoming &&
      (capture.emailId || capture.shopOrderId) &&
      !carrierNotice &&
      !row.purchaseId &&
      !row.purchaseAssociationReviewed &&
      (
        await resolveShipmentPurchaseFromSources(tdb, row.id, {
          carrierOnlyEmailId: capture.emailId ?? undefined,
          checkoutId: capture.shopOrderId ?? undefined,
        })
      )?.purchaseId === purchaseId;
    if (!exactMerchantMatch)
      await assertShipmentAssociation(tdb, row.id, purchaseId);
  }
  const acceptedPurchaseId =
    row && (row.purchaseAssociationReviewed || row.purchaseId)
      ? row.purchaseId
      : purchaseId;
  // This pass checked the Shipment's whole carrier history (or a ruling
  // settles it), so carrier conflicts other sources raised on it are stale.
  if (row) await retireCarrierConflicts(tdb, row.id);
  if (ownerId)
    await closePacketReview(
      tdb,
      ownerId,
      await canonicalDigest({ sourceKey, packageKey, packet: submitted }),
    );
  const written = await appendShipmentHeader(
    tdb,
    {
      sourceKey,
      packageKey,
      ...(row
        ? {
            shipmentId: row.id,
            values: { purchaseId: acceptedPurchaseId, ...projection },
          }
        : {
            values: {
              name: suggestion.primary.carrier?.name
                ? `${suggestion.primary.carrier.name} package`
                : "Package",
              purchaseId,
              carrierId: carrier.id,
              trackingNumber: number,
              extraTrackingNumbers: await deduplicateShipmentTrackingReferences(
                tdb,
                {
                  trackingNumber: number,
                  carrierId: carrier.id,
                  extraTrackingNumbers,
                },
              ),
              purpose:
                packet.purpose === "unknown" &&
                (carrierNotice ||
                  input.source.kind === "sms_export" ||
                  input.source.kind === "sms_message")
                  ? ("incoming" as const)
                  : packet.purpose,
            },
          }),
    },
    actor,
  );
  const sourcePackage =
    binding ??
    (
      await database
        .insert(shipmentSourcePackage)
        .values({ shipmentId: written.id, sourceKey, packageKey })
        .returning()
    )[0];
  if (!sourcePackage)
    throw new Error("Source package identity was not retained.");
  return { row: written, sourcePackage, carrierNotice };
}

async function writePacketObservations(
  tdb: Database,
  context: Pick<
    PacketContext,
    "capture" | "sourceKey" | "observedAt" | "deliveryCodes"
  >,
  input: {
    identified: Awaited<ReturnType<typeof resolveObservationIdentities>>;
    row: ShipmentRow;
    sourcePackage: SourcePackageRow;
  },
  state: PacketState,
) {
  const { capture, sourceKey, observedAt, deliveryCodes } = context;
  const { identified, row, sourcePackage } = input;
  const database = getDb(tdb);
  for (const {
    observation,
    fingerprint,
    literalFingerprint,
    occurrenceKey,
    revisesFromSameCapture,
  } of identified) {
    const eventHint = await withoutDeliveryFieldCarrier(
      tdb,
      {
        carrierId: observation.carrierId,
        carrierName: observation.carrierName,
      },
      deliveryCodes,
    );
    const eventCarrier = await carrierReference(
      tdb,
      eventHint.carrierId,
      eventHint.carrierName,
    );
    const event = {
      ...observation,
      ...eventHint,
      carrierId: eventCarrier.code,
    };
    const versions = await database
      .select()
      .from(shipmentObservation)
      .where(
        and(
          eq(shipmentObservation.sourcePackageId, sourcePackage.id),
          eq(shipmentObservation.occurrenceKey, occurrenceKey),
        ),
      )
      .orderBy(desc(shipmentObservation.firstSeenAt));
    const current = versions
      .filter((version) => version.supersededById === null)
      .reduce<ObservationRow | undefined>(
        (latest, version) =>
          !latest || version.lastSeenAt > latest.lastSeenAt ? version : latest,
        undefined,
      );
    const { prior, restored, canSupersede } = selectObservationRevision({
      versions,
      current,
      fingerprint,
      literalFingerprint,
      observedAt,
      revisesFromSameCapture,
    });
    const isRepeat = Boolean(prior && !restored);
    let retainedId: string;
    if (prior && !restored) {
      await touchShipmentObservationSeenAt(tdb, prior.id, {
        firstSeenAt: new Date(
          Math.min(prior.firstSeenAt.getTime(), observedAt.getTime()),
        ),
        lastSeenAt: new Date(
          Math.max(prior.lastSeenAt.getTime(), observedAt.getTime()),
        ),
      });
      retainedId = prior.id;
    } else {
      const created = await insertShipmentObservationWithIdentity(tdb, {
        shipmentId: row.id,
        sourceCaptureId: capture.id,
        sourceKey,
        sourcePackageId: sourcePackage.id,
        sourceEventKey: event.sourceEventKey,
        occurrenceKey,
        fingerprint,
        event,
        firstSeenAt: observedAt,
        lastSeenAt: observedAt,
        supersededById: canSupersede ? null : (current?.id ?? null),
      });
      if (canSupersede)
        await supersedeShipmentObservationsWithIdentity(tdb, {
          sourcePackageId: sourcePackage.id,
          occurrenceKey,
          excludeId: created.id,
          supersededById: created.id,
        });
      retainedId = created.id;
      const refs = state.insertedEvidence.get(row.id) ?? [];
      refs.push(await shipmentEvidenceRef(created.id));
      state.insertedEvidence.set(row.id, refs);
    }
    await database
      .insert(shipmentObservationCapture)
      .values({
        observationId: retainedId,
        captureId: capture.id,
        firstSeenAt: observedAt,
        lastSeenAt: observedAt,
      })
      .onConflictDoUpdate({
        target: [
          shipmentObservationCapture.observationId,
          shipmentObservationCapture.captureId,
        ],
        set: {
          firstSeenAt: sql`least(${shipmentObservationCapture.firstSeenAt}, ${observedAt})`,
          lastSeenAt: sql`greatest(${shipmentObservationCapture.lastSeenAt}, ${observedAt})`,
        },
      });
    if (isRepeat) state.repeatedObservations++;
    else state.insertedObservations++;
  }
}

async function isCarrierNotification(
  db: Database,
  emailId: EmailId,
  number: string | null,
  checksum: string,
) {
  if (!number) return false;
  const [message] = await getDb(db)
    .select({
      verified: carrierNotificationSql(sql`"Email"`, sql`${number}::text`),
    })
    .from(email)
    .where(
      and(
        eq(email.id, emailId),
        eq(email.checksum, checksum),
        notDeleted(email),
      ),
    );
  return message?.verified === true;
}

async function readEmailOrderKeysForCapture(
  tdb: Database,
  emailId: EmailId,
): Promise<string[]> {
  const [message] = await getDb(tdb)
    .select({
      orderMailId: email.orderMailId,
      ledgerPartyId: email.ledgerPartyId,
      orderKeys: email.orderKeys,
      keysChecksum: email.mailKeysChecksum,
      checksum: email.checksum,
    })
    .from(email)
    .where(and(eq(email.id, emailId), notDeleted(email)))
    .limit(1);
  if (!message) return [];
  const stored = Array.isArray(message.orderKeys)
    ? message.orderKeys.filter(
        (key): key is string => typeof key === "string" && key.length > 0,
      )
    : [];
  // Keys stored for this checksum (`prepareSourceCapture` keys a new capture's
  // Email before the lock) answer without reading the original from R2.
  if (
    stored.length > 0 ||
    (Array.isArray(message.orderKeys) &&
      message.keysChecksum !== null &&
      message.keysChecksum === message.checksum)
  )
    return stored.length === 1 ? stored : [];
  if (!message.orderMailId) return [];
  const [original] = await readRetainedMail(tdb, {
    ledgerPartyIds: [message.ledgerPartyId],
    orderMailIds: [message.orderMailId],
  });
  if (!original) return [];
  const keys = (await readEmailMailKeys(tdb, original)).orderKeys;
  return keys.length === 1 ? keys : [];
}

/**
 * Joins an unlinked, unreviewed live Shipment to the Purchase the one
 * authoritative linker (`resolveShipmentPurchaseFromSources`) resolves,
 * recording the resolved order number when the Shipment has none, and carries
 * that Purchase to the Shipment's ShopOrders. Returns the Purchase joined.
 */
export async function linkShipmentFromSources(
  tdb: Database,
  row: Pick<ShipmentRow, "id" | "orderId">,
  extraOrderIds: readonly string[] = [],
): Promise<PurchaseId | null> {
  const resolved = await resolveShipmentPurchaseFromSources(tdb, row.id, {
    extraOrderIds,
  });
  if (!resolved) return null;
  const updated = await updateShipmentWhere(
    tdb,
    {
      purchaseId: resolved.purchaseId,
      ...(resolved.outgoingLabel ? { purpose: "outgoing" as const } : {}),
      ...(row.orderId === null && resolved.orderId
        ? { orderId: resolved.orderId }
        : {}),
    },
    and(
      eq(shipment.id, row.id),
      isNull(shipment.purchaseId),
      eq(shipment.purchaseAssociationReviewed, false),
      notDeleted(shipment),
    ),
  );
  if (!updated.length) return null;
  const { linkedShopOrderIds } = await propagateShipmentPurchaseToShopOrders(
    tdb,
    row.id,
  );
  if (!linkedShopOrderIds.length)
    await dirtyEmailStatesForFulfillmentLink(tdb, { shipmentIds: [row.id] });
  return resolved.purchaseId;
}

async function convergeShipmentAfterObservations(
  tdb: Database,
  row: ShipmentRow,
  context: PacketContext,
  carrierNotice: boolean,
) {
  if (!row.purchaseId) {
    if (row.purchaseAssociationReviewed) return;
    const extraOrderIds =
      context.capture.emailId && !carrierNotice
        ? await readEmailOrderKeysForCapture(tdb, context.capture.emailId)
        : [];
    await linkShipmentFromSources(tdb, row, extraOrderIds);
    return;
  }
  const { linkedShopOrderIds } = await propagateShipmentPurchaseToShopOrders(
    tdb,
    row.id,
  );
  if (
    linkedShopOrderIds.length === 0 &&
    (context.purchaseId !== null || context.capture.emailId !== null)
  )
    await dirtyEmailStatesForFulfillmentLink(tdb, { shipmentIds: [row.id] });
}

export async function processShipmentPacket(
  tdb: Database,
  context: PacketContext,
  state: PacketState,
) {
  const prepared = await prepareShipmentPacket(tdb, context, state);
  if (!prepared) return;
  const written = await admitAndWriteShipment(tdb, context, prepared, state);
  if (!written) return;
  state.shipmentIds.push(parseShortcodeFor("shipment", written.row.shortcode));
  const inserted = state.insertedObservations;
  await writePacketObservations(
    tdb,
    context,
    { identified: prepared.identified, ...written },
    state,
  );
  // A new carrier milestone (out for delivery, delivered, delayed) pushes once per device.
  if (
    state.insertedObservations > inserted &&
    (await admitShipmentMilestoneAlerts(tdb, [written.row.id]))
  )
    await runAfterCommit(tdb, async () => {
      await enqueueBackgroundJob(
        { version: BACKGROUND_JOB_MESSAGE_VERSION, kind: "push_deliver" },
        { delaySeconds: 5 },
      );
    });
  await convergeShipmentAfterObservations(
    tdb,
    written.row,
    context,
    written.carrierNotice,
  );
  await recordChange(tdb, { kind: "source", categories: ["shipment"] });
}
