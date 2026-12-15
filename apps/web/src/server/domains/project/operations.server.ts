import type { ActorContext } from "@cubby/schemas/context";
import {
  buildPaginatedResponse,
  normalizeSorts,
} from "@cubby/schemas/pagination";
import {
  type createProjectFromTasksInput,
  LIVE_PROJECT_STATUSES,
  type repointProjectUsesInput,
} from "@cubby/schemas/project";
import { cents, dollars } from "@cubby/shared";
import { sumBy } from "es-toolkit";
import type { z } from "zod";

import { projectContract } from "~/contracts/project.contract";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { createProjectFromTasks } from "~/server/domains/project/repo/create-from-tasks";
import { projectDashboardSummary } from "~/server/domains/project/repo/dashboard-summary";
import { getProjectDependencyGraph } from "~/server/domains/project/repo/dependency-graph";
import { projectPortfolioAnalytics } from "~/server/domains/project/repo/portfolio-analytics";
import {
  repointProjectUses,
  suggestProjectTools,
} from "~/server/domains/project/repo/tools";
import { projectTreePage } from "~/server/domains/project/repo/tree";
import { recordChange } from "~/server/generic/changes/repo/change";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

type CreateFromTasksInput = z.output<typeof createProjectFromTasksInput>;
type RepointInput = z.output<typeof repointProjectUsesInput>;

export async function projectCreateFromTasksWorkflow(
  db: Database,
  input: CreateFromTasksInput,
  actor: ActorContext,
) {
  const created = await withTransactionDatabase(db, async (transactionDb) => {
    const result = await createProjectFromTasks(transactionDb, input, actor);
    await recordChange(transactionDb, {
      kind: "source",
      categories: ["project", "task"],
    });
    return result;
  });
  return created.output;
}

export async function projectRepointUsesWorkflow(
  db: Database,
  input: RepointInput,
  actor: ActorContext,
) {
  const [fromProductId, toProductId] = await Promise.all([
    resolveOrThrow(db, "product", input.fromProductId),
    resolveOrThrow(db, "product", input.toProductId),
  ]);
  const projectIds = input.projectIds
    ? await resolveAllOrThrow(db, "project", input.projectIds)
    : undefined;
  return repointProjectUses(
    db,
    { fromProductId, toProductId, projectIds },
    actor,
  );
}

async function readDashboard(
  db: Database,
  input: Parameters<typeof projectDashboardSummary>[1],
) {
  const dashboard = await projectDashboardSummary(db, input);
  const [projects, nextTasks] = await Promise.all([
    readPublicEntityRows({
      db,
      entity: "project",
      projection: "detail",
      rows: dashboard.projects,
    }),
    readPublicEntityRows({
      db,
      entity: "task",
      projection: "detail",
      rows: dashboard.nextTasks,
    }),
  ]);
  return { ...dashboard, projects, nextTasks };
}

export const projectHandlers = implementOperationDomain(projectContract, {
  getDependencyGraph: async (context, input) =>
    getProjectDependencyGraph(
      context.db,
      input?.projectId
        ? await resolveOrThrow(context.db, "project", input.projectId)
        : undefined,
    ),
  tree: async (context, input) => {
    const page = await projectTreePage(
      context.db,
      input.filters,
      normalizeSorts(input.sort),
      input.pagination,
    );
    const rows = await readPublicEntityRows({
      db: context.db,
      entity: "project",
      projection: "list",
      rows: page.data,
    });
    return buildPaginatedResponse(input.pagination, rows, page.count, {
      sums: page.sums,
    });
  },
  dashboardSummary: (context, input) => readDashboard(context.db, input),
  createFromTasks: async (context, input) => {
    const created = await projectCreateFromTasksWorkflow(
      context.db,
      input,
      context.actorContext,
    );
    const [project, tasks] = await Promise.all([
      readPublicEntityRows({
        db: context.db,
        entity: "project",
        projection: "output",
        rows: [created.project],
      }),
      readPublicEntityRows({
        db: context.db,
        entity: "task",
        projection: "output",
        rows: created.tasks,
      }),
    ]);
    const row = project[0];
    if (!row) throw new Error("Project promotion produced no public Project");
    return { project: row, tasks };
  },
  toolSuggestions: async (context, input) =>
    suggestProjectTools(
      context.db,
      await resolveOrThrow(context.db, "project", input.projectId),
    ),
  // Mirrors the UI's Overview default (live statuses) rather than the filter
  // schema's "no status condition", so an unscoped call doesn't balloon with
  // completed-project history.
  houseStatus: (context, input) =>
    readDashboard(context.db, {
      statusScope: [...LIVE_PROJECT_STATUSES],
      ...input,
    }),
  budget: async (context, input) =>
    projectBudget(await projectPortfolioAnalytics(context.db, input)),
  repointUses: (context, input) =>
    projectRepointUsesWorkflow(context.db, input, context.actorContext),
});

/**
 * Budget rows sorted worst overrun first; unbudgeted rows sink to the bottom
 * ordered by projected spend (they're the missing-budget attention items).
 */
function projectBudget(
  analytics: Awaited<ReturnType<typeof projectPortfolioAnalytics>>,
) {
  const projects = analytics.costVsEstimate
    .map((row) => {
      const projected = dollars(
        cents(row.actual) + cents(row.committed) - cents(row.credits),
      );
      const estimate = row.estimate;
      return {
        ...row,
        projected,
        remaining: row.budgetBalance,
        percentUsed:
          row.budgetBalance === null ||
          estimate === null ||
          estimate <= 0 ||
          (row.estimateUpper != null && row.estimateUpper > estimate)
            ? null
            : Math.round((projected / estimate) * 100),
        overBudget:
          row.budgetBalance !== null &&
          estimate !== null &&
          projected > (row.estimateUpper ?? estimate),
      };
    })
    .sort((a, b) => {
      if (a.remaining === null || b.remaining === null) {
        if (a.remaining === b.remaining) return b.projected - a.projected;
        return a.remaining === null ? 1 : -1;
      }
      return a.remaining - b.remaining || b.projected - a.projected;
    });

  // Totals sum SCOPE ROOTS only. Every row is a subtree rollup, so totalling
  // all of them counts an in-scope child twice — once in its own row and once
  // inside its parent's. The rows stay complete; only totals are deduplicated.
  const scopeRoots = projects.filter((p) => p.isScopeRoot);
  const total = (value: (row: (typeof projects)[number]) => number) =>
    dollars(sumBy(scopeRoots, (row) => cents(value(row))));
  return {
    projects,
    totals: {
      estimate: total((p) => p.estimate ?? 0),
      actual: total((p) => p.actual),
      committed: total((p) => p.committed),
      projected: total((p) => p.projected),
      overBudgetCount: projects.filter((p) => p.overBudget).length,
      missingEstimateCount: projects.filter((p) => p.estimate === null).length,
    },
    plannedVsActualByMonth: analytics.plannedVsActual,
  };
}
