import type { EntityReportInput } from "@cubby/schemas/entity-report";

import { projectPortfolioReport } from "~/domains/project/server/repo/report-portfolio";
import {
  projectAnalyticsReport,
  projectBudgetReport,
  projectContributionReport,
  projectScheduleReport,
} from "~/domains/project/server/repo/report-project";
import {
  projectContext,
  projectAnalytics,
  projectRateEstimatedSpend,
  projectSpend,
} from "~/domains/project/server/repo/report-project-dependencies";
import type { Database } from "~/server/db";
import { reportDependency } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  collection: {
    "project.analytics": async (db: Database, input: EntityReportInput) =>
      projectPortfolioReport(db, input),
  },
  "project.budget": reportDependency(async (execution) => {
    const context = await execution.read(projectContext);
    const rateEstimated = await execution.read(projectRateEstimatedSpend);
    // Per-child rollups need the grouped analytics read; leaf projects skip it.
    const hasSubProjects =
      (context.tree.childrenByParent.get(context.id)?.length ?? 0) > 0;
    if (!hasSubProjects)
      return {
        blocks: await projectBudgetReport(
          context,
          await execution.read(projectSpend),
          undefined,
          rateEstimated,
        ),
      };
    const analytics = await execution.read(projectAnalytics);
    return {
      blocks: await projectBudgetReport(
        context,
        analytics.summary,
        analytics.byProject,
        rateEstimated,
      ),
    };
  }),
  "project.contribution": reportDependency(async (execution) => ({
    blocks: await projectContributionReport(
      execution.request.db,
      await execution.read(projectContext),
    ),
  })),
  "project.analytics": reportDependency(async (execution) => ({
    blocks: await projectAnalyticsReport(
      await execution.read(projectAnalytics),
    ),
  })),
  "project.schedule": reportDependency(async (execution) => ({
    blocks: await projectScheduleReport(
      execution.request.db,
      await execution.read(projectContext),
    ),
  })),
};
