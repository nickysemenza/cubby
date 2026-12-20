import type { ActorContext } from "@cubby/schemas/context";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { auditLog, shipment, shipmentItem } from "~/server/db/schema";
import { constraintViolation } from "~/server/errors/app-error";
import {
  decodeAuditCursor,
  encodeAuditCursor,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

type Parcel = Pick<
  typeof shipment.$inferSelect,
  "id" | "purchaseId" | "purpose" | "trackingNumber"
>;

// Include the membership identities. Removing and recreating the same facts
// is a new decision even if the display text never changed.
export async function parcelRevision(db: Database, parcel: Parcel) {
  const items = await getDb(db)
    .select({
      id: shipmentItem.id,
      productId: shipmentItem.productId,
      expenseId: shipmentItem.expenseId,
      quantity: shipmentItem.quantity,
    })
    .from(shipmentItem)
    .where(eq(shipmentItem.shipmentId, parcel.id))
    .orderBy(asc(shipmentItem.id))
    .for("update");
  const { id, purchaseId, purpose, trackingNumber } = parcel;
  return {
    count: items.length,
    revision: await sha256CanonicalJson(
      jsonSnapshot.parse({ id, purchaseId, purpose, trackingNumber, items }),
    ),
  };
}

export async function recordParcelReceipt(
  db: Database,
  actor: ActorContext,
  parcel: Parcel,
  source: string | { expenseId: string; productId: string; quantity: number }[],
  count: number,
) {
  const receipt = await parcelRevision(db, parcel);
  if (receipt.count !== count)
    return constraintViolation("Parcel contents changed during import.");
  await logAuditEntry(db, actor, {
    entityKind: "shipment",
    entityId: parcel.id,
    action: "update",
    changes: {
      [typeof source === "string" ? "shopParcelItems" : "parcelItems"]: {
        from: null,
        to: { ...receipt, source },
      },
    },
  });
}

const stale = () =>
  constraintViolation(
    "The parcel receipt no longer matches this shipment. Read its current items before correcting them.",
  );

// The caller holds the money and shipment locks. Only the empty-to-seeded
// transition has an inverse. Preserve the order, source captures and timeline.
export async function undoParcelItems(
  db: Database,
  actor: ActorContext,
  parcel: Parcel,
  entryKey: string,
  field: "undoShopItems" | "undoParcelItems",
) {
  let id: string;
  try {
    id = z.uuid().parse(decodeAuditCursor(entryKey).id);
  } catch {
    return stale();
  }
  const q = getDb(db);
  const entries = await q
    .select({
      id: auditLog.id,
      createdAt: auditLog.createdAt,
      changes: auditLog.changes,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "shipment"),
        eq(auditLog.entityId, parcel.id),
        eq(auditLog.action, "update"),
        sql`(${auditLog.id}=${id} OR ${auditLog.changes}->${field}::text->>'to'=${entryKey})`,
      ),
    )
    .limit(2);
  const original = entries.find((entry) => entry.id === id);
  if (!original || encodeAuditCursor(original) !== entryKey) return stale();
  const receipt = z
    .object({ revision: z.hash("sha256"), count: z.int().positive() })
    .safeParse(
      original.changes?.[
        field === "undoShopItems" ? "shopParcelItems" : "parcelItems"
      ]?.to,
    );
  if (!receipt.success) return stale();
  if (entries.length > 1) return;
  const current = await parcelRevision(db, parcel);
  if (current.revision !== receipt.data.revision) return stale();
  await q.delete(shipmentItem).where(eq(shipmentItem.shipmentId, parcel.id));
  await logAuditEntry(db, actor, {
    entityKind: "shipment",
    entityId: parcel.id,
    action: "update",
    changes: { [field]: { from: null, to: entryKey } },
  });
  await recordChange(db, {
    kind: "source",
    categories: ["shipment", "image", "relatedData"],
  });
}
