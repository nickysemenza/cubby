import type { ActorContext } from "@cubby/schemas/context";
import type {
  DecisionActorKind,
  DecisionChannel,
  DecisionKind,
  ProvenanceJson,
} from "@cubby/schemas/field-provenance";
import { sql } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { withDecisionScopeRekey } from "~/server/db/owned-columns";
import { decision } from "~/server/db/tables/field-provenance";
import type { WriteReceiptOp } from "~/server/db/write-recorder-schema";

type ExecutableTx = Pick<DrizzleTransaction, "execute">;

export type RawDecisionReceiptEntry = {
  seq: number;
  pk: Record<string, unknown>;
  op: WriteReceiptOp;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

type DecisionPhysicalUpdate = {
  id: string;
  firstBefore: Record<string, unknown>;
  lastAfter: Record<string, unknown>;
  lastSeq: number;
};

type DecisionInsertedSlot = {
  subject: string;
  channel: DecisionChannel;
  slot: string;
  lastDecisionId: string;
  lastRow: Record<string, unknown>;
  insertedIds: string[];
};

export type DecisionUndoPlan = {
  physicalUpdates: DecisionPhysicalUpdate[];
  insertedSlots: DecisionInsertedSlot[];
  allInsertedIds: string[];
};

export type DecisionUndoConflict = {
  tableName: "Decision";
  pk: Record<string, unknown>;
  reason: "row_missing" | "column_changed" | "decision_superseded";
  detail?: string;
  changedColumns?: Array<{
    column: string;
    expected: unknown;
    actual: unknown;
  }>;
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
  if (actor.agentId) {
    return { actorKind: "agent", actorId: actor.agentId };
  }
  return { actorKind: "member", actorId: actor.userId };
}

function decisionSlotKey(subject: string, channel: string, slot: string) {
  return `${subject}\0${channel}\0${slot}`;
}

function canonicalIdentityPair(pair: UndoneMergePair): {
  subject: string;
  other: string;
  slotKey: string;
} {
  const [subject, other] = [
    `${pair.entityKind}:${pair.survivorId}`,
    `${pair.entityKind}:${pair.donorId}`,
  ].sort();
  return {
    subject: subject!,
    other: other!,
    slotKey: decisionSlotKey(subject!, "identity", other!),
  };
}

/**
 * Partition recorded `"Decision"` entries into:
 * - physical `UPDATE`s (e.g. `rekeyMergedVendorOrders`) to verify & restore via
 *   `withDecisionScopeRekey`, and
 * - `INSERT`s grouped by `(subject, channel, slot)` so undo verifies
 *   `DecisionCurrentState` still points at this receipt's latest insert and
 *   appends compensating rows restoring the prior effective decision.
 */
export function buildDecisionUndoPlan(
  entries: readonly RawDecisionReceiptEntry[],
  jsonbEqual: (a: unknown, b: unknown) => boolean,
): DecisionUndoPlan {
  const insertedIds = new Set<string>();
  const insertedFinalState = new Map<string, Record<string, unknown>>();
  const physicalMap = new Map<string, DecisionPhysicalUpdate>();

  for (const entry of entries) {
    const id = String(entry.pk.id ?? "");
    if (!id) continue;
    if (entry.op === "INSERT" && entry.after) {
      insertedIds.add(id);
      insertedFinalState.set(id, { ...entry.after });
    } else if (entry.op === "UPDATE" && entry.before && entry.after) {
      if (insertedIds.has(id)) {
        // Row was inserted AND updated within the same receipt; track its final
        // slot in `insertedFinalState` rather than physically reversing it.
        const current = insertedFinalState.get(id) ?? {};
        insertedFinalState.set(id, { ...current, ...entry.after });
        continue;
      }
      const existing = physicalMap.get(id);
      if (!existing) {
        physicalMap.set(id, {
          id,
          firstBefore: { ...entry.before },
          lastAfter: { ...entry.after },
          lastSeq: entry.seq,
        });
      } else {
        existing.lastSeq = entry.seq;
        for (const [k, v] of Object.entries(entry.before)) {
          if (!(k in existing.firstBefore)) existing.firstBefore[k] = v;
        }
        for (const [k, v] of Object.entries(entry.after)) {
          existing.lastAfter[k] = v;
        }
      }
    }
  }

  const physicalUpdates: DecisionPhysicalUpdate[] = [];
  for (const update of physicalMap.values()) {
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const k of Object.keys(update.lastAfter)) {
      if (jsonbEqual(update.firstBefore[k], update.lastAfter[k])) continue;
      before[k] = update.firstBefore[k];
      after[k] = update.lastAfter[k];
    }
    if (Object.keys(after).length > 0) {
      physicalUpdates.push({
        id: update.id,
        firstBefore: before,
        lastAfter: after,
        lastSeq: update.lastSeq,
      });
    }
  }
  physicalUpdates.sort((a, b) => a.id.localeCompare(b.id));

  const slotMap = new Map<string, DecisionInsertedSlot>();
  for (const entry of entries) {
    if (entry.op !== "INSERT") continue;
    const id = String(entry.pk.id ?? "");
    const row = insertedFinalState.get(id);
    if (!row) continue;
    const subject = String(row.subject ?? "");
    const channel = String(row.channel ?? "") as DecisionChannel;
    const slot = String(row.slot ?? "");
    if (!subject || !channel) continue;
    const key = decisionSlotKey(subject, channel, slot);
    const existing = slotMap.get(key);
    if (!existing) {
      slotMap.set(key, {
        subject,
        channel,
        slot,
        lastDecisionId: id,
        lastRow: row,
        insertedIds: [id],
      });
    } else {
      existing.lastDecisionId = id;
      existing.lastRow = row;
      existing.insertedIds.push(id);
    }
  }

  return {
    physicalUpdates,
    insertedSlots: [...slotMap.values()],
    allInsertedIds: [...insertedIds],
  };
}

/**
 * Check that every physically updated `Decision` still matches its after-image
 * and every slot inserted into by this receipt is still governed by this
 * receipt's latest `Decision`.
 */
export async function checkDecisionUndoPlan(
  client: ExecutableTx,
  plan: DecisionUndoPlan,
  jsonbEqual: (a: unknown, b: unknown) => boolean,
  options: { forUpdate: boolean },
): Promise<DecisionUndoConflict[]> {
  const conflicts: DecisionUndoConflict[] = [];
  const lockClause = options.forUpdate ? sql`FOR UPDATE` : sql``;

  for (const upd of plan.physicalUpdates) {
    const res = await client.execute<{ row: Record<string, unknown> }>(sql`
      SELECT to_jsonb(d) AS row
      FROM "Decision" d
      WHERE d.id = ${upd.id}::uuid
      ${lockClause}
    `);
    const current = res.rows[0]?.row;
    if (!current) {
      conflicts.push({
        tableName: "Decision",
        pk: { id: upd.id },
        reason: "row_missing",
      });
      continue;
    }
    const changedColumns: Array<{
      column: string;
      expected: unknown;
      actual: unknown;
    }> = [];
    for (const [col, expected] of Object.entries(upd.lastAfter)) {
      const actual = current[col] ?? null;
      if (!jsonbEqual(expected, actual)) {
        changedColumns.push({ column: col, expected, actual });
      }
    }
    if (changedColumns.length > 0) {
      conflicts.push({
        tableName: "Decision",
        pk: { id: upd.id },
        reason: "column_changed",
        changedColumns,
      });
    }
  }

  for (const slot of plan.insertedSlots) {
    const res = await client.execute<{ decisionId: string }>(sql`
      SELECT "decisionId"
      FROM "DecisionCurrentState"
      WHERE subject = ${slot.subject}
        AND channel = ${slot.channel}
        AND slot = ${slot.slot}
      ${lockClause}
    `);
    const currentDecisionId = res.rows[0]?.decisionId;
    if (currentDecisionId !== slot.lastDecisionId) {
      conflicts.push({
        tableName: "Decision",
        pk: { id: slot.lastDecisionId },
        reason: "decision_superseded",
        detail: `${slot.channel}:${slot.subject}/${slot.slot}`,
      });
    }
  }

  return conflicts;
}

/**
 * Reverse `"Decision"` changes without rewriting or deleting any append-only
 * insert:
 * 1. Physically restore rekey `UPDATE`s under `withDecisionScopeRekey`.
 * 2. Append compensating `"Decision"` rows restoring the prior effective
 *    decision per inserted slot (or `"release"` only when no prior decision
 *    existed in that slot).
 * 3. Append `"distinct"` identity decisions for every undone `(survivor, donor)`
 *    pair so sweeps and imports do not re-merge them.
 */
export async function applyDecisionUndo(
  tx: DrizzleTransaction,
  plan: DecisionUndoPlan,
  undonePairs: readonly UndoneMergePair[],
  actor?: ActorContext,
): Promise<{ restoredPhysical: number; appendedDecisions: number }> {
  let restoredPhysical = 0;

  if (plan.physicalUpdates.length > 0) {
    await withDecisionScopeRekey(async () => {
      for (const upd of [...plan.physicalUpdates].sort(
        (a, b) => b.lastSeq - a.lastSeq,
      )) {
        const cols = Object.keys(upd.firstBefore);
        if (cols.length === 0) continue;
        const setClauses = sql.join(
          cols.map(
            (col) => sql`${sql.identifier(col)} = r.${sql.identifier(col)}`,
          ),
          sql`, `,
        );
        await tx.execute(sql`
          UPDATE "Decision" AS t
          SET ${setClauses}
          FROM jsonb_populate_record(NULL::"Decision", ${JSON.stringify(upd.firstBefore)}::jsonb) AS r
          WHERE t.id = ${upd.id}::uuid
        `);
        restoredPhysical += 1;
      }
    });
  }

  const distinctBySlot = new Map<
    string,
    { subject: string; other: string; pair: UndoneMergePair }
  >();
  for (const pair of undonePairs) {
    const canon = canonicalIdentityPair(pair);
    distinctBySlot.set(canon.slotKey, {
      subject: canon.subject,
      other: canon.other,
      pair,
    });
  }

  const { actorKind, actorId } = actorFields(actor);
  const toInsert: Array<typeof decision.$inferInsert> = [];

  // Ensure appended compensating/distinct rows sort strictly newer than any
  // existing row in the same millisecond (DecisionCurrentState orders by
  // `at DESC, id DESC`).
  const maxAtRes = await tx.execute<{ maxAt: Date | string | null }>(sql`
    SELECT max(at) AS "maxAt"
    FROM "DecisionCurrentState"
  `);
  const rawMaxAt = maxAtRes.rows[0]?.maxAt;
  const maxAtMs =
    rawMaxAt instanceof Date
      ? rawMaxAt.getTime()
      : typeof rawMaxAt === "string"
        ? Date.parse(rawMaxAt)
        : 0;
  const baseMs = Math.max(
    Date.now(),
    (Number.isFinite(maxAtMs) ? maxAtMs : 0) + 1,
  );
  let offsetMs = 0;
  const nextAt = () => new Date(baseMs + offsetMs++);

  const excludeInsertedSql =
    plan.allInsertedIds.length > 0
      ? sql`AND id <> ALL(ARRAY[${sql.join(
          plan.allInsertedIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}]::uuid[])`
      : sql``;

  for (const slot of plan.insertedSlots) {
    const key = decisionSlotKey(slot.subject, slot.channel, slot.slot);
    // An undone pair's identity slot is immediately superseded by `distinct`.
    if (distinctBySlot.has(key)) continue;

    const priorRes = await tx.execute<{
      field: string | null;
      kind: DecisionKind;
      value: ProvenanceJson | null;
      other: string | null;
      proposalHash: string | null;
    }>(sql`
      SELECT field, kind, value, other, "proposalHash"
      FROM "Decision"
      WHERE subject = ${slot.subject}
        AND channel = ${slot.channel}
        AND slot = ${slot.slot}
        ${excludeInsertedSql}
      ORDER BY at DESC, id DESC
      LIMIT 1
    `);
    const prior = priorRes.rows[0];
    if (prior) {
      toInsert.push({
        channel: slot.channel,
        subject: slot.subject,
        slot: slot.slot,
        field: prior.field,
        kind: prior.kind,
        value: prior.value,
        other: prior.other,
        proposalHash: prior.proposalHash,
        actorKind,
        actorId,
        at: nextAt(),
      });
    } else {
      toInsert.push({
        channel: slot.channel,
        subject: slot.subject,
        slot: slot.slot,
        field:
          typeof slot.lastRow.field === "string" ? slot.lastRow.field : null,
        kind: "release",
        value: null,
        other:
          typeof slot.lastRow.other === "string" ? slot.lastRow.other : null,
        proposalHash: null,
        actorKind,
        actorId,
        at: nextAt(),
      });
    }
  }

  for (const { subject, other } of distinctBySlot.values()) {
    toInsert.push({
      channel: "identity",
      subject,
      slot: other,
      field: null,
      kind: "distinct",
      value: null,
      other,
      proposalHash: null,
      actorKind,
      actorId,
      at: nextAt(),
    });
  }

  if (toInsert.length > 0) {
    await tx.insert(decision).values(toInsert);
  }

  return { restoredPhysical, appendedDecisions: toInsert.length };
}
