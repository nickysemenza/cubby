import type { KernelLane } from "@cubby/schemas/kernel/machinery";
import { retryWithBackoff } from "@cubby/shared/retry";
/**
 * Lane-scoped household write gates (ADR 0029 section 6): every transaction
 * that writes a money-lane column, publishes mail evidence, or applies a
 * catalog scope takes its lane's transaction-scoped advisory lock at read
 * committed (`money` vs `mail` vs `catalog`). Non-money entity CRUD skips the
 * gate unless it dirties a watched kernel key. `SET LOCAL` timeouts let
 * Postgres release any gate when a Worker dies mid-transaction.
 */
import { sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db/database";
import {
  repositoryParentDatabase,
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryClient,
  type RepositoryQueryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  findPgError,
  noteDatabaseWriteTiming,
  transactionGateAdmissions,
} from "~/server/errors/db-errors";
import { WorkRetryableError } from "~/server/kernel/work-errors";
import { recordGateContentionMetric } from "~/server/observability/analytics-engine";

import {
  inPassPage,
  inWorkContext,
  passWriteBudget,
  routineGate,
} from "./context";

type Q = Pick<RepositoryQueryClient, "execute">;

export type WriteMode = "background" | "member" | "queued";
export type WriteBudget = "atomic" | "page" | "scope";
export type GateLane = KernelLane | "mail" | "media";

const MONEY_GATE_ENTITIES = new Set<string>([
  "expense",
  "purchase",
  "financialTransaction",
  "financialAccount",
  "ledgerTransfer",
  "sourceTransactionRecord",
  "sourceOccurrence",
  "transactionImport",
  "spendingCategory",
  "vendorAccount",
  "shipment",
  "shopOrder",
]);

/**
 * Which write gate lane protects CRUD on `entity`, or `null` when non-money
 * CRUD runs in an ordinary transaction without taking an advisory write gate.
 */
export function entityGateLane(entity: string): GateLane | null {
  if (MONEY_GATE_ENTITIES.has(entity)) return "money";
  if (entity === "email") return "mail";
  return null;
}

const GATE_KEY: Record<GateLane, string> = {
  money: "cubby:household-write",
  mail: "cubby:mail-write",
  catalog: "cubby:catalog-write",
  media: "cubby:media-write",
};

const gateLockSql = (lane: GateLane): SQL => {
  const key = GATE_KEY[lane];
  return sql`locktype = 'advisory'
    AND classid = ((hashtextextended(${key}, 0) >> 32) & 4294967295)::oid
    AND objid = (hashtextextended(${key}, 0) & 4294967295)::oid
    AND objsubid = 1`;
};

const gateAdvisoryLock = (lane: GateLane): SQL =>
  sql`pg_advisory_xact_lock(hashtextextended(${GATE_KEY[lane]}, 0))`;

const tryGateAdvisoryLock = (lane: GateLane): SQL =>
  sql`pg_try_advisory_xact_lock(hashtextextended(${GATE_KEY[lane]}, 0))`;

const ROUTINE_HOLD_MS = 1_500;
const MEMBER_GATE_WAIT_MS = 10_000;

const TIMEOUTS = {
  atomic: {
    statement: 15_000,
    idle: 20_000,
    transaction: 20_000,
  },
  page: {
    statement: ROUTINE_HOLD_MS,
    idle: ROUTINE_HOLD_MS,
    transaction: ROUTINE_HOLD_MS,
  },
  scope: {
    statement: 20_000,
    idle: 30_000,
    transaction: ROUTINE_HOLD_MS,
  },
} satisfies Record<
  WriteBudget,
  { statement: number; idle: number; transaction: number }
>;

/** Gate admission was busy; retry without treating the work as a target fault. */
export class HouseholdWriteBusyError extends WorkRetryableError {
  override name = "HouseholdWriteBusyError";
  constructor(cause?: unknown) {
    super("Cubby is applying other changes; try again in a moment.", {
      cause,
    });
  }
}

/** A queued writer yielded before starting publication. */
export class QueuedHouseholdGateBusyError extends HouseholdWriteBusyError {
  override name = "QueuedHouseholdGateBusyError";
}

/** True when `error` (or any wrapped cause / AggregateError branch) is a transient write-gate refusal. */
export function isHouseholdWriteBusy(error: unknown): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [error];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (
      current instanceof HouseholdWriteBusyError ||
      ("name" in current &&
        (current.name === "HouseholdWriteBusyError" ||
          current.name === "QueuedHouseholdGateBusyError"))
    ) {
      return true;
    }
    if (current instanceof AggregateError) {
      for (const child of current.errors) stack.push(child);
    }
    if ("cause" in current && current.cause) stack.push(current.cause);
  }
  return false;
}

/** Retry an admission refusal after the rolled-back transaction released its locks. */
export function retryWriteAdmission<T>(write: () => Promise<T>) {
  return retryWithBackoff(write, {
    delayFor: (result, attempt) =>
      !result.ok &&
      result.error instanceof HouseholdWriteBusyError &&
      attempt === 0
        ? 250
        : null,
  });
}

/** Delay before retrying background work refused admission to the write gate. */
export const HOUSEHOLD_GATE_RETRY_MS = 5_000;

const LIMITS_MARK = "cubby.write_limits";

/**
 * Set this transaction's limits with `SET LOCAL` semantics, unless an earlier
 * write entry already set them: a nested writer keeps the outer transaction's
 * limits and never resets its budget.
 */
const writeLimits = (mode: WriteMode, budget: WriteBudget) => {
  const limits = TIMEOUTS[budget];
  const lock = mode === "member" ? MEMBER_GATE_WAIT_MS : 500;
  // PostgreSQL leaves an already-running transaction timer at its original
  // deadline when one positive setting replaces another. Capture the remaining
  // budget before disarming and rearming it at the shorter deadline.
  const transactionLimit =
    mode === "member"
      ? sql`set_config('transaction_timeout', ${String(limits.transaction)}, true)`
      : sql`(WITH budget AS MATERIALIZED (
        SELECT CASE WHEN current_setting('transaction_timeout')::interval = interval '0'
          THEN ${limits.transaction}::int ELSE greatest(1, least(${limits.transaction},
            ceil(extract(epoch FROM transaction_timestamp() + current_setting('transaction_timeout')::interval
              - clock_timestamp()) * 1000)))::int END AS ms
      ), disarmed AS MATERIALIZED (
        SELECT ms, set_config('transaction_timeout', '0', true) AS reset FROM budget
      ) SELECT set_config('transaction_timeout', ms::text, true) FROM disarmed WHERE reset IS NOT NULL)`;
  return sql`CASE WHEN coalesce(current_setting(${LIMITS_MARK}, true), '') = '' THEN
    set_config('lock_timeout', ${String(lock)}, true)
    || set_config('statement_timeout', ${String(limits.statement)}, true)
    || set_config('idle_in_transaction_session_timeout', ${String(limits.idle)}, true)
    || ${transactionLimit}
    || set_config(${LIMITS_MARK}, ${mode}, true) ELSE '' END`;
};

const effectiveMode = (mode: WriteMode): WriteMode =>
  mode === "member" && (inPassPage() || routineGate() || inWorkContext())
    ? "queued"
    : mode;

/**
 * Top-level transactions known to hold one or more lane gates. A nested
 * admission may be rolled back to its savepoint, so only top-level
 * acquisitions are recorded.
 */
const gatedTransactions = new WeakMap<Q, Set<GateLane>>();

const parentTransaction = (q: Q): Q | undefined => {
  if (!("rollback" in q)) return undefined;
  // SAFETY: a query client carrying `rollback` is a native transaction.
  const parent = repositoryParentDatabase(q as RepositoryQueryTransaction);
  return parent ? repositoryQueries(parent) : undefined;
};

/** Whether `q` runs inside a top-level transaction recorded as holding `lane`. */
const gateHeld = (q: Q, lane: GateLane): boolean => {
  for (
    let candidate: Q | undefined = q;
    candidate && "rollback" in candidate;
    candidate = parentTransaction(candidate)
  )
    if (gatedTransactions.get(candidate)?.has(lane)) return true;
  return false;
};

/** Whether `q` runs inside a top-level transaction holding any lane gate. */
export const anyGateHeld = (q: Q): boolean => {
  for (
    let candidate: Q | undefined = q;
    candidate && "rollback" in candidate;
    candidate = parentTransaction(candidate)
  ) {
    const held = gatedTransactions.get(candidate);
    if (held && held.size > 0) return true;
  }
  return false;
};

/**
 * Assert that `q` holds `lane`'s gate, or any lane's when none is named. A
 * fence read belongs behind the gate the transaction admitted in an earlier
 * statement: at read committed a statement's snapshot predates a gate wait
 * inside it.
 */
export async function requireGate(q: Q, lane?: GateLane): Promise<void> {
  if (lane ? gateHeld(q, lane) : anyGateHeld(q)) return;
  // A gate admitted outside this module's bookkeeping still holds its lock.
  const { rows } = await q.execute<{ held: boolean }>(
    sql`SELECT ${lane ? holdsGate(lane) : holdsAnyGate} AS held`,
  );
  if (rows[0]?.held) return;
  throw new Error(
    "A seq fence reads after the household write gate; admit the gate in an earlier statement of this transaction",
  );
}

/**
 * Take a lane gate in a statement of its own, ahead of a writer's fence
 * reads and kernel-keyed row writes. A fence read belongs in a later
 * statement: at read committed a statement's snapshot predates a gate wait
 * inside it.
 */
export async function admitHouseholdGate(
  q: Q,
  lane: GateLane = "money",
): Promise<void> {
  await enterGate(q, "member", { lane, requireFirstLock: false });
}

/** Identify the money-lane household gate in pg_locks. */
export const householdGateLock = gateLockSql("money");

/** Whether this transaction holds a given lane's write gate. */
const holdsGate = (lane: GateLane = "money") => sql`EXISTS (
  SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND ${gateLockSql(lane)} AND granted
)`;

/** Whether this transaction holds any lane's write gate. */
const holdsAnyGate = sql`EXISTS (
  SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND (
    (${gateLockSql("money")}) OR (${gateLockSql("mail")}) OR (${gateLockSql("catalog")}) OR (${gateLockSql("media")})
  ) AND granted
)`;

async function enterGate(
  q: Q,
  requestedMode: WriteMode,
  {
    lane = "money",
    requireFirstLock = true,
    probeOnly = false,
    acceptAnyHeldGate = false,
    budget = requestedMode === "member"
      ? (passWriteBudget() ?? "atomic")
      : requestedMode === "queued"
        ? "page"
        : "scope",
  }: {
    lane?: GateLane;
    requireFirstLock?: boolean;
    probeOnly?: boolean;
    acceptAnyHeldGate?: boolean;
    budget?: WriteBudget;
  } = {},
): Promise<void> {
  if (acceptAnyHeldGate ? anyGateHeld(q) : gateHeld(q, lane)) return;
  const mode = effectiveMode(requestedMode);
  const started = performance.now();
  const member = mode === "member";
  const acquire = member
    ? sql`CASE WHEN ${writeLimits(mode, budget)} IS NOT NULL THEN ${gateAdvisoryLock(lane)}::text IS NOT NULL END`
    : sql`CASE WHEN ${tryGateAdvisoryLock(lane)}
        THEN ${writeLimits(mode, budget)} IS NOT NULL
        ELSE false END`;
  try {
    const {
      rows: [state],
    } = await q.execute<{
      held: boolean;
      first: boolean;
      acquired: boolean;
    }>(sql`
      WITH state AS MATERIALIZED (SELECT ${acceptAnyHeldGate ? holdsAnyGate : holdsGate(lane)} AS held,
        pg_current_xact_id_if_assigned() IS NULL AND NOT EXISTS (
          SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory'
        ) AS first)
      SELECT held, first, CASE WHEN held THEN true
        WHEN first OR ${!requireFirstLock} THEN ${acquire} END AS acquired FROM state`);
    if (!state?.held && !state?.first && requireFirstLock)
      throw new Error(
        "The household write gate must be the transaction's first lock; open householdWrite at the mutation boundary",
      );
    if (state?.acquired) {
      if (!state.held) {
        const acquiredAt = performance.now();
        transactionGateAdmissions.set(q, {
          lane: mode,
          waitedMs: acquiredAt - started,
          acquiredAt,
        });
      }
      const parent = parentTransaction(q);
      if (
        (!state.held || !acceptAnyHeldGate) &&
        parent &&
        !("rollback" in parent)
      ) {
        let held = gatedTransactions.get(q);
        if (!held) {
          held = new Set();
          gatedTransactions.set(q, held);
        }
        held.add(lane);
      }
      return;
    }
    if (mode === "queued" && state?.first && !probeOnly)
      throw new QueuedHouseholdGateBusyError();
    throw new HouseholdWriteBusyError();
  } catch (error) {
    const refusal =
      findPgError(error)?.code === "55P03"
        ? new HouseholdWriteBusyError(error)
        : error;
    if (refusal instanceof HouseholdWriteBusyError)
      recordGateContentionMetric(lane);
    const waitedMs = performance.now() - started;
    transactionGateAdmissions.set(q, {
      lane: mode,
      waitedMs,
      acquiredAt: null,
    });
    noteDatabaseWriteTiming(refusal, mode, waitedMs);
    throw refusal;
  }
}

/**
 * Take the gate at the start of a writer that locks records ahead of its
 * kernel writes, before any of its row locks.
 */
export async function enterHouseholdGate(
  db: Database | Q,
  mode: WriteMode = "member",
  budget?: WriteBudget,
  lane: GateLane = "money",
  options?: { acceptAnyHeldGate?: boolean },
): Promise<void> {
  await enterGate("execute" in db ? db : repositoryQueries(db), mode, {
    lane,
    budget,
    acceptAnyHeldGate: options?.acceptAnyHeldGate,
  });
}

/**
 * Catalog and mail applies and inline revision writers may be nested in an
 * existing transaction. If they already own locks, background admission takes
 * one nonblocking probe so it can release those locks promptly on contention.
 */
export function enterWriteTransaction(
  q: Q,
  options: {
    lane: GateLane | null;
    mode: WriteMode;
    nonblockingGate?: boolean;
    budget?: WriteBudget;
  },
): Promise<void> {
  const lane: GateLane = options.lane ?? "money";
  return enterGate(q, options.mode, {
    lane,
    requireFirstLock: lane === "money" || options.nonblockingGate === true,
    probeOnly: options.nonblockingGate ?? false,
    ...(options.budget ? { budget: options.budget } : {}),
  });
}

/**
 * The first statement of a gated transaction. A top-level transaction records
 * the lane it holds for its nested entries.
 */
export async function openHouseholdWriteTransaction(
  q: Q,
  mode: WriteMode,
  lane: GateLane = "money",
  budget?: WriteBudget,
): Promise<void> {
  await enterWriteTransaction(q, {
    lane,
    mode,
    ...(budget ? { budget } : {}),
  });
}

/**
 * A member or service write under a lane-scoped write gate (default `money`):
 * read committed, the lane's advisory lock, and a lock timeout reported as
 * {@link HouseholdWriteBusyError}.
 */
export async function householdWrite<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
  options: { mode?: WriteMode; lane?: GateLane; budget?: WriteBudget } = {},
): Promise<T> {
  return repositoryTransactionDatabase(db, async (tx) => {
    await openHouseholdWriteTransaction(
      repositoryQueries(tx),
      options.mode ?? "member",
      options.lane ?? "money",
      options.budget,
    );
    return work(tx);
  });
}
