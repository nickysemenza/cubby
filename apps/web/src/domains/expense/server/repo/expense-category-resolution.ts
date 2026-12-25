import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { fieldEmptyReason } from "@cubby/schemas/field-envelope";
import { answerProducer } from "@cubby/schemas/field-provenance";
import type { FieldResolution } from "@cubby/schemas/field-resolution";
import {
  fieldResolutionSchema,
  fieldResolutionSourceSchema,
} from "@cubby/schemas/field-resolution";
import type {
  ExpenseId,
  ProductId,
  ProductCategoryId,
  PurchaseId,
  SpendingCategoryId,
  SpendingCategoryShortcode,
  VendorId,
} from "@cubby/schemas/identifiers";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { purchaseSpendingCategoryOrigin } from "@cubby/schemas/purchase-fields";
import {
  spendingCategoryMappingMode,
  type SpendingCategoryMappingMode,
  vendorSpendingProfile,
  type VendorSpendingProfile,
} from "@cubby/schemas/spending-classification";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  type ChainInputs,
  chainSourceEntitySql,
  chainSourceLabelSql,
  chainValueSql,
} from "~/server/db/computed/declared-chain";
import { type Database } from "~/server/db/database";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import {
  categoryAnswerSql,
  mergedCategorySql,
  savedCategorySuggestionsSql,
} from "./expense-category-suggestion-sql";

const blockedMode = sqlEnumConstant(
  spendingCategoryMappingMode,
  spendingCategoryMappingMode.enum.blocked,
);
const coffeeShopProfile = sqlEnumConstant(
  vendorSpendingProfile,
  vendorSpendingProfile.enum.coffee_shop,
);
const explicitResolution = sqlEnumConstant(
  fieldResolutionSchema.shape.mode,
  fieldResolutionSchema.shape.mode.enum.explicit,
);
const foodFeature = sqlEnumConstant(
  productCategoryFeature,
  productCategoryFeature.enum.food,
);
const foodRetail = sqlEnumConstant(
  vendorSpendingProfile,
  vendorSpendingProfile.enum.food_retail,
);
const inheritResolution = sqlEnumConstant(
  fieldResolutionSchema.shape.mode,
  fieldResolutionSchema.shape.mode.enum.inherit,
);
const inheritMode = sqlEnumConstant(
  spendingCategoryMappingMode,
  spendingCategoryMappingMode.enum.inherit,
);
const mappedMode = sqlEnumConstant(
  spendingCategoryMappingMode,
  spendingCategoryMappingMode.enum.mapped,
);
const mixedRetail = sqlEnumConstant(
  vendorSpendingProfile,
  vendorSpendingProfile.enum.mixed_retail,
);
const noResolution = sqlEnumConstant(
  fieldResolutionSchema.shape.mode,
  fieldResolutionSchema.shape.mode.enum.none,
);
const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);
const restaurantProfile = sqlEnumConstant(
  vendorSpendingProfile,
  vendorSpendingProfile.enum.restaurant,
);
const sourceOrigin = sqlEnumConstant(
  purchaseSpendingCategoryOrigin,
  purchaseSpendingCategoryOrigin.enum.source,
);

const column = (alias: string, key: string) =>
  sql`${sql.identifier(alias.replace(/^"|"$/gu, ""))}.${sql.identifier(key)}`;

export type ExpenseSpendingCategoryResolutionDraft = {
  /** Resolve without saved AI suggestions: evidence shown to the model must
   * never read its own guess back as a category. */
  withoutSuggestions?: true;
  /** A new Purchase has no stored category or identity yet; its Vendor still supplies context. */
  prospectivePurchase?: { vendorId: VendorId | null | SQL; name: string | SQL };
  products?: readonly { id: ProductId; categoryId: ProductCategoryId | null }[];
  categories?: readonly {
    id: SpendingCategoryId;
    shortcode: SpendingCategoryShortcode;
    name: string;
  }[];
  productCategories?: readonly {
    id: ProductCategoryId;
    parentId?: ProductCategoryId | null;
    spendingCategoryMode?: SpendingCategoryMappingMode;
    spendingCategoryId?: SpendingCategoryId | null;
  }[];
  vendors?: readonly {
    id: VendorId;
    spendingProfile?: VendorSpendingProfile;
    defaultSpendingCategoryId?: SpendingCategoryId | null;
  }[];
  purchases?: readonly {
    id: PurchaseId;
    spendingCategoryId: SpendingCategoryId | null;
  }[];
  expenses?: readonly {
    id: ExpenseId;
    spendingCategoryId: SpendingCategoryId | null;
  }[];
  /** A previewed merge: every stored reference to `id` reads as `keepId`. */
  categoryRedirects?: readonly {
    id: SpendingCategoryId;
    keepId: SpendingCategoryId;
  }[];
};

/** Applied to every stored category reference the resolution reads. */
function redirectedCategory(
  value: SQL,
  draft?: ExpenseSpendingCategoryResolutionDraft,
): SQL {
  if (!draft?.categoryRedirects?.length) return value;
  return sql`CASE ${value} ${sql.join(
    draft.categoryRedirects.map(
      (row) => sql`WHEN ${row.id}::uuid THEN ${row.keepId}::uuid`,
    ),
    sql` `,
  )} ELSE ${value} END`;
}

/** The category mapping walk expense classification reads, with a review's
 * draft values projected in, so it cannot use the declared chain over stored
 * rows (`resolution.inherit`, #2616). An omitted root builds a catalog that a
 * bulk allocation can share across its rows. */
function productCategorySpendingAncestorsSql(
  categoryId: SQL | undefined,
  draft?: ExpenseSpendingCategoryResolutionDraft,
): SQL {
  const categoryParent = projectedValue(
    "c",
    "parentId",
    draft?.productCategories,
  );
  const categoryMode = projectedValue(
    "c",
    "spendingCategoryMode",
    draft?.productCategories,
  );
  const categoryTarget = redirectedCategory(
    projectedValue("c", "spendingCategoryId", draft?.productCategories),
    draft,
  );
  return sql`      SELECT c.id AS "rootId",c.id,${categoryParent} AS "parentId",c.feature,c.name,c.shortcode,${categoryMode} AS "spendingCategoryMode",${categoryTarget} AS "spendingCategoryId",0 AS depth,ARRAY[c.id] AS visited
      FROM "ProductCategory" c WHERE ${notDeleted("c")} ${categoryId ? sql`AND c.id=${categoryId}` : sql``}
      UNION ALL
      SELECT a."rootId",c.id,${categoryParent} AS "parentId",c.feature,c.name,c.shortcode,${categoryMode} AS "spendingCategoryMode",${categoryTarget} AS "spendingCategoryId",a.depth+1,a.visited||c.id
      FROM ancestors a JOIN "ProductCategory" c ON c.id=a."parentId" AND ${notDeleted("c")}
      WHERE NOT c.id=ANY(a.visited) AND a.depth<3`;
}

/** New taxonomy targets exist only in this read-only review projection. */
export const spendingCategoryCatalogSql = (
  draft?: ExpenseSpendingCategoryResolutionDraft,
): SQL =>
  draft?.categories?.length
    ? sql`(SELECT id,shortcode,name,"deletedAt","groupOnly" FROM "SpendingCategory" UNION ALL SELECT id,shortcode,name,NULL::timestamptz,false FROM jsonb_to_recordset(${JSON.stringify(draft.categories)}::jsonb) AS draft_category(id uuid,shortcode text,name text))`
    : sql`"SpendingCategory"`;

function projectedValue<T extends { id: string }>(
  alias: string,
  key: keyof T & string,
  rows: readonly T[] = [],
): SQL {
  let value = column(alias, key);
  for (const row of rows) {
    if (row[key] !== undefined)
      value = sql`CASE WHEN ${column(alias, "id")} = ${row.id}::uuid THEN ${row[key]} ELSE ${value} END`;
  }
  return value;
}

const storedExpenseSpendingCategorySql = (
  alias: string,
  draft?: ExpenseSpendingCategoryResolutionDraft,
): SQL =>
  redirectedCategory(
    projectedValue(alias, "spendingCategoryId", draft?.expenses),
    draft,
  );

// Fold punctuation between words while retaining numeric distinctions
// such as 1.5 vs 15, 1/2 vs 1-2 and the dimensions in 2 x 4.
const matchDescription = (text: SQL) =>
  sql`trim(regexp_replace(lower(${text}), '(?<![0-9])[[:punct:]]|[[:punct:]](?![0-9])|[[:space:]]+', ' ', 'g'))`;

/** Receipt context and correction reuse both describe actual items bought from a seller. */
export function vendorItemEvidenceSql(alias: "e" | "line") {
  return sql`${notDeleted(alias)} AND ${sql.raw(actualExpenseSql(alias))}
    AND ${column(alias, "economicRole")} = ${expenseEconomicRoleSchema.enum.vendor}
    AND ${column(alias, "lineKind")} = ${principalLine}
    AND ${column(alias, "costMinor")} > 0 AND ${column(alias, "offsetsExpenseId")} IS NULL`;
}

/** Shared key eligibility for both prediction evidence and its invalidation. */
function repeatKeys(direct: SQL, scope: SQL) {
  const normalized = (value: SQL) =>
    sql`regexp_replace(${matchDescription(value)}, '[[:space:]]+', ' ', 'g')`;
  return sql`WITH items AS (
    SELECT line.id, line.shortcode, line."productId", p."vendorId",
      CASE WHEN line."productId" IS NULL THEN ${normalized(sql`line.name`)} END AS description,
      CASE WHEN line."productId" IS NULL THEN ${normalized(sql`v.name`)} END AS vendor,
      ${direct} AS category
    FROM "Expense" line
    JOIN "Purchase" p ON p.id=line."purchaseId" AND ${notDeleted("p")}
    JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")}
    ${scope}
    LEFT JOIN "Product" product ON product.id=line."productId" AND ${notDeleted("product")}
    WHERE ${vendorItemEvidenceSql("line")}
      AND (product.id IS NOT NULL OR
        (line."productId" IS NULL AND line."bookingTransactionCode" IS NULL))
  ), keyed AS (
    SELECT id,shortcode,category,CASE
      WHEN "productId" IS NOT NULL THEN "productId"::text
      WHEN regexp_replace(replace(' ' || description || ' ', ' ' || vendor || ' ', ' '),
        '\\m(purchase|payment|order|transaction|charge|debit|credit|refund|transfer|sale|pos|card|online|pending|store|misc|other|unknown|item|total|merchandise|visa|mastercard|paypal|ach|check|deposit|withdrawal|recurring|service|fee|bill|goods|general|retail|shopping|invoice|authorization)\\M', ' ', 'g')
        ~ '[[:alpha:]]{3}'
      THEN "vendorId"::text || ':' || description END AS key
    FROM items
  )`;
}

/** Start from the changed records, including a reset that now has no
 * category. Restrict name normalization to their sellers and products. */
export function expenseRepeatPeersSql(ids: string[]) {
  const scope = sql`JOIN (
    SELECT DISTINCT e."productId", CASE WHEN e."productId" IS NULL THEN p."vendorId" END AS seller
    FROM "Expense" e JOIN "Purchase" p ON p.id=e."purchaseId"
    WHERE e.id = ANY(${uuidArrayParam(ids)})
  ) affected ON (affected."productId"=line."productId" OR
    (line."productId" IS NULL AND affected.seller=p."vendorId"))`;
  return sql`${repeatKeys(sql`NULL::uuid`, scope)}
    SELECT id FROM keyed WHERE key IN (SELECT key FROM keyed WHERE id = ANY(${uuidArrayParam(ids)}))
    AND NOT (id = ANY(${uuidArrayParam(ids)}))`;
}

/** A read-only projection of exact correction reuse. Group overrides before
 * joining targets, so a common item never builds a pair per prior purchase.
 * Two distinct source IDs per category suffice to exclude the target itself.
 * A product identity always takes precedence over a potentially ambiguous name.
 * A booking label can identify a payee instead of an item. Returns and offsets
 * need their original line even when they carry a product identifier. */
export function expenseCategoryRepeatsSql(
  draft?: ExpenseSpendingCategoryResolutionDraft,
  subject?: SQL,
): SQL {
  const direct = storedExpenseSpendingCategorySql("line", draft);
  // Only the inspected line needs a match. Other lines without an
  // override cannot contribute, so skip them before normalizing names.
  const scope = subject
    ? sql`JOIN "Expense" subject ON subject.id=${subject}
    AND (line.id=${subject} OR ${direct} IS NOT NULL)
    JOIN "Purchase" origin ON origin.id=subject."purchaseId"
    AND (line."productId"=subject."productId" OR
      (subject."productId" IS NULL AND line."productId" IS NULL AND p."vendorId"=origin."vendorId"))`
    : sql``;
  return sql`${repeatKeys(direct, scope)}, examples AS (
    SELECT k.key,c.id AS category,c.shortcode AS code,min(k.shortcode) AS first,max(k.shortcode) AS last
    FROM keyed k JOIN ${spendingCategoryCatalogSql(draft)} c ON c.id=k.category AND ${notDeleted("c")}
    WHERE k.key IS NOT NULL GROUP BY k.key,c.id,c.shortcode
  )
  SELECT target.id AS "expenseId", count(*) AS "categoryCount",
    array_agg(ex.code ORDER BY ex.code) AS "categoryCodes",
    CASE WHEN count(*)=1 THEN min(ex.category::text)::uuid END AS "spendingCategoryId",
    CASE WHEN count(*)=1 THEN min(CASE WHEN ex.first=target.shortcode THEN ex.last ELSE ex.first END) END AS "sourceCode"
  FROM keyed target JOIN examples ex ON target.key=ex.key
    AND (ex.first<>target.shortcode OR ex.last<>target.shortcode)
  ${subject ? sql`WHERE target.id=${subject}` : sql``}
  GROUP BY target.id`;
}

/**
 * Joins a Purchase's own category as an input: live, merge-redirected, and
 * never a statement-sourced category.
 */
const purchaseCategoryInputSql = (
  purchase: string,
  category: string,
  draft?: ExpenseSpendingCategoryResolutionDraft,
): SQL => {
  const value = redirectedCategory(
    projectedValue(purchase, "spendingCategoryId", draft?.purchases),
    draft,
  );
  const eligible = sql`${column(purchase, "spendingCategoryOrigin")} <> ${sourceOrigin}`;
  return sql`${column(category, "id")}=${value} AND ${eligible} AND ${column(category, "deletedAt")} IS NULL`;
};

/**
 * The fallback category of a joined Purchase with no eligible principal items:
 * first its own non-source category, else its Vendor's default when the Vendor
 * classifies non-product orders (`single_category`, `food_retail`, `restaurant`,
 * `coffee_shop`).
 */
export const purchaseDefaultSpendingCategorySql = (
  purchase: string,
  draft?: ExpenseSpendingCategoryResolutionDraft,
): SQL => {
  const categoryCatalog = spendingCategoryCatalogSql(draft);
  const vendorProfile = projectedValue(
    "fallback_vendor",
    "spendingProfile",
    draft?.vendors,
  );
  const vendorTarget = redirectedCategory(
    projectedValue(
      "fallback_vendor",
      "defaultSpendingCategoryId",
      draft?.vendors,
    ),
    draft,
  );
  return sql`COALESCE(
    (SELECT fallback_category.id FROM ${categoryCatalog} fallback_category WHERE ${purchaseCategoryInputSql(purchase, "fallback_category", draft)}),
    (SELECT vendor_category.id
      FROM "Vendor" fallback_vendor
      JOIN ${categoryCatalog} vendor_category
        ON vendor_category.id = ${vendorTarget} AND ${notDeleted("vendor_category")}
      WHERE fallback_vendor.id = ${column(purchase, "vendorId")}
        AND ${notDeleted("fallback_vendor")}
        AND ${vendorProfile} IN (
          ${sqlEnumConstant(vendorSpendingProfile, vendorSpendingProfile.enum.single_category)},
          ${foodRetail},
          ${restaurantProfile},
          ${coffeeShopProfile}
        )
    )
  )`;
};

/** A prospective line has no saved Expense, so nothing was ever suggested. */
const readsSuggestions = (
  draft: ExpenseSpendingCategoryResolutionDraft | undefined,
): boolean => !draft?.withoutSuggestions && !draft?.prospectivePurchase;

/** The saved suggestion of each undecided principal line in `candidates`. It
 * is read, never stored, so a newer answer or any real decision replaces it. */
const suggestionSql = (
  draft: ExpenseSpendingCategoryResolutionDraft | undefined,
): SQL => sql`suggested AS (
      ${savedCategorySuggestionsSql(
        sql`SELECT f."expenseId" FROM candidates f
        WHERE f.principal AND ${chainValueSql("expense", "spendingCategoryId", categoryChainInputs(), { skip: ["suggestion"] })} IS NULL`,
        {
          catalog: spendingCategoryCatalogSql(draft),
          redirect: (value) => redirectedCategory(value, draft),
        },
      )}
    ), offered AS (
      SELECT f.*,
        suggested.id AS suggestion_id,
        suggested."suggestionProducer" AS suggestion_producer,
        suggested."suggestionConfidence" AS suggestion_confidence,
        suggested."suggestionEvidenceCount" AS suggestion_evidence_count
      FROM candidates f LEFT JOIN suggested ON suggested."expenseId" = f."expenseId"
    )`;

/** Expenses with any saved suggestion naming one of these categories. A
 * superset: an older answer or a decided line may match too. */
export const expensesSuggestedIntoSql = (
  categoryIds: readonly SpendingCategoryId[],
): SQL => sql`SELECT e.id FROM "Answer" a
  JOIN "Expense" e ON a."recordKey" = 'expense:' || e.id::text
  WHERE ${categoryAnswerSql}
    AND ${mergedCategorySql(sql`(a.output->'proposal'->>'value')`)} = ANY(${uuidArrayParam(categoryIds)})`;

/** Stored Purchase defaults are inputs; derived Purchase summaries never are. */
function expenseSpendingCategoryChoiceSql(
  alias: string,
  draft?: ExpenseSpendingCategoryResolutionDraft,
  ignoreOverride = false,
  source?: SQL,
): SQL {
  const productId = column(alias, "productId");
  const purchaseId = column(alias, "purchaseId");
  const principal = sql`${column(alias, "lineKind")} = ${principalLine}`;
  const storedId = ignoreOverride
    ? sql`NULL::uuid`
    : sql`CASE WHEN ${principal} THEN ${storedExpenseSpendingCategorySql(alias, draft)} ELSE NULL::uuid END`;
  const categoryCatalog = spendingCategoryCatalogSql(draft);
  const vendorProfile = projectedValue("v", "spendingProfile", draft?.vendors);
  const vendorTarget = redirectedCategory(
    projectedValue("v", "defaultSpendingCategoryId", draft?.vendors),
    draft,
  );
  const unclassified = sql`${column(alias, "lineKind")} = ${sqlEnumConstant(expenseLineKindSchema, expenseLineKindSchema.enum.unclassified)}`;
  const suggestions = readsSuggestions(draft);
  const productCategory = projectedValue("g", "categoryId", draft?.products);
  const food = source
    ? sql`COALESCE(category_feature.feature = ${foodFeature}, FALSE)`
    : sql`COALESCE((SELECT a.feature = ${foodFeature} FROM ancestors a WHERE a.feature IS NOT NULL ORDER BY a.depth LIMIT 1),FALSE)`;
  const categoryId = sql`(SELECT ${projectedValue("g", "categoryId", draft?.products)} FROM "Product" g WHERE g.id=${productId} AND ${notDeleted("g")})`;
  return sql`WITH RECURSIVE ancestors AS (
      ${productCategorySpendingAncestorsSql(
        source ? undefined : categoryId,
        draft,
      )}
    ), mapping AS (
      ${
        source
          ? sql`SELECT DISTINCT ON (a."rootId") a.* FROM ancestors a WHERE a."spendingCategoryMode"<>${inheritMode} ORDER BY a."rootId", a.depth`
          : sql`SELECT a.* FROM ancestors a WHERE a."spendingCategoryMode"<>${inheritMode} ORDER BY a.depth LIMIT 1`
      }
    ), ${
      source
        ? sql`category_feature AS (
      SELECT DISTINCT ON (a."rootId") a."rootId", a.feature FROM ancestors a
      WHERE a.feature IS NOT NULL ORDER BY a."rootId", a.depth
    ),`
        : sql``
    } facts AS (
      SELECT ${source || suggestions ? sql`${column(alias, "id")} AS "expenseId",` : sql``}
        ${principal} AS principal, ${unclassified} AS unclassified, ${productId} AS product_id,
        g.id AS live_product_id, ${productCategory} AS product_category_id,
        override_category.id AS override_id,override_category.shortcode AS override_code,
        p.id AS purchase_id,p.shortcode AS purchase_code,COALESCE(p."displayLabel",p."orderId") AS purchase_name,
        purchase_category.id AS purchase_category_id,purchase_category.shortcode AS purchase_category_code,p."spendingCategoryOrigin" AS purchase_category_origin,
        m."spendingCategoryMode" AS mapping_mode,m.shortcode AS mapping_code,m.name AS mapping_name,
        mapped_category.id AS mapped_id,
        v.id AS vendor_id,v.shortcode AS vendor_code,v.name AS vendor_name,${vendorProfile} AS profile,
        vendor_category.id AS vendor_category_id,vendor_category.shortcode AS vendor_category_code,
        ${food} AS food
      FROM ${source ? sql`${source} ${sql.identifier(alias)}` : sql`(VALUES (1)) seed(n)`}
      LEFT JOIN "Product" g ON g.id=${productId} AND ${notDeleted("g")}
      ${
        draft?.prospectivePurchase
          ? sql`LEFT JOIN (SELECT NULL::uuid AS id, NULL::text AS shortcode,
            ${draft.prospectivePurchase.name}::text AS "displayLabel", NULL::text AS "orderId",
            ${draft.prospectivePurchase.vendorId}::uuid AS "vendorId", NULL::uuid AS "spendingCategoryId",
            NULL::text AS "spendingCategoryOrigin") p ON TRUE`
          : sql`LEFT JOIN "Purchase" p ON p.id=${purchaseId} AND ${notDeleted("p")}`
      }
      LEFT JOIN "Vendor" v ON v.id=p."vendorId" AND ${notDeleted("v")}
      LEFT JOIN mapping m ON ${source ? sql`m."rootId"=${productCategory}` : sql`TRUE`}
      ${source ? sql`LEFT JOIN category_feature ON category_feature."rootId"=${productCategory}` : sql``}
      LEFT JOIN ${categoryCatalog} override_category ON override_category.id=${storedId} AND ${notDeleted("override_category")}
      LEFT JOIN ${categoryCatalog} purchase_category ON ${purchaseCategoryInputSql("p", "purchase_category", draft)}
      LEFT JOIN ${categoryCatalog} mapped_category ON mapped_category.id=m."spendingCategoryId" AND ${notDeleted("mapped_category")}
      LEFT JOIN ${categoryCatalog} vendor_category ON vendor_category.id=${vendorTarget} AND ${notDeleted("vendor_category")}
    ), eligibility AS (
      SELECT f.*,
        f.principal AND COALESCE(mapping_mode<>${blockedMode},TRUE) AND food AND COALESCE(profile IN (${restaurantProfile},${coffeeShopProfile}),FALSE) AS context_eligible,
        f.principal AND (COALESCE(mapping_mode=${blockedMode},FALSE) OR NOT food OR COALESCE(profile IN (${mixedRetail},${foodRetail}),FALSE)) AS mapping_eligible,
        f.principal AND COALESCE(mapping_mode<>${blockedMode},TRUE) AND COALESCE(profile=${sqlEnumConstant(vendorSpendingProfile, vendorSpendingProfile.enum.single_category)} OR (f.product_id IS NULL AND profile IN (${foodRetail},${restaurantProfile},${coffeeShopProfile})) OR (f.live_product_id IS NOT NULL AND f.product_category_id IS NULL AND profile=${foodRetail}),FALSE) AS merchant_eligible
      FROM facts f
    ), candidates AS (
      SELECT f.*,
        CASE WHEN context_eligible THEN vendor_category_id END AS context_id,
        CASE WHEN mapping_mode=${mappedMode} AND mapping_eligible THEN mapped_id END AS product_mapping_id,
        CASE WHEN merchant_eligible THEN vendor_category_id END AS merchant_id
      FROM eligibility f
    ), ${suggestions ? sql`${suggestionSql(draft)}, ` : sql``}chosen AS (
      SELECT f.*,
        CASE WHEN f.unclassified THEN NULL::uuid ELSE ${chainValueSql("expense", "spendingCategoryId", categoryChainInputs(), { skip: suggestions ? [] : ["suggestion"] })} END AS category_id,
        CASE WHEN f.unclassified THEN NULL::uuid ELSE ${chainValueSql("expense", "spendingCategoryId", categoryChainInputs(), { skip: ["override", "suggestion"] })} END AS fallback_id
      FROM ${suggestions ? sql`offered` : sql`candidates`} f
    )`;
}

/**
 * Each declared rung's guarded candidate over the choice relation `f`
 * (`offered` or `chosen`), with the record its explanation names. The
 * eligibility guards live in the `eligibility` relation above; the chain
 * declaration (`expense.spendingCategoryId.resolution.chain`) owns the order,
 * labels, and named records.
 */
const categoryChainInputs = (
  draft?: ExpenseSpendingCategoryResolutionDraft,
): ChainInputs<"expense", "spendingCategoryId"> => {
  const vendor = { code: sql`f.vendor_code`, name: sql`f.vendor_name` };
  const mapping = { code: sql`f.mapping_code`, name: sql`f.mapping_name` };
  return {
    override: {
      value: sql`f.override_id`,
      ref: { code: sql`c.shortcode`, name: sql`c.name` },
    },
    context: { value: sql`f.context_id`, ref: vendor },
    mapping: { value: sql`f.product_mapping_id`, ref: mapping },
    purchase: {
      value: sql`CASE WHEN f.principal THEN f.purchase_category_id END`,
      ref: { code: sql`f.purchase_code`, name: sql`f.purchase_name` },
      labelField: sql`f.purchase_category_origin`,
    },
    merchant: { value: sql`f.merchant_id`, ref: vendor },
    blocked: {
      value: sql`COALESCE(f.mapping_mode=${blockedMode},FALSE)`,
      ref: mapping,
    },
    suggestion: {
      value: readsSuggestions(draft) ? sql`f.suggestion_id` : sql`NULL::uuid`,
    },
  };
};

/** Both the canonical resolution and its override-free evidence name the
 * source selected by the choice relation, including a block with no value. */
const expenseCategorySourceSql = (
  draft?: ExpenseSpendingCategoryResolutionDraft,
): SQL =>
  chainSourceEntitySql(
    "expense",
    "spendingCategoryId",
    categoryChainInputs(draft),
  );

export function expenseSpendingCategoryResolutionSql(
  alias: string,
  draft?: ExpenseSpendingCategoryResolutionDraft,
  ignoreOverride = false,
): SQL {
  const categoryCatalog = spendingCategoryCatalogSql(draft);
  return sql`(${expenseSpendingCategoryChoiceSql(alias, draft, ignoreOverride)}
    SELECT jsonb_build_object(
      'categoryId',c.id,'fallbackCategoryId',fallback.id,
      'mode',CASE WHEN f.override_id IS NOT NULL THEN ${explicitResolution} WHEN c.id IS NOT NULL THEN ${inheritResolution} ELSE ${noResolution} END,
      'storedValue',f.override_code,'value',c.shortcode,'fallbackValue',fallback.shortcode,
      'source',${chainSourceLabelSql("expense", "spendingCategoryId", categoryChainInputs(draft), noResolution)},
      'emptyReason',CASE WHEN c.id IS NULL AND f.mapping_mode=${blockedMode} THEN ${sqlEnumConstant(fieldEmptyReason, fieldEmptyReason.enum.blocked)} ELSE ${sqlEnumConstant(fieldEmptyReason, fieldEmptyReason.enum.unset)} END,
      'sourceEntity',${expenseCategorySourceSql(draft)},
      'matchesFallback',c.id IS NOT DISTINCT FROM fallback.id,'canReset',f.override_id IS NOT NULL)
    FROM chosen f LEFT JOIN ${categoryCatalog} c ON c.id=f.category_id
      LEFT JOIN ${categoryCatalog} fallback ON fallback.id=f.fallback_id
  )`;
}

const categoryEvidenceKind = z.enum([
  "context",
  "mapping",
  "purchase",
  "merchant",
]);

const categoryEvidenceSchema = z.object({
  repeat: z
    .object({
      source: fieldResolutionSchema.shape.sourceEntity,
      category: z.string().nullable(),
      count: z.number(),
    })
    .nullable(),
  steps: z.array(
    z.object({
      kind: categoryEvidenceKind,
      ref: fieldResolutionSchema.shape.sourceEntity.unwrap(),
      value: z.json(),
      assigned: z.boolean(),
      applicable: z.boolean(),
    }),
  ),
  fallbackSource: fieldResolutionSchema.shape.sourceEntity,
  /** The saved suggestion, when nothing real decides the category. */
  suggestion: z.string().nullable(),
  suggestionProducer: answerProducer.nullable(),
  suggestionConfidence: z.number().nullable(),
  suggestionEvidenceCount: z.number().int().nullable(),
});

/** Explanation-only projection: all alternatives use the choice relation's
 * eligibility, while scalar and bulk reads never build this JSON or ladder.
 * The supplied Database retains the explanation operation's read snapshot. */
export async function loadExpenseSpendingCategoryEvidence(
  db: Database,
  shortcode: string,
) {
  const result = await unwrapDb(db).execute(
    sql`
    SELECT (${expenseSpendingCategoryChoiceSql("e", undefined, true)}
      SELECT jsonb_build_object(
        'fallbackSource',${expenseCategorySourceSql()},
        'suggestion',(SELECT s.shortcode FROM "SpendingCategory" s WHERE s.id=f.suggestion_id),
        'suggestionProducer',CASE WHEN f.suggestion_id IS NULL THEN NULL ELSE f.suggestion_producer END,
        'suggestionConfidence',CASE WHEN f.suggestion_id IS NULL THEN NULL ELSE f.suggestion_confidence::double precision END,
        'suggestionEvidenceCount',CASE WHEN f.suggestion_id IS NULL THEN NULL ELSE f.suggestion_evidence_count END,
        'repeat',(SELECT jsonb_build_object(
          'source',CASE WHEN example.id IS NOT NULL THEN jsonb_build_object(
            'entityKind',${sqlEnumConstant(fieldResolutionSourceSchema.shape.entityKind, fieldResolutionSourceSchema.shape.entityKind.enum.expense)},
            'entityId',example.shortcode,${"name"}::text,example.name) END,
          'category',matched.shortcode,'count',r."categoryCount")
          FROM (${expenseCategoryRepeatsSql(undefined, sql`e.id`)}) r
          LEFT JOIN "Expense" example ON example.shortcode=r."sourceCode"
          LEFT JOIN "SpendingCategory" matched ON matched.id=r."spendingCategoryId"),
        'steps',(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          ${"kind"}::text,step.kind,'ref',jsonb_build_object('entityKind',step.entity,'entityId',step.code,${"name"}::text,step.name),
          'value',step.value,${"assigned"}::text,step.assigned,'applicable',step.applicable
        ) ORDER BY step.position,step.depth),'[]'::jsonb) FROM (
          SELECT 0 AS position,0 AS depth,${sqlEnumConstant(categoryEvidenceKind, categoryEvidenceKind.enum.context)} AS kind,${sqlEnumConstant(fieldResolutionSourceSchema.shape.entityKind, fieldResolutionSourceSchema.shape.entityKind.enum.vendor)} AS entity,f.vendor_code AS code,f.vendor_name AS name,
            to_jsonb(f.vendor_category_code) AS value,f.vendor_category_id IS NOT NULL AS assigned,f.context_eligible AS applicable
          WHERE f.vendor_id IS NOT NULL
          UNION ALL
          SELECT 1,a.depth,${sqlEnumConstant(categoryEvidenceKind, categoryEvidenceKind.enum.mapping)},${sqlEnumConstant(fieldResolutionSourceSchema.shape.entityKind, fieldResolutionSourceSchema.shape.entityKind.enum.productCategory)},a.shortcode,a.name,
            jsonb_build_object('mode',a."spendingCategoryMode",'category',ac.shortcode),a."spendingCategoryMode"<>${inheritMode},f.mapping_eligible
          FROM ancestors a LEFT JOIN "SpendingCategory" ac ON ac.id=a."spendingCategoryId" AND ${notDeleted("ac")}
          UNION ALL
          SELECT 2,0,${sqlEnumConstant(categoryEvidenceKind, categoryEvidenceKind.enum.purchase)},${sqlEnumConstant(fieldResolutionSourceSchema.shape.entityKind, fieldResolutionSourceSchema.shape.entityKind.enum.purchase)},f.purchase_code,f.purchase_name,
            to_jsonb(f.purchase_category_code),f.purchase_category_id IS NOT NULL,f.principal
          WHERE f.purchase_id IS NOT NULL
          UNION ALL
          SELECT 3,0,${sqlEnumConstant(categoryEvidenceKind, categoryEvidenceKind.enum.merchant)},${sqlEnumConstant(fieldResolutionSourceSchema.shape.entityKind, fieldResolutionSourceSchema.shape.entityKind.enum.vendor)},f.vendor_code,f.vendor_name,
            to_jsonb(f.vendor_category_code),f.vendor_category_id IS NOT NULL,f.merchant_eligible
          WHERE f.vendor_id IS NOT NULL
        ) step)
      ) FROM chosen f LEFT JOIN "SpendingCategory" c ON c.id=f.category_id
    ) AS evidence
    FROM "Expense" e WHERE e.shortcode=${shortcode} AND ${notDeleted("e")}`,
    "objects",
  );
  if (!result[0]) return null;
  const parsed = categoryEvidenceSchema.parse(result[0].evidence);
  return {
    ...parsed,
    suggestionSource:
      parsed.suggestionProducer === null
        ? null
        : parsed.suggestionProducer === answerProducer.enum.source
          ? ("history" as const)
          : ("model" as const),
  };
}

/** The category reports and records show, including a saved AI suggestion. */
export const effectiveExpenseSpendingCategorySql = (
  alias: string,
  draft?: ExpenseSpendingCategoryResolutionDraft,
): SQL =>
  sql`(${expenseSpendingCategoryChoiceSql(alias, draft)} SELECT category_id FROM chosen)`;

/** The category a person, mapping or default decided. Policies that refuse a
 * write, exempt a line or create a record read this one: an AI suggestion
 * must not decide any of those. */
export const decidedExpenseSpendingCategorySql = (alias: string): SQL =>
  effectiveExpenseSpendingCategorySql(alias, { withoutSuggestions: true });

/** One decided category per input Expense (never reading suggestions), plus
 * whether a Product Category mapping explicitly blocks categorization.
 * History evidence also skips both rungs that read the Vendor default. */
export const decidedExpenseSpendingCategoriesSql = (
  source: SQL,
  { skipVendorDefaults = false }: { skipVendorDefaults?: boolean } = {},
): SQL => {
  const skip: readonly ("context" | "merchant" | "suggestion")[] =
    skipVendorDefaults ? ["context", "merchant", "suggestion"] : ["suggestion"];
  return sql`${expenseSpendingCategoryChoiceSql("e", { withoutSuggestions: true }, false, source)}
  SELECT "expenseId",
    CASE WHEN unclassified THEN NULL::uuid
      ELSE ${chainValueSql("expense", "spendingCategoryId", categoryChainInputs({ withoutSuggestions: true }), { skip })} END AS "spendingCategoryId",
    COALESCE(mapping_mode = ${blockedMode}, FALSE) AS blocked
  FROM chosen f`;
};

/** One category per input Expense, using the same choice policy as scalar and
 * explanation reads, and whether it is only a saved suggestion. The relation supplies Expense identity and policy inputs. */
export const effectiveExpenseSpendingCategoriesSql = (
  source: SQL,
  draft?: ExpenseSpendingCategoryResolutionDraft,
): SQL => sql`${expenseSpendingCategoryChoiceSql("e", draft, false, source)}
  SELECT "expenseId", category_id AS "spendingCategoryId",
    category_id IS NOT NULL AND override_id IS NULL AND fallback_id IS NULL AS suggested
  FROM chosen`;

/** Each principal line in `source` that no person, mapping or default has
 * categorized, with the saved suggestion it shows, if any. */
export const unconfirmedExpenseCategoriesSql = (
  source: SQL,
): SQL => sql`${expenseSpendingCategoryChoiceSql("e", undefined, false, source)}
  SELECT "expenseId", category_id AS "suggestedCategoryId",
    CASE WHEN category_id IS NOT NULL THEN suggestion_producer END AS "suggestionProducer",
    CASE WHEN category_id IS NOT NULL THEN suggestion_confidence END AS "suggestionConfidence"
  FROM chosen WHERE principal AND override_id IS NULL AND fallback_id IS NULL`;

/** Count resettable overrides using the same batched choices as expense reports. */
export const redundantExpenseCategoriesSql = (): SQL => sql`(
  ${expenseSpendingCategoryChoiceSql(
    "e",
    { withoutSuggestions: true },
    false,
    sql`(SELECT * FROM "Expense" line WHERE ${notDeleted("line")} AND line."spendingCategoryId" IS NOT NULL)`,
  )}
  SELECT count(*)::int FROM chosen WHERE override_id = fallback_id
)`;

export const fallbackExpenseSpendingCategorySql = (alias: string): SQL =>
  sql`(${expenseSpendingCategoryChoiceSql(alias, { withoutSuggestions: true }, true)} SELECT category_id FROM chosen)`;
export const parseExpenseCategoryResolution = (
  value: unknown,
): FieldResolution => fieldResolutionSchema.parse(value);

type AggregateExpenseDraft = {
  purchaseId: PurchaseId | null;
  vendorId: VendorId | null;
  spendingCategoryId: SpendingCategoryId | null;
  name: string;
};

/**
 * The category each prospective principal aggregate Expense would resolve to,
 * read in one statement and returned in input order. A draft without a
 * Purchase reads its prospective Purchase's Vendor and name.
 */
export async function resolveAggregateExpenseCategories(
  db: Database,
  drafts: readonly AggregateExpenseDraft[],
): Promise<FieldResolution[]> {
  if (!drafts.length) return [];
  const rows = requestedRows(
    drafts.map((draft, ordinal) => ({ ordinal, ...draft })),
    {
      ordinal: "int",
      purchaseId: "uuid",
      vendorId: "uuid",
      spendingCategoryId: "uuid",
      name: "text",
    },
    "draft",
  );
  const result = await unwrapDb(db).execute(
    sql`
    WITH candidate AS (SELECT ${rows.col("ordinal")} AS ordinal,
      ${principalLine}::text AS "lineKind", NULL::uuid AS "productId",
      ${rows.col("purchaseId")} AS "purchaseId", ${rows.col("spendingCategoryId")} AS "spendingCategoryId",
      ${rows.col("vendorId")} AS "vendorId", ${rows.col("name")} AS name
      FROM ${rows.from})
    SELECT candidate.ordinal, CASE WHEN candidate."purchaseId" IS NULL
      THEN ${expenseSpendingCategoryResolutionSql("candidate", {
        prospectivePurchase: {
          vendorId: sql`candidate."vendorId"`,
          name: sql`candidate.name`,
        },
      })}
      ELSE ${expenseSpendingCategoryResolutionSql("candidate", { withoutSuggestions: true })} END AS resolution
    FROM candidate ORDER BY candidate.ordinal`,
    "objects",
  );
  return drafts.map((_, index) =>
    parseExpenseCategoryResolution(result[index]?.resolution),
  );
}

const classificationPolicySql = (): SQL => sql`jsonb_build_object(
      'categories',(SELECT jsonb_agg(jsonb_build_array(id,name,"parentId") ORDER BY id) FROM "SpendingCategory" WHERE ${notDeleted("SpendingCategory")}),
      'mappings',(SELECT jsonb_agg(jsonb_build_array(id,"parentId",feature,"spendingCategoryMode","spendingCategoryId") ORDER BY id) FROM "ProductCategory" WHERE ${notDeleted("ProductCategory")}),
      'vendors',(SELECT jsonb_agg(jsonb_build_array(id,"spendingProfile","defaultSpendingCategoryId") ORDER BY id) FROM "Vendor" WHERE ${notDeleted("Vendor")}))`;

/** The policy hash stored with a review, so its value must never change. */
export async function spendingClassificationRevision(
  db: Database,
): Promise<string> {
  const result = await unwrapDb(db).execute(
    sql`SELECT ${classificationPolicySql()} AS policy`,
    "objects",
  );
  const policy = z.object({ policy: z.json() }).parse(result[0]).policy;
  return sha256Hex(JSON.stringify(policy));
}

/** Changes with the same policy, but hashed in Postgres: the policy names
 * every Vendor, too much to send for each record's evidence. */
export async function spendingClassificationDigest(
  db: Database,
): Promise<string> {
  const result = await unwrapDb(db).execute(
    sql`SELECT encode(sha256(convert_to(${classificationPolicySql()}::text, 'UTF8')), 'hex') AS digest`,
    "objects",
  );
  return z.object({ digest: z.string() }).parse(result[0]).digest;
}
