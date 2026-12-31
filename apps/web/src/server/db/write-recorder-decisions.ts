/**
 * SQL-native append-only `Decision` verification and compensation for merge
 * undo, keeping all JSONB payloads inside PostgreSQL.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  decisionChannel,
  decisionKind,
  type DecisionActorKind,
} from "@cubby/schemas/field-provenance";
import { sql, type SQL } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withDecisionScopeRekey } from "~/server/db/owned-columns";
import { sqlEnumConstant } from "~/server/db/sql-enum";

type ExecutableTx = Pick<DrizzleTransaction, "execute">;

type DecisionSlotTuple = { subject: string; channel: string; slot: string };

export type DecisionUndoPlan = {
  physicalUpdateIds: string[];
  physicalGroups: Array<{ columns: string[]; ids: string[] }>;
  insertedSlots: Array<DecisionSlotTuple & { winnerDecisionId: string }>;
  allInsertedIds: string[];
  allLockSlots: DecisionSlotTuple[];
};

export type DecisionUndoConflict = {
  tableName: "Decision";
  pkKey: string;
  entityId: string | null;
  reason: "row_missing" | "column_changed" | "decision_superseded";
  detail?: string;
  changedColumns?: string[];
};

export type UndoneMergePair = {
  entityKind: string;
  survivorId: string;
  donorId: string;
};

function actorFields(actor?: ActorContext): {
  actorKind: DecisionActorKind;
  actorId: string | null;
} {
  if (!actor || actor.channel === "system") {
    return { actorKind: "system", actorId: actor?.agentId ?? null };
  }
  return actor.agentId
    ? { actorKind: "agent", actorId: actor.agentId }
    : { actorKind: "member", actorId: actor.userId };
}

const affectedRows = (res: unknown): number =>
  res && typeof res === "object" && "rowCount" in res
    ? Number((res as { rowCount: number | null }).rowCount ?? 0)
    : 0;

function canonicalIdentityPair(pair: UndoneMergePair) {
  const [subject, other] = [
    `${pair.entityKind}:${pair.survivorId}`,
    `${pair.entityKind}:${pair.donorId}`,
  ].sort();
  return { subject: subject!, other: other! };
}

function decisionColDiffSql(
  jsonCol: "c.first_before" | "c.last_after",
  jnullsCol: "c.before_jnulls" | "c.after_jnulls",
): SQL {
  return sql.raw(`CASE
    WHEN col = 'value' THEN
      CASE
        WHEN 'value' = ANY(${jnullsCol}) THEN d.value IS DISTINCT FROM 'null'::jsonb
        WHEN (${jsonCol} -> 'value') = 'null'::jsonb THEN d.value IS NOT NULL
        ELSE d.value IS DISTINCT FROM (${jsonCol} -> 'value')
      END
    ELSE (to_jsonb(d) -> col) IS DISTINCT FROM (${jsonCol} -> col)
  END`);
}

/** Load `"Decision"` undo plan metadata via `cubby_write_receipt_collapse` (no JSONB in JS). */
export async function loadDecisionUndoPlan(
  client: ExecutableTx,
  receiptId: string,
  undonePairs: readonly UndoneMergePair[] = [],
): Promise<DecisionUndoPlan> {
  const physRes = await client.execute<{
    id: string;
    changedCols: string[];
    oldSubject: string | null;
    oldChannel: string | null;
    oldSlot: string | null;
    newSubject: string | null;
    newChannel: string | null;
    newSlot: string | null;
  }>(sql`
    SELECT
      (c.pk ->> 'id') AS id,
      c.changed_cols AS "changedCols",
      coalesce(c.first_before ->> 'subject', d.subject) AS "oldSubject",
      coalesce(c.first_before ->> 'channel', d.channel) AS "oldChannel",
      coalesce(c.first_before ->> 'slot', d.slot) AS "oldSlot",
      coalesce(c.last_after ->> 'subject', d.subject) AS "newSubject",
      coalesce(c.last_after ->> 'channel', d.channel) AS "newChannel",
      coalesce(c.last_after ->> 'slot', d.slot) AS "newSlot"
    FROM cubby_write_receipt_collapse(${receiptId}::uuid, 'Decision') c
    LEFT JOIN "Decision" d ON d.id = (c.pk ->> 'id')::uuid
    WHERE c.first_op = 'UPDATE' AND c.last_op = 'UPDATE' AND cardinality(c.changed_cols) > 0
    ORDER BY 1
  `);

  const insRes = await client.execute<{ id: string }>(sql`
    SELECT (pk ->> 'id') AS id
    FROM cubby_write_receipt_collapse(${receiptId}::uuid, 'Decision')
    WHERE first_op = 'INSERT'
    ORDER BY 1
  `);
  const allInsertedIds = insRes.rows.map((r) => r.id);

  // Resolve each inserted slot's winner by `(at DESC, id DESC)` matching DecisionCurrentState.
  const insertedSlots =
    allInsertedIds.length > 0
      ? (
          await client.execute<
            DecisionSlotTuple & { winnerDecisionId: string }
          >(
            sql`
              SELECT DISTINCT ON (d.subject, d.channel, d.slot)
                d.subject, d.channel, d.slot, d.id::text AS "winnerDecisionId"
              FROM "Decision" d
              WHERE d.id = ANY(${uuidArrayParam(allInsertedIds)})
              ORDER BY d.subject, d.channel, d.slot, d.at DESC, d.id DESC
            `,
          )
        ).rows
      : [];

  const groupMap = new Map<string, { columns: string[]; ids: string[] }>();
  const lockSlotMap = new Map<string, DecisionSlotTuple>();
  const addSlot = (s: string | null, c: string | null, k: string | null) => {
    if (s && c && k !== null) {
      lockSlotMap.set(`${s}\0${c}\0${k}`, { subject: s, channel: c, slot: k });
    }
  };

  const physicalUpdateIds: string[] = [];
  for (const row of physRes.rows) {
    physicalUpdateIds.push(row.id);
    const cols = [...row.changedCols].sort();
    const key = cols.join(",");
    const group = groupMap.get(key) ?? { columns: cols, ids: [] };
    group.ids.push(row.id);
    groupMap.set(key, group);
    addSlot(row.oldSubject, row.oldChannel, row.oldSlot);
    addSlot(row.newSubject, row.newChannel, row.newSlot);
  }
  for (const s of insertedSlots) addSlot(s.subject, s.channel, s.slot);
  for (const pair of undonePairs) {
    const { subject, other } = canonicalIdentityPair(pair);
    addSlot(subject, "identity", other);
  }

  return {
    physicalUpdateIds,
    physicalGroups: [...groupMap.values()],
    insertedSlots,
    allInsertedIds,
    allLockSlots: [...lockSlotMap.values()],
  };
}

/**
 * Acquire `DecisionCurrentState` slot advisory locks in global sorted order
 * before row locks, then verify physical updates and inserted slots in SQL.
 */
export async function checkDecisionUndoPlan(
  client: ExecutableTx,
  receiptId: string,
  plan: DecisionUndoPlan,
  options: { forUpdate: boolean },
): Promise<DecisionUndoConflict[]> {
  if (options.forUpdate && plan.allLockSlots.length > 0) {
    await client.execute(sql`
      SELECT pg_advisory_xact_lock(ordered.lock_key)
      FROM (
        SELECT DISTINCT s.subject, s.channel, s.slot,
          decision_current_state_slot_lock_key(s.subject, s.channel, s.slot) AS lock_key
        FROM jsonb_to_recordset(${JSON.stringify(plan.allLockSlots)}::jsonb)
          AS s(subject text, channel text, slot text)
        ORDER BY lock_key ASC, s.subject ASC, s.channel ASC, s.slot ASC
      ) ordered
    `);
  }

  const conflicts: DecisionUndoConflict[] = [];

  if (plan.physicalUpdateIds.length > 0) {
    if (options.forUpdate) {
      await client.execute(sql`
        SELECT id FROM "Decision"
        WHERE id = ANY(${uuidArrayParam(plan.physicalUpdateIds)})
        ORDER BY id ASC FOR UPDATE
      `);
    }
    const res = await client.execute<{
      id: string;
      missing: boolean;
      mismatchedCols: string[] | null;
    }>(sql`
      SELECT
        (c.pk ->> 'id') AS id,
        (d.id IS NULL) AS missing,
        CASE WHEN d.id IS NULL THEN NULL ELSE ARRAY(
          SELECT col FROM unnest(c.changed_cols) AS col
          WHERE ${decisionColDiffSql("c.last_after", "c.after_jnulls")}
          ORDER BY col
        ) END AS "mismatchedCols"
      FROM cubby_write_receipt_collapse(${receiptId}::uuid, 'Decision') c
      LEFT JOIN "Decision" d ON d.id = (c.pk ->> 'id')::uuid
      WHERE (c.pk ->> 'id')::uuid = ANY(${uuidArrayParam(plan.physicalUpdateIds)})
      ORDER BY 1
    `);
    for (const row of res.rows) {
      const pkKey = JSON.stringify({ id: row.id });
      if (row.missing) {
        conflicts.push({
          tableName: "Decision",
          pkKey,
          entityId: row.id,
          reason: "row_missing",
        });
      } else if (row.mismatchedCols?.length) {
        conflicts.push({
          tableName: "Decision",
          pkKey,
          entityId: row.id,
          reason: "column_changed",
          changedColumns: row.mismatchedCols,
        });
      }
    }
  }

  if (plan.insertedSlots.length > 0) {
    const slotsJson = JSON.stringify(plan.insertedSlots);
    if (options.forUpdate) {
      await client.execute(sql`
        SELECT dcs."decisionId"
        FROM "DecisionCurrentState" dcs
        JOIN jsonb_to_recordset(${slotsJson}::jsonb) AS s(subject text, channel text, slot text)
          ON dcs.subject = s.subject AND dcs.channel = s.channel AND dcs.slot = s.slot
        ORDER BY dcs.subject, dcs.channel, dcs.slot
        FOR UPDATE OF dcs
      `);
    }
    const res = await client.execute<{
      subject: string;
      channel: string;
      slot: string;
      expectedId: string;
      actualId: string | null;
    }>(sql`
      SELECT s.subject, s.channel, s.slot, s."winnerDecisionId" AS "expectedId",
        dcs."decisionId"::text AS "actualId"
      FROM jsonb_to_recordset(${slotsJson}::jsonb)
        AS s(subject text, channel text, slot text, "winnerDecisionId" text)
      LEFT JOIN "DecisionCurrentState" dcs
        ON dcs.subject = s.subject AND dcs.channel = s.channel AND dcs.slot = s.slot
      ORDER BY s.subject, s.channel, s.slot
    `);
    for (const row of res.rows) {
      if (row.actualId !== row.expectedId) {
        conflicts.push({
          tableName: "Decision",
          pkKey: JSON.stringify({ id: row.expectedId }),
          entityId: row.expectedId,
          reason: "decision_superseded",
          detail: `${row.channel}:${row.subject}/${row.slot}`,
        });
      }
    }
  }

  return conflicts;
}

/** Reverse physical Decision updates and append compensating / `distinct` rows in SQL. */
export async function applyDecisionUndo(
  tx: DrizzleTransaction,
  receiptId: string,
  plan: DecisionUndoPlan,
  undonePairs: readonly UndoneMergePair[],
  actor?: ActorContext,
): Promise<{ restoredPhysical: number; appendedDecisions: number }> {
  let restoredPhysical = 0;

  if (plan.physicalGroups.length > 0) {
    await withDecisionScopeRekey(async () => {
      for (const group of plan.physicalGroups) {
        const setClauses = sql.join(
          group.columns.map((col) =>
            col === "value"
              ? sql`"value" = CASE
                  WHEN 'value' = ANY(src.before_jnulls) THEN 'null'::jsonb
                  WHEN (src.first_before -> 'value') = 'null'::jsonb THEN NULL::jsonb
                  ELSE (src.first_before -> 'value') END`
              : sql`${sql.identifier(col)} = pop.${sql.identifier(col)}`,
          ),
          sql`, `,
        );
        const res = await tx.execute(sql`
          UPDATE "Decision" AS t
          SET ${setClauses}
          FROM cubby_write_receipt_collapse(${receiptId}::uuid, 'Decision') AS src
          CROSS JOIN LATERAL jsonb_populate_record(NULL::"Decision", src.first_before) AS pop
          WHERE t.id = (src.pk ->> 'id')::uuid
            AND t.id = ANY(${uuidArrayParam(group.ids)})
        `);
        const updated = affectedRows(res);
        if (updated !== group.ids.length) {
          throw new Error(
            `Expected to restore ${group.ids.length} Decision row(s), restored ${updated}.`,
          );
        }
        restoredPhysical += updated;
      }
    });
  }

  const distinctMap = new Map<string, { subject: string; other: string }>(
    undonePairs.map((pair) => {
      const c = canonicalIdentityPair(pair);
      return [`${c.subject}\0identity\0${c.other}`, c] as const;
    }),
  );
  const compensateSlots = plan.insertedSlots.filter(
    (s) => !distinctMap.has(`${s.subject}\0${s.channel}\0${s.slot}`),
  );
  const distinctSlots = [...distinctMap.values()].sort(
    (a, b) =>
      a.subject.localeCompare(b.subject) || a.other.localeCompare(b.other),
  );
  const { actorKind, actorId } = actorFields(actor);
  let appendedDecisions = 0;

  if (compensateSlots.length > 0) {
    const res = await tx.execute(sql`
      WITH target_slots AS (
        SELECT s.subject, s.channel, s.slot, s."winnerDecisionId"::uuid AS winner_id
        FROM jsonb_to_recordset(${JSON.stringify(compensateSlots)}::jsonb)
          AS s(subject text, channel text, slot text, "winnerDecisionId" text)
      ),
      per_slot AS (
        SELECT ts.subject, ts.channel, ts.slot,
          GREATEST(clock_timestamp(), coalesce((
            SELECT max(d.at) FROM "Decision" d
            WHERE d.subject = ts.subject AND d.channel = ts.channel AND d.slot = ts.slot
          ), '-infinity'::timestamp) + interval '1 millisecond') AS next_at,
          prior.field AS p_field, prior.kind AS p_kind, prior.value AS p_value,
          prior.other AS p_other, prior."proposalHash" AS p_hash,
          prior."actorKind" AS p_actor_kind, prior."actorId" AS p_actor_id,
          (prior.id IS NOT NULL) AS has_prior,
          winner.field AS w_field, winner.other AS w_other
        FROM target_slots ts
        LEFT JOIN "Decision" winner ON winner.id = ts.winner_id
        LEFT JOIN LATERAL (
          SELECT d.id, d.field, d.kind, d.value, d.other, d."proposalHash", d."actorKind", d."actorId"
          FROM "Decision" d
          WHERE d.subject = ts.subject AND d.channel = ts.channel AND d.slot = ts.slot
            AND d.id <> ALL(${uuidArrayParam(plan.allInsertedIds)})
          ORDER BY d.at DESC, d.id DESC LIMIT 1
        ) prior ON TRUE
      )
      INSERT INTO "Decision" (
        channel, subject, slot, field, kind, value, other, "proposalHash", "actorKind", "actorId", at
      )
      SELECT channel, subject, slot,
        CASE WHEN has_prior THEN p_field ELSE w_field END,
        CASE WHEN has_prior THEN p_kind ELSE ${sqlEnumConstant(decisionKind, decisionKind.enum.release)} END,
        CASE WHEN has_prior THEN p_value ELSE NULL END,
        CASE WHEN has_prior THEN p_other ELSE w_other END,
        CASE WHEN has_prior THEN p_hash ELSE NULL END,
        CASE WHEN has_prior THEN p_actor_kind ELSE ${actorKind} END,
        CASE WHEN has_prior THEN p_actor_id ELSE ${actorId} END,
        next_at
      FROM per_slot
    `);
    appendedDecisions += affectedRows(res);
  }

  if (distinctSlots.length > 0) {
    const res = await tx.execute(sql`
      INSERT INTO "Decision" (
        channel, subject, slot, field, kind, value, other, "proposalHash", "actorKind", "actorId", at
      )
      SELECT ${sqlEnumConstant(decisionChannel, decisionChannel.enum.identity)}, p.subject, p.other, NULL, ${sqlEnumConstant(decisionKind, decisionKind.enum.distinct)}, NULL, p.other, NULL,
        ${actorKind}, ${actorId},
        GREATEST(clock_timestamp(), coalesce((
          SELECT max(d.at) FROM "Decision" d
          WHERE d.subject = p.subject AND d.channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.identity)} AND d.slot = p.other
        ), '-infinity'::timestamp) + interval '1 millisecond')
      FROM jsonb_to_recordset(${JSON.stringify(distinctSlots)}::jsonb)
        AS p(subject text, other text)
    `);
    appendedDecisions += affectedRows(res);
  }

  return { restoredPhysical, appendedDecisions };
}

/** Verify physically restored Decision rows match `first_before` natively in Postgres. */
export async function verifyRestoredDecisions(
  tx: DrizzleTransaction,
  receiptId: string,
  plan: DecisionUndoPlan,
): Promise<void> {
  if (plan.physicalUpdateIds.length === 0) return;
  const res = await tx.execute<{ badCount: number }>(sql`
    SELECT count(*)::int AS "badCount"
    FROM cubby_write_receipt_collapse(${receiptId}::uuid, 'Decision') c
    LEFT JOIN "Decision" d ON d.id = (c.pk ->> 'id')::uuid
    WHERE (c.pk ->> 'id')::uuid = ANY(${uuidArrayParam(plan.physicalUpdateIds)})
      AND (
        d.id IS NULL
        OR EXISTS (
          SELECT 1 FROM unnest(c.changed_cols) AS col
          WHERE ${decisionColDiffSql("c.first_before", "c.before_jnulls")}
        )
      )
  `);
  if ((res.rows[0]?.badCount ?? 0) > 0) {
    throw new Error(
      `Post-restore verification failed for ${res.rows[0]?.badCount} Decision row(s) in receipt ${receiptId}.`,
    );
  }
}
