/**
 * Set-based carrier fill for Shipments whose tracking number or observations
 * prove a carrier. It is the system path of `updateShipmentWhere` for a whole
 * page in one money-locked transaction: a rejected Shipment is left alone,
 * every other one records the projected header observation, and only a
 * Shipment without a member carrier decision takes the carrier, with one
 * batched `AuditLog` insert for undo.
 */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { CARRIER_FIELD } from "~/domains/shipment/server/repo/packet-gaps";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { shipmentPackageObservation } from "~/server/db/schema";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { jsonSnapshot } from "~/server/lib/canonical-json";

export type RecognizedCarrier = { id: string; carrierId: string };

type LatestDecision = { subject: string; channel: string; kind: string };

/**
 * Which recognized Shipments take their carrier: `observe` records the
 * header observation (not rejected), `apply` also writes the column (no
 * member carrier assignment of any kind).
 */
export function planCarrierFill(
  recognized: readonly RecognizedCarrier[],
  open: ReadonlySet<string>,
  latest: readonly LatestDecision[],
): { observe: RecognizedCarrier[]; apply: RecognizedCarrier[] } {
  const rejected = new Set(
    latest
      .filter((row) => row.channel === "rejection" && row.kind === "reject")
      .map((row) => row.subject),
  );
  const assigned = new Set(
    latest
      .filter((row) => row.channel === "assignment")
      .map((row) => row.subject),
  );
  const observe = recognized.filter(
    (row) => open.has(row.id) && !rejected.has(`shipment:${row.id}`),
  );
  return {
    observe,
    apply: observe.filter((row) => !assigned.has(`shipment:${row.id}`)),
  };
}

/** Fill recognized carriers for one page; returns how many Shipments took one. */
export async function applyRecognizedCarriers(
  db: Database,
  recognized: readonly RecognizedCarrier[],
  actor: ActorContext = systemActor(),
): Promise<number> {
  if (!recognized.length) return 0;
  return withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const ids = recognized.map((row) => row.id);
    const open = new Set(
      z
        .array(z.object({ id: z.string() }))
        .parse(
          (
            await q.execute<Record<string, unknown>>(sql`
              SELECT s.id::text AS id FROM "Shipment" s
              WHERE s.id = ANY(${uuidArrayParam(ids)}) AND s."carrierId" IS NULL
                AND ${notDeleted("s")}
              ORDER BY s.id FOR UPDATE`)
          ).rows,
        )
        .map((row) => row.id),
    );
    if (!open.size) return 0;
    const latest = z
      .array(
        z.object({
          subject: z.string(),
          channel: z.string(),
          kind: z.string(),
        }),
      )
      .parse(
        (
          await q.execute<Record<string, unknown>>(sql`
            SELECT DISTINCT ON (d.subject, d.channel, d.slot) d.subject, d.channel, d.kind
            FROM "Decision" d
            WHERE d.subject = ANY(${textArrayParam([...open].map((id) => `shipment:${id}`))})
              AND ((d.channel = ${"rejection"} AND d.slot = '')
                OR (d.channel = ${"assignment"} AND d.slot = ${CARRIER_FIELD}))
            ORDER BY d.subject, d.channel, d.slot, d.at DESC, d.id DESC`)
        ).rows,
      );
    const { observe, apply } = planCarrierFill(recognized, open, latest);
    if (observe.length)
      await q.insert(shipmentPackageObservation).values(
        observe.map((row) => ({
          scopeKey: `shipment:${row.id}`,
          sourceKey: `projection:shipment:${row.id}`,
          packageKey: "header",
          actorUserId: actor.userId,
          values: jsonSnapshot.parse({ carrierId: row.carrierId }),
          manual: false,
        })),
      );
    if (!apply.length) return 0;
    const written = z
      .array(z.object({ id: z.string(), carrierId: z.string() }))
      .parse(
        (
          await q.execute<Record<string, unknown>>(sql`
            UPDATE "Shipment" s SET "carrierId" = v."carrierId", "updatedAt" = now()
            FROM jsonb_to_recordset(${JSON.stringify(apply)}::jsonb) AS v(id uuid, "carrierId" uuid)
            WHERE s.id = v.id AND s."carrierId" IS NULL
            RETURNING s.id::text AS id, s."carrierId"::text AS "carrierId"`)
        ).rows,
      );
    await logAuditEntries(
      tx,
      actor,
      written.map((row) => ({
        entityKind: "shipment",
        entityId: row.id,
        action: "update",
        changes: { carrierId: { from: null, to: row.carrierId } },
      })),
    );
    return written.length;
  });
}
