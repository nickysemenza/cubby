import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { desc, eq, inArray, type SQL } from "drizzle-orm";

import { reconcileShipment } from "~/domains/shipment/server/repo/reconcile-shipment";
import { refreshShipmentSellers } from "~/domains/shipment/server/repo/shipment-vendor";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  isTransaction,
} from "~/server/db/helpers/core";
import { withMoneyScope } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { shipment, shipmentPackageObservation } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

const SHIPMENT_COLUMNS = [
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

type ShipmentEditableColumn = (typeof SHIPMENT_COLUMNS)[number];

const isShipmentEditableColumn = (
  field: string,
): field is ShipmentEditableColumn =>
  SHIPMENT_COLUMNS.some((column) => column === field);

const isSystemActor = (actor: ActorContext) =>
  actor.channel === "system" || Boolean(actor.runId);

/**
 * Retains an accepted package projection observation and directly reconciles
 * the target `Shipment` under `withMoneyLock` (ADR 0036).
 */
export async function appendShipmentHeader(
  db: Database,
  input: {
    values: Partial<typeof shipment.$inferInsert>;
    shipmentId?: string;
    scopeKey?: string;
    sourceKey: string;
    packageKey: string;
    manual?: boolean;
  },
  actor: ActorContext = systemActor(),
) {
  return withMoneyScope(db, [], async (tx) => {
    const q = repositoryQueries(tx);
    const key =
      input.scopeKey ??
      (input.shipmentId
        ? `shipment:${input.shipmentId}`
        : `${input.sourceKey}:${input.packageKey}`);
    const values = jsonSnapshot.parse(
      Object.fromEntries(
        Object.entries(input.values).filter(
          ([field, value]) =>
            value !== undefined &&
            ![
              "id",
              "shortcode",
              "createdAt",
              "updatedAt",
              "deletedAt",
            ].includes(field),
        ),
      ),
    );

    await q.insert(shipmentPackageObservation).values({
      scopeKey: key,
      sourceKey: input.sourceKey,
      packageKey: input.packageKey,
      actorUserId: actor.userId,
      values,
      manual: input.manual ?? false,
    });

    const outcome = await reconcileShipment(tx, key, {
      existingShipmentId: input.shipmentId ?? null,
      actor,
    });
    if (outcome.kind === "skipped") {
      throw new Error(
        outcome.reason === "rejected"
          ? "Shipment was rejected"
          : "Accepted package has no Shipment",
      );
    }

    await refreshShipmentSellers(tx, [outcome.id]);

    const [row] = await q
      .select()
      .from(shipment)
      .where(eq(shipment.id, parseEntityId("shipment", outcome.id)));
    if (!row) throw new Error("Reconciled Shipment is missing");
    return row;
  });
}

const SELLER_AFFECTING_COLUMNS = new Set([
  "purchaseId",
  "purpose",
  "carrierId",
  "trackingNumber",
  "orderId",
]);

/**
 * Directly updates matching `Shipment` rows under `withMoneyScope`, recording
 * member `Decision` overrides and `AuditLog` entries without kernel machinery.
 */
export async function updateShipmentWhere(
  db: Database | DrizzleTransaction,
  values: Partial<typeof shipment.$inferInsert>,
  where: SQL | undefined,
  actor: ActorContext = systemActor(),
) {
  const source = isTransaction(db) ? databaseForTransaction(db) : db;
  return withMoneyScope(source, [], async (tx) => {
    const q = repositoryQueries(tx);
    const rows = await q.select().from(shipment).where(where);
    if (rows.length === 0) return [];

    const definedEntries = Object.entries(values).filter(
      ([, value]) => value !== undefined,
    );
    if (definedEntries.length === 0) return rows;

    const editableEntries = definedEntries.filter(([field]) =>
      isShipmentEditableColumn(field),
    );
    const otherEntries = definedEntries.filter(
      ([field]) => !isShipmentEditableColumn(field),
    );
    const system = isSystemActor(actor);

    const decisionRows =
      system && editableEntries.length > 0
        ? await q
            .select()
            .from(decision)
            .where(
              inArray(
                decision.subject,
                rows.map((row) => `shipment:${row.id}`),
              ),
            )
            .orderBy(desc(decision.at), desc(decision.id))
        : [];

    const latestBySubjectSlot = new Map<string, typeof decision.$inferSelect>();
    for (const d of decisionRows) {
      const slotKey = `${d.subject}|${d.channel}:${d.slot}`;
      if (!latestBySubjectSlot.has(slotKey)) {
        latestBySubjectSlot.set(slotKey, d);
      }
    }

    const sellerRefreshIds: string[] = [];
    const now = new Date();
    for (const row of rows) {
      const subject = `shipment:${row.id}`;
      const rowMap = new Map<string, unknown>(Object.entries(row));
      const patchMap: Record<string, unknown> =
        Object.fromEntries(otherEntries);

      if (system) {
        const rejected =
          latestBySubjectSlot.get(`${subject}|rejection:`)?.kind === "reject";
        if (!rejected) {
          const observed: Record<string, unknown> = {};
          let hasObservationDiff = false;
          for (const [field, value] of editableEntries) {
            observed[field] = value;
            if (
              canonicalJson(jsonSnapshot.parse(rowMap.get(field))) !==
              canonicalJson(jsonSnapshot.parse(value))
            ) {
              hasObservationDiff = true;
            }
            const override = latestBySubjectSlot.get(
              `${subject}|assignment:${field}`,
            );
            if (!override) {
              patchMap[field] = value;
            }
          }
          if (hasObservationDiff) {
            await q.insert(shipmentPackageObservation).values({
              scopeKey: subject,
              sourceKey: `projection:${subject}`,
              packageKey: "header",
              actorUserId: actor.userId,
              values: jsonSnapshot.parse(observed),
              manual: false,
            });
          }
        }
      } else {
        for (const [field, value] of editableEntries) {
          patchMap[field] = value;
          await q.insert(decision).values({
            channel: "assignment",
            subject,
            slot: field,
            field,
            kind: value === null ? "none" : "set",
            value: jsonSnapshot.parse(value),
            actorKind: "member",
            actorId: actor.userId,
          });
        }
      }

      const patchKeys = Object.keys(patchMap);
      if (patchKeys.length === 0) continue;

      const beforeAudit: Record<string, unknown> = {};
      for (const key of patchKeys) {
        beforeAudit[key] = rowMap.get(key);
      }
      const changes = computeChanges(beforeAudit, patchMap, patchKeys);
      if (!changes) continue;

      // SAFETY: `patchMap` keys are strictly a subset of `values` (`Partial<typeof shipment.$inferInsert>`).
      const patch = patchMap as Partial<typeof shipment.$inferInsert>;
      await q
        .update(shipment)
        .set({ ...patch, updatedAt: now })
        .where(eq(shipment.id, row.id));

      await logAuditEntry(tx, actor, {
        entityKind: "shipment",
        entityId: row.id,
        action: "update",
        changes,
      });

      if (
        Object.keys(changes).some((key) => SELLER_AFFECTING_COLUMNS.has(key))
      ) {
        sellerRefreshIds.push(row.id);
      }
    }

    if (sellerRefreshIds.length > 0) {
      await refreshShipmentSellers(tx, sellerRefreshIds);
    }

    return q
      .select()
      .from(shipment)
      .where(
        inArray(
          shipment.id,
          rows.map((row) => row.id),
        ),
      );
  });
}
