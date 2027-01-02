/**
 * SQL-native append-only `Decision` sealing, verification, stacked-merge
 * resolution, and compensation for merge undo, keeping all JSONB payloads
 * inside PostgreSQL.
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
import type {
  WriteReceiptSealedDecisionSlot,
  WriteReceiptUndoDecisionLink,
} from "~/server/db/write-recorder-schema";
import {
  entityKindForTableName,
  writeRecorderTableRoster,
} from "~/server/db/write-recorder-tables";

type ExecutableTx = Pick<DrizzleTransaction, "execute">;

type DecisionSlotTuple = { subject: string; channel: string; slot: string };

type DecisionUndoPlan = {
  physicalUpdateIds: string[];
  physicalGroups: Array<{ columns: string[]; ids: string[] }>;
  physicalRows: Array<{
    id: string;
    oldSlot: DecisionSlotTuple;
    newSlot: DecisionSlotTuple;
  }>;
  sealedSlots: WriteReceiptSealedDecisionSlot[];
  allInsertedIds: string[];
  allLockSlots: DecisionSlotTuple[];
};

type DecisionUndoConflict = {
  tableName: "Decision";
  pkKey: string;
  entityId: string | null;
  reason: "row_missing" | "column_changed" | "decision_superseded";
  decisionSlot?: DecisionSlotTuple;
  changedColumns?: string[];
};

export type UndoneMergePair = {
  entityKind: string;
  survivorId: string;
  donorId: string;
};

const SKIPPED_ASSIGNMENT_COLUMNS = new Set<string>([
  "id",
  "shortcode",
  "createdAt",
  "updatedAt",
  "deletedAt",
]);

export function writeRecorderActorFields(
  actor: ActorContext | undefined,
  defaultKind: "system",
): { actorKind: DecisionActorKind; actorId: string | null };
export function writeRecorderActorFields(
  actor?: ActorContext,
  defaultKind?: null,
): { actorKind: DecisionActorKind | null; actorId: string | null };
export function writeRecorderActorFields(
  actor?: ActorContext,
  defaultKind: "system" | null = null,
): { actorKind: DecisionActorKind | null; actorId: string | null } {
  if (!actor) return { actorKind: defaultKind, actorId: null };
  if (actor.channel === "system") {
    return { actorKind: "system", actorId: actor.agentId ?? null };
  }
  return actor.agentId
    ? { actorKind: "agent", actorId: actor.agentId }
    : { actorKind: "member", actorId: actor.userId };
}

export const affectedRows = (res: unknown): number =>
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

const slotKey = (s: DecisionSlotTuple) =>
  `${s.subject}\0${s.channel}\0${s.slot}`;

const slotsToJson = (slots: readonly DecisionSlotTuple[]) =>
  JSON.stringify(
    slots.map(({ subject, channel, slot }) => ({ subject, channel, slot })),
  );

async function loadDecisionCollapseRows(
  client: ExecutableTx,
  receiptId: string,
) {
  const [physRes, insRes] = await Promise.all([
    client.execute<{
      id: string;
      changedCols: string[];
      oldSubject: string | null;
      oldChannel: string | null;
      oldSlot: string | null;
      newSubject: string | null;
      newChannel: string | null;
      newSlot: string | null;
    }>(sql`
      SELECT (c.pk ->> 'id') AS id, c.changed_cols AS "changedCols",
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
    `),
    client.execute<{ id: string }>(sql`
      SELECT (pk ->> 'id') AS id
      FROM cubby_write_receipt_collapse(${receiptId}::uuid, 'Decision')
      WHERE first_op = 'INSERT' ORDER BY 1
    `),
  ]);
  return { physRows: physRes.rows, insertedIds: insRes.rows.map((r) => r.id) };
}

export function sqlJsonColumnDiffPredicate(params: {
  columnValue: SQL;
  rawColumn?: SQL;
  columnKey: SQL;
  jsonCol: "c.first_before" | "c.last_after";
  jnullsCol: "c.before_jnulls" | "c.after_jnulls";
}): SQL {
  const {
    columnValue,
    rawColumn = columnValue,
    columnKey,
    jsonCol,
    jnullsCol,
  } = params;
  const jsonExpr = sql.raw(jsonCol);
  const isJnullExpr =
    jnullsCol === "c.before_jnulls"
      ? sql`(${columnKey} = ANY(c.before_jnulls))`
      : sql`(${columnKey} = ANY(c.after_jnulls))`;
  return sql`(CASE
    WHEN ${isJnullExpr} THEN ${columnValue} IS DISTINCT FROM 'null'::jsonb
    WHEN (${jsonExpr} -> ${columnKey}) = 'null'::jsonb THEN ${rawColumn} IS NOT NULL
    ELSE ${columnValue} IS DISTINCT FROM (${jsonExpr} -> ${columnKey})
  END)`;
}

export function sqlJsonRestoreValueExpr(params: {
  columnKey: SQL;
  collapseAlias: "c" | "src";
  type: "jsonb" | "json";
}): SQL {
  const firstBefore = sql.raw(`${params.collapseAlias}.first_before`);
  const isJnullExpr =
    params.collapseAlias === "src"
      ? sql`${params.columnKey} = ANY(src.before_jnulls)`
      : sql`${params.columnKey} = ANY(c.before_jnulls)`;
  if (params.type === "json") {
    return sql`CASE
      WHEN ${isJnullExpr} THEN 'null'::json
      WHEN (${firstBefore} -> ${params.columnKey}) = 'null'::jsonb THEN NULL::json
      ELSE (${firstBefore} -> ${params.columnKey})::text::json END`;
  }
  return sql`CASE
    WHEN ${isJnullExpr} THEN 'null'::jsonb
    WHEN (${firstBefore} -> ${params.columnKey}) = 'null'::jsonb THEN NULL::jsonb
    ELSE (${firstBefore} -> ${params.columnKey}) END`;
}

function decisionColDiffSql(
  jsonCol: "c.first_before" | "c.last_after",
  jnullsCol: "c.before_jnulls" | "c.after_jnulls",
): SQL {
  const valueDiff = sqlJsonColumnDiffPredicate({
    columnValue: sql.raw("d.value"),
    columnKey: sql.raw("'value'"),
    jsonCol,
    jnullsCol,
  });
  return sql`CASE
    WHEN col = 'value' THEN ${valueDiff}
    ELSE (to_jsonb(d) -> col) IS DISTINCT FROM (${sql.raw(jsonCol)} -> col)
  END`;
}

/**
 * Seal the effective `DecisionCurrentState` winner (and prior winner for
 * inserted/rekeyed slots) for every slot touched by the receipt:
 *  1. Inserted `Decision` rows.
 *  2. Both old and new scopes of physically updated `Decision` rows.
 *  3. Canonical identity pairs (declared survivor/donor + any folded `Entity`).
 *  4. Assignment slots for changed non-ignored columns on recorded entity tables.
 */
export async function computeSealedDecisionSlots(
  tx: ExecutableTx,
  receiptId: string,
  undonePairs: readonly UndoneMergePair[],
): Promise<WriteReceiptSealedDecisionSlot[]> {
  const slotMeta = new Map<
    string,
    DecisionSlotTuple & {
      inserted: boolean;
      rekeyOld: boolean;
      rekeyNew: boolean;
    }
  >();
  const addSlot = (
    subject: string | null,
    channel: string | null,
    slot: string | null,
    flags: { inserted?: boolean; rekeyOld?: boolean; rekeyNew?: boolean } = {},
  ) => {
    if (!subject || !channel || slot === null) return;
    const key = `${subject}\0${channel}\0${slot}`;
    const existing = slotMeta.get(key);
    if (existing) {
      if (flags.inserted) existing.inserted = true;
      if (flags.rekeyOld) existing.rekeyOld = true;
      if (flags.rekeyNew) existing.rekeyNew = true;
    } else {
      slotMeta.set(key, {
        subject,
        channel,
        slot,
        inserted: Boolean(flags.inserted),
        rekeyOld: Boolean(flags.rekeyOld),
        rekeyNew: Boolean(flags.rekeyNew),
      });
    }
  };

  // 1-2. Inserted & physically updated Decision rows.
  const { physRows, insertedIds: allInsertedIds } =
    await loadDecisionCollapseRows(tx, receiptId);
  if (allInsertedIds.length > 0) {
    const slotsRes = await tx.execute<DecisionSlotTuple>(sql`
      SELECT DISTINCT d.subject, d.channel, d.slot
      FROM "Decision" d WHERE d.id = ANY(${uuidArrayParam(allInsertedIds)})
    `);
    for (const s of slotsRes.rows) {
      addSlot(s.subject, s.channel, s.slot, { inserted: true });
    }
  }
  const physicalUpdateIds = physRows.map((r) => r.id);
  for (const r of physRows) {
    const scopeChanged =
      r.oldSubject !== r.newSubject ||
      r.oldChannel !== r.newChannel ||
      r.oldSlot !== r.newSlot;
    addSlot(r.oldSubject, r.oldChannel, r.oldSlot, { rekeyOld: scopeChanged });
    addSlot(r.newSubject, r.newChannel, r.newSlot, { rekeyNew: scopeChanged });
  }

  // 3. Canonical identity pairs (declared + folded Entity rows).
  for (const pair of undonePairs) {
    const { subject, other } = canonicalIdentityPair(pair);
    addSlot(subject, decisionChannel.enum.identity, other);
  }
  const netOpUpdate = "update";
  const foldedEntityRes = await tx.execute<{
    kind: string;
    donorId: string;
    survivorId: string;
  }>(sql`
    SELECT e.kind, (c.pk ->> 'id') AS "donorId", (c.last_after ->> 'mergedIntoId') AS "survivorId"
    FROM cubby_write_receipt_collapse(${receiptId}::uuid, 'Entity') c
    JOIN "Entity" e ON e.id = (c.pk ->> 'id')::uuid
    WHERE c.net_op = ${netOpUpdate}
      AND (c.first_before ->> 'mergedIntoId') IS NULL
      AND (c.last_after ->> 'mergedIntoId') IS NOT NULL
  `);
  for (const row of foldedEntityRes.rows) {
    const { subject, other } = canonicalIdentityPair({
      entityKind: row.kind,
      survivorId: row.survivorId,
      donorId: row.donorId,
    });
    addSlot(subject, decisionChannel.enum.identity, other);
  }

  // 4. Assignment slots for changed columns on recorded entity tables.
  const roster = writeRecorderTableRoster();
  const tablesRes = await tx.execute<{ tableName: string }>(sql`
    SELECT DISTINCT "tableName" FROM "WriteReceiptEntry"
    WHERE "receiptId" = ${receiptId}::uuid AND "tableName" <> 'Decision'
    ORDER BY 1
  `);
  for (const { tableName } of tablesRes.rows) {
    const entityKind = entityKindForTableName(tableName);
    const spec = roster.get(tableName);
    if (!entityKind || !spec || spec.mode !== "recorded") continue;
    const rowsRes = await tx.execute<{ id: string; changedCols: string[] }>(sql`
      SELECT (pk ->> 'id') AS id, changed_cols AS "changedCols"
      FROM cubby_write_receipt_collapse(${receiptId}::uuid, ${tableName})
      WHERE net_op = ${netOpUpdate} AND cardinality(changed_cols) > 0 AND (pk ->> 'id') IS NOT NULL
    `);
    for (const row of rowsRes.rows) {
      for (const col of row.changedCols) {
        if (
          SKIPPED_ASSIGNMENT_COLUMNS.has(col) ||
          spec.ignoredForCheck.has(col)
        ) {
          continue;
        }
        addSlot(
          `${entityKind}:${row.id}`,
          decisionChannel.enum.assignment,
          col,
        );
      }
    }
  }

  if (slotMeta.size === 0) return [];
  const allSlots = [...slotMeta.values()].sort(
    (a, b) =>
      a.subject.localeCompare(b.subject) ||
      a.channel.localeCompare(b.channel) ||
      a.slot.localeCompare(b.slot),
  );
  const slotsJson = slotsToJson(allSlots);

  // Query seal-time effective winners for every slot in one set-based query.
  const winnersRes = await tx.execute<
    DecisionSlotTuple & { decisionId: string | null }
  >(sql`
    SELECT s.subject, s.channel, s.slot, dcs."decisionId"::text AS "decisionId"
    FROM jsonb_to_recordset(${slotsJson}::jsonb)
      AS s(subject text, channel text, slot text)
    LEFT JOIN "DecisionCurrentState" dcs
      ON dcs.subject = s.subject AND dcs.channel = s.channel AND dcs.slot = s.slot
  `);
  const winnerByKey = new Map(
    winnersRes.rows.map((r) => [slotKey(r), r.decisionId]),
  );

  // Compute exact prior winner before this receipt's own writes for inserted & rekeyNew slots.
  const needsPrior = allSlots.filter((s) => s.inserted || s.rekeyNew);
  const priorByKey = new Map<string, string | null>();
  if (needsPrior.length > 0) {
    const excludeIds = [...new Set([...allInsertedIds, ...physicalUpdateIds])];
    const priorRes = await tx.execute<
      DecisionSlotTuple & { priorId: string | null }
    >(sql`
      SELECT s.subject, s.channel, s.slot, prior.id::text AS "priorId"
      FROM jsonb_to_recordset(${slotsToJson(needsPrior)}::jsonb)
        AS s(subject text, channel text, slot text)
      LEFT JOIN LATERAL (
        SELECT d.id FROM "Decision" d
        WHERE d.subject = s.subject AND d.channel = s.channel AND d.slot = s.slot
          ${excludeIds.length > 0 ? sql`AND d.id <> ALL(${uuidArrayParam(excludeIds)})` : sql``}
        ORDER BY d.at DESC, d.id DESC LIMIT 1
      ) prior ON TRUE
    `);
    for (const r of priorRes.rows) priorByKey.set(slotKey(r), r.priorId);
  }

  return allSlots.map((s) => {
    const key = slotKey(s);
    return {
      subject: s.subject,
      channel: s.channel,
      slot: s.slot,
      sealedWinnerId: winnerByKey.get(key) ?? null,
      ...(s.inserted
        ? { inserted: true, priorDecisionId: priorByKey.get(key) ?? null }
        : {}),
      ...(s.rekeyOld ? { rekeyOld: true } : {}),
      ...(s.rekeyNew
        ? { rekeyNew: true, priorDecisionId: priorByKey.get(key) ?? null }
        : {}),
    };
  });
}

/** Load `"Decision"` undo plan metadata via `cubby_write_receipt_collapse` (no JSONB in JS). */
export async function loadDecisionUndoPlan(
  client: ExecutableTx,
  receiptId: string,
  sealedDecisions: readonly WriteReceiptSealedDecisionSlot[],
  undonePairs: readonly UndoneMergePair[] = [],
): Promise<DecisionUndoPlan> {
  const { physRows, insertedIds } = await loadDecisionCollapseRows(
    client,
    receiptId,
  );
  const sealedSlots = [...sealedDecisions];
  const groupMap = new Map<string, { columns: string[]; ids: string[] }>();
  const lockSlotMap = new Map<string, DecisionSlotTuple>();
  const addLockSlot = (
    subject: string | null,
    channel: string | null,
    slot: string | null,
  ) => {
    if (subject && channel && slot !== null) {
      lockSlotMap.set(`${subject}\0${channel}\0${slot}`, {
        subject,
        channel,
        slot,
      });
    }
  };

  const physicalUpdateIds: string[] = [];
  const physicalRows: DecisionUndoPlan["physicalRows"] = [];
  for (const r of physRows) {
    physicalUpdateIds.push(r.id);
    const cols = [...r.changedCols].sort();
    const key = cols.join(",");
    const group = groupMap.get(key) ?? { columns: cols, ids: [] };
    group.ids.push(r.id);
    groupMap.set(key, group);
    addLockSlot(r.oldSubject, r.oldChannel, r.oldSlot);
    addLockSlot(r.newSubject, r.newChannel, r.newSlot);
    if (
      r.oldSubject &&
      r.oldChannel &&
      r.oldSlot !== null &&
      r.newSubject &&
      r.newChannel &&
      r.newSlot !== null
    ) {
      physicalRows.push({
        id: r.id,
        oldSlot: {
          subject: r.oldSubject,
          channel: r.oldChannel,
          slot: r.oldSlot,
        },
        newSlot: {
          subject: r.newSubject,
          channel: r.newChannel,
          slot: r.newSlot,
        },
      });
    }
  }
  for (const s of sealedSlots) addLockSlot(s.subject, s.channel, s.slot);
  for (const pair of undonePairs) {
    const { subject, other } = canonicalIdentityPair(pair);
    addLockSlot(subject, decisionChannel.enum.identity, other);
  }

  return {
    physicalUpdateIds,
    physicalGroups: [...groupMap.values()],
    physicalRows,
    sealedSlots,
    allInsertedIds: insertedIds,
    allLockSlots: [...lockSlotMap.values()],
  };
}

/**
 * Resolve mismatched slot winners that came from compensating `Decision` rows
 * appended by later already-undone receipts (`seq > receiptSeq`) and verify
 * effective content equality natively in PostgreSQL.
 */
async function resolveStackedUndoRestorations(
  client: ExecutableTx,
  receiptSeq: number,
  mismatches: ReadonlyArray<{
    slot: WriteReceiptSealedDecisionSlot;
    actualId: string;
  }>,
): Promise<Set<string>> {
  const accepted = new Set<string>();
  if (mismatches.length === 0) return accepted;

  const linksRes = await client.execute<{
    links: WriteReceiptUndoDecisionLink[] | null;
  }>(sql`
    SELECT "undoDecisionLinks" AS links
    FROM "WriteReceipt"
    WHERE "undoneAt" IS NOT NULL
      AND seq > ${receiptSeq}
      AND "undoDecisionLinks" IS NOT NULL
  `);
  const byAppendedId = new Map<string, WriteReceiptUndoDecisionLink>();
  for (const row of linksRes.rows) {
    for (const link of row.links ?? []) {
      byAppendedId.set(link.appendedDecisionId, link);
    }
  }
  if (byAppendedId.size === 0) return accepted;

  const candidates: Array<{
    key: string;
    actualId: string;
    expectedId: string | null;
  }> = [];
  for (const { slot, actualId } of mismatches) {
    let cur: string | null = actualId;
    const seen = new Set<string>();
    let traced = false;
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur);
      const link = byAppendedId.get(cur);
      if (
        !link ||
        link.subject !== slot.subject ||
        link.channel !== slot.channel ||
        link.slot !== slot.slot
      ) {
        break;
      }
      cur = link.restoredDecisionId;
      if (cur === slot.sealedWinnerId) {
        traced = true;
        break;
      }
    }
    if (traced) {
      candidates.push({
        key: slotKey(slot),
        actualId,
        expectedId: slot.sealedWinnerId,
      });
    }
  }
  if (candidates.length === 0) return accepted;

  // Verify natively inside Postgres that each candidate's live Decision row
  // matches the sealed winner's effective content (or `release` when null).
  const payload = candidates.map((c, idx) => ({
    idx,
    actualId: c.actualId,
    expectedId: c.expectedId,
  }));
  const verifyRes = await client.execute<{ idx: number; matches: boolean }>(sql`
    SELECT c.idx,
      CASE
        WHEN c."expectedId" IS NULL THEN (a.id IS NOT NULL AND a.kind = ${sqlEnumConstant(decisionKind, decisionKind.enum.release)})
        ELSE (
          a.id IS NOT NULL AND e.id IS NOT NULL
          AND a.field IS NOT DISTINCT FROM e.field
          AND a.kind IS NOT DISTINCT FROM e.kind
          AND a.value IS NOT DISTINCT FROM e.value
          AND (a.value IS NULL) = (e.value IS NULL)
          AND a.other IS NOT DISTINCT FROM e.other
          AND a."actorKind" IS NOT DISTINCT FROM e."actorKind"
          AND a."actorId" IS NOT DISTINCT FROM e."actorId"
          AND a."proposalHash" IS NOT DISTINCT FROM e."proposalHash"
        )
      END AS matches
    FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
      AS c(idx int, "actualId" uuid, "expectedId" uuid)
    LEFT JOIN "Decision" a ON a.id = c."actualId"
    LEFT JOIN "Decision" e ON e.id = c."expectedId"
  `);
  for (const row of verifyRes.rows) {
    if (row.matches) accepted.add(candidates[row.idx]!.key);
  }
  return accepted;
}

/**
 * Acquire `DecisionCurrentState` slot advisory locks in global sorted order
 * before row locks, then verify physical updates and every sealed slot winner.
 */
export async function checkDecisionUndoPlan(
  client: ExecutableTx,
  receiptId: string,
  receiptSeq: number,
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

  if (plan.sealedSlots.length > 0) {
    const slotsJson = slotsToJson(plan.sealedSlots);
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
    const res = await client.execute<
      DecisionSlotTuple & { actualId: string | null }
    >(sql`
      SELECT s.subject, s.channel, s.slot, dcs."decisionId"::text AS "actualId"
      FROM jsonb_to_recordset(${slotsJson}::jsonb)
        AS s(subject text, channel text, slot text)
      LEFT JOIN "DecisionCurrentState" dcs
        ON dcs.subject = s.subject AND dcs.channel = s.channel AND dcs.slot = s.slot
      ORDER BY s.subject, s.channel, s.slot
    `);
    const actualByKey = new Map(res.rows.map((r) => [slotKey(r), r.actualId]));

    const mismatchedWithActual: Array<{
      slot: WriteReceiptSealedDecisionSlot;
      actualId: string;
    }> = [];
    const hardMismatches: Array<{
      slot: WriteReceiptSealedDecisionSlot;
      actualId: string | null;
    }> = [];

    for (const slot of plan.sealedSlots) {
      const actualId = actualByKey.get(slotKey(slot)) ?? null;
      if (actualId === slot.sealedWinnerId) continue;
      // Refuse stacked compensation on vacated old or rekeyed new scopes so
      // a newer release on a physical-rekey scope can never hide a restored row.
      if (actualId !== null && !slot.rekeyOld && !slot.rekeyNew) {
        mismatchedWithActual.push({ slot, actualId });
      } else {
        hardMismatches.push({ slot, actualId });
      }
    }

    const acceptedStacked = await resolveStackedUndoRestorations(
      client,
      receiptSeq,
      mismatchedWithActual,
    );
    for (const { slot, actualId } of mismatchedWithActual) {
      if (!acceptedStacked.has(slotKey(slot))) {
        hardMismatches.push({ slot, actualId });
      }
    }

    for (const { slot, actualId } of hardMismatches) {
      const refId = actualId ?? slot.sealedWinnerId;
      conflicts.push({
        tableName: "Decision",
        pkKey: JSON.stringify(refId ? { id: refId } : {}),
        entityId: refId,
        reason: "decision_superseded",
        decisionSlot: {
          subject: slot.subject,
          channel: slot.channel,
          slot: slot.slot,
        },
      });
    }
  }

  return conflicts;
}

/**
 * Reverse physical Decision updates, append compensating / `distinct` rows in
 * SQL, and return the compensating decision links for stacked-merge tracking.
 */
export async function applyDecisionUndo(
  tx: DrizzleTransaction,
  receiptId: string,
  plan: DecisionUndoPlan,
  undonePairs: readonly UndoneMergePair[],
  actor?: ActorContext,
): Promise<{
  restoredPhysical: number;
  appendedDecisions: number;
  undoDecisionLinks: WriteReceiptUndoDecisionLink[];
  appendedDistinctLinks: Array<
    DecisionSlotTuple & { appendedDecisionId: string }
  >;
}> {
  let restoredPhysical = 0;

  if (plan.physicalGroups.length > 0) {
    await withDecisionScopeRekey(async () => {
      for (const group of plan.physicalGroups) {
        const setClauses = sql.join(
          group.columns.map((col) =>
            col === "value"
              ? sql`"value" = ${sqlJsonRestoreValueExpr({
                  columnKey: sql.raw("'value'"),
                  collapseAlias: "src",
                  type: "jsonb",
                })}`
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

  const compensateSlots = plan.sealedSlots.filter(
    (s) => s.inserted && !distinctMap.has(slotKey(s)),
  );
  const distinctSlots = [...distinctMap.values()].sort(
    (a, b) =>
      a.subject.localeCompare(b.subject) || a.other.localeCompare(b.other),
  );
  const { actorKind, actorId } = writeRecorderActorFields(actor, "system");
  let undoDecisionLinks: WriteReceiptUndoDecisionLink[] = [];
  let appendedDistinctLinks: Array<
    DecisionSlotTuple & { appendedDecisionId: string }
  > = [];

  if (compensateSlots.length > 0) {
    const compPayload = compensateSlots.map((s) => ({
      subject: s.subject,
      channel: s.channel,
      slot: s.slot,
      winnerId: s.sealedWinnerId,
      priorId: s.priorDecisionId ?? null,
    }));
    const res = await tx.execute<
      DecisionSlotTuple & { appendedId: string; restoredId: string | null }
    >(sql`
      WITH target_slots AS (
        SELECT s.subject, s.channel, s.slot,
          s."winnerId"::uuid AS winner_id, s."priorId"::uuid AS prior_id
        FROM jsonb_to_recordset(${JSON.stringify(compPayload)}::jsonb)
          AS s(subject text, channel text, slot text, "winnerId" text, "priorId" text)
      ),
      per_slot AS (
        SELECT ts.subject, ts.channel, ts.slot,
          GREATEST(clock_timestamp(), coalesce((
            SELECT max(d.at) FROM "Decision" d
            WHERE d.subject = ts.subject AND d.channel = ts.channel AND d.slot = ts.slot
          ), '-infinity'::timestamp) + interval '1 millisecond') AS next_at,
          prior.id AS p_id, prior.field AS p_field, prior.kind AS p_kind, prior.value AS p_value,
          prior.other AS p_other, prior."proposalHash" AS p_hash,
          prior."actorKind" AS p_actor_kind, prior."actorId" AS p_actor_id,
          (prior.id IS NOT NULL) AS has_prior,
          winner.field AS w_field, winner.other AS w_other
        FROM target_slots ts
        LEFT JOIN "Decision" winner ON winner.id = ts.winner_id
        LEFT JOIN "Decision" prior ON prior.id = ts.prior_id
      ),
      inserted AS (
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
        RETURNING subject, channel, slot, id::text AS "appendedId"
      )
      SELECT ins.subject, ins.channel, ins.slot, ins."appendedId", ps.p_id::text AS "restoredId"
      FROM inserted ins
      JOIN per_slot ps
        ON ps.subject = ins.subject AND ps.channel = ins.channel AND ps.slot = ins.slot
    `);
    undoDecisionLinks = res.rows.map((r) => ({
      subject: r.subject,
      channel: r.channel,
      slot: r.slot,
      appendedDecisionId: r.appendedId,
      restoredDecisionId: r.restoredId,
    }));
  }

  if (distinctSlots.length > 0) {
    const res = await tx.execute<
      DecisionSlotTuple & { appendedId: string }
    >(sql`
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
      RETURNING subject, channel, slot, id::text AS "appendedId"
    `);
    appendedDistinctLinks = res.rows.map((r) => ({
      subject: r.subject,
      channel: r.channel,
      slot: r.slot,
      appendedDecisionId: r.appendedId,
    }));
  }

  const planned = compensateSlots.length + distinctSlots.length;
  const appendedDecisions =
    undoDecisionLinks.length + appendedDistinctLinks.length;
  if (appendedDecisions !== planned) {
    throw new Error(
      `Expected to append ${planned} undo Decision(s), appended ${appendedDecisions}.`,
    );
  }

  return {
    restoredPhysical,
    appendedDecisions,
    undoDecisionLinks,
    appendedDistinctLinks,
  };
}

/**
 * Verify physically restored `Decision` rows AND confirm `DecisionCurrentState`
 * holds the exact expected winner for every slot undo touched before marking
 * the receipt undone (catches disabled triggers and hidden restored rows).
 */
export async function verifyRestoredDecisions(
  tx: DrizzleTransaction,
  receiptId: string,
  plan: DecisionUndoPlan,
  undoDecisionLinks: readonly WriteReceiptUndoDecisionLink[],
  appendedDistinctLinks: ReadonlyArray<
    DecisionSlotTuple & { appendedDecisionId: string }
  >,
): Promise<DecisionUndoConflict[]> {
  if (plan.physicalUpdateIds.length > 0) {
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

  const expected = new Map<
    string,
    DecisionSlotTuple & { exact: boolean; expectedId: string | null }
  >();
  const setExp = (
    s: DecisionSlotTuple,
    exact: boolean,
    expectedId: string | null,
  ) =>
    expected.set(slotKey(s), {
      subject: s.subject,
      channel: s.channel,
      slot: s.slot,
      exact,
      expectedId,
    });
  for (const r of plan.physicalRows) {
    const oldKey = slotKey(r.oldSlot);
    if (!expected.has(oldKey)) setExp(r.oldSlot, false, null);
  }
  for (const s of plan.sealedSlots) {
    if (s.rekeyNew) setExp(s, true, s.priorDecisionId ?? null);
  }
  for (const l of undoDecisionLinks) setExp(l, true, l.appendedDecisionId);
  for (const l of appendedDistinctLinks) setExp(l, true, l.appendedDecisionId);
  if (expected.size === 0) return [];

  const checkRes = await tx.execute<
    DecisionSlotTuple & { actualId: string | null }
  >(sql`
    SELECT s.subject, s.channel, s.slot, dcs."decisionId"::text AS "actualId"
    FROM jsonb_to_recordset(${JSON.stringify([...expected.values()])}::jsonb)
      AS s(subject text, channel text, slot text, exact boolean, "expectedId" uuid)
    LEFT JOIN "DecisionCurrentState" dcs
      ON dcs.subject = s.subject AND dcs.channel = s.channel AND dcs.slot = s.slot
    LEFT JOIN LATERAL (
      SELECT d.id FROM "Decision" d
      WHERE NOT s.exact
        AND d.subject = s.subject AND d.channel = s.channel AND d.slot = s.slot
      ORDER BY d.at DESC, d.id DESC LIMIT 1
    ) latest ON TRUE
    WHERE dcs."decisionId" IS DISTINCT FROM (CASE WHEN s.exact THEN s."expectedId" ELSE latest.id END)
    ORDER BY s.subject, s.channel, s.slot
  `);

  return checkRes.rows.map((r) => ({
    tableName: "Decision" as const,
    pkKey: JSON.stringify(r.actualId ? { id: r.actualId } : {}),
    entityId: r.actualId,
    reason: "decision_superseded" as const,
    decisionSlot: { subject: r.subject, channel: r.channel, slot: r.slot },
  }));
}
