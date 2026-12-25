import { BASELINE_GUESS_PROBABILITY } from "@cubby/schemas/ai-evaluation";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  answerProducer,
  decisionChannel,
  decisionKind,
  recordScopeKey,
} from "@cubby/schemas/field-provenance";
import { parseEntityId, type ExpenseId } from "@cubby/schemas/identifiers";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { purchaseSpendingCategoryOrigin } from "@cubby/schemas/purchase-fields";
import {
  spendingCategoryMappingMode,
  vendorSpendingProfile,
} from "@cubby/schemas/spending-classification";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { isPaymentAppVendorName } from "~/domains/financial-transaction/server/policy/p2p-stored-value";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { actualExpenseSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { answer } from "~/server/db/tables/field-provenance";
import { requestDerivedRefresh } from "~/server/generic/derived/repo/write-capture";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import {
  buildHistoryAnswerOutput,
  HISTORY_ITEMIZED_ORDER_WEIGHT,
  HISTORY_SET_LINE_WEIGHT,
  historySuggestionChanged,
  roundProbabilityToNearest5Percent,
  scoreHistorySuggestion,
  type HistoryEvidencePoint,
} from "../policy/history-category-suggestion";
import { decidedExpenseSpendingCategoriesSql } from "./expense-category-resolution";
import {
  HISTORY_CATEGORY_SUGGESTION_FEATURE,
  HISTORY_CATEGORY_SUGGESTION_PROMPT_VERSION,
} from "./expense-category-suggestion-sql";

/** Bounded number of candidate expenses scanned per batch page. */
const DEFAULT_HISTORY_SUGGESTION_BATCH_SIZE = 2_500;
/** Sentinel sort key so vendorless lines sort deterministically after all vendors. */
const NULL_VENDOR_SORT_KEY = "ffffffff-ffff-ffff-ffff-ffffffffffff";

const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);
const foodFeature = sqlEnumConstant(
  productCategoryFeature,
  productCategoryFeature.enum.food,
);
const inheritMode = sqlEnumConstant(
  spendingCategoryMappingMode,
  spendingCategoryMappingMode.enum.inherit,
);
const mappedMode = sqlEnumConstant(
  spendingCategoryMappingMode,
  spendingCategoryMappingMode.enum.mapped,
);
const foodRetail = sqlEnumConstant(
  vendorSpendingProfile,
  vendorSpendingProfile.enum.food_retail,
);
const mixedRetail = sqlEnumConstant(
  vendorSpendingProfile,
  vendorSpendingProfile.enum.mixed_retail,
);
const sourceOrigin = sqlEnumConstant(
  purchaseSpendingCategoryOrigin,
  purchaseSpendingCategoryOrigin.enum.source,
);
const historyProducer = sqlEnumConstant(
  answerProducer,
  answerProducer.enum.source,
);
const vetoChannel = sqlEnumConstant(decisionChannel, decisionChannel.enum.veto);
const vetoed = sqlEnumConstant(decisionKind, decisionKind.enum.veto);

const targetBatchRowSchema = z.object({
  scannedCount: z.coerce.number().int().nonnegative(),
  lastScannedId: z.string().nullable(),
  expenseId: z.string().nullable(),
  purchaseId: z.string().nullable(),
  canonicalVendorId: z.string().nullable(),
  canonicalVendorName: z.string().nullable(),
  costMinor: z.string().nullable(),
  targetDate: z.string().nullable(),
});

const evidencePointRowSchema = z.object({
  canonicalVendorId: z.string(),
  purchaseId: z.string(),
  categoryId: z.string(),
  amountMinor: z.string(),
  pointDate: z.string().nullable(),
  weight: z.coerce.number().int().positive(),
  assignable: z.boolean(),
});

const vetoRowSchema = z.object({
  expenseId: z.string(),
  categoryId: z.string().nullable(),
});

const priorHistoryRowSchema = z.object({
  expenseId: z.string(),
  inputHash: z.string(),
  output: z.unknown(),
});

/**
 * Set-based batch query for one keyset page of qualifying target expenses:
 * live, non-future principal lines whose decided category is null (not
 * blocked). Lines without a live seller or at a payment-app seller stay in:
 * they get no evidence, so any earlier guess is retired. A model pick does not
 * exclude a line, because the pick may be vetoed or name a category that is
 * gone.
 */
export function selectHistorySuggestionTargetBatchSql(
  afterId: ExpenseId | null,
  batchSize: number,
): SQL {
  const vendorSortKey = sql`COALESCE(p."vendorId", ${NULL_VENDOR_SORT_KEY}::uuid)`;
  return sql`
    WITH ${
      afterId
        ? sql`cursor_pos AS MATERIALIZED (
      SELECT
        ${vendorSortKey} AS "vendorSortKey",
        e.id AS "expenseId"
      FROM "Expense" e
      LEFT JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
      WHERE e.id = ${afterId}::uuid
    ),
    `
        : sql``
    }live_sc AS MATERIALIZED (
      SELECT id FROM "SpendingCategory" WHERE ${notDeleted("SpendingCategory")}
    ),
    page AS MATERIALIZED (
      SELECT
        e.id,
        e."lineKind",
        e."productId",
        e."purchaseId",
        e."spendingCategoryId",
        e."costMinor",
        e.date AS "expenseDate",
        p.date AS "purchaseDate",
        p."vendorId" AS "rawVendorId",
        ${vendorSortKey} AS "vendorSortKey"
      FROM "Expense" e
      LEFT JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN live_sc override_sc ON override_sc.id = e."spendingCategoryId"
      WHERE ${notDeleted("e")}
        AND ${sql.raw(actualExpenseSql("e"))}
        AND e."lineKind" = ${principalLine}
        AND override_sc.id IS NULL
        ${
          afterId
            ? sql`AND (${vendorSortKey}, e.id) > (SELECT "vendorSortKey", "expenseId" FROM cursor_pos)`
            : sql``
        }
      ORDER BY ${vendorSortKey}, e.id
      LIMIT ${batchSize}
    ),
    page_bounds AS (
      SELECT
        count(*)::int AS "scannedCount",
        (SELECT id::text FROM page ORDER BY "vendorSortKey" DESC, id DESC LIMIT 1) AS "lastScannedId"
      FROM page
    ),
    -- Materialized: inlined, a plan may resolve the whole page once per row.
    decided AS MATERIALIZED (
      ${decidedExpenseSpendingCategoriesSql(sql`page`)}
    ),
    undecided_raw AS MATERIALIZED (
      SELECT
        p.id AS "expenseId",
        p."purchaseId",
        p."rawVendorId",
        p."costMinor"::text AS "costMinor",
        COALESCE(p."purchaseDate", p."expenseDate")::text AS "targetDate"
      FROM page p
      JOIN decided d ON d."expenseId" = p.id
      WHERE d."spendingCategoryId" IS NULL AND NOT d.blocked
    ),
    undecided_vendors AS MATERIALIZED (
      SELECT
        rv."rawVendorId",
        cv.id AS "canonicalVendorId",
        cv.name AS "canonicalVendorName"
      FROM (
        SELECT DISTINCT "rawVendorId"
        FROM undecided_raw
        WHERE "rawVendorId" IS NOT NULL
      ) rv
      LEFT JOIN "Entity" ve ON ve.id = rv."rawVendorId"
      LEFT JOIN "Vendor" cv
        ON cv.id = COALESCE(ve."mergedIntoId", rv."rawVendorId")
        AND ${notDeleted("cv")}
    ),
    undecided AS (
      SELECT
        u."expenseId",
        u."purchaseId",
        uv."canonicalVendorId",
        uv."canonicalVendorName",
        u."costMinor",
        u."targetDate"
      FROM undecided_raw u
      LEFT JOIN undecided_vendors uv ON uv."rawVendorId" = u."rawVendorId"
    )
    SELECT
      pb."scannedCount",
      pb."lastScannedId",
      u."expenseId",
      u."purchaseId",
      u."canonicalVendorId",
      u."canonicalVendorName",
      u."costMinor",
      u."targetDate"
    FROM page_bounds pb
    LEFT JOIN undecided u ON TRUE
    ORDER BY u."expenseId"`;
}

/**
 * Set-based evidence query for a batch's canonical sellers, following vendor
 * and category merges:
 * (a) itemized orders (weight 1): one point per purchase from live, non-future
 *     principal lines with a Product, resolved without suggestions or the
 *     rungs that read the Vendor default (`context`, `merchant`);
 * (b) set lines (weight 3): each live, non-future principal line with no
 *     Product and an explicit `spendingCategoryId` on the line.
 */
export function selectSellerHistoryEvidenceSql(
  canonicalVendorIds: readonly string[],
): SQL {
  return sql`
    WITH RECURSIVE vendor_map AS MATERIALIZED (
      SELECT vid AS "vendorId", vid AS "canonicalVendorId"
      FROM unnest(${uuidArrayParam(canonicalVendorIds)}) AS vid
      UNION
      SELECT ent.id AS "vendorId", ent."mergedIntoId" AS "canonicalVendorId"
      FROM "Entity" ent
      WHERE ent."mergedIntoId" = ANY(${uuidArrayParam(canonicalVendorIds)})
    ),
    vendor_profiles AS MATERIALIZED (
      SELECT
        vm."vendorId",
        vm."canonicalVendorId",
        v."spendingProfile" AS profile
      FROM vendor_map vm
      LEFT JOIN "Vendor" v ON v.id = vm."vendorId" AND ${notDeleted("v")}
    ),
    vendor_purchases AS MATERIALIZED (
      SELECT
        p.id AS "purchaseId",
        vp."canonicalVendorId",
        p.date AS "purchaseDate",
        vp.profile,
        CASE
          WHEN p."spendingCategoryOrigin" <> ${sourceOrigin}
            THEN p."spendingCategoryId"
        END AS "purchaseCategoryId"
      FROM vendor_profiles vp
      JOIN "Purchase" p ON p."vendorId" = vp."vendorId" AND ${notDeleted("p")}
    ),
    vendor_expenses AS MATERIALIZED (
      SELECT
        e.id AS "expenseId",
        e."purchaseId",
        e."productId",
        e."spendingCategoryId",
        e."costMinor",
        e.date,
        vp."canonicalVendorId",
        vp."purchaseDate",
        vp.profile,
        vp."purchaseCategoryId"
      FROM vendor_purchases vp
      JOIN "Expense" e ON e."purchaseId" = vp."purchaseId"
        AND ${notDeleted("e")}
        AND ${sql.raw(actualExpenseSql("e"))}
        AND e."lineKind" = ${principalLine}
      WHERE e."productId" IS NOT NULL
         OR (
           e."productId" IS NULL
           AND e."spendingCategoryId" IS NOT NULL
           AND COALESCE(e."costMinor", 0) <> 0
         )
    ),
    live_spending_categories AS MATERIALIZED (
      SELECT id, "groupOnly"
      FROM "SpendingCategory"
      WHERE ${notDeleted("SpendingCategory")}
    ),
    needed_products AS (
      SELECT DISTINCT e."productId" AS id
      FROM vendor_expenses e
      LEFT JOIN live_spending_categories ov ON ov.id = e."spendingCategoryId"
      WHERE e."productId" IS NOT NULL AND ov.id IS NULL
    ),
    product_cats AS MATERIALIZED (
      SELECT g.id AS "productId", g."categoryId"
      FROM "Product" g
      WHERE ${notDeleted("g")}
        AND g."categoryId" IS NOT NULL
        AND g.id IN (SELECT id FROM needed_products)
    ),
    ancestors AS (
      SELECT
        c.id AS "rootId",
        c.id,
        c."parentId",
        c.feature,
        c."spendingCategoryMode",
        c."spendingCategoryId",
        0 AS depth,
        ARRAY[c.id] AS visited
      FROM "ProductCategory" c
      WHERE ${notDeleted("c")}
        AND c.id IN (SELECT DISTINCT "categoryId" FROM product_cats)
      UNION ALL
      SELECT
        a."rootId",
        c.id,
        c."parentId",
        c.feature,
        c."spendingCategoryMode",
        c."spendingCategoryId",
        a.depth + 1,
        a.visited || c.id
      FROM ancestors a
      JOIN "ProductCategory" c ON c.id = a."parentId" AND ${notDeleted("c")}
      WHERE NOT c.id = ANY(a.visited) AND a.depth < 3
    ),
    mapping AS (
      SELECT DISTINCT ON (a."rootId")
        a."rootId",
        a."spendingCategoryMode",
        a."spendingCategoryId"
      FROM ancestors a
      WHERE a."spendingCategoryMode" <> ${inheritMode}
      ORDER BY a."rootId", a.depth
    ),
    category_feature AS (
      SELECT DISTINCT ON (a."rootId")
        a."rootId",
        a.feature
      FROM ancestors a
      WHERE a.feature IS NOT NULL
      ORDER BY a."rootId", a.depth
    ),
    product_mapping AS MATERIALIZED (
      SELECT
        pc."productId",
        m."spendingCategoryMode" AS mapping_mode,
        mc.id AS mapped_id,
        COALESCE(cf.feature = ${foodFeature}, FALSE) AS food
      FROM product_cats pc
      LEFT JOIN mapping m ON m."rootId" = pc."categoryId"
      LEFT JOIN category_feature cf ON cf."rootId" = pc."categoryId"
      LEFT JOIN live_spending_categories mc ON mc.id = m."spendingCategoryId"
    ),
    -- Mirrors decidedExpenseSpendingCategoriesSql(..., { skipVendorDefaults: true })
    -- without re-reading Purchase, Vendor, or repeated Product/Entity rows.
    product_resolved AS MATERIALIZED (
      SELECT
        e."canonicalVendorId",
        e."purchaseId",
        e."costMinor",
        e.date,
        e."purchaseDate",
        COALESCE(
          ov.id,
          CASE
            WHEN pm.mapping_mode = ${mappedMode}
              AND (NOT pm.food OR COALESCE(e.profile IN (${mixedRetail}, ${foodRetail}), FALSE))
              THEN pm.mapped_id
          END,
          pcat.id
        ) AS raw_category_id
      FROM vendor_expenses e
      LEFT JOIN live_spending_categories ov ON ov.id = e."spendingCategoryId"
      LEFT JOIN product_mapping pm ON pm."productId" = e."productId" AND ov.id IS NULL
      LEFT JOIN live_spending_categories pcat ON pcat.id = e."purchaseCategoryId"
      WHERE e."productId" IS NOT NULL
    ),
    used_categories AS (
      SELECT DISTINCT raw_category_id AS id
      FROM product_resolved
      WHERE raw_category_id IS NOT NULL
      UNION
      SELECT DISTINCT e."spendingCategoryId" AS id
      FROM vendor_expenses e
      WHERE e."productId" IS NULL AND e."spendingCategoryId" IS NOT NULL
    ),
    category_redirect AS MATERIALIZED (
      SELECT
        uc.id,
        COALESCE(ce."mergedIntoId", uc.id) AS "canonicalCategoryId"
      FROM used_categories uc
      LEFT JOIN "Entity" ce ON ce.id = uc.id
    ),
    set_lines AS (
      SELECT
        e."canonicalVendorId",
        e."purchaseId",
        cr."canonicalCategoryId" AS "categoryId",
        ABS(COALESCE(e."costMinor", 0))::bigint AS "amountMinor",
        COALESCE(e."purchaseDate", e.date) AS "pointDate",
        ${HISTORY_SET_LINE_WEIGHT}::int AS weight
      FROM vendor_expenses e
      JOIN category_redirect cr ON cr.id = e."spendingCategoryId"
      WHERE e."productId" IS NULL
        AND e."spendingCategoryId" IS NOT NULL
        AND COALESCE(e."costMinor", 0) <> 0
    ),
    itemized_by_category AS (
      SELECT
        pr."canonicalVendorId",
        pr."purchaseId",
        cr."canonicalCategoryId" AS "categoryId",
        SUM(COALESCE(pr."costMinor", 0))::bigint AS "catMinor",
        COALESCE(pr."purchaseDate", MAX(pr.date)) AS "pointDate"
      FROM product_resolved pr
      JOIN category_redirect cr ON cr.id = pr.raw_category_id
      WHERE pr.raw_category_id IS NOT NULL
      GROUP BY
        pr."canonicalVendorId",
        pr."purchaseId",
        cr."canonicalCategoryId",
        pr."purchaseDate"
    ),
    itemized_totals AS (
      SELECT
        "canonicalVendorId",
        "purchaseId",
        ABS(SUM("catMinor"))::bigint AS "amountMinor",
        MAX("pointDate") AS "pointDate"
      FROM itemized_by_category
      GROUP BY "canonicalVendorId", "purchaseId"
      HAVING SUM("catMinor") <> 0
    ),
    itemized_winner AS (
      SELECT DISTINCT ON ("purchaseId")
        "purchaseId",
        "categoryId"
      FROM itemized_by_category
      ORDER BY "purchaseId", ABS("catMinor") DESC, "categoryId" ASC
    ),
    itemized_orders AS (
      SELECT
        it."canonicalVendorId",
        it."purchaseId",
        iw."categoryId",
        it."amountMinor",
        it."pointDate",
        ${HISTORY_ITEMIZED_ORDER_WEIGHT}::int AS weight
      FROM itemized_totals it
      JOIN itemized_winner iw ON iw."purchaseId" = it."purchaseId"
    ),
    all_points AS (
      SELECT * FROM itemized_orders
      UNION ALL
      SELECT * FROM set_lines
    )
    SELECT
      ap."canonicalVendorId",
      ap."purchaseId",
      ap."categoryId",
      ap."amountMinor"::text AS "amountMinor",
      ap."pointDate"::text AS "pointDate",
      ap.weight,
      (sc.id IS NOT NULL AND NOT sc."groupOnly") AS assignable
    FROM all_points ap
    LEFT JOIN live_spending_categories sc ON sc.id = ap."categoryId"`;
}

export type HistorySuggestionPageResult = {
  scanned: number;
  evaluated: number;
  saved: number;
  retired: number;
  nextAfterId: ExpenseId | null;
};

/**
 * Compute and persist changed seller-history category suggestions for one
 * bounded keyset page of qualifying Expenses, skipping evidence for
 * payment-app sellers so any earlier guess is retired, and requesting a
 * derived share refresh only for Expenses whose stored Answer actually
 * changed.
 */
export async function refreshHistoryCategorySuggestionsPage(
  db: Database,
  options: {
    afterId?: ExpenseId | null;
    batchSize?: number;
  } = {},
): Promise<HistorySuggestionPageResult> {
  const afterId = options.afterId ?? null;
  const batchSize = Math.max(
    1,
    Math.trunc(options.batchSize ?? DEFAULT_HISTORY_SUGGESTION_BATCH_SIZE),
  );
  const q = repositoryQueries(db);

  const rawBatch = await q.execute(
    selectHistorySuggestionTargetBatchSql(afterId, batchSize),
    "objects",
  );
  const batchRows = z.array(targetBatchRowSchema).parse(rawBatch);
  const first = batchRows[0];
  if (!first || first.scannedCount === 0) {
    return {
      scanned: 0,
      evaluated: 0,
      saved: 0,
      retired: 0,
      nextAfterId: null,
    };
  }

  const nextAfterId =
    first.scannedCount >= batchSize && first.lastScannedId
      ? parseEntityId("expense", first.lastScannedId)
      : null;

  const targets = batchRows.flatMap((row) =>
    row.expenseId
      ? [
          {
            expenseId: parseEntityId("expense", row.expenseId),
            purchaseId: row.purchaseId,
            canonicalVendorId: isPaymentAppVendorName(row.canonicalVendorName)
              ? null
              : row.canonicalVendorId,
            amountMinor: row.costMinor === null ? null : Number(row.costMinor),
            date: row.targetDate,
          },
        ]
      : [],
  );

  if (targets.length === 0) {
    return {
      scanned: first.scannedCount,
      evaluated: 0,
      saved: 0,
      retired: 0,
      nextAfterId,
    };
  }

  const vendorIds = [
    ...new Set(targets.flatMap((target) => target.canonicalVendorId ?? [])),
  ];
  const targetIds = targets.map((target) => target.expenseId);
  const targetSubjects = targetIds.map((id) => recordScopeKey("expense", id));

  const [rawEvidence, rawVetoes, rawPrior] = await Promise.all([
    vendorIds.length > 0
      ? q.execute(selectSellerHistoryEvidenceSql(vendorIds), "objects")
      : Promise.resolve([]),
    q.execute(
      sql`
        SELECT
          substring(v.subject FROM 9) AS "expenseId",
          COALESCE(
            ce."mergedIntoId",
            CASE WHEN pg_input_is_valid(v.value #>> '{}', 'uuid')
              THEN (v.value #>> '{}')::uuid END
          )::text AS "categoryId"
        FROM "DecisionCurrentState" v
        LEFT JOIN "Entity" ce
          ON ce.id = CASE WHEN pg_input_is_valid(v.value #>> '{}', 'uuid')
            THEN (v.value #>> '{}')::uuid END
        WHERE v.channel = ${vetoChannel}
          AND v.field = 'spendingCategoryId'
          AND v.kind = ${vetoed}
          AND v.subject = ANY(${textArrayParam(targetSubjects)})`,
      "objects",
    ),
    q.execute(
      sql`
        SELECT DISTINCT ON (t.id)
          t.id::text AS "expenseId",
          a."inputHash",
          a.output
        FROM unnest(${uuidArrayParam(targetIds)}) AS t(id)
        JOIN "Answer" a
          ON a."recordKey" = 'expense:' || t.id::text
          AND a.feature = ${HISTORY_CATEGORY_SUGGESTION_FEATURE}
          AND a.producer = ${historyProducer}
          AND a.field = 'spendingCategoryId'
        ORDER BY t.id, a."createdAt" DESC NULLS LAST, a."inputHash" DESC`,
      "objects",
    ),
  ]);

  const evidenceByVendor = new Map<string, HistoryEvidencePoint[]>();
  const assignableCategories = new Set<string>();
  for (const row of z.array(evidencePointRowSchema).parse(rawEvidence)) {
    const list = evidenceByVendor.get(row.canonicalVendorId) ?? [];
    list.push({
      purchaseId: row.purchaseId,
      categoryId: row.categoryId,
      amountMinor: Number(row.amountMinor),
      date: row.pointDate,
      weight: row.weight,
    });
    evidenceByVendor.set(row.canonicalVendorId, list);
    if (row.assignable) assignableCategories.add(row.categoryId);
  }

  const vetoesByExpense = new Map<string, Set<string>>();
  for (const row of z.array(vetoRowSchema).parse(rawVetoes)) {
    if (!row.categoryId) continue;
    const set = vetoesByExpense.get(row.expenseId) ?? new Set<string>();
    set.add(row.categoryId);
    vetoesByExpense.set(row.expenseId, set);
  }

  const priorByExpense = new Map<
    string,
    { inputHash: string; output: unknown }
  >();
  for (const row of z.array(priorHistoryRowSchema).parse(rawPrior)) {
    priorByExpense.set(row.expenseId, {
      inputHash: row.inputHash,
      output: row.output,
    });
  }

  const pendingWrites: {
    expenseId: ExpenseId;
    inputHash: string;
    recordKey: string;
    output: ReturnType<typeof buildHistoryAnswerOutput>;
    retired: boolean;
  }[] = [];

  for (const target of targets) {
    const points = target.canonicalVendorId
      ? (evidenceByVendor.get(target.canonicalVendorId) ?? [])
      : [];
    const score = scoreHistorySuggestion(
      {
        expenseId: target.expenseId,
        purchaseId: target.purchaseId,
        amountMinor: target.amountMinor,
        date: target.date,
        vetoedCategoryIds: vetoesByExpense.get(target.expenseId) ?? new Set(),
      },
      points,
      assignableCategories,
    );
    const prior = priorByExpense.get(target.expenseId);
    if (!historySuggestionChanged(prior?.output ?? null, score)) continue;

    const output = buildHistoryAnswerOutput(score);
    const recordKey = recordScopeKey("expense", target.expenseId);
    const inputHash = await sha256CanonicalJson(
      jsonSnapshot.parse({
        feature: HISTORY_CATEGORY_SUGGESTION_FEATURE,
        promptVersion: HISTORY_CATEGORY_SUGGESTION_PROMPT_VERSION,
        recordKey,
        previousInputHash: prior?.inputHash ?? null,
        outcome: output.outcome,
        categoryId: output.proposal?.value ?? null,
        roundedConfidence:
          output.proposal !== null
            ? roundProbabilityToNearest5Percent(output.proposal.confidence)
            : null,
        aboveBaseline:
          output.proposal !== null
            ? output.proposal.confidence >= BASELINE_GUESS_PROBABILITY
            : false,
      }),
    );
    pendingWrites.push({
      expenseId: target.expenseId,
      inputHash,
      recordKey,
      output,
      retired: score.outcome === "none",
    });
  }

  if (pendingWrites.length === 0) {
    return {
      scanned: first.scannedCount,
      evaluated: targets.length,
      saved: 0,
      retired: 0,
      nextAfterId,
    };
  }

  const written = await withTransactionDatabase(db, async (tx) => {
    const inserted = await repositoryQueries(tx)
      .insert(answer)
      .values(
        pendingWrites.map((entry) => ({
          inputHash: entry.inputHash,
          feature: HISTORY_CATEGORY_SUGGESTION_FEATURE,
          producer: answerProducer.enum.source,
          promptVersion: HISTORY_CATEGORY_SUGGESTION_PROMPT_VERSION,
          output: z.json().parse(entry.output),
          model: null,
          tier: null,
          costMicros: null,
          raw: null,
          askId: null,
          runId: null,
          field: "spendingCategoryId",
          recordKey: entry.recordKey,
          createdAt: sql`clock_timestamp()`,
        })),
      )
      .onConflictDoNothing({ target: answer.inputHash })
      .returning({ inputHash: answer.inputHash });

    const insertedHashes = new Set(inserted.map((row) => row.inputHash));
    const changed = pendingWrites.filter((entry) =>
      insertedHashes.has(entry.inputHash),
    );
    if (changed.length > 0) {
      await requestDerivedRefresh(tx, {
        table: "Expense",
        ids: changed.map((entry) => entry.expenseId),
      });
    }
    return {
      saved: changed.length,
      retired: changed.filter((entry) => entry.retired).length,
    };
  });

  return {
    scanned: first.scannedCount,
    evaluated: targets.length,
    saved: written.saved,
    retired: written.retired,
    nextAfterId,
  };
}
