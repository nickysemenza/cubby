import { mealOperatorReport } from "~/server/domains/meal/repo/report-historical-meal";
import { mealCompositionReport } from "~/server/domains/meal/repo/report-meal";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "meal.composition": reportBuilder(async (db, id) =>
    mealCompositionReport(db, id),
  ),
  "meal.operator": reportBuilder(async (db, id) => mealOperatorReport(db, id)),
};
