import { entitySchema } from "@cubby/schemas/entity";
import {
  expenseEconomicRoleSchema,
  costTypeSchema,
} from "@cubby/schemas/expense-fields";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import { fieldResolutionSchema } from "@cubby/schemas/field-resolution";
import type { FieldResolutions } from "@cubby/schemas/field-resolution";
import { fieldResolutionsSchema } from "@cubby/schemas/field-resolution";
import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import { primaryPurchaseDocumentKinds } from "@cubby/schemas/purchase";
import { financialTransactionCoverage } from "@cubby/schemas/purchase-evidence-policy";
import {
  itemizationExpectation,
  productExpectation,
  purchaseEvidenceCoverage,
} from "@cubby/schemas/purchase-evidence-policy";
import type {
  FinancialTransactionCoverage,
  PurchaseEvidenceCoverage,
} from "@cubby/schemas/purchase-evidence-policy";
import type { ImportExtractionOutcome } from "@cubby/schemas/purchase-import";
import { vendorOrderEvidence } from "@cubby/schemas/vendor-import-fields";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { decidedExpenseSpendingCategorySql } from "~/domains/expense/server/repo/expense-category-resolution";
import {
  acceptedOrderLinesFrom,
  acceptedOrdersBoundToSql,
  acceptedOrderLinesOfRowSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  foreignReceiptSourceSql,
  unpricedForeignExpenseSql,
} from "~/domains/purchase-money/server/repo/writer-policy";
import {
  type ChainInputs,
  chainSourceEntitySql,
  chainSourceLabelSql,
  chainValueSql,
} from "~/server/db/computed/declared-chain";
import type { Database } from "~/server/db/database";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
import { columnArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

// Alias-qualified columns preserve correlation when Drizzle compiles a
// single-table selection and would otherwise strip its table qualifiers.
const column = (alias: string, name: string) =>
  sql`${sql.identifier(alias)}.${sql.identifier(name)}`;

const categoryPolicy = (
  categoryId: SQL,
  field: "itemizationExpectation" | "productExpectation",
) => sql`(
  SELECT ${column("ep_category", field)} FROM "SpendingCategory" ep_category
  WHERE ep_category.id = ${categoryId} AND ${notDeleted("ep_category")}
)`;

/** The itemization policy a Vendor's order evidence implies: an online
 * account keeps retrievable order history, so item lines are expected; no
 * order evidence means none are. Receipt-only and unrecorded evidence imply
 * nothing (NULL), so a Purchase still falls through to its spending category
 * rather than stopping at an unclassified Vendor. */
const vendorOrderEvidenceItemizationSql = (
  alias: string,
): SQL => sql`(CASE ${column(alias, "orderEvidence")}
  WHEN ${sqlEnumConstant(vendorOrderEvidence, vendorOrderEvidence.enum.online_account)} THEN ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)}
  WHEN ${sqlEnumConstant(vendorOrderEvidence, vendorOrderEvidence.enum.not_expected)} THEN ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.not_expected)} END)`;

/** A Vendor's own itemization policy: its explicit value always wins over the
 * one its order evidence implies. */
export const vendorItemizationPolicySql = (alias: string): SQL =>
  sql`COALESCE(${column(alias, "itemizationExpectation")},${vendorOrderEvidenceItemizationSql(alias)})`;

const unknownExpectation = sqlEnumConstant(
  financialTransactionCoverage.shape.products,
  financialTransactionCoverage.shape.products.enum.unknown,
);

/** Each declared rung of `purchase.itemizationExpectation.resolution.chain`
 * over the Purchase `alias`: its own override, its live Vendor's policy, then
 * its spending category's policy. */
const itemizationChainInputs = (
  alias: string,
): ChainInputs<"purchase", "itemizationExpectation"> => ({
  override: { value: column(alias, "itemizationExpectation") },
  vendor: {
    value: sql`(SELECT ${vendorItemizationPolicySql("ep_vendor")} FROM "Vendor" ep_vendor
   WHERE ep_vendor.id = ${column(alias, "vendorId")} AND ${notDeleted("ep_vendor")})`,
  },
  category: {
    value: categoryPolicy(
      column(alias, "spendingCategoryId"),
      "itemizationExpectation",
    ),
  },
});

const purchaseEvidenceFallbackSql = (alias: string): SQL =>
  sql`COALESCE(${chainValueSql("purchase", "itemizationExpectation", itemizationChainInputs(alias), { skip: ["override"] })},${unknownExpectation})`;

export const purchaseItemizationExpectationSql = (
  alias: string,
  transactionOverride?: SQL,
): SQL => sql`COALESCE(
  ${transactionOverride ?? sql`NULL`},
  ${column(alias, "itemizationExpectation")},
  ${purchaseEvidenceFallbackSql(alias)}
)`;

const categoryEvidenceSourceSql = (alias: string): SQL => sql`(
  SELECT jsonb_build_object('entityKind',${sqlEnumConstant(entitySchema, entitySchema.enum.spendingCategory)},'entityId',ep_source_category.shortcode,${"name"}::text,ep_source_category.name)
  FROM "SpendingCategory" ep_source_category
  WHERE ep_source_category.id = ${column(alias, "spendingCategoryId")}
    AND ${notDeleted("ep_source_category")} AND ep_source_category."itemizationExpectation" IS NOT NULL
)`;

const evidenceFieldResolutionsSql = (values: {
  stored: SQL;
  value: SQL;
  fallback: SQL;
  source: SQL;
  sourceEntity: SQL;
  allocated?: SQL;
  /** A fenced relation the values read instead of re-inlining shared inputs. */
  facts?: SQL;
}): SQL<FieldResolutions> => sql<FieldResolutions>`(
  SELECT jsonb_build_object('itemizationExpectation',jsonb_build_object(
    'mode',CASE WHEN policy.allocated THEN ${sqlEnumConstant(fieldResolutionSchema.shape.mode, fieldResolutionSchema.shape.mode.enum.allocated)} WHEN policy.stored IS NOT NULL THEN ${sqlEnumConstant(fieldResolutionSchema.shape.mode, fieldResolutionSchema.shape.mode.enum.explicit)} ELSE ${sqlEnumConstant(fieldResolutionSchema.shape.mode, fieldResolutionSchema.shape.mode.enum.inherit)} END,
    'storedValue',policy.stored,'value',policy.value,'fallbackValue',policy.fallback,
    ${"source"}::text,policy.source,'sourceEntity',policy."sourceEntity",
    'matchesFallback',policy.value IS NOT DISTINCT FROM policy.fallback,'canReset',policy.stored IS NOT NULL
  )) FROM (SELECT ${values.stored} AS stored,${values.value} AS value,${values.fallback} AS fallback,
    ${values.source} AS source,${values.sourceEntity} AS "sourceEntity",${values.allocated ?? sql`false`} AS allocated
    ${values.facts ? sql`FROM ${values.facts}` : sql``}) policy
)`;

/** The Vendor read's `fieldResolutions.itemizationExpectation`: the stored
 * value is the override, and the fallback is exactly what the Purchase ladder
 * reads at the Vendor rung. When order evidence implies nothing the value and
 * fallback stay NULL (labelled Unclassified), never `unknown`: an explicit
 * `unknown` stops the ladder before the spending category, so it must not
 * read as a redundant override that a reset could clear. */
export const vendorEvidenceFieldResolutionsSql = (
  alias: string,
): SQL<FieldResolutions> => {
  const stored = column(alias, "itemizationExpectation");
  const implied = vendorOrderEvidenceItemizationSql(alias);
  return evidenceFieldResolutionsSql({
    stored,
    value: vendorItemizationPolicySql(alias),
    fallback: implied,
    source: sql`CASE WHEN ${stored} IS NOT NULL THEN 'vendor override'
      WHEN ${implied} IS NOT NULL THEN 'order evidence' ELSE 'unclassified policy' END`,
    sourceEntity: sql`NULL::jsonb`,
  });
};

export const purchaseEvidenceFieldResolutionsSql = (
  alias: string,
): SQL<FieldResolutions> => {
  const inputs = itemizationChainInputs(alias);
  const named = {
    ...inputs,
    vendor: {
      ...inputs.vendor,
      ref: {
        code: sql`(SELECT shortcode FROM "Vendor" WHERE id = ${column(alias, "vendorId")})`,
        name: sql`(SELECT name FROM "Vendor" WHERE id = ${column(alias, "vendorId")})`,
      },
    },
    category: {
      ...inputs.category,
      ref: {
        code: sql`(SELECT shortcode FROM "SpendingCategory" WHERE id = ${column(alias, "spendingCategoryId")})`,
        name: sql`(SELECT name FROM "SpendingCategory" WHERE id = ${column(alias, "spendingCategoryId")})`,
      },
    },
  };
  return evidenceFieldResolutionsSql({
    stored: column(alias, "itemizationExpectation"),
    value: purchaseItemizationExpectationSql(alias),
    fallback: purchaseEvidenceFallbackSql(alias),
    source: chainSourceLabelSql(
      "purchase",
      "itemizationExpectation",
      inputs,
      sql`'unclassified policy'`,
    ),
    // The explanation names what the Purchase would inherit, even under an
    // override, so a reset preview shows where the value would come from.
    sourceEntity: chainSourceEntitySql(
      "purchase",
      "itemizationExpectation",
      named,
      { skip: ["override"] },
    ),
  });
};

export const purchaseHasPrimaryDocumentSql = (
  alias: string,
): SQL => sql`EXISTS (
  SELECT 1 FROM "EntityAttachment" ep_document
  JOIN "Image" ep_image ON ep_image.id = ep_document."imageId" AND ${notDeleted("ep_image")}
  WHERE ep_document."entityId" = ${column(alias, "id")} AND ${notDeleted("ep_document")}
    AND ep_document."documentKind" = ANY(${columnArrayParam(primaryPurchaseDocumentKinds)})
)`;

const incurredVendorLine = (alias: string, purchaseId: SQL): SQL => sql`
  ${column(alias, "purchaseId")} = ${purchaseId}
  AND ${sql.raw(actualExpenseSql(alias))}
  AND ${column(alias, "economicRole")} = ${sqlEnumConstant(expenseEconomicRoleSchema, expenseEconomicRoleSchema.enum.vendor)}
`;

/** Booked as an `allocation` slice of an un-itemized total (an instalment, a
 * statement booking) rather than as the order's own lines. */
const purchaseHasAllocationSql = (alias: string): SQL => sql`EXISTS (
  SELECT 1 FROM "Expense" ep_allocation_line
  WHERE ${incurredVendorLine("ep_allocation_line", column(alias, "id"))} AND ${notDeleted("ep_allocation_line")}
    AND ep_allocation_line."lineBasis" = ${sqlEnumConstant(expenseLineBasisSchema, expenseLineBasisSchema.enum.allocation)}
)`;

/** Allocation slices carry their goods through Purchase–Product links.
 * Otherwise the Purchase's own incurred principal item lines list its goods. */
const purchaseHasBookedItemsSql = (alias: string): SQL => sql`(CASE
  WHEN ${purchaseHasAllocationSql(alias)}
  THEN EXISTS (SELECT 1 FROM "EntityLink" ep_linked_goods
    JOIN "Product" ep_linked_product ON ep_linked_product.id = ep_linked_goods."toEntityId" AND ${notDeleted("ep_linked_product")}
    WHERE ep_linked_goods."fromEntityId" = ${column(alias, "id")} AND ${notDeleted("ep_linked_goods")}
      AND ep_linked_goods.kind = 'purchaseProduct')
  ELSE EXISTS (SELECT 1 FROM "Expense" ep_line
    WHERE ${incurredVendorLine("ep_line", column(alias, "id"))} AND ${notDeleted("ep_line")}
      AND ep_line."lineKind" = ${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.principal)}
      AND ep_line."lineBasis" = ${sqlEnumConstant(expenseLineBasisSchema, expenseLineBasisSchema.enum.item_line)})
  END)`;

// A complete accepted receipt can prove itemization before Product matching.
// Expand the bindings from the scoped observation rows once per purchase.
type PurchaseAcceptedReceiptRelations = { orders: SQL; lines: SQL };

/** Observations and current line bindings shared by multiple evidence facts. */
export const purchaseAcceptedReceiptCtes = (
  bound: (purchaseId: SQL) => SQL,
) => {
  const orders = sql`ep_orders`;
  const lines = sql`ep_lines`;
  return {
    orders,
    lines,
    ctes: sql`${orders} AS MATERIALIZED (
      SELECT id, "boundPurchaseId", "productBindings", extraction, "runId", checksum
      FROM ${acceptedOrdersBoundToSql(bound)} source
    ), ${lines} AS MATERIALIZED (
      SELECT * FROM ${acceptedOrderLinesFrom(sql`(SELECT * FROM ${orders})`)} bound
    )`,
  };
};

const purchaseHasReceiptItemsSql = (
  alias: string,
  includeDomestic = false,
  accepted?: PurchaseAcceptedReceiptRelations,
): SQL<boolean> => {
  const purchaseId = column(alias, "id");
  const extraction = sql`accepted.extraction`;
  const foreign = foreignReceiptSourceSql(extraction);
  const domestic = sql`(
    ${extraction} #>> '{candidate,currency}' = 'USD'
    AND ${extraction}->>'status' = ${"ready" satisfies ImportExtractionOutcome["status"]}
    AND ${extraction} #>> '{candidate,printedGrandTotal}' IS NOT NULL
    AND NOT (${extraction} ? 'browserReviewHold')
    AND COALESCE(${extraction} #>> '{candidate,sourceEvent}', '') NOT IN (${mailEvent.enum.refunded}, ${mailEvent.enum.cancelled})
    AND (
      SELECT count(*) = count(line->>'amount')
        AND sum((line->>'amount')::numeric) = (${extraction} #>> '{candidate,printedGrandTotal}')::numeric
      FROM jsonb_array_elements(${extraction} #> '{candidate,lines}') line
    )
  )`;
  const principal = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.principal,
  );
  const itemLine = sqlEnumConstant(
    expenseLineBasisSchema,
    expenseLineBasisSchema.enum.item_line,
  );
  const sourceLine = sql`(ep_receipt_order.extraction#>'{candidate,lines}')->line."lineIndex"`;
  const requiredCount = includeDomestic
    ? sql`CASE WHEN ep_complete."foreignReceipt" THEN ep_complete."principalLines"
        ELSE jsonb_array_length(ep_complete.extraction#>'{candidate,lines}') END`
    : sql`ep_complete."principalLines"`;
  return sql<boolean>`(
  WITH ep_receipt_order AS MATERIALIZED (
    SELECT accepted.id, accepted."productBindings", accepted.extraction, jsonb_array_length(jsonb_path_query_array(accepted.extraction,'$.candidate.lines[*] ? (@.lineKind == "principal")')) AS "principalLines"
      ${includeDomestic ? sql`, (${foreign}) AS "foreignReceipt"` : sql``}
    FROM ${accepted?.orders ?? acceptedOrdersBoundToSql((id) => sql`${id}=${purchaseId}`)} accepted
    WHERE ${includeDomestic ? sql`(${foreign} OR ${domestic})` : foreign}
      ${accepted ? sql`AND accepted."boundPurchaseId" = ${purchaseId}` : sql.empty()}
  ), ep_receipt_line AS MATERIALIZED (
    SELECT ep_receipt_order.id AS "sourceOrderId", line."expenseId"
      ${includeDomestic ? sql`, ep_receipt_order."foreignReceipt", ${sourceLine} AS original` : sql``}
    FROM ep_receipt_order ${
      accepted
        ? sql`JOIN ${accepted.lines} line ON line."sourceOrderId" = ep_receipt_order.id AND line."purchaseId" = ${purchaseId}`
        : sql`CROSS JOIN LATERAL ${acceptedOrderLinesOfRowSql("ep_receipt_order")} line`
    }
    WHERE ${sourceLine}->>'lineKind'=${principal}
      ${includeDomestic ? sql`OR NOT ep_receipt_order."foreignReceipt"` : sql``}
  )
  SELECT EXISTS (SELECT 1 FROM ep_receipt_order ep_complete
      WHERE ep_complete."principalLines" > 0
        ${includeDomestic ? sql`AND (ep_complete."foreignReceipt" OR NOT ${purchaseHasAllocationSql(alias)})` : sql``}
        AND (SELECT count(DISTINCT item.id) FROM ep_receipt_line ep_bound
          JOIN "Expense" item ON item.id=ep_bound."expenseId" AND ${notDeleted("item")}
            AND item."purchaseId"=${purchaseId} AND NOT item.future AND item."lineBasis"=${itemLine}
            ${
              includeDomestic
                ? sql`AND CASE WHEN ep_bound."foreignReceipt" THEN item."lineKind"=${principal}
              ELSE item."lineKind"::text=ep_bound.original->>'lineKind'
                AND item."costMinor"=(ep_bound.original->>'amount')::numeric*100 END`
                : sql`AND item."lineKind"=${principal}`
            }
          WHERE ep_bound."sourceOrderId"=ep_complete.id) = ${requiredCount}
    -- includes-deleted: foreign evidence also checks historical item lines.
    AND NOT EXISTS (SELECT 1 FROM "Expense" ep_unmatched
      WHERE ep_unmatched."purchaseId"=${purchaseId}
        AND ep_unmatched.future = false AND ep_unmatched."lineBasis"=${itemLine}
        ${includeDomestic ? sql`AND CASE WHEN ep_complete."foreignReceipt" THEN ep_unmatched."lineKind"=${principal} ELSE ${notDeleted("ep_unmatched")} END` : sql`AND ep_unmatched."lineKind"=${principal}`}
        AND NOT EXISTS (SELECT 1 FROM ep_receipt_line ep_covered WHERE ep_covered."expenseId"=ep_unmatched.id
          ${includeDomestic ? sql`AND CASE WHEN ep_complete."foreignReceipt" THEN ep_covered."foreignReceipt" ELSE ep_covered."sourceOrderId"=ep_complete.id END` : sql``}))
    )
)`;
};

/** The order lists its goods, before per-line Product policy: its own item
 * lines, allocation slices with linked Products, or complete receipt bindings.
 * The separate products axis already resolves the per-line catalog policy. */
export const purchaseListsItemsSql = (
  alias: string,
  accepted?: PurchaseAcceptedReceiptRelations,
): SQL => sql`(
  ${purchaseHasBookedItemsSql(alias)} OR ${purchaseHasReceiptItemsSql(alias, false, accepted)}
)`;

/** Each itemization fact reads the same Purchase-scoped Expense rows. */
const itemizationLineFacts = {
  hasUnclassified: (line: string): SQL =>
    sql`${column(line, "lineKind")} = ${expenseLineKindSchema.enum.unclassified}`,
  hasUnlinkedRequired: (line: string): SQL => unlinkedRequiredLineSql(line),
} as const;
type ItemizationLineFact = keyof typeof itemizationLineFacts;

/** Complete receipt bindings establish itemization independently of Product
 * links and USD valuation. Bookings without that evidence use the existing
 * line policy. Totals belong to reconciliation. */
export const purchaseHasItemizationSql = (alias: string): SQL => {
  const fact = (name: ItemizationLineFact) =>
    sql`EXISTS (SELECT 1 FROM ep_itemization_lines ep_fact_line
      WHERE ${itemizationLineFacts[name]("ep_fact_line")})`;

  // Restrict rows before policy filters: a global null-Product bitmap was
  // rebuilt for every Purchase. Each fact still decides future/line eligibility.
  // Every operand is a two-valued EXISTS, so `(foreign AND NOT unclassified)
  // OR (listsItems AND NOT unclassified AND NOT unlinked)` factors to this
  // form, which plans the foreign-items probe once instead of twice.
  return sql`(
    WITH ep_itemization_lines AS MATERIALIZED (
      SELECT * FROM "Expense" ep_itemization_input
      WHERE ep_itemization_input."purchaseId" = ${column(alias, "id")}
        AND ${notDeleted("ep_itemization_input")}
    )
    SELECT (
      NOT ${fact("hasUnclassified")} AND (${purchaseHasReceiptItemsSql(alias, true)}
        OR (${purchaseHasBookedItemsSql(alias)}
          AND NOT ${fact("hasUnlinkedRequired")}))
    )
  )`;
};

// Services are labor and carry no Product by design, whatever their category;
// a service line that does link one (a software subscription) keeps it.
const expenseProductExpectationSql = (
  alias: string,
  excluded: SQL = sqlEnumConstant(
    productExpectation,
    productExpectation.enum.not_expected,
  ),
): SQL => sql`(CASE
  WHEN ${column(alias, "economicRole")} <> ${sqlEnumConstant(expenseEconomicRoleSchema, expenseEconomicRoleSchema.enum.vendor)}
    OR ${column(alias, "lineKind")} <> ${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.principal)}
    OR ${column(alias, "lineBasis")} <> ${sqlEnumConstant(expenseLineBasisSchema, expenseLineBasisSchema.enum.item_line)} THEN ${excluded}
  WHEN ${column(alias, "productId")} IS NOT NULL THEN ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)}
  WHEN ${column(alias, "costType")} = ${sqlEnumConstant(costTypeSchema, costTypeSchema.enum.services)} THEN ${excluded}
  ELSE COALESCE(${categoryPolicy(decidedExpenseSpendingCategorySql(alias), "productExpectation")}, ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.unknown)}) END)`;

// Only a category can make an item optional. Structural exclusions such as
// an allocation or service have no catalog policy, even in a full refresh.
// True requires a link, false permits comparison only and null excludes the line.
export const expenseCatalogPolicySql = (alias: string) =>
  sql<boolean | null>`CASE ${expenseProductExpectationSql(alias, sql`NULL`)}
    WHEN ${sqlEnumConstant(productExpectation, productExpectation.enum.not_expected)} THEN FALSE
    WHEN ${sqlEnumConstant(productExpectation, productExpectation.enum.required)} THEN TRUE
    WHEN ${sqlEnumConstant(productExpectation, productExpectation.enum.unknown)} THEN TRUE
  END`;

export const expenseProductExpectedSql = (alias: string): SQL =>
  // Unknown classification cannot hide an unresolved principal item. Keep
  // explicit exemptions (including not_allowed), services and allocations.
  sql`(${expenseProductExpectationSql(alias)} IN (${sqlEnumConstant(productExpectation, productExpectation.enum.required)}, ${sqlEnumConstant(productExpectation, productExpectation.enum.unknown)}))`;

/** An incurred line still missing the Product its policy requires. */
const unlinkedRequiredLineSql = (alias: string): SQL =>
  sql`(${sql.raw(actualExpenseSql(alias))} AND ${column(alias, "productId")} IS NULL
    AND ${expenseProductExpectedSql(alias)})`;

const purchaseBookingSql = (
  alias: string,
  acceptedLines?: SQL,
): SQL => sql`(SELECT CASE
  WHEN count(*) = 0 THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.missing)}
  WHEN count(*) FILTER (WHERE ep_book."costMinor" IS NULL AND NOT ${unpricedForeignExpenseSql({ id: column("ep_book", "id"), purchaseId: column("ep_book", "purchaseId"), lineKind: column("ep_book", "lineKind"), cost: column("ep_book", "costMinor") }, acceptedLines)}) > 0 THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.partial)}
  WHEN count(*) FILTER (WHERE ep_book."costMinor" IS NULL) > 0
    AND count(*) FILTER (WHERE ep_book."lineBasis" = ${sqlEnumConstant(expenseLineBasisSchema, expenseLineBasisSchema.enum.allocation)} AND ep_book."costMinor" IS NOT NULL) = 0 THEN ${sqlEnumConstant(purchaseEvidenceCoverage.shape.booking, purchaseEvidenceCoverage.shape.booking.enum.partial)}
  ELSE ${sqlEnumConstant(financialTransactionCoverage.shape.booking, financialTransactionCoverage.shape.booking.enum.recorded)} END
  FROM "Expense" ep_book WHERE ep_book."purchaseId" = ${column(alias, "id")}
    AND ${notDeleted("ep_book")} AND ${sql.raw(actualExpenseSql("ep_book"))}
)`;

/** No policy requires a document: an attached receipt or invoice is useful
 * evidence when present and never a gap when absent. */
const documentPresence = (present: SQL): SQL =>
  sql`(CASE WHEN ${present} THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.present)} ELSE ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)} END)`;

/** A retained receipt or invoice is itemizable whatever the policy says: a
 * member's receipt photo enters the Research queue this way. Every itemization
 * surface (Purchase gap, coverage, transaction axis) reads this one value. */
const effectivePurchaseItemizationExpectationSql = (
  alias: string,
  transactionOverride?: SQL,
): SQL => sql`(CASE WHEN ${purchaseHasPrimaryDocumentSql(alias)} THEN ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)}
  ELSE ${purchaseItemizationExpectationSql(alias, transactionOverride)} END)`;

export const purchaseMissingItemizationSql = (
  alias: string,
  transactionOverride?: SQL,
): SQL => sql`(
 ${effectivePurchaseItemizationExpectationSql(alias, transactionOverride)}=${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)}
 AND NOT ${purchaseHasItemizationSql(alias)})`;

// The expectation is read only when evidence is absent, and then once in an
// `OFFSET 0` fence: its two comparisons inlined the whole policy chain twice.
const evidencePresence = (present: SQL, expectation: SQL): SQL => sql`(CASE
  WHEN ${present} THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.present)}
  ELSE (SELECT CASE
    WHEN ep_presence.expectation = ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)} THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.missing)}
    WHEN ep_presence.expectation = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)} THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)}
    ELSE ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.unknown)} END
    FROM (SELECT ${expectation} AS expectation OFFSET 0) ep_presence) END)`;

// Each line's expectation is evaluated once in an `OFFSET 0` fence: Postgres
// has no common-subexpression elimination, so repeating it per FILTER planned
// its category-resolution CTE four times, and this axis is itself repeated by
// every data-quality score, status, and hydration that reads it.
const purchaseProductsSql = (alias: string): SQL => sql`(SELECT CASE
  WHEN count(*) FILTER (WHERE ep_goods_policy.expectation = ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)} AND ep_goods."productId" IS NULL) > 0
    THEN CASE WHEN count(*) FILTER (WHERE ep_goods_policy.expectation = ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)} AND ep_goods."productId" IS NOT NULL) > 0
      THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.partial)} ELSE ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.missing)} END
  WHEN count(*) FILTER (WHERE ep_goods_policy.expectation = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.unknown)}) > 0 THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.unknown)}
  WHEN count(*) FILTER (WHERE ep_goods_policy.expectation = ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)}) > 0 THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.present)}
  ELSE ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)} END
  FROM "Expense" ep_goods
  CROSS JOIN LATERAL (SELECT ${expenseProductExpectationSql("ep_goods")} AS expectation OFFSET 0) ep_goods_policy
  WHERE ep_goods."purchaseId" = ${column(alias, "id")}
    AND ${notDeleted("ep_goods")}
)`;

export const purchaseCoverageSql = (
  alias: string,
  transactionOverride?: SQL,
): SQL<PurchaseEvidenceCoverage> => {
  const vendorRole = sqlEnumConstant(
    expenseEconomicRoleSchema,
    expenseEconomicRoleSchema.enum.vendor,
  );
  const principalKind = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.principal,
  );
  const unclassifiedKind = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.unclassified,
  );
  const itemLineBasis = sqlEnumConstant(
    expenseLineBasisSchema,
    expenseLineBasisSchema.enum.item_line,
  );
  const allocationBasis = sqlEnumConstant(
    expenseLineBasisSchema,
    expenseLineBasisSchema.enum.allocation,
  );
  const required = sqlEnumConstant(
    itemizationExpectation,
    itemizationExpectation.enum.required,
  );
  const notExpected = sqlEnumConstant(
    financialTransactionCoverage.shape.products,
    financialTransactionCoverage.shape.products.enum.not_expected,
  );
  const unknown = sqlEnumConstant(
    financialTransactionCoverage.shape.products,
    financialTransactionCoverage.shape.products.enum.unknown,
  );
  const present = sqlEnumConstant(
    financialTransactionCoverage.shape.products,
    financialTransactionCoverage.shape.products.enum.present,
  );
  const missing = sqlEnumConstant(
    financialTransactionCoverage.shape.products,
    financialTransactionCoverage.shape.products.enum.missing,
  );
  const partial = sqlEnumConstant(
    financialTransactionCoverage.shape.products,
    financialTransactionCoverage.shape.products.enum.partial,
  );
  const recorded = sqlEnumConstant(
    financialTransactionCoverage.shape.booking,
    financialTransactionCoverage.shape.booking.enum.recorded,
  );

  // Share one Purchase-scoped Expense scan (with per-line product expectation),
  // one primary-document check, and one expectation lookup across booking,
  // document, itemization, and products axes.
  return sql<PurchaseEvidenceCoverage>`(
    WITH ep_cov_lines AS MATERIALIZED (
      SELECT ep_line.id,
             ep_line."purchaseId",
             ep_line."costMinor",
             ep_line."lineKind",
             ep_line."lineBasis",
             ep_line."economicRole",
             ep_line."productId",
             (${sql.raw(actualExpenseSql("ep_line"))}) AS is_actual,
             ${expenseProductExpectationSql("ep_line")} AS prod_exp
      FROM "Expense" ep_line
      WHERE ep_line."purchaseId" = ${column(alias, "id")}
        AND ${notDeleted("ep_line")}
    ),
    ep_cov_agg AS (
      SELECT
        count(*) FILTER (WHERE is_actual) AS actual_count,
        count(*) FILTER (
          WHERE is_actual AND "costMinor" IS NULL
            AND NOT ${unpricedForeignExpenseSql({ id: column("ep_cov_lines", "id"), purchaseId: column("ep_cov_lines", "purchaseId"), lineKind: column("ep_cov_lines", "lineKind"), cost: column("ep_cov_lines", "costMinor") })}
        ) AS unpriced_actual_count,
        count(*) FILTER (WHERE is_actual AND "costMinor" IS NULL) AS any_unpriced_actual_count,
        count(*) FILTER (WHERE is_actual AND "lineBasis" = ${allocationBasis} AND "costMinor" IS NOT NULL) AS priced_alloc_count,
        bool_or("lineKind" = ${unclassifiedKind}) AS has_unclassified,
        bool_or(is_actual AND "economicRole" = ${vendorRole} AND "lineBasis" = ${allocationBasis}) AS has_allocation,
        bool_or(is_actual AND "economicRole" = ${vendorRole} AND "lineKind" = ${principalKind} AND "lineBasis" = ${itemLineBasis}) AS has_principal_item,
        bool_or(is_actual AND "productId" IS NULL AND prod_exp IN (${required}, ${unknown})) AS has_unlinked_required,
        count(*) FILTER (WHERE prod_exp = ${required} AND "productId" IS NULL) AS req_unlinked_count,
        count(*) FILTER (WHERE prod_exp = ${required} AND "productId" IS NOT NULL) AS req_linked_count,
        count(*) FILTER (WHERE prod_exp = ${unknown}) AS unknown_prod_count,
        count(*) FILTER (WHERE prod_exp = ${required}) AS req_prod_count
      FROM ep_cov_lines
    ),
    ep_cov_policy AS (
      SELECT ${purchaseHasPrimaryDocumentSql(alias)} AS has_doc,
             ${purchaseItemizationExpectationSql(alias, transactionOverride)} AS expectation
    ),
    ep_cov_itemized AS (
      SELECT (
        NOT COALESCE(agg.has_unclassified, false) AND (
          ${purchaseHasReceiptItemsSql(alias, true)}
          OR (
            (
              (COALESCE(agg.has_principal_item, false) AND NOT COALESCE(agg.has_allocation, false))
              OR (
                COALESCE(agg.has_allocation, false)
                AND EXISTS (
                  SELECT 1 FROM "EntityLink" ep_linked_goods
                  JOIN "Product" ep_linked_product
                    ON ep_linked_product.id = ep_linked_goods."toEntityId"
                    AND ${notDeleted("ep_linked_product")}
                  WHERE ep_linked_goods."fromEntityId" = ${column(alias, "id")}
                    AND ${notDeleted("ep_linked_goods")}
                    AND ep_linked_goods.kind = 'purchaseProduct'
                )
              )
            )
            AND NOT COALESCE(agg.has_unlinked_required, false)
          )
        )
      ) AS itemized
      FROM ep_cov_agg agg
    )
    SELECT jsonb_build_object(
      'expectation', pol.expectation,
      'booking', CASE
        WHEN agg.actual_count = 0 THEN ${missing}
        WHEN agg.unpriced_actual_count > 0 THEN ${partial}
        WHEN agg.any_unpriced_actual_count > 0 AND agg.priced_alloc_count = 0 THEN ${partial}
        ELSE ${recorded}
      END,
      ${"document"}::text, CASE WHEN pol.has_doc THEN ${present} ELSE ${notExpected} END,
      'itemization', CASE
        WHEN itm.itemized THEN ${present}
        WHEN pol.has_doc OR pol.expectation = ${required} THEN ${missing}
        WHEN pol.expectation = ${notExpected} THEN ${notExpected}
        ELSE ${unknown}
      END,
      'products', CASE
        WHEN agg.req_unlinked_count > 0 THEN
          CASE WHEN agg.req_linked_count > 0 THEN ${partial} ELSE ${missing} END
        WHEN agg.unknown_prod_count > 0 THEN ${unknown}
        WHEN agg.req_prod_count > 0 THEN ${present}
        ELSE ${notExpected}
      END
    )
    FROM ep_cov_agg agg
    CROSS JOIN ep_cov_policy pol
    CROSS JOIN ep_cov_itemized itm
  )`;
};

/** Coverage follows booking eligibility; a provider posting label is optional. */
export const financialTransactionRequiresBookingSql = (
  alias: string,
): SQL => sql`(
  ${column(alias, "status")} IN (${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.observed)}, ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.pending)}, ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.posted)})
  AND ${column(alias, "ledgerTransferId")} IS NULL
  AND (${column(alias, "kind")} IN (${sqlEnumConstant(financialTransactionKind, financialTransactionKind.enum.purchase)}, ${sqlEnumConstant(financialTransactionKind, financialTransactionKind.enum.refund)}, ${sqlEnumConstant(financialTransactionKind, financialTransactionKind.enum.adjustment)}, ${sqlEnumConstant(financialTransactionKind, financialTransactionKind.enum.fee)}, ${sqlEnumConstant(financialTransactionKind, financialTransactionKind.enum.interest)})
    OR (${column(alias, "kind")} = ${sqlEnumConstant(financialTransactionKind, financialTransactionKind.enum.income)} AND EXISTS (
      SELECT 1 FROM "FinancialTransactionAllocation" ep_income
      WHERE ep_income."transactionId" = ${column(alias, "id")} AND ${notDeleted("ep_income")})))
)`;

// Reviewed reimbursement ownership, not the sign or provider's income label,
// establishes that a credit is household evidence rather than vendor evidence.
const financialTransactionIsReimbursementSql = (alias: string): SQL => sql`(
  SELECT count(*) > 0 AND bool_and(ep_reimbursement."economicRole" = ${sqlEnumConstant(expenseEconomicRoleSchema, expenseEconomicRoleSchema.enum.reimbursement)})
  FROM "Expense" ep_reimbursement
  WHERE ep_reimbursement."bookingTransactionCode" = ${column(alias, "shortcode")}
    AND ${notDeleted("ep_reimbursement")}
)`;

export const linkedPurchaseItemizationExpectationSql = (
  alias: string,
  purchaseOverride?: SQL,
): SQL =>
  purchaseOverride !== undefined
    ? sql`(SELECT ${purchaseItemizationExpectationSql("ep_linked")} FROM "Purchase" ep_linked WHERE ep_linked.id = ${purchaseOverride} AND ${notDeleted("ep_linked")})`
    : sql`(SELECT CASE
    WHEN bool_or(ep_linked_policy.expectation = ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)}) THEN ${sqlEnumConstant(itemizationExpectation, itemizationExpectation.enum.required)}
    WHEN bool_or(ep_linked_policy.expectation = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.unknown)}) THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.unknown)}
    WHEN count(*) > 0 THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)} ELSE NULL END
   FROM "FinancialTransactionAllocation" ep_allocation
   JOIN "Purchase" ep_linked ON ep_linked.id = ep_allocation."purchaseId" AND ${notDeleted("ep_linked")}
   CROSS JOIN LATERAL (SELECT ${purchaseItemizationExpectationSql("ep_linked")} AS expectation OFFSET 0) ep_linked_policy
   WHERE ep_allocation."transactionId" = ${column(alias, "id")} AND ${notDeleted("ep_allocation")})`;

const financialTransactionPolicyExpectationSql = (alias: string): SQL =>
  sql`COALESCE(${linkedPurchaseItemizationExpectationSql(alias)},${categoryPolicy(column(alias, "spendingCategoryId"), "itemizationExpectation")},${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.unknown)})`;

// Not `COALESCE(override, fallback)`: the fallback would re-test reimbursement
// that this CASE already excluded, and this expectation is inlined many times
// per data-quality score.
export const financialTransactionItemizationExpectationSql = (
  alias: string,
): SQL => sql`CASE
  WHEN ${financialTransactionIsReimbursementSql(alias)} THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)}
  ELSE COALESCE(${column(alias, "itemizationExpectation")},${financialTransactionPolicyExpectationSql(alias)}) END`;

/** Aggregate policy names a source only for exactly one live linked Purchase.
 * This counts the full set, independently of any contributor disclosure limit. */
export const linkedPurchaseItemizationSourceSql = (
  alias: string,
  purchaseOverride?: SQL,
): SQL =>
  purchaseOverride !== undefined
    ? sql`(SELECT jsonb_build_object('entityKind',${sqlEnumConstant(entitySchema, entitySchema.enum.purchase)},'entityId',ep_source_purchase.shortcode,${"name"}::text,ep_source_purchase."displayLabel") FROM "Purchase" ep_source_purchase WHERE ep_source_purchase.id = ${purchaseOverride} AND ${notDeleted("ep_source_purchase")})`
    : sql`(SELECT CASE WHEN count(*) = 1 THEN
    jsonb_build_object('entityKind',${sqlEnumConstant(entitySchema, entitySchema.enum.purchase)},'entityId',min(ep_source_purchase.shortcode),${"name"}::text,min(ep_source_purchase."displayLabel")) ELSE NULL END
    FROM "FinancialTransactionAllocation" ep_source_allocation
    JOIN "Purchase" ep_source_purchase ON ep_source_purchase.id = ep_source_allocation."purchaseId" AND ${notDeleted("ep_source_purchase")}
    WHERE ep_source_allocation."transactionId" = ${column(alias, "id")} AND ${notDeleted("ep_source_allocation")})`;

/** The transaction-policy inputs every derived resolution value reads, each
 * evaluated once behind an `OFFSET 0` fence: inlined per value, the
 * reimbursement and linked-Purchase policies were planned five and four times. */
const financialTransactionPolicyFactsSql = (
  alias: string,
  purchaseOverride?: SQL,
): SQL => sql`(SELECT ${financialTransactionIsReimbursementSql(alias)} AS reimbursed,
    ${linkedPurchaseItemizationExpectationSql(alias, purchaseOverride)} AS linked,
    ${categoryPolicy(column(alias, "spendingCategoryId"), "itemizationExpectation")} AS category,
    ${categoryEvidenceSourceSql(alias)} AS "categorySource"
  OFFSET 0) ep_ft_policy`;

export const financialTransactionEvidenceFieldResolutionsSql = (
  alias: string,
  purchaseOverride?: SQL,
): SQL<FieldResolutions> => {
  const stored = column(alias, "itemizationExpectation");
  const notExpected = sqlEnumConstant(
    financialTransactionCoverage.shape.products,
    financialTransactionCoverage.shape.products.enum.not_expected,
  );
  // `financialTransactionPolicyExpectationSql` over the fenced inputs.
  const policy = sql`COALESCE(ep_ft_policy.linked,ep_ft_policy.category,${unknownExpectation})`;

  return evidenceFieldResolutionsSql({
    facts: financialTransactionPolicyFactsSql(alias, purchaseOverride),
    stored,
    value: sql`CASE WHEN ep_ft_policy.reimbursed THEN ${notExpected} ELSE COALESCE(${stored},${policy}) END`,
    fallback: sql`CASE WHEN ep_ft_policy.reimbursed THEN ${notExpected} ELSE ${policy} END`,
    allocated: sql`ep_ft_policy.reimbursed`,
    source: sql`CASE WHEN ep_ft_policy.reimbursed THEN 'reviewed reimbursement'
      WHEN ${stored} IS NOT NULL THEN 'transaction override'
      WHEN ep_ft_policy.linked IS NOT NULL THEN 'linked purchase policies'
      WHEN ep_ft_policy."categorySource" IS NOT NULL THEN 'spending category policy' ELSE 'unclassified policy' END`,
    sourceEntity: sql`CASE WHEN ep_ft_policy.reimbursed THEN NULL WHEN ep_ft_policy.linked IS NOT NULL THEN ${linkedPurchaseItemizationSourceSql(alias, purchaseOverride)} ELSE ep_ft_policy."categorySource" END`,
  });
};

// Each allocated Purchase's booking is evaluated once in an `OFFSET 0` fence
// that both aggregates read, rather than inlined per aggregate.
export const financialTransactionBookingSql = (
  alias: string,
  acceptedLines?: SQL,
): SQL => sql`(CASE
  WHEN ${column(alias, "kind")} = ${sqlEnumConstant(financialTransactionKind, financialTransactionKind.enum.other)} AND ${column(alias, "status")} <> ${sqlEnumConstant(financialTransactionStatus, financialTransactionStatus.enum.void)} THEN ${sqlEnumConstant(financialTransactionCoverage.shape.booking, financialTransactionCoverage.shape.booking.enum.unclassified)}
  WHEN NOT ${financialTransactionRequiresBookingSql(alias)} THEN ${sqlEnumConstant(financialTransactionCoverage.shape.booking, financialTransactionCoverage.shape.booking.enum.not_applicable)}
  ELSE (SELECT CASE
    WHEN count(*) = 0 THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.missing)}
    WHEN bool_and(ep_booked_state.booking = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.missing)}) THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.missing)}
    WHEN bool_and(ep_booked_state.booking = ${sqlEnumConstant(financialTransactionCoverage.shape.booking, financialTransactionCoverage.shape.booking.enum.recorded)}) THEN ${sqlEnumConstant(financialTransactionCoverage.shape.booking, financialTransactionCoverage.shape.booking.enum.recorded)}
    ELSE ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.partial)} END
    FROM "FinancialTransactionAllocation" ep_alloc
    JOIN "Purchase" ep_booked ON ep_booked.id = ep_alloc."purchaseId" AND ${notDeleted("ep_booked")}
    CROSS JOIN LATERAL (SELECT ${purchaseBookingSql("ep_booked", acceptedLines)} AS booking OFFSET 0) ep_booked_state
    WHERE ep_alloc."transactionId" = ${column(alias, "id")} AND ${notDeleted("ep_alloc")})
  END)`;

/** The transaction facts every coverage axis reads. `expectation` is read
 * only once `reimbursed` is excluded, so a lone axis skips re-testing it. */
type FinancialTransactionCoverageFacts = { reimbursed: SQL; expectation: SQL };

const financialTransactionCoverageFacts = (
  alias: string,
): FinancialTransactionCoverageFacts => ({
  reimbursed: financialTransactionIsReimbursementSql(alias),
  expectation: sql`COALESCE(${column(alias, "itemizationExpectation")},${financialTransactionPolicyExpectationSql(alias)})`,
});

/** Each allocated Purchase keeps its own policy; one itemized Purchase cannot
 * satisfy a different Purchase's expected itemization. */
export const financialTransactionCoverageAxisSql = (
  alias: string,
  axis: "document" | "itemization" | "products",
  facts: FinancialTransactionCoverageFacts = financialTransactionCoverageFacts(
    alias,
  ),
  accepted?: PurchaseAcceptedReceiptRelations,
): SQL => {
  const purchaseAxis =
    axis === "products"
      ? purchaseProductsSql("ep_axis_purchase")
      : axis === "document"
        ? documentPresence(purchaseHasPrimaryDocumentSql("ep_axis_purchase"))
        : evidencePresence(
            purchaseListsItemsSql("ep_axis_purchase", accepted),
            effectivePurchaseItemizationExpectationSql(
              "ep_axis_purchase",
              column(alias, "itemizationExpectation"),
            ),
          );
  const unallocated =
    axis === "itemization"
      ? sql`CASE WHEN ${financialTransactionRequiresBookingSql(alias)}
        THEN ${evidencePresence(sql`false`, facts.expectation)}
        ELSE ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)} END`
      : sql`${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)}`;
  return sql`(
  SELECT CASE
    WHEN ${facts.reimbursed} THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)}
    WHEN count(*) = 0 THEN ${unallocated}
    WHEN bool_or(ep_axis.value = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.partial)}) THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.partial)}
    WHEN bool_or(ep_axis.value = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.missing)}) AND bool_or(ep_axis.value = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.present)}) THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.partial)}
    WHEN bool_or(ep_axis.value = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.missing)}) THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.missing)}
    WHEN bool_or(ep_axis.value = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.unknown)}) THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.unknown)}
    WHEN bool_or(ep_axis.value = ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.present)}) THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.present)}
    ELSE ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)} END
  FROM (
    SELECT ${purchaseAxis} AS value
    FROM "FinancialTransactionAllocation" ep_axis_allocation
    JOIN "Purchase" ep_axis_purchase ON ep_axis_purchase.id = ep_axis_allocation."purchaseId"
      AND ${notDeleted("ep_axis_purchase")}
    WHERE ep_axis_allocation."transactionId" = ${column(alias, "id")}
      AND ${notDeleted("ep_axis_allocation")}
  ) ep_axis
)`;
};

// Reimbursement and the expectation are evaluated once behind `OFFSET 0`
// fences and shared by every axis; the expectation stays lazy behind the
// reimbursement test, as in `financialTransactionItemizationExpectationSql`.
export const financialTransactionCoverageSql = (
  alias: string,
): SQL<FinancialTransactionCoverage> => {
  const facts = {
    reimbursed: sql`ep_ft_coverage.reimbursed`,
    expectation: sql`ep_ft_coverage.expectation`,
  };
  const accepted = purchaseAcceptedReceiptCtes(
    (id) => sql`${id} IN (SELECT "purchaseId" FROM ep_allocated)`,
  );
  return sql<FinancialTransactionCoverage>`(
  WITH ep_allocated AS MATERIALIZED (
    SELECT "purchaseId" FROM "FinancialTransactionAllocation" ep_a
    WHERE ep_a."transactionId" = ${column(alias, "id")} AND ${notDeleted("ep_a")}
  ), ${accepted.ctes}
  SELECT jsonb_build_object(
  'expectation', ep_ft_coverage.expectation,
  'booking', ${financialTransactionBookingSql(alias, accepted.lines)},
  ${"document"}::text, ${financialTransactionCoverageAxisSql(alias, "document", facts)},
  'itemization', ${financialTransactionCoverageAxisSql(alias, "itemization", facts, accepted)},
  'products', ${financialTransactionCoverageAxisSql(alias, "products", facts)}
) FROM (
  SELECT ep_ft_reimbursed.reimbursed, CASE
    WHEN ep_ft_reimbursed.reimbursed THEN ${sqlEnumConstant(financialTransactionCoverage.shape.products, financialTransactionCoverage.shape.products.enum.not_expected)}
    ELSE COALESCE(${column(alias, "itemizationExpectation")},${financialTransactionPolicyExpectationSql(alias)}) END AS expectation
  FROM (SELECT ${financialTransactionIsReimbursementSql(alias)} AS reimbursed OFFSET 0) ep_ft_reimbursed
  OFFSET 0
) ep_ft_coverage)`;
};

const draftEvidenceRow = z.object({
  id: z.string(),
  shortcode: z.string(),
  vendorId: z.string().nullable(),
  spendingCategoryId: z.string().nullable(),
  itemizationExpectation: itemizationExpectation.nullable(),
});

/** Draft policy uses the same SQL resolver as persisted reads. It never
 * mutates the source record or turns inherited policy into an override. */
async function draftPurchaseId(
  db: Database,
  id: string | null,
  basis: Readonly<Record<string, string | null | undefined>>,
): Promise<string | null | undefined> {
  const draftFields = basis.__draftFields
    ? z.array(z.string()).parse(JSON.parse(basis.__draftFields))
    : null;
  // A singular form field can be null while the saved transaction has multiple
  // allocations. Only a changed link replaces that graph during draft review.
  if (id && draftFields && !draftFields.includes("purchaseId"))
    return undefined;
  if (!Object.hasOwn(basis, "purchaseId")) return undefined;
  return basis.purchaseId
    ? resolveLiveShortcode(db, basis.purchaseId, "purchase")
    : null;
}

export async function resolveDraftEvidenceFields(
  db: Database,
  input: {
    entity: "purchase" | "financialTransaction";
    entityId?: string;
    basis: Readonly<Record<string, string | null | undefined>>;
  },
): Promise<FieldResolutions> {
  const purchase = input.entity === "purchase";
  const id = input.entityId
    ? await resolveLiveShortcode(db, input.entityId, input.entity)
    : null;
  const table = purchase ? "Purchase" : "FinancialTransaction";
  const persisted = id
    ? await unwrapDb(db).execute(
        sql`SELECT id,shortcode,
    ${purchase ? sql`"vendorId"` : sql`NULL::uuid`} AS "vendorId","spendingCategoryId","itemizationExpectation"
    FROM ${sql.identifier(table)} WHERE id=${id} AND ${notDeleted(table)}`,
        "objects",
      )
    : null;
  const baseline = persisted?.[0] ? draftEvidenceRow.parse(persisted[0]) : null;
  const foreignId = async (
    field: "vendorId" | "spendingCategoryId",
    entity: "vendor" | "spendingCategory",
  ) =>
    Object.hasOwn(input.basis, field)
      ? input.basis[field]
        ? resolveLiveShortcode(db, input.basis[field], entity)
        : null
      : (baseline?.[field] ?? null);
  const [vendorId, categoryId] = await Promise.all([
    foreignId("vendorId", "vendor"),
    foreignId("spendingCategoryId", "spendingCategory"),
  ]);
  const stored = itemizationExpectation
    .nullable()
    .parse(
      Object.hasOwn(input.basis, "itemizationExpectation")
        ? (input.basis.itemizationExpectation ?? null)
        : (baseline?.itemizationExpectation ?? null),
    );
  const purchaseId = purchase
    ? undefined
    : await draftPurchaseId(db, id, input.basis);
  const resolver = purchase
    ? purchaseEvidenceFieldResolutionsSql("ep_draft")
    : financialTransactionEvidenceFieldResolutionsSql(
        "ep_draft",
        purchaseId === undefined ? undefined : sql`${purchaseId}::uuid`,
      );
  const result = await unwrapDb(db).execute(
    sql`SELECT ${resolver} AS resolutions FROM (SELECT
    ${id}::uuid AS id,${baseline?.shortcode ?? null}::text AS shortcode,${vendorId}::uuid AS "vendorId",
    ${categoryId}::uuid AS "spendingCategoryId",${stored}::text AS "itemizationExpectation") ep_draft`,
    "objects",
  );
  return z.object({ resolutions: fieldResolutionsSchema }).parse(result[0])
    .resolutions;
}
