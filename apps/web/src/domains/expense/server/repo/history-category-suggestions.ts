import {
  BASELINE_GUESS_PROBABILITY,
  suggestionAnswer,
} from "@cubby/schemas/ai-evaluation";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  answerProducer,
  decisionChannel,
  decisionKind,
  recordScopeKey,
} from "@cubby/schemas/field-provenance";
import { parseEntityId, type ExpenseId } from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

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
const DEFAULT_HISTORY_SUGGESTION_BATCH_SIZE = 500;

const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);
const modelProducer = sqlEnumConstant(
  answerProducer,
  answerProducer.enum.model,
);
const historyProducer = sqlEnumConstant(
  answerProducer,
  answerProducer.enum.source,
);
const picked = sqlEnumConstant(suggestionAnswer, suggestionAnswer.enum.pick);
const vetoChannel = sqlEnumConstant(decisionChannel, decisionChannel.enum.veto);
const vetoed = sqlEnumConstant(decisionKind, decisionKind.enum.veto);

const targetBatchRowSchema = z.object({
  scannedCount: z.coerce.number().int().nonnegative(),
  lastScannedId: z.string().nullable(),
  expenseId: z.string().nullable(),
  purchaseId: z.string().nullable(),
  canonicalVendorId: z.string().nullable(),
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
 * live, non-future principal lines with a live purchase & canonical vendor,
 * whose decided category is null (not blocked), and whose latest model answer
 * is not a confident "pick".
 */
export function selectHistorySuggestionTargetBatchSql(
  afterId: ExpenseId | null,
  batchSize: number,
): SQL {
  return sql`
    WITH page AS MATERIALIZED (
      SELECT
        e.id,
        e."lineKind",
        e."productId",
        e."purchaseId",
        e."spendingCategoryId",
        e."costMinor",
        e.date AS "expenseDate",
        p.date AS "purchaseDate",
        cv.id AS "canonicalVendorId"
      FROM "Expense" e
      JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
      LEFT JOIN "Entity" ve ON ve.id = p."vendorId"
      JOIN "Vendor" cv ON cv.id = COALESCE(ve."mergedIntoId", p."vendorId") AND ${notDeleted("cv")}
      LEFT JOIN "SpendingCategory" override_sc
        ON override_sc.id = e."spendingCategoryId" AND ${notDeleted("override_sc")}
      WHERE ${notDeleted("e")}
        AND ${sql.raw(actualExpenseSql("e"))}
        AND e."lineKind" = ${principalLine}
        AND e."purchaseId" IS NOT NULL
        AND override_sc.id IS NULL
        ${afterId ? sql`AND e.id > ${afterId}::uuid` : sql``}
      ORDER BY e.id
      LIMIT ${batchSize}
    ),
    page_bounds AS (
      SELECT count(*)::int AS "scannedCount", max(id::text) AS "lastScannedId"
      FROM page
    ),
    decided AS (
      ${decidedExpenseSpendingCategoriesSql(sql`page`)}
    ),
    undecided AS (
      SELECT
        p.id AS "expenseId",
        p."purchaseId",
        p."canonicalVendorId",
        p."costMinor"::text AS "costMinor",
        COALESCE(p."purchaseDate", p."expenseDate")::text AS "targetDate"
      FROM page p
      JOIN decided d ON d."expenseId" = p.id
      WHERE d."spendingCategoryId" IS NULL AND NOT d.blocked
    ),
    latest_model AS (
      SELECT DISTINCT ON (u."expenseId")
        u."expenseId",
        a.output->>'outcome' AS outcome
      FROM undecided u
      JOIN "Answer" a
        ON a."recordKey" = 'expense:' || u."expenseId"::text
        AND a.feature = 'field-suggestion'
        AND a.producer = ${modelProducer}
        AND a.field = 'spendingCategoryId'
      ORDER BY u."expenseId", a."createdAt" DESC NULLS LAST, a."inputHash" DESC
    )
    SELECT
      pb."scannedCount",
      pb."lastScannedId",
      u."expenseId",
      u."purchaseId",
      u."canonicalVendorId",
      u."costMinor",
      u."targetDate"
    FROM page_bounds pb
    LEFT JOIN (
      SELECT u.*
      FROM undecided u
      LEFT JOIN latest_model lm ON lm."expenseId" = u."expenseId"
      WHERE COALESCE(lm.outcome, '') <> ${picked}
    ) u ON TRUE
    ORDER BY u."expenseId"`;
}

/**
 * Set-based evidence query for a batch's canonical sellers, following vendor
 * and category merges:
 * (a) itemized orders (weight 1): one point per purchase from live, non-future
 *     principal lines with a Product, resolved without suggestions or the
 *     Vendor default (`merchant`) rung;
 * (b) set lines (weight 3): each live, non-future principal line with no
 *     Product and an explicit `spendingCategoryId` on the line.
 */
export function selectSellerHistoryEvidenceSql(
  canonicalVendorIds: readonly string[],
): SQL {
  return sql`
    WITH vendor_map AS MATERIALIZED (
      SELECT vid AS "vendorId", vid AS "canonicalVendorId"
      FROM unnest(${uuidArrayParam(canonicalVendorIds)}) AS vid
      UNION
      SELECT ent.id AS "vendorId", ent."mergedIntoId" AS "canonicalVendorId"
      FROM "Entity" ent
      WHERE ent."mergedIntoId" = ANY(${uuidArrayParam(canonicalVendorIds)})
    ),
    vendor_purchases AS MATERIALIZED (
      SELECT p.id AS "purchaseId", vm."canonicalVendorId", p.date AS "purchaseDate"
      FROM vendor_map vm
      JOIN "Purchase" p ON p."vendorId" = vm."vendorId" AND ${notDeleted("p")}
    ),
    set_lines AS (
      SELECT
        vp."canonicalVendorId",
        vp."purchaseId",
        COALESCE(ce."mergedIntoId", e."spendingCategoryId") AS "categoryId",
        ABS(COALESCE(e."costMinor", 0))::bigint AS "amountMinor",
        COALESCE(vp."purchaseDate", e.date) AS "pointDate",
        ${HISTORY_SET_LINE_WEIGHT}::int AS weight
      FROM vendor_purchases vp
      JOIN "Expense" e ON e."purchaseId" = vp."purchaseId"
        AND ${notDeleted("e")}
        AND ${sql.raw(actualExpenseSql("e"))}
        AND e."lineKind" = ${principalLine}
        AND e."productId" IS NULL
        AND e."spendingCategoryId" IS NOT NULL
      LEFT JOIN "Entity" ce ON ce.id = e."spendingCategoryId"
      WHERE COALESCE(e."costMinor", 0) <> 0
    ),
    product_lines AS MATERIALIZED (
      SELECT e.*, vp."canonicalVendorId", vp."purchaseDate"
      FROM vendor_purchases vp
      JOIN "Expense" e ON e."purchaseId" = vp."purchaseId"
        AND ${notDeleted("e")}
        AND ${sql.raw(actualExpenseSql("e"))}
        AND e."lineKind" = ${principalLine}
        AND e."productId" IS NOT NULL
    ),
    product_decided AS (
      ${decidedExpenseSpendingCategoriesSql(sql`product_lines`, { skipMerchant: true })}
    ),
    itemized_by_category AS (
      SELECT
        pl."canonicalVendorId",
        pl."purchaseId",
        COALESCE(ce."mergedIntoId", pd."spendingCategoryId") AS "categoryId",
        SUM(COALESCE(pl."costMinor", 0))::bigint AS "catMinor",
        COALESCE(pl."purchaseDate", MAX(pl.date)) AS "pointDate"
      FROM product_lines pl
      JOIN product_decided pd ON pd."expenseId" = pl.id
      LEFT JOIN "Entity" ce ON ce.id = pd."spendingCategoryId"
      WHERE pd."spendingCategoryId" IS NOT NULL
      GROUP BY
        pl."canonicalVendorId",
        pl."purchaseId",
        COALESCE(ce."mergedIntoId", pd."spendingCategoryId"),
        pl."purchaseDate"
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
      (sc.id IS NOT NULL AND ${notDeleted("sc")} AND NOT sc."groupOnly") AS assignable
    FROM all_points ap
    LEFT JOIN "SpendingCategory" sc ON sc.id = ap."categoryId"`;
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
 * bounded keyset page of qualifying Expenses, requesting a derived share
 * refresh only for Expenses whose stored Answer actually changed.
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
    row.expenseId && row.purchaseId && row.canonicalVendorId
      ? [
          {
            expenseId: parseEntityId("expense", row.expenseId),
            purchaseId: row.purchaseId,
            canonicalVendorId: row.canonicalVendorId,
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
    ...new Set(targets.map((target) => target.canonicalVendorId)),
  ];
  const targetIds = targets.map((target) => target.expenseId);
  const targetSubjects = targetIds.map((id) => recordScopeKey("expense", id));

  const [rawEvidence, rawVetoes, rawPrior] = await Promise.all([
    q.execute(selectSellerHistoryEvidenceSql(vendorIds), "objects"),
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
    const points = evidenceByVendor.get(target.canonicalVendorId) ?? [];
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
