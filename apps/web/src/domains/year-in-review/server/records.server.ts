import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import { gardenEntryKind } from "@cubby/schemas/garden-fields";
import type { LedgerPartyId, UserId } from "@cubby/schemas/identifiers";
import { mealIntakeIntent } from "@cubby/schemas/meal-shared";
import { projectStatusSchema } from "@cubby/schemas/project-fields";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { runTrigger } from "@cubby/schemas/run-fields";
import { sql, type SQL } from "drizzle-orm";

import { expenseJointAllocationSql } from "~/domains/expense/server/repo/expense-project-allocation";
import { ASLEEP_STAGE_KEYS } from "~/domains/plot/sleep-stages";
import { workRunVisibleTo } from "~/domains/run/server/repo/work-owners";
import { salePrincipalLinesSql } from "~/domains/shipment/server/repo/sales-evidence";
import { catalogEvidence } from "~/domains/work/server/repo/catalog-visibility";
import {
  HOUSEHOLD_TIMEZONE,
  householdDateTime,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db";
import { expenseSignedPackCountSql } from "~/server/db/computed/expense-aggregate-sql";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  CURRENT_HEALTH_ROLLUP_VERSION,
  type HealthDayStages,
} from "~/server/db/tables/health";

import type { DateRange } from "../review";
import type { AttendedSet, Visit } from "./attendance";

export type Viewer = { db: Database; party: LedgerPartyId; user: UserId };
type Dated = { day: string };
type Named = Dated & { id: string; label: string };
export type ExpenseShare = Named & {
  cents: number | null;
  category: string | null;
  categoryName: string | null;
  project: string | null;
  projectName: string | null;
};
export type Expense = Named & {
  cents: number | null;
  shares: Omit<ExpenseShare, keyof Named>[];
  product: string | null;
  productName: string | null;
  order: string | null;
  vendor: string | null;
  personalOrder: boolean;
  quantity: number | null;
  offset: boolean;
  bookingKind: string | null;
  sale: boolean;
  principal: boolean;
};

export type Order = Named & {
  vendor: string;
  vendorName: string;
};
export type Meal = Named & {
  recipe: string | null;
  recipeName: string | null;
  kind: string;
};
export type Garden = Named & {
  kind: "sowed" | "transplanted" | "harvest";
  crop: string | null;
};
export type ProjectActivity = Named & {
  kind: "started" | "finished" | "task";
  project: string;
  projectName: string;
};
export type Run = Dated & { id: string; status: string; purpose: string };

const healthTypes = {
  walking: "HKQuantityTypeIdentifierStepCount",
  exercise: "HKQuantityTypeIdentifierAppleExerciseTime",
  energy: "HKQuantityTypeIdentifierActiveEnergyBurned",
  sleep: "HKCategoryTypeIdentifierSleepAnalysis",
};
export { healthTypes };

function scoping({ party, user }: Viewer) {
  const { ctes, visiblePurchase } = catalogEvidence(party);
  const expenseVisible = (row: SQL) => sql`
    ${visiblePurchase.expense(sql`${row}."purchaseId"`, sql`${row}."bookingTransactionCode"`)}
    AND (${row}."offsetsExpenseId" IS NULL OR EXISTS (
      SELECT FROM "Expense" original WHERE original.id = ${row}."offsetsExpenseId"
        AND ${notDeleted("original")} AND ${visiblePurchase.expense(sql`original."purchaseId"`, sql`original."bookingTransactionCode"`)}
    ))`;
  const visitOwner = (outing: SQL) => sql`EXISTS (
    SELECT FROM "OutingAttendance" a WHERE a."outingId" = ${outing}
      AND ${notDeleted("a")} AND a."ledgerPartyId" = ${party}
  )`;
  return {
    ctes: sql.join(
      ctes.map(
        ({ name, sql: body }) =>
          sql`${sql.identifier(name)} AS MATERIALIZED (${body})`,
      ),
      sql`, `,
    ),
    orders: sql`FROM "Purchase" p
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      WHERE ${notDeleted("p")} AND ${visiblePurchase.includes(sql`p.id`)}
        AND p."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}
        AND (p."purchaserOverrideId" = ${party}
          OR (p."purchaserOverrideId" IS NULL AND (
            EXISTS (SELECT FROM "VendorAccount" own_account WHERE own_account.id = p."vendorAccountId"
              AND ${notDeleted("own_account")} AND own_account."ledgerPartyId" = ${party})
            OR EXISTS (SELECT FROM "Run" own_run WHERE own_run.id = p."runId" AND ${notDeleted("own_run")}
              AND ${workRunVisibleTo(sql`own_run`, user)})
            OR (SELECT by_purchase FROM work_accepted_order_owners)->p.id::text @> jsonb_build_array(${party}::text)
          )))`,
    expenseVisible,
    expenses: sql`${notDeleted("e")} AND ${sql.raw(actualExpenseSql("e"))} AND ${expenseVisible(sql`e`)}`,
    sets: sql`FROM "OutingSetAttendance" a JOIN "OutingSet" s ON s.id = a."outingSetId" AND ${notDeleted("s")}
      JOIN "Outing" o ON o.id = s."outingId" AND ${notDeleted("o")}`,
    setOwner: sql`${notDeleted("a")} AND a."ledgerPartyId" = ${party}`,
    visitOwner,
    runs: sql`${notDeleted("r")} AND r.trigger IN (${runTrigger.enum.scheduled}, ${runTrigger.enum.discovery}) AND r."parentRunId" IS NULL
      AND ${workRunVisibleTo(sql`r`, user)}`,
  };
}

const runDay = householdDaySql(sql`r."startedAt"`);

const loggedPortion = sql`(portion."intakeIntent" = ${mealIntakeIntent.enum.logged} OR (portion."intakeIntent" IS NULL AND portion."confirmedAt" IS NOT NULL))`;
const loggedFood = sql`(food."intakeIntent" = ${mealIntakeIntent.enum.logged} OR food."intakeIntent" IS NULL)`;
const loggedMeal = sql`(
  EXISTS (SELECT FROM "MealRecipe" prepared WHERE prepared."mealId" = m.id AND ${notDeleted("prepared")}
    AND (prepared."closedAt" IS NOT NULL OR prepared."actualYieldGrams" IS NOT NULL OR EXISTS
      (SELECT FROM "MealRecipePortion" portion WHERE portion."mealRecipeId" = prepared.id AND ${notDeleted("portion")} AND ${loggedPortion})))
  OR EXISTS (SELECT FROM "MealFoodEntry" food WHERE food."mealId" = m.id AND ${notDeleted("food")} AND ${loggedFood})
)`;

export async function recordedYears(viewer: Viewer, today: string) {
  const { ctes, orders, expenses, sets, setOwner, visitOwner, runs } =
    scoping(viewer);
  const healthDay = householdDaySql(sql`reading."start"`);
  const quantities = sql`(${healthTypes.walking}, ${healthTypes.exercise}, ${healthTypes.energy})`;
  const wakeDay = (instant: SQL) =>
    sql`((${instant} AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE}) + interval '6 hours')::date`;
  const result = await repositoryQueries(viewer.db).execute<{
    year: number;
  }>(sql`
    WITH ${ctes}, dates(day) AS (
      SELECT p.date ${orders}
      UNION ALL SELECT e.date FROM "Expense" e WHERE ${expenses} AND e."costMinor" IS NOT NULL
      UNION ALL SELECT s.date::date ${sets} WHERE ${setOwner}
      UNION ALL SELECT o."startDate" FROM "Outing" o WHERE ${notDeleted("o")} AND ${visitOwner(sql`o.id`)}
      UNION ALL SELECT m.date FROM "Meal" m WHERE ${notDeleted("m")} AND ${loggedMeal}
      UNION ALL SELECT p."sowedOn" FROM "Planting" p WHERE ${notDeleted("p")}
      UNION ALL SELECT p."transplantedOn" FROM "Planting" p WHERE ${notDeleted("p")}
      UNION ALL SELECT g."observedOn" FROM "GardenEntry" g WHERE ${notDeleted("g")} AND g.kind = ${gardenEntryKind.enum.harvest}
      UNION ALL SELECT t."completedOn" FROM "Task" t JOIN "Project" p ON p.id = t."projectId" AND ${notDeleted("p")} WHERE ${notDeleted("t")}
      UNION ALL SELECT p."startDate" FROM "Project" p WHERE ${notDeleted("p")} AND p.status IN (${projectStatusSchema.enum.in_progress}, ${projectStatusSchema.enum.done})
      UNION ALL SELECT p."endDate" FROM "Project" p WHERE ${notDeleted("p")} AND p.status = ${projectStatusSchema.enum.done}
      UNION ALL SELECT ${runDay} FROM "Run" r WHERE ${runs}
      UNION ALL SELECT daily.date::date FROM "HealthStream" stream
        JOIN "HealthDay" daily ON daily."streamId" = stream.id
        WHERE stream."memberId" = ${viewer.party} AND stream.type IN ${quantities}
          AND stream."daysRolledUp" AND stream."rollupVersion" >= ${CURRENT_HEALTH_ROLLUP_VERSION}
          AND jsonb_array_length(coalesce(daily.stages->'bySourceUnit', '[]'::jsonb)) > 0
      UNION ALL SELECT ${healthDay} FROM "HealthStream" stream
        JOIN "HealthReading" reading ON reading."streamId" = stream.id
        WHERE stream."memberId" = ${viewer.party} AND stream.type IN ${quantities}
          AND NOT (stream."daysRolledUp" AND stream."rollupVersion" >= ${CURRENT_HEALTH_ROLLUP_VERSION})
          AND reading.value IS NOT NULL
      UNION ALL SELECT daily.date::date FROM "HealthStream" stream
        JOIN "HealthDay" daily ON daily."streamId" = stream.id
        WHERE stream."memberId" = ${viewer.party} AND stream.type = ${healthTypes.sleep}
          AND stream."daysRolledUp" AND stream."rollupVersion" >= ${CURRENT_HEALTH_ROLLUP_VERSION}
          AND jsonb_array_length(coalesce(daily.stages->'sleep'->'asleepIntervals', '[]'::jsonb)) > 0
      UNION ALL SELECT boundaries.day FROM "HealthStream" stream
        JOIN "HealthReading" reading ON reading."streamId" = stream.id
        CROSS JOIN LATERAL (VALUES (${wakeDay(sql`reading.start`)}),
          (${wakeDay(sql`(reading."end" - interval '1 microsecond')`)})) boundaries(day)
        WHERE stream."memberId" = ${viewer.party} AND stream.type = ${healthTypes.sleep}
          AND NOT (stream."daysRolledUp" AND stream."rollupVersion" >= ${CURRENT_HEALTH_ROLLUP_VERSION})
          AND reading."end" > reading."start"
          AND reading.label IN (${sql.join(
            ASLEEP_STAGE_KEYS.map((stage) => sql`${stage}`),
            sql`, `,
          )})
    )
    SELECT DISTINCT extract(year FROM day)::int AS year FROM dates WHERE day <= ${today}::date
  `);
  return result.rows.map(({ year }) => year);
}

const between = (column: SQL, { from, to }: DateRange) =>
  sql`${column} BETWEEN ${from} AND ${to}`;

export async function readAttendance(viewer: Viewer, range: DateRange) {
  const { sets, setOwner, visitOwner } = scoping(viewer);
  const db = repositoryQueries(viewer.db);
  const visits = await db.execute<Visit>(sql`
    SELECT event.shortcode AS id, event.name, event.kind, event."startDate"::text AS start, event."endDate"::text AS end,
      v.shortcode AS venue, v.name AS "venueName",
      CASE WHEN nullif(v.city, '') IS NOT NULL THEN concat_ws(', ', v.city, v.region, v.country) END AS city,
      ${visitOwner(sql`event.id`)} AS attended
    FROM "Outing" event
    LEFT JOIN "Place" v ON v.id = event."placeId" AND ${notDeleted("v")}
    WHERE ${notDeleted("event")} AND (
      (${visitOwner(sql`event.id`)} AND ${between(sql`event."startDate"`, range)})
      OR EXISTS (SELECT ${sets} WHERE ${setOwner} AND s."outingId" = event.id AND ${between(sql`s.date`, range)})
    )
  `);
  const performances = await db.execute<AttendedSet>(sql`
    SELECT o.shortcode AS visit, s.id, s.date AS day,
      coalesce(lineup.names, nullif(s."placeholderLabel", ''), o.name) AS label,
      v.shortcode AS venue, v.name AS "venueName",
      CASE WHEN nullif(v.city, '') IS NOT NULL THEN concat_ws(', ', v.city, v.region, v.country) END AS city,
      a.rating::float8 AS rating
    ${sets}
    LEFT JOIN "Place" v ON v.id = coalesce(s."placeOverrideId", o."placeId") AND ${notDeleted("v")}
    LEFT JOIN LATERAL (
      SELECT string_agg(artist.name, ' / ' ORDER BY credit.position, artist.name) AS names
      FROM "OutingSetArtist" credit JOIN "Artist" artist ON artist.id = credit."artistId" AND ${notDeleted("artist")}
      WHERE credit."outingSetId" = s.id AND ${notDeleted("credit")}
    ) lineup ON true
    WHERE ${setOwner} AND ${between(sql`s.date`, range)}
  `);
  return { visits: visits.rows, sets: performances.rows };
}

export async function readMoney(viewer: Viewer, range: DateRange) {
  const { ctes, orders, expenses, expenseVisible } = scoping(viewer);
  const db = repositoryQueries(viewer.db);
  const orderRows = await db.execute<Order>(sql`
    WITH ${ctes}
    SELECT p.shortcode AS id, p.date::text AS day,
      coalesce(nullif(p."displayLabel", ''), v.name) AS label, v.shortcode AS vendor, v.name AS "vendorName"
    ${orders} AND ${between(sql`p.date`, range)}
  `);
  // The allocator weighs live siblings. Withhold dimensions if any sibling is
  // outside this viewer's scope, but keep the visible expense in the ledger sum.
  const ledger = await db.execute<Expense>(sql`
    WITH ${ctes}, personal_orders AS MATERIALIZED (SELECT p.id ${orders}), scoped AS MATERIALIZED (
      SELECT e.* FROM "Expense" e WHERE ${expenses} AND ${between(sql`e.date`, range)}
    ), allocatable AS MATERIALIZED (
      -- Keep visibility as a scalar check so the row estimate grows with the
      -- ledger. An anti-join can estimate one row and repeat Purchase lookups.
      SELECT e.id FROM scoped e WHERE (
        SELECT true FROM "Expense" sibling WHERE sibling."purchaseId" = e."purchaseId"
          AND ${notDeleted("sibling")} AND NOT (${expenseVisible(sql`sibling`)})
        LIMIT 1
      ) IS NOT TRUE
    ), attributed AS (
      SELECT a."expenseId", jsonb_agg(jsonb_build_object(
        'cents', a."attributedCents"::float8, 'category', a."spendingCategoryShortcode",
        'categoryName', a."spendingCategoryName", 'project', a."projectShortcode", 'projectName', a."projectName"
      )) AS shares
      FROM (${expenseJointAllocationSql(
        { select: sql`SELECT id FROM allocatable` },
        undefined,
        {
          productCategories: false,
          trades: false,
          principals: false,
        },
      )}) a GROUP BY a."expenseId"
    )
    SELECT e.shortcode AS id, e.date::text AS day, e.name AS label, e."costMinor"::float8 AS cents,
      coalesce(attributed.shares, jsonb_build_array(jsonb_build_object(
        'cents', e."costMinor"::float8, 'category', NULL, 'categoryName', NULL, 'project', NULL, 'projectName', NULL
      ))) AS shares,
      product.shortcode AS product, product.name AS "productName",
      p.shortcode AS "order", merchant.shortcode AS vendor, EXISTS (SELECT FROM personal_orders own WHERE own.id = p.id) AS "personalOrder", (${sql.raw(expenseSignedPackCountSql("e"))})::float8 AS quantity, e."offsetsExpenseId" IS NOT NULL AS offset,
      booking.kind AS "bookingKind", coalesce(sale.hit, false) AS sale,
      e."lineKind" = ${expenseLineKindSchema.enum.principal} AND e."lineBasis" = ${expenseLineBasisSchema.enum.item_line} AS principal
    FROM scoped e
    LEFT JOIN attributed ON attributed."expenseId" = e.id
    LEFT JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "FinancialTransaction" booking ON booking.shortcode = e."bookingTransactionCode" AND ${notDeleted("booking")}
    LEFT JOIN "Vendor" merchant ON merchant.id = coalesce(p."vendorId", booking."merchantVendorId") AND ${notDeleted("merchant")}
    LEFT JOIN "Product" product ON product.id = e."productId" AND ${notDeleted("product")}
    LEFT JOIN LATERAL (
      SELECT true AS hit FROM (${salePrincipalLinesSql(sql`e."purchaseId"`)}) eligible
      WHERE eligible.id = e.id AND e.id IN (SELECT id FROM allocatable) LIMIT 1
    ) sale ON e."costMinor" < 0 AND e."purchaseId" IS NOT NULL
  `);
  return { orders: orderRows.rows, expenses: ledger.rows };
}

export async function readHousehold(viewer: Viewer, range: DateRange) {
  const db = repositoryQueries(viewer.db);
  const meals = await db.execute<Meal>(sql`
    SELECT m.shortcode AS id, m.date::text AS day, coalesce(nullif(m.name, ''), initcap(m."mealType"), 'Meal') AS label,
      m."mealKind" AS kind, recipe.shortcode AS recipe, recipe.name AS "recipeName"
    FROM "Meal" m
    LEFT JOIN "MealRecipe" prep ON prep."mealId" = m.id AND ${notDeleted("prep")}
      AND (prep."closedAt" IS NOT NULL OR prep."actualYieldGrams" IS NOT NULL OR EXISTS
        (SELECT FROM "MealRecipePortion" portion WHERE portion."mealRecipeId" = prep.id AND ${notDeleted("portion")} AND ${loggedPortion}))
    LEFT JOIN "Recipe" recipe ON recipe.id = prep."recipeId" AND ${notDeleted("recipe")}
    WHERE ${notDeleted("m")} AND ${between(sql`m.date`, range)} AND ${loggedMeal}
  `);
  const garden = await db.execute<Garden>(sql`
    SELECT p.shortcode AS id, d.day::text AS day, plant.name AS label, plant.shortcode AS crop, d.kind
    FROM "Planting" p JOIN "Plant" plant ON plant.id = p."plantId" AND ${notDeleted("plant")}
    CROSS JOIN LATERAL (VALUES (p."sowedOn", 'sowed'), (p."transplantedOn", 'transplanted')) d(day, kind)
    WHERE ${notDeleted("p")} AND ${between(sql`d.day`, range)}
    UNION ALL
    SELECT g.shortcode AS id, g."observedOn"::text AS day, coalesce(l.name, 'Harvest') AS label, NULL AS crop, ${gardenEntryKind.enum.harvest} AS kind
    FROM "GardenEntry" g LEFT JOIN "Location" l ON l.id = g."locationId" AND ${notDeleted("l")}
    WHERE ${notDeleted("g")} AND g.kind = ${gardenEntryKind.enum.harvest} AND ${between(sql`g."observedOn"`, range)}
  `);
  const projects = await db.execute<ProjectActivity>(sql`
    SELECT p.shortcode AS id, d.day::text AS day, p.name AS label, p.shortcode AS project, p.name AS "projectName", d.kind
    FROM "Project" p CROSS JOIN LATERAL (VALUES
      (CASE WHEN p.status IN (${projectStatusSchema.enum.in_progress}, ${projectStatusSchema.enum.done}) THEN p."startDate" END, ${"started" as const}::text),
      (CASE WHEN p.status = ${projectStatusSchema.enum.done} THEN p."endDate" END, ${"finished" as const}::text)
    ) d(day, kind)
    WHERE ${notDeleted("p")} AND ${between(sql`d.day`, range)}
    UNION ALL
    SELECT t.shortcode AS id, t."completedOn"::text AS day, t.name AS label, p.shortcode AS project, p.name AS "projectName", ${"task" as const}::text
    FROM "Task" t JOIN "Project" p ON p.id = t."projectId" AND ${notDeleted("p")}
    WHERE ${notDeleted("t")} AND ${between(sql`t."completedOn"`, range)}
  `);
  return { meals: meals.rows, garden: garden.rows, projects: projects.rows };
}

export async function readRuns(viewer: Viewer, range: DateRange) {
  const { runs } = scoping(viewer);
  const result = await repositoryQueries(viewer.db).execute<Run>(sql`
    SELECT r.shortcode AS id, ${runDay}::text AS day, r.purpose, r.status
    FROM "Run" r WHERE ${runs} AND ${between(runDay, range)}
  `);
  return result.rows;
}

export async function readSleepSamples(
  viewer: Viewer,
  { from, to }: DateRange,
) {
  const db = repositoryQueries(viewer.db);
  const { rows: streamRows } = await db.execute<{
    id: number;
    daysRolledUp: boolean;
    rollupVersion: number;
  }>(sql`
    SELECT id, "daysRolledUp", "rollupVersion"
    FROM "HealthStream"
    WHERE "memberId" = ${viewer.party} AND type = ${healthTypes.sleep}
    LIMIT 1
  `);
  const sleepStream = streamRows[0];
  if (!sleepStream) return [];

  if (
    sleepStream.daysRolledUp &&
    Number(sleepStream.rollupVersion) >= CURRENT_HEALTH_ROLLUP_VERSION
  ) {
    const { rows: dayRows } = await db.execute<{
      stages: HealthDayStages | null;
    }>(sql`
      SELECT stages
      FROM "HealthDay"
      WHERE "streamId" = ${sleepStream.id}
        AND date BETWEEN ${from} AND ${to}
      ORDER BY date ASC
    `);
    return dayRows.flatMap((row) =>
      (row.stages?.sleep?.asleepIntervals ?? []).map((iv) => ({
        start: new Date(iv.start),
        end: new Date(iv.end),
        label: "asleepUnspecified",
      })),
    );
  }

  const start = householdDateTime(shiftPlainDate(from, -2)).toISOString();
  const end = householdDateTime(shiftPlainDate(to, 2)).toISOString();
  const { rows } = await db.execute<{
    start: Date;
    end: Date;
    label: string;
  }>(sql`
    SELECT reading.start, reading."end", reading.label
    FROM "HealthReading" reading
    WHERE reading."streamId" = ${sleepStream.id}
      AND reading.label IS NOT NULL AND reading.start IS NOT NULL AND reading."end" IS NOT NULL
      AND reading.start <= reading."end"
      AND tsrange(reading.start, reading."end", '[]') && tsrange((${start}::timestamptz AT TIME ZONE 'UTC'), (${end}::timestamptz AT TIME ZONE 'UTC'), '[)')
  `);
  // Raw query timestamps may be parsed as strings by the database driver.
  return rows.map((row) => ({
    ...row,
    start: new Date(row.start),
    end: new Date(row.end),
  }));
}
