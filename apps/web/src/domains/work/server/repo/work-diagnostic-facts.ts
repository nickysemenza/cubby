import {
  workDiagnosticFacts,
  type WorkDiagnosticFacts,
} from "@cubby/schemas/work-diagnostic-facts";
import { sql, type SQL } from "drizzle-orm";

import { workAcceptedOrderOwners } from "~/domains/purchase/server/repo/work-owners";
import { workTenderOwners } from "~/domains/work/server/repo/record-owners";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { isStatementTimeout } from "~/server/errors/db-errors";
import {
  findCancellationConservationViolations,
  findDuplicateSettledMoney,
} from "~/server/generic/problems/repo/detectors-integrity";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-tables";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

export const LIVE_DIAGNOSTIC_BUDGET_MS = 2_000;
// The two integrity detectors cap the returned set at 50 rows.
export const LIVE_DIAGNOSTIC_ROW_CAP = 50;

type PrivateEntry = WorkDiagnosticFacts["privateEntries"][string][number];
type PrivateReference = PrivateEntry["refs"][number];

const privateOwnerRelation = (ref: {
  type: PrivateReference["type"];
  shortcode: string | SQL;
}): SQL => {
  const table = SHORTCODE_TABLE[ref.type];
  const id = sql`${table.id}`;
  const scope = sql`${table.shortcode} = ${ref.shortcode} AND ${table.deletedAt} IS NULL`;
  const owners = workTenderOwners(ref.type, id);
  // A missing private record or owner poisons the group, rather than making it shared.
  return sql`coalesce((SELECT CASE WHEN cardinality(authority.owners) > 0 THEN authority.owners ELSE ARRAY[NULL::uuid] END FROM ${table} CROSS JOIN LATERAL (SELECT ${owners} AS owners) authority WHERE ${scope}), ARRAY[NULL::uuid])`;
};

/**
 * Run a live diagnostic read under a local statement timeout without letting
 * the timeout leak into an enclosing transaction.
 */
export async function runBoundedDiagnosticRead<T>(
  db: Database,
  budgetMs: number,
  fn: (tx: Database) => Promise<T>,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  const setTimeoutSql = (value: string) =>
    sql`SELECT set_config('statement_timeout', ${value}, true)`;
  try {
    const value = await withTransactionDatabase(
      db,
      async (tx) => {
        const q = repositoryQueries(tx);
        const [prior] = (
          await q.execute<{ timeout: string }>(
            sql`SELECT current_setting('statement_timeout') AS timeout`,
          )
        ).rows;
        await q.execute(setTimeoutSql(String(budgetMs)));
        const out = await fn(tx);
        await q.execute(setTimeoutSql(prior?.timeout ?? "0"));
        return out;
      },
      { accessMode: "read only" },
    );
    return { timedOut: false, value };
  } catch (error) {
    if (isStatementTimeout(error)) return { timedOut: true };
    throw error;
  }
}

/** Unavailable detectors leave their findings unknown. */
export async function readIntegrityCount(
  db: Database,
  budgetMs: number,
  read: (tx: Database) => Promise<number>,
): Promise<number | null> {
  if (budgetMs <= 0) return null;
  try {
    const result = await runBoundedDiagnosticRead(db, budgetMs, read);
    return result.timedOut ? null : result.value;
  } catch {
    return null;
  }
}

/** Live integrity diagnostic counts for Stuck reporting. */
export const loadWorkDiagnosticFacts = async (
  db: Database,
  deadline = Date.now() + LIVE_DIAGNOSTIC_BUDGET_MS,
) => {
  // A transaction-bound caller must release each savepoint before opening another.
  const cancellations = await readIntegrityCount(
    db,
    Math.min(LIVE_DIAGNOSTIC_BUDGET_MS, deadline - Date.now()),
    async (tx) => (await findCancellationConservationViolations(tx)).length,
  );
  const duplicateMoney = await readIntegrityCount(
    db,
    Math.min(LIVE_DIAGNOSTIC_BUDGET_MS, deadline - Date.now()),
    async (tx) => (await findDuplicateSettledMoney(tx)).length,
  );
  const counts: Record<string, number> = {};
  if (cancellations !== null)
    counts.cancellationConservationViolations = cancellations;
  if (duplicateMoney !== null) counts.duplicateSettledMoney = duplicateMoney;
  return {
    id: "",
    counts,
    computedAt: new Date().toISOString(),
    stale: false,
    pending: false,
    error: null,
  };
};

/** Filter live private diagnostic findings through current-owner visibility in SQL. */
export const livePrivateDiagnosticCandidates = (
  db: Database,
  source: WorkSource,
  entries: readonly PrivateEntry[],
) => {
  const ownerCases = [
    "financialAccount",
    "financialTransaction",
    "expense",
    "purchase",
  ] as const;
  const referenceKeys =
    workDiagnosticFacts.shape.privateEntries.valueType.element.shape.refs.element.keyof()
      .enum;
  const owners = sql`ARRAY(
    SELECT owner FROM jsonb_array_elements(finding.refs) ref
    CROSS JOIN LATERAL unnest(CASE ${sql.join(
      ownerCases.map(
        (type) => sql`
      WHEN ref->>${referenceKeys.type} = ${type} THEN ${privateOwnerRelation({ type, shortcode: sql`ref->>${referenceKeys.shortcode}` })}`,
      ),
      sql` `,
    )}
      ELSE ARRAY[NULL::uuid] END) owner
  )`;
  return {
    ctes: [workAcceptedOrderOwners],
    query: selectWorkCandidates(db, source, {
      entity: null,
      id: null,
      key: sql`finding.key`,
      name: sql`finding.name`,
      reason: sql`finding.reason`,
      reasonKeys: [source.id],
      owners,
      shared: false,
    }).from(
      sql`jsonb_to_recordset(${JSON.stringify(entries)}::jsonb)
        AS finding(key text, name text, reason text, refs jsonb)`,
    ),
  };
};
