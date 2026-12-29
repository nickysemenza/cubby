import type {
  EntityReportInput,
  ReportBlock,
} from "@cubby/schemas/entity-report";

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
  projectUnpricedShareIds,
} from "~/domains/project/server/repo/report-project-dependencies";
import type { Database } from "~/server/db";
import { reportDependency } from "~/server/generic/entity-report/repo/dependency";

/** With nothing priced the report is one sentence, too long for the figure slot. */
const withBudgetFigure = (blocks: ReportBlock[]) =>
  blocks.every((block) => block.kind === "note")
    ? { blocks, figure: "None" }
    : { blocks };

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
      return withBudgetFigure(
        await projectBudgetReport(
          context,
          await execution.read(projectSpend),
          undefined,
          rateEstimated,
        ),
      );
    const analytics = await execution.read(projectAnalytics);
    return withBudgetFigure(
      await projectBudgetReport(
        context,
        analytics.summary,
        analytics.byProject,
        rateEstimated,
        analytics.summary.unpricedCount > 0
          ? await execution.read(projectUnpricedShareIds)
          : undefined,
      ),
    );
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
