import {
  MEAL_TYPE_LABELS,
  mealTypeValues,
} from "@cubby/schemas/meal-classification";
import { type AnyColumn, sql, type SQL } from "drizzle-orm";

import { calendarDaySql } from "~/server/db/computed/calendar-day";
import { trimTextSql } from "~/server/db/computed/text-whitespace";
import { outer, related } from "~/server/db/helpers/related";
import { meal, mealRecipe, recipe } from "~/server/db/schema";

const slotLabels = sql.raw(
  mealTypeValues
    .map((value) => `WHEN '${value}' THEN '${MEAL_TYPE_LABELS[value]}'`)
    .join(" "),
);

/**
 * How a meal names itself everywhere: its own name, else the recipes planned
 * in it, else its slot, else its day.
 */
export const mealTitleSql = (
  source: Record<"id" | "name" | "mealType" | "date", AnyColumn> = meal,
): SQL<string> => {
  const occurrences = related(
    mealRecipe,
    (row) => sql`${row.mealId} = ${outer(source.id)}`,
  );
  const order = occurrences.columns;
  const recipeNames = occurrences
    .join(recipe, (row, occurrence) => sql`${row.id} = ${occurrence.recipeId}`)
    .aggregate(
      (row) =>
        sql`string_agg(NULLIF(${trimTextSql(row.name)}, ''), ', ' ORDER BY ${order.sortOrder}, ${order.createdAt}, ${order.id})`,
    );
  return sql<string>`COALESCE(
    NULLIF(${trimTextSql(outer(source.name))}, ''),
    (${recipeNames}),
    CASE ${outer(source.mealType)}::text ${slotLabels} END,
    ${calendarDaySql(outer(source.date))}
  )`;
};
