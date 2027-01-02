/**
 * Transaction-scoped Postgres write recorder and generic merge undo core.
 *
 * Collapse, after-image checks, reference digests, and set-based restores
 * grouped by `(table, changed-column set)` execute inside PostgreSQL. JS sees
 * only table names, keys, column names, and structured conflict labels.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import { FOOD_EDIT_UNDO_SECTION } from "@cubby/schemas/food-edit-undo";
import { sql, type SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  boundTransaction,
  databaseForTransaction,
  getDb,
  hasBeforeCommitBoundary,
  parentTransactionDatabase,
  tryEnrollBeforeCommitEffect,
  validateSavepoint,
  withTransaction,
} from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { acquireMoneyLock, withMoneyLock } from "~/server/db/money-lock";
import { readMoneyLockParent } from "~/server/db/money-lock-state";
import {
  applyDecisionUndo,
  checkDecisionUndoPlan,
  computeSealedDecisionSlots,
  loadDecisionUndoPlan,
  type UndoneMergePair,
  verifyRestoredDecisions,
} from "~/server/db/write-recorder-decisions";
import {
  COLUMN_TRIGGERED_DEPENDENTS,
  computeReferenceDigest,
  diffReferenceDigests,
} from "~/server/db/write-recorder-digest";
import {
  WRITE_RECORDER_VERSION,
  type WriteReceiptDependentScope,
  type WriteReceiptReferenceDigest,
  writeReceiptReferenceDigestSchema,
  type WriteReceiptReferenceDigestTarget,
  type WriteReceiptSealedDecisionSlot,
  writeReceiptSealedDecisionSlotsSchema,
} from "~/server/db/write-recorder-schema";
import {
  allTriggeredWriteTables,
  type RecordedWriteTable,
  tableNameForEntityKind,
  writeRecorderTableRoster,
} from "~/server/db/write-recorder-tables";

export type UndoTouchedSummary = {
  readonly touchedIdsByTable: ReadonlyMap<string, readonly string[]>;
  readonly entityLiveChanges: readonly {
    id: string;
    kind: string;
    wasLiveBeforeUndo: boolean;
    isLiveAfterUndo: boolean;
  }[];
  readonly preUndoPurchaseIds: readonly string[];
  readonly preUndoShipmentIds: readonly string[];
};

export type UndoWriteReceiptHooks = {
  acquireLocks?: (
    tx: DrizzleTransaction,
    touchedIdsByTable: ReadonlyMap<string, readonly string[]>,
  ) => Promise<void>;
  afterRestore?: (
    tx: DrizzleTransaction,
    summary: UndoTouchedSummary,
  ) => Promise<void>;
  onUndoneAudit?: (
    tx: DrizzleTransaction,
    info: {
      receiptId: string;
      entityKind: string;
      survivorId: string;
      donorIds: readonly string[];
      actor: ActorContext;
    },
  ) => Promise<void>;
};

export type WriteRecorderTx = Database | DrizzleTransaction;
type ExecutableTx = Pick<DrizzleTransaction, "execute">;

const executable = (db: WriteRecorderTx): ExecutableTx =>
  "execute" in db ? db : getDb(db);

function asBoundTransaction(tx: WriteRecorderTx): DrizzleTransaction {
  if ("rollback" in tx) return tx;
  const open = boundTransaction(tx);
  if (open) return open;
  throw new Error("withWriteReceipt requires an open transaction");
}

function rootTransaction(tx: DrizzleTransaction): object {
  let cur: object = tx;
  const seen = new Set<object>();
  while (!seen.has(cur)) {
    seen.add(cur);
    const mp = readMoneyLockParent(cur);
    if (mp) {
      cur = mp;
      continue;
    }
    const tp = parentTransactionDatabase(cur as DrizzleTransaction);
    const parentTx = tp ? boundTransaction(tp) : undefined;
    if (parentTx && parentTx !== cur) {
      cur = parentTx;
      continue;
    }
    break;
  }
  return cur;
}

export type UndoConflictMismatch = {
  tableName: string;
  pkKey: string;
  entityId?: string | null;
  entityKind?: string;
  entityShortcode?: string;
  label?: string;
  reason:
    | "row_missing"
    | "row_reappeared"
    | "column_changed"
    | "decision_superseded"
    | "reference_added"
    | "reference_removed"
    | "reference_changed"
    | "later_live_receipt"
    | "constraint_violation"
    | "unsupported_version"
    | "receipt_tampered"
    | "unknown_table";
  detail?: string;
  blockingReceiptId?: string;
  changedColumns?: string[];
  /** Internal decision slot metadata resolved to public shortcodes before output. */
  decisionSlot?: { subject: string; channel: string; slot: string };
};

export class WriteReceiptUndoConflictError extends Error {
  readonly receiptId: string;
  readonly conflicts: readonly UndoConflictMismatch[];

  constructor(receiptId: string, conflicts: readonly UndoConflictMismatch[]) {
    super(formatUndoRefusalMessage(conflicts));
    this.name = "WriteReceiptUndoConflictError";
    this.receiptId = receiptId;
    this.conflicts = conflicts;
  }
}

const UUID_INLINE_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const RAW_SCOPE_INLINE_RE =
  /\b(?:vendor|product|purchase|financialTransaction|purchaseEvent|email|expense|inventory|shipment):[^\s/,;)]+/giu;

function sanitizePublicText(text: string): string {
  return text
    .replace(RAW_SCOPE_INLINE_RE, "record")
    .replace(UUID_INLINE_RE, "record");
}

export function formatUndoConflictDetail(
  reason: UndoConflictMismatch["reason"],
): string {
  switch (reason) {
    case "later_live_receipt":
      return "Included in a later merge";
    case "reference_added":
      return "Added after this merge";
    case "reference_removed":
      return "Removed after this merge";
    case "reference_changed":
    case "column_changed":
      return "Edited after this merge";
    case "row_missing":
      return "Deleted after this merge";
    case "row_reappeared":
      return "Restored after this merge";
    case "decision_superseded":
      return "Changed by a later decision";
    case "constraint_violation":
      return "Conflicts with current records";
    case "unsupported_version":
    case "receipt_tampered":
    case "unknown_table":
      return "Merge receipt could not be verified";
  }
}

function formatUndoRefusalMessage(
  conflicts: readonly UndoConflictMismatch[],
): string {
  if (conflicts.length === 0) {
    return "This merge can’t be undone because related records changed afterward.";
  }
  const reasons = new Set(conflicts.map((conflict) => conflict.reason));
  if (reasons.has("later_live_receipt")) {
    return "A later merge touches the same records. Undo that merge first.";
  }
  if (
    reasons.has("unsupported_version") ||
    reasons.has("receipt_tampered") ||
    reasons.has("unknown_table")
  ) {
    return "This merge receipt can’t be undone automatically.";
  }
  if (reasons.has("constraint_violation")) {
    return "Undoing this merge conflicts with current records.";
  }
  const only = (allowed: ReadonlySet<UndoConflictMismatch["reason"]>) =>
    [...reasons].every((reason) => allowed.has(reason));
  if (only(new Set(["reference_added"]))) {
    return conflicts.length === 1
      ? "A linked record was added after this merge."
      : "New linked records were added after this merge.";
  }
  if (only(new Set(["reference_removed", "row_missing", "row_reappeared"]))) {
    return conflicts.length === 1
      ? "A linked record was removed or restored after this merge."
      : "Linked records were removed or restored after this merge.";
  }
  if (only(new Set(["column_changed", "reference_changed"]))) {
    return conflicts.length === 1
      ? "A record from this merge was edited afterward."
      : "Records from this merge were edited afterward.";
  }
  if (only(new Set(["decision_superseded"]))) {
    return "A later decision superseded part of this merge.";
  }
  return "Records from this merge changed afterward.";
}

type WithWriteReceiptOptions = {
  section?: string;
  entityKind?: string;
  survivorId?: string;
  donorIds?: readonly string[];
  actor?: ActorContext;
};

type WriteReceiptHeader = {
  id: string;
  seq: number;
  recorderVersion: number;
  createdAt: Date;
  sealedAt: Date | null;
  undoneAt: Date | null;
  section: string | null;
  entityKind: string | null;
  survivorId: string | null;
  donorIds: string[];
};

export type UndoWriteReceiptResult = {
  receiptId: string;
  alreadyUndone: boolean;
  restoredRows: number;
  deletedRows: number;
  reinsertedRows: number;
  restoredDecisions: number;
  appendedDecisions: number;
  tablesTouched: string[];
};

type ReceiptSummary = {
  receiptId: string;
  entityKind: string | null;
  survivorId: string | null;
  donorIds: string[];
  createdAt: Date;
};

type InspectWriteReceiptUndoResult =
  | { status: "not_found"; receiptId: string; reason: string }
  | ({ status: "already_undone"; undoneAt: Date } & ReceiptSummary)
  | ({
      status: "blocked";
      reason: string;
      conflicts: readonly UndoConflictMismatch[];
    } & ReceiptSummary)
  | ({ status: "undoable"; tablesTouched: string[] } & ReceiptSummary);

// --- Trigger manifest verification (uncached; runs inside recording tx at section close) ---

const pgArrayArg = (values: readonly string[]) =>
  `{${values.map((v) => `"${v}"`).join(",")}}`;

const EXPECTED_TRIGGER_WHEN_RE =
  /WHEN\s+\(\(?current_setting\('cubby\.write_receipt'(?:::text)?,\s*true\)\s*<>\s*''(?:::text)?\)?\)/u;

async function ensureWriteRecorderTriggersInstalled(
  client: ExecutableTx,
): Promise<void> {
  const [roleRes, trigRes] = await Promise.all([
    client.execute<{ role: string }>(
      sql`SELECT current_setting('session_replication_role') AS role`,
    ),
    client.execute<{
      tableName: string;
      triggerName: string;
      enabled: string;
      tgtype: number;
      fnName: string;
      triggerDef: string;
    }>(sql`
      SELECT c.relname AS "tableName", t.tgname AS "triggerName", t.tgenabled::text AS enabled,
        t.tgtype::int AS tgtype, p.proname AS "fnName", pg_get_triggerdef(t.oid) AS "triggerDef"
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgname LIKE '%\_write\_record' ESCAPE '\'
    `),
  ]);

  const role = roleRes.rows[0]?.role;
  if (role !== "origin") {
    throw new Error(
      `Write recorder requires session_replication_role = 'origin' (current: '${role ?? "unknown"}').`,
    );
  }

  const byTable = new Map(trigRes.rows.map((r) => [r.tableName, r]));
  const problems: string[] = [];
  for (const spec of allTriggeredWriteTables()) {
    const actual = byTable.get(spec.table);
    const expectedTgtype = spec.mode === "append-only" ? 21 : 29;
    const expectedCall = `cubby_write_record('${pgArrayArg(spec.pkColumns)}', '${pgArrayArg(spec.jsonColumns)}')`;
    const issue = !actual
      ? "missing trigger"
      : actual.triggerName !== `${spec.table}_write_record`
        ? "unexpected trigger name"
        : actual.enabled !== "O" && actual.enabled !== "A"
          ? "disabled trigger"
          : actual.tgtype !== expectedTgtype
            ? "wrong trigger events"
            : actual.fnName !== "cubby_write_record"
              ? "wrong trigger function"
              : !EXPECTED_TRIGGER_WHEN_RE.test(actual.triggerDef)
                ? "missing or altered WHEN condition"
                : !actual.triggerDef.includes(expectedCall)
                  ? "mismatched trigger args"
                  : null;
    if (issue) problems.push(`${issue} on "${spec.table}"`);
  }
  if (problems.length > 0) {
    throw new Error(
      `Write recorder triggers do not match manifest (${problems.length} issue(s)): ${problems.slice(0, 5).join("; ")}`,
    );
  }
}

// --- Transaction-ancestry-scoped frames ---

type ActiveReceiptFrame = {
  readonly frameId: symbol;
  readonly receiptId: string;
  readonly section: string | null;
  readonly rootTx: object;
  activeJoined: number;
  closed: boolean;
};

type ActiveReceiptAlsState = {
  readonly frame: ActiveReceiptFrame;
  readonly joinedDepth: number;
};

const activeFramesByRootTx = new WeakMap<object, ActiveReceiptFrame[]>();
const activeReceiptAls = new AsyncLocalStorage<ActiveReceiptAlsState>();

export function currentWriteReceiptId(tx?: WriteRecorderTx): string | null {
  if (tx) {
    const bound = "rollback" in tx ? tx : boundTransaction(tx);
    if (!bound) return null;
    return (
      activeFramesByRootTx.get(rootTransaction(bound))?.at(-1)?.receiptId ??
      null
    );
  }
  return activeReceiptAls.getStore()?.frame.receiptId ?? null;
}

function actorHeaderFields(actor?: ActorContext) {
  if (!actor) return { actorKind: null, actorId: null };
  if (actor.channel === "system")
    return { actorKind: "system", actorId: actor.agentId ?? null };
  return actor.agentId
    ? { actorKind: "agent", actorId: actor.agentId }
    : { actorKind: "member", actorId: actor.userId };
}

export async function withWriteReceipt<T>(
  tx: WriteRecorderTx,
  run: (receiptId: string) => Promise<T>,
): Promise<{ receiptId: string; value: T }>;
export async function withWriteReceipt<T>(
  tx: WriteRecorderTx,
  options: WithWriteReceiptOptions,
  run: (receiptId: string) => Promise<T>,
): Promise<{ receiptId: string; value: T }>;
export async function withWriteReceipt<T>(
  tx: WriteRecorderTx,
  optionsOrRun: WithWriteReceiptOptions | ((receiptId: string) => Promise<T>),
  maybeRun?: (receiptId: string) => Promise<T>,
): Promise<{ receiptId: string; value: T }> {
  const options: WithWriteReceiptOptions =
    typeof optionsOrRun === "function" ? {} : optionsOrRun;
  const run = typeof optionsOrRun === "function" ? optionsOrRun : maybeRun!;
  const boundTx = asBoundTransaction(tx);
  const rootTx = rootTransaction(boundTx);
  if (
    (!hasBeforeCommitBoundary(tx) && !hasBeforeCommitBoundary(boundTx)) ||
    !hasBeforeCommitBoundary(rootTx)
  ) {
    throw new Error(
      "withWriteReceipt requires a transaction opened with withTransaction or a managed commit boundary.",
    );
  }
  const stack = activeFramesByRootTx.get(rootTx) ?? [];
  const topFrame = stack.at(-1);
  const alsState = activeReceiptAls.getStore();
  const matchingAls =
    alsState && alsState.frame.rootTx === rootTx ? alsState : null;

  if (topFrame && topFrame.frameId !== matchingAls?.frame.frameId) {
    throw new Error(
      "Overlapping write receipt sections on the same transaction are not allowed.",
    );
  }
  if (topFrame && !options.section) {
    topFrame.activeJoined += 1;
    try {
      const joinedValue = await activeReceiptAls.run(
        { frame: topFrame, joinedDepth: (matchingAls?.joinedDepth ?? 0) + 1 },
        () => run(topFrame.receiptId),
      );
      return { receiptId: topFrame.receiptId, value: joinedValue };
    } finally {
      topFrame.activeJoined -= 1;
    }
  }
  if (topFrame && topFrame.activeJoined !== (matchingAls?.joinedDepth ?? 0)) {
    throw new Error(
      "Overlapping write receipt sections on the same transaction are not allowed.",
    );
  }

  const receiptId = crypto.randomUUID();
  const frame: ActiveReceiptFrame = {
    frameId: Symbol("write-receipt"),
    receiptId,
    section: options.section ?? null,
    rootTx,
    activeJoined: 0,
    closed: false,
  };
  stack.push(frame);
  activeFramesByRootTx.set(rootTx, stack);

  let value: T;
  let succeeded = false;
  let gucSet = false;
  try {
    const { actorKind, actorId } = actorHeaderFields(options.actor);
    await boundTx.execute(sql`
      INSERT INTO "WriteReceipt" (
        id, "recorderVersion", "parentReceiptId", section, "entityKind", "survivorId", "donorIds", "actorKind", "actorId"
      ) VALUES (
        ${receiptId}::uuid, ${WRITE_RECORDER_VERSION}, ${topFrame?.receiptId ?? null}::uuid,
        ${options.section ?? null}, ${options.entityKind ?? null}, ${options.survivorId ?? null}::uuid,
        ${options.donorIds ? JSON.stringify([...options.donorIds]) : null}::jsonb, ${actorKind}, ${actorId}
      )
    `);
    await boundTx.execute(
      sql`SELECT set_config('cubby.write_receipt', ${receiptId}, true)`,
    );
    gucSet = true;
    value = await activeReceiptAls.run({ frame, joinedDepth: 0 }, () =>
      run(receiptId),
    );
    if (frame.closed) {
      throw new Error(
        "Write receipt frame closed because enclosing transaction ended.",
      );
    }
    // Verify trigger manifest & replication role inside the recording tx at section
    // close, when every written table is already locked against concurrent DDL.
    await ensureWriteRecorderTriggersInstalled(boundTx);
    succeeded = true;
  } finally {
    frame.closed = true;
    const idx = stack.lastIndexOf(frame);
    if (idx !== -1) {
      // If an outer frame exits while orphaned child frames remain, mark them
      // closed so they never touch a released pooled connection later.
      for (let i = idx + 1; i < stack.length; i++) stack[i]!.closed = true;
      stack.splice(idx, 1);
    }
    const parentStillOpen =
      !topFrame || (!topFrame.closed && stack.includes(topFrame));
    if (stack.length === 0) activeFramesByRootTx.delete(rootTx);
    if (gucSet && parentStillOpen) {
      try {
        await boundTx.execute(
          sql`SELECT set_config('cubby.write_receipt', ${topFrame?.receiptId ?? ""}, true)`,
        );
      } catch {
        // SILENT: transaction already aborted; Postgres clears transaction-local GUCs on rollback.
      }
    }
  }

  if (succeeded) {
    if (options.donorIds?.length) {
      const uniqueDonors = [...new Set(options.donorIds)].sort();
      const donorTable = options.entityKind
        ? tableNameForEntityKind(options.entityKind)
        : null;
      const requiredTables = donorTable ? ["Entity", donorTable] : ["Entity"];
      const res = await boundTx.execute<{ tableName: string; cnt: number }>(sql`
        SELECT "tableName", count(DISTINCT pk ->> 'id')::int AS cnt
        FROM "WriteReceiptEntry"
        WHERE "receiptId" = ${receiptId}::uuid
          AND "tableName" = ANY(${textArrayParam(requiredTables)})
          AND (pk ->> 'id') = ANY(${textArrayParam(uniqueDonors)})
        GROUP BY "tableName"
      `);
      const byTable = new Map(res.rows.map((r) => [r.tableName, r.cnt]));
      for (const reqTable of requiredTables) {
        const missing = uniqueDonors.length - (byTable.get(reqTable) ?? 0);
        if (missing > 0) {
          throw new Error(
            `Refusing to seal merge receipt: missing recorded "${reqTable}" write for ${missing} declared donor(s).`,
          );
        }
      }
    }
    // Capture sealed decision winners and entry count at section close (before
    // later writes in the enclosing transaction can supersede them).
    const undonePairs = pairsForReceipt(
      options.entityKind,
      options.survivorId,
      options.donorIds,
    );
    const [capturedDecisions, countRes] = await Promise.all([
      computeSealedDecisionSlots(boundTx, receiptId, undonePairs),
      boundTx.execute<{ cnt: number }>(sql`
        SELECT count(*)::int AS cnt FROM "WriteReceiptEntry"
        WHERE "receiptId" = ${receiptId}::uuid
      `),
    ]);
    const capturedEntryCount = Number(countRes.rows[0]?.cnt ?? 0);

    const sealEffect = (sealTx: DrizzleTransaction) =>
      sealWriteReceipt(
        sealTx,
        receiptId,
        options,
        capturedDecisions,
        capturedEntryCount,
      );
    const enrolled =
      tryEnrollBeforeCommitEffect(tx, "publication", sealEffect) ||
      tryEnrollBeforeCommitEffect(boundTx, "publication", sealEffect);
    if (!enrolled) {
      throw new Error(
        "withWriteReceipt requires a transaction opened with withTransaction or a managed commit boundary.",
      );
    }
  }
  return { receiptId, value: value! };
}

function pairsForReceipt(
  entityKind: string | null | undefined,
  survivorId: string | null | undefined,
  donorIds: readonly string[] | null | undefined,
): UndoneMergePair[] {
  return entityKind && survivorId && donorIds?.length
    ? donorIds.map((donorId) => ({ entityKind, survivorId, donorId }))
    : [];
}

async function sealWriteReceipt(
  tx: DrizzleTransaction,
  receiptId: string,
  options: WithWriteReceiptOptions,
  sealedDecisions: readonly WriteReceiptSealedDecisionSlot[],
  entryCount: number,
): Promise<void> {
  const targets = new Map<string, WriteReceiptReferenceDigestTarget>();
  const add = (kind: string | null | undefined, id: string) => {
    if (kind && id)
      targets.set(`${kind}\0${id}`, { entityKind: kind, entityId: id });
  };
  if (options.entityKind && options.survivorId)
    add(options.entityKind, options.survivorId);
  for (const donorId of options.donorIds ?? [])
    add(options.entityKind, donorId);

  const entityRes = await tx.execute<{ id: string; kind: string }>(sql`
    SELECT DISTINCT target.id::text AS id, target.kind
    FROM "WriteReceiptEntry" w
    JOIN "Entity" e ON e.id = (w.pk ->> 'id')::uuid
    JOIN "Entity" target ON target.id = e.id OR target.id = e."mergedIntoId"
    WHERE w."receiptId" = ${receiptId}::uuid AND w."tableName" = 'Entity'
  `);
  for (const row of entityRes.rows) add(row.kind, row.id);

  const dependentScopes: WriteReceiptDependentScope[] = [];
  for (const parentTable of Object.keys(COLUMN_TRIGGERED_DEPENDENTS).sort()) {
    const spec = COLUMN_TRIGGERED_DEPENDENTS[parentTable]!;
    const res = await tx.execute<{ id: string }>(sql`
      SELECT DISTINCT (pk ->> 'id') AS id
      FROM cubby_write_receipt_collapse(${receiptId}::uuid, ${parentTable})
      WHERE net_op <> 'noop'
        AND (
          net_op = ANY(${textArrayParam(["insert", "delete"])})
          OR EXISTS (
            SELECT 1 FROM unnest(changed_cols) AS col
            WHERE col = ANY(${textArrayParam(spec.triggerColumns)})
          )
        )
        AND (pk ->> 'id') IS NOT NULL
      ORDER BY 1
    `);
    if (res.rows.length > 0) {
      dependentScopes.push({
        parentTable,
        parentIds: res.rows.map((r) => r.id),
      });
    }
  }

  const digest = await computeReferenceDigest(
    tx,
    [...targets.values()],
    dependentScopes,
    { forUpdate: false },
  );

  await tx.execute(sql`
    UPDATE "WriteReceipt"
    SET "sealedAt" = now(),
      "entryCount" = ${entryCount},
      "referenceDigest" = ${JSON.stringify(digest)}::jsonb,
      "sealedDecisions" = ${JSON.stringify(sealedDecisions)}::jsonb
    WHERE id = ${receiptId}::uuid
  `);
}

// --- SQL column helpers ---

function pkJoinCondition(spec: RecordedWriteTable, t: string, c: string): SQL {
  return sql.join(
    spec.pkColumns.map((col) => {
      const lhs = sql`${sql.raw(t)}.${sql.identifier(col)}`;
      const rhs = sql`(${sql.raw(c)}.pk ->> ${col})`;
      const st = spec.columnsByName.get(col)?.sqlType ?? "text";
      if (st === "uuid") return sql`${lhs} = ${rhs}::uuid`;
      if (st === "integer" || st === "int4")
        return sql`${lhs} = ${rhs}::integer`;
      if (st === "bigint" || st === "int8") return sql`${lhs} = ${rhs}::bigint`;
      return sql`${lhs}::text = ${rhs}`;
    }),
    sql` AND `,
  );
}

const isSingleUuidId = (spec: RecordedWriteTable) =>
  spec.pkColumns.length === 1 &&
  spec.pkColumns[0] === "id" &&
  spec.columnsByName.get("id")?.sqlType === "uuid";

function sqlColumnDiffPredicate(
  spec: RecordedWriteTable,
  t: string,
  jsonCol: "c.first_before" | "c.last_after",
  jnullsCol: "c.before_jnulls" | "c.after_jnulls",
  col: string,
): SQL {
  const meta = spec.columnsByName.get(col);
  const jsonExpr = sql.raw(jsonCol);
  if (meta?.isJsonb || meta?.isJson) {
    const tVal = meta.isJson
      ? sql`${sql.raw(t)}.${sql.identifier(col)}::jsonb`
      : sql`${sql.raw(t)}.${sql.identifier(col)}`;
    const isJnullExpr =
      jnullsCol === "c.before_jnulls"
        ? sql`(${col}::text = ANY(c.before_jnulls))`
        : sql`(${col}::text = ANY(c.after_jnulls))`;
    return sql`(CASE
      WHEN ${isJnullExpr} THEN ${tVal} IS DISTINCT FROM 'null'::jsonb
      WHEN (${jsonExpr} -> ${col}::text) = 'null'::jsonb THEN ${sql.raw(t)}.${sql.identifier(col)} IS NOT NULL
      ELSE ${tVal} IS DISTINCT FROM (${jsonExpr} -> ${col}::text)
    END)`;
  }
  return sql`((to_jsonb(${sql.raw(t)}) -> ${col}::text) IS DISTINCT FROM (${jsonExpr} -> ${col}::text))`;
}

function sqlMismatchArrayExpr(
  spec: RecordedWriteTable,
  jsonCol: "c.first_before" | "c.last_after",
  jnullsCol: "c.before_jnulls" | "c.after_jnulls",
): SQL {
  const cols = spec.columns
    .map((c) => c.name)
    .filter((n) => !spec.ignoredForCheck.has(n));
  if (cols.length === 0) return sql`'{}'::text[]`;
  const jsonExpr = sql.raw(jsonCol);
  return sql`ARRAY_REMOVE(ARRAY[${sql.join(
    cols.map(
      (col) =>
        sql`CASE WHEN ${jsonExpr} ? ${col}::text AND ${sqlColumnDiffPredicate(spec, "t", jsonCol, jnullsCol, col)} THEN ${col}::text ELSE NULL END`,
    ),
    sql`, `,
  )}]::text[], NULL)`;
}

function sqlRestoreValueExpr(
  spec: RecordedWriteTable,
  col: string,
  popAlias: string,
): SQL {
  const meta = spec.columnsByName.get(col);
  if (meta?.isJsonb) {
    return sql`CASE
      WHEN ${col} = ANY(c.before_jnulls) THEN 'null'::jsonb
      WHEN (c.first_before -> ${col}) = 'null'::jsonb THEN NULL::jsonb
      ELSE (c.first_before -> ${col}) END`;
  }
  if (meta?.isJson) {
    return sql`CASE
      WHEN ${col} = ANY(c.before_jnulls) THEN 'null'::json
      WHEN (c.first_before -> ${col}) = 'null'::jsonb THEN NULL::json
      ELSE (c.first_before -> ${col})::text::json END`;
  }
  return sql`${sql.raw(popAlias)}.${sql.identifier(col)}`;
}

// --- Header lookup, inspection, and planning ---

type ReceiptRow = {
  id: string;
  seq: string | number;
  recorderVersion: number;
  createdAt: Date | string;
  sealedAt: Date | string | null;
  undoneAt: Date | string | null;
  section: string | null;
  entityKind: string | null;
  survivorId: string | null;
  donorIds: string[] | null;
  entryCount: number | null;
  referenceDigest: WriteReceiptReferenceDigest | null;
  sealedDecisions: WriteReceiptSealedDecisionSlot[] | null;
};

const toDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));

async function loadReceiptRow(
  client: ExecutableTx,
  receiptId: string,
  options: { full?: boolean; forUpdate?: boolean } = {},
): Promise<ReceiptRow | null> {
  const extra = options.full
    ? sql`, "entryCount", "referenceDigest", "sealedDecisions"`
    : sql``;
  const res = await client.execute<ReceiptRow>(sql`
    SELECT id::text AS id, seq, "recorderVersion", "createdAt", "sealedAt", "undoneAt",
      section, "entityKind", "survivorId"::text AS "survivorId", "donorIds"${extra}
    FROM "WriteReceipt" WHERE id = ${receiptId}::uuid ${options.forUpdate ? sql`FOR UPDATE` : sql``}
  `);
  return res.rows[0] ?? null;
}

export async function readWriteReceiptHeader(
  db: WriteRecorderTx,
  receiptId: string,
): Promise<WriteReceiptHeader | null> {
  const row = await loadReceiptRow(executable(db), receiptId);
  return row
    ? {
        id: row.id,
        seq: Number(row.seq),
        recorderVersion: Number(row.recorderVersion),
        createdAt: toDate(row.createdAt),
        sealedAt: row.sealedAt ? toDate(row.sealedAt) : null,
        undoneAt: row.undoneAt ? toDate(row.undoneAt) : null,
        section: row.section,
        entityKind: row.entityKind,
        survivorId: row.survivorId,
        donorIds: row.donorIds ?? [],
      }
    : null;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function extractUuids(text: string): string[] {
  return [...text.matchAll(UUID_INLINE_RE)].map((m) => m[0]);
}

function formatDecisionSlotLabel(
  slot: { subject: string; channel: string; slot: string },
  byId: ReadonlyMap<string, { kind: string; shortcode: string | null }>,
): string {
  const resolveRef = (raw: string) =>
    extractUuids(raw)
      .map((id) => byId.get(id)?.shortcode)
      .filter((code): code is string => !!code)
      .join(", ") || null;
  if (slot.channel === "identity") {
    const left = resolveRef(slot.subject);
    const right = resolveRef(slot.slot);
    return left && right
      ? `Decision on ${left} and ${right} (identity)`
      : "Decision (identity pair)";
  }
  const slotName = UUID_INLINE_RE.test(slot.slot)
    ? (resolveRef(slot.slot) ?? "slot")
    : sanitizePublicText(slot.slot);
  const target = resolveRef(slot.subject);
  if (slot.subject.startsWith("purchaseEvent:")) {
    return target
      ? `Decision on order scope for ${target} (${slotName})`
      : `Decision on order scope (${slotName})`;
  }
  return target
    ? `Decision on ${target} (${slotName})`
    : `Decision (${slot.channel} ${slotName})`;
}

async function enrichConflictLabels(
  client: ExecutableTx,
  conflicts: UndoConflictMismatch[],
): Promise<void> {
  const idSet = new Set<string>();
  for (const c of conflicts) {
    if (c.entityId && UUID_RE.test(c.entityId)) idSet.add(c.entityId);
    if (c.decisionSlot) {
      for (const u of extractUuids(
        `${c.decisionSlot.subject} ${c.decisionSlot.slot}`,
      )) {
        idSet.add(u);
      }
    } else if (!c.label && c.pkKey) {
      for (const u of extractUuids(c.pkKey)) idSet.add(u);
    }
  }

  const byId = new Map<string, { kind: string; shortcode: string | null }>();
  if (idSet.size > 0) {
    const res = await client.execute<{
      id: string;
      kind: string;
      shortcode: string | null;
    }>(sql`
      SELECT id::text AS id, kind, shortcode FROM "Entity" WHERE id = ANY(${uuidArrayParam([...idSet])})
    `);
    for (const r of res.rows) {
      byId.set(r.id, { kind: r.kind, shortcode: r.shortcode });
    }
  }

  for (const c of conflicts) {
    if (c.decisionSlot) {
      const subjectEntity = extractUuids(c.decisionSlot.subject)
        .map((id) => ({ id, info: byId.get(id) }))
        .find((entry) => entry.info?.shortcode);
      if (subjectEntity?.info?.shortcode) {
        c.entityId = subjectEntity.id;
        c.entityKind = subjectEntity.info.kind;
        c.entityShortcode = subjectEntity.info.shortcode;
      }
      c.label = formatDecisionSlotLabel(c.decisionSlot, byId);
      c.detail = undefined;
      continue;
    }
    const entity = c.entityId ? byId.get(c.entityId) : undefined;
    const pkEntity =
      !entity?.shortcode && c.pkKey
        ? extractUuids(c.pkKey)
            .map((id) => ({ id, info: byId.get(id) }))
            .find((entry) => entry.info?.shortcode)
        : undefined;
    const resolvedEntity = entity?.shortcode
      ? { id: c.entityId!, info: entity }
      : pkEntity;
    if (resolvedEntity?.info?.shortcode) {
      c.entityId = resolvedEntity.id;
      c.entityKind = resolvedEntity.info.kind;
      c.entityShortcode = resolvedEntity.info.shortcode;
    }
    if (!c.label) {
      const pkShortcode = pkEntity?.info?.shortcode ?? undefined;
      c.label = entity?.shortcode
        ? c.tableName === "WriteReceipt"
          ? entity.shortcode
          : `${c.tableName} ${entity.shortcode}`
        : pkShortcode
          ? `${c.tableName} on ${pkShortcode}`
          : entity
            ? `${c.tableName} (${entity.kind})`
            : undefined;
    }
    if (c.label) c.label = sanitizePublicText(c.label);
    if (c.detail) c.detail = sanitizePublicText(c.detail);
  }
}

type UpdatePhase = "vacate_soft_delete" | "live_update" | "revive_soft_delete";

type TableCollapsePlan = {
  tableName: string;
  spec: RecordedWriteTable;
  insertCount: number;
  deleteCount: number;
  updateGroups: Array<{
    phase: UpdatePhase;
    columns: string[];
    rowCount: number;
  }>;
  touchedIds: string[];
};

const receiptConflict = (
  reason: UndoConflictMismatch["reason"],
  detail: string,
): UndoConflictMismatch => ({
  tableName: "WriteReceipt",
  pkKey: "",
  reason,
  detail,
});

async function prepareReceiptUndoPlan(
  client: ExecutableTx,
  receipt: ReceiptRow,
): Promise<
  | { ok: false; conflicts: UndoConflictMismatch[] }
  | {
      ok: true;
      recordedPlans: TableCollapsePlan[];
      referenceDigest: WriteReceiptReferenceDigest;
      sealedDecisions: WriteReceiptSealedDecisionSlot[];
    }
> {
  const fail = (
    reason: UndoConflictMismatch["reason"],
    detail: string,
  ): { ok: false; conflicts: UndoConflictMismatch[] } => ({
    ok: false,
    conflicts: [receiptConflict(reason, detail)],
  });
  if (receipt.section === FOOD_EDIT_UNDO_SECTION) {
    return fail(
      "receipt_tampered",
      "receipt is a food-edit receipt, not a merge receipt",
    );
  }
  if (Number(receipt.recorderVersion) !== WRITE_RECORDER_VERSION) {
    return fail(
      "unsupported_version",
      `unsupported recorder version ${receipt.recorderVersion} (expected ${WRITE_RECORDER_VERSION})`,
    );
  }
  const parsedDigest = writeReceiptReferenceDigestSchema.safeParse(
    receipt.referenceDigest,
  );
  if (!parsedDigest.success) {
    return fail("receipt_tampered", "missing or malformed reference digest");
  }
  const parsedDecisions = writeReceiptSealedDecisionSlotsSchema.safeParse(
    receipt.sealedDecisions,
  );
  if (!parsedDecisions.success) {
    return fail("receipt_tampered", "missing or malformed sealed decisions");
  }
  const countRes = await client.execute<{ cnt: number }>(sql`
    SELECT count(*)::int AS cnt FROM "WriteReceiptEntry"
    WHERE "receiptId" = ${receipt.id}::uuid
  `);
  const actualCount = Number(countRes.rows[0]?.cnt ?? 0);
  if (
    receipt.entryCount === null ||
    Number(receipt.entryCount) !== actualCount
  ) {
    return fail(
      "receipt_tampered",
      `entry count mismatch (sealed ${receipt.entryCount ?? "none"}, found ${actualCount})`,
    );
  }
  const { plans: recordedPlans, unknownTables } =
    await loadRecordedCollapsePlans(client, receipt.id);
  if (unknownTables.length > 0) {
    return {
      ok: false,
      conflicts: unknownTables.map((tableName) => ({
        tableName,
        pkKey: "",
        reason: "unknown_table",
        detail: `unknown or unrecorded table "${tableName}"`,
      })),
    };
  }
  return {
    ok: true,
    recordedPlans,
    referenceDigest: parsedDigest.data,
    sealedDecisions: parsedDecisions.data,
  };
}

async function requireReceiptUndoPlan(tx: ExecutableTx, receipt: ReceiptRow) {
  // Require origin replication role so DecisionCurrentState / derived triggers run.
  const role = await tx.execute<{ role: string }>(
    sql`SELECT current_setting('session_replication_role') AS role`,
  );
  if (role.rows[0]?.role !== "origin") {
    throw new WriteReceiptUndoConflictError(receipt.id, [
      receiptConflict(
        "constraint_violation",
        "session_replication_role must be origin during undo",
      ),
    ]);
  }
  const prepared = await prepareReceiptUndoPlan(tx, receipt);
  if (!prepared.ok) {
    throw new WriteReceiptUndoConflictError(receipt.id, prepared.conflicts);
  }
  return prepared;
}

async function loadRecordedCollapsePlans(
  client: ExecutableTx,
  receiptId: string,
): Promise<{ plans: TableCollapsePlan[]; unknownTables: string[] }> {
  const roster = writeRecorderTableRoster();
  const tablesRes = await client.execute<{ tableName: string }>(sql`
    SELECT DISTINCT "tableName" FROM "WriteReceiptEntry"
    WHERE "receiptId" = ${receiptId}::uuid AND "tableName" <> 'Decision'
    ORDER BY "tableName" ASC
  `);

  const plans: TableCollapsePlan[] = [];
  const unknownTables: string[] = [];
  for (const { tableName } of tablesRes.rows) {
    const spec = roster.get(tableName);
    if (!spec || spec.mode !== "recorded") {
      unknownTables.push(tableName);
      continue;
    }
    const opUpdate = "update";
    const phaseNone = "none";
    const phaseExpr = spec.hasDeletedAt
      ? sql`CASE
          WHEN net_op <> ${opUpdate} THEN ${phaseNone}
          WHEN (first_before ->> 'deletedAt') IS NOT NULL AND (last_after ->> 'deletedAt') IS NULL THEN 'vacate_soft_delete'
          WHEN (first_before ->> 'deletedAt') IS NULL AND (last_after ->> 'deletedAt') IS NOT NULL THEN 'revive_soft_delete'
          ELSE 'live_update' END`
      : sql`CASE WHEN net_op = ${opUpdate} THEN 'live_update' ELSE ${phaseNone} END`;

    const groupRes = await client.execute<{
      netOp: "insert" | "update" | "delete";
      phase: "none" | UpdatePhase;
      changedCols: string[];
      rowCount: number;
    }>(sql`
      SELECT net_op AS "netOp", ${phaseExpr} AS phase, changed_cols AS "changedCols", count(*)::int AS "rowCount"
      FROM cubby_write_receipt_collapse(${receiptId}::uuid, ${tableName})
      WHERE net_op <> 'noop'
      GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
    `);

    let insertCount = 0;
    let deleteCount = 0;
    const updateGroups: TableCollapsePlan["updateGroups"] = [];
    for (const r of groupRes.rows) {
      if (r.netOp === "insert") insertCount += r.rowCount;
      else if (r.netOp === "delete") deleteCount += r.rowCount;
      else if (r.netOp === "update" && r.phase !== "none") {
        updateGroups.push({
          phase: r.phase,
          columns: r.changedCols,
          rowCount: r.rowCount,
        });
      }
    }
    if (insertCount === 0 && deleteCount === 0 && updateGroups.length === 0) {
      continue;
    }

    const touchedIds = isSingleUuidId(spec)
      ? (
          await client.execute<{ id: string }>(sql`
            SELECT DISTINCT (pk ->> 'id') AS id
            FROM cubby_write_receipt_collapse(${receiptId}::uuid, ${tableName})
            WHERE net_op <> 'noop' AND (pk ->> 'id') IS NOT NULL ORDER BY 1
          `)
        ).rows.map((r) => r.id)
      : [];

    plans.push({
      tableName,
      spec,
      insertCount,
      deleteCount,
      updateGroups,
      touchedIds,
    });
  }
  return { plans, unknownTables };
}

async function checkReceiptUndoState(
  client: ExecutableTx,
  receipt: ReceiptRow,
  recordedPlans: readonly TableCollapsePlan[],
  referenceDigest: WriteReceiptReferenceDigest,
  sealedDecisions: readonly WriteReceiptSealedDecisionSlot[],
  undonePairs: readonly UndoneMergePair[],
  options: { forUpdate: boolean },
) {
  const conflicts: UndoConflictMismatch[] = [];

  // 1. Later live receipts ordered strictly by monotonic `WriteReceipt.seq`.
  const laterRes = await client.execute<{
    id: string;
    entityKind: string | null;
    survivorId: string | null;
  }>(sql`
    SELECT DISTINCT r.id::text AS id, r."entityKind", r."survivorId"::text AS "survivorId", r.seq
    FROM "WriteReceipt" r
    WHERE r.id <> ${receipt.id}::uuid AND r."sealedAt" IS NOT NULL AND r."undoneAt" IS NULL
      AND (r.section IS NULL OR r.section <> ${FOOD_EDIT_UNDO_SECTION})
      AND r.seq > ${Number(receipt.seq)}
      AND (
        (${receipt.entityKind}::text IS NOT NULL AND ${receipt.survivorId}::uuid IS NOT NULL
          AND r."entityKind" = ${receipt.entityKind} AND r."survivorId" = ${receipt.survivorId}::uuid)
        OR EXISTS (
          SELECT 1 FROM "WriteReceiptEntry" e1
          JOIN "WriteReceiptEntry" e2
            ON e2."tableName" = e1."tableName" AND md5(e2.pk::text) = md5(e1.pk::text) AND e2.pk = e1.pk
          WHERE e1."receiptId" = ${receipt.id}::uuid AND e2."receiptId" = r.id
        )
      )
    ORDER BY r.seq DESC LIMIT 10
  `);
  for (const later of laterRes.rows) {
    conflicts.push({
      tableName: "WriteReceipt",
      pkKey: JSON.stringify({ id: later.id }),
      entityId: later.survivorId,
      reason: "later_live_receipt",
      blockingReceiptId: later.id,
      detail:
        later.entityKind && later.survivorId
          ? `${later.entityKind} merge`
          : undefined,
    });
  }

  // 2. Lock and check every recorded table's collapsed rows natively in Postgres.
  for (const plan of recordedPlans) {
    const spec = plan.spec;
    const joinSql = pkJoinCondition(spec, "t", "c");
    const pk0 = sql`t.${sql.identifier(spec.pkColumns[0]!)}`;
    if (options.forUpdate) {
      const orderSql = sql.join(
        spec.pkColumns.map((col) => sql`t.${sql.identifier(col)} ASC`),
        sql`, `,
      );
      await client.execute(sql`
        SELECT 1 FROM ${sql.identifier(plan.tableName)} AS t
        JOIN cubby_write_receipt_collapse(${receipt.id}::uuid, ${plan.tableName}) AS c
          ON c.net_op <> 'noop' AND ${joinSql}
        ORDER BY ${orderSql} FOR UPDATE OF t
      `);
    }

    const mismatchExpr = sqlMismatchArrayExpr(
      spec,
      "c.last_after",
      "c.after_jnulls",
    );
    const entityIdSql = isSingleUuidId(spec)
      ? sql`(c.pk ->> 'id')`
      : sql`NULL::text`;
    const opDelete = "delete";
    const checkRes = await client.execute<{
      pkKey: string;
      entityId: string | null;
      netOp: "insert" | "update" | "delete";
      rowExists: boolean;
      mismatchedCols: string[] | null;
    }>(sql`
      SELECT c.pk::text AS "pkKey", ${entityIdSql} AS "entityId", c.net_op AS "netOp",
        (${pk0} IS NOT NULL) AS "rowExists",
        CASE WHEN c.net_op = ${opDelete} OR ${pk0} IS NULL THEN NULL ELSE ${mismatchExpr} END AS "mismatchedCols"
      FROM cubby_write_receipt_collapse(${receipt.id}::uuid, ${plan.tableName}) AS c
      LEFT JOIN ${sql.identifier(plan.tableName)} AS t ON ${joinSql}
      WHERE c.net_op <> 'noop' AND (
        (c.net_op = ${opDelete} AND ${pk0} IS NOT NULL)
        OR (c.net_op = ANY(${textArrayParam(["insert", "update"])}) AND ${pk0} IS NULL)
        OR (c.net_op = ANY(${textArrayParam(["insert", "update"])}) AND ${pk0} IS NOT NULL AND cardinality(${mismatchExpr}) > 0)
      )
      ORDER BY c.first_seq ASC
    `);
    for (const row of checkRes.rows) {
      const reason =
        row.netOp === "delete"
          ? "row_reappeared"
          : !row.rowExists
            ? "row_missing"
            : row.mismatchedCols?.length
              ? "column_changed"
              : null;
      if (!reason) continue;
      conflicts.push({
        tableName: plan.tableName,
        pkKey: row.pkKey,
        entityId: row.entityId,
        reason,
        ...(reason === "column_changed"
          ? { changedColumns: row.mismatchedCols! }
          : {}),
      });
    }
  }

  // 3. Check append-only Decision state (sorted slot advisory locks first when forUpdate).
  const decisionPlan = await loadDecisionUndoPlan(
    client,
    receipt.id,
    sealedDecisions,
    undonePairs,
  );
  conflicts.push(
    ...(await checkDecisionUndoPlan(
      client,
      receipt.id,
      Number(receipt.seq),
      decisionPlan,
      { forUpdate: options.forUpdate },
    )),
  );

  // 4. Lock & check seal-time reference + column-dependent digest.
  const liveDigest = await computeReferenceDigest(
    client,
    referenceDigest.targets,
    referenceDigest.dependentScopes,
    { forUpdate: options.forUpdate },
  );
  const seen = new Set(conflicts.map((c) => `${c.tableName}\0${c.pkKey}`));
  for (const diff of diffReferenceDigests(referenceDigest, liveDigest)) {
    if (seen.has(`${diff.tableName}\0${diff.pkKey}`)) continue;
    conflicts.push({
      tableName: diff.tableName,
      pkKey: diff.pkKey,
      entityId: diff.entityId,
      reason: diff.reason,
    });
  }

  if (conflicts.length > 0) await enrichConflictLabels(client, conflicts);
  return { conflicts, decisionPlan };
}

const collectTouchedTables = (
  plans: readonly TableCollapsePlan[],
  touchedDecision: boolean,
) =>
  [
    ...new Set([
      ...plans.map((p) => p.tableName),
      ...(touchedDecision ? ["Decision"] : []),
    ]),
  ].sort();

export async function inspectWriteReceiptUndo(
  db: WriteRecorderTx,
  receiptId: string,
): Promise<InspectWriteReceiptUndoResult> {
  const client = executable(db);
  const receipt = await loadReceiptRow(client, receiptId, { full: true });
  if (!receipt || !receipt.sealedAt) {
    return {
      status: "not_found",
      receiptId,
      reason: "Merge receipt was not found.",
    };
  }
  const base = {
    receiptId: receipt.id,
    entityKind: receipt.entityKind,
    survivorId: receipt.survivorId,
    donorIds: receipt.donorIds ?? [],
    createdAt: toDate(receipt.createdAt),
  };
  if (receipt.undoneAt) {
    return {
      status: "already_undone",
      ...base,
      undoneAt: toDate(receipt.undoneAt),
    };
  }
  const blocked = (conflicts: readonly UndoConflictMismatch[]) => ({
    status: "blocked" as const,
    ...base,
    reason: formatUndoRefusalMessage(conflicts),
    conflicts,
  });

  const prepared = await prepareReceiptUndoPlan(client, receipt);
  if (!prepared.ok) return blocked(prepared.conflicts);
  const { recordedPlans, referenceDigest, sealedDecisions } = prepared;
  const { conflicts, decisionPlan } = await checkReceiptUndoState(
    client,
    receipt,
    recordedPlans,
    referenceDigest,
    sealedDecisions,
    pairsForReceipt(receipt.entityKind, receipt.survivorId, base.donorIds),
    { forUpdate: false },
  );
  if (conflicts.length > 0) return blocked(conflicts);
  return {
    status: "undoable",
    ...base,
    tablesTouched: collectTouchedTables(
      recordedPlans,
      decisionPlan.physicalUpdateIds.length > 0 ||
        decisionPlan.allInsertedIds.length > 0,
    ),
  };
}

/** Checks and locks the recorder side of a settlement fold before its import inverse. */
export async function prepareSettlementFoldReceiptClosure(
  db: Database,
  input: {
    receiptId: string | undefined;
    survivorId: string;
    donorIds: readonly string[];
    foldId: string;
    decisionId: string;
    decisionSubject: string;
    decisionSlot: string;
    decisionValue: unknown;
  },
): Promise<(() => Promise<void>) | undefined> {
  const tx = asBoundTransaction(db);
  await acquireMoneyLock(tx);
  const { receiptId, survivorId, donorIds, foldId, decisionId } = input;
  const receipt = receiptId
    ? await loadReceiptRow(tx, receiptId, { full: true, forUpdate: true })
    : null;
  const owners = await tx.execute<{ id: string; isOriginal: boolean }>(sql`
    SELECT r.id::text AS id,
      d.id = ${decisionId}::uuid
        AND d.field = ${input.decisionSlot}
        AND d.value = ${JSON.stringify(input.decisionValue)}::jsonb
        AND e.after = to_jsonb(d)
        AS "isOriginal"
    FROM "Decision" d
    JOIN "WriteReceiptEntry" e ON e."tableName" = 'Decision' AND e.op = 'INSERT'
      AND md5(e.pk::text) = md5(jsonb_build_object('id', d.id)::text)
      AND e.pk = jsonb_build_object('id', d.id)
    JOIN "WriteReceipt" r ON r.id = e."receiptId"
    WHERE d.subject = ${input.decisionSubject} AND d.channel = ${decisionChannel.enum.assignment}
      AND d.slot = ${input.decisionSlot} AND d.kind = ${decisionKind.enum.set}
      AND d.value ->> 'foldId' = ${foldId}
      AND (
        r.section = 'bank-order-set-fold' OR r.id = ${receiptId ?? null}::uuid
        OR ${!receiptId && donorIds.length > 0}
      )
    LIMIT 2
  `);
  if (!receiptId && owners.rows.length === 0) return undefined;

  const recordedDonors = new Set(receipt?.donorIds ?? []);
  const owner = owners.rows[0];
  if (
    !receipt?.sealedAt ||
    receipt.undoneAt ||
    receipt.section !== "bank-order-set-fold" ||
    receipt.entityKind !== "purchase" ||
    receipt.survivorId !== survivorId ||
    donorIds.length === 0 ||
    new Set(donorIds).size !== donorIds.length ||
    recordedDonors.size !== receipt.donorIds?.length ||
    recordedDonors.size !== donorIds.length ||
    !donorIds.every((id) => recordedDonors.has(id)) ||
    owners.rows.length !== 1 ||
    owner?.id !== receipt.id ||
    !owner.isOriginal
  ) {
    throw new WriteReceiptUndoConflictError(receiptId ?? owner?.id ?? "", [
      receiptConflict(
        "receipt_tampered",
        "settlement fold receipt ownership could not be verified",
      ),
    ]);
  }

  const prepared = await requireReceiptUndoPlan(tx, receipt);
  const { conflicts } = await checkReceiptUndoState(
    tx,
    receipt,
    prepared.recordedPlans,
    prepared.referenceDigest,
    prepared.sealedDecisions,
    pairsForReceipt("purchase", survivorId, donorIds),
    { forUpdate: true },
  );
  if (conflicts.length > 0) {
    const blocking: UndoConflictMismatch[] = [];
    for (const conflict of conflicts) {
      // Import reversal leaves archived references alone. The recorder includes
      // them in its digest even when the fold never touched them.
      const { reason, tableName, entityId } = conflict;
      if (reason === "reference_added" && entityId) {
        const archivedReference =
          tableName === "Shipment"
            ? sql`SELECT id FROM "Shipment" WHERE id = ${entityId}::uuid
                AND "purchaseId" = ${survivorId}::uuid AND "deletedAt" IS NOT NULL`
            : tableName === "EntityAttachment"
              ? sql`SELECT id FROM "EntityAttachment" WHERE id = ${entityId}::uuid
                  AND "entityKind" = ${entitySchema.enum.purchase} AND "entityId" = ${survivorId}::uuid
                  AND "deletedAt" IS NOT NULL`
              : null;
        if (
          archivedReference &&
          (await tx.execute<{ id: string }>(archivedReference)).rows.length > 0
        ) {
          continue;
        }
      }
      blocking.push(conflict);
    }
    if (blocking.length > 0) {
      throw new WriteReceiptUndoConflictError(receipt.id, blocking);
    }
  }

  return async () => {
    const updated = await tx.execute(sql`
      UPDATE "WriteReceipt" SET "undoneAt" = now()
      WHERE id = ${receipt.id}::uuid AND "undoneAt" IS NULL
    `);
    assertAffectedRows(updated, 1, "close", "WriteReceipt");
  };
}

export async function inspectLatestUndoableMerge(
  db: WriteRecorderTx,
  entityKind: string,
  survivorId: string,
): Promise<InspectWriteReceiptUndoResult | null> {
  const res = await executable(db).execute<{ id: string }>(sql`
    SELECT id::text AS id FROM "WriteReceipt"
    WHERE "entityKind" = ${entityKind} AND "survivorId" = ${survivorId}::uuid AND "sealedAt" IS NOT NULL
      AND (section IS NULL OR section <> ${FOOD_EDIT_UNDO_SECTION})
    ORDER BY (CASE WHEN "undoneAt" IS NULL THEN 0 ELSE 1 END) ASC, seq DESC
    LIMIT 1
  `);
  const latest = res.rows[0];
  return latest ? inspectWriteReceiptUndo(db, latest.id) : null;
}

// --- Set-based SQL restore engine ---

function extractPgConstraintError(error: unknown) {
  const obj =
    error && typeof error === "object"
      ? "cause" in error && error.cause && typeof error.cause === "object"
        ? (error.cause as Record<string, unknown>)
        : (error as Record<string, unknown>)
      : null;
  const code = typeof obj?.code === "string" ? obj.code : null;
  if (code !== "23505" && code !== "23503") return null;
  return {
    code,
    table: typeof obj?.table === "string" ? obj.table : undefined,
    constraint:
      typeof obj?.constraint === "string" ? obj.constraint : undefined,
  };
}

const affectedRows = (res: unknown): number =>
  res && typeof res === "object" && "rowCount" in res
    ? Number((res as { rowCount: number | null }).rowCount ?? 0)
    : 0;

function assertAffectedRows(
  res: unknown,
  expected: number,
  verb: string,
  tableName: string,
): number {
  const count = affectedRows(res);
  if (count !== expected) {
    throw new Error(
      `Expected to ${verb} ${expected} row(s) in "${tableName}", affected ${count}.`,
    );
  }
  return count;
}

async function applyUpdateGroup(
  tx: DrizzleTransaction,
  receiptId: string,
  plan: TableCollapsePlan,
  group: TableCollapsePlan["updateGroups"][number],
): Promise<number> {
  const spec = plan.spec;
  const restoreCols = group.columns.filter(
    (col) => !spec.neverRestoreColumns.has(col),
  );
  if (restoreCols.length === 0) return 0;

  const setClauses = sql.join(
    restoreCols.map((col) =>
      col === "updatedAt" && spec.hasUpdatedAt
        ? sql`"updatedAt" = CASE WHEN t."updatedAt" IS NOT DISTINCT FROM pop_after."updatedAt" THEN pop_before."updatedAt" ELSE t."updatedAt" END`
        : sql`${sql.identifier(col)} = ${sqlRestoreValueExpr(spec, col, "pop_before")}`,
    ),
    sql`, `,
  );
  const phaseSql = !spec.hasDeletedAt
    ? sql`TRUE`
    : group.phase === "vacate_soft_delete"
      ? sql`(c.first_before ->> 'deletedAt') IS NOT NULL AND (c.last_after ->> 'deletedAt') IS NULL`
      : group.phase === "revive_soft_delete"
        ? sql`(c.first_before ->> 'deletedAt') IS NULL AND (c.last_after ->> 'deletedAt') IS NOT NULL`
        : sql`NOT ((c.first_before ->> 'deletedAt') IS NOT NULL AND (c.last_after ->> 'deletedAt') IS NULL)
              AND NOT ((c.first_before ->> 'deletedAt') IS NULL AND (c.last_after ->> 'deletedAt') IS NOT NULL)`;

  const opUpdate = "update";
  const res = await tx.execute(sql`
    UPDATE ${sql.identifier(plan.tableName)} AS t
    SET ${setClauses}
    FROM cubby_write_receipt_collapse(${receiptId}::uuid, ${plan.tableName}) AS c
    CROSS JOIN LATERAL jsonb_populate_record(NULL::${sql.identifier(plan.tableName)}, c.first_before) AS pop_before
    CROSS JOIN LATERAL jsonb_populate_record(NULL::${sql.identifier(plan.tableName)}, c.last_after) AS pop_after
    WHERE c.net_op = ${opUpdate} AND c.changed_cols = ${textArrayParam(group.columns)}
      AND ${phaseSql} AND ${pkJoinCondition(spec, "t", "c")}
  `);
  return assertAffectedRows(res, group.rowCount, "restore", plan.tableName);
}

async function restoreRecordedTables(
  tx: DrizzleTransaction,
  receiptId: string,
  plans: readonly TableCollapsePlan[],
) {
  const byFkAsc = [...plans].sort(
    (a, b) =>
      a.spec.fkInsertRank - b.spec.fkInsertRank ||
      a.tableName.localeCompare(b.tableName),
  );
  const byFkDesc = [...byFkAsc].reverse();
  const hardDeletedTables = new Set(
    plans.filter((p) => p.deleteCount > 0).map((p) => p.tableName),
  );

  let deletedRows = 0;
  let reinsertedRows = 0;
  let restoredRows = 0;
  let activeTable = "WriteReceipt";

  const runUpdatePhase = async (
    ordered: readonly TableCollapsePlan[],
    phase: UpdatePhase,
    predicate: (p: TableCollapsePlan) => boolean = () => true,
  ) => {
    for (const plan of ordered) {
      if (!predicate(plan)) continue;
      activeTable = plan.tableName;
      for (const group of plan.updateGroups) {
        if (group.phase === phase) {
          restoredRows += await applyUpdateGroup(tx, receiptId, plan, group);
        }
      }
    }
  };

  try {
    // Phase 1: delete merge-inserted rows (children -> parents).
    for (const plan of byFkDesc) {
      if (plan.insertCount === 0) continue;
      activeTable = plan.tableName;
      const res = await tx.execute(sql`
        DELETE FROM ${sql.identifier(plan.tableName)} AS t
        USING cubby_write_receipt_collapse(${receiptId}::uuid, ${plan.tableName}) AS c
        WHERE c.net_op = 'insert' AND ${pkJoinCondition(plan.spec, "t", "c")}
      `);
      deletedRows += assertAffectedRows(
        res,
        plan.insertCount,
        "delete",
        plan.tableName,
      );
    }

    // Phase 2: vacate soft-delete updates (children -> parents).
    await runUpdatePhase(byFkDesc, "vacate_soft_delete");

    // Phase 3a: live updates whose FK parents have no hard-deleted rows.
    await runUpdatePhase(
      byFkAsc,
      "live_update",
      (p) => !p.spec.fkParents.some((parent) => hardDeletedTables.has(parent)),
    );

    // Phase 3b: re-insert hard-deleted rows (parents -> children).
    for (const plan of byFkAsc) {
      if (plan.deleteCount === 0) continue;
      activeTable = plan.tableName;
      const cols = plan.spec.columns.map((c) => c.name);
      const opDelete = "delete";
      const res = await tx.execute(sql`
        INSERT INTO ${sql.identifier(plan.tableName)} (${sql.join(
          cols.map((c) => sql.identifier(c)),
          sql`, `,
        )})
        SELECT ${sql.join(
          cols.map((c) => sqlRestoreValueExpr(plan.spec, c, "pop")),
          sql`, `,
        )}
        FROM cubby_write_receipt_collapse(${receiptId}::uuid, ${plan.tableName}) AS c
        CROSS JOIN LATERAL jsonb_populate_record(NULL::${sql.identifier(plan.tableName)}, c.first_before) AS pop
        WHERE c.net_op = ${opDelete} ORDER BY c.first_seq ASC
      `);
      reinsertedRows += assertAffectedRows(
        res,
        plan.deleteCount,
        "re-insert",
        plan.tableName,
      );
    }

    // Phase 3c: remaining live updates (tables whose FK parents were re-inserted in 3b).
    await runUpdatePhase(byFkAsc, "live_update", (p) =>
      p.spec.fkParents.some((parent) => hardDeletedTables.has(parent)),
    );

    // Phase 4: revive soft-deleted rows (parents -> children).
    await runUpdatePhase(byFkAsc, "revive_soft_delete");
  } catch (error) {
    const pg = extractPgConstraintError(error);
    if (pg) {
      const tableName = pg.table ?? activeTable;
      throw new WriteReceiptUndoConflictError(receiptId, [
        {
          tableName,
          pkKey: "",
          label: pg.constraint ? `${tableName} (${pg.constraint})` : tableName,
          reason: "constraint_violation",
          detail:
            pg.code === "23505"
              ? "unique_constraint_conflict"
              : "foreign_key_conflict",
        },
      ]);
    }
    throw error;
  }

  return { deletedRows, reinsertedRows, restoredRows };
}

async function verifyRestoredRecordedTables(
  tx: DrizzleTransaction,
  receiptId: string,
  plans: readonly TableCollapsePlan[],
): Promise<void> {
  for (const plan of plans) {
    const spec = plan.spec;
    const pk0 = sql`t.${sql.identifier(spec.pkColumns[0]!)}`;
    const mismatchExpr = sqlMismatchArrayExpr(
      spec,
      "c.first_before",
      "c.before_jnulls",
    );
    const res = await tx.execute<{ badCount: number }>(sql`
      SELECT count(*)::int AS "badCount"
      FROM cubby_write_receipt_collapse(${receiptId}::uuid, ${plan.tableName}) AS c
      LEFT JOIN ${sql.identifier(plan.tableName)} AS t ON ${pkJoinCondition(spec, "t", "c")}
      WHERE c.net_op <> 'noop' AND (
        (c.net_op = 'insert' AND ${pk0} IS NOT NULL)
        OR (c.net_op = ANY(${textArrayParam(["delete", "update"])}) AND ${pk0} IS NULL)
        OR (c.net_op = ANY(${textArrayParam(["delete", "update"])}) AND ${pk0} IS NOT NULL AND cardinality(${mismatchExpr}) > 0)
      )
    `);
    if ((res.rows[0]?.badCount ?? 0) > 0) {
      throw new Error(
        `Post-restore verification failed for ${res.rows[0]?.badCount} row(s) in "${plan.tableName}" (receipt ${receiptId}).`,
      );
    }
  }
}

async function distinctNonNullUuids(
  tx: DrizzleTransaction,
  table: string,
  column: string,
  ids: readonly string[] | undefined,
): Promise<string[]> {
  if (!ids?.length) return [];
  const res = await tx.execute<{ val: string }>(sql`
    SELECT DISTINCT ${sql.identifier(column)}::text AS val
    FROM ${sql.identifier(table)}
    WHERE id = ANY(${uuidArrayParam(ids)}) AND ${sql.identifier(column)} IS NOT NULL
  `);
  return res.rows.map((r) => r.val);
}

export async function undoWriteReceipt(
  db: WriteRecorderTx,
  receiptId: string,
  actor?: ActorContext,
  hooks?: UndoWriteReceiptHooks,
): Promise<UndoWriteReceiptResult> {
  const runInSavepoint = async (openTx: DrizzleTransaction) => {
    await acquireMoneyLock(openTx);
    // Always run undo inside its own savepoint when there is an enclosing
    // transaction so a refused undo rolls back completely before returning.
    return withTransaction(databaseForTransaction(openTx), async (spTx) => {
      const result = await undoWriteReceiptLocked(
        spTx,
        receiptId,
        actor,
        hooks,
      );
      await validateSavepoint(databaseForTransaction(spTx));
      return result;
    });
  };
  if ("rollback" in db) return runInSavepoint(db);
  const openTx = boundTransaction(db);
  if (openTx) return runInSavepoint(openTx);
  return withMoneyLock(db, (txDb) =>
    undoWriteReceiptLocked(asBoundTransaction(txDb), receiptId, actor, hooks),
  );
}

async function undoWriteReceiptLocked(
  tx: DrizzleTransaction,
  receiptId: string,
  actor?: ActorContext,
  hooks?: UndoWriteReceiptHooks,
): Promise<UndoWriteReceiptResult> {
  const receipt = await loadReceiptRow(tx, receiptId, {
    full: true,
    forUpdate: true,
  });
  if (!receipt || !receipt.sealedAt) {
    throw new Error(`WriteReceipt ${receiptId} not found or not sealed`);
  }
  if (receipt.undoneAt) {
    return {
      receiptId: receipt.id,
      alreadyUndone: true,
      restoredRows: 0,
      deletedRows: 0,
      reinsertedRows: 0,
      restoredDecisions: 0,
      appendedDecisions: 0,
      tablesTouched: [],
    };
  }

  const { recordedPlans, referenceDigest, sealedDecisions } =
    await requireReceiptUndoPlan(tx, receipt);

  const touchedIdsByTable = new Map<string, readonly string[]>(
    recordedPlans.map((p) => [p.tableName, p.touchedIds]),
  );
  if (hooks?.acquireLocks) await hooks.acquireLocks(tx, touchedIdsByTable);

  const donorIds = receipt.donorIds ?? [];
  const undonePairs = pairsForReceipt(
    receipt.entityKind,
    receipt.survivorId,
    donorIds,
  );

  const { conflicts, decisionPlan } = await checkReceiptUndoState(
    tx,
    receipt,
    recordedPlans,
    referenceDigest,
    sealedDecisions,
    undonePairs,
    { forUpdate: true },
  );
  if (conflicts.length > 0) {
    throw new WriteReceiptUndoConflictError(receipt.id, conflicts);
  }

  const entityIds = touchedIdsByTable.get("Entity") ?? [];
  const loadEntityLive = async () =>
    entityIds.length === 0
      ? new Map<string, { kind: string; live: boolean }>()
      : new Map(
          (
            await tx.execute<{
              id: string;
              kind: string;
              deletedAt: Date | null;
            }>(
              sql`SELECT id::text AS id, kind, "deletedAt" FROM "Entity" WHERE id = ANY(${uuidArrayParam(entityIds)})`,
            )
          ).rows.map((r) => [
            r.id,
            { kind: r.kind, live: r.deletedAt === null },
          ]),
        );

  const [entityLiveBefore, expPids, allocPids, preUndoShipmentIds] =
    await Promise.all([
      loadEntityLive(),
      distinctNonNullUuids(
        tx,
        "Expense",
        "purchaseId",
        touchedIdsByTable.get("Expense"),
      ),
      distinctNonNullUuids(
        tx,
        "FinancialTransactionAllocation",
        "purchaseId",
        touchedIdsByTable.get("FinancialTransactionAllocation"),
      ),
      distinctNonNullUuids(
        tx,
        "ShipmentObservation",
        "shipmentId",
        touchedIdsByTable.get("ShipmentObservation"),
      ),
    ]);

  const { deletedRows, reinsertedRows, restoredRows } =
    await restoreRecordedTables(tx, receipt.id, recordedPlans);
  const decisionOutcome = await applyDecisionUndo(
    tx,
    receipt.id,
    decisionPlan,
    undonePairs,
    actor,
  );

  await verifyRestoredRecordedTables(tx, receipt.id, recordedPlans);
  const decisionVerifyConflicts = await verifyRestoredDecisions(
    tx,
    receipt.id,
    decisionPlan,
    decisionOutcome.undoDecisionLinks,
    decisionOutcome.appendedDistinctLinks,
  );
  if (decisionVerifyConflicts.length > 0) {
    await enrichConflictLabels(tx, decisionVerifyConflicts);
    throw new WriteReceiptUndoConflictError(
      receipt.id,
      decisionVerifyConflicts,
    );
  }

  const entityLiveAfter = await loadEntityLive();
  const entityLiveChanges = entityIds.flatMap((id) => {
    const before = entityLiveBefore.get(id);
    const after = entityLiveAfter.get(id);
    const kind = after?.kind ?? before?.kind;
    return kind
      ? [
          {
            id,
            kind,
            wasLiveBeforeUndo: before?.live ?? false,
            isLiveAfterUndo: after?.live ?? false,
          },
        ]
      : [];
  });

  if (hooks?.afterRestore) {
    await hooks.afterRestore(tx, {
      touchedIdsByTable,
      entityLiveChanges,
      preUndoPurchaseIds: [...new Set([...expPids, ...allocPids])],
      preUndoShipmentIds,
    });
  }

  await tx.execute(sql`
    UPDATE "WriteReceipt"
    SET "undoneAt" = now(),
      "undoDecisionLinks" = ${
        decisionOutcome.undoDecisionLinks.length > 0
          ? JSON.stringify(decisionOutcome.undoDecisionLinks)
          : null
      }::jsonb
    WHERE id = ${receipt.id}::uuid
  `);

  if (
    hooks?.onUndoneAudit &&
    actor &&
    receipt.entityKind &&
    receipt.survivorId
  ) {
    await hooks.onUndoneAudit(tx, {
      receiptId: receipt.id,
      entityKind: receipt.entityKind,
      survivorId: receipt.survivorId,
      donorIds,
      actor,
    });
  }

  return {
    receiptId: receipt.id,
    alreadyUndone: false,
    restoredRows,
    deletedRows,
    reinsertedRows,
    restoredDecisions: decisionOutcome.restoredPhysical,
    appendedDecisions: decisionOutcome.appendedDecisions,
    tablesTouched: collectTouchedTables(
      recordedPlans,
      decisionOutcome.restoredPhysical > 0 ||
        decisionOutcome.appendedDecisions > 0,
    ),
  };
}
