import type { EntityReportOut } from "@cubby/schemas/entity-report";

import {
  recipeAvailabilityReport,
  recipeCostingCoverageReport,
} from "~/server/domains/recipe/repo/report-recipe";
import { recipeWalkthroughReport } from "~/server/domains/recipe/repo/report-recipe-walkthrough";
import { reportDependency } from "~/server/generic/entity-report/repo/dependency";
import { recipeId } from "~/server/generic/entity-report/repo/record-dependencies";

const recipeReports = {
  recipeAvailabilityReport,
  recipeCostingCoverageReport,
} as const;

const recipeBuilder = (name: keyof typeof recipeReports) =>
  reportDependency(async (execution): Promise<EntityReportOut> => {
    const { id: code, services } = execution.request;
    if (!services) throw new Error("This report needs the request's services.");
    return {
      blocks: await recipeReports[name](
        code,
        await execution.read(recipeId),
        services,
      ),
    };
  });

export const reportBindings = {
  "recipe.availability": recipeBuilder("recipeAvailabilityReport"),
  "recipe.costing-coverage": recipeBuilder("recipeCostingCoverageReport"),
  "recipe.walkthrough": reportDependency(async (execution) => ({
    blocks: await recipeWalkthroughReport(
      execution.request.db,
      execution.request.id,
      await execution.read(recipeId),
    ),
  })),
};
