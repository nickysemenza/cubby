import { mealCompositionReport } from "~/server/domains/meal/repo/report-meal";
import { messageIntakeOperatorReport } from "~/server/domains/message-intake/repo/operator-provenance";
import { reportBuilder } from "~/server/generic/entity-report/repo/dependency";

export const reportBindings = {
  "meal.composition": reportBuilder(async (db, id) =>
    mealCompositionReport(db, id),
  ),
  "meal.operator": reportBuilder(async (db, id) =>
    messageIntakeOperatorReport(db, { entity: "meal", id }),
  ),
};
