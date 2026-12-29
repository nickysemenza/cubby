import {
  BASELINE_GUESS_PROBABILITY,
  suggestionAnswer,
} from "@cubby/schemas/ai-evaluation";
import {
  answerProducer,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import { sql, type SQL } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { sqlEnumConstant } from "~/server/db/sql-enum";

// The after-deploy step runs outside the app's environment, so this module
// must stay free of imports that read it.

/** Feature key for seller-history category suggestions saved on `Answer`. */
export const HISTORY_CATEGORY_SUGGESTION_FEATURE = "history-suggestion";
/** Prompt/formula version stamped on seller-history `Answer` rows. */
export const HISTORY_CATEGORY_SUGGESTION_PROMPT_VERSION = "1";

const modelProducer = sqlEnumConstant(
  answerProducer,
  answerProducer.enum.model,
);
const historyProducer = sqlEnumConstant(
  answerProducer,
  answerProducer.enum.source,
);
const vetoChannel = sqlEnumConstant(decisionChannel, decisionChannel.enum.veto);
const picked = sqlEnumConstant(suggestionAnswer, suggestionAnswer.enum.pick);
const guessed = sqlEnumConstant(suggestionAnswer, suggestionAnswer.enum.guess);
const vetoed = sqlEnumConstant(decisionKind, decisionKind.enum.veto);

const historyFeatureLiteral = sql.raw(
  `'${HISTORY_CATEGORY_SUGGESTION_FEATURE}'`,
);

/** Saved model or seller-history answers about an Expense's category, joined as `a`.
 * Uses `a.feature IN (...)` with inline literals (zero bind params, so `GROUP BY`
 * subqueries stay identical) and keeps one indexed scan on
 * `Answer_recordKey_feature_field_idx`. */
export const categoryAnswerSql = sql`a.feature IN ('field-suggestion', ${historyFeatureLiteral})
  AND a.field = 'spendingCategoryId'
  AND (
    (a.feature = 'field-suggestion' AND a.producer = ${modelProducer})
    OR (a.feature = ${historyFeatureLiteral} AND a.producer = ${historyProducer})
  )`;

/** A model pick always counts. A model or history guess counts when its
 * probability is a JSON number from the baseline up to 1. Any other answer,
 * malformed ones included, stays out. The CASE keeps the cast away from values
 * that are not numbers. */
const suppliesCategorySql = (output: SQL, producer: SQL): SQL => {
  const confidence = sql`(${output}->'proposal'->'confidence')`;
  return sql`CASE
    WHEN ${producer} = ${modelProducer} AND ${output}->>'outcome' = ${picked} THEN true
    WHEN ${output}->>'outcome' = ${guessed} THEN CASE WHEN jsonb_typeof(${confidence}) = jsonb_typeof('0'::jsonb)
      THEN ${confidence}::numeric BETWEEN ${sql.raw(String(BASELINE_GUESS_PROBABILITY))} AND 1
      ELSE false END
    ELSE false END`;
};

/** A saved category id, followed through a merge to the surviving category. */
export const mergedCategorySql = (value: SQL): SQL => sql`(
  SELECT COALESCE(identity."mergedIntoId", identity.id) FROM "Entity" identity
  WHERE identity.id = CASE WHEN pg_input_is_valid(${value}, 'uuid') THEN (${value})::uuid END)`;

/**
 * The category each line's winning saved answer supplies, as `expenseId`, `id`,
 * and provenance metadata (`suggestionProducer`, `suggestionConfidence`,
 * `suggestionEvidenceCount`).
 *
 * Only the latest answer per producer (model vs history) is read: when a
 * producer's latest answer does not qualify, its older answers never count.
 * A valid model pick wins; otherwise the higher-probability guess (>= 0.10)
 * wins, with ties broken in favour of history. A category no line can be
 * assigned to, or one a person vetoed for the line, is not offered; both sides
 * of the veto follow merges, so merging a category cannot undo it.
 *
 * When `asOf` is true, `lines` selects `("expenseId", "asOf")` and evaluates
 * the winning suggestion using answers created strictly before `"asOf"`,
 * without excluding vetoed categories (rejecting a suggestion and choosing
 * another category counts as reviewed and changed). Existing callers omit
 * `asOf` and keep their exact query unchanged.
 *
 * When `runnerUp` is true, the winning answer's second choice is returned too,
 * as `runnerUpId` and `runnerUpConfidence`. It is null when the answer has
 * none, or its category could not be offered or is now the winner.
 */
export function savedCategorySuggestionsSql(
  /** Selects the `expenseId` (and `"asOf"` when `asOf: true`) of each line to read. */
  lines: SQL,
  {
    catalog = sql`"SpendingCategory"`,
    redirect = (value) => value,
    asOf = false,
    runnerUp = false,
  }: {
    catalog?: SQL;
    redirect?: (value: SQL) => SQL;
    asOf?: boolean;
    runnerUp?: boolean;
  } = {},
): SQL {
  const canonical = (value: SQL) => redirect(mergedCategorySql(value));
  const proposal = sql`latest.output->'proposal'`;
  const numeric = (
    value: SQL,
  ) => sql`CASE WHEN jsonb_typeof(${value}) = jsonb_typeof('0'::jsonb)
    THEN (${value})::numeric END`;
  const evidenceCount = numeric(sql`latest.output->'evidenceCount'`);
  const numericConfidence = numeric(sql`${proposal}->'confidence'`);
  const offered = (alias: "category" | "second", value: SQL) => {
    const id = sql.raw(`${alias}.id`);
    return sql`${id} = ${canonical(value)}
      AND ${notDeleted(alias)} AND NOT ${sql.raw(alias)}."groupOnly"`;
  };
  const notVetoed = (alias: "category" | "second") => sql`NOT EXISTS (
        SELECT 1 FROM "DecisionCurrentState" veto
        WHERE veto.channel = ${vetoChannel} AND veto.field = 'spendingCategoryId'
          AND veto.subject = latest."recordKey" AND veto.kind = ${vetoed}
          AND ${canonical(sql`(veto.value #>> '{}')`)} = ${sql.raw(`${alias}.id`)})`;
  return sql`SELECT DISTINCT ON (latest."expenseId")
      latest."expenseId",
      category.id,
      latest.producer AS "suggestionProducer",
      ${numericConfidence} AS "suggestionConfidence",
      CASE WHEN ${evidenceCount} BETWEEN 0 AND 2147483647
        AND trunc(${evidenceCount}) = ${evidenceCount}
        THEN (${evidenceCount})::int END AS "suggestionEvidenceCount"${
          runnerUp
            ? sql`,
      second.id AS "runnerUpId",
      CASE WHEN second.id IS NOT NULL THEN ${numeric(sql`${proposal}->'runnerUp'->'confidence'`)} END AS "runnerUpConfidence"`
            : sql``
        }
    FROM (
      SELECT DISTINCT ON (line."expenseId", a.producer)
        line."expenseId", a."recordKey", a.producer, a.output
      FROM (${lines}) line
      JOIN "Answer" a ON a."recordKey" = 'expense:' || line."expenseId"::text AND ${categoryAnswerSql}${asOf ? sql` AND a."createdAt" < line."asOf"` : sql``}
      ORDER BY line."expenseId", a.producer, a."createdAt" DESC NULLS LAST, a."inputHash" DESC
    ) latest
    JOIN ${catalog} category ON ${offered("category", sql`(${proposal}->>'value')`)}${
      runnerUp
        ? sql`
    LEFT JOIN ${catalog} second ON ${offered("second", sql`(${proposal}->'runnerUp'->>'value')`)}
      AND second.id <> category.id AND ${notVetoed("second")}`
        : sql``
    }
    WHERE ${suppliesCategorySql(sql`latest.output`, sql`latest.producer`)}${
      asOf
        ? sql``
        : sql`
      AND ${notVetoed("category")}`
    }
    ORDER BY latest."expenseId",
      (latest.producer = ${modelProducer} AND latest.output->>'outcome' = ${picked}) DESC,
      COALESCE(${numericConfidence}, 0) DESC,
      (latest.producer = ${historyProducer}) DESC`;
}
