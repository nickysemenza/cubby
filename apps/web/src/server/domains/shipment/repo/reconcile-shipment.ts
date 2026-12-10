import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  shipmentExtraTrackingNumbers,
  shipmentPurpose,
} from "@cubby/schemas/shipment-fields";
import { generateShortcode } from "@cubby/shared";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  purchase,
  shipment,
  shipmentPackageObservation,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { requestDerivedForWrite } from "~/server/generic/derived/repo/rebuild";

const shipmentHeaderSchema = z.object({
  name: z.string(),
  purchaseId: z.string().nullable().optional(),
  carrierId: z.string().nullable().optional(),
  trackingNumber: z.string().nullable().optional(),
  extraTrackingNumbers: shipmentExtraTrackingNumbers.optional(),
  purpose: shipmentPurpose.optional(),
  orderId: z.string().nullable().optional(),
  purchaseAssociationReviewed: z.boolean().optional(),
  notes: z.string().nullable().optional(),
});

const SHIPMENT_EDITABLE_FIELDS = [
  "name",
  "purchaseId",
  "carrierId",
  "trackingNumber",
  "extraTrackingNumbers",
  "purpose",
  "orderId",
  "purchaseAssociationReviewed",
  "notes",
] as const;

export type ReconcileShipmentResult =
  | { kind: "skipped"; reason: "rejected" | "missing_name" }
  | { kind: "created"; id: string; shortcode: string }
  | { kind: "updated"; id: string; shortcode: string; changed: boolean };

async function resolvePurchaseId(
  db: Database,
  raw: string | null | undefined,
): Promise<typeof shipment.$inferInsert.purchaseId> {
  if (!raw) return null;
  if (raw.startsWith("PUR-")) {
    const [row] = await repositoryQueries(db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(and(eq(purchase.shortcode, raw), notDeleted(purchase)))
      .limit(1);
    return row?.id ?? null;
  }
  return parseEntityId("purchase", raw);
}

async function resolveVendorId(
  db: Database,
  raw: string | null | undefined,
): Promise<typeof shipment.$inferInsert.carrierId> {
  if (!raw) return null;
  if (raw.startsWith("VEN-")) {
    const [row] = await repositoryQueries(db)
      .select({ id: vendor.id })
      .from(vendor)
      .where(and(eq(vendor.shortcode, raw), notDeleted(vendor)))
      .limit(1);
    return row?.id ?? null;
  }
  return parseEntityId("vendor", raw);
}

async function overlayShipmentDecisions(
  tx: Database,
  shipmentId: string,
  mergedRaw: Record<string, unknown>,
): Promise<"rejected" | "ok"> {
  const decisions = await repositoryQueries(tx)
    .select()
    .from(decision)
    .where(eq(decision.subject, `shipment:${shipmentId}`))
    .orderBy(desc(decision.at), desc(decision.id));

  const latestByChannelSlot = new Map<string, typeof decision.$inferSelect>();
  for (const row of decisions) {
    const key = `${row.channel}:${row.slot}`;
    if (!latestByChannelSlot.has(key)) latestByChannelSlot.set(key, row);
  }
  if (latestByChannelSlot.get("rejection:")?.kind === "reject") {
    return "rejected";
  }
  for (const field of SHIPMENT_EDITABLE_FIELDS) {
    const chosen = latestByChannelSlot.get(`assignment:${field}`);
    if (!chosen) continue;
    if (chosen.kind === "none") mergedRaw[field] = null;
    else if (chosen.kind === "set") mergedRaw[field] = chosen.value;
  }
  return "ok";
}

function buildParsedShipmentHeader(
  mergedRaw: Record<string, unknown>,
  existing: typeof shipment.$inferSelect | undefined,
) {
  const pick = <K extends keyof typeof shipment.$inferSelect>(
    field: K,
    fallback: unknown,
  ) =>
    field in mergedRaw ? mergedRaw[field] : (existing?.[field] ?? fallback);
  return shipmentHeaderSchema.safeParse({
    name: pick("name", undefined),
    purchaseId: pick("purchaseId", null),
    carrierId: pick("carrierId", null),
    trackingNumber: pick("trackingNumber", null),
    extraTrackingNumbers: pick("extraTrackingNumbers", []),
    purpose: pick("purpose", "incoming"),
    orderId: pick("orderId", null),
    purchaseAssociationReviewed: pick("purchaseAssociationReviewed", false),
    notes: pick("notes", null),
  });
}

/**
 * Direct transactional replacement for `shipmentEvent` reconciler (ADR 0036).
 * Reads `ShipmentPackageObservation` rows for `scopeKey` in observation order,
 * overlays member `Decision` assignments, and upserts the `Shipment` with an
 * `AuditLog` entry under the transaction money lock.
 */
export async function reconcileShipment(
  db: Database,
  scopeKey: string,
  options?: {
    existingShipmentId?: string | null;
    actor?: ActorContext;
  },
): Promise<ReconcileShipmentResult> {
  const actor = options?.actor ?? systemActor();
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const observations = await q
      .select()
      .from(shipmentPackageObservation)
      .where(eq(shipmentPackageObservation.scopeKey, scopeKey))
      .orderBy(
        asc(shipmentPackageObservation.createdAt),
        asc(shipmentPackageObservation.id),
      );

    if (observations.length === 0 && !options?.existingShipmentId) {
      return { kind: "skipped", reason: "missing_name" };
    }

    const mergedRaw: Record<string, unknown> = {};
    for (const obs of observations) {
      const parsed = shipmentHeaderSchema.partial().safeParse(obs.values);
      if (parsed.success) {
        Object.assign(mergedRaw, parsed.data);
      }
    }

    let existing: typeof shipment.$inferSelect | undefined;
    if (options?.existingShipmentId) {
      const id = parseEntityId("shipment", options.existingShipmentId);
      [existing] = await q
        .select()
        .from(shipment)
        .where(and(eq(shipment.id, id), notDeleted(shipment)))
        .limit(1);
    }
    const candidateTracking =
      typeof mergedRaw.trackingNumber === "string" &&
      mergedRaw.trackingNumber.trim()
        ? mergedRaw.trackingNumber.trim()
        : null;
    if (!existing && candidateTracking) {
      [existing] = await q
        .select()
        .from(shipment)
        .where(
          and(
            eq(shipment.trackingNumber, candidateTracking),
            notDeleted(shipment),
          ),
        )
        .limit(1);
    }

    if (existing) {
      const verdict = await overlayShipmentDecisions(
        tx,
        existing.id,
        mergedRaw,
      );
      if (verdict === "rejected") {
        return { kind: "skipped", reason: "rejected" };
      }
    }

    const parsedHeader = buildParsedShipmentHeader(mergedRaw, existing);

    if (!parsedHeader.success || !parsedHeader.data.name.trim()) {
      return { kind: "skipped", reason: "missing_name" };
    }

    const finalValues = {
      name: parsedHeader.data.name,
      purchaseId: await resolvePurchaseId(tx, parsedHeader.data.purchaseId),
      carrierId: await resolveVendorId(tx, parsedHeader.data.carrierId),
      trackingNumber: parsedHeader.data.trackingNumber ?? null,
      extraTrackingNumbers: parsedHeader.data.extraTrackingNumbers ?? [],
      purpose: parsedHeader.data.purpose ?? "incoming",
      orderId: parsedHeader.data.orderId ?? null,
      purchaseAssociationReviewed:
        parsedHeader.data.purchaseAssociationReviewed ?? false,
      notes: parsedHeader.data.notes ?? null,
    };

    if (existing) {
      const changes = computeChanges(existing, finalValues, [
        ...SHIPMENT_EDITABLE_FIELDS,
      ]);
      if (!changes) {
        return {
          kind: "updated",
          id: existing.id,
          shortcode: existing.shortcode,
          changed: false,
        };
      }
      await q
        .update(shipment)
        .set({
          ...finalValues,
          updatedAt: new Date(),
        })
        .where(eq(shipment.id, existing.id));
      await logAuditEntry(tx, actor, {
        entityKind: "shipment",
        entityId: existing.id,
        action: "update",
        changes,
      });
      await requestDerivedForWrite(tx, {
        table: "Shipment",
        entity: "shipment",
        ids: [existing.id],
        columns: Object.keys(changes),
      });
      return {
        kind: "updated",
        id: existing.id,
        shortcode: existing.shortcode,
        changed: true,
      };
    }

    const created = await repositoryTransaction(tx, async (innerTx) =>
      insertPayloadWithIdentity(innerTx, shipment, "shipment", {
        shortcode: generateShortcode("shipment"),
        ...finalValues,
      }),
    );

    await logAuditEntry(tx, actor, {
      entityKind: "shipment",
      entityId: created.id,
      action: "create",
      changes: computeChanges<Record<string, unknown>>({}, finalValues, [
        ...SHIPMENT_EDITABLE_FIELDS,
      ]),
    });
    await requestDerivedForWrite(tx, {
      table: "Shipment",
      entity: "shipment",
      ids: [created.id],
      columns: Object.keys(finalValues),
      created: true,
    });

    return {
      kind: "created",
      id: created.id,
      shortcode: created.shortcode,
    };
  });
}
