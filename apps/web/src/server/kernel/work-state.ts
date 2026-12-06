/**
 * The declared work-state read (ADR 0029 section 7): the one place that says
 * what claimable, leased, queued, stranded, quiet-held and backlog mean for
 * kernel work rows. The claim module claims with these predicates and every
 * read model (scheduler status, Background Work, kernel health, Run health,
 * NOC, pulse, gap review, standing impact) asks them instead of copying SQL
 * against `ScopeDirty`, `Ask`, `AskScope`, `FactKey` and `ScopeState`.
 *
 * The read questions built on these states live in `work-state-read.ts`;
 * this file stays free of database handles so repository-owner programs
 * (`ask-rejection.ts`) can import it.
 *
 * Each state is declared once and answers two ways from the same
 * declaration: `sql(alias)` for a query, and `holds(row, now)` for a row
 * already in memory (a Durable Object pass, a diagnostics row). `holds`
 * follows SQL's three-valued logic, so a comparison with NULL never holds
 * and a NOT over it does not either, exactly as the query would read.
 */
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { gapWorkClass } from "@cubby/schemas/kernel/stage";
import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { openAskWorkWhere } from "~/server/db/kernel-schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import { askRoutineSql } from "./pass-timing";

type Row = Readonly<Record<string, unknown>>;
/** SQL's three truth values: NULL is neither true nor false. */
type Tri = boolean | null;

type Expr = {
  sql(t: SQL): SQL;
  eval(row: Row, now: number): Tri;
};

/** One declared work state, read in SQL or over a row in memory. */
export type WorkState = {
  /** The predicate over the row aliased `t`. */
  sql(t: SQL): SQL;
  /** Whether the predicate holds for `row` at `now`, as the query would read it. */
  holds(row: Row, now: Date | number): boolean;
};

const column = (t: SQL, name: string) => sql`${t}.${sql.identifier(name)}`;

const timeOf = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (value === "infinity") return Number.POSITIVE_INFINITY;
  if (value === "-infinity") return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : parsed;
};

const and = (...parts: Expr[]): Expr => ({
  sql: (t) =>
    sql`(${sql.join(
      parts.map((part) => part.sql(t)),
      sql` AND `,
    )})`,
  eval: (row, now) => {
    let result: Tri = true;
    for (const part of parts) {
      const value = part.eval(row, now);
      if (value === false) return false;
      if (value === null) result = null;
    }
    return result;
  },
});

const or = (...parts: Expr[]): Expr => ({
  sql: (t) =>
    sql`(${sql.join(
      parts.map((part) => part.sql(t)),
      sql` OR `,
    )})`,
  eval: (row, now) => {
    let result: Tri = false;
    for (const part of parts) {
      const value = part.eval(row, now);
      if (value === true) return true;
      if (value === null) result = null;
    }
    return result;
  },
});

const not = (part: Expr): Expr => ({
  sql: (t) => sql`NOT ${part.sql(t)}`,
  eval: (row, now) => {
    const value = part.eval(row, now);
    return value === null ? null : !value;
  },
});

const isNull = (name: string): Expr => ({
  sql: (t) => sql`${column(t, name)} IS NULL`,
  eval: (row) => row[name] === null || row[name] === undefined,
});

const isTrue = (name: string): Expr => ({
  sql: (t) => column(t, name),
  eval: (row) =>
    row[name] === null || row[name] === undefined ? null : row[name] === true,
});

/** A timestamp column against `now()`; `orElse` reads a NULL as that value (`coalesce`). */
const time = (name: string, op: "<=" | ">", orElse?: boolean): Expr => ({
  sql: (t) => {
    const compared =
      op === "<="
        ? sql`${column(t, name)} <= now()`
        : sql`${column(t, name)} > now()`;
    return orElse === undefined
      ? compared
      : sql`coalesce(${compared}, ${orElse})`;
  },
  eval: (row, now) => {
    const at = timeOf(row[name]);
    if (at === null) return orElse ?? null;
    return op === "<=" ? at <= now : at > now;
  },
});

const fewer = (name: string, than: string): Expr => ({
  sql: (t) => sql`${column(t, name)} < ${column(t, than)}`,
  eval: (row) => {
    const left = row[name];
    const right = row[than];
    return typeof left === "number" && typeof right === "number"
      ? left < right
      : null;
  },
});

/** A column against one schema-owned literal, inlined so the text stays index-matchable. */
const equals = <const Values extends Record<string, string>>(
  name: string,
  schema: z.ZodEnum<Values>,
  value: Values[keyof Values],
): Expr => ({
  sql: (t) => sql`${column(t, name)} = ${sqlEnumConstant(schema, value)}`,
  eval: (row) =>
    row[name] === null || row[name] === undefined ? null : row[name] === value,
});

/** A state SQL derives from other tables; a row in memory carries it as a boolean field. */
const derived = (name: string, fragment: (t: SQL) => SQL): Expr => ({
  sql: fragment,
  eval: (row) =>
    row[name] === null || row[name] === undefined ? null : row[name] === true,
});

const state = (expr: Expr): WorkState => ({
  sql: expr.sql,
  holds: (row, now) => expr.eval(row, timeOf(now) ?? Date.now()) === true,
});

// ---- Claims: shared by `ScopeDirty`, `Ask` and scheduled pass rows. ----

const leased = and(
  not(isNull("claimToken")),
  time("claimDeadline", ">", false),
);
/** No claim holds the row, or the lease it had has lapsed. */
const claimFree = or(isNull("claimToken"), time("claimDeadline", "<="));

export const claimWork = {
  /** Held under a live lease. */
  leased: state(leased),
  /** A claim may be taken: no token, or its lease lapsed. A held row without a deadline is not free. */
  free: state(claimFree),
  /** Out of attempts. */
  exhausted: state(not(fewer("attempts", "maxAttempts"))),
  /**
   * Not actively claimed: no token, or a token whose deadline passed or was
   * cleared. An expired external Ask keeps its executor's token with no
   * deadline, and is retryable like any other lapsed claim.
   */
  unleased: state(not(leased)),
};

// ---- Dirty scopes (`ScopeDirty`). ----

// A held claim without a deadline survives an old Worker's scheduling and
// dirty upserts. A Worker with the new question owner can take the handoff.
const QUESTION_HANDOFF_TOKEN = "ffffffff-ffff-4fff-bfff-ffffffffffff";
const questionHandoff: Expr = {
  sql: (d) =>
    sql`(${d}."scopeKind" = 'emailState' OR
    (${d}."scopeKind" IN ('bankEvent', 'purchaseEvent') AND starts_with(${d}."scopeKey", 'work:')))
    AND ${d}."claimDeadline" IS NULL
    AND ${d}."claimToken" = ${sql.raw(`'${QUESTION_HANDOFF_TOKEN}'`)}::uuid`,
  eval: (row) =>
    (row.scopeKind === "emailState" ||
      ((row.scopeKind === "bankEvent" || row.scopeKind === "purchaseEvent") &&
        String(row.scopeKey).startsWith("work:"))) &&
    (row.claimDeadline === null || row.claimDeadline === undefined) &&
    row.claimToken === QUESTION_HANDOFF_TOKEN,
};

const scopeClaimable = and(
  time("availableAt", "<="),
  or(claimFree, questionHandoff),
);
const quietHeld = and(
  equals("waitCause", kernelWaitCause, "quiet_hours"),
  time("availableAt", ">"),
  isNull("claimToken"),
);

export const scopeWork = {
  /** A row a runner may claim now: available, and free or handed off. */
  claimable: state(scopeClaimable),
  /** A held question handed from an old Worker to the new question owner. */
  handoff: state(questionHandoff),
  /** Claimable now as immediate work: admitted by a member or a drain. */
  immediate: state(and(scopeClaimable, not(isNull("admittedAt")))),
  /** Claimable now as routine work: not yet admitted. */
  routine: state(and(scopeClaimable, isNull("admittedAt"))),
  leased: claimWork.leased,
  /** Not under a live lease and not yet available. */
  waiting: state(and(not(leased), time("availableAt", ">"))),
  /** Parked until quiet hours end. */
  quietHeld: state(quietHeld),
};

// ---- Asks (`Ask` and its `AskScope` waiters). ----

/** A scope or Run still waits on the Ask: one link that is not cancelled. */
const waitedOn = derived(
  "waitedOn",
  (a) =>
    sql`EXISTS (SELECT 1 FROM "AskScope" s WHERE s."askId" = ${a}.id AND s."cancelledAt" IS NULL)`,
);
const queued = and(equals("state", askState, "queued"), isNull("cancelledAt"));
const ownProducer = and(isNull("executor"), not(isTrue("hosted")));
const attemptsLeft = fewer("attempts", "maxAttempts");
/** Queued with attempts left, available, and free to claim. */
const askClaimable = and(
  queued,
  attemptsLeft,
  time("availableAt", "<="),
  claimFree,
);
/** Claimable, this Worker's to produce, and still waited on. */
const askReady = and(askClaimable, ownProducer, waitedOn);
const askRoutine = derived("routine", askRoutineSql);

export const askWork = {
  /** Open work: not cancelled and not yet answered. */
  open: state({
    sql: (a) => openAskWorkWhere(sql`${a}.state`, sql`${a}."cancelledAt"`),
    eval: (row) =>
      row.cancelledAt === null &&
      (row.state === "queued" ||
        row.state === "sent" ||
        row.state === "unknown"),
  }),
  /** Queued and not cancelled, whether or not anything waits on it. */
  queued: state(queued),
  /** A scope or Run still waits on the Ask. */
  waitedOn: state(waitedOn),
  /** A Stranded Ask: queued, but nothing waits on it any more. */
  stranded: state(and(queued, not(waitedOn))),
  /** A claim on the Ask may be taken now, whoever produces it. */
  claimable: state(askClaimable),
  /** Queued work this Worker's runner would claim now, ignoring admission class. */
  ready: state(askReady),
  /** Ready now as immediate work. */
  immediate: state(and(askReady, not(askRoutine))),
  /** Ready now as routine work: every waiter is an unpromoted automatic Run. */
  routine: state(and(askReady, askRoutine)),
  /** In flight under a live lease. */
  leased: state(
    and(
      isNull("cancelledAt"),
      leased,
      or(
        equals("state", askState, "queued"),
        equals("state", askState, "sent"),
      ),
    ),
  ),
  /** Queued for an external executor or a hosted producer. */
  external: state(and(queued, or(not(isNull("executor")), isTrue("hosted")))),
  /** Parked until quiet hours end. */
  quietHeld: state(and(queued, quietHeld)),
};

/** One Run still waits on the Ask: its link to that Run is not cancelled. */
export const askWaitedOnByRun = (a: SQL, runId: SQL): SQL =>
  sql`EXISTS (SELECT FROM "AskScope" s WHERE s."askId" = ${a}.id AND s."runId" = ${runId} AND s."cancelledAt" IS NULL)`;

// ---- Published work items (`WorkItem`), by the class of attention they need. ----

export const workItemWork = {
  /** Work Cubby or a Member session does on the household's behalf. */
  agentWork: state(equals("workClass", gapWorkClass, "agent_work")),
  /** A Member hold: an answerable choice waiting in Needs you. */
  held: state(equals("workClass", gapWorkClass, "member_hold")),
  /** An Evidence wait: open until a fact nobody has yet arrives. */
  evidenceWait: state(equals("workClass", gapWorkClass, "evidence_wait")),
};

// ---- Scheduled passes (rows of the household machinery Durable Object). ----

/** The fields of a household machinery scheduled pass these states read. */
type PassRow = {
  readonly state: string;
  readonly routine: boolean;
  readonly admittedAt: string | null;
  readonly claimToken: string | null;
  readonly claimDeadline: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly waitCause: string | null;
  readonly nextDueAt: string | null;
  readonly yieldedToDaylight: boolean;
  readonly lastError: string | null;
};

/** Not idle, not running and unclaimed: a scheduled pass between attempts. */
const passParked = (pass: PassRow) =>
  pass.state !== "idle" && pass.state !== "running" && pass.claimToken === null;

export const passWork = {
  leased: (pass: PassRow, now: Date | number) =>
    claimWork.leased.holds(pass, now),
  exhausted: (pass: PassRow) => claimWork.exhausted.holds(pass, 0),
  /** Routine work until a member or drain admits it. */
  routine: (pass: PassRow) => pass.routine && pass.admittedAt === null,
  /** Parked until quiet hours end, or yielded to daylight. */
  quietHeld: (pass: PassRow, now: Date | number) =>
    passParked(pass) &&
    (pass.yieldedToDaylight ||
      (pass.waitCause === kernelWaitCause.enum.quiet_hours &&
        (timeOf(pass.nextDueAt) ?? Number.NEGATIVE_INFINITY) >
          (timeOf(now) ?? Date.now()))),
  /** Parked after a failed or abandoned attempt, waiting to retry. */
  retrying: (pass: PassRow) =>
    passParked(pass) && (pass.attempts > 0 || pass.lastError !== null),
};
