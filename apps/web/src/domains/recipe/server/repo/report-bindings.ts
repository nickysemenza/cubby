import type { EntityReportOut } from "@cubby/schemas/entity-report";

import {
  recipeAvailabilityReport,
  recipeCostingCoverageReport,
} from "~/domains/recipe/server/repo/report-recipe";
import { recipeOperatorReport } from "~/domains/recipe/server/repo/report-recipe-operator";
import { recipeWalkthroughReport } from "~/domains/recipe/server/repo/report-recipe-walkthrough";
import {
  reportBuilder,
  reportDependency,
} from "~/server/generic/entity-report/repo/dependency";
import { recipeId } from "~/server/generic/entity-report/repo/record-dependencies";

const recipeReports = {
  recipeAvailabilityReport,
  recipeCostingCoverageReport,
} as const;

const recipeBuilder = (name: keyof typeof recipeReports) =>
  reportDependency(async (execution): Promise<EntityReportOut> => {
    const { id: code, services, setting } = execution.request;
    if (!services) throw new Error("This report needs the request's services.");
    return {
      blocks: await recipeReports[name](
        code,
        await execution.read(recipeId),
        services,
        setting,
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
  "recipe.operator": reportBuilder(recipeOperatorReport),
};
