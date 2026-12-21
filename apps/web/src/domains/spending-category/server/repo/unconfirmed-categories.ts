import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { answerProducer } from "@cubby/schemas/field-provenance";
import type {
  ExpenseId,
  SpendingCategoryShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  categorySuggestionSource,
  SUGGESTED_REVIEW_LIMIT,
  UNCONFIRMED_PAGE_SIZE,
  unconfirmedExpensesInput,
  unconfirmedExpensesOut,
  unconfirmedSellersInput,
  unconfirmedSellersOut,
} from "@cubby/schemas/spending-classification-review";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { unconfirmedExpenseCategoriesSql } from "~/domains/expense/server/repo/expense-category-resolution";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { constraintViolation } from "~/server/errors/app-error";

const booked = sql.raw(actualExpenseSql("e"));
const soldBy = (vendorIds: readonly VendorShortcode[]) =>
  sql`v.id IN (SELECT COALESCE("mergedIntoId", id) FROM "Entity" WHERE shortcode = ANY(${textArrayParam(vendorIds)}))`;
const largestFirst = sql`abs(line."costMinor") DESC NULLS LAST, line.date DESC NULLS LAST, line.id`;
const sourceSql = sql`CASE WHEN line."suggestionProducer" = ${sqlEnumConstant(answerProducer, answerProducer.enum.source)}
    THEN ${sqlEnumConstant(categorySuggestionSource, categorySuggestionSource.enum.history)}
    ELSE ${sqlEnumConstant(categorySuggestionSource, categorySuggestionSource.enum.model)} END`;

/** Joins the surviving seller of `e` as `v`. */
const sellerJoinSql = sql`LEFT JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "Vendor" v ON v.id = (SELECT COALESCE("mergedIntoId", id) FROM "Entity" WHERE id = p."vendorId")
      AND ${notDeleted("v")}`;

/**
 * CTEs ending in `line`: the unconfirmed principal lines `where` selects, with
 * their surviving seller and saved suggestion. Materialized, because a planner
 * without statistics otherwise resolves every category again for each line.
 * `line` rereads Expense by key: joining the two CTEs would compare every pair.
 */
const unconfirmedLinesSql = (where: SQL): SQL => sql`candidate AS MATERIALIZED (
    SELECT e.id, e."lineKind", e."productId", e."purchaseId", e."spendingCategoryId"
    FROM "Expense" e ${sellerJoinSql}
    LEFT JOIN "SpendingCategory" chosen_by_person
      ON chosen_by_person.id = e."spendingCategoryId" AND ${notDeleted("chosen_by_person")}
    WHERE ${notDeleted("e")} AND chosen_by_person.id IS NULL
      AND e."lineKind" = ${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.principal)}
      AND ${where}
  ), unconfirmed AS MATERIALIZED (
    ${unconfirmedExpenseCategoriesSql(sql`candidate`)}
  ), line AS MATERIALIZED (
    SELECT e.id, e.shortcode, e.name, e.date, e."costMinor", v.id AS "vendorId",
      unconfirmed."suggestedCategoryId", unconfirmed."suggestionProducer", unconfirmed."suggestionConfidence"
    FROM unconfirmed JOIN "Expense" e ON e.id = unconfirmed."expenseId" ${sellerJoinSql}
  )`;

/**
 * `seller`: one row per seller in `line`, its suggestions most common first.
 * `agreed`: the sellers whose suggestions all name one category. Lines with no
 * seller share nothing, so they are only ever reviewed singly.
 */
const sellersSql = sql`by_category AS (
    SELECT "vendorId", "suggestedCategoryId", count(*)::int AS "expenseCount",
      COALESCE(sum(abs("costMinor")), 0) AS minor
    FROM line GROUP BY "vendorId", "suggestedCategoryId"
  ), seller AS (
    SELECT g."vendorId", sum(g."expenseCount")::int AS "expenseCount", sum(g.minor) AS minor,
      COALESCE(sum(g."expenseCount") FILTER (WHERE c.id IS NULL), 0)::int AS "unsuggestedCount",
      COALESCE(jsonb_agg(jsonb_build_object(
        'spendingCategoryId', c.shortcode, 'name', c.name, 'expenseCount', g."expenseCount")
        ORDER BY g."expenseCount" DESC, c.shortcode) FILTER (WHERE c.id IS NOT NULL), '[]'::jsonb) AS suggestions
    FROM by_category g LEFT JOIN "SpendingCategory" c ON c.id = g."suggestedCategoryId"
    GROUP BY g."vendorId"
  ), agreed AS (
    SELECT line."vendorId", jsonb_build_object(
      'spendingCategoryId', min(c.shortcode),
      'expenseIds', jsonb_agg(line.shortcode ORDER BY line.position) FILTER (WHERE line.position <= ${SUGGESTED_REVIEW_LIMIT}),
      'sources', jsonb_agg(DISTINCT line.source),
      'probability', CASE WHEN count(*) = count(line."suggestionConfidence") THEN min(line."suggestionConfidence") END,
      'onlyExpense', CASE WHEN count(*) = 1 THEN
        jsonb_build_object('id', min(line.shortcode), 'name', min(line.name), 'date', min(line.date)) END) AS "acceptAll"
    FROM (
      SELECT line.*, ${sourceSql} AS source,
        row_number() OVER (PARTITION BY line."vendorId" ORDER BY ${largestFirst}) AS position
      FROM line WHERE line."vendorId" IS NOT NULL AND line."suggestedCategoryId" IS NOT NULL
    ) line JOIN "SpendingCategory" c ON c.id = line."suggestedCategoryId"
    GROUP BY line."vendorId" HAVING count(DISTINCT line."suggestedCategoryId") = 1
  )`;
const sellerJsonSql = sql`jsonb_build_object(
    'vendor', CASE WHEN v.id IS NOT NULL THEN jsonb_build_object('id', v.shortcode, 'name', v.name) END,
    'expenseCount', seller."expenseCount", 'amount', seller.minor / 100.0,
    'unsuggestedCount', seller."unsuggestedCount", 'suggestions', seller.suggestions, 'acceptAll', agreed."acceptAll")`;
const sellerDetailsSql = sql`LEFT JOIN "Vendor" v ON v.id = seller."vendorId"
    LEFT JOIN agreed ON agreed."vendorId" = seller."vendorId"`;

export const unconfirmedSellersSql = (offset: number): SQL => sql`
  WITH ${unconfirmedLinesSql(booked)}, ${sellersSql}, page AS (
    SELECT * FROM seller ORDER BY minor DESC, "expenseCount" DESC, "vendorId"
    LIMIT ${UNCONFIRMED_PAGE_SIZE} OFFSET ${offset}
  )
  SELECT (SELECT count(*)::int FROM seller) AS "sellerCount",
    (SELECT count(*)::int FROM line) AS "expenseCount",
    (SELECT COALESCE(jsonb_agg(${sellerJsonSql}
      ORDER BY seller.minor DESC, seller."expenseCount" DESC, seller."vendorId"), '[]'::jsonb)
      FROM page seller ${sellerDetailsSql}) AS sellers`;

export const unconfirmedExpensesSql = (
  vendorId: VendorShortcode | null,
  offset: number,
): SQL => sql`
  WITH ${unconfirmedLinesSql(sql`${booked} AND ${vendorId === null ? sql`v.id IS NULL` : soldBy([vendorId])}`)}, ${sellersSql}, page AS (
    SELECT * FROM line ORDER BY ${largestFirst} LIMIT ${UNCONFIRMED_PAGE_SIZE} OFFSET ${offset}
  )
  SELECT (SELECT ${sellerJsonSql} FROM seller ${sellerDetailsSql}) AS seller,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', line.shortcode, 'name', line.name, 'date', line.date, 'amount', line."costMinor" / 100.0,
        'suggestion', CASE WHEN c.id IS NOT NULL THEN jsonb_build_object(
          'spendingCategoryId', c.shortcode, 'name', c.name,
          'source', ${sourceSql},
          'probability', line."suggestionConfidence") END) ORDER BY ${largestFirst}), '[]'::jsonb)
      FROM page line LEFT JOIN "SpendingCategory" c ON c.id = line."suggestedCategoryId") AS expenses`;

export async function unconfirmedSellers(
  db: Database,
  raw: z.input<typeof unconfirmedSellersInput>,
) {
  const { offset } = unconfirmedSellersInput.parse(raw);
  const [row] = await unwrapDb(db).execute(
    unconfirmedSellersSql(offset),
    "objects",
  );
  return unconfirmedSellersOut.parse(row);
}

export async function unconfirmedExpenses(
  db: Database,
  raw: z.input<typeof unconfirmedExpensesInput>,
) {
  const { vendorId, offset } = unconfirmedExpensesInput.parse(raw);
  const [row] = await unwrapDb(db).execute(
    unconfirmedExpensesSql(vendorId, offset),
    "objects",
  );
  return unconfirmedExpensesOut.parse(row);
}

const shownRow = z.object({
  id: z.string(),
  sellerId: z.string().nullable(),
  seller: z.string().nullable(),
  category: z.string().nullable(),
});

/**
 * Refuse to save a line that someone confirmed, or whose suggestion is no
 * longer the one shown, and refuse a whole batch when any of its sellers'
 * suggestions no longer agree. Review runs this at preview and again under the
 * money lock at apply.
 */
export async function assertSuggestionsUnchanged(
  db: Database,
  decided: readonly {
    id: ExpenseId;
    shown: SpendingCategoryShortcode | null;
  }[],
  acceptAllFrom: readonly VendorShortcode[] | undefined,
) {
  if (!decided.length) return;
  const rows = z.array(shownRow).parse(
    await unwrapDb(db).execute(
      sql`WITH ${unconfirmedLinesSql(
        acceptAllFrom
          ? sql`${booked} AND ${soldBy(acceptAllFrom)}`
          : sql`e.id = ANY(${uuidArrayParam(decided.map((row) => row.id))})`,
      )} SELECT line.id, line."vendorId" AS "sellerId", v.name AS seller, c.shortcode AS category
        FROM line LEFT JOIN "Vendor" v ON v.id = line."vendorId"
        LEFT JOIN "SpendingCategory" c ON c.id = line."suggestedCategoryId"`,
      "objects",
    ),
  );
  if (acceptAllFrom) {
    const agreed = new Map<string | null, string>();
    for (const { sellerId, seller, category } of rows) {
      if (category === null) continue;
      if ((agreed.get(sellerId) ?? category) !== category)
        constraintViolation(
          `${seller} now has more than one suggested category. Nothing was saved. Review its expenses one at a time.`,
        );
      agreed.set(sellerId, category);
    }
  }
  const current = new Map(rows.map((row) => [row.id, row.category]));
  if (
    decided.some(
      ({ id, shown }) =>
        current.get(id) !== shown || (acceptAllFrom && shown === null),
    )
  )
    constraintViolation(
      "An expense was confirmed or its suggested category changed since you saw it. Nothing was saved. Check the updated list.",
    );
}
