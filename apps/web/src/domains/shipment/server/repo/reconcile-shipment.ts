import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  shipmentExtraTrackingNumbers,
  shipmentPurpose,
} from "@cubby/schemas/shipment-fields";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import {
  insertShipmentWithIdentity,
  updateShipmentRowWithIdentity,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyScope } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  purchase,
  shipment,
  shipmentPackageObservation,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  resolveEntityIdentity,
  resolveEntityIdentityById,
} from "~/server/entity-kernel/repo/entity-identity";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";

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
  const q = repositoryQueries(db);
  const initial = raw.startsWith("PUR-")
    ? await resolveEntityIdentity(db, raw)
    : await resolveEntityIdentityById(db, parseEntityId("purchase", raw));

  if (initial.state === "missing") {
    const [live] = await q
      .select({ id: purchase.id })
      .from(purchase)
      .where(
        and(
          raw.startsWith("PUR-")
            ? eq(purchase.shortcode, raw)
            : eq(purchase.id, parseEntityId("purchase", raw)),
          notDeleted(purchase),
        ),
      )
      .limit(1);
    return live?.id ?? null;
  }

  let current: Awaited<ReturnType<typeof resolveEntityIdentityById>> = initial;
  const visited = new Set<string>();
  for (let hop = 0; hop < 8 && current.state === "redirected"; hop += 1) {
    if (current.kind !== "purchase" || visited.has(current.canonicalId)) {
      return null;
    }
    visited.add(current.canonicalId);
    current = await resolveEntityIdentityById(db, current.canonicalId);
  }

  if (current.state !== "live" || current.kind !== "purchase") {
    return null;
  }

  const candidateId = parseEntityId("purchase", current.id);
  const [live] = await q
    .select({ id: purchase.id })
    .from(purchase)
    .where(and(eq(purchase.id, candidateId), notDeleted(purchase)))
    .limit(1);
  return live?.id ?? null;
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
  return applyShipmentDecisions(decisions, mergedRaw);
}

/** Overlays one Shipment's Decisions, newest first, on its observed header. */
function applyShipmentDecisions(
  decisions: readonly (typeof decision.$inferSelect)[],
  mergedRaw: Record<string, unknown>,
): "rejected" | "ok" {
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

/** Observed header values in order; a later observation of a field wins. */
function mergeObservedHeaders(values: readonly unknown[]) {
  const merged: Record<string, unknown> = {};
  for (const observed of values) {
    const parsed = shipmentHeaderSchema.partial().safeParse(observed);
    if (parsed.success) Object.assign(merged, parsed.data);
  }
  return merged;
}

/**
 * A repeat may omit its header observation when the same package already
 * recorded those values and appending them would leave the underlying header
 * unchanged, even after a member releases an override.
 */
export async function settledShipmentHeaders(
  db: Database,
  candidates: readonly {
    row: typeof shipment.$inferSelect;
    sourceKey: string;
    packageKey: string;
  }[],
): Promise<Set<string>> {
  if (!candidates.length) return new Set();
  const q = repositoryQueries(db);
  const scopeKeys = candidates.map(({ row }) => `shipment:${row.id}`);
  const initialKeys = candidates.map(
    ({ sourceKey, packageKey }) => `${sourceKey}:${packageKey}`,
  );
  // Repeated polls retained the same values many times; the last of each decides.
  const latest = q
    .selectDistinctOn(
      [
        shipmentPackageObservation.scopeKey,
        shipmentPackageObservation.sourceKey,
        shipmentPackageObservation.packageKey,
        shipmentPackageObservation.manual,
        shipmentPackageObservation.values,
      ],
      {
        id: shipmentPackageObservation.id,
        scopeKey: shipmentPackageObservation.scopeKey,
        sourceKey: shipmentPackageObservation.sourceKey,
        packageKey: shipmentPackageObservation.packageKey,
        manual: shipmentPackageObservation.manual,
        values: shipmentPackageObservation.values,
        createdAt: shipmentPackageObservation.createdAt,
      },
    )
    .from(shipmentPackageObservation)
    .where(
      inArray(shipmentPackageObservation.scopeKey, [
        ...scopeKeys,
        ...initialKeys,
      ]),
    )
    .orderBy(
      shipmentPackageObservation.scopeKey,
      shipmentPackageObservation.sourceKey,
      shipmentPackageObservation.packageKey,
      shipmentPackageObservation.manual,
      shipmentPackageObservation.values,
      desc(shipmentPackageObservation.createdAt),
      desc(shipmentPackageObservation.id),
    )
    .as("latest");
  const observations = groupBy(
    await q
      .select()
      .from(latest)
      .orderBy(asc(latest.createdAt), asc(latest.id)),
    (row) => row.scopeKey,
  );
  const decisions = groupBy(
    await q
      .select()
      .from(decision)
      .where(inArray(decision.subject, scopeKeys))
      .orderBy(desc(decision.at), desc(decision.id)),
    (row) => row.subject,
  );
  return new Set(
    candidates.flatMap(({ row, sourceKey, packageKey }) => {
      const key = `shipment:${row.id}`;
      const retained = observations[key] ?? [];
      const merged = mergeObservedHeaders(
        retained.map((observed) => observed.values),
      );
      const projection = {
        purchaseId: row.purchaseId,
        carrierId: row.carrierId,
        trackingNumber: row.trackingNumber,
        extraTrackingNumbers: row.extraTrackingNumbers,
      };
      const fields = Object.keys(projection);
      const equivalent = [
        ...retained,
        ...(observations[`${sourceKey}:${packageKey}`] ?? []),
      ].some((observed) => {
        if (
          observed.sourceKey !== sourceKey ||
          observed.packageKey !== packageKey ||
          observed.manual
        )
          return false;
        const values = shipmentHeaderSchema
          .partial()
          .safeParse(observed.values).data;
        return (
          values &&
          !computeChanges<Record<string, unknown>>(values, projection, fields)
        );
      });
      if (
        !equivalent ||
        computeChanges<Record<string, unknown>>(
          merged,
          projection,
          fields.filter((field) => field in merged),
        )
      )
        return [];
      if (applyShipmentDecisions(decisions[key] ?? [], merged) === "rejected")
        return [];
      const header = buildParsedShipmentHeader(merged, row);
      if (!header.success || !header.data.name.trim()) return [];
      const changes = computeChanges<Record<string, unknown>>(
        row,
        {
          name: header.data.name,
          purchaseId: header.data.purchaseId ?? null,
          carrierId: header.data.carrierId ?? null,
          trackingNumber: header.data.trackingNumber ?? null,
          extraTrackingNumbers: header.data.extraTrackingNumbers ?? [],
          purpose: header.data.purpose ?? "incoming",
          orderId: header.data.orderId ?? null,
          purchaseAssociationReviewed:
            header.data.purchaseAssociationReviewed ?? false,
          notes: header.data.notes ?? null,
        },
        [...SHIPMENT_EDITABLE_FIELDS],
      );
      return changes ? [] : [row.id];
    }),
  );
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
  return withMoneyScope(db, [], async (tx) => {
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

    const mergedRaw = mergeObservedHeaders(
      observations.map((obs) => obs.values),
    );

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
      await updateShipmentRowWithIdentity(tx, existing.id, {
        ...finalValues,
        updatedAt: new Date(),
      });
      await logAuditEntry(tx, actor, {
        entityKind: "shipment",
        entityId: existing.id,
        action: "update",
        changes,
      });
      return {
        kind: "updated",
        id: existing.id,
        shortcode: existing.shortcode,
        changed: true,
      };
    }

    const created = await insertShipmentWithIdentity(tx, {
      ...finalValues,
    });

    await logAuditEntry(tx, actor, {
      entityKind: "shipment",
      entityId: created.id,
      action: "create",
      changes: computeChanges<Record<string, unknown>>({}, finalValues, [
        ...SHIPMENT_EDITABLE_FIELDS,
      ]),
    });

    return {
      kind: "created",
      id: created.id,
      shortcode: created.shortcode,
    };
  });
}
