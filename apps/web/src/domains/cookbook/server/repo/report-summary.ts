import type { ReportBlock, ReportTime } from "@cubby/schemas/entity-report";
import { mealKindSchema } from "@cubby/schemas/meal-classification";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
const rankedRow = z.object({
  id: z.string(),
  name: z.string(),
  count: z.coerce.number().int().nonnegative(),
  total: z.coerce.number().int().nonnegative(),
  latest: z.string().nullable(),
});

/** The book's recipes last cooked, by cooked meals dated today or earlier: a planned meal is not cooked. */
export async function cookbookRecentRecipesSummary(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const id = await resolveOrThrow(db, "cookbook", code);
  const result = await unwrapDb(db).execute(
    sql`
    SELECT r."shortcode" AS id, r.name, count(DISTINCT m.id)::int AS count,
      count(*) OVER ()::int AS total, max(m.date)::text AS latest
    FROM "Recipe" r
    JOIN "MealRecipe" mr ON mr."recipeId" = r.id AND ${notDeleted("mr")}
    JOIN "Meal" m ON m.id = mr."mealId" AND ${notDeleted("m")}
      AND m."mealKind" = ${mealKindSchema.enum.cooked} AND m.date <= ${householdLocalDate()}
    WHERE r."cookbookId" = ${id} AND ${notDeleted("r")}
    GROUP BY r.id, r."shortcode", r.name
    ORDER BY max(m.date) DESC NULLS LAST, r."shortcode"
    LIMIT 3
  `,
    "objects",
  );
  const rows = rankedRow.array().parse(result);
  return [
    {
      kind: "records",
      rows: rows.map((row) => ({
        entity: "recipe",
        id: row.id,
        title: row.name,
        trailing: countLabel(row.count, "meal"),
        time: row.latest
          ? ({ kind: "date", value: row.latest } satisfies ReportTime)
          : undefined,
      })),
      totalCount: rows[0]?.total ?? 0,
      empty: "None of this cookbook’s recipes has been cooked yet.",
    },
  ];
}
