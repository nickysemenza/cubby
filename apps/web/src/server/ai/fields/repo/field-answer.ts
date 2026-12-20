/** The saved Answer shape shared by field producers and review readers. */
import { financeReviewContext } from "@cubby/schemas/field-suggestion-policy";
import { parseEntityId } from "@cubby/schemas/identifiers";
import type { SupportedDecisionModel } from "@cubby/schemas/values/ai/models";
import { z } from "zod";

import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { fieldJson } from "~/server/ai/policy/field-rules";
import { getProductClassificationEvidence } from "~/server/db/computed/product-classification-evidence";
import type { Database } from "~/server/db/database";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import type { FieldAskInput } from "../field-question";
import type { EntityFieldsPlan, FieldPlan, FieldsRow } from "./plan";
import { readFieldPrecedents } from "./precedents";
import {
  savedSuggestionContext,
  type SavedSuggestionContext,
} from "./saved-context";

/** A Member session's researched field Answer (ADR 0031). */
export const FIELD_RESEARCH_FEATURE = "field-research";
export const FIELD_RESEARCH_PROMPT_VERSION = "1";

export const fieldAnswerHash = (
  feature: string,
  promptVersion: string,
  input: unknown,
) => sha256CanonicalJson(jsonSnapshot.parse({ feature, promptVersion, input }));

/** A recorded research answer stays eligible only on the same field basis. */
export const fieldResearchHash = (input: {
  entity: string;
  field: string;
  recordId: string;
  row: Record<string, unknown>;
}) =>
  fieldAnswerHash(FIELD_RESEARCH_FEATURE, FIELD_RESEARCH_PROMPT_VERSION, {
    entity: input.entity,
    field: input.field,
    recordId: input.recordId,
    row: Object.fromEntries(
      Object.entries(input.row).filter(([key]) => key !== input.field),
    ),
  });

const proposalValue = z.object({
  /** The value as the column stores it (a reference's id). */
  value: z.union([z.string(), z.array(z.string())]),
  label: z.string().nullable(),
  confidence: z.number().min(0).max(1),
});

export const fieldAnswer = z.object({
  proposal: proposalValue
    .extend({ runnerUp: proposalValue.nullable() })
    .nullable(),
  /** Why there is or is not a proposal: `pick`, `none`, or a skip reason. */
  outcome: z.string(),
});
export type FieldAnswer = z.infer<typeof fieldAnswer>;

export function independentCategory(entity: string, field: string) {
  return (
    (entity === "product" && field === "categoryId") ||
    !!financeReviewContext(entity, field)
  );
}

/** The same basis selects an answer during work and when inspecting a saved field. */
export async function fieldQuestionInput(
  db: Database,
  plan: EntityFieldsPlan,
  field: FieldPlan,
  recordId: string,
  row: FieldsRow,
  context?: SavedSuggestionContext,
): Promise<FieldAskInput> {
  const linked = financeReviewContext(plan.entity, field.key);
  const savedContext = linked
    ? (context ??
      (await savedSuggestionContext(db, plan.entity, String(row.shortcode), [
        field.key,
      ])))
    : null;

  const keys = independentCategory(plan.entity, field.key)
    ? field.basis.filter((key) => key !== field.key)
    : [...new Set([...field.basis, field.key])];
  return {
    entity: plan.entity,
    field: field.key,
    recordId,
    ...(savedContext && { savedContext }),
    row: Object.fromEntries(keys.map((key) => [key, fieldJson(row[key])])),
    precedents: field.parents.some((key) => row[key] != null && row[key] !== "")
      ? await readFieldPrecedents(db, plan.entity, field.key, recordId)
      : [],
  };
}

// Browse-only category predictions. Only a funding refusal may advance
// to the other provider. Neither route grants permission to edit a field.
export const categoryPredictionModels = [
  "gemini-decision-2",
  "classifier:gpt-6-luna",
] as const satisfies readonly SupportedDecisionModel[];

export async function fieldPredictionHash(
  db: RepositoryQueryInput,
  input: FieldAskInput,
) {
  const feature = FIELD_SUGGESTION_FEATURE;
  // The review fingerprint includes the current assignment. Predictions
  // depend only on what the model sees, including selectable category paths.
  const basis = input.savedContext
    ? {
        entity: input.entity,
        field: input.field,
        recordId: input.recordId,
        models: categoryPredictionModels,
        subject: input.savedContext.subject,
        categories: input.savedContext.categories,
      }
    : input.entity === "product" && input.field === "categoryId"
      ? {
          ...input,
          models: categoryPredictionModels,
          classificationEvidence: await getProductClassificationEvidence(
            db,
            parseEntityId("product", input.recordId),
          ),
        }
      : input.entity === "product"
        ? { ...input, basisVersion: 1 }
        : input;
  return fieldAnswerHash(feature.feature, feature.promptVersion, basis);
}
