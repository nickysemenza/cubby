import type { ActorContext } from "@cubby/schemas/context";
import type { SourceTransactionRecordId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { isTransaction, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { sourceTransactionRecord } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import { auditEvidenceRows } from "./intake-audit";
import { statementRowIsHold } from "./source-observation-state";

/** Retained replacement decisions and accepted owners protect their observation evidence. */
export async function assertSourceTransactionRecordDeletionAllowed(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  const [linked] = await unwrapDb(db).execute<{ protected: boolean }>(
    sql`
    WITH RECURSIVE affected(id) AS (
      SELECT DISTINCT r."eventId" FROM "SourceTransactionRecord" r
      WHERE r.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("r")}
    ), protected_heads(id) AS (
      -- includes-deleted: the event anchor can outlive its original observation.
      SELECT o.id FROM "SourceTransactionRecord" o JOIN affected ON affected.id = o.id
      WHERE o.id = o."eventId" AND o."retiredAt" IS NULL
        AND (o.id = ANY(${uuidArrayParam(ids)}) OR o."currentObservationId" = ANY(${uuidArrayParam(ids)}) OR NOT EXISTS (
          SELECT 1 FROM "SourceTransactionRecord" r WHERE r."eventId" = o.id
            AND ${notDeleted("r")} AND r.id <> ALL(${uuidArrayParam(ids)})
            AND r."statementDate" IS NOT NULL AND r."amountMinor" > 0 AND NOT ${statementRowIsHold}
        ))
    ), linked_anchors(id) AS (
      SELECT id FROM protected_heads
      UNION
      -- includes-deleted: a retained predecessor can still be the handle saved on a meal.
      SELECT predecessor.id FROM "SourceTransactionRecord" predecessor
      JOIN linked_anchors ON predecessor."supersededByEventId" = linked_anchors.id
    )
    SELECT EXISTS(
      SELECT 1 FROM "Meal" m JOIN linked_anchors ON linked_anchors.id = m."sourceTransactionRecordId"
      WHERE ${notDeleted("m")}
    ) AS protected
  `,
    "objects",
  );
  if (linked?.protected) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Unlink live meals before deleting their card charge or its last usable observation.",
    );
  }
  const rows = await unwrapDb(db).execute<{ protected: boolean }>(
    sql`
    -- includes-deleted: retained source evidence protects its accepted and replacement history.
    SELECT EXISTS (
      SELECT 1 FROM "SourceTransactionRecord" owner
      WHERE owner.id = owner."eventId" AND owner."retiredAt" IS NULL AND (
        owner."replacementObservationId" = ANY(${uuidArrayParam(ids)})
        -- includes-deleted: an accepted reservation protects every retained observation.
        OR (owner."acceptedTransactionId" IS NOT NULL
          AND EXISTS(SELECT 1 FROM "FinancialTransaction" accepted WHERE accepted.id=owner."acceptedTransactionId" AND ${notDeleted("accepted")})
          -- includes-deleted: an accepted reservation protects the original retained observation.
          AND EXISTS (SELECT 1 FROM "SourceTransactionRecord" observation
          WHERE observation."eventId" = owner.id AND observation.id = ANY(${uuidArrayParam(ids)}))))
      UNION ALL
      SELECT 1 FROM (
        SELECT DISTINCT ON (subject,slot) subject,field,value,kind FROM "Decision"
        WHERE channel=${"assignment"} AND field IN ('supersededByObservationId','supersededByRowId','currentObservationId')
        ORDER BY subject,slot,at DESC,id DESC
      ) choice JOIN "SourceTransactionRecord" predecessor ON choice.subject='sourceObservation:' || predecessor.id
        OR choice.subject='bank:' || predecessor."eventId"
      WHERE choice.kind=${"set"} AND choice.value #>> '{}' = ANY(${uuidArrayParam(ids)}::text[])
        AND predecessor.id <> ALL(${uuidArrayParam(ids)}) AND ${notDeleted("predecessor")}
      UNION ALL
      -- Historical bindings remain evidence blockers; they never choose a current owner.
      SELECT 1 FROM "FinancialEvidenceAlias" evidence
      JOIN "FinancialEvidenceAlias" binding ON binding.source=evidence.source AND binding.value=evidence.value AND ${notDeleted("binding")}
      JOIN "FinancialTransaction" target ON target.id=binding."historicalTransactionId" AND ${notDeleted("target")}
      WHERE evidence."observationId" = ANY(${uuidArrayParam(ids)}) AND binding."historicalTransactionId" IS NOT NULL
    ) AS protected`,
    "objects",
  );
  if (rows[0]?.protected)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Retained replacement or accepted financial evidence still requires this observation.",
    );
}

/** Source command reservations and event anchors precede the generic observation row lock. */
export async function lockSourceObservationRemoval(
  tx: DrizzleTransaction,
  ids: readonly SourceTransactionRecordId[],
): Promise<void> {
  if (!ids.length) return;
  const db = unwrapDb(tx);
  const observations = await db
    .select({ eventId: sourceTransactionRecord.eventId })
    .from(sourceTransactionRecord)
    .where(inArray(sourceTransactionRecord.id, [...ids]));
  await acquireMoneyLock(tx);
  const ownerIds = [...new Set(observations.map((row) => row.eventId))];
  if (!ownerIds.length) return;
  const before = await db
    .select()
    .from(sourceTransactionRecord)
    .where(inArray(sourceTransactionRecord.id, ownerIds));
  const locked = await db
    .select()
    .from(sourceTransactionRecord)
    .where(inArray(sourceTransactionRecord.id, ownerIds))
    .orderBy(sourceTransactionRecord.id)
    .for("update");
  if (
    locked.some(
      (owner) =>
        before.find((previous) => previous.id === owner.id)
          ?.acceptedTransactionId !== owner.acceptedTransactionId,
    )
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Source ownership changed before removal; refresh the retained evidence and retry.",
    );
}

/** A legacy reservation survives deletion without keeping a current account assignment live. */
export async function retireDeletedLegacyOwners(
  db: Database,
  ids: readonly SourceTransactionRecordId[],
  actor: ActorContext,
): Promise<void> {
  if (!ids.length) return;
  const query = unwrapDb(db);
  if (!isTransaction(query))
    throw new Error(
      "Legacy owner retirement must share the bank-record deletion transaction.",
    );
  const selected = await query
    .select({ id: sourceTransactionRecord.eventId })
    .from(sourceTransactionRecord)
    .where(inArray(sourceTransactionRecord.id, [...ids]));
  if (!selected.length) return;
  const candidates = await query
    .select()
    .from(sourceTransactionRecord)
    .where(
      and(
        inArray(
          sourceTransactionRecord.id,
          selected.map((row) => row.id),
        ),
        eq(sourceTransactionRecord.identityKind, "legacy"),
        isNull(sourceTransactionRecord.retiredAt),
      ),
    )
    .orderBy(sourceTransactionRecord.id)
    .for("update");
  if (!candidates.length) return;
  const live = await query
    .select({ id: sourceTransactionRecord.eventId })
    .from(sourceTransactionRecord)
    .where(
      and(
        inArray(
          sourceTransactionRecord.eventId,
          candidates.map((owner) => owner.id),
        ),
        notDeleted(sourceTransactionRecord),
      ),
    );
  const liveIds = new Set(live.map((row) => row.id));
  const owners = candidates.filter((owner) => !liveIds.has(owner.id));
  if (!owners.length) return;
  const at = new Date();
  const retired = await query
    .update(sourceTransactionRecord)
    .set({
      retiredAt: at,
      updatedAt: at,
      version: sql`${sourceTransactionRecord.version}+1`,
    })
    .where(
      inArray(
        sourceTransactionRecord.id,
        owners.map((owner) => owner.id),
      ),
    )
    .returning();
  await auditEvidenceRows(
    db,
    actor,
    "sourceTransactionRecord",
    owners,
    retired,
  );
}
