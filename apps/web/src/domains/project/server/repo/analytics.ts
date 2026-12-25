import type { ExpenseId, ProjectId } from "@cubby/schemas/identifiers";
import { fxStatusSchema } from "@cubby/schemas/money";
import { and, count, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { uniq } from "es-toolkit";

import {
  expenseDerivedReadSql,
  expenseProjectMembershipSql,
} from "~/domains/expense/server/repo/expense-derived-read";
import { effectiveTaskDueDateSql } from "~/domains/task/server/repo/helpers";
import type { Database } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { getDb } from "~/server/db/helpers/core";
import {
  notDeleted,
  actualExpenseSql,
  plannedExpenseSql,
} from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
/**
 * Project analytics: batched cost/progress rollups and dependency-edge reads.
 *
 * Rollup inputs are grouped across the household so they can load beside the
 * tree; subtree.ts applies the requested descendant scope afterward.
 * Dependencies batch the requested project ids. Neither reader queries once
 * per project.
 */
import { task } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { dependencyIdsFor } from "~/server/generic/entity-links/repo/dependency-edges";

import {
  EMPTY_PROJECT_CONTENT_DATES,
  EMPTY_PROJECT_OWN_ROLLUP,
  maxPlainDate,
  minPlainDate,
  type ProjectContentDates,
  type ProjectOwnRollup,
} from "./helpers";

type ProjectExpenseStatsRow = {
  projectId: ProjectId | null;
  spent: number;
  actualSpent: number;
  committedSpent: number;
  credits: number;
  expenseCount: number;
  unpricedExpenseIds: string[] | null;
  contentStart: string | null;
  contentEnd: string | null;
};

const projectExpenseStats = async (
  db: Database,
  projectIds?: readonly ProjectId[],
  options: { includesHousehold?: boolean } = {},
): Promise<ProjectExpenseStatsRow[]> => {
  if (projectIds?.length === 0) return [];
  // Scope candidate expansion to `projectIds` unless the household food project
  // (`PRJ-HSHD`) is included: expanding food candidates across most of the
  // ledger forces nested-loop index scans in `expenseSharesStoredOrLiveSql`,
  // whereas an unscoped hash pass filtered to `projectIds` stays linear.
  const scopeByCandidates =
    projectIds !== undefined && !options.includesHousehold;
  const derivedRead = scopeByCandidates
    ? expenseDerivedReadSql("projectShares", {
        scope: { projectIds: [...projectIds] },
      })
    : expenseDerivedReadSql("projectShares", {
        scope: { presence: "has" },
      });
  return getDb(db)
    .execute<ProjectExpenseStatsRow>(sql`
      SELECT allocation."projectId",
        (coalesce(sum(allocation."attributedCents"::bigint), 0) / 100.0)::double precision AS "spent",
        (coalesce(sum(allocation."attributedCents"::bigint) filter (where ${sql.raw(actualExpenseSql("e"))} and e."costMinor" >= 0), 0) / 100.0)::double precision AS "actualSpent",
        (coalesce(sum(allocation."attributedCents"::bigint) filter (where ${sql.raw(plannedExpenseSql("e"))}), 0) / 100.0)::double precision AS "committedSpent",
        (coalesce(sum(-allocation."attributedCents"::bigint) filter (where ${sql.raw(actualExpenseSql("e"))} and e."costMinor" < 0), 0) / 100.0)::double precision AS "credits",
        count(distinct allocation."expenseId")::int AS "expenseCount",
        array_agg(distinct allocation."expenseId"::text) filter (where e."costMinor" is null) AS "unpricedExpenseIds",
        min(e."date") AS "contentStart", max(e."date") AS "contentEnd"
      FROM (${derivedRead}) allocation
      JOIN "Expense" e ON e."id" = allocation."expenseId"
      ${projectIds && !scopeByCandidates ? sql`WHERE allocation."projectId" = ANY(${uuidArrayParam(projectIds)})` : sql``}
      GROUP BY allocation."projectId"
    `)
    .then((result) => result.rows);
};

const projectTaskStatsRows = (db: Database, projectIds?: ProjectId[]) => {
  const projectId = effectiveFieldSql<ProjectId | null>(
    "task",
    "projectId",
    "Task",
  );
  return getDb(db)
    .select({
      projectId,
      taskCount: count(),
      doneTaskCount: sql<number>`count(*) filter (where ${task.status} = ${"done"})::int`,
      contentStart: sql<string | null>`min(${task.dueDate})`,
      contentEnd: sql<string | null>`max(${effectiveTaskDueDateSql()})`,
    })
    .from(task)
    .where(
      and(
        projectIds ? inArray(projectId, projectIds) : isNotNull(projectId),
        notDeleted(task),
      ),
    )
    .groupBy(projectId);
};

const mergeProjectOwnRollups = (
  projectIds: ProjectId[],
  expenseRows: ProjectExpenseStatsRow[],
  taskRows: Awaited<ReturnType<typeof projectTaskStatsRows>>,
): Map<ProjectId, ProjectOwnRollup> => {
  const out = new Map<ProjectId, ProjectOwnRollup>();
  for (const id of projectIds) out.set(id, { ...EMPTY_PROJECT_OWN_ROLLUP });
  const selected = new Set(projectIds);
  for (const row of expenseRows) {
    if (!row.projectId || !selected.has(row.projectId)) continue;
    const existing = out.get(row.projectId)!;
    out.set(row.projectId, {
      ...existing,
      spent: row.spent,
      actualSpent: row.actualSpent,
      committedSpent: row.committedSpent,
      credits: row.credits,
      expenseCount: row.expenseCount,
    });
  }
  for (const row of taskRows) {
    if (!row.projectId) continue;
    const existing = out.get(row.projectId) ?? { ...EMPTY_PROJECT_OWN_ROLLUP };
    out.set(row.projectId, {
      ...existing,
      taskCount: row.taskCount,
      doneTaskCount: row.doneTaskCount,
    });
  }
  return out;
};

const mergeProjectContentDates = (
  taskRows: Array<{
    projectId: ProjectId | null;
    contentStart: string | null;
    contentEnd: string | null;
  }>,
  expenseRows: Array<{
    projectId: ProjectId | null;
    contentStart: string | null;
    contentEnd: string | null;
  }>,
): Map<ProjectId, ProjectContentDates> => {
  const out = new Map<ProjectId, ProjectContentDates>();
  for (const row of [...taskRows, ...expenseRows]) {
    if (!row.projectId) continue;
    const existing = out.get(row.projectId) ?? EMPTY_PROJECT_CONTENT_DATES;
    out.set(row.projectId, {
      contentStart: minPlainDate(existing.contentStart, row.contentStart),
      contentEnd: maxPlainDate(existing.contentEnd, row.contentEnd),
    });
  }
  return out;
};

/**
 * Share one allocation pass when a subtree reader needs money and dates.
 * `spent` includes future expenses, matching the project's own rollup contract.
 * Passing `projectIds` scopes both expense and task aggregates to that subtree.
 */
export async function projectRollupsAndContentDates(
  db: Database,
  projectIds?: ProjectId[],
  options: { includesHousehold?: boolean } = {},
): Promise<{
  ownRollups: Map<ProjectId, ProjectOwnRollup>;
  contentDates: Map<ProjectId, ProjectContentDates>;
  /** Expenses with no recorded cost, counted in no money figure. */
  unpricedExpenseIds: Map<ProjectId, string[]>;
}> {
  if (projectIds?.length === 0) {
    return {
      ownRollups: new Map(),
      contentDates: new Map(),
      unpricedExpenseIds: new Map(),
    };
  }
  const [expenseRows, taskRows] = await Promise.all([
    projectExpenseStats(db, projectIds, options),
    projectTaskStatsRows(db, projectIds),
  ]);
  return {
    ownRollups: mergeProjectOwnRollups(
      uniq(
        [...expenseRows, ...taskRows].flatMap(({ projectId }) =>
          projectId ? [projectId] : [],
        ),
      ),
      expenseRows,
      taskRows,
    ),
    contentDates: mergeProjectContentDates(taskRows, expenseRows),
    unpricedExpenseIds: new Map(
      expenseRows.flatMap((row) =>
        row.projectId && row.unpricedExpenseIds
          ? [[row.projectId, row.unpricedExpenseIds] as const]
          : [],
      ),
    ),
  };
}

/**
 * Net spend, in cents per project, that a foreign Purchase still prices from
 * an estimated exchange rate (`fxStatus`). It is already inside every spend
 * figure; this only says how much may move when the charge settles.
 */
export async function projectRateEstimatedCents(
  db: Database,
  projectIds?: readonly ProjectId[],
): Promise<Map<ProjectId, number>> {
  if (projectIds?.length === 0) return new Map();
  const { rows } = await getDb(db).execute<{
    projectId: ProjectId;
    cents: string;
  }>(sql`
    SELECT allocation."projectId",
      sum(allocation."attributedCents"::bigint)::text AS cents
    FROM (${expenseDerivedReadSql("projects", {
      scope: projectIds ? { projectIds: [...projectIds] } : undefined,
      expenseIds: {
        select: sql`SELECT e."id" AS id FROM "Expense" e
          JOIN "Purchase" p ON p."id" = e."purchaseId" AND ${notDeleted("p")}
          WHERE ${notDeleted("e")} AND e."costMinor" IS NOT NULL
            AND p."fxStatus" = ${sqlEnumConstant(fxStatusSchema, fxStatusSchema.enum.estimated)} AND e."sourceCurrency" = p."sourceCurrency"`,
      },
    })}) allocation
    WHERE allocation."projectId" IS NOT NULL
    GROUP BY allocation."projectId"
  `);
  return new Map(rows.map((row) => [row.projectId, Number(row.cents)]));
}

/**
 * Each project's OWN dated-content bounds — `min`/`max` over its live tasks
 * (`dueDate` … `coalesce(dueEndDate, dueDate)`, since a task with no
 * `dueEndDate` is a one-day task) and its live expenses (`date`). This is the
 * leaf input to subtree.ts's `aggregateSubtreeDates`, which folds it up the
 * WBS tree into each project's derived window.
 *
 * Two grouped queries in parallel, merged in TS — the same batching discipline
 * as `projectRollups`, never one query per project. It lives here as its own
 * function rather than riding along inside `projectRollups` because the picker
 * path (`projectNameOptions`) wants dates *without* the money aggregate, and
 * restating the one-day-task rule at a second call site is how it would drift.
 *
 * Negative expenses (refunds and price adjustments) count: they are dated
 * project activity, and the tracker has no other place that filters them out
 * of a date range.
 *
 * `projectIds` scopes the scan; omit it for every live project.
 */
export async function projectContentDates(
  db: Database,
  projectIds?: ProjectId[],
): Promise<Map<ProjectId, ProjectContentDates>> {
  const out = new Map<ProjectId, ProjectContentDates>();
  if (projectIds?.length === 0) return out;

  const scope = (column: SQL) =>
    projectIds ? inArray(column, projectIds) : isNotNull(column);

  const [taskRows, expenseRows] = await Promise.all([
    projectTaskStatsRows(db, projectIds),
    getDb(db)
      .execute<{
        projectId: ProjectId;
        contentStart: string | null;
        contentEnd: string | null;
      }>(sql`
      SELECT allocation."projectId",
        min(e."date") AS "contentStart", max(e."date") AS "contentEnd"
      FROM (${expenseProjectMembershipSql({
        projectIds: projectIds
          ? sql`SELECT unnest(${uuidArrayParam(projectIds)}) AS id`
          : undefined,
      })}) allocation
      JOIN "Expense" e ON e."id" = allocation."expenseId"
      WHERE ${scope(sql`allocation."projectId"`)}
      GROUP BY allocation."projectId"
    `)
      .then((result) => result.rows),
  ]);

  return mergeProjectContentDates(taskRows, expenseRows);
}

/**
 * Every live project's content dates with one Expense left out, for each
 * excluded Expense. One allocation pass serves the whole set; removing a line
 * never re-weights its siblings, so each exclusion only drops that line's own
 * dated shares.
 */
export async function projectContentDatesExcluding(
  db: Database,
  excludeExpenseIds: readonly ExpenseId[],
): Promise<Map<ExpenseId, Map<ProjectId, ProjectContentDates>>> {
  const excluded = uniq(excludeExpenseIds);
  if (excluded.length === 0) return new Map();
  const [taskRows, expenseRows] = await Promise.all([
    projectTaskStatsRows(db),
    getDb(db)
      .execute<{
        excludedId: ExpenseId;
        projectId: ProjectId;
        contentStart: string | null;
        contentEnd: string | null;
      }>(sql`
      WITH allocation AS MATERIALIZED (${expenseProjectMembershipSql()})
      SELECT excluded.id AS "excludedId", allocation."projectId",
        min(e."date") AS "contentStart", max(e."date") AS "contentEnd"
      FROM allocation
      JOIN "Expense" e ON e."id" = allocation."expenseId"
      CROSS JOIN unnest(${uuidArrayParam(excluded)}) AS excluded(id)
      WHERE allocation."projectId" IS NOT NULL AND e."id" <> excluded.id
      GROUP BY excluded.id, allocation."projectId"
    `)
      .then((result) => result.rows),
  ]);
  return new Map(
    excluded.map((id) => [
      id,
      mergeProjectContentDates(
        taskRows,
        // Postgres renders uuids lowercase; the map keeps the caller's spelling.
        expenseRows.filter((row) => row.excludedId === id.toLowerCase()),
      ),
    ]),
  );
}

/**
 * Blocked-by / blocking id arrays for a set of projects. `projectDependency`
 * rows are directed edges (projectId is blocked by blockedByProjectId);
 * "blocking" is the reverse read of the same table — which projects does THIS
 * project block. Thin wrapper over the generic `dependencyIdsFor` (mirrored by
 * task-relations.ts's `taskDependencyIds`) — kept as a named export since it's
 * consumed by name elsewhere (crud.ts's reader).
 */
export async function projectDependencyIds(
  db: Database,
  projectIds: ProjectId[],
): Promise<{
  blockedBy: Map<ProjectId, ProjectId[]>;
  blocking: Map<ProjectId, ProjectId[]>;
}> {
  return dependencyIdsFor(db, "project", projectIds);
}
