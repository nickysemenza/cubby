import type { ActorContext } from "@cubby/schemas/context";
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
  editShipmentObservationInput,
  shipmentObservationInput,
  type RecordShipmentEvidenceInput,
} from "@cubby/schemas/shipment-evidence";
import { type ShipmentExtraTrackingNumberRemovals } from "@cubby/schemas/shipment-fields";
import { and, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  piPublicationCheck,
  PiCohortEvidenceWait,
} from "~/server/db/pi-write-context";
import {
  shipment,
  shipmentObservation,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentObservationCapture,
  email,
  ledgerParty,
  purchase,
  vendor,
} from "~/server/db/schema";
import { readEmailAcceptedSourceOrders } from "~/server/domains/email/repo/email-purchase-associations";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";
import { readEmailMailKeys } from "~/server/domains/purchase-import/repo/mail-rule-evidence";
import { matchingOrderIdSql } from "~/server/domains/purchase-money/repo/order-identity-sql";
import {
  carrierCaptureEvidence,
  deliveryFieldCodes,
} from "~/server/domains/shipment/repo/carrier-evidence";
import { updateShipmentWhere } from "~/server/domains/shipment/repo/shipment-mutations";
import { constraintViolation, createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { requestDerivedForWrite } from "~/server/generic/derived/repo/rebuild";
import { finalizeMerge, mergeNotes } from "~/server/generic/merge/repo/core";

import {
  deduplicateShipmentTrackingReferences,
  shipmentTrackingReferenceKey,
} from "./carrier-references";
import {
  assertPurchaseSourceOwner,
  assertShipmentAssociation,
  canonical,
  canonicalDigest,
  carrierReference,
  lockShipmentWrites,
  processShipmentPacket,
  purchaseReference,
  retainedRecordInput,
  retainSourceCapture,
  shipmentPurposesDisagree,
  type PacketState,
  type ShipmentWriterInput,
} from "./evidence-intake";
import { canonicalShipment } from "./timeline";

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

/** Only retained order extraction ingestion uses this boundary; public records require provenance. */
export async function recordRetainedShipmentEvidence(
  db: Database,
  raw: z.input<typeof retainedRecordInput>,
  actor: ActorContext,
) {
  return writeShipmentEvidence(db, retainedRecordInput.parse(raw), actor);
}

async function writeShipmentEvidence(
  db: Database,
  input: ShipmentWriterInput,
  actor: ActorContext,
  authority?: "discovery",
) {
  return withMoneyLock(db, async (tdb) => {
    await lockShipmentWrites(tdb);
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
      shipmentIds: [],
      unresolvedPackages: [],
      insertedObservations: 0,
      repeatedObservations: 0,
    };
    for (const submitted of input.shipments)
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
    if (emailId)
      await recordShipmentOrderId(tdb, {
        emailId,
        purchaseId,
        shipmentIds: [...new Set(state.shipmentIds)],
      });
    return {
      shipmentIds: [...new Set(state.shipmentIds)],
      insertedObservations: state.insertedObservations,
      repeatedObservations: state.repeatedObservations,
      unresolvedPackages: state.unresolvedPackages,
    };
  });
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
  let orderId = linked?.orderId ?? null;
  if (!orderId) {
    const [message] = await database
      .select({
        orderMailId: email.orderMailId,
        ledgerPartyId: email.ledgerPartyId,
      })
      .from(email)
      .where(eq(email.id, input.emailId));
    const [original] = message?.orderMailId
      ? await readRetainedMail(db, {
          ledgerPartyIds: [message.ledgerPartyId],
          orderMailIds: [message.orderMailId],
        })
      : [];
    const keys = original
      ? (await readEmailMailKeys(db, original)).orderKeys
      : [];
    orderId = keys.length === 1 ? keys[0]! : null;
  }
  if (!orderId) return;
  const recorded = await updateShipmentWhere(
    db,
    { orderId },
    and(
      inArray(shipment.shortcode, [...input.shipmentIds]),
      isNull(shipment.orderId),
      notDeleted(shipment),
    ),
  ).then((rows) => rows.map((row) => ({ id: row.id })));
  if (!recorded.length) return;
  await linkShipmentsByOrderId(
    db,
    recorded.map((row) => row.id),
  );
}

/**
 * Unlinked, unreviewed Shipments whose order number names exactly one live
 * Purchase join it: the same normalized order id, at the Vendor its source
 * Emails attribute when they name one, owned by those Emails' member.
 */
async function linkShipmentsByOrderId(
  db: Database,
  shipmentIds: readonly ShipmentId[],
) {
  if (!shipmentIds.length) return;
  const database = getDb(db);
  const matching = database
    .select({
      id: purchase.id,
      vendorId: purchase.vendorId,
      vendorAccountId: purchase.vendorAccountId,
    })
    .from(purchase)
    .where(
      and(
        matchingOrderIdSql(purchase.orderId, shipment.orderId),
        notDeleted(purchase),
      ),
    )
    .offset(0)
    .as("matching_purchase");
  const candidates = await database
    .select({
      shipmentId: shipment.id,
      purchaseId: sql<PurchaseId>`(array_agg(DISTINCT ${matching.id}))[1]`,
    })
    .from(shipment)
    .innerJoinLateral(matching, sql`true`)
    .where(
      and(
        isNull(shipment.purchaseId),
        eq(shipment.purchaseAssociationReviewed, false),
        isNotNull(shipment.orderId),
        notDeleted(shipment),
        sql`${shipment.id} = ANY(${uuidArrayParam(shipmentIds)})`,
        // Order numbers are only unique per Vendor: a source Email must name
        // the Purchase's Vendor, and any source Vendor or member that
        // disagrees blocks the link.
        sql`EXISTS (
          SELECT 1 FROM ${shipmentObservation} observation
          JOIN ${shipmentSourceCapture} capture ON capture.id = observation."sourceCaptureId"
          JOIN ${email} source_email ON source_email.id = capture."emailId"
          JOIN "OrderMail" original ON original.id = source_email."orderMailId"
          WHERE observation."shipmentId" = ${shipment.id} AND ${notDeleted("source_email")}
            AND original."vendorId" = ${matching.vendorId}
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${shipmentObservation} observation
          JOIN ${shipmentSourceCapture} capture ON capture.id = observation."sourceCaptureId"
          JOIN ${email} source_email ON source_email.id = capture."emailId"
          LEFT JOIN "OrderMail" original ON original.id = source_email."orderMailId"
          LEFT JOIN "VendorAccount" account ON account.id = ${matching.vendorAccountId} AND ${notDeleted("account")}
          WHERE observation."shipmentId" = ${shipment.id} AND ${notDeleted("source_email")}
            AND ((original."vendorId" IS NOT NULL AND original."vendorId" IS DISTINCT FROM ${matching.vendorId})
              OR (account."ledgerPartyId" IS NOT NULL AND account."ledgerPartyId" <> source_email."ledgerPartyId"))
        )`,
      ),
    )
    .groupBy(shipment.id)
    .having(sql`count(DISTINCT ${matching.id}) = 1`);
  let linked = false;
  for (const candidate of candidates) {
    const [row] = await updateShipmentWhere(
      db,
      { purchaseId: candidate.purchaseId },
      and(
        eq(shipment.id, candidate.shipmentId),
        isNull(shipment.purchaseId),
        eq(shipment.purchaseAssociationReviewed, false),
      ),
    ).then((rows) => rows.map((row) => ({ id: row.id })));
    if (!row) continue;
    linked = true;
  }
  if (linked)
    await recordChange(db, { kind: "source", categories: ["shipment"] });
}

/** Bound late linking by Shipment UUIDs, even when a page has no eligible link. */
export async function linkShipmentsByOrderIdPage(
  db: Database,
  after: ShipmentId | null,
  _claim?: { deadline?: Date },
) {
  return withMoneyLock(db, async (tx) => {
    const size = 50;
    // includes-deleted: page by primary key before evaluating linking eligibility.
    const page = await getDb(tx)
      .select({ id: shipment.id })
      .from(shipment)
      .where(after ? gt(shipment.id, after) : undefined)
      .orderBy(shipment.id)
      .limit(size);
    await linkShipmentsByOrderId(
      tx,
      page.map(({ id }) => id),
    );
    return page.length === size ? page.at(-1)!.id : null;
  });
}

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
    const [revision] = await database
      .insert(shipmentObservation)
      .values({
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
      })
      .returning();
    if (!revision) throw new Error("Observation revision was not retained.");
    await database
      .update(shipmentObservation)
      .set({ supersededById: revision.id })
      .where(eq(shipmentObservation.id, original.id));
    await requestDerivedForWrite(tdb, {
      table: "ShipmentObservation",
      entity: "shipment",
      ids: [revision.id, original.id],
      columns: ["event", "shipmentId", "supersededById"],
      created: true,
    });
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
    await logAuditEntries(tdb, actor, [
      {
        entityKind: "shipment",
        entityId: row.id,
        action: "update",
        changes: {
          observation: { from: original.event, to: event },
          observationRevision: { from: original.id, to: revision.id },
        },
      },
    ]);
    return result;
  });
}

export async function associateShipment(
  db: Database,
  raw: unknown,
  actor: ActorContext,
) {
  const check = piPublicationCheck();
  if (actor.agentId?.startsWith("pi:") && !check)
    return constraintViolation("The Run has no approved Shipment assignment.");
  const input = associateShipmentInput.parse(raw);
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
    await assertShipmentAssociation(tdb, row.id, purchaseId);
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
    await assertShipmentAssociation(tdb, source.id, purchaseId);
    await assertShipmentAssociation(tdb, target.id, purchaseId);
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
    const moved = await getDb(tdb)
      .update(shipmentObservation)
      .set({ shipmentId: target.id })
      .where(eq(shipmentObservation.shipmentId, source.id))
      .returning({ id: shipmentObservation.id });
    await requestDerivedForWrite(tdb, {
      table: "ShipmentObservation",
      entity: "shipment",
      ids: moved.map((row) => row.id),
      columns: ["shipmentId"],
      before: moved.map((row) => ({ id: row.id, shipmentId: source.id })),
    });
    await getDb(tdb)
      .update(shipmentSourcePackage)
      .set({ shipmentId: target.id })
      .where(eq(shipmentSourcePackage.shipmentId, source.id));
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
    const reassigned = await getDb(tdb)
      .update(shipmentObservation)
      .set({ shipmentId: target.id })
      .where(eq(shipmentObservation.sourcePackageId, binding.id))
      .returning({ id: shipmentObservation.id });
    // Both the target and the Shipment the evidence left re-derive.
    await requestDerivedForWrite(tdb, {
      table: "ShipmentObservation",
      entity: "shipment",
      ids: reassigned.map((row) => row.id),
      columns: ["shipmentId"],
      before: reassigned.map((row) => ({
        id: row.id,
        shipmentId: binding.shipmentId,
      })),
    });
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
  input: {
    shipmentId: ShortcodeFor<"shipment">;
    carrierId?: ShortcodeFor<"vendor"> | null;
    extraTrackingNumbers?: ShipmentExtraTrackingNumberRemovals;
  },
  actor: ActorContext,
) {
  if (actor.runId || actor.channel === "system")
    return constraintViolation(
      "Carrier and tracking reference edits require an interactive member request; automated changes use source intake.",
    );
  return withMoneyLock(db, async (tdb) => {
    await lockShipmentWrites(tdb);
    const row = await canonicalShipment(tdb, input.shipmentId);
    const carrierId =
      input.carrierId === undefined
        ? row.carrierId
        : (await carrierReference(tdb, input.carrierId, null)).id;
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
          `Shipment extraTrackingNumbers has no "${key.trackingNumber}" under carrier ${key.carrierId ?? "unknown"} to remove; nothing changed.`,
        );
      removed.add(identity);
    }
    // A reference the new primary covers is no longer a separate handoff, and the
    // replaced carrier is not retained as one.
    const extraTrackingNumbers = await deduplicateShipmentTrackingReferences(
      tdb,
      {
        trackingNumber: row.trackingNumber,
        carrierId,
        extraTrackingNumbers: row.extraTrackingNumbers.filter(
          (ref) => !removed.has(shipmentTrackingReferenceKey(ref)),
        ),
      },
    );
    const changes = {
      ...(carrierId === row.carrierId
        ? {}
        : { carrierId: { from: row.carrierId, to: carrierId } }),
      ...(canonical(extraTrackingNumbers) ===
      canonical(row.extraTrackingNumbers)
        ? {}
        : {
            extraTrackingNumbers: {
              from: row.extraTrackingNumbers,
              to: extraTrackingNumbers,
            },
          }),
    };
    const shipmentId = parseShortcodeFor("shipment", row.shortcode);
    if (!Object.keys(changes).length) return { shipmentId };
    await updateShipmentWhere(
      tdb,
      { carrierId, extraTrackingNumbers },
      eq(shipment.id, row.id),
      actor,
    );
    await recordChange(tdb, { kind: "source", categories: ["shipment"] });
    return { shipmentId };
  });
}
