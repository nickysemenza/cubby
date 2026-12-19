/**
 * Generic Postgres error translation.
 *
 * Drizzle surfaces driver failures as "Failed query: … params: …" and hides the
 * real Postgres error (code, constraint, detail) in a nested `cause`. This module
 * digs that out and turns common constraint violations into clear, user-facing
 * messages. Applied at the operation boundary so every mutation
 * benefits — no per-router error handling needed.
 *
 * Entity-specific handlers (e.g. product NDB/UPC, which name the conflicting
 * record and suggest a merge) still run first inside their repos.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { z } from "zod";

import { findErrorCause } from "~/lib/error-diagnostics";

import {
  type AppError,
  appErrorFromUnknown,
  createAppError,
} from "./app-error";

const unparsedDatabaseErrorSchema = z.unknown();
const databaseErrorNodeSchema = z
  .object({
    code: z.string().optional(),
    constraint: z.string().optional(),
    detail: z.string().optional(),
    message: z.string().optional(),
    table: z.string().optional(),
    column: z.string().optional(),
    cause: z
      .union([z.instanceof(Error), z.object({}).passthrough()])
      .optional(),
  })
  .passthrough();
const postgresErrorSchema = databaseErrorNodeSchema.extend({
  code: z.string().regex(/^[0-9A-Z]{5}$/),
});

export type UnparsedDatabaseError = z.input<typeof unparsedDatabaseErrorSchema>;
type PgError = z.output<typeof postgresErrorSchema>;

/** Walk an error's `cause` chain for a Postgres error (5-digit SQLSTATE code). */
export function findPgError(
  error: UnparsedDatabaseError,
  depth = 0,
): PgError | null {
  if (depth >= 8) return null;
  try {
    const parsedPostgresError = postgresErrorSchema.safeParse(error);
    if (parsedPostgresError.success) return parsedPostgresError.data;

    const parsedNode = databaseErrorNodeSchema.safeParse(error);
    if (!parsedNode.success || parsedNode.data.cause === undefined) return null;
    return findPgError(parsedNode.data.cause, depth + 1);
  } catch {
    // Driver error properties can be accessors; diagnostics must not throw.
    return null;
  }
}

const DROPPED_SOCKET_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT"]);
// node-postgres raises these without a SQLSTATE: the socket closed mid-query,
// the client is unusable after a drop, or the pool could not connect in time.
const DROPPED_CONNECTION_MESSAGE =
  /Connection terminated unexpectedly|Connection terminated due to connection timeout|Connection to the origin database was lost|timeout exceeded when trying to connect|^Client has encountered a connection error and is not queryable$/iu;

/** Walk an error's `cause` chain for a code-less driver or socket drop. */
function isDroppedConnection(
  error: UnparsedDatabaseError,
  allowBareSocketErrors: boolean,
  depth = 0,
): boolean {
  if (depth >= 8) return false;
  try {
    const node = databaseErrorNodeSchema.safeParse(error);
    if (!node.success) return false;
    const { code, message, cause } = node.data;
    if (
      (allowBareSocketErrors &&
        code !== undefined &&
        DROPPED_SOCKET_CODES.has(code)) ||
      DROPPED_CONNECTION_MESSAGE.test(message ?? "")
    )
      return true;
    return (
      cause !== undefined &&
      isDroppedConnection(cause, allowBareSocketErrors, depth + 1)
    );
  } catch {
    // Driver error properties can be accessors; diagnostics must not throw.
    return false;
  }
}

/**
 * A lost connection (SQLSTATE class 08, 57P01, a code-less driver drop or a
 * socket reset/timeout anywhere in the cause chain) or a Hyperdrive pool-slot
 * timeout (SQLSTATE 58000 "Timed out while waiting for an open slot in the
 * pool"): the same read can succeed on retry.
 */
export function isTransientConnectionError(
  error: UnparsedDatabaseError,
  { allowBareSocketErrors = true } = {},
): boolean {
  const pg = findPgError(error);
  if (
    pg &&
    (pg.code.startsWith("08") ||
      pg.code === "57P01" ||
      (pg.code === "58000" && /open slot in the pool/iu.test(pg.message ?? "")))
  )
    return true;
  return isDroppedConnection(error, allowBareSocketErrors);
}

// PostgreSQL's FATAL text for both expiries; a pooler or proxy can relay it
// under a connection-failure SQLSTATE (08006) or as a code-less driver error.
const TRANSACTION_TIMEOUT_MESSAGE =
  /terminating connection due to (?:transaction|idle-in-transaction(?: session)?) timeout/iu;

function hasTransactionTimeoutMessage(
  error: UnparsedDatabaseError,
  depth = 0,
): boolean {
  if (depth >= 8) return false;
  try {
    const node = databaseErrorNodeSchema.safeParse(error);
    if (!node.success) return false;
    const { message, cause } = node.data;
    if (TRANSACTION_TIMEOUT_MESSAGE.test(message ?? "")) return true;
    return (
      cause !== undefined && hasTransactionTimeoutMessage(cause, depth + 1)
    );
  } catch {
    // Driver error properties can be accessors; diagnostics must not throw.
    return false;
  }
}

/**
 * Transaction or idle-in-transaction expiry terminates the database session:
 * SQLSTATE 25P04 or 25P03, or PostgreSQL's termination text relayed under
 * another code.
 */
export function isTransactionTimeout(error: UnparsedDatabaseError): boolean {
  const code = findPgError(error)?.code;
  return (
    code === "25P04" || code === "25P03" || hasTransactionTimeoutMessage(error)
  );
}

/**
 * Lock contention: a bounded lock wait expired (`55P03`) or Postgres broke a
 * lock cycle (`40P01`). Either way the write rolled back whole and an
 * unchanged retry can succeed once the other writer finishes.
 */
export function isLockContention(error: UnparsedDatabaseError): boolean {
  const code = findPgError(error)?.code;
  return code === "55P03" || code === "40P01";
}

type WriteTiming = { lane: string; waitedMs?: number };
const writeTimings = new WeakMap<object, WriteTiming>();
export const transactionGateAdmissions = new WeakMap<
  object,
  Required<WriteTiming> & { acquiredAt: number | null }
>();

/** Carry gate timing through the driver and public-error wrappers. */
export function noteDatabaseWriteTiming(
  error: UnparsedDatabaseError,
  lane: string,
  waitedMs?: number,
) {
  if (error instanceof Object && !writeTimings.has(error))
    writeTimings.set(error, { lane, waitedMs });
}

export function databaseWriteFailure(error: UnparsedDatabaseError) {
  const timingError = findErrorCause(
    error,
    (value): value is object =>
      value instanceof Object && writeTimings.has(value),
  );
  const timing = timingError ? writeTimings.get(timingError) : undefined;
  const pg = findPgError(error);
  const sqlstate = pg?.code;
  const gateError = findErrorCause(error, isGateRefusal);
  const failureClass =
    sqlstate === "55P03" ||
    sqlstate === "40P01" ||
    sqlstate === "25P04" ||
    sqlstate === "25P03" ||
    (sqlstate === "57014" && pg?.message?.includes("statement timeout"))
      ? sqlstate
      : (gateError?.name ??
        (isTransientConnectionError(error)
          ? (sqlstate ?? "connection")
          : undefined));
  if (!failureClass) return null;
  return {
    failureClass,
    lane: timing?.lane ?? "untracked",
    waitedMs:
      timing?.waitedMs === undefined ? null : Math.round(timing.waitedMs),
  };
}

/** A write's own execution deadline is distinct from lock contention. */
function isWriteBudgetTimeout(error: UnparsedDatabaseError): boolean {
  const pg = findPgError(error);
  return (
    isTransactionTimeout(error) ||
    (pg?.code === "57014" && /statement timeout/iu.test(pg.message ?? ""))
  );
}

const writeOutcome = new AsyncLocalStorage<{
  observed: boolean;
  writePossible: boolean;
}>();

/** One proof per independent operation, inherited by its nested handlers. */
export function withDatabaseWriteOutcome<T>(
  run: () => Promise<T>,
  independent = false,
): Promise<T> {
  const parent = writeOutcome.getStore();
  if (!independent && parent) return run();
  const outcome = { observed: false, writePossible: false };
  return writeOutcome.run(outcome, async () => {
    try {
      return await run();
    } finally {
      if (parent && outcome.writePossible) parent.writePossible = true;
    }
  });
}

/** The driver sees native transactions, autocommit and writable CTEs alike. */
export function observeDatabaseWriteStatement(statement: string | undefined) {
  const outcome = writeOutcome.getStore();
  if (!outcome || outcome.writePossible) return;
  outcome.observed = true;
  const text = statement
    ?.replace(/\/\*[\s\S]*?\*\/|--[^\n]*|'(?:''|[^'])*'/gu, " ")
    .replace(/\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/giu, " ")
    .trim();
  // Transaction control and ordinary reads provide no durable effect.
  // Unclassified SQL (including uninspectable calls) forfeits safe retry.
  const readOrControl = text
    ?.split(";")
    .every(
      (command) =>
        !command.trim() ||
        (/^\s*(?:select|with|show|values|table|begin|start transaction|commit|end|rollback|savepoint|release|set)\b/iu.test(
          command,
        ) &&
          !/\b(?:insert|update|delete|merge|copy|create|alter|drop|truncate|call|do|into|nextval|setval|lo_[\w]+|dblink[\w]*|cubby_[\w]+|pg_logical_emit_message)\b/iu.test(
            command,
          )),
    );
  if (!readOrControl) outcome.writePossible = true;
}

export function canRetryGateRefusal(error: UnparsedDatabaseError): boolean {
  const outcome = writeOutcome.getStore();
  return (
    !!outcome?.observed &&
    !outcome.writePossible &&
    (isHouseholdGateRefusal(error) || isLockContention(error))
  );
}

/** True when this tracked read scope ran no write SQL and hit a transient DB error. */
export function canRetryTransientDatabaseRead(
  error: UnparsedDatabaseError,
): boolean {
  const outcome = writeOutcome.getStore();
  return (
    Boolean(outcome) &&
    !outcome?.writePossible &&
    isTransientConnectionError(error)
  );
}

function isGateRefusal(value: unknown): value is Error {
  return (
    value instanceof Error &&
    (value.name === "HouseholdWriteBusyError" ||
      value.name === "QueuedHouseholdGateBusyError")
  );
}

export function isHouseholdGateRefusal(error: UnparsedDatabaseError): boolean {
  return !!findErrorCause(error, isGateRefusal);
}

/** Proxy connection errors can hide the server's fatal SQLSTATE. */
export function translateDatabaseWriteFailure(
  error: UnparsedDatabaseError,
): AppError | null {
  if (appErrorFromUnknown(error)) return null;
  if (isWriteBudgetTimeout(error))
    return createAppError(
      "DATABASE_WRITE_BUDGET_EXCEEDED",
      "This write exceeded its execution budget.",
      error,
    );
  const gateRefusal = isHouseholdGateRefusal(error);
  if (canRetryGateRefusal(error))
    return createAppError(
      "DATABASE_WRITE_BUSY",
      "Cubby is applying other changes. Retry the unchanged operation with the same operation ID.",
      error,
    );
  if (
    gateRefusal ||
    isLockContention(error) ||
    isTransientConnectionError(error)
  )
    return createAppError(
      "DATABASE_WRITE_OUTCOME_UNCERTAIN",
      "The database could not confirm the complete write. Check its outcome before retrying, and reuse the operation ID if supplied.",
      error,
    );
  return null;
}

/** "EntityExternalId" -> "entity external id" for prose. */
function prettyTable(table?: string): string {
  if (!table) return "record";
  return table.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
}

/** "a"/"an" for prose, based on the leading sound of the word. */
function article(word: string): string {
  return /^[aeiou]/i.test(word) ? "An" : "A";
}

/** Extract the column list from a Postgres detail like `Key (a, b)=(...)`. */
function columnsFromDetail(detail?: string): string | null {
  const match = detail?.match(/Key \(([^)]+)\)=/);
  return match?.[1] ?? null;
}

/** Extract the referenced table from an FK detail (`… in table "Ingredient".`). */
function referencedTableFromDetail(detail?: string): string | null {
  const match = detail?.match(/in table "([^"]+)"/);
  return match?.[1] ? prettyTable(match[1]) : null;
}

/**
 * True if `error` is (or wraps) a Postgres unique-violation (23505), optionally
 * scoped to a specific constraint/index name. Find-then-insert helpers use this
 * to recover from a lost create race: when a concurrent request created the same
 * row between our SELECT and INSERT, the INSERT's transaction aborts on the
 * unique index — caller re-SELECTs the committed winner instead of 500ing.
 */
export function isUniqueViolation(
  error: UnparsedDatabaseError,
  constraint?: string,
): boolean {
  const pg = findPgError(error);
  if (pg?.code !== "23505") return false;
  return constraint ? pg.constraint === constraint : true;
}

/**
 * The root cause of a database failure, for grouping: one lock wait, pool or
 * connection incident is one cause however many statements it failed. Null
 * when the error holds no database failure.
 */
export function databaseFailureClass(
  error: UnparsedDatabaseError,
): string | null {
  const pg = findPgError(error);
  if (pg?.code === "55P03") return "lock_timeout";
  if (pg?.code === "40P01") return "deadlock";
  if (pg?.code === "57014")
    return /statement timeout/iu.test(pg.message ?? "")
      ? "statement_timeout"
      : "query_canceled";
  if (isTransactionTimeout(error)) return "transaction_timeout";
  if (pg?.code === "58000" && /open slot in the pool/iu.test(pg.message ?? ""))
    return "pool_exhausted";
  if (pg?.code === "53200") return "pg_oom";
  if (isTransientConnectionError(error)) return "connection_lost";
  return pg ? `pg_${pg.code}` : null;
}

/**
 * True if `error` (or its cause chain) is an integrity-constraint violation
 * (SQLSTATE class 23). A deferred constraint or constraint trigger raises it at
 * `COMMIT` — Drizzle wraps it as "Failed query: commit" — after every savepoint
 * inside the transaction succeeded. It fails identically on retry until the
 * inputs change, so callers settle it rather than retrying.
 */
export function isIntegrityViolation(error: UnparsedDatabaseError): boolean {
  return findPgError(error)?.code.startsWith("23") ?? false;
}

/**
 * The deferred constraint trigger that admits one live Purchase per Vendor and
 * normalized printed order ID unless a Member ruled the pair distinct.
 */
export const PURCHASE_ORDER_IDENTITY_CONSTRAINT =
  "Purchase_vendor_order_identity";
/** True when Postgres cancelled the statement (`statement_timeout`). */
export function isStatementTimeout(error: UnparsedDatabaseError): boolean {
  return findPgError(error)?.code === "57014";
}

/**
 * Run a compound creator with cross-request race recovery. For find-then-create
 * flows where the create is NOT a single insert (so `findOrCreate`'s ON CONFLICT
 * can't reach it) — e.g. `createRecipe`, which inserts a recipe plus sections in
 * its OWN transaction.
 *
 * `matchesConflict` defaults to SQL uniqueness; a caller can narrow its index
 * or include a domain collision. `recover` rechecks the requested identity
 * after rollback and returns the committed winner only when it exists.
 *
 * IMPORTANT: `recover` must run on a clean connection, so this is safe only when
 * a failed `create` leaves no poisoned, still-open transaction behind. That
 * holds when `create` either (a) wraps its own transaction — the abort rolls it
 * back, e.g. `createRecipe`; or (b) runs as standalone auto-commit statements
 * with no outer transaction, e.g. `quickCreateProduct` under `findOrCreateByUPC`
 * (a single failed INSERT commits nothing). Do NOT use it for a `create` that
 * runs inside the caller's *open* transaction — the violation poisons that txn
 * and `recover`'s queries would error. Re-throws anything that isn't a matching
 * conflict. Callers can narrow SQL constraints or include domain conflicts.
 */
export async function runWithConflictRecovery<T>(
  create: () => Promise<T>,
  recover: (error: UnparsedDatabaseError) => Promise<T>,
  matchesConflict: (
    error: UnparsedDatabaseError,
  ) => boolean = isUniqueViolation,
): Promise<T> {
  try {
    return await create();
  } catch (error) {
    if (!matchesConflict(error)) throw error;
    return await recover(error);
  }
}

/**
 * Translate recognized Postgres failures into public AppErrors.
 */
export function translateDatabaseError(
  error: UnparsedDatabaseError,
): AppError | null {
  const pg = findPgError(error);
  if (!pg) return null;
  if (pg.code === "57014" && /statement timeout/iu.test(pg.message ?? "")) {
    if (appErrorFromUnknown(error)) return null;
    return createAppError(
      "DATABASE_STATEMENT_TIMEOUT",
      `SQLSTATE ${pg.code}: ${pg.message}`,
      error,
    );
  }

  const entity = prettyTable(pg.table);
  if (
    pg.constraint === "Shipment_tracking_period_unique" ||
    pg.constraint === "Shipment_tracking_period_check"
  )
    return createAppError(
      "CONSTRAINT_VIOLATION",
      pg.message ?? "Shipment tracking identity needs review.",
      error,
    );
  // Raised by a constraint trigger, so Postgres reports no table or key
  // detail; the generic duplicate text would name only "a record".
  if (pg.constraint === PURCHASE_ORDER_IDENTITY_CONSTRAINT)
    return createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      "This Vendor and printed order ID already have a Purchase. Use that Purchase as the target, or have a Member rule the two orders distinct.",
      error,
    );

  switch (pg.code) {
    case "23505": {
      // unique_violation
      // Backstop for the repository pre-checks: an identifier already held by
      // another live record. The key detail names the kind, which picks the
      // structured refusal (a settlement reference keeps its own reason).
      if (pg.constraint === "EntityExternalId_source_kind_externalId_key") {
        const key = /\)=\(([^,]+), ([^,]+), (.+)\) already exists/u.exec(
          pg.detail ?? "",
        );
        return createAppError(
          "EXTERNAL_ID_CONFLICT",
          key
            ? `${key[1]} ${key[2]} ${key[3]} already belongs to another record.`
            : "That identifier already belongs to another record.",
          error,
        );
      }
      const cols = columnsFromDetail(pg.detail);
      const a = article(entity);
      return createAppError(
        "DUPLICATE_RECORD",
        cols
          ? `${a} ${entity} with that ${cols} already exists.`
          : `${a} ${entity} with these details already exists.`,
        error,
      );
    }
    case "23503": {
      // foreign_key_violation
      const refTable = referencedTableFromDetail(pg.detail);
      return createAppError(
        "REFERENCED_RECORD_MISSING",
        refTable
          ? `This references a ${refTable} that doesn't exist.`
          : "This references a record that doesn't exist.",
        error,
      );
    }
    case "23502": {
      // not_null_violation
      return createAppError(
        "REQUIRED_FIELD_MISSING",
        pg.column
          ? `${pg.column} is required.`
          : "A required field is missing.",
        error,
      );
    }
    case "23514": {
      // check_violation
      if (pg.constraint && /_classification_.*_check$/.test(pg.constraint))
        return createAppError(
          "CLASSIFICATION_POLICY_REFUSED",
          `This ${entity} fails a classification policy (${pg.constraint}).`,
          error,
        );
      if (pg.constraint === "EntityLink_no_self_check") {
        return createAppError(
          "SELF_DEPENDENCY",
          "A dependency or component link cannot point to itself.",
          error,
        );
      }
      return createAppError(
        "CONSTRAINT_VIOLATION",
        `This ${entity} fails a validation rule${
          pg.constraint ? ` (${pg.constraint})` : ""
        }.`,
        error,
      );
    }
    default:
      return null;
  }
}

export function isPgDeadlock(error: unknown): boolean {
  if (
    error &&
    typeof error === "object" &&
    "afterCommitFailure" in error &&
    error.afterCommitFailure === true
  ) {
    return false;
  }
  const code = findPgError(error)?.code;
  return code === "40P01" || code === "40001";
}
