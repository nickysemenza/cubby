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
import { cents, dollars } from "@cubby/schemas/values/money";
import { sumBy } from "es-toolkit";
import type { z } from "zod";

import { projectContract } from "~/domains/project/project.contract";
import { budgetIndicators } from "~/domains/project/server/repo/budget";
import { createProjectFromTasks } from "~/domains/project/server/repo/create-from-tasks";
import { projectDashboardSummary } from "~/domains/project/server/repo/dashboard-summary";
import { getProjectDependencyGraph } from "~/domains/project/server/repo/dependency-graph";
import { projectPortfolioAnalytics } from "~/domains/project/server/repo/portfolio-analytics";
import {
  readProjectReport,
  saveProjectReportDraft,
  undoProjectReportDraft,
} from "~/domains/project/server/repo/report-draft";
import { projectReportPacket } from "~/domains/project/server/repo/report-packet";
import {
  repointProjectUses,
  suggestProjectTools,
} from "~/domains/project/server/repo/tools";
import { projectTreePage } from "~/domains/project/server/repo/tree";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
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
  projectReport: (context, input) =>
    readProjectReport(context.db, input.projectId),
  projectReportPacket: (context, input) =>
    projectReportPacket(context.db, input.projectId),
  saveProjectReportDraft: (context, input) =>
    saveProjectReportDraft(context.db, input, context.actorContext),
  undoProjectReportDraft: (context, input) =>
    undoProjectReportDraft(context.db, input, context.actorContext),
  repointUses: (context, input) =>
    projectRepointUsesWorkflow(context.db, input, context.actorContext),
});

/**
 * Budget rows sorted worst overrun first; rows with a null remaining balance
 * (unbudgeted, incomplete estimate coverage, or unpriced expenses) sink to the
 * bottom ordered by descending projected spend.
 */
function projectBudget(
  analytics: Awaited<ReturnType<typeof projectPortfolioAnalytics>>,
) {
  const projects = analytics.costVsEstimate
    .map((row) => ({ ...row, ...budgetIndicators(row) }))
    .sort((a, b) => {
      if (a.overBudget !== b.overBudget) return a.overBudget ? -1 : 1;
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
