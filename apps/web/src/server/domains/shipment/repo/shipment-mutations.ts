import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, type SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  isTransaction,
} from "~/server/db/helpers/core";
import { recordKey } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { shipment } from "~/server/db/schema";
import {
  shipmentPackageEvidence,
  shipmentColumns,
} from "~/server/domains/shipment/repo/shipment-event";
import {
  append,
  householdWrite,
  reconcileMemberMutation,
  reconcileNow,
  decide,
} from "~/server/kernel/api";
import {
  evidenceRow,
  recordIdentity,
  recordSubject,
} from "~/server/kernel/declare";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

/** An accepted package projection is retained before its reconciler publishes a Shipment. */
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
  return householdWrite(db, async (database) => {
    const q = repositoryQueries(database);
    const [owner] = input.shipmentId
      ? await q
          .select()
          .from(recordKey)
          .where(
            and(
              eq(recordKey.entity, "shipment"),
              eq(recordKey.entityId, input.shipmentId),
              isNull(recordKey.mergedAt),
            ),
          )
      : [];
    if (input.shipmentId && !owner)
      throw new Error("Shipment has no reconciliation scope");
    const key =
      owner?.scopeKey ??
      input.scopeKey ??
      `${input.sourceKey}:${input.packageKey}`;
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
    const id = recordIdentity(
      { kind: "shipment", key },
      "ShipmentPackageObservation",
      JSON.stringify({
        sourceKey: input.sourceKey,
        packageKey: input.packageKey,
        values,
      }),
    );
    await append(database, [
      evidenceRow(shipmentPackageEvidence, {
        id,
        scopeKey: key,
        sourceKey: input.sourceKey,
        packageKey: input.packageKey,
        actorUserId: actor.userId,
        values,
        manual: input.manual ?? false,
      }),
    ]);
    const [outcome] = await reconcileNow(
      database,
      [{ kind: "shipment", key }],
      { revive: input.manual ? actor : undefined },
    );
    const [owned] = await q
      .select()
      .from(recordKey)
      .where(
        and(
          eq(recordKey.entity, "shipment"),
          eq(recordKey.scopeKind, "shipment"),
          eq(recordKey.scopeKey, key),
          isNull(recordKey.mergedAt),
        ),
      );
    if (!owned)
      throw new Error(
        outcome?.error ??
          outcome?.gaps[0]?.input ??
          "Accepted package has no Shipment",
      );
    const [row] = await q
      .select()
      .from(shipment)
      .where(eq(shipment.id, parseEntityId("shipment", owned.entityId)));
    if (!row) throw new Error("Reconciled Shipment is missing");
    return row;
  });
}

/** Every member field edit uses the same decision precedence as later package evidence. */
export async function updateShipmentWhere(
  db: Database | DrizzleTransaction,
  values: Partial<typeof shipment.$inferInsert>,
  where: SQL | undefined,
  actor: ActorContext = systemActor(),
) {
  const source = isTransaction(db) ? databaseForTransaction(db) : db;
  return householdWrite(source, async (database) => {
    const q = repositoryQueries(database);
    const rows = await q.select().from(shipment).where(where);
    const owners = rows.length
      ? await q
          .select()
          .from(recordKey)
          .where(
            and(
              eq(recordKey.entity, "shipment"),
              isNull(recordKey.mergedAt),
              inArray(
                recordKey.entityId,
                rows.map((row) => row.id),
              ),
            ),
          )
      : [];
    if (rows.some((row) => !owners.some((owner) => owner.entityId === row.id)))
      throw new Error("Shipment has no reconciliation scope");
    let hasOwnedChanges = false;
    if (actor.channel === "system" || actor.runId) {
      const observed = jsonSnapshot.parse(
        Object.fromEntries(
          Object.entries(values).filter(
            ([field, value]) =>
              value !== undefined &&
              shipmentColumns.some((column) => column === field),
          ),
        ),
      );
      const evidenceRows = rows
        .filter((row) =>
          shipmentColumns.some(
            (field) =>
              values[field] !== undefined &&
              canonicalJson(jsonSnapshot.parse(row[field])) !==
                canonicalJson(jsonSnapshot.parse(values[field])),
          ),
        )
        .map((row) => {
          const owner = owners.find((owner) => owner.entityId === row.id)!;
          return evidenceRow(shipmentPackageEvidence, {
            createdAt: new Date(),
            scopeKey: owner.scopeKey,
            sourceKey: `projection:${owner.scopeKey}`,
            packageKey: "header",
            actorUserId: actor.userId,
            values: observed,
          });
        });
      hasOwnedChanges = evidenceRows.length > 0;
      await append(database, evidenceRows);
    } else {
      const decisions = rows.flatMap((row) =>
        Object.entries(values)
          .filter(
            ([field, value]) =>
              value !== undefined &&
              shipmentColumns.some((column) => column === field),
          )
          .map(([field, value]) => ({
            channel: "assignment" as const,
            kind: value === null ? ("none" as const) : ("set" as const),
            subject: recordSubject("shipment", row.id),
            field,
            value: jsonSnapshot.parse(value),
          })),
      );
      hasOwnedChanges = decisions.length > 0;
      await decide(database, actor, decisions);
    }
    const authored = Object.fromEntries(
      Object.entries(values).filter(
        ([field, value]) =>
          value !== undefined &&
          !shipmentColumns.some((column) => column === field),
      ),
    );
    if (Object.keys(authored).length && rows.length)
      await q
        .update(shipment)
        .set(authored)
        .where(
          inArray(
            shipment.id,
            rows.map((row) => row.id),
          ),
        );
    if (hasOwnedChanges)
      await reconcileMemberMutation(
        database,
        owners.map((owner) => ({ kind: owner.scopeKind, key: owner.scopeKey })),
        actor,
        { recordLabel: "shipment", scopeLabel: "shipment" },
      );
    return rows.length
      ? q
          .select()
          .from(shipment)
          .where(
            inArray(
              shipment.id,
              rows.map((row) => row.id),
            ),
          )
      : [];
  });
}
