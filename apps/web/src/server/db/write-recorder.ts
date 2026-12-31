/**
 * Transaction-scoped Postgres write recorder and generic merge undo core.
 *
 * Collapse, after-image checks, reference digests, and set-based restores
 * grouped by `(table, changed-column set)` execute inside PostgreSQL. JS sees
 * only table names, keys, column names, and structured conflict labels.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import type { ActorContext } from "@cubby/schemas/context";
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
  type WriteReceiptReferenceDigestTarget,
  type WriteReceiptSealedDecisionSlot,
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

function formatUndoRefusalMessage(
  conflicts: readonly UndoConflictMismatch[],
): string {
  const parts = conflicts.slice(0, 6).map((c) => {
    const target = sanitizePublicText(c.label ?? c.tableName);
    const detail = c.detail ? sanitizePublicText(c.detail) : undefined;
    switch (c.reason) {
      case "later_live_receipt":
        return `blocked by a later merge${c.label ? ` on ${target}` : ""}${detail ? ` (${detail})` : ""}`;
      case "unsupported_version":
        return detail ?? "unsupported recorder version";
      case "receipt_tampered":
        return detail ?? "write receipt entry count mismatch";
      case "unknown_table":
        return detail ?? `unknown recorded table ${target}`;
      case "constraint_violation":
        return `${target}: ${detail ?? "constraint conflict"}`;
      case "reference_added":
        return `new referencing record ${target} added after merge`;
      case "reference_removed":
        return `referencing record ${target} removed after merge`;
      case "reference_changed":
        return `referencing record ${target} edited after merge`;
      case "decision_superseded":
        return `${target} was superseded`;
      default:
        return `${target}: ${c.reason}${c.changedColumns?.length ? ` [${c.changedColumns.join(", ")}]` : ""}`;
    }
  });
  const more = conflicts.length > 6 ? ` (+${conflicts.length - 6} more)` : "";
  return `Cannot undo merge: ${parts.join("; ")}${more}`;
}

export type WithWriteReceiptOptions = {
  section?: string;
  entityKind?: string;
  survivorId?: string;
  donorIds?: readonly string[];
  actor?: ActorContext;
};

export type WriteReceiptHeader = {
  id: string;
  seq: number;
  recorderVersion: number;
  createdAt: Date;
  sealedAt: Date | null;
  undoneAt: Date | null;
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

export type InspectWriteReceiptUndoResult =
  | { status: "not_found"; receiptId: string; reason: string }
  | {
      status: "already_undone";
      receiptId: string;
      entityKind: string | null;
      survivorId: string | null;
      donorIds: string[];
      createdAt: Date;
      undoneAt: Date;
    }
  | {
      status: "blocked";
      receiptId: string;
      entityKind: string | null;
      survivorId: string | null;
      donorIds: string[];
      createdAt: Date;
      reason: string;
      conflicts: readonly UndoConflictMismatch[];
    }
  | {
      status: "undoable";
      receiptId: string;
      entityKind: string | null;
      survivorId: string | null;
      donorIds: string[];
      createdAt: Date;
      tablesTouched: string[];
    };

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
    if (!actual) problems.push(`missing trigger on "${spec.table}"`);
    else if (actual.triggerName !== `${spec.table}_write_record`)
      problems.push(`unexpected trigger name on "${spec.table}"`);
    else if (actual.enabled !== "O" && actual.enabled !== "A")
      problems.push(`disabled trigger on "${spec.table}"`);
    else if (actual.tgtype !== expectedTgtype)
      problems.push(`wrong trigger events on "${spec.table}"`);
    else if (actual.fnName !== "cubby_write_record")
      problems.push(`wrong trigger function on "${spec.table}"`);
    else if (!EXPECTED_TRIGGER_WHEN_RE.test(actual.triggerDef))
      problems.push(`missing or altered WHEN condition on "${spec.table}"`);
    else if (!actual.triggerDef.includes(expectedCall))
      problems.push(`mismatched trigger args on "${spec.table}"`);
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
  if (!hasBeforeCommitBoundary(tx) && !hasBeforeCommitBoundary(boundTx)) {
    throw new Error(
      "withWriteReceipt requires a transaction opened with withTransaction or a managed commit boundary.",
    );
  }
  const rootTx = rootTransaction(boundTx);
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
      const res = await boundTx.execute<{
        tableName: string;
        donorId: string;
      }>(sql`
        SELECT DISTINCT "tableName", (pk ->> 'id') AS "donorId"
        FROM "WriteReceiptEntry"
        WHERE "receiptId" = ${receiptId}::uuid
          AND "tableName" = ANY(${textArrayParam(requiredTables)})
          AND (pk ->> 'id') = ANY(${textArrayParam(uniqueDonors)})
      `);
      const recordedByTable = new Map<string, Set<string>>();
      for (const r of res.rows) {
        const set = recordedByTable.get(r.tableName) ?? new Set<string>();
        set.add(r.donorId);
        recordedByTable.set(r.tableName, set);
      }
      for (const reqTable of requiredTables) {
        const present = recordedByTable.get(reqTable);
        const missing = uniqueDonors.filter((id) => !present?.has(id));
        if (missing.length > 0) {
          throw new Error(
            `Refusing to seal merge receipt: missing recorded "${reqTable}" write for ${missing.length} declared donor(s).`,
          );
        }
      }
    }
    const sealEffect = (sealTx: DrizzleTransaction) =>
      sealWriteReceipt(sealTx, receiptId, options);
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

async function sealWriteReceipt(
  tx: DrizzleTransaction,
  receiptId: string,
  options: WithWriteReceiptOptions,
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

  const undonePairs: UndoneMergePair[] =
    options.entityKind && options.survivorId && options.donorIds?.length
      ? options.donorIds.map((donorId) => ({
          entityKind: options.entityKind!,
          survivorId: options.survivorId!,
          donorId,
        }))
      : [];

  const [digest, sealedDecisions, countRes] = await Promise.all([
    computeReferenceDigest(tx, [...targets.values()], dependentScopes, {
      forUpdate: false,
    }),
    computeSealedDecisionSlots(tx, receiptId, undonePairs),
    tx.execute<{ cnt: number }>(sql`
      SELECT count(*)::int AS cnt FROM "WriteReceiptEntry"
      WHERE "receiptId" = ${receiptId}::uuid
    `),
  ]);
  const entryCount = Number(countRes.rows[0]?.cnt ?? 0);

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
      const sqlType = spec.columnsByName.get(col)?.sqlType ?? "text";
      if (sqlType === "uuid") return sql`${lhs} = ${rhs}::uuid`;
      if (sqlType === "integer" || sqlType === "int4")
        return sql`${lhs} = ${rhs}::integer`;
      if (sqlType === "bigint" || sqlType === "int8")
        return sql`${lhs} = ${rhs}::bigint`;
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
  entityKind: string | null;
  survivorId: string | null;
  donorIds: string[] | null;
  entryCount: number | null;
  referenceDigest: WriteReceiptReferenceDigest | null;
  sealedDecisions: WriteReceiptSealedDecisionSlot[] | null;
};

const toDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));

export async function readWriteReceiptHeader(
  db: WriteRecorderTx,
  receiptId: string,
): Promise<WriteReceiptHeader | null> {
  const res = await executable(db).execute<ReceiptRow>(sql`
    SELECT id::text AS id, seq, "recorderVersion", "createdAt", "sealedAt", "undoneAt",
      "entityKind", "survivorId"::text AS "survivorId", "donorIds"
    FROM "WriteReceipt" WHERE id = ${receiptId}::uuid
  `);
  const row = res.rows[0];
  return row
    ? {
        id: row.id,
        seq: Number(row.seq),
        recorderVersion: Number(row.recorderVersion),
        createdAt: toDate(row.createdAt),
        sealedAt: row.sealedAt ? toDate(row.sealedAt) : null,
        undoneAt: row.undoneAt ? toDate(row.undoneAt) : null,
        entityKind: row.entityKind,
        survivorId: row.survivorId,
        donorIds: row.donorIds ?? [],
      }
    : null;
}

async function loadReceiptFull(
  client: ExecutableTx,
  receiptId: string,
  forUpdate: boolean,
): Promise<ReceiptRow | null> {
  const res = await client.execute<ReceiptRow>(sql`
    SELECT id::text AS id, seq, "recorderVersion", "createdAt", "sealedAt", "undoneAt",
      "entityKind", "survivorId"::text AS "survivorId", "donorIds",
      "entryCount", "referenceDigest", "sealedDecisions"
    FROM "WriteReceipt" WHERE id = ${receiptId}::uuid ${forUpdate ? sql`FOR UPDATE` : sql``}
  `);
  return res.rows[0] ?? null;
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
  const resolveRef = (raw: string): string | null => {
    const ids = extractUuids(raw);
    const resolved = ids
      .map((id) => byId.get(id)?.shortcode)
      .filter((code): code is string => !!code);
    return resolved.length > 0 ? resolved.join(", ") : null;
  };
  if (slot.channel === "identity") {
    const left = resolveRef(slot.subject);
    const right = resolveRef(slot.slot);
    if (left && right) return `Decision on ${left} and ${right} (identity)`;
    return "Decision (identity pair)";
  }
  const slotName = UUID_INLINE_RE.test(slot.slot)
    ? (resolveRef(slot.slot) ?? "slot")
    : sanitizePublicText(slot.slot);
  if (slot.subject.startsWith("purchaseEvent:")) {
    const target = resolveRef(slot.subject);
    return target
      ? `Decision on order scope for ${target} (${slotName})`
      : `Decision on order scope (${slotName})`;
  }
  const target = resolveRef(slot.subject);
  if (target) return `Decision on ${target} (${slotName})`;
  return `Decision (${slot.channel} ${slotName})`;
}

async function enrichConflictLabels(
  client: ExecutableTx,
  conflicts: UndoConflictMismatch[],
): Promise<void> {
  const idSet = new Set<string>();
  const addUuid = (v: string | null | undefined) => {
    if (v && UUID_RE.test(v)) idSet.add(v);
  };
  for (const c of conflicts) {
    addUuid(c.entityId);
    if (c.decisionSlot) {
      for (const u of extractUuids(c.decisionSlot.subject)) idSet.add(u);
      for (const u of extractUuids(c.decisionSlot.slot)) idSet.add(u);
    }
    if (!c.label && c.pkKey) {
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
      c.label = formatDecisionSlotLabel(c.decisionSlot, byId);
      c.detail = undefined;
      continue;
    }
    if (!c.label) {
      const entity = c.entityId ? byId.get(c.entityId) : undefined;
      if (entity?.shortcode) {
        c.label =
          c.tableName === "WriteReceipt"
            ? entity.shortcode
            : `${c.tableName} ${entity.shortcode}`;
      } else if (c.pkKey) {
        const pkShortcode = extractUuids(c.pkKey)
          .map((id) => byId.get(id)?.shortcode)
          .find((code): code is string => !!code);
        if (pkShortcode) c.label = `${c.tableName} on ${pkShortcode}`;
      }
      if (!c.label && entity) {
        c.label = `${c.tableName} (${entity.kind})`;
      }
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

async function checkReceiptHeaderAndCount(
  client: ExecutableTx,
  receipt: ReceiptRow,
): Promise<UndoConflictMismatch[]> {
  if (Number(receipt.recorderVersion) !== WRITE_RECORDER_VERSION) {
    return [
      {
        tableName: "WriteReceipt",
        pkKey: "",
        reason: "unsupported_version",
        detail: `unsupported recorder version ${receipt.recorderVersion} (expected ${WRITE_RECORDER_VERSION})`,
      },
    ];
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
    return [
      {
        tableName: "WriteReceipt",
        pkKey: "",
        reason: "receipt_tampered",
        detail: `entry count mismatch (sealed ${receipt.entryCount ?? "none"}, found ${actualCount})`,
      },
    ];
  }
  return [];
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
      if (row.netOp === "delete") {
        conflicts.push({
          tableName: plan.tableName,
          pkKey: row.pkKey,
          entityId: row.entityId,
          reason: "row_reappeared",
        });
      } else if (!row.rowExists) {
        conflicts.push({
          tableName: plan.tableName,
          pkKey: row.pkKey,
          entityId: row.entityId,
          reason: "row_missing",
        });
      } else if (row.mismatchedCols?.length) {
        conflicts.push({
          tableName: plan.tableName,
          pkKey: row.pkKey,
          entityId: row.entityId,
          reason: "column_changed",
          changedColumns: row.mismatchedCols,
        });
      }
    }
  }

  // 3. Check append-only Decision state (sorted slot advisory locks first when forUpdate).
  const decisionPlan = await loadDecisionUndoPlan(
    client,
    receipt.id,
    receipt.sealedDecisions,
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
  if (receipt.referenceDigest) {
    const liveDigest = await computeReferenceDigest(
      client,
      receipt.referenceDigest.targets,
      receipt.referenceDigest.dependentScopes ?? [],
      { forUpdate: options.forUpdate },
    );
    const seen = new Set(conflicts.map((c) => `${c.tableName}\0${c.pkKey}`));
    for (const diff of diffReferenceDigests(
      receipt.referenceDigest,
      liveDigest,
    )) {
      if (seen.has(`${diff.tableName}\0${diff.pkKey}`)) continue;
      conflicts.push({
        tableName: diff.tableName,
        pkKey: diff.pkKey,
        entityId: diff.entityId,
        reason: diff.reason,
      });
    }
  }

  if (conflicts.length > 0) await enrichConflictLabels(client, conflicts);
  return { conflicts, decisionPlan };
}

export async function inspectWriteReceiptUndo(
  db: WriteRecorderTx,
  receiptId: string,
): Promise<InspectWriteReceiptUndoResult> {
  const client = executable(db);
  const receipt = await loadReceiptFull(client, receiptId, false);
  if (!receipt || !receipt.sealedAt) {
    return {
      status: "not_found",
      receiptId,
      reason: "Merge receipt was not found.",
    };
  }
  const donorIds = receipt.donorIds ?? [];
  const createdAt = toDate(receipt.createdAt);
  if (receipt.undoneAt) {
    return {
      status: "already_undone",
      receiptId: receipt.id,
      entityKind: receipt.entityKind,
      survivorId: receipt.survivorId,
      donorIds,
      createdAt,
      undoneAt: toDate(receipt.undoneAt),
    };
  }

  // Check recorderVersion and sealed entryCount BEFORE planning collapse queries.
  const preCheckConflicts = await checkReceiptHeaderAndCount(client, receipt);
  if (preCheckConflicts.length > 0) {
    return {
      status: "blocked",
      receiptId: receipt.id,
      entityKind: receipt.entityKind,
      survivorId: receipt.survivorId,
      donorIds,
      createdAt,
      reason: formatUndoRefusalMessage(preCheckConflicts),
      conflicts: preCheckConflicts,
    };
  }

  const { plans: recordedPlans, unknownTables } =
    await loadRecordedCollapsePlans(client, receipt.id);
  if (unknownTables.length > 0) {
    const unknownConflicts: UndoConflictMismatch[] = unknownTables.map(
      (tableName) => ({
        tableName,
        pkKey: "",
        reason: "unknown_table",
        detail: `unknown or unrecorded table "${tableName}"`,
      }),
    );
    return {
      status: "blocked",
      receiptId: receipt.id,
      entityKind: receipt.entityKind,
      survivorId: receipt.survivorId,
      donorIds,
      createdAt,
      reason: formatUndoRefusalMessage(unknownConflicts),
      conflicts: unknownConflicts,
    };
  }

  const undonePairs: UndoneMergePair[] =
    receipt.entityKind && receipt.survivorId
      ? donorIds.map((donorId) => ({
          entityKind: receipt.entityKind!,
          survivorId: receipt.survivorId!,
          donorId,
        }))
      : [];
  const { conflicts, decisionPlan } = await checkReceiptUndoState(
    client,
    receipt,
    recordedPlans,
    undonePairs,
    { forUpdate: false },
  );
  if (conflicts.length > 0) {
    return {
      status: "blocked",
      receiptId: receipt.id,
      entityKind: receipt.entityKind,
      survivorId: receipt.survivorId,
      donorIds,
      createdAt,
      reason: formatUndoRefusalMessage(conflicts),
      conflicts,
    };
  }
  const tablesTouched = [
    ...new Set([
      ...recordedPlans.map((p) => p.tableName),
      ...(decisionPlan &&
      (decisionPlan.physicalUpdateIds.length > 0 ||
        decisionPlan.allInsertedIds.length > 0)
        ? ["Decision"]
        : []),
    ]),
  ].sort();
  return {
    status: "undoable",
    receiptId: receipt.id,
    entityKind: receipt.entityKind,
    survivorId: receipt.survivorId,
    donorIds,
    createdAt,
    tablesTouched,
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
  const updated = affectedRows(res);
  if (updated !== group.rowCount) {
    throw new Error(
      `Expected to restore ${group.rowCount} row(s) in "${plan.tableName}", updated ${updated}.`,
    );
  }
  return updated;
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
      const deleted = affectedRows(res);
      if (deleted !== plan.insertCount) {
        throw new Error(
          `Expected to delete ${plan.insertCount} inserted row(s) in "${plan.tableName}", deleted ${deleted}.`,
        );
      }
      deletedRows += deleted;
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
      const inserted = affectedRows(res);
      if (inserted !== plan.deleteCount) {
        throw new Error(
          `Expected to re-insert ${plan.deleteCount} deleted row(s) in "${plan.tableName}", inserted ${inserted}.`,
        );
      }
      reinsertedRows += inserted;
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
  const receipt = await loadReceiptFull(tx, receiptId, true);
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

  // Check recorderVersion and sealed entryCount BEFORE planning or locking.
  const preCheckConflicts = await checkReceiptHeaderAndCount(tx, receipt);
  if (preCheckConflicts.length > 0) {
    throw new WriteReceiptUndoConflictError(receipt.id, preCheckConflicts);
  }

  const { plans: recordedPlans, unknownTables } =
    await loadRecordedCollapsePlans(tx, receipt.id);
  if (unknownTables.length > 0) {
    throw new WriteReceiptUndoConflictError(
      receipt.id,
      unknownTables.map((tableName) => ({
        tableName,
        pkKey: "",
        reason: "unknown_table",
        detail: `unknown or unrecorded table "${tableName}"`,
      })),
    );
  }

  const touchedIdsByTable = new Map<string, readonly string[]>(
    recordedPlans.map((p) => [p.tableName, p.touchedIds]),
  );
  if (hooks?.acquireLocks) await hooks.acquireLocks(tx, touchedIdsByTable);

  const donorIds = receipt.donorIds ?? [];
  const undonePairs: UndoneMergePair[] =
    receipt.entityKind && receipt.survivorId
      ? donorIds.map((donorId) => ({
          entityKind: receipt.entityKind!,
          survivorId: receipt.survivorId!,
          donorId,
        }))
      : [];

  const { conflicts, decisionPlan } = await checkReceiptUndoState(
    tx,
    receipt,
    recordedPlans,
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
  const decisionOutcome = decisionPlan
    ? await applyDecisionUndo(tx, receipt.id, decisionPlan, undonePairs, actor)
    : { restoredPhysical: 0, appendedDecisions: 0, undoDecisionLinks: [] };

  await verifyRestoredRecordedTables(tx, receipt.id, recordedPlans);
  if (decisionPlan) await verifyRestoredDecisions(tx, receipt.id, decisionPlan);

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

  const tablesTouched = [
    ...new Set([
      ...recordedPlans.map((p) => p.tableName),
      ...(decisionOutcome.restoredPhysical > 0 ||
      decisionOutcome.appendedDecisions > 0
        ? ["Decision"]
        : []),
    ]),
  ].sort();

  return {
    receiptId: receipt.id,
    alreadyUndone: false,
    restoredRows,
    deletedRows,
    reinsertedRows,
    restoredDecisions: decisionOutcome.restoredPhysical,
    appendedDecisions: decisionOutcome.appendedDecisions,
    tablesTouched,
  };
}
