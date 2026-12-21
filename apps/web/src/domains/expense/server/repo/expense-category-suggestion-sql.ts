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

const modelProducer = sqlEnumConstant(
  answerProducer,
  answerProducer.enum.model,
);
const vetoChannel = sqlEnumConstant(decisionChannel, decisionChannel.enum.veto);
const guessed = sqlEnumConstant(suggestionAnswer, suggestionAnswer.enum.guess);
const vetoed = sqlEnumConstant(decisionKind, decisionKind.enum.veto);

/** Saved model answers about an Expense's category, joined as `a`. */
export const categoryAnswerSql = sql`a.feature = 'field-suggestion'
  AND a.producer = ${modelProducer} AND a.field = 'spendingCategoryId'`;

/** A pick always counts. A guess counts from the baseline probability up; one
 * without a probability stays a prediction to review. */
const suppliesCategorySql = (output: SQL): SQL => sql`(
  ${output}->>'outcome' IS DISTINCT FROM ${guessed}
  OR CASE WHEN pg_input_is_valid(${output}->'proposal'->>'confidence', 'numeric')
    THEN (${output}->'proposal'->>'confidence')::numeric >= ${sql.raw(String(BASELINE_GUESS_PROBABILITY))}
    ELSE false END)`;

/** A saved category id, followed through a merge to the surviving category. */
export const mergedCategorySql = (value: SQL): SQL => sql`(
  SELECT COALESCE(identity."mergedIntoId", identity.id) FROM "Entity" identity
  WHERE identity.id = CASE WHEN pg_input_is_valid(${value}, 'uuid') THEN (${value})::uuid END)`;

/**
 * The category each line's latest saved answer supplies, as `expenseId` and
 * `id`. Only the latest answer is read: when it does not qualify the line has
 * no suggestion, whatever an older one said. A category no line can be
 * assigned to, or one a person vetoed for the line, is not offered; both sides
 * of the veto follow merges, so merging a category cannot undo it.
 */
export function savedCategorySuggestionsSql(
  /** Selects the `expenseId` of each line to read. */
  lines: SQL,
  {
    catalog = sql`"SpendingCategory"`,
    redirect = (value) => value,
  }: { catalog?: SQL; redirect?: (value: SQL) => SQL } = {},
): SQL {
  const canonical = (value: SQL) => redirect(mergedCategorySql(value));
  return sql`SELECT latest."expenseId", category.id
    FROM (
      SELECT DISTINCT ON (line."expenseId") line."expenseId", a."recordKey", a.output
      FROM (${lines}) line
      JOIN "Answer" a ON a."recordKey" = 'expense:' || line."expenseId"::text AND ${categoryAnswerSql}
      ORDER BY line."expenseId", a."createdAt" DESC NULLS LAST, a."inputHash" DESC
    ) latest
    JOIN ${catalog} category ON category.id = ${canonical(sql`(latest.output->'proposal'->>'value')`)}
      AND ${notDeleted("category")} AND NOT category."groupOnly"
    WHERE ${suppliesCategorySql(sql`latest.output`)}
      AND NOT EXISTS (
        SELECT 1 FROM "DecisionCurrentState" veto
        WHERE veto.channel = ${vetoChannel} AND veto.field = 'spendingCategoryId'
          AND veto.subject = latest."recordKey" AND veto.kind = ${vetoed}
          AND ${canonical(sql`(veto.value #>> '{}')`)} = category.id)`;
}
