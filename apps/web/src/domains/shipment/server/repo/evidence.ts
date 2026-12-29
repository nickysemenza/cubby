import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type EmailId,
  type PurchaseId,
  type ShipmentId,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  recordShipmentEvidenceInput,
  associateShipmentInput,
  mergeShipmentInput,
  reassignShipmentEvidenceInput,
  consistentShipmentEstimateBounds,
  editShipmentObservationInput,
  shipmentObservationInput,
  type RecordShipmentEvidenceInput,
} from "@cubby/schemas/shipment-evidence";
import { type ShipmentExtraTrackingNumberRemovals } from "@cubby/schemas/shipment-fields";
import { and, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { readEmailAcceptedSourceOrders } from "~/domains/email/server/repo/email-purchase-associations";
import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { resolveShipmentPurchaseFromSources } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { carrierNotificationSql } from "~/domains/shipment/server/policy/carrier-notification";
import {
  carrierCaptureEvidence,
  deliveryFieldCodes,
} from "~/domains/shipment/server/repo/carrier-evidence";
import { trackingIdentityNumber } from "~/domains/shipment/server/repo/carrier-recognition";
import {
  insertShipmentObservationWithIdentity,
  reassignShipmentObservationsByShipmentWithIdentity,
  reassignShipmentObservationsBySourcePackageWithIdentity,
  supersedeShipmentObservationByIdWithIdentity,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import {
  updateShipmentRows,
  updateShipmentWhere,
} from "~/domains/shipment/server/repo/shipment-mutations";
import { refreshShipmentSellers } from "~/domains/shipment/server/repo/shipment-vendor";
import { mergeTrackingRegistrations } from "~/domains/shipment/server/repo/tracking-registrations";
import type { Database } from "~/server/db";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import {
  boundTransaction,
  getDb,
  isTransaction,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  hasExclusiveMoneyLock,
  withMoneyLock,
  withMoneyScope,
} from "~/server/db/money-lock";
import {
  piPublicationCheck,
  PiCohortEvidenceWait,
} from "~/server/db/pi-write-context";
import { entityIdentity } from "~/server/db/retained-tables";
import {
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentObservationCapture,
  shipmentItem,
  email,
  expense,
  ledgerParty,
  product,
  purchase,
  vendor,
} from "~/server/db/schema";
import {
  AppError,
  constraintViolation,
  createAppError,
} from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { setShipmentItemMemberships } from "~/server/generic/entity-links/repo/entity-media";
import { finalizeMerge, mergeNotes } from "~/server/generic/merge/repo/core";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  distinctTrackingReferences,
  deduplicateShipmentTrackingReferences,
  shipmentTrackingReferenceKey,
} from "./carrier-references";
import {
  deliveredOrderMailEvidence,
  pendingDeliveredOrderMail,
  resolveDeliveredOrderMailEvidence,
} from "./delivered-mail";
import {
  assertPurchaseSourceOwner,
  assertShipmentAssociation,
  assertMemberShipmentAssociation,
  canonical,
  canonicalDigest,
  carrierReference,
  linkShipmentFromSources,
  lockShipmentWrites,
  processShipmentPacket,
  prepareSourceCapture,
  purchaseReference,
  readShipmentEmailOrderKeys,
  retainedRecordInput,
  retainSourceCapture,
  ShipmentLockSetChangedError,
  shipmentPurposesDisagree,
  type PacketState,
  type ShipmentWriterInput,
} from "./evidence-intake";
import { undoParcelItems, recordParcelReceipt } from "./parcel-receipt";
import { canonicalShipment, shipmentEvidenceRef } from "./timeline";
import {
  type TrackingPageBinding,
  verifyTrackingPageBinding,
} from "./tracking-links";

export async function recordShipmentEvidence(
  db: Database,
  raw: RecordShipmentEvidenceInput,
  actor: ActorContext,
  authority?: "discovery",
) {
  return writeShipmentEvidence(
    db,
    recordShipmentEvidenceInput.parse(raw),
    actor,
    authority,
  );
}

export async function recordTrackingPageEvidence(
  db: Database,
  raw: RecordShipmentEvidenceInput,
  actor: ActorContext,
  trackingPage: TrackingPageBinding,
) {
  return writeShipmentEvidence(
    db,
    recordShipmentEvidenceInput.parse(raw),
    actor,
    undefined,
    { convergeDelivered: true, trackingPage },
  );
}

/** Only retained order extraction ingestion uses this boundary; public records require provenance. */
export async function recordRetainedShipmentEvidence(
  db: Database,
  raw: z.input<typeof retainedRecordInput>,
  actor: ActorContext,
) {
  return writeShipmentEvidence(db, retainedRecordInput.parse(raw), actor);
}

const emailCaptureSource = z.object({
  source: z.object({
    kind: z.literal("email"),
    emailId: z.string(),
    checksum: z.string(),
  }),
});

/**
 * Read, extract and upload a new Email capture's original before the writer
 * takes `cubby:money`, so no R2 I/O runs under the lock. `raw` is any
 * `shipments.record` input; only an Email source has an original to prepare.
 * Only from a pool handle: inside a caller's transaction a failed read would
 * abort it, and the caller may already hold the lock. Best effort; the locked
 * write re-checks ownership, checksum and existence.
 */
export async function prepareShipmentEvidenceCapture(
  db: Database,
  raw: unknown,
  actor: ActorContext,
): Promise<void> {
  if (boundTransaction(db)) return;
  const parsed = emailCaptureSource.safeParse(raw);
  if (!parsed.success) return;
  try {
    await prepareSourceCapture(
      db,
      {
        kind: "email",
        emailId: parseShortcodeFor("email", parsed.data.source.emailId),
        checksum: parsed.data.source.checksum,
      },
      actor,
    );
  } catch {
    // SILENT: preparation proves nothing; the locked write reports the same
    // refusal or storage failure with its own error.
  }
}

const MAX_PER_KEY_LOCK_RETRIES = 2;

function missingShipmentLockKeys(error: unknown): string[] | null {
  if (error instanceof ShipmentLockSetChangedError) {
    return [...error.missingKeys];
  }
  const pg = findPgError(error);
  if (pg?.code !== "P0001" || pg.constraint !== "Shipment_lock_set_incomplete")
    return null;
  return (pg.detail ?? "").split("\n").filter((key) => key.length > 0);
}

async function writeShipmentEvidence(
  db: Database,
  input: ShipmentWriterInput,
  actor: ActorContext,
  authority?: "discovery",
  options: {
    convergeDelivered: boolean;
    trackingPage?: TrackingPageBinding;
  } = { convergeDelivered: true },
) {
  await prepareShipmentEvidenceCapture(db, input, actor);
  const inCallerTransaction =
    isTransaction(db) || boundTransaction(db) !== undefined;
  const packetTrackingKeys = input.shipments.map((submitted) =>
    [
      submitted.trackingNumber ?? "",
      ...submitted.extraTrackingNumbers.map((extra) => extra.trackingNumber),
      ...submitted.observations.map((obs) => obs.trackingNumber ?? ""),
      ...(input.source.kind === "carrier_api"
        ? [input.source.trackingNumber]
        : []),
    ]
      .map((value) => trackingIdentityNumber(value))
      .filter((value) => value.length > 0),
  );
  const allPacketsKeyed =
    packetTrackingKeys.length > 0 &&
    packetTrackingKeys.every((keys) => keys.length > 0) &&
    input.shipments.every((submitted) => !submitted.shipmentId);
  const trackingKeys = new Set(
    allPacketsKeyed ? packetTrackingKeys.flat() : [],
  );
  let usePerKeyLock = trackingKeys.size > 0 && !inCallerTransaction;

  const runBody = async (tdb: Database) => {
    await lockShipmentWrites(
      tdb,
      usePerKeyLock ? [...trackingKeys] : undefined,
    );
    if (options.trackingPage)
      await verifyTrackingPageBinding(
        tdb,
        options.trackingPage,
        input.shipments,
      );
    const { capture, sourceKey, emailId, ownerId, notificationDate } =
      await retainSourceCapture(tdb, input, actor, authority);
    const purchaseId = await purchaseReference(tdb, input.purchaseId);
    await assertPurchaseSourceOwner(tdb, purchaseId, ownerId);
    const observedAt =
      input.source.kind !== "email"
        ? new Date(input.source.capturedAt)
        : new Date();
    const sourceEvidence = carrierCaptureEvidence(capture);
    const deliveryCodes = deliveryFieldCodes(sourceEvidence);
    const state: PacketState = {
      insertedEvidence: new Map(),
      shipmentIds: [],
      unresolvedPackages: [],
      insertedObservations: 0,
      repeatedObservations: 0,
    };
    for (const [index, submitted] of input.shipments.entries()) {
      const count = state.shipmentIds.length;
      await processShipmentPacket(
        tdb,
        {
          input,
          actor,
          capture,
          sourceKey,
          ownerId,
          notificationDate,
          purchaseId,
          observedAt,
          sourceEvidence,
          deliveryCodes,
          submitted,
        },
        state,
      );
      const linked = options.trackingPage?.destinations[index];
      if (
        linked &&
        state.shipmentIds.length > count &&
        state.shipmentIds[count] !== linked.shortcode
      )
        return constraintViolation(
          "The tracking page resolved to a different parcel.",
        );
    }
    // Keep one receipt per affected parcel inside the evidence transaction.
    // Repeated sightings only refresh timestamps and add no new revision.
    await logAuditEntries(
      tdb,
      actor,
      Array.from(state.insertedEvidence, ([entityId, refs]) => ({
        entityKind: "shipment" as const,
        entityId,
        action: "update" as const,
        changes: { observationEvidence: { from: null, to: refs } },
      })),
    );
    const uniqueShortcodes = [...new Set(state.shipmentIds)];
    if (emailId) {
      await dropParcelNumbersFromOrderKeys(tdb, emailId, uniqueShortcodes);
      await recordShipmentOrderId(tdb, {
        emailId,
        purchaseId,
        shipmentIds: uniqueShortcodes,
      });
    }
    if (uniqueShortcodes.length > 0) {
      const touched = await getDb(tdb)
        .select({ id: shipment.id })
        .from(shipment)
        .where(
          and(
            inArray(shipment.shortcode, uniqueShortcodes),
            notDeleted(shipment),
          ),
        );
      if (touched.length > 0) {
        await refreshShipmentSellers(
          tdb,
          touched.map((row) => row.id),
        );
      }
    }
    const deliverPurchaseIds =
      options.convergeDelivered && uniqueShortcodes.length > 0
        ? await shipmentPurchaseIds(tdb, uniqueShortcodes)
        : [];
    // When running inside a caller transaction, converge delivered mail in-tx;
    // for standalone per-key intakes, run after commit to avoid lock upgrades.
    if (deliverPurchaseIds.length > 0 && !usePerKeyLock)
      await convergeDeliveredOrderMail(tdb, {
        purchaseIds: deliverPurchaseIds,
      });
    return {
      result: {
        shipmentIds: uniqueShortcodes,
        insertedObservations: state.insertedObservations,
        repeatedObservations: state.repeatedObservations,
        unresolvedPackages: state.unresolvedPackages,
      },
      deliverPurchaseIds: usePerKeyLock ? deliverPurchaseIds : [],
    };
  };

  let attempt = 0;
  let outcome: Awaited<ReturnType<typeof runBody>>;
  while (true) {
    try {
      outcome = usePerKeyLock
        ? await withMoneyScope(db, [], runBody)
        : await withMoneyLock(db, runBody);
      break;
    } catch (error) {
      const missing = usePerKeyLock ? missingShipmentLockKeys(error) : null;
      if (!missing) throw error;
      attempt += 1;
      if (
        attempt > MAX_PER_KEY_LOCK_RETRIES ||
        missing.length === 0 ||
        missing.some((key) => key.startsWith("shipment:"))
      ) {
        usePerKeyLock = false;
      } else {
        for (const key of missing) trackingKeys.add(key);
      }
    }
  }
  const { result, deliverPurchaseIds } = outcome;

  if (deliverPurchaseIds.length > 0) {
    try {
      await convergeDeliveredOrderMail(db, {
        purchaseIds: deliverPurchaseIds,
      });
    } catch {
      // SILENT: evidence is already committed; background mail convergence retries idempotently.
    }
  }
  return result;
}

/** The live Purchases these Shipments belong to. */
async function shipmentPurchaseIds(
  db: Database,
  shortcodes: readonly ShortcodeFor<"shipment">[],
): Promise<PurchaseId[]> {
  const rows = await getDb(db)
    .selectDistinct({ purchaseId: shipment.purchaseId })
    .from(shipment)
    .where(
      and(
        inArray(shipment.shortcode, [...new Set(shortcodes)]),
        isNotNull(shipment.purchaseId),
        notDeleted(shipment),
      ),
    );
  return rows.flatMap((row) => (row.purchaseId ? [row.purchaseId] : []));
}

/**
 * An Email is keyed before its parcels are known, so a tracking number no
 * carrier format proves may be keyed as an order number. Once recorded on the
 * Email's Shipment it stops counting as one, unless it is the only key.
 */
async function dropParcelNumbersFromOrderKeys(
  db: Database,
  emailId: EmailId,
  shipmentIds: readonly ShortcodeFor<"shipment">[],
) {
  if (!shipmentIds.length) return;
  await getDb(db).execute(sql`
    UPDATE "Email" e SET "orderKeys" = kept.keys
    FROM (
      SELECT jsonb_agg(k.key ORDER BY k.position) AS keys
      FROM "Email" m
      CROSS JOIN LATERAL jsonb_array_elements_text(m."orderKeys") WITH ORDINALITY k(key, position)
      WHERE m.id = ${emailId}::uuid AND m."mailKeysChecksum" = m.checksum AND NOT EXISTS (
        SELECT FROM "ShipmentTrackingKey" t
        JOIN "Shipment" s ON s.id = t."shipmentId" AND ${notDeleted("s")}
        WHERE t."trackingKey" = k.key AND s.shortcode = ANY(${textArrayParam(shipmentIds)})
      )
    ) kept
    WHERE e.id = ${emailId}::uuid AND kept.keys <> e."orderKeys"`);
}

/**
 * The merchant order number an Email's Shipments belong to: the linked
 * Purchase's, else the one order number the Email prints. Existing order
 * numbers stay; an unlinked Shipment then joins its order's Purchase.
 */
async function recordShipmentOrderId(
  db: Database,
  input: {
    emailId: EmailId;
    purchaseId: PurchaseId | null;
    shipmentIds: readonly ShortcodeFor<"shipment">[];
  },
) {
  if (!input.shipmentIds.length) return;
  const database = getDb(db);
  const [linked] = input.purchaseId
    ? await database
        .select({ orderId: purchase.orderId })
        .from(purchase)
        .where(eq(purchase.id, input.purchaseId))
    : [];
  const orderId =
    linked?.orderId ?? (await readShipmentEmailOrderKeys(db, input.emailId))[0];
  if (!orderId) return;
  const recorded = await updateShipmentWhere(
    db,
    { orderId },
    and(
      inArray(shipment.shortcode, [...input.shipmentIds]),
      isNull(shipment.orderId),
      notDeleted(shipment),
      sql`NOT EXISTS (
        SELECT 1 FROM "Email" notice
        WHERE notice.id = ${input.emailId}::uuid
          AND ${notDeleted("notice")}
          AND ${carrierNotificationSql(sql`notice`, sql`${shipment.trackingNumber}`)}
      )`,
    ),
  ).then((rows) => rows.map((row) => ({ id: row.id })));
  await convergeUnlinkedShipments(
    db,
    recorded.map((row) => row.id),
  );
}

/**
 * Preflights unlinked, unreviewed live Shipments outside `cubby:money`,
 * returning only the subset whose sources currently resolve to a Purchase.
 * Callers acquire `cubby:money` only when non-empty and re-resolve under lock.
 */
async function preflightUnlinkedShipments(
  db: Database,
  shipmentIds: readonly ShipmentId[],
): Promise<ShipmentId[]> {
  if (!shipmentIds.length) return [];
  const rows = await getDb(db)
    .select({ id: shipment.id })
    .from(shipment)
    .where(
      and(
        inArray(shipment.id, [...shipmentIds]),
        isNull(shipment.purchaseId),
        eq(shipment.purchaseAssociationReviewed, false),
        notDeleted(shipment),
      ),
    );
  const matched: ShipmentId[] = [];
  for (const row of rows) {
    const resolved = await resolveShipmentPurchaseFromSources(db, row.id);
    if (resolved) matched.push(row.id);
  }
  return matched;
}

/** Joins each unlinked, unreviewed live Shipment through the one authoritative linker. */
async function convergeUnlinkedShipments(
  db: Database,
  shipmentIds: readonly ShipmentId[],
): Promise<PurchaseId[]> {
  if (!shipmentIds.length) return [];
  const rows = await getDb(db)
    .select({ id: shipment.id, orderId: shipment.orderId })
    .from(shipment)
    .where(
      and(
        inArray(shipment.id, [...shipmentIds]),
        isNull(shipment.purchaseId),
        eq(shipment.purchaseAssociationReviewed, false),
        notDeleted(shipment),
      ),
    );
  const linked: PurchaseId[] = [];
  for (const row of rows) {
    const purchaseId = await linkShipmentFromSources(db, row);
    if (purchaseId) linked.push(purchaseId);
  }
  if (linked.length)
    await recordChange(db, { kind: "source", categories: ["shipment"] });
  return linked;
}

/**
 * Joins the packages this Email's own evidence recorded to the Purchase the
 * Email just started, through the one authoritative linker and inside the
 * transaction that creates it. Throws, so the caller rolls that Purchase back,
 * when a printed package was not recorded, or when a package is on another
 * Purchase, was reviewed by a member, or has sources that name another order.
 * A delivery Email's link may already have joined its package to this Purchase.
 */
export async function joinStartedOrderPackages(
  tdb: Database,
  input: {
    emailId: EmailId;
    checksum: string;
    purchaseId: PurchaseId;
    trackingNumbers: readonly string[];
  },
): Promise<void> {
  await lockShipmentWrites(tdb);
  const packages = await getDb(tdb)
    .select({
      id: shipment.id,
      purchaseId: shipment.purchaseId,
      trackingNumber: shipment.trackingNumber,
      extraTrackingNumbers: shipment.extraTrackingNumbers,
    })
    .from(shipment)
    .where(
      and(
        notDeleted(shipment),
        inArray(
          shipment.id,
          getDb(tdb)
            .select({ id: shipmentObservation.shipmentId })
            .from(shipmentObservation)
            .innerJoin(
              shipmentObservationCapture,
              eq(
                shipmentObservationCapture.observationId,
                shipmentObservation.id,
              ),
            )
            .innerJoin(
              shipmentSourceCapture,
              eq(
                shipmentSourceCapture.id,
                shipmentObservationCapture.captureId,
              ),
            )
            .where(
              and(
                eq(shipmentSourceCapture.emailId, input.emailId),
                eq(shipmentSourceCapture.checksum, input.checksum),
                isNull(shipmentObservation.supersededById),
              ),
            ),
        ),
      ),
    );
  const recorded = new Set(
    packages.flatMap((row) =>
      [
        row.trackingNumber,
        ...(row.extraTrackingNumbers ?? []).map(
          (extra) => extra.trackingNumber,
        ),
      ].flatMap((number) => (number ? [trackingIdentityNumber(number)] : [])),
    ),
  );
  if (
    input.trackingNumbers.some(
      (number) => !recorded.has(trackingIdentityNumber(number)),
    )
  )
    constraintViolation(
      "This Email prints a package that its Shipment evidence does not hold.",
    );
  const apart = packages.filter((row) => row.purchaseId !== input.purchaseId);
  const joined = await convergeUnlinkedShipments(
    tdb,
    apart.map((row) => row.id),
  );
  if (
    joined.length !== apart.length ||
    joined.some((purchaseId) => purchaseId !== input.purchaseId)
  )
    constraintViolation(
      "A package of this Email belongs to another Purchase or needs review.",
    );
}

/**
 * Records every pending `delivered` order Email of these Purchases on the one
 * open Shipment its order reaches (`deliveredOrderMailEvidence`), whichever of
 * the Email and the Shipment arrived or linked first. Idempotent: an Email
 * whose delivery a Shipment of the Purchase records is no longer pending, and
 * the nested evidence write never re-enters this convergence.
 *
 * When called on a root pool handle (outside an existing transaction / money
 * lock), pending mail discovery and R2 content hydration run outside
 * `cubby:money`; the exclusive lock is acquired only for matched items, and
 * every mutable predicate (pending pair, `rawChecksum`, shipment target set,
 * `siblingDelivered`) is revalidated inside the lock before writing.
 *
 * With `emailId` (the instant a `delivered` Email resolves) it records only
 * that Email as `actor`. Otherwise it is deferred: each Email records as its
 * owning member under a savepoint, and a refused write leaves it pending
 * rather than aborting the caller.
 */
export async function convergeDeliveredOrderMail(
  db: Database,
  input: {
    purchaseIds: readonly PurchaseId[];
    emailId?: EmailId;
    actor?: ActorContext;
    discovery?: boolean;
    preloadedMail?: RetainedMail;
  },
) {
  const deferred = !input.emailId || !input.actor;
  const preloadedFor = (orderMailId: string) =>
    input.preloadedMail?.id === orderMailId ? input.preloadedMail : undefined;

  const runUnderExclusiveLock = async (lockedDb: Database) => {
    const pending = await pendingDeliveredOrderMail(lockedDb, {
      purchaseIds: input.purchaseIds,
      emailId: input.emailId,
    });
    let recorded = 0;
    for (const item of pending) {
      const evidence = await deliveredOrderMailEvidence(lockedDb, item, {
        deferred,
        preloadedMail: preloadedFor(item.email.orderMailId),
      });
      if (!evidence) continue;
      const parsed = recordShipmentEvidenceInput.parse(evidence);
      if (!deferred && input.actor) {
        await writeShipmentEvidence(
          lockedDb,
          parsed,
          input.actor,
          input.discovery ? "discovery" : undefined,
          { convergeDelivered: false },
        );
        recorded += 1;
        continue;
      }
      const ownerUserId = item.email.ownerUserId;
      if (!ownerUserId) continue;
      try {
        await withTransactionDatabase(lockedDb, (savepoint) =>
          writeShipmentEvidence(
            savepoint,
            parsed,
            buildActorContext(ownerUserId, "system"),
            undefined,
            { convergeDelivered: false },
          ),
        );
        recorded += 1;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
      }
    }
    return recorded;
  };

  if (hasExclusiveMoneyLock(db)) {
    return runUnderExclusiveLock(db);
  }
  if (isTransaction(db) || boundTransaction(db) !== undefined) {
    // Raw transaction without exclusive `cubby:money` (or a shared money-scope
    // tx, which refuses with `MoneyLockUpgradeError`): acquire exclusive lock
    // before discovery so reads and writes share one locked view.
    return withMoneyLock(db, runUnderExclusiveLock, {
      label: "shipment.converge_delivered_mail",
    });
  }

  // Pool handle: preflight pending pairs + R2 reads outside `cubby:money`,
  // then acquire `cubby:money` only for items with concrete evidence and
  // revalidate every predicate under lock before writing.
  const pending = await pendingDeliveredOrderMail(db, {
    purchaseIds: input.purchaseIds,
    emailId: input.emailId,
  });
  if (!pending.length) return 0;
  const candidates: Array<{
    item: (typeof pending)[number];
    preloadedMail: RetainedMail;
    evidence: RecordShipmentEvidenceInput;
  }> = [];
  for (const item of pending) {
    if (deferred && !item.email.ownerUserId) continue;
    const resolved = await resolveDeliveredOrderMailEvidence(db, item, {
      deferred,
      preloadedMail: preloadedFor(item.email.orderMailId),
    });
    if (!resolved) continue;
    candidates.push({
      item,
      preloadedMail: resolved.preloadedMail,
      evidence: resolved.evidence,
    });
  }
  if (!candidates.length) return 0;

  let recorded = 0;
  for (const candidate of candidates) {
    const itemActor =
      !deferred && input.actor
        ? input.actor
        : buildActorContext(candidate.item.email.ownerUserId!, "system");
    // Pre-upload any new Email capture original outside `cubby:money`.
    await prepareShipmentEvidenceCapture(db, candidate.evidence, itemActor);
    const wrote = await withMoneyLock(
      db,
      async (tx) => {
        const [stillPending] = await pendingDeliveredOrderMail(tx, {
          purchaseIds: [candidate.item.purchase.id],
          emailId: candidate.item.email.id,
        });
        if (!stillPending) return false;
        const revalidated = await deliveredOrderMailEvidence(tx, stillPending, {
          deferred,
          preloadedMail: candidate.preloadedMail,
          lock: "share",
        });
        if (!revalidated) return false;
        const parsed = recordShipmentEvidenceInput.parse(revalidated);
        if (!deferred && input.actor) {
          await writeShipmentEvidence(
            tx,
            parsed,
            input.actor,
            input.discovery ? "discovery" : undefined,
            { convergeDelivered: false },
          );
          return true;
        }
        const ownerUserId = stillPending.email.ownerUserId;
        if (!ownerUserId) return false;
        try {
          await withTransactionDatabase(tx, (savepoint) =>
            writeShipmentEvidence(
              savepoint,
              parsed,
              buildActorContext(ownerUserId, "system"),
              undefined,
              { convergeDelivered: false },
            ),
          );
          return true;
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          return false;
        }
      },
      { label: "shipment.converge_delivered_mail" },
    );
    if (wrote) recorded += 1;
  }
  return recorded;
}

/**
 * One bounded catch-up page by Shipment UUID over unlinked, unreviewed live
 * Shipments (`purchaseId IS NULL AND purchaseAssociationReviewed = false`).
 * Links them through the one authoritative linker without recording any
 * delivered order mail, so multi-package orders finish linking across the
 * whole keyset before `convergeShipmentDeliveriesPage` evaluates `sole_open`.
 * `linked` says this page joined a Shipment: a package can resolve through a
 * linked sibling, so the caller walks the keyset again until a walk links none.
 */
export async function convergeShipmentsPage(
  db: Database,
  after: ShipmentId | null,
): Promise<{ after: ShipmentId | null; linked: boolean }> {
  const size = 50;
  // Page unlinked, unreviewed live Shipments by primary key (`Shipment_pkey`),
  // reading one extra row so end-of-list is exact even when a page links zero
  // rows or total matching rows is an exact multiple of `size`.
  const rows = await getDb(db)
    .select({ id: shipment.id })
    .from(shipment)
    .where(
      and(
        notDeleted(shipment),
        isNull(shipment.purchaseId),
        eq(shipment.purchaseAssociationReviewed, false),
        after ? gt(shipment.id, after) : undefined,
      ),
    )
    .orderBy(shipment.id)
    .limit(size + 1);
  const hasMore = rows.length > size;
  const page = hasMore ? rows.slice(0, size) : rows;
  const unlinkedIds = page.map((row) => row.id);
  const linked = await linkResolvableShipments(db, unlinkedIds);
  return { after: hasMore ? page.at(-1)!.id : null, linked };
}

/** Links the unlinked, unreviewed Shipments whose sources now resolve, locking only for those. */
async function linkResolvableShipments(
  db: Database,
  shipmentIds: readonly ShipmentId[],
): Promise<boolean> {
  let linked = false;
  for (let start = 0; start < shipmentIds.length; start += CONVERGE_CHUNK) {
    const chunk = shipmentIds.slice(start, start + CONVERGE_CHUNK);
    const matched = await preflightUnlinkedShipments(db, chunk);
    if (!matched.length) continue;
    await withMoneyLock(
      db,
      async (tx) => {
        const joined = await convergeUnlinkedShipments(tx, matched);
        if (joined.length) linked = true;
      },
      { label: "shipment.converge_unlinked" },
    );
  }
  return linked;
}

/**
 * What an evidence write does after its observations, for Shipments whose
 * evidence only repeated: other sources may have made one linkable, or
 * delivered its order, since the last poll.
 */
export async function convergeRepeatedShipments(
  db: Database,
  shipmentIds: readonly ShipmentId[],
): Promise<void> {
  if (!shipmentIds.length) return;
  await linkResolvableShipments(db, shipmentIds);
  const linked = await getDb(db)
    .selectDistinct({ purchaseId: shipment.purchaseId })
    .from(shipment)
    .where(
      and(
        inArray(shipment.id, [...shipmentIds]),
        isNotNull(shipment.purchaseId),
        notDeleted(shipment),
      ),
    );
  try {
    await convergeDeliveredOrderMail(db, {
      purchaseIds: linked.flatMap((row) =>
        row.purchaseId ? [row.purchaseId] : [],
      ),
    });
  } catch {
    // SILENT: as after an evidence write, background mail convergence retries idempotently.
  }
}

/**
 * One bounded catch-up page by Shipment UUID over live linked Shipments
 * (`purchaseId IS NOT NULL`), recording pending `delivered` order Emails for
 * their Purchases. Runs in its own discovery phase after `convergeShipmentsPage`
 * finishes the whole keyset so two packages of one Purchase are both linked
 * before `sole_open` delivery attribution runs.
 */
export async function convergeShipmentDeliveriesPage(
  db: Database,
  after: ShipmentId | null,
) {
  const size = 50;
  const rows = await getDb(db)
    .select({
      id: shipment.id,
      purchaseId: shipment.purchaseId,
    })
    .from(shipment)
    .where(
      and(
        notDeleted(shipment),
        isNotNull(shipment.purchaseId),
        after ? gt(shipment.id, after) : undefined,
      ),
    )
    .orderBy(shipment.id)
    .limit(size + 1);
  const hasMore = rows.length > size;
  const page = hasMore ? rows.slice(0, size) : rows;
  const purchaseIds = [
    ...new Set(page.flatMap((row) => (row.purchaseId ? [row.purchaseId] : []))),
  ];
  for (let start = 0; start < purchaseIds.length; start += CONVERGE_CHUNK) {
    const chunk = purchaseIds.slice(start, start + CONVERGE_CHUNK);
    await convergeDeliveredOrderMail(db, { purchaseIds: chunk });
  }
  return hasMore ? page.at(-1)!.id : null;
}

/** Shipments one `convergeShipmentsPage` / `convergeShipmentDeliveriesPage` lock hold converges. */
const CONVERGE_CHUNK = 10;

export async function editShipmentObservation(
  db: Database,
  raw: unknown,
  actor: ActorContext,
) {
  if (actor.runId)
    return constraintViolation(
      "Observation edits require an interactive member decision.",
    );
  const input = editShipmentObservationInput.parse(raw);
  return withMoneyLock(db, async (tdb) => {
    await lockShipmentWrites(tdb);
    const row = await canonicalShipment(tdb, input.shipmentId);
    const database = getDb(tdb);
    const [original] = await database
      .select()
      .from(shipmentObservation)
      .where(
        and(
          eq(shipmentObservation.id, input.observationId),
          eq(shipmentObservation.shipmentId, row.id),
        ),
      );
    if (!original)
      return constraintViolation(
        "The observation does not belong to this Shipment.",
      );
    const [capture] = await database
      .select()
      .from(shipmentSourceCapture)
      .where(eq(shipmentSourceCapture.id, original.sourceCaptureId));
    if (!capture)
      return constraintViolation("The retained source capture is missing.");
    if (capture.emailId) {
      const [owner] = await database
        .select({ id: email.id })
        .from(email)
        .innerJoin(ledgerParty, eq(ledgerParty.id, email.ledgerPartyId))
        .where(
          and(
            eq(email.id, capture.emailId),
            notDeleted(email),
            notDeleted(ledgerParty),
            eq(ledgerParty.userId, actor.userId),
          ),
        );
      if (!owner)
        return constraintViolation(
          "The member does not own this observation's Email source.",
        );
    } else if (capture.actorUserId !== actor.userId) {
      return constraintViolation(
        "The member does not own this observation's tracking capture.",
      );
    }
    const event = shipmentObservationInput.parse({
      ...original.event,
      ...input.patch,
    });
    if (!consistentShipmentEstimateBounds(event))
      return constraintViolation(
        "Estimate bounds require a delivery estimate dated at the last supplied bound.",
      );
    if (
      event.timeBasis === "notification_received" &&
      capture.source.kind === "tracking_page"
    )
      return constraintViolation(
        "Tracking pages do not have a notification receipt date.",
      );
    if (
      event.timeBasis === "notification_received" &&
      event.time.kind !== "date"
    )
      return constraintViolation(
        "Notification fallback uses its calendar date at date-only precision.",
      );
    const carrier = await carrierReference(
      tdb,
      event.carrierId,
      event.carrierName,
    );
    event.carrierId = carrier.code;
    const fingerprint = await canonicalDigest(event);
    const result = { shipmentId: parseShortcodeFor("shipment", row.shortcode) };
    if (original.supersededById) {
      const [successor] = await database
        .select()
        .from(shipmentObservation)
        .where(eq(shipmentObservation.id, original.supersededById));
      if (
        successor &&
        !successor.supersededById &&
        successor.fingerprint === fingerprint &&
        successor.memberReviewed
      )
        return result;
      return constraintViolation(
        "The observation was superseded; read the current revision before editing.",
      );
    }
    if (canonical(original.event) === canonical(event)) return result;
    const now = new Date();
    const revision = await insertShipmentObservationWithIdentity(tdb, {
      shipmentId: row.id,
      sourceCaptureId: original.sourceCaptureId,
      sourceKey: original.sourceKey,
      sourcePackageId: original.sourcePackageId,
      sourceEventKey: original.sourceEventKey,
      occurrenceKey: original.occurrenceKey,
      fingerprint,
      event,
      memberReviewed: true,
      firstSeenAt: now,
      lastSeenAt: now,
    });
    await supersedeShipmentObservationByIdWithIdentity(
      tdb,
      original.id,
      revision.id,
    );
    const memberships = await database
      .select()
      .from(shipmentObservationCapture)
      .where(eq(shipmentObservationCapture.observationId, original.id));
    if (memberships.length)
      await database.insert(shipmentObservationCapture).values(
        memberships.map((membership) => ({
          observationId: revision.id,
          captureId: membership.captureId,
          firstSeenAt: membership.firstSeenAt,
          lastSeenAt: membership.lastSeenAt,
        })),
      );
    await refreshShipmentSellers(tdb, [row.id]);
    await logAuditEntries(tdb, actor, [
      {
        entityKind: "shipment",
        entityId: row.id,
        action: "update",
        changes: {
          observation: { from: original.event, to: event },
          observationEvidence: {
            from: [await shipmentEvidenceRef(original.id)],
            to: [await shipmentEvidenceRef(revision.id)],
          },
        },
      },
    ]);
    return result;
  });
}

type ParcelItemInput = NonNullable<
  z.infer<typeof associateShipmentInput>["parcelItem"]
>;

// A whole-line assignment must be possible both when the member sees
// the proposal and when the writer rechecks under the money lock.
function claimedByAnotherParcel(target: ShipmentId | typeof shipment.id) {
  return sql<boolean>`exists (
    select 1 from "ShipmentItem" item
    join "Shipment" sibling on sibling.id = item."shipmentId"
    where sibling.id <> ${target} and ${notDeleted("sibling")}
      and (item."expenseId" = ${expense.id}
        or (item."expenseId" is null
          and sibling."purchaseId" = ${expense.purchaseId}
          and item."productId" = ${expense.productId}))
  )`;
}

function savedParcelItems(db: Database, id: ShipmentId) {
  return getDb(db)
    .select({
      expenseCode: expense.shortcode,
      productCode: product.shortcode,
      quantity: shipmentItem.quantity,
    })
    .from(shipmentItem)
    .leftJoin(expense, eq(expense.id, shipmentItem.expenseId))
    .leftJoin(product, eq(product.id, shipmentItem.productId))
    .where(eq(shipmentItem.shipmentId, id));
}

async function attachParcelBatch(
  db: Database,
  actor: ActorContext,
  row: typeof shipment.$inferSelect,
  items: NonNullable<z.infer<typeof associateShipmentInput>["parcelItems"]>,
) {
  const codes = items.map((i) => i.expenseId);
  if (
    !row.purchaseId ||
    row.purpose === "outgoing" ||
    row.purpose === "return" ||
    new Set(codes).size !== items.length ||
    new Set(items.map((i) => i.productId)).size !== items.length
  )
    return constraintViolation(
      "Select distinct whole lines on the linked parcel for this order.",
    );
  const q = getDb(db);
  const lines = await q
    .select({
      expenseCode: expense.shortcode,
      productCode: product.shortcode,
      quantity: expensePackCount(),
    })
    .from(expense)
    .innerJoin(product, eq(product.id, expense.productId))
    .where(
      and(
        inArray(expense.shortcode, codes),
        eq(expense.purchaseId, row.purchaseId),
        eq(expense.lineKind, "principal"),
        notDeleted(expense),
        notDeleted(product),
        sql`not ${claimedByAnotherParcel(row.id)}`,
      ),
    )
    .for("share");
  const matches = (
    rows: {
      expenseCode: string | null;
      productCode: string | null;
      quantity: number | null;
    }[],
  ) =>
    rows.length === items.length &&
    items.every((item) =>
      rows.some(
        (line) =>
          line.expenseCode === item.expenseId &&
          line.productCode === item.productId &&
          line.quantity === item.quantity,
      ),
    );
  if (!matches(lines))
    return constraintViolation(
      "Each parcel item must match an unclaimed complete Purchase line.",
    );
  const saved = await savedParcelItems(db, row.id).limit(items.length + 1);
  if (saved.length) {
    if (matches(saved)) return;
    return constraintViolation("The parcel already has contents.");
  }
  await setShipmentItemMemberships(db, {
    shipmentId: parseShortcodeFor("shipment", row.shortcode),
    items,
  });
  await recordParcelReceipt(db, actor, row, items, items.length);
}

async function associateParcelItem(
  db: Database,
  row: typeof shipment.$inferSelect,
  purchaseId: PurchaseId | null,
  item: ParcelItemInput,
  actor: ActorContext,
) {
  const q = getDb(db);
  // Read the saved codes even after a soft deletion. Removal only undoes
  // this exact membership, without restoring or editing the linked records.
  const [first, second] = await savedParcelItems(db, row.id).limit(2);
  const quantity = item.quantity ?? 1;
  const exact =
    !second &&
    first?.expenseCode === item.expenseId &&
    first.productCode === item.productId &&
    first.quantity === quantity;
  const removing = item.action === "remove";
  if (removing) {
    if (!first && row.purchaseId === purchaseId) return false;
    if (
      !exact ||
      !row.purchaseId ||
      (purchaseId && row.purchaseId !== purchaseId)
    )
      return constraintViolation(
        "The Shipment's Purchase or parcel items changed. Read the current Shipment before removing the item.",
      );
  } else {
    if (
      !purchaseId ||
      (row.purchaseId !== purchaseId &&
        (row.purchaseId || row.purchaseAssociationReviewed))
    )
      return constraintViolation(
        "Set or correct the Shipment's Purchase association explicitly before adding parcel items to a reviewed or differently associated Shipment.",
      );
    if (first && (!exact || row.purchaseId !== purchaseId))
      return constraintViolation(
        "The Shipment already has parcel items. Read the current Shipment before making changes.",
      );
    const expenseId = await resolveOrThrow(db, "expense", item.expenseId);
    const productId = await resolveOrThrow(db, "product", item.productId);
    const [line] = await q
      .select({
        purchaseId: expense.purchaseId,
        claimed: claimedByAnotherParcel(row.id),
      })
      .from(expense)
      .innerJoin(product, eq(product.id, expense.productId))
      .where(
        and(
          eq(expense.id, expenseId),
          eq(product.id, productId),
          eq(expensePackCount(), quantity),
          notDeleted(expense),
          notDeleted(product),
        ),
      )
      .for("share")
      .limit(1);
    if (!line?.purchaseId || (purchaseId && line.purchaseId !== purchaseId))
      return constraintViolation(
        "The parcel line must be a live Expense with the exact unit count for the selected Purchase and Product. Read the current line again.",
      );

    if (line.claimed)
      return constraintViolation(
        "Another Shipment already lists this Expense or an unscoped item for this Product on the same Purchase.",
      );
    if (exact) return false;
  }

  await setShipmentItemMemberships(db, {
    shipmentId: parseShortcodeFor("shipment", row.shortcode),
    items: removing
      ? []
      : [{ expenseId: item.expenseId, productId: item.productId, quantity }],
  });
  const membership = {
    expenseId: item.expenseId,
    productId: item.productId,
    quantity,
  };
  await logAuditEntries(db, actor, [
    {
      entityKind: "shipment",
      entityId: row.id,
      action: "update",
      changes: {
        parcelItem: {
          from: removing ? membership : null,
          to: removing ? null : membership,
        },
      },
    },
  ]);
  return true;
}

// A packing slip can cite the original or the handoff number. Require
// the exact stored spelling for proof. A normalized alias can only veto.
export async function associateShipment(
  db: Database,
  raw: unknown,
  actor: ActorContext,
) {
  const check = piPublicationCheck();
  if (actor.agentId?.startsWith("pi:") && !check)
    return constraintViolation("The Run has no approved Shipment assignment.");
  const input = associateShipmentInput.parse(raw);
  const operations = [
    input.parcelItem,
    input.parcelItems,
    input.undoShopItems,
    input.undoParcelItems,
  ].filter(Boolean);
  if (operations.length > 1)
    return constraintViolation("Choose one parcel operation.");
  if (
    operations.length &&
    (actor.runId ||
      actor.channel === "system" ||
      actor.agentId?.startsWith("pi:"))
  )
    return constraintViolation(
      "Parcel item association requires an interactive member decision.",
    );
  return withMoneyLock(db, async (tdb) => {
    await lockShipmentWrites(tdb);
    const row = await canonicalShipment(tdb, input.shipmentId);
    const purchaseId = await purchaseReference(tdb, input.purchaseId);
    if (actor.runId && check) {
      if (
        row.purchaseAssociationReviewed ||
        row.purchaseId ||
        !input.purchaseId ||
        !purchaseId
      )
        return constraintViolation(
          "A Run can only fill an unreviewed empty Shipment association.",
        );
      const sources = await getDb(tdb)
        .selectDistinct({
          id: shipmentSourceCapture.emailId,
          checksum: shipmentSourceCapture.checksum,
          currentChecksum: email.checksum,
        })
        .from(shipmentObservation)
        .innerJoin(
          shipmentSourceCapture,
          eq(shipmentSourceCapture.id, shipmentObservation.sourceCaptureId),
        )
        .leftJoin(
          email,
          and(eq(email.id, shipmentSourceCapture.emailId), notDeleted(email)),
        )
        .where(eq(shipmentObservation.shipmentId, row.id))
        .limit(21);
      const verified = [];
      for (const source of sources) {
        if (
          !source.id ||
          source.checksum !== source.currentChecksum ||
          sources.length > 20
        )
          break;
        const orders = await readEmailAcceptedSourceOrders(tdb, source.id);
        if (
          !orders.length ||
          orders.some(
            (order) =>
              order.purchaseDeleted ||
              order.purchaseId !== input.purchaseId ||
              order.source.checksum !== source.checksum,
          )
        )
          break;
        verified.push(source.id);
      }
      if (!sources.length || verified.length !== sources.length)
        throw new PiCohortEvidenceWait(
          "Waiting for all Shipment source messages to identify the same accepted Purchase. New order or tracking evidence reopens the association.",
        );
      await check([row.id, purchaseId, ...verified]);
    }
    if (actor.runId || actor.channel === "system")
      await assertShipmentAssociation(tdb, row.id, purchaseId);
    else await assertMemberShipmentAssociation(tdb, row, purchaseId);
    const entryKey = input.undoShopItems ?? input.undoParcelItems;
    if (entryKey || input.parcelItems) {
      if (purchaseId !== row.purchaseId || row.shortcode !== input.shipmentId)
        return constraintViolation(
          "Use the original Shipment and unchanged Purchase.",
        );
      if (input.parcelItems)
        await attachParcelBatch(tdb, actor, row, input.parcelItems);
      else if (entryKey)
        await undoParcelItems(
          tdb,
          actor,
          row,
          entryKey,
          input.undoShopItems ? "undoShopItems" : "undoParcelItems",
        );
      return { shipmentId: parseShortcodeFor("shipment", row.shortcode) };
    }
    if (input.parcelItem) {
      const changed = await associateParcelItem(
        tdb,
        row,
        purchaseId,
        input.parcelItem,
        actor,
      );
      if (!changed)
        return { shipmentId: parseShortcodeFor("shipment", row.shortcode) };
    } else if (row.purchaseId !== purchaseId) {
      const [orphan] = await getDb(tdb)
        .select({ id: shipmentItem.id })
        .from(shipmentItem)
        .innerJoin(expense, eq(expense.id, shipmentItem.expenseId))
        .where(
          and(
            eq(shipmentItem.shipmentId, row.id),
            purchaseId
              ? sql`${expense.purchaseId} IS DISTINCT FROM ${purchaseId}`
              : undefined,
          ),
        )
        .limit(1);
      if (orphan)
        return constraintViolation(
          "Correct the Shipment's expense-bound parcel items before changing its Purchase association.",
        );
    }
    if (
      !input.parcelItem ||
      row.purchaseId !== purchaseId ||
      !row.purchaseAssociationReviewed
    )
      await updateShipmentWhere(
        tdb,
        { purchaseId, purchaseAssociationReviewed: !actor.runId },
        eq(shipment.id, row.id),
        actor,
      );
    await recordChange(tdb, { kind: "source", categories: ["shipment"] });
    return { shipmentId: parseShortcodeFor("shipment", row.shortcode) };
  });
}

export async function mergeShipment(
  db: Database,
  raw: unknown,
  actor: ActorContext,
) {
  if (actor.runId)
    return constraintViolation(
      "Shipment merging requires an interactive member decision.",
    );
  const input = mergeShipmentInput.parse(raw);
  return withMoneyLock(db, async (tdb) => {
    await lockShipmentWrites(tdb);
    const source = await canonicalShipment(tdb, input.sourceId);
    const target = await canonicalShipment(tdb, input.targetId);
    if (source.id === target.id)
      return { shipmentId: parseShortcodeFor("shipment", target.shortcode) };
    if (shipmentPurposesDisagree(source.purpose, target.purpose))
      return constraintViolation(
        "Shipment directions disagree; explicitly correct the direction before merging.",
      );
    if (
      source.purchaseId &&
      target.purchaseId &&
      source.purchaseId !== target.purchaseId
    )
      return constraintViolation(
        "Shipments belong to different Purchases; explicitly correct the association before merging.",
      );
    if (
      source.purchaseAssociationReviewed &&
      target.purchaseAssociationReviewed &&
      source.purchaseId !== target.purchaseId
    )
      return constraintViolation(
        "Reviewed Shipment associations disagree; correct them before merging.",
      );
    const purchaseId = target.purchaseAssociationReviewed
      ? target.purchaseId
      : source.purchaseAssociationReviewed
        ? source.purchaseId
        : (target.purchaseId ?? source.purchaseId);
    if (purchaseId) {
      const [order] = await getDb(tdb)
        .select({ id: purchase.id })
        .from(purchase)
        .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)))
        .for("share");
      if (!order)
        return constraintViolation(
          "The merged Shipment's Purchase is no longer live.",
        );
    }
    await assertMemberShipmentAssociation(tdb, source, purchaseId);
    await assertMemberShipmentAssociation(tdb, target, purchaseId);
    const refs = [
      ...target.extraTrackingNumbers,
      ...source.extraTrackingNumbers,
    ];
    if (source.trackingNumber) {
      const carrierId = source.carrierId;
      const [carrier] = carrierId
        ? await getDb(tdb)
            .select()
            .from(vendor)
            .where(eq(vendor.id, carrierId))
            .limit(1)
        : [];
      refs.push({
        carrierId: carrier
          ? parseShortcodeFor("vendor", carrier.shortcode)
          : null,
        carrierName: carrier?.name ?? null,
        trackingNumber: source.trackingNumber,
      });
    }
    const mergedCarrierId =
      target.carrierId ??
      (!target.trackingNumber || target.trackingNumber === source.trackingNumber
        ? source.carrierId
        : null);
    await updateShipmentWhere(
      tdb,
      {
        purchaseId,
        notes: mergeNotes(target.notes, source.notes),
        carrierId: mergedCarrierId,
        trackingNumber: target.trackingNumber ?? source.trackingNumber,
        purpose: target.purpose === "unknown" ? source.purpose : target.purpose,
        purchaseAssociationReviewed:
          target.purchaseAssociationReviewed ||
          source.purchaseAssociationReviewed,
        extraTrackingNumbers: await deduplicateShipmentTrackingReferences(tdb, {
          trackingNumber: target.trackingNumber ?? source.trackingNumber,
          carrierId: mergedCarrierId,
          extraTrackingNumbers: refs,
        }),
      },
      eq(shipment.id, target.id),
      actor,
    );
    await reassignShipmentObservationsByShipmentWithIdentity(
      tdb,
      source.id,
      target.id,
    );
    await getDb(tdb)
      .update(shipmentSourcePackage)
      .set({ shipmentId: target.id })
      .where(eq(shipmentSourcePackage.shipmentId, source.id));
    await mergeTrackingRegistrations(tdb, {
      sourceId: source.id,
      targetId: target.id,
      at: new Date(),
    });
    await withTransaction(tdb, (tx) =>
      finalizeMerge(tx, {
        entity: "shipment",
        table: shipment,
        keepId: target.id,
        loserIds: [source.id],
        removal: "soft",
        actor,
        survivorChanges: { mergedFrom: { from: null, to: source.shortcode } },
      }),
    );
    await refreshShipmentSellers(tdb, [target.id]);
    await recordChange(tdb, { kind: "source", categories: ["shipment"] });
    return { shipmentId: parseShortcodeFor("shipment", target.shortcode) };
  });
}

export async function reassignShipmentEvidence(
  db: Database,
  raw: unknown,
  actor: ActorContext,
) {
  if (actor.runId)
    return constraintViolation(
      "Shipment evidence reassignment requires an interactive member decision.",
    );
  const input = reassignShipmentEvidenceInput.parse(raw);
  return withMoneyLock(db, async (tdb) => {
    await lockShipmentWrites(tdb);
    const target = await canonicalShipment(tdb, input.targetShipmentId);
    const [binding] = await getDb(tdb)
      .select()
      .from(shipmentSourcePackage)
      .where(eq(shipmentSourcePackage.id, input.sourcePackageId))
      .limit(1);
    if (!binding)
      return constraintViolation(
        "The source package identity no longer exists.",
      );
    if (binding.shipmentId === target.id)
      return { shipmentId: parseShortcodeFor("shipment", target.shortcode) };
    const [previous] = await getDb(tdb)
      .select({ shortcode: shipment.shortcode })
      .from(shipment)
      .where(eq(shipment.id, binding.shipmentId));
    if (!previous)
      return constraintViolation("The previous Shipment is missing.");
    const sources = await getDb(tdb)
      .select({ ownerId: email.ledgerPartyId })
      .from(shipmentObservation)
      .innerJoin(
        shipmentSourceCapture,
        eq(shipmentSourceCapture.id, shipmentObservation.sourceCaptureId),
      )
      .innerJoin(email, eq(email.id, shipmentSourceCapture.emailId))
      .where(eq(shipmentObservation.sourcePackageId, binding.id));
    for (const source of sources)
      await assertPurchaseSourceOwner(tdb, target.purchaseId, source.ownerId);
    await getDb(tdb)
      .update(shipmentSourcePackage)
      .set({ shipmentId: target.id })
      .where(eq(shipmentSourcePackage.id, binding.id));
    await reassignShipmentObservationsBySourcePackageWithIdentity(
      tdb,
      binding.id,
      target.id,
    );
    const [remaining] = await getDb(tdb)
      .select({ id: shipmentObservation.id })
      .from(shipmentObservation)
      .where(eq(shipmentObservation.shipmentId, binding.shipmentId))
      .limit(1);
    // An emptied source is the same historical package, not another live shell.
    if (!remaining)
      await mergeShipment(
        tdb,
        { sourceId: previous.shortcode, targetId: target.shortcode },
        actor,
      );
    else await refreshShipmentSellers(tdb, [target.id, binding.shipmentId]);
    await logAuditEntries(tdb, actor, [
      {
        entityKind: "shipment",
        entityId: target.id,
        action: "update",
        changes: {
          reassignedFromShipmentId: {
            from: previous.shortcode,
            to: target.shortcode,
          },
          sourcePackageId: { from: null, to: input.sourcePackageId },
        },
      },
    ]);
    await recordChange(tdb, { kind: "source", categories: ["shipment"] });
    return { shipmentId: parseShortcodeFor("shipment", target.shortcode) };
  });
}

/** Ordinary carrier and extra-reference edits share the Shipment identity writer and audit history. */
export async function editShipmentReferences(
  db: Database,
  inputs: readonly {
    shipmentId: ShortcodeFor<"shipment">;
    carrierId?: ShortcodeFor<"vendor"> | null;
    extraTrackingNumbers?: ShipmentExtraTrackingNumberRemovals;
  }[],
  actor: ActorContext,
) {
  if (!inputs.length) return;
  if (actor.runId || actor.channel === "system")
    return constraintViolation(
      `${inputs[0]!.shipmentId}: Carrier and tracking reference edits require an interactive member request; automated changes use source intake.`,
    );
  return withMoneyLock(db, async (tdb) => {
    await lockShipmentWrites(tdb);
    const q = getDb(tdb);
    const identities = await q
      .select({ id: entityIdentity.id, code: entityIdentity.shortcode })
      .from(entityIdentity)
      .where(
        and(
          sql`${entityIdentity.shortcode} = ANY(${columnArrayParam(inputs.map((input) => input.shipmentId))})`,
          eq(entityIdentity.kind, "shipment"),
          isNull(entityIdentity.deletedAt),
          isNull(entityIdentity.mergedIntoId),
        ),
      );
    const ids = new Map(
      identities.map((identity) => [identity.code, identity.id]),
    );
    for (const input of inputs)
      if (!ids.has(input.shipmentId))
        return constraintViolation(
          `${input.shipmentId}: The Shipment is missing, deleted or merged; use its current SHIP reference for writes.`,
        );
    const rows = await q
      .select()
      .from(shipment)
      .where(
        and(
          sql`${shipment.id} = ANY(${columnArrayParam([...ids.values()])})`,
          notDeleted(shipment),
        ),
      )
      .orderBy(shipment.id)
      .for("update");
    const byId = new Map<string, typeof shipment.$inferSelect>(
      rows.map((row) => [row.id, row]),
    );
    const carriers = new Map<
      ShortcodeFor<"vendor"> | null,
      Awaited<ReturnType<typeof carrierReference>>
    >();
    for (const input of inputs) {
      if (input.carrierId === undefined || carriers.has(input.carrierId))
        continue;
      try {
        carriers.set(
          input.carrierId,
          await carrierReference(tdb, input.carrierId, null),
        );
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        throw createAppError(
          error.reason,
          `${input.shipmentId}: ${error.message}`,
          error,
        );
      }
    }
    const carrierIds = rows.flatMap((row) =>
      row.carrierId ? [row.carrierId] : [],
    );
    const vendors = carrierIds.length
      ? await q
          .select({ id: vendor.id, code: vendor.shortcode })
          .from(vendor)
          .where(sql`${vendor.id} = ANY(${columnArrayParam(carrierIds)})`)
      : [];
    const codes = new Map(vendors.map((v) => [v.id, v.code]));
    const edits = [];
    for (const input of inputs) {
      const row = byId.get(ids.get(input.shipmentId)!);
      if (!row)
        return constraintViolation(
          `${input.shipmentId}: The Shipment is no longer available.`,
        );
      const carrier =
        input.carrierId === undefined
          ? undefined
          : carriers.get(input.carrierId)!;
      const carrierId = carrier ? carrier.id : row.carrierId;
      const code = carrier
        ? carrier.code
        : carrierId
          ? codes.get(carrierId)
          : null;
      // Removal is a member decision; only source intake can establish a new reference
      // and its identity checks. A carrier edit alone removes no distinct reference.
      const current = new Set(
        row.extraTrackingNumbers.map(shipmentTrackingReferenceKey),
      );
      const removed = new Set<string>();
      for (const { key } of input.extraTrackingNumbers ?? []) {
        const identity = shipmentTrackingReferenceKey(key);
        if (!current.has(identity))
          throw createAppError(
            "COLLECTION_PATCH_PRECONDITION_FAILED",
            `${input.shipmentId}: Shipment extraTrackingNumbers has no "${key.trackingNumber}" under carrier ${key.carrierId ?? "unknown"} to remove; nothing changed.`,
          );
        removed.add(identity);
      }
      // A reference the new primary covers is no longer a separate handoff, and the
      // replaced carrier is not retained as one.
      const extraTrackingNumbers = distinctTrackingReferences(
        {
          trackingNumber: row.trackingNumber,
          extraTrackingNumbers: row.extraTrackingNumbers.filter(
            (ref) => !removed.has(shipmentTrackingReferenceKey(ref)),
          ),
        },
        code ?? undefined,
      );
      if (
        carrierId !== row.carrierId ||
        canonical(extraTrackingNumbers) !== canonical(row.extraTrackingNumbers)
      )
        edits.push({ row, values: { carrierId, extraTrackingNumbers } });
    }
    if (!edits.length) return;
    await updateShipmentRows(tdb, edits, actor);
    await recordChange(tdb, { kind: "source", categories: ["shipment"] });
  });
}
