import { decisionCoverageOut, type DecisionCoverage } from "@cubby/schemas/ai";
/**
 * How far saved answers cover each field of the Decisions catalog: one
 * set-based read over live records, their newest field prediction and the
 * decisions in force.
 */
import { entitySchema } from "@cubby/schemas/entity";
import { suggestFieldKeys } from "@cubby/schemas/entity-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  answerProducer,
  decisionActorKind,
} from "@cubby/schemas/field-provenance";
import { sql, type SQL } from "drizzle-orm";

import { decidedExpenseSpendingCategoriesSql } from "~/domains/expense/server/repo/expense-category-resolution";
import { savedCategorySuggestionsSql } from "~/domains/expense/server/repo/expense-category-suggestion-sql";
import { isGarmentDecisionField } from "~/domains/product/server/repo/garment-evidence";
import {
  decisionChannel,
  decisionKind,
} from "~/server/ai/fields/repo/provenance-keys";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import { fieldPlan, type FieldsRow } from "./plan";

const ASSIGNMENT = sqlEnumConstant(decisionChannel, "assignment");
const SET = sqlEnumConstant(decisionKind, "set");
const MODEL = sqlEnumConstant(answerProducer, "model");
const SOURCE = sqlEnumConstant(answerProducer, "source");
const MEMBER = sqlEnumConstant(decisionActorKind, "member");
const PRINCIPAL = sqlEnumConstant(expenseLineKindSchema, "principal");
const EXPENSE = sqlEnumConstant(entitySchema, entitySchema.enum.expense);

const EXPENSE_CATEGORY_KEY = "expense.spendingCategoryId";

/**
 * Per-source review accuracy for `expense.spendingCategoryId`: for each live
 * principal Expense, takes its earliest `assignment` `set` Decision (across all
 * actors so an Expense already categorized before a suggestion, or filled
 * automatically/by import, never counts), requires a `member` actor, excludes
 * lines that already resolve or are blocked without the person's override, and
 * compares the member's merged category against the winning suggestion as it
 * stood just before that Decision.
 */
export function expenseCategorySuggestionAccuracySql(): SQL {
  return sql`
    WITH dcs_subjects AS MATERIALIZED (
      SELECT
        dcs.subject,
        CASE WHEN pg_input_is_valid(dcs."subjectKey", 'uuid') THEN dcs."subjectKey"::uuid END AS "expenseId"
      FROM "DecisionCurrentState" dcs
      WHERE dcs."subjectType" = ${EXPENSE}
        AND dcs.channel = ${ASSIGNMENT}
        AND dcs.slot = 'spendingCategoryId'
    ), first_set AS MATERIALIZED (
      SELECT DISTINCT ON (d.subject)
        ex.id,
        ex."lineKind",
        ex."productId",
        ex."purchaseId",
        NULL::uuid AS "spendingCategoryId",
        d."actorKind",
        d.value,
        d.at AS "asOf"
      FROM dcs_subjects s
      JOIN "Expense" ex
        ON ex.id = s."expenseId"
        AND ${notDeleted("ex")}
        AND ex."lineKind" = ${PRINCIPAL}
      JOIN "Entity" e
        ON e.id = ex.id
        AND ${notDeleted("e")}
      JOIN "Decision" d
        ON d.subject = s.subject
        AND d.channel = ${ASSIGNMENT}
        AND d.slot = 'spendingCategoryId'
        AND d.kind = ${SET}
      ORDER BY d.subject, d.at ASC, d.id ASC
    ), member_first_set AS MATERIALIZED (
      SELECT
        fs.id,
        fs."lineKind",
        fs."productId",
        fs."purchaseId",
        fs."spendingCategoryId",
        fs."asOf",
        COALESCE(ce."mergedIntoId", ce.id) AS "chosenCategoryId"
      FROM first_set fs
      LEFT JOIN "Entity" ce
        ON ce.id = CASE WHEN pg_input_is_valid(fs.value #>> '{}', 'uuid') THEN (fs.value #>> '{}')::uuid END
      WHERE fs."actorKind" = ${MEMBER}
    ),
    -- Uses today's product, purchase, and vendor mappings, not the ones at decision time.
    decided_without_override AS MATERIALIZED (
      ${decidedExpenseSpendingCategoriesSql(sql`member_first_set`)}
    ), undecided_reviews AS MATERIALIZED (
      -- Pair via UNION ALL + GROUP BY so Postgres hashes/groups in O(N) even
      -- when both materialized CTEs estimate 1 row without ANALYZE stats.
      SELECT
        "expenseId",
        max("asOf") AS "asOf",
        max("chosenCategoryId"::text)::uuid AS "chosenCategoryId"
      FROM (
        SELECT
          id AS "expenseId",
          "asOf",
          "chosenCategoryId",
          FALSE AS resolved
        FROM member_first_set
        UNION ALL
        SELECT
          "expenseId",
          NULL::timestamp AS "asOf",
          NULL::uuid AS "chosenCategoryId",
          ("spendingCategoryId" IS NOT NULL OR blocked) AS resolved
        FROM decided_without_override
      ) tagged
      GROUP BY "expenseId"
      HAVING NOT bool_or(resolved)
    ), winning AS MATERIALIZED (
      ${savedCategorySuggestionsSql(
        sql`SELECT "expenseId", "asOf" FROM undecided_reviews`,
        { asOf: true },
      )}
    ), paired AS (
      SELECT
        max("chosenCategoryId"::text) AS "chosenCategoryId",
        max("suggestedCategoryId"::text) AS "suggestedCategoryId",
        max(producer) AS producer
      FROM (
        SELECT
          "expenseId",
          "chosenCategoryId",
          NULL::uuid AS "suggestedCategoryId",
          NULL::text AS producer
        FROM undecided_reviews
        UNION ALL
        SELECT
          "expenseId",
          NULL::uuid AS "chosenCategoryId",
          id AS "suggestedCategoryId",
          "suggestionProducer" AS producer
        FROM winning
      ) combined
      GROUP BY "expenseId"
      HAVING max(producer) IS NOT NULL
    )
    SELECT
      count(*) FILTER (WHERE p.producer = ${MODEL})::int AS "aiReviewed",
      count(*) FILTER (
        WHERE p.producer = ${MODEL} AND p."chosenCategoryId" = p."suggestedCategoryId"
      )::int AS "aiKept",
      count(*) FILTER (WHERE p.producer = ${SOURCE})::int AS "historyReviewed",
      count(*) FILTER (
        WHERE p.producer = ${SOURCE} AND p."chosenCategoryId" = p."suggestedCategoryId"
      )::int AS "historyKept"
    FROM paired p`;
}

/**
 * Coverage of every catalog field, in catalog order. Only field predictions
 * count: a Member session's research and interactive suggestions are not the
 * catalog decision's saved answers.
 */
export async function readDecisionCoverage(
  db: Database,
): Promise<DecisionCoverage[]> {
  const slots = suggestFieldKeys.map((key, ord) => {
    const [entity, field] = key.split(".");
    if (!entity || !field) {
      throw new Error(`Malformed suggest field key: ${key}`);
    }
    const undecided = fieldPlan(entity, field)?.field.undecided ?? null;
    return {
      ord,
      key,
      entity,
      field,
      undecided,
      garment: isGarmentDecisionField(entity, field),
    };
  });
  const entities = slots.map((slot) => slot.entity);
  const fields = slots.map((slot) => slot.field);
  const { feature, promptVersion } = FIELD_SUGGESTION_FEATURE;
  const queries = repositoryQueries(db);
  const [{ rows }, accuracyResult] = await Promise.all([
    queries.execute<FieldsRow>(sql`
      WITH slot AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(slots)}::jsonb)
          AS s(ord int, key text, entity text, field text, undecided text, garment boolean)
      ), live AS (
        SELECT e.kind, count(*)::int AS total FROM "Entity" e
        WHERE e.kind = ANY(${textArrayParam(entities)}) AND ${notDeleted("e")}
        GROUP BY e.kind
      ), latest AS (
        SELECT DISTINCT ON (a."recordKey", a.field, a.producer)
          a."recordKey", a.field, a.producer, a."promptVersion", a.output->'proposal'->'value' AS value
        FROM "Answer" a
        WHERE a.feature = ${feature} AND a.producer IN (${MODEL}, ${SOURCE})
          AND a."recordKey" IS NOT NULL AND a.field = ANY(${textArrayParam(fields)})
        ORDER BY a."recordKey", a.field, a.producer, a."createdAt" DESC, a."inputHash" DESC
      ), answered AS (
        SELECT slot.key, count(*)::int AS answers,
          count(*) FILTER (WHERE CASE jsonb_typeof(latest.value)
            WHEN 'string' THEN btrim(latest.value #>> '{}') NOT IN ('', coalesce(slot.undecided, ''))
            WHEN 'array' THEN jsonb_array_length(latest.value) > 0
            ELSE false END)::int AS suggested,
          count(*) FILTER (WHERE latest."promptVersion" <> ${promptVersion})::int AS stale
        FROM latest
        JOIN "Entity" e ON latest."recordKey" = e.kind || ':' || e.id
          AND e.kind = ANY(${textArrayParam(entities)}) AND ${notDeleted("e")}
        JOIN slot ON slot.entity = e.kind AND slot.field = latest.field
          AND latest.producer = CASE WHEN slot.garment THEN ${SOURCE} ELSE ${MODEL} END
        GROUP BY slot.key
      ), linked AS (
        -- An ordinary edit has no proposal link. Leave unmeasurable acceptance null.
        SELECT slot.key, count(*)::int AS accepted
        FROM slot
        JOIN "DecisionCurrentState" d ON d."subjectType" = slot.entity
          AND d.channel = ${ASSIGNMENT} AND d.slot = slot.field AND d.kind = ${SET}
          AND d."proposalHash" IS NOT NULL
        JOIN "Answer" a ON a."inputHash" = d."proposalHash"
          AND a."recordKey" = d.subject AND a.field = d.slot
          AND a.feature = ${feature}
          AND a.producer = CASE WHEN slot.garment THEN ${SOURCE} ELSE ${MODEL} END
        JOIN "Entity" e ON d.subject = e.kind || ':' || e.id
          AND e.kind = slot.entity AND ${notDeleted("e")}
        GROUP BY slot.key
      )
      SELECT slot.key, coalesce(live.total, 0) AS total,
        coalesce(answered.suggested, 0) AS suggested,
        linked.accepted, NULL::int AS redundant,
        coalesce(answered.stale, 0) AS stale,
        coalesce(live.total, 0) - coalesce(answered.answers, 0) AS tbd,
        coalesce(answered.answers - answered.suggested, 0) AS abstained
      FROM slot
      LEFT JOIN live ON live.kind = slot.entity
      LEFT JOIN answered ON answered.key = slot.key
      LEFT JOIN linked ON linked.key = slot.key
      ORDER BY slot.ord`),
    queries.execute<{
      aiReviewed: number;
      aiKept: number;
      historyReviewed: number;
      historyKept: number;
    }>(expenseCategorySuggestionAccuracySql()),
  ]);
  const [acc] = accuracyResult.rows;
  if (!acc) throw new Error("Missing expense category accuracy aggregates");
  const expenseAccuracy = {
    ai: {
      reviewed: acc.aiReviewed,
      kept: acc.aiKept,
    },
    history: {
      reviewed: acc.historyReviewed,
      kept: acc.historyKept,
    },
  };
  return decisionCoverageOut.parse(
    rows.map((row) => ({
      ...row,
      accuracy: row.key === EXPENSE_CATEGORY_KEY ? expenseAccuracy : null,
    })),
  );
}
