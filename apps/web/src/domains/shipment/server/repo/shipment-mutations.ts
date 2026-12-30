import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";

import {
  insertShipmentWithIdentity,
  updateShipmentRowsWithIdentity,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import { refreshShipmentSellers } from "~/domains/shipment/server/repo/shipment-vendor";
import {
  appendDecisions,
  type DirectDecision,
} from "~/server/ai/fields/repo/append-decisions";
import type { Database, DrizzleTransaction } from "~/server/db";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  isTransaction,
} from "~/server/db/helpers/core";
import { withMoneyScope } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { shipment } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { constraintViolation } from "~/server/errors/app-error";
import {
  computeChanges,
  logAuditEntries,
  type AuditEntryInput,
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

type ShipmentRow = typeof shipment.$inferSelect;
type ShipmentPatch = Partial<typeof shipment.$inferInsert>;

/** What members ruled on some Shipments, by Shipment id. */
export type ShipmentRulings = {
  rejected: ReadonlySet<string>;
  /** Fields a member set or cleared; releasing one returns it to evidence. */
  decided: ReadonlyMap<string, ReadonlySet<string>>;
};

/** The member decisions that source evidence must leave alone. */
export async function shipmentRulings(
  db: Database,
  shipmentIds: readonly string[],
): Promise<ShipmentRulings> {
  const rejected = new Set<string>();
  const decided = new Map<string, Set<string>>();
  if (!shipmentIds.length) return { rejected, decided };
  const latest = await repositoryQueries(db)
    .selectDistinctOn([decision.subject, decision.channel, decision.slot], {
      subject: decision.subject,
      channel: decision.channel,
      slot: decision.slot,
      kind: decision.kind,
    })
    .from(decision)
    .where(
      and(
        inArray(
          decision.subject,
          shipmentIds.map((id) => `shipment:${id}`),
        ),
        inArray(decision.channel, ["assignment", "rejection"]),
      ),
    )
    .orderBy(
      decision.subject,
      decision.channel,
      decision.slot,
      desc(decision.at),
      desc(decision.id),
    );
  for (const { subject, channel, slot, kind } of latest) {
    const id = subject.slice("shipment:".length);
    if (channel === "rejection") {
      if (slot === "" && kind === "reject") rejected.add(id);
    } else if (kind === "set" || kind === "none") {
      const fields = decided.get(id);
      if (fields) fields.add(slot);
      else decided.set(id, new Set([slot]));
    }
  }
  return { rejected, decided };
}

/**
 * The Shipment one evidence packet describes: created, or updated where no
 * member decided the field. Caller holds the Shipment lock.
 */
export async function acceptShipmentEvidence(
  tx: Database,
  row: ShipmentRow | undefined,
  values: ShipmentPatch & { name: string },
  actor: ActorContext = systemActor(),
): Promise<ShipmentRow> {
  if (!row) {
    const created = await insertShipmentWithIdentity(tx, values);
    await logAuditEntries(tx, actor, [
      {
        entityKind: "shipment",
        entityId: created.id,
        action: "create",
        changes: computeChanges<Record<string, unknown>>({}, created, [
          ...SHIPMENT_COLUMNS,
        ]),
      },
    ]);
    await refreshShipmentSellers(tx, [created.id]);
    return created;
  }
  const rulings = await shipmentRulings(tx, [row.id]);
  if (rulings.rejected.has(row.id))
    return constraintViolation("Shipment was rejected");
  await updateShipmentRows(tx, [{ row, values }], actor, rulings);
  const [updated] = await repositoryQueries(tx)
    .select()
    .from(shipment)
    .where(eq(shipment.id, row.id));
  if (!updated) throw new Error("Accepted Shipment is missing");
  return updated;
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
    if (
      rows.length === 0 ||
      !Object.values(values).some((value) => value !== undefined)
    )
      return rows;

    await updateShipmentRows(
      tx,
      rows.map((row) => ({ row, values })),
      actor,
    );
    return q
      .select()
      .from(shipment)
      .where(
        sql`${shipment.id} = ANY(${columnArrayParam(rows.map((row) => row.id))})`,
      );
  });
}

/**
 * Caller holds the money lock and supplies the current row for each edit. A
 * member's edit records `values` as their decision, but not what is `derived`
 * from them, which stays open to evidence. With `rulings`, as for every system
 * edit, the values are evidence and yield to what a member decided. Returns
 * how many Shipments changed.
 */
export async function updateShipmentRows(
  tx: Database,
  edits: readonly {
    row: ShipmentRow;
    values: ShipmentPatch;
    derived?: ShipmentPatch;
  }[],
  actor: ActorContext,
  rulings?: ShipmentRulings,
): Promise<number> {
  const evidence =
    rulings ??
    (isSystemActor(actor)
      ? await shipmentRulings(
          tx,
          edits.map(({ row }) => row.id),
        )
      : undefined);
  const decisions: DirectDecision[] = [];
  const audits: AuditEntryInput[] = [];
  const groups = new Map<
    string,
    { patch: ShipmentPatch; ids: ShipmentRow["id"][] }
  >();
  const sellerRefreshIds: string[] = [];
  const now = new Date();
  for (const { row, values, derived } of edits) {
    const decided = evidence?.decided.get(row.id);
    const rejected = evidence?.rejected.has(row.id);
    const entries = Object.entries({ ...derived, ...values }).filter(
      ([field, value]) =>
        value !== undefined &&
        !(isShipmentEditableColumn(field) && (rejected || decided?.has(field))),
    );
    if (!evidence)
      for (const [field, value] of entries)
        if (field in values && isShipmentEditableColumn(field))
          decisions.push({
            channel: "assignment",
            subject: `shipment:${row.id}`,
            field,
            kind: value === null ? "none" : "set",
            value: jsonSnapshot.parse(value),
          });
    // SAFETY: a subset of the entries of `values`.
    const patch = Object.fromEntries(entries) as ShipmentPatch;
    const changes = computeChanges<Record<string, unknown>>(
      row,
      patch,
      Object.keys(patch),
    );
    if (!changes) continue;
    const key = canonicalJson(jsonSnapshot.parse(patch));
    const group = groups.get(key);
    if (group) group.ids.push(row.id);
    else groups.set(key, { patch, ids: [row.id] });
    audits.push({
      entityKind: "shipment",
      entityId: row.id,
      action: "update",
      changes,
    });
    if (
      Object.keys(changes).some((field) => SELLER_AFFECTING_COLUMNS.has(field))
    )
      sellerRefreshIds.push(row.id);
  }

  // Member-session API keys retain the member's assignment authority.
  await appendDecisions(tx, { ...actor, agentId: null }, decisions);
  for (const { patch, ids } of groups.values())
    await updateShipmentRowsWithIdentity(tx, ids, { ...patch, updatedAt: now });
  await logAuditEntries(tx, actor, audits);
  if (sellerRefreshIds.length)
    await refreshShipmentSellers(tx, sellerRefreshIds);
  return audits.length;
}
