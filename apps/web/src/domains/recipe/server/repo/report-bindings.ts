import type { EntityReportOut } from "@cubby/schemas/entity-report";
import { and, eq } from "drizzle-orm";

import { foodEditUndoOperatorBlocks } from "~/domains/nutrition/server/repo/food-edit-undo-engine";
import {
  recipeAvailabilityReport,
  recipeCostingCoverageReport,
} from "~/domains/recipe/server/repo/report-recipe";
import { recipeOperatorReport } from "~/domains/recipe/server/repo/report-recipe-operator";
import { recipeWalkthroughReport } from "~/domains/recipe/server/repo/report-recipe-walkthrough";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { recipe } from "~/server/db/schema";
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
  "recipe.operator": reportBuilder(async (db, code) => {
    const [[row], report] = await Promise.all([
      getDb(db)
        .select({ id: recipe.id })
        .from(recipe)
        .where(and(eq(recipe.shortcode, code), notDeleted(recipe)))
        .limit(1),
      recipeOperatorReport(db, code),
    ]);
    const undoBlocks = row
      ? await foodEditUndoOperatorBlocks(db, "recipe", row.id, code)
      : [];
    return undoBlocks.length > 0
      ? { ...report, blocks: [...report.blocks, ...undoBlocks] }
      : report;
  }),
};
