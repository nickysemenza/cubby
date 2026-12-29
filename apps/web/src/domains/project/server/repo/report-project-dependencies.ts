import { parseEntityId, projectShortcode } from "@cubby/schemas/identifiers";
import { expenseFiltersSchema } from "@cubby/schemas/project";
import { dollars } from "@cubby/schemas/values/money";
import { and, isNull, sql } from "drizzle-orm";

import {
  expenseAnalytics,
  expenseSpendSummary,
} from "~/domains/expense/server/repo/analytics";
import { executeExpenseDerivedBatch } from "~/domains/expense/server/repo/expense-derived-read";
import { prepareExpenseDerivedRead } from "~/domains/expense/server/repo/lookup";
import { prepareGuestBeneficiaryExclusionWeightsSql } from "~/domains/household-contribution/server/repo/expense-contribution-store";
import { projectRateEstimatedCents } from "~/domains/project/server/repo/analytics";
import type { ProjectReportContext } from "~/domains/project/server/repo/report-project";
import {
  collectDescendantIds,
  loadProjectTree,
} from "~/domains/project/server/repo/subtree";
import { getDb } from "~/server/db/helpers/core";
import { expense } from "~/server/db/schema";
import { parseInput } from "~/server/errors/parse-input";
import { reportDependency } from "~/server/generic/entity-report/repo/dependency";
import { projectId } from "~/server/generic/entity-report/repo/record-dependencies";

const projectTree = reportDependency(({ request: { db } }) =>
  loadProjectTree(db),
);
export const projectContext = reportDependency(
  async (execution): Promise<ProjectReportContext> => {
    const [id, tree] = await Promise.all([
      execution.read(projectId),
      execution.read(projectTree),
    ]);
    return {
      id,
      code: parseInput(projectShortcode, execution.request.id),
      tree,
      projectIds: [id, ...collectDescendantIds(tree.childrenByParent, id)],
    };
  },
);

const projectExpenseRead = reportDependency(async (execution) => {
  const { code, projectIds } = await execution.read(projectContext);
  const filters = expenseFiltersSchema.parse({
    projectId: code,
    includeSubProjects: true,
  });
  return {
    filters,
    read: await prepareExpenseDerivedRead(execution.request.db, filters, {
      scope: { projectIds },
    }),
  };
});

export const projectAnalytics = reportDependency(async (execution) => {
  const { filters, read } = await execution.read(projectExpenseRead);
  return expenseAnalytics(execution.request.db, filters, read);
});
export const projectUnpricedShareIds = reportDependency(async (execution) => {
  const db = execution.request.db;
  const [{ read }, guestBeneficiaryWeightsSql] = await Promise.all([
    execution.read(projectExpenseRead),
    prepareGuestBeneficiaryExclusionWeightsSql(db),
  ]);
  const { projects } = await executeExpenseDerivedBatch(
    db,
    read,
    (derived) => ({
      projects: getDb(db)
        .selectDistinct({ projectId: sql<string>`allocation."projectId"` })
        .from(expense)
        .innerJoin(
          derived.allocations,
          sql`allocation."expenseId" = ${expense.id}`,
        )
        .where(
          and(
            read.where,
            isNull(expense.cost),
            sql`allocation."projectId" IS NOT NULL`,
          ),
        ),
    }),
    { guestBeneficiaryWeightsSql },
  );
  return new Set(
    projects.map(({ projectId }) => parseEntityId("project", projectId)),
  );
});

export const projectRateEstimatedSpend = reportDependency(async (execution) => {
  const { projectIds } = await execution.read(projectContext);
  const byProject = await projectRateEstimatedCents(
    execution.request.db,
    projectIds,
  );
  return dollars([...byProject.values()].reduce((sum, row) => sum + row, 0));
});
export const projectSpend = reportDependency(async (execution) => {
  if (execution.request.slots.includes("project.analytics"))
    return (await execution.read(projectAnalytics)).summary;
  const { filters, read } = await execution.read(projectExpenseRead);
  return expenseSpendSummary(execution.request.db, filters, read);
});
