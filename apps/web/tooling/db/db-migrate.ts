import type { PoolClient } from "pg";
import { createPostgresPool } from "./postgres-pool";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import { entitySchema } from "@cubby/schemas/entity-core";
import { expenseBeneficiaryEvidence } from "@cubby/schemas/expense-beneficiaries";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import { contributionRole } from "@cubby/schemas/ledger-party-fields";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import {
  spendingCategoryAllocationSchema,
  spendingCategoryMappingMode,
} from "@cubby/schemas/spending-classification";
import { sql } from "drizzle-orm";
import { readMigrationFiles, type MigrationMeta } from "drizzle-orm/migrator";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/pg-core/async";

import { retryWithBackoff } from "../../src/lib/retry.ts";
import { z } from "zod";

import { savedCategorySuggestionsSql } from "../../src/domains/expense/server/repo/expense-category-suggestion-sql";
import lexicalSearch from "../../lexical-search.json" with { type: "json" };
import { derivedWriteOpSchema } from "../../src/server/db/derived-write-schema";
import { ensureDbExtensions } from "./db-extensions";
import { isLockContention, retryingLockContention } from "./lock-contention";
import { assertSearchReady, ensureSearchIndexes } from "./search-indexes";

/** The committed, ordered migration series (`apps/web/drizzle`). */
export const MIGRATIONS_FOLDER = fileURLToPath(
  new URL("../../drizzle", import.meta.url),
);

function skipBlockComment(source: string, start: number): number {
  const delimiter = /\/\*|\*\//g;
  delimiter.lastIndex = start;
  let depth = 1;
  for (let match; (match = delimiter.exec(source));) {
    depth += match[0] === "/*" ? 1 : -1;
    if (depth === 0) return delimiter.lastIndex;
  }
  return source.length;
}

function skipQuotedSql(source: string, start: number, opener: string): number {
  const quote = opener === '"' ? '"' : "'";
  // Migration SQL uses PostgreSQL's default standard_conforming_strings mode.
  const escape = opener.length === 2;
  // A newline (possibly inside whitespace containing line comments) joins
  // consecutive string segments. Escape strings retain their original mode.
  const whitespace = /(?:[ \t\r\n\f\v]|--[^\r\n]*)+/y;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (
      (escape && char === "\\") ||
      (char === quote && source[index + 1] === quote)
    ) {
      index++;
    } else if (char === quote) {
      if (!escape) return index + 1;
      whitespace.lastIndex = index + 1;
      const gap = whitespace.exec(source);
      if (
        !gap ||
        !/[\r\n]/.test(gap[0]) ||
        source[whitespace.lastIndex] !== "'"
      )
        return index + 1;
      index = whitespace.lastIndex;
    }
  }
  return source.length;
}

/** Remove just the concurrency keyword from top-level CREATE and DROP INDEX. */
export function transactionalIndexStatement(source: string): string {
  if (!/concurrently/i.test(source)) return source;

  // PostgreSQL allows non-ASCII identifier characters and $ after the first
  // character. Consume whole identifiers before looking for keyword matches.
  const tokenPattern =
    /[ \t\r\n\f\v]+|--[^\r\n]*|\/\*|[Ee]'|['"]|\$(?:[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$|[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*|[\s\S]/y;
  const parts: string[] = [];
  const prefix: string[] = [];
  let copiedThrough = 0;
  let parentheses = 0;
  let routineDepth = 0;
  let caseDepth = 0;
  let previous = "";

  for (let match; (match = tokenPattern.exec(source));) {
    const token = match[0];
    if (token === "/*") {
      tokenPattern.lastIndex = skipBlockComment(source, tokenPattern.lastIndex);
      continue;
    }
    if (token.startsWith("--") || /^[ \t\r\n\f\v]/.test(token)) continue;

    if (token.endsWith("'") || token === '"') {
      tokenPattern.lastIndex = skipQuotedSql(
        source,
        tokenPattern.lastIndex,
        token,
      );
    } else if (token.length > 1 && token.startsWith("$")) {
      const close = source.indexOf(token, tokenPattern.lastIndex);
      tokenPattern.lastIndex =
        close === -1 ? source.length : close + token.length;
    }

    const word = token.toLowerCase();
    if (token === "(") parentheses++;
    if (token === ")") parentheses--;
    if (parentheses === 0) {
      if (word === ";") {
        prefix.length = 0;
      } else {
        if (prefix.length < 5) prefix.push(word);
        if (
          routineDepth === 0 &&
          word === "concurrently" &&
          /^(?:create (?:unique )?|drop )index concurrently$/.test(
            prefix.join(" "),
          )
        ) {
          parts.push(source.slice(copiedThrough, match.index));
          copiedThrough = tokenPattern.lastIndex;
        }
        // Semicolons in BEGIN ATOMIC bodies end nested statements. The words
        // BEGIN and ATOMIC can also appear as ordinary names in other SQL.
        if (
          previous === "begin" &&
          word === "atomic" &&
          /^create (?:or replace )?(?:function|procedure)(?: |$)/.test(
            prefix.join(" "),
          )
        ) {
          routineDepth++;
          prefix.length = 0;
        } else if (routineDepth > 0) {
          if (word === "case") caseDepth++;
          if (word === "end") {
            if (caseDepth > 0) caseDepth--;
            else routineDepth--;
          }
        }
      }
    }
    previous = word;
  }
  if (parts.length === 0) return source;
  parts.push(source.slice(copiedThrough));
  return parts.join("");
}

/** Validate named history and SQL hashes before the migrator upgrades bookkeeping. */
export async function assertMigrationBookkeeping(
  db: NodePgDatabase,
  migrations: readonly MigrationMeta[],
  migrationsFolder?: string,
): Promise<string[]> {
  const { rows: bookkeeping } = await db.execute<{ exists: boolean }>(
    sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists`,
  );
  // to_jsonb also reads legacy ledgers that do not have the name column yet.
  const applied = bookkeeping[0]?.exists
    ? (
        await db.execute<{
          hash: string;
          created_at: string;
          name: string | null;
          has_name: boolean;
        }>(
          // oxlint-disable-next-line cubby/no-raw-enum-literal-in-sql -- Ledger metadata key, not a household enum.
          sql`SELECT hash, created_at, to_jsonb(m)->>'name' AS name, to_jsonb(m) ? 'name' AS has_name
          FROM drizzle.__drizzle_migrations m ORDER BY created_at, id`,
        )
      ).rows
    : [];
  if (applied.length === 0) {
    const { rows } = await db.execute<{ count: number }>(sql`
      SELECT count(*)::int AS count FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`);
    if ((rows[0]?.count ?? 0) === 0) return [];
    throw new Error(
      "Refusing to migrate: public has tables but drizzle.__drizzle_migrations records no migrations (a push-built database).",
    );
  }
  // A v1 ledger with an unnamed receipt would make the native migrator replay it.
  if (applied.some((row) => row.has_name && !row.name))
    throw new Error(
      "Refusing to migrate: a v1 bookkeeping row has no migration name.",
    );
  const baselinePath =
    migrationsFolder === undefined
      ? undefined
      : join(migrationsFolder, "baseline.json");
  if (
    baselinePath &&
    existsSync(baselinePath) &&
    applied[0]?.hash !== migrations[0]?.hash
  ) {
    const baseline = z
      .object({
        baselineHash: z.string(),
        retiredCount: z.number().int().positive(),
        retiredDigest: z.string(),
      })
      .parse(JSON.parse(readFileSync(baselinePath, "utf8")));
    const digest = createHash("sha256")
      .update(applied.map((row) => `${row.created_at}:${row.hash}\n`).join(""))
      .digest("hex");
    const first = migrations[0];
    if (
      first &&
      first.hash === baseline.baselineHash &&
      applied.length === baseline.retiredCount &&
      digest === baseline.retiredDigest
    ) {
      // Only the complete retired ledger can adopt the baseline, without replaying DDL.
      await db.transaction(async (tx) => {
        await tx.execute(sql`DELETE FROM drizzle.__drizzle_migrations`);
        await tx.execute(
          applied[0]?.has_name
            ? sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at, name, applied_at)
              VALUES (${first.hash}, ${first.folderMillis}, ${first.name}, NULL)`
            : sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
              VALUES (${first.hash}, ${first.folderMillis})`,
        );
      });
      return [first.name];
    }
  }
  const names = new Set<string>();
  for (const row of applied) {
    const expected = row.name
      ? migrations.find((entry) => entry.name === row.name)
      : migrations.find(
          (entry) =>
            entry.hash === row.hash &&
            entry.folderMillis ===
              Math.floor(Number(row.created_at) / 1000) * 1000,
        );
    if (!expected || expected.hash !== row.hash || names.has(expected.name))
      throw new Error(
        "Refusing to migrate: unknown, edited or duplicate applied migration; committed SQL and migration names are immutable.",
      );
    names.add(expected.name);
  }
  return [...names];
}

/** A whole-transaction attempt is much heavier than one idempotent statement. */
const TRANSACTION_LOCK_RETRIES = 5;
const TRANSACTION_LOCK_RETRY_DELAY_MS = 15_000;
/**
 * Finite monotonic budget for a migration run (inside Deploy's 25-minute job
 * timeout, and enforced server-side even on direct CLI invocations).
 */
const DEFAULT_MIGRATION_TIMEOUT_MS = 20 * 60 * 1_000;
const PENDING_LOCK_TIMEOUT_MS = 30_000;

const NAME = String.raw`(?:"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w$]*))?`;
const NAMES = String.raw`${NAME}(?:\s*,\s*${NAME})*`;
const names = (list: string) => list.match(new RegExp(NAME, "g")) ?? [];
const matches = (text: string, pattern: string) =>
  [...text.matchAll(new RegExp(pattern, "gi"))].map((match) => match[1]!);

/**
 * The relations a pending chain locks beyond row level: tables it names in a
 * lock, alter, drop, truncate, index, trigger or reference, the table of each
 * index it drops, the referenced table of each constraint it drops, and the
 * foreign-key partners of each table it drops.
 */
export function pendingLockTargets(statements: readonly string[]) {
  const text = statements
    .map((statement) => statement.replace(/--[^\n]*/g, ""))
    .join("\n");
  const shareLock = String.raw`\bLOCK\s+(?:TABLE\s+)?(?:ONLY\s+)?(${NAMES})\s+IN\s+SHARE\s+MODE\b`;
  const writeLock = String.raw`\bLOCK\s+(?:TABLE\s+)?(?:ONLY\s+)?(${NAMES})\s+IN\s+SHARE\s+ROW\s+EXCLUSIVE\s+MODE\b`;
  const exclusive = text
    .replace(new RegExp(shareLock, "gi"), "")
    .replace(new RegExp(writeLock, "gi"), "");
  return {
    shared: [
      ...matches(text, shareLock),
      ...matches(
        text,
        String.raw`\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]*?\bON\s+(?:ONLY\s+)?(${NAME})`,
      ),
    ].flatMap(names),
    writes: [
      ...matches(text, writeLock),
      ...matches(
        text,
        String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\b[^;]*?\bON\s+(${NAME})`,
      ),
    ].flatMap(names),
    tables: [
      ...matches(
        exclusive,
        String.raw`\bLOCK\s+(?:TABLE\s+)?(?:ONLY\s+)?(${NAMES})`,
      ),
      ...matches(
        text,
        String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(${NAME})`,
      ),
      ...matches(
        text,
        String.raw`\bTRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?(${NAMES})`,
      ),
      ...matches(text, String.raw`\bREFERENCES\s+(${NAME})`),
      ...matches(
        text,
        String.raw`\bDROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?${NAME}\s+ON\s+(${NAME})`,
      ),
    ].flatMap(names),
    dropped: matches(
      text,
      String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(${NAMES})`,
    ).flatMap(names),
    indexes: matches(
      text,
      String.raw`\bDROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(${NAMES})`,
    ).flatMap(names),
    constraints: matches(
      text,
      String.raw`\bDROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?("[^"]+"|[A-Za-z_][\w$]*)`,
    ).map((name) => name.replace(/^"|"$/g, "")),
  };
}

/**
 * Take every lock the pending chain needs, in its final mode and one sorted
 * order, before any of its statements reads or writes. A weaker lock taken
 * first and upgraded later in the transaction can deadlock against live
 * traffic. Relations the chain creates do not exist yet and need no lock.
 */
async function lockPendingTables(
  tx: Pick<NodePgDatabase, "execute">,
  statements: readonly string[],
): Promise<void> {
  const targets = pendingLockTargets(statements);
  const list = (values: readonly string[]) =>
    JSON.stringify([...new Set(values)]);
  const { rows } = await tx.execute<{ name: string; mode: 1 | 2 | 3 }>(sql`
    WITH pending_lock_targets(oid) AS (
      SELECT to_regclass(name) FROM jsonb_array_elements_text(${list([...targets.tables, ...targets.dropped])}::jsonb) target(name)
      UNION SELECT i.indrelid FROM jsonb_array_elements_text(${list(targets.indexes)}::jsonb) target(name)
        JOIN pg_index i ON i.indexrelid = to_regclass(name)
      UNION SELECT c.confrelid FROM pg_constraint c
        WHERE c.contype = 'f' AND c.conname IN (SELECT jsonb_array_elements_text(${list(targets.constraints)}::jsonb))
      UNION SELECT CASE WHEN c.conrelid = d.oid THEN c.confrelid ELSE c.conrelid END
        FROM jsonb_array_elements_text(${list(targets.dropped)}::jsonb) target(name)
        CROSS JOIN LATERAL (SELECT to_regclass(name) oid) d
        JOIN pg_constraint c ON c.contype = 'f' AND d.oid IN (c.conrelid, c.confrelid)
    ), locks AS (
      SELECT oid, 3 AS mode FROM pending_lock_targets
      UNION ALL
      SELECT to_regclass(name), 2 FROM jsonb_array_elements_text(${list(targets.writes)}::jsonb) target(name)
      UNION ALL
      SELECT to_regclass(name), 1 FROM jsonb_array_elements_text(${list(targets.shared)}::jsonb) target(name)
    )
    SELECT format('%I.%I', n.nspname, c.relname) AS name, max(t.mode) AS mode
    FROM locks t
    JOIN pg_class c ON c.oid = t.oid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND c.relpersistence <> 't'
    GROUP BY 1
    ORDER BY 1`);
  for (let first = 0; first < rows.length;) {
    const mode = rows[first]!.mode;
    let end = first + 1;
    while (end < rows.length && rows[end]!.mode === mode) end++;
    await tx.execute(
      sql.raw(
        `LOCK TABLE ${rows
          .slice(first, end)
          .map((row) => row.name)
          .join(
            ", ",
          )} IN ${{ 1: "SHARE", 2: "SHARE ROW EXCLUSIVE", 3: "ACCESS EXCLUSIVE" }[mode]} MODE`,
      ),
    );
    first = end;
  }
}

async function setLocalTimeouts(
  tx: Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0],
  lockCapMs: number,
  remainingMs: number,
) {
  await tx.execute(
    sql.raw(`SET LOCAL lock_timeout = '${Math.min(lockCapMs, remainingMs)}ms'`),
  );
  await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${remainingMs}ms'`));
  await tx.execute(
    sql.raw(`SET LOCAL transaction_timeout = '${remainingMs + 250}ms'`),
  );
}

const DIRTY_TARGET_MERGE_ON_CONFLICT = sql`ON CONFLICT (compute, "entityId") DO UPDATE SET
      version = DEFAULT,
      columns = CASE
        WHEN "DerivedDirtyTarget".columns IS NULL THEN NULL
        ELSE ARRAY(
          SELECT DISTINCT c
          FROM unnest("DerivedDirtyTarget".columns || EXCLUDED.columns) AS c
        )
      END,
      "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt")`;

// PostgreSQL removes the wait edge when it raises 55P03. Sample it from a
// second connection while the transaction is waiting, then report on failure.
async function withLockDiagnostics(
  db: NodePgDatabase,
  migratePending: Parameters<NodePgDatabase["transaction"]>[0],
  options: { remainingBudgetMs: () => number; timeoutMs: number },
) {
  const stop = new AbortController();
  let sample: Promise<void> | undefined;
  let blockers: object[] = [];
  let diagnosticError: unknown;
  let contention = false;
  let timedOut = false;
  async function observe(pid: number) {
    while (!stop.signal.aborted) {
      await delay(5000, undefined, { signal: stop.signal });
      const snapshot = await db.execute(
        sql`
        SELECT b.pid, a.state, (clock_timestamp() - a.xact_start)::text AS "transactionAge",
          left(a.query, 120) AS query, w.relation::regclass::text AS relation,
          clock_timestamp() AS "sampledAt"
        FROM pg_locks w CROSS JOIN LATERAL unnest(pg_blocking_pids(w.pid)) b(pid)
        LEFT JOIN pg_stat_activity a ON a.pid=b.pid
        WHERE w.pid=${pid} AND NOT w.granted`,
        "objects",
      );
      if (snapshot.length) blockers = snapshot;
    }
  }
  const budgetMs = options.remainingBudgetMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(
        new Error(
          `Migration timed out after ${options.timeoutMs}ms overall budget.`,
        ),
      );
    }, budgetMs);
  });
  const txPromise = db.transaction(async (tx) => {
    // Pool checkout + BEGIN succeeded: clear the checkout timer so server-side
    // statement_timeout / transaction_timeout cancel cleanly and Drizzle's
    // ROLLBACK finishes before rejecting the caller.
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (timedOut) {
      throw new Error(
        `Migration timed out after ${options.timeoutMs}ms overall budget.`,
      );
    }
    await setLocalTimeouts(tx, 2_000, options.remainingBudgetMs());
    const { rows } = await tx.execute<{ pid: number }>(
      sql`SELECT pg_backend_pid() AS pid`,
    );
    if (rows[0] && !stop.signal.aborted)
      sample = observe(rows[0].pid).catch((error: unknown) => {
        if (!stop.signal.aborted) diagnosticError = error;
      });
    await migratePending(tx);
  });
  try {
    await Promise.race([txPromise, timeoutPromise]);
  } catch (error) {
    contention = isLockContention(error);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    stop.abort();
    if (sample) {
      // Bound teardown wait so a saturated pool during diagnostic sampling
      // can never hold the caller past the migration deadline.
      await Promise.race([sample, delay(200)]);
    }
    if (contention)
      console.warn(
        "[db-migrate] lock contention",
        blockers.length
          ? blockers
          : (diagnosticError ?? "No blocking session sampled"),
      );
  }
}

/**
 * Flush all queued deferred constraint trigger events between sequential
 * migrations in one transaction so a later migration's `ALTER TABLE` /
 * `CREATE INDEX` never fails with SQLSTATE `55006` (`object_in_use`), without
 * calling `SET CONSTRAINTS ALL IMMEDIATE` (which sets PostgreSQL's
 * transaction-wide `all_isset` flag and forces newly created `INITIALLY
 * DEFERRED` constraints in later migrations to fire immediately).
 *
 * Instead, flush every `condeferrable` constraint in schemas granting USAGE
 * by explicit qualified name (covering both
 * `INITIALLY DEFERRED` constraints and any `INITIALLY IMMEDIATE` deferrable
 * constraint that a migration explicitly deferred), then restore every
 * `INITIALLY DEFERRED` (`condeferrable AND condeferred`) constraint back to
 * `DEFERRED`.
 */
export async function flushDeferredConstraints(
  tx: Pick<NodePgDatabase, "execute">,
): Promise<void> {
  const { rows } = await tx.execute<{
    name: string;
    initiallyDeferred: boolean;
    mixed: boolean;
  }>(sql`
    SELECT
      format('%I.%I', n.nspname, c.conname) AS name,
      bool_or(c.condeferred) AS "initiallyDeferred",
      bool_or(c.condeferred) AND NOT bool_and(c.condeferred) AS mixed
    FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.condeferrable
      AND n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND left(n.nspname, 8) <> 'pg_temp_'
      AND left(n.nspname, 8) <> 'pg_toast'
      AND has_schema_privilege(n.oid, 'USAGE')
    GROUP BY n.nspname, c.conname
    ORDER BY 1`);
  const ambiguous = rows.filter((row) => row.mixed).map((row) => row.name);
  if (ambiguous.length > 0) {
    throw new Error(
      `Refusing to flush ambiguous deferred constraint name(s) shared with initially-immediate constraints: ${ambiguous.join(", ")}.`,
    );
  }
  if (rows.length === 0) return;
  const allDeferrableNames = rows.map((row) => row.name).join(", ");
  await tx.execute(sql.raw(`SET CONSTRAINTS ${allDeferrableNames} IMMEDIATE`));
  const deferredNames = rows
    .filter((row) => row.initiallyDeferred)
    .map((row) => row.name);
  if (deferredNames.length > 0) {
    await tx.execute(
      sql.raw(`SET CONSTRAINTS ${deferredNames.join(", ")} DEFERRED`),
    );
  }
}

/** Advance through an inclusive migration boundary; omitted means every pending migration. */
export async function migrateDatabase(
  db: NodePgDatabase,
  options: {
    migrationsFolder?: string;
    through?: string;
    /** The pause between whole-transaction attempts after lock contention. */
    lockRetryDelayMs?: number;
    /** Monotonic end-to-end budget enforced via PostgreSQL timeouts and client checks. */
    timeoutMs?: number;
  } = {},
): Promise<void> {
  const migrationsFolder = options.migrationsFolder ?? MIGRATIONS_FOLDER;
  const migrations = readMigrationFiles({ migrationsFolder });
  const boundary =
    options.through === undefined
      ? migrations.length - 1
      : migrations.findIndex((entry) => entry.name === options.through);
  if (options.through !== undefined && boundary < 0)
    throw new Error(
      `Refusing to migrate: --through=${options.through} is not an exact migration folder name.`,
    );
  const timeoutMs = options.timeoutMs ?? DEFAULT_MIGRATION_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new Error(
      `Refusing to migrate: timeoutMs must be a positive finite number, got ${String(timeoutMs)}.`,
    );
  const deadlineMs = performance.now() + timeoutMs;
  const remainingBudgetMs = () => {
    const remaining = Math.ceil(deadlineMs - performance.now());
    if (remaining <= 0) {
      throw new Error(
        `Migration timed out after ${timeoutMs}ms overall budget.`,
      );
    }
    return remaining;
  };
  const retryDelayMs =
    options.lockRetryDelayMs ?? TRANSACTION_LOCK_RETRY_DELAY_MS;
  // Baseline adoption, pending DDL and their receipts share one rollback boundary.
  // Historical files used concurrent indexes and repeatable batches. Keep their
  // immutable hashes while building indexes transactionally and draining batches.
  await retryWithBackoff(
    () => {
      remainingBudgetMs();
      return withLockDiagnostics(
        db,
        async (tx) => {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended('cubby:db-migrate', 0))`,
          );
          const applied = new Set(
            await assertMigrationBookkeeping(tx, migrations, migrationsFolder),
          );
          if (
            migrations
              .slice(boundary + 1)
              .some((entry) => applied.has(entry.name))
          )
            throw new Error(
              `Refusing to migrate: database is already beyond --through=${options.through}. No migrations were applied.`,
            );
          await ensureDbExtensions(tx);
          // SAFETY: the native migrator accepts the node-postgres transaction HKT.
          const migrationDb = tx as Parameters<typeof migrate>[1];
          await migrate(
            migrations.filter((entry) => applied.has(entry.name)),
            migrationDb,
            { migrationsFolder },
          );
          const pending = migrations
            .slice(0, boundary + 1)
            .filter((entry) => !applied.has(entry.name));
          if (!pending.length) return;
          const lateIndexDrops = pending
            .flatMap((entry) => entry.sql)
            .filter((statement) =>
              statement.trimStart().startsWith("-- cubby:late-index-drop\n"),
            );
          const postTxIndexes = pending
            .flatMap((entry) => entry.sql)
            .filter((statement) =>
              statement.trimStart().startsWith("-- cubby:post-tx-index\n"),
            );
          for (const statement of lateIndexDrops) {
            if (
              !new RegExp(
                String.raw`^\s*-- cubby:late-index-drop\s+DROP INDEX ${NAME};\s*$`,
                "i",
              ).test(statement)
            )
              throw new Error(
                "A late index drop must contain one DROP INDEX statement.",
              );
          }
          for (const statement of postTxIndexes) {
            if (
              !/^\s*-- cubby:post-tx-index\s+CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+/i.test(
                statement,
              )
            )
              throw new Error(
                "A post-tx index statement must contain CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS.",
              );
          }
          // Background work touches these tables continuously, so a short wait
          // never finds them idle. A queued ACCESS EXCLUSIVE request holds back
          // new lockers and is granted once the in-flight statements finish.
          // Tighten timeouts to the remaining monotonic budget before pending DDL.
          await setLocalTimeouts(
            tx,
            PENDING_LOCK_TIMEOUT_MS,
            remainingBudgetMs(),
          );
          await lockPendingTables(
            tx,
            pending
              .flatMap((migration) => migration.sql)
              .filter(
                (statement) =>
                  !lateIndexDrops.includes(statement) &&
                  !postTxIndexes.includes(statement),
              ),
          );
          for (const migration of pending) {
            for (const source of migration.sql) {
              if (
                lateIndexDrops.includes(source) ||
                postTxIndexes.includes(source)
              )
                continue;
              remainingBudgetMs();
              const statement = transactionalIndexStatement(source);
              if (source.includes("-- cubby:outside-transaction")) {
                const { rows } = await tx.execute<{ name: string }>(sql`
              SELECT c.relname AS name FROM pg_index i
              JOIN pg_class c ON c.oid = i.indexrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE NOT i.indisvalid AND n.nspname = current_schema()`);
                for (const { name } of rows)
                  if (statement.includes(`"${name}"`))
                    await tx.execute(
                      sql.raw(`DROP INDEX "${name.replaceAll('"', '""')}"`),
                    );
              }
              let remaining: boolean;
              do {
                remainingBudgetMs();
                const result = await tx.execute<{ remaining: boolean }>(
                  sql.raw(statement),
                );
                remaining = source.includes("-- cubby:repeat-batch")
                  ? z.object({ remaining: z.boolean() }).parse(result.rows[0])
                      .remaining
                  : false;
              } while (remaining);
            }
            remainingBudgetMs();
            await tx.execute(sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at, name)
          VALUES (${migration.hash}, ${migration.folderMillis}, ${migration.name})`);
            // Flush deferred constraint triggers between migrations so a later
            // migration's CREATE INDEX / ALTER TABLE never trips SQLSTATE 55006,
            // then restore those exact constraints back to DEFERRED.
            await flushDeferredConstraints(tx);
            remainingBudgetMs();
          }
          for (const statement of lateIndexDrops.sort()) {
            remainingBudgetMs();
            await tx.execute(sql.raw(statement));
          }
          remainingBudgetMs();
        },
        { remainingBudgetMs, timeoutMs },
      );
    },
    {
      delayFor: (outcome, attempt) => {
        if (
          outcome.ok ||
          attempt >= TRANSACTION_LOCK_RETRIES ||
          !isLockContention(outcome.error)
        )
          return null;
        return performance.now() + retryDelayMs < deadlineMs
          ? retryDelayMs
          : null;
      },
    },
  );
  // Build any `-- cubby:post-tx-index` statements outside the DDL transaction
  // with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` so live reads and writes on
  // large tables are never blocked behind index builds, and self-heal any
  // missing or invalid index left behind by an earlier interrupted build.
  const allPostTxIndexes = resolveActivePostTxIndexes(
    migrations.slice(0, boundary + 1),
  );
  for (const { source, quotedTarget } of allPostTxIndexes) {
    remainingBudgetMs();
    await retryingLockContention(async () => {
      remainingBudgetMs();
      await withPostTxSession(db, remainingBudgetMs, async (sessionDb) => {
        const status = await sessionDb.execute<{ valid: boolean }>(sql`
          SELECT i.indisvalid AS valid
          FROM pg_index i
          WHERE i.indexrelid = to_regclass(${quotedTarget})
            AND NOT EXISTS (
              SELECT 1
              FROM pg_stat_progress_create_index p
              WHERE p.index_relid = i.indexrelid
            )
        `);
        if (status.rows[0]?.valid) return;
        if (status.rows.length > 0) {
          await sessionDb.execute(
            sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${quotedTarget}`),
          );
        }
        await sessionDb.execute(sql.raw(source));
      });
    });
  }
}

const quotePgIdent = (ident: string) => `"${ident.replaceAll('"', '""')}"`;

function parseQualifiedPgIdent(raw: string): {
  key: string;
  quoted: string;
} | null {
  const match = raw
    .trim()
    .match(
      /^(?:"((?:[^"]|"")+)"|([A-Za-z_][\w$]*))(?:\s*\.\s*(?:"((?:[^"]|"")+)"|([A-Za-z_][\w$]*)))?$/,
    );
  if (!match) return null;
  const first =
    match[1] !== undefined
      ? match[1].replaceAll('""', '"')
      : match[2]?.toLowerCase();
  const second =
    match[3] !== undefined
      ? match[3].replaceAll('""', '"')
      : match[4]?.toLowerCase();
  if (!first) return null;
  if (second) {
    return {
      key: `${first}.${second}`,
      quoted: `${quotePgIdent(first)}.${quotePgIdent(second)}`,
    };
  }
  return {
    key: `public.${first}`,
    quoted: quotePgIdent(first),
  };
}

const POST_TX_INDEX_PATTERN =
  /CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+((?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*))?)(?:\s+ON\s+(?:ONLY\s+)?((?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*))?))?/i;

export interface ActivePostTxIndex {
  source: string;
  quotedTarget: string;
  tableKey?: string;
}

function registerPostTxIndex(
  active: Map<string, ActivePostTxIndex>,
  source: string,
): void {
  const match = source.match(POST_TX_INDEX_PATTERN);
  const indexIdent = match?.[1] ? parseQualifiedPgIdent(match[1]) : null;
  if (!indexIdent) {
    throw new Error(
      "Could not parse index name from -- cubby:post-tx-index statement.",
    );
  }
  const tableIdent = match?.[2] ? parseQualifiedPgIdent(match[2]) : null;
  active.delete(indexIdent.key);
  active.set(indexIdent.key, {
    source,
    quotedTarget: indexIdent.quoted,
    tableKey: tableIdent?.key,
  });
}

function pruneDroppedPostTxIndexes(
  active: Map<string, ActivePostTxIndex>,
  source: string,
): void {
  const stripped = source.replace(/--[^\n]*/g, "");
  for (const list of matches(
    stripped,
    String.raw`\bDROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(${NAMES})`,
  )) {
    for (const raw of names(list)) {
      const dropped = parseQualifiedPgIdent(raw);
      if (dropped) active.delete(dropped.key);
    }
  }
  for (const list of matches(
    stripped,
    String.raw`\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(${NAMES})`,
  )) {
    for (const raw of names(list)) {
      const droppedTable = parseQualifiedPgIdent(raw);
      if (!droppedTable) continue;
      for (const [key, entry] of active) {
        if (entry.tableKey === droppedTable.key) active.delete(key);
      }
    }
  }
}

/**
 * Walk migrations in order and return post-tx concurrent index statements that
 * remain active at the boundary, removing any index later dropped by
 * `DROP INDEX` or whose table is dropped by `DROP TABLE`.
 */
export function resolveActivePostTxIndexes(
  migrations: readonly Pick<MigrationMeta, "sql">[],
): ActivePostTxIndex[] {
  const active = new Map<string, ActivePostTxIndex>();
  for (const migration of migrations) {
    for (const source of migration.sql) {
      if (source.trimStart().startsWith("-- cubby:post-tx-index\n"))
        registerPostTxIndex(active, source);
      else pruneDroppedPostTxIndexes(active, source);
    }
  }
  return [...active.values()];
}

type ConnectablePool = {
  totalCount: number;
  connect(): Promise<PoolClient>;
};

function asConnectablePool(client: unknown): ConnectablePool | undefined {
  if (
    typeof client === "object" &&
    client !== null &&
    "totalCount" in client &&
    "connect" in client &&
    typeof client.connect === "function"
  ) {
    return client as ConnectablePool;
  }
  return undefined;
}

async function withPostTxSession<T>(
  db: NodePgDatabase,
  remainingBudgetMs: () => number,
  run: (sessionDb: Pick<NodePgDatabase, "execute">) => Promise<T>,
): Promise<T> {
  const pool = "$client" in db ? asConnectablePool(db.$client) : undefined;
  const checkedOut = pool ? await pool.connect() : undefined;
  const sessionDb = checkedOut
    ? drizzle({ client: checkedOut, paramsInErrors: true })
    : db;
  let resetFailed = false;
  try {
    const budgetMs = remainingBudgetMs();
    await sessionDb.execute(sql.raw("SET lock_timeout = 0"));
    await sessionDb.execute(sql.raw(`SET statement_timeout = '${budgetMs}ms'`));
    return await run(sessionDb);
  } finally {
    try {
      await sessionDb.execute(sql.raw("RESET lock_timeout"));
      await sessionDb.execute(sql.raw("RESET statement_timeout"));
    } catch {
      resetFailed = true;
    }
    if (checkedOut) {
      checkedOut.release(resetFailed);
    }
  }
}

const PRODUCTION_URL_ENV = "PRODUCTION_DIRECT_DATABASE_URL";

// Dev migrates its owned server directly. The deployment CLI accepts only
// the explicit direct URL, never a developer's ambient DATABASE_URL.
function resolveTargetUrl(target: string | undefined): string {
  if (target === "production") {
    const url = process.env[PRODUCTION_URL_ENV];
    if (!url)
      throw new Error(
        `--target=production needs ${PRODUCTION_URL_ENV} set to the direct (non-pooled) production URL.`,
      );
    if (new URL(url).hostname.includes("-pooler"))
      throw new Error(
        `${PRODUCTION_URL_ENV} is a pooled endpoint; migrations need the direct host.`,
      );
    return url;
  }
  throw new Error(
    "Usage: db-migrate.ts --target=production [--through=exact-migration-folder] (production also needs PRODUCTION_DIRECT_DATABASE_URL)",
  );
}

// Migrations run while the previous Worker can still consume sweeps. Request
// this refresh only after the new shipment projection has been deployed.
// Repeated deployments become no-ops as soon as historical rows have caught up.
export async function refreshShipmentActivity(
  db: Pick<NodePgDatabase, "execute">,
) {
  await db.execute(sql`
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
    SELECT 'sweep:shipment.eventSummary', '00000000-0000-0000-0000-000000000000'::uuid,
      ${derivedWriteOpSchema.enum.sweep}, clock_timestamp() - interval '15 minutes'
    WHERE EXISTS (
      SELECT 1 FROM "Shipment" p
      LEFT JOIN "ShipmentReadSnapshot" s ON p.id = s."entityId"
      WHERE p."deletedAt" IS NULL AND (s."eventSummary"->>'activityDate' IS NULL
        OR s."eventSummary"->>'shipmentStatus' IS NULL)
    )
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = EXCLUDED.op, version = DEFAULT, "dirtyAt" = EXCLUDED."dirtyAt"`);
}

// Migrations run while the previous Worker can still consume sweeps. Request
// this refresh only after the new not_charged contribution rules are deployed.
// Repeated deployments become no-ops once stale historical rows have caught up.
export async function refreshExpenseNotChargedContributions(
  db: Pick<NodePgDatabase, "execute">,
) {
  await db.execute(sql`
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
    SELECT 'sweep:expense.contributions', '00000000-0000-0000-0000-000000000000'::uuid,
      ${derivedWriteOpSchema.enum.sweep}, clock_timestamp() - interval '15 minutes'
    WHERE EXISTS (
      SELECT 1
      FROM "ExpenseContribution" ec
      JOIN "Expense" e ON e.id = ec."expenseId" AND e."deletedAt" IS NULL
      JOIN "Purchase" p ON p.id = e."purchaseId" AND p."deletedAt" IS NULL
      WHERE ec.role = ${contributionRole.enum.funder}
        AND ec.basis = ${expenseBeneficiaryEvidence.shape.basis.enum.unknown}
        AND p."statedTotalMinor" = 0
        AND p."lifecycleDisposition" IN (
          ${purchaseLifecycleDisposition.enum.cancelled},
          ${purchaseLifecycleDisposition.enum.active}
        )
        AND NOT e.future
        AND NOT EXISTS (
          SELECT 1
          FROM "FinancialTransactionAllocation" fta
          JOIN "FinancialTransaction" ft ON ft.id = fta."transactionId" AND ft."deletedAt" IS NULL
          WHERE fta."purchaseId" = p.id
            AND fta."deletedAt" IS NULL
            AND ft.status <> ${financialTransactionStatus.enum.void}
        )
        AND NOT EXISTS (
          SELECT 1
          FROM "Expense" pe
          JOIN "ExpenseAttribution" pa
            ON pa."expenseId" = pe.id
           AND pa.role = ${contributionRole.enum.funder}
           AND pa."deletedAt" IS NULL
          WHERE pe."purchaseId" = p.id
            AND pe."deletedAt" IS NULL
        )
        AND (
          SELECT coalesce(sum(pe."costMinor"), 0)
          FROM "Expense" pe
          WHERE pe."purchaseId" = p.id AND pe."deletedAt" IS NULL
        ) = 0
        AND NOT EXISTS (
          SELECT 1
          FROM "Expense" pe
          WHERE pe."purchaseId" = p.id
            AND pe."deletedAt" IS NULL
            AND (
              pe.future
              OR pe."costMinor" IS NULL
              OR pe."economicRole" <> ${expenseEconomicRoleSchema.enum.vendor}
              OR pe."bookingTransactionCode" IS NOT NULL
            )
        )
        AND (
          p."lifecycleDisposition" = ${purchaseLifecycleDisposition.enum.cancelled}
          OR NOT EXISTS (
            SELECT 1
            FROM "Expense" pe
            WHERE pe."purchaseId" = p.id
              AND pe."deletedAt" IS NULL
              AND pe."costMinor" < 0
              AND pe."lineKind" <> ${expenseLineKindSchema.enum.discount}
          )
        )
    )
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = EXCLUDED.op, version = DEFAULT, "dirtyAt" = EXCLUDED."dirtyAt"`);
}

// Migrations run while the previous Worker can still consume dirty targets.
// Request this refresh only after the updated negative-adjustment allocation
// rules are deployed. Repeated deployments become no-ops once stale rows catch up.
export async function refreshNegativeAdjustmentShares(
  db: Pick<NodePgDatabase, "execute">,
) {
  const basis = spendingCategoryAllocationSchema.shape.basis.enum;
  const kind = expenseLineKindSchema.enum;
  await db.execute(sql`
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, "dirtyAt")
    SELECT
      'table:Expense',
      e.id,
      ${derivedWriteOpSchema.enum.update},
      ARRAY[${"costMinor"}, ${"lineKind"}]::text[],
      clock_timestamp() - interval '15 minutes'
    FROM "Expense" e
    JOIN "Purchase" p ON p.id = e."purchaseId" AND p."deletedAt" IS NULL
    WHERE e."deletedAt" IS NULL
      AND e."costMinor" < 0
      AND e."lineKind" NOT IN (${kind.principal}, ${kind.discount}, ${kind.unclassified})
      AND EXISTS (
        SELECT 1 FROM "Expense" pos
        WHERE pos."purchaseId" = p.id
          AND pos."deletedAt" IS NULL
          AND pos."lineKind" = ${kind.principal}
          AND pos."costMinor" > 0
      )
      AND (
        (
          EXISTS (
            SELECT 1 FROM "Expense" neg
            WHERE neg."purchaseId" = p.id
              AND neg."deletedAt" IS NULL
              AND neg."lineKind" = ${kind.principal}
              AND neg."costMinor" < 0
          )
          AND EXISTS (
            SELECT 1 FROM "ExpenseShare" s
            WHERE s."expenseId" = e.id
              AND s.basis <> ${basis.refund}
          )
        )
        OR (
          NOT EXISTS (
            SELECT 1 FROM "Expense" neg
            WHERE neg."purchaseId" = p.id
              AND neg."deletedAt" IS NULL
              AND neg."lineKind" = ${kind.principal}
              AND neg."costMinor" < 0
          )
          AND NOT EXISTS (
            SELECT 1 FROM "Expense" unp
            WHERE unp."purchaseId" = p.id
              AND unp."deletedAt" IS NULL
              AND (
                (unp."lineKind" = ${kind.principal} AND unp."costMinor" IS NULL)
                OR unp."lineKind" = ${kind.unclassified}
              )
          )
          AND EXISTS (
            SELECT 1
            FROM "ExpenseShare" ps
            WHERE ps."purchaseId" = p.id
              AND ps.basis = ${basis.principal}
            HAVING (
              count(DISTINCT ps."spendingCategoryId") = 1
              AND NOT coalesce(bool_or(ps."spendingCategoryId" IS NULL), false)
              AND EXISTS (
                SELECT 1 FROM "ExpenseShare" s
                WHERE s."expenseId" = e.id AND s."spendingCategoryId" IS NULL
              )
            ) OR (
              count(DISTINCT ps."productCategoryId") = 1
              AND NOT coalesce(bool_or(ps."productCategoryId" IS NULL), false)
              AND EXISTS (
                SELECT 1 FROM "ExpenseShare" s
                WHERE s."expenseId" = e.id AND s."productCategoryId" IS NULL
              )
            )
          )
        )
      )
    ${DIRTY_TARGET_MERGE_ON_CONFLICT}`);
}

// Saved AI suggestions became the last source of an Expense's category without
// any row changing, so nothing captured them. Request the stored principal
// shares that have no category while a saved answer supplies one. Every line
// requested gets its category, so a later deploy requests nothing: the shared
// read already drops weak guesses and vetoed or unassignable categories, and a
// line whose Product mapping is blocked, which no suggestion fills, is skipped.
export async function refreshSuggestedCategoryShares(
  db: Pick<NodePgDatabase, "execute">,
) {
  const mode = spendingCategoryMappingMode.enum;
  await db.execute(sql`
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, "dirtyAt")
    SELECT 'table:Expense', e.id, ${derivedWriteOpSchema.enum.update},
      ARRAY['spendingCategoryId']::text[], clock_timestamp() - interval '15 minutes'
    FROM (${savedCategorySuggestionsSql(sql`SELECT s."expenseId" FROM "ExpenseShare" s
      WHERE s."spendingCategoryId" IS NULL
        AND s.basis = ${spendingCategoryAllocationSchema.shape.basis.enum.principal}`)}) suggested
    JOIN "Expense" e ON e.id = suggested."expenseId" AND e."deletedAt" IS NULL
    WHERE ${mode.blocked} IS DISTINCT FROM (
      WITH RECURSIVE mapping AS (
        SELECT c."parentId", c."spendingCategoryMode"::text AS mode, 0 AS depth
        FROM "Product" g JOIN "ProductCategory" c ON c.id = g."categoryId" AND c."deletedAt" IS NULL
        WHERE g.id = e."productId" AND g."deletedAt" IS NULL
        UNION ALL
        SELECT c."parentId", c."spendingCategoryMode"::text, m.depth + 1
        FROM mapping m JOIN "ProductCategory" c ON c.id = m."parentId" AND c."deletedAt" IS NULL
        WHERE m.mode = ${mode.inherit} AND m.depth < 3
      ) SELECT mode FROM mapping WHERE mode <> ${mode.inherit} ORDER BY depth LIMIT 1)
    ${DIRTY_TARGET_MERGE_ON_CONFLICT}`);
}

// Purchase totals stopped counting planned lines without any row changing.
// Request each Purchase whose stored total still counts them, once the previous
// Worker can no longer store the old total. Requested as an insert, which every
// stored value of the row reads, so its search document catches up too; a later
// deploy then requests nothing.
export async function refreshPlannedLineTotals(
  db: Pick<NodePgDatabase, "execute">,
) {
  await db.execute(sql`
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
    SELECT 'table:Purchase', p.id, ${derivedWriteOpSchema.enum.insert},
      clock_timestamp() - interval '15 minutes'
    FROM "Purchase" p
    JOIN "PurchaseReadSnapshot" s ON s."purchaseId" = p.id
    JOIN "Expense" e ON e."purchaseId" = p.id AND e."deletedAt" IS NULL
    WHERE p."deletedAt" IS NULL
    GROUP BY p.id, s."pricedExpenseTotalCents"
    HAVING bool_or(e.future) AND s."pricedExpenseTotalCents"
      <> coalesce(sum(e."costMinor") FILTER (WHERE NOT e.future), 0)
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = EXCLUDED.op, version = DEFAULT, columns = NULL,
      "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt")`);
}

// Search hits kept the Purchase and Vendor totals of the day they were indexed,
// and stored brand spend counted planned lines and missed cost edits. Request
// each record whose stored total differs from its incurred lines; once those
// are recomputed, a later deploy requests nothing.
export async function refreshSearchedSpend(
  db: Pick<NodePgDatabase, "execute">,
) {
  const shown = (key: string) =>
    sql`(d."fieldFacts" #>> ${`{fields,${key},result,decision,outcome,value}`}::text[])::numeric`;
  await db.execute(sql`
    WITH line AS MATERIALIZED (
      SELECT p.id AS "purchaseId", p."vendorId", g."brandId", e."costMinor"
      FROM "Purchase" p
      JOIN "Expense" e ON e."purchaseId" = p.id AND e."deletedAt" IS NULL AND NOT e.future
      LEFT JOIN "Product" g ON g.id = e."productId" AND g."deletedAt" IS NULL
      WHERE p."deletedAt" IS NULL
    ), stale AS (
      SELECT 'table:Purchase' AS compute, d."entityId"
      FROM "SearchDocument" d
      JOIN "Purchase" r ON r.id = d."entityId" AND r."deletedAt" IS NULL
      LEFT JOIN (SELECT "purchaseId" AS id, sum("costMinor") AS cents FROM line GROUP BY 1) t ON t.id = d."entityId"
      WHERE d."entityKind" = ${entitySchema.enum.purchase}
        AND d."deletedAt" IS NULL
        AND round(${shown("expenseTotal")} * 100) <> coalesce(t.cents, 0)
      UNION
      SELECT 'table:Vendor', d."entityId"
      FROM "SearchDocument" d
      JOIN "Vendor" r ON r.id = d."entityId" AND r."deletedAt" IS NULL
      LEFT JOIN (SELECT "vendorId" AS id, sum("costMinor") AS cents FROM line GROUP BY 1) t ON t.id = d."entityId"
      WHERE d."entityKind" = ${entitySchema.enum.vendor}
        AND d."deletedAt" IS NULL
        AND round(${shown("spend")} * 100) <> coalesce(t.cents, 0)
      UNION
      SELECT 'table:Vendor', s."vendorId"
      FROM "VendorReadSnapshot" s
      JOIN "Vendor" v ON v.id = s."vendorId" AND v."deletedAt" IS NULL
      LEFT JOIN (SELECT "brandId" AS id, sum("costMinor") AS cents FROM line GROUP BY 1) t ON t.id = s."vendorId"
      WHERE s."brandSpendCents" <> coalesce(t.cents, 0)
    )
    INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
    SELECT compute, "entityId", ${derivedWriteOpSchema.enum.insert},
      clock_timestamp() - interval '15 minutes'
    FROM stale
    ON CONFLICT (compute, "entityId") DO UPDATE SET
      op = EXCLUDED.op, version = DEFAULT, columns = NULL,
      "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt")`);
}

// Ownership inheritance retired FinancialAccount.inventoryOwnerDefaultEnabled
// and flipped VendorAccount.inventoryOwnerDefaultEnabled to opt-out. Request
// whole-table ownership sweeps only after the new Worker serves, preserving
// any already-pending sweep, and stop once every live snapshot carries
// ruleVersion >= 3.
export async function refreshOwnershipSnapshots(
  db: Pick<NodePgDatabase, "execute">,
) {
  const targets = [
    {
      compute: "product.ownership",
      table: sql.raw('"Product"'),
      snapshot: sql.raw('"ProductReadSnapshot"'),
    },
    {
      compute: "inventory.ownership",
      table: sql.raw('"InventoryEntry"'),
      snapshot: sql.raw('"InventoryReadSnapshot"'),
    },
  ] as const;
  for (const target of targets) {
    await db.execute(sql`
      WITH locked AS (
        SELECT pg_advisory_xact_lock(hashtext(${`cubby:derived-sweep:${target.compute}`}))
      )
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
      SELECT ${`sweep:${target.compute}`}, '00000000-0000-0000-0000-000000000000'::uuid,
        ${derivedWriteOpSchema.enum.sweep}, clock_timestamp() - interval '15 minutes'
      FROM locked
      WHERE EXISTS (
        SELECT 1 FROM ${target.table} r
        LEFT JOIN ${target.snapshot} s ON s."entityId" = r.id
        WHERE r."deletedAt" IS NULL
          AND COALESCE((s.ownership->>'ruleVersion')::int, 0) < 3
      )
      ON CONFLICT (compute, "entityId") DO NOTHING`);
  }
}

// Average product prices added `averagePrices` groups to `product.price`
// evidence and `product.readFacts.pricing`. Request whole-table sweeps only
// after the new Worker serves; bumping `version` on conflict ensures any
// pre-deploy sweep already past page 1 cannot settle this request, guaranteeing
// one full pass under new code, while stopping once every live snapshot carries
// an `averagePrices` array (including `[]`).
export async function refreshProductAveragePriceSnapshots(
  db: Pick<NodePgDatabase, "execute">,
) {
  const targets = [
    {
      compute: "product.price",
      missingPredicate: sql`COALESCE(jsonb_typeof(s."priceDecision"->'evidence'->'averagePrices'), '') <> 'array'`,
    },
    {
      compute: "product.readFacts",
      missingPredicate: sql`COALESCE(jsonb_typeof(s."readFacts"->'pricing'->'averagePrices'), '') <> 'array'`,
    },
  ] as const;
  for (const target of targets) {
    await db.execute(sql`
      WITH locked AS (
        SELECT pg_advisory_xact_lock(hashtext(${`cubby:derived-sweep:${target.compute}`}))
      )
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
      SELECT ${`sweep:${target.compute}`}, '00000000-0000-0000-0000-000000000000'::uuid,
        ${derivedWriteOpSchema.enum.sweep}, clock_timestamp() - interval '15 minutes'
      FROM locked
      WHERE EXISTS (
        SELECT 1 FROM "Product" p
        LEFT JOIN "ProductReadSnapshot" s ON s."entityId" = p.id
        WHERE p."deletedAt" IS NULL
          AND ${target.missingPredicate}
      )
      ON CONFLICT (compute, "entityId") DO UPDATE SET
        op = EXCLUDED.op,
        version = DEFAULT,
        "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt")`);
  }
}

export async function closeMigrationPoolBounded(
  pool: Pick<ReturnType<typeof createPostgresPool>, "end">,
  options: {
    timeoutMs?: number;
    hasPrimaryError?: boolean;
    onTimeoutExit?: (code: number) => void;
    onError?: (error: unknown) => void;
  } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  let endTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      pool.end(),
      new Promise<never>((_resolve, reject) => {
        endTimer = setTimeout(() => {
          timedOut = true;
          reject(new Error("Timed out closing migration pool."));
        }, timeoutMs);
        endTimer.unref();
      }),
    ]);
  } catch (closeError) {
    (
      options.onError ??
      ((err: unknown) =>
        console.error("[db-migrate] Failed to close migration pool:", err))
    )(closeError);
    process.exitCode = process.exitCode ?? 1;
    if (timedOut) {
      const code = typeof process.exitCode === "number" ? process.exitCode : 1;
      (options.onTimeoutExit ?? ((exitCode: number) => process.exit(exitCode)))(
        code,
      );
      return;
    }
    if (!options.hasPrimaryError) {
      throw closeError;
    }
  } finally {
    if (endTimer) clearTimeout(endTimer);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      through: { type: "string" },
      "after-deploy": { type: "boolean" },
    },
  });
  const pool = createPostgresPool({
    connectionString: resolveTargetUrl(values.target),
    connectionTimeoutMillis: 15_000,
  });
  pool.on("error", (err) => console.warn("[db-migrate] idle pool error:", err));
  // A data migration reports what it changed with RAISE NOTICE; the Deploy
  // log is where an operator reads it.
  pool.on("connect", (client) =>
    client.on("notice", (notice) =>
      console.log(`[db-migrate] notice: ${notice.message ?? ""}`),
    ),
  );
  let primaryError: unknown;
  try {
    if (values["after-deploy"]) {
      const db = drizzle({ client: pool, paramsInErrors: true });
      await refreshShipmentActivity(db);
      await refreshExpenseNotChargedContributions(db);
      await refreshNegativeAdjustmentShares(db);
      await refreshSuggestedCategoryShares(db);
      await refreshPlannedLineTotals(db);
      await refreshSearchedSpend(db);
      await refreshOwnershipSnapshots(db);
      await refreshProductAveragePriceSnapshots(db);
      await ensureSearchIndexes(db);
      return;
    }
    await migrateDatabase(drizzle({ client: pool, paramsInErrors: true }), {
      through: values.through,
    });
    console.log(
      `[db-migrate] ${values.target} database is current${values.through === undefined ? "" : ` through ${values.through}`}`,
    );
    if (lexicalSearch.index)
      await assertSearchReady(drizzle({ client: pool, paramsInErrors: true }));
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    await closeMigrationPoolBounded(pool, {
      hasPrimaryError: primaryError !== undefined,
      onTimeoutExit: (code) => {
        if (primaryError !== undefined) {
          console.error("[db-migrate] Migration failed:", primaryError);
        }
        process.exit(code);
      },
    });
  }
}

if (import.meta.main) await main();
