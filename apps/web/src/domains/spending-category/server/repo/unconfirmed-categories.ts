import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { answerProducer } from "@cubby/schemas/field-provenance";
import type {
  ExpenseId,
  SpendingCategoryShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import { contributionRole } from "@cubby/schemas/ledger-party";
import {
  categorySuggestionSource,
  SUGGESTED_REVIEW_LIMIT,
  SURE_SUGGESTION_PROBABILITY,
  UNCONFIRMED_PAGE_SIZE,
  unconfirmedExpensesInput,
  unconfirmedExpensesOut,
  unconfirmedSellersInput,
  unconfirmedSellersOut,
} from "@cubby/schemas/spending-classification-review";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { unconfirmedExpenseCategoriesSql } from "~/domains/expense/server/repo/expense-category-resolution";
import { savedCategorySuggestionsSql } from "~/domains/expense/server/repo/expense-category-suggestion-sql";
import {
  effectiveExpenseOutingSql,
  effectiveExpenseProjectSql,
} from "~/domains/expense/server/repo/expense-inheritance";
import {
  isStoredValueP2pAccount,
  parseP2pDescriptor,
  isPaymentAppVendorName,
} from "~/domains/financial-transaction/server/policy/p2p-stored-value";
import { purchaseRowSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import { purchasePurchasersSql } from "~/domains/purchase/server/repo/purchase-purchaser";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { constraintViolation } from "~/server/errors/app-error";

const booked = sql.raw(actualExpenseSql("e"));
const principal = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);
const soldBy = (vendorIds: readonly VendorShortcode[]) =>
  sql`v.id IN (SELECT COALESCE("mergedIntoId", id) FROM "Entity" WHERE shortcode = ANY(${textArrayParam(vendorIds)}))`;
const largestFirst = sql`abs(line."costMinor") DESC NULLS LAST, line.date DESC NULLS LAST, line.id`;
const sureSql = sql`COALESCE(line."suggestionConfidence" >= ${SURE_SUGGESTION_PROBABILITY}, false)`;
/** The guesses worth confirming come first, so they never wait on a later page. */
const sureFirst = sql`${sureSql} DESC, ${largestFirst}`;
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
      AND e."lineKind" = ${principal}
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
      count(*) FILTER (WHERE ${sureSql})::int AS sure,
      COALESCE(sum(abs("costMinor")), 0) AS minor,
      COALESCE(sum("costMinor") FILTER (WHERE "costMinor" > 0), 0) AS spent
    FROM line GROUP BY "vendorId", "suggestedCategoryId"
  ), seller AS (
    SELECT g."vendorId", sum(g."expenseCount")::int AS "expenseCount", sum(g.minor) AS minor, sum(g.spent) AS spent, sum(g.sure)::int AS "sureCount",
      COALESCE(sum(g."expenseCount") FILTER (WHERE c.id IS NULL), 0)::int AS "unsuggestedCount",
      COALESCE(jsonb_agg(jsonb_build_object(
        'spendingCategoryId', c.shortcode, 'name', c.name, 'emoji', c.emoji, 'expenseCount', g."expenseCount")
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
    'expenseCount', seller."expenseCount", 'spent', seller.spent / 100.0, 'back', (seller.minor - seller.spent) / 100.0,
    'unsuggestedCount', seller."unsuggestedCount", 'sureCount', seller."sureCount", 'suggestions', seller.suggestions, 'acceptAll', agreed."acceptAll")`;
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

/** The bank transaction and balance `e` was booked from, read by key. */
const transactionSql = sql`SELECT t.merchant, t."rawDescription" AS description,
      t."sourceCategory" AS category, t.notes,
      jsonb_build_object('id', account.shortcode, 'name', account.name) AS account,
      account.identity->>'kind' AS "accountKind",
      jsonb_build_array(account.name, provider.name) || COALESCE(
        (SELECT jsonb_agg(alias->'alias') FROM jsonb_array_elements(account."sourceAliases") alias), '[]'::jsonb) AS "accountNames"
    FROM "FinancialTransaction" t
    JOIN "FinancialAccount" account ON account.id = t."accountId"
    LEFT JOIN "Vendor" provider ON provider.id = account."providerVendorId"
    WHERE t.shortcode = e."bookingTransactionCode" AND ${notDeleted("t")}`;

/** The effective buyer of each order on the page. */
const purchasersSql = sql`SELECT buyer.id, party.shortcode, party.name
    FROM (${purchasePurchasersSql(sql`${purchaseRowSql(sql`p`)} FROM "Purchase" p
      WHERE p.id IN (SELECT e."purchaseId" FROM page JOIN "Expense" e ON e.id = page.id)`)}) buyer
    JOIN "LedgerParty" party ON party.shortcode = buyer.value AND ${notDeleted("party")}`;

/** Who `line` was for, from its materialized shares. */
const beneficiariesSql = sql`SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'party', CASE WHEN party.id IS NOT NULL THEN jsonb_build_object('id', party.shortcode, 'name', party.name) END,
      'basis', share.basis) ORDER BY share.weight DESC, share."allocationKey"), '[]'::jsonb)
    FROM "ExpenseContribution" share
    LEFT JOIN "LedgerParty" party ON party.id = share."ledgerPartyId" AND ${notDeleted("party")}
    WHERE share."expenseId" = line.id
      AND share.role = ${sqlEnumConstant(contributionRole, contributionRole.enum.beneficiary)}`;

/** Every charge at the page's one seller, read once for all its refunds. */
const sellerChargesSql = sql`SELECT charge.id, charge.shortcode, charge.name, charge.date, charge."costMinor"
    FROM "Purchase" bought JOIN "Expense" charge ON charge."purchaseId" = bought.id
    WHERE EXISTS (SELECT 1 FROM page WHERE page."costMinor" < 0)
      AND bought."vendorId" = ANY(ARRAY(
        SELECT identity.id FROM "Entity" identity JOIN (SELECT "vendorId" FROM page LIMIT 1) seller
          ON seller."vendorId" IN (identity.id, identity."mergedIntoId")))
      AND charge."costMinor" > 0 AND charge."lineKind" = ${principal} AND ${sql.raw(actualExpenseSql("charge"))}
      AND ${notDeleted("bought")} AND ${notDeleted("charge")}`;

/** Candidate from this seller on or before the refund date. Dates do not
 * establish ordering within the same day. */
const possibleOriginSql = sql`SELECT charge.shortcode AS id, charge.name, charge.date,
      charge."costMinor" / 100.0 AS amount
    FROM charge
    WHERE line."costMinor" < 0 AND charge."costMinor" >= -line."costMinor" AND charge.date <= line.date
    ORDER BY charge.date DESC, charge."costMinor", charge.id LIMIT 1`;

export const unconfirmedExpensesSql = (
  vendorId: VendorShortcode | null,
  offset: number,
): SQL => sql`
  WITH ${unconfirmedLinesSql(sql`${booked} AND ${vendorId === null ? sql`v.id IS NULL` : soldBy([vendorId])}`)}, ${sellersSql}, page AS (
    SELECT * FROM line ORDER BY ${sureFirst} LIMIT ${UNCONFIRMED_PAGE_SIZE} OFFSET ${offset}
  ), answered AS MATERIALIZED (
    ${savedCategorySuggestionsSql(sql`SELECT id AS "expenseId" FROM page`, { runnerUp: true })}
  ), purchaser AS MATERIALIZED (
    ${purchasersSql}
  ), charge AS MATERIALIZED (
    ${sellerChargesSql}
  )
  SELECT (SELECT ${sellerJsonSql} FROM seller ${sellerDetailsSql}) AS seller,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', line.shortcode, 'name', line.name, 'date', line.date, 'amount', line."costMinor" / 100.0,
        'notes', e.notes, 'orderId', p."orderId",
        'purchaser', CASE WHEN purchaser.id IS NOT NULL THEN
          jsonb_build_object('id', purchaser.shortcode, 'name', purchaser.name) END,
        'beneficiaries', (${beneficiariesSql}),
        'project', (SELECT jsonb_build_object('id', project.shortcode, 'name', project.name)
          FROM "Project" project WHERE project.id = ${effectiveExpenseProjectSql("e")}),
        'outing', (SELECT jsonb_build_object('id', outing.shortcode, 'name', outing.name)
          FROM "Outing" outing WHERE outing.id = ${effectiveExpenseOutingSql("e")}),
        'transaction', to_jsonb(booked_from), 'possibleOrigin', to_jsonb(origin),
        'suggestion', CASE WHEN c.id IS NOT NULL THEN jsonb_build_object(
          'spendingCategoryId', c.shortcode, 'name', c.name, 'emoji', c.emoji,
          'source', ${sourceSql},
          'probability', line."suggestionConfidence",
          'runnerUp', CASE WHEN second.id IS NOT NULL THEN jsonb_build_object(
            'spendingCategoryId', second.shortcode, 'name', second.name, 'emoji', second.emoji,
            'probability', answered."runnerUpConfidence") END) END) ORDER BY ${sureFirst}), '[]'::jsonb)
      FROM page line JOIN "Expense" e ON e.id = line.id
      LEFT JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN purchaser ON purchaser.id = p.id
      LEFT JOIN "SpendingCategory" c ON c.id = line."suggestedCategoryId"
      LEFT JOIN answered ON answered."expenseId" = line.id AND answered.id = c.id
      LEFT JOIN "SpendingCategory" second ON second.id = answered."runnerUpId"
      LEFT JOIN LATERAL (${transactionSql}) booked_from ON true
      LEFT JOIN LATERAL (${possibleOriginSql}) origin ON true) AS expenses`;

const expenseShape = unconfirmedExpensesOut.shape.expenses.element;
/** What the statement returns: the payment app is recognised afterwards. */
const expensesRow = unconfirmedExpensesOut.extend({
  expenses: z.array(
    expenseShape.omit({ paymentApp: true }).extend({
      transaction: expenseShape.shape.transaction
        .unwrap()
        .extend({
          merchant: z.string().nullable(),
          accountKind: z.string(),
          accountNames: z.array(z.string().nullable()),
        })
        .nullable(),
    }),
  ),
});
type ExpenseRow = z.infer<typeof expensesRow>["expenses"][number];

/** Who a payment-app balance paid or was paid by, and what for. */
function paymentAppOf(transaction: ExpenseRow["transaction"]) {
  if (
    !transaction ||
    !isStoredValueP2pAccount({
      kind: transaction.accountKind,
      names: transaction.accountNames,
    })
  )
    return null;
  const { merchant, description, notes } = transaction;
  const parsed = parseP2pDescriptor(merchant, description);
  const named = merchant?.trim() || null;
  return {
    // A merchant that only names the app says nothing about the person.
    person:
      parsed?.counterparty ?? (isPaymentAppVendorName(named) ? null : named),
    memo: parsed?.memo ?? (notes?.trim() || null),
  };
}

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
  const { seller, expenses } = expensesRow.parse(row);
  const sellerIsApp = isPaymentAppVendorName(seller?.vendor?.name);
  return unconfirmedExpensesOut.parse({
    seller,
    expenses: expenses.map((expense) => {
      const paymentApp = paymentAppOf(expense.transaction);
      return {
        ...expense,
        paymentApp,
        // Money back through a payment app repays a person, not a charge.
        possibleOrigin:
          paymentApp || sellerIsApp ? null : expense.possibleOrigin,
      };
    }),
  });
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
