/** The saved Answer shape shared by field producers and review readers. */
import { financeReviewContext } from "@cubby/schemas/field-suggestion-policy";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { productSwatchHex } from "@cubby/schemas/product-color";
import {
  CHAT_CLASSIFIER_MODEL,
  INCLUDED_DECISION_MODEL,
  type SupportedDecisionModel,
} from "@cubby/schemas/values/ai/models";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";

import { isGarmentDecisionField } from "~/domains/product/server/repo/garment-evidence";
import { loadGarmentPhotoEvidence } from "~/domains/product/server/repo/garment-photo-evidence";
import { loadProductSuggestionContextById } from "~/domains/product/server/repo/product-suggestion-context";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { fieldJson } from "~/server/ai/policy/field-rules";
import { fieldSuggestDecisionFor } from "~/server/ai/policy/field-suggest";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/schema";
import { answer } from "~/server/db/tables/field-provenance";
import { WorkEvidenceObsoleteError } from "~/server/errors/work-errors";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import type { FieldAskInput } from "../field-question";
import { loadItemizationEvidence } from "./itemization-evidence";
import {
  itemizationReviewEntity,
  type EntityFieldsPlan,
  type FieldPlan,
  type FieldsRow,
} from "./plan";
import { readFieldPrecedents } from "./precedents";
import { recordScopeKey } from "./provenance-keys";
import {
  isProductSavedContext,
  savedFinanceContexts,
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
  savedContext?: SavedSuggestionContext;
}) =>
  fieldAnswerHash(FIELD_RESEARCH_FEATURE, FIELD_RESEARCH_PROMPT_VERSION, {
    entity: input.entity,
    field: input.field,
    recordId: input.recordId,
    ...(isProductSavedContext(input.savedContext)
      ? {
          classificationEvidence:
            input.savedContext.basis.classificationEvidence,
          taxonomy: input.savedContext.taxonomy,
          brandName: input.savedContext.brandName,
        }
      : {}),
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
    .extend({
      confidence: proposalValue.shape.confidence.nullable(),
      runnerUp: proposalValue.nullable(),
    })
    .nullable(),
  /** Why there is or is not a proposal: `pick`, `guess`, `none`, or a skip reason. */
  outcome: z.string(),
  swatchHex: productSwatchHex.optional(),
});
export type FieldAnswer = z.infer<typeof fieldAnswer>;

export function predictionCatalog(entity: string, field: string) {
  if (entity === "product" && field === "categoryId") return "productCategory";
  return financeReviewContext(entity, field) ? "spendingCategory" : null;
}

export function independentCategory(entity: string, field: string) {
  return predictionCatalog(entity, field) !== null;
}

/** Predicted without the current answer, so also under a person's edit. */
export function independentPrediction(entity: string, field: string) {
  return (
    independentCategory(entity, field) ||
    itemizationReviewEntity(entity, field) !== null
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
  if (isGarmentDecisionField(plan.entity, field.key)) {
    const keys = new Set([
      ...field.basis,
      field.key,
      ...(field.key === "garmentType"
        ? []
        : ["garmentType", "color", "colorFamily", "secondaryColorFamily"]),
    ]);
    return {
      entity: plan.entity,
      field: field.key,
      recordId,
      row: Object.fromEntries(
        [...keys].map((key) => [key, fieldJson(row[key])]),
      ),
      precedents: [],
      garmentPhotos: await loadGarmentPhotoEvidence(db, recordId),
    };
  }
  const reviewed = itemizationReviewEntity(plan.entity, field.key);
  if (reviewed) {
    const itemization = await loadItemizationEvidence(db, reviewed, recordId);
    if (!itemization)
      throw new WorkEvidenceObsoleteError("The record is unavailable");
    return {
      entity: plan.entity,
      field: field.key,
      recordId,
      itemization,
      row: {},
      // A sibling's edit is that record's answer, not evidence for this one.
      precedents: [],
    };
  }
  const independent = independentCategory(plan.entity, field.key);
  const savedContext = independent
    ? (context ??
      (await savedSuggestionContext(db, plan.entity, String(row.shortcode), [
        field.key,
      ])))
    : null;

  const keys = independent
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

// Included background predictions. Only a funding refusal may advance
// to the other provider. Neither route grants permission to edit a field.
export const fieldPredictionModels = [
  INCLUDED_DECISION_MODEL,
  CHAT_CLASSIFIER_MODEL,
] as const satisfies readonly SupportedDecisionModel[];

function usesBestGuess(entity: string, field: string): boolean {
  const decision = fieldSuggestDecisionFor(entity, field);
  return decision?.kind === "reference" && decision.bestGuess === true;
}

export async function fieldPredictionHash(
  db: Database,
  input: FieldAskInput,
  catalog: "semantic" | "withIcons" = "semantic",
) {
  const feature = FIELD_SUGGESTION_FEATURE;
  const bestGuess = usesBestGuess(input.entity, input.field);
  // The review fingerprint includes the current assignment. Predictions
  // depend only on what the model sees, including selectable category paths.
  let basis: Record<string, unknown>;
  if (input.itemization) {
    // Exactly what the model reads: a rename asks again, a merge that keeps
    // the same names does not.
    const { subject, settled } = input.itemization;
    basis = {
      entity: input.entity,
      field: input.field,
      recordId: input.recordId,
      models: fieldPredictionModels,
      subject,
      settled,
    };
  } else if (input.entity === "product" && input.field === "categoryId") {
    const productContext = isProductSavedContext(input.savedContext)
      ? input.savedContext
      : await loadProductSuggestionContextById(
          db,
          parseEntityId("product", input.recordId),
        );
    basis = {
      entity: input.entity,
      field: input.field,
      recordId: input.recordId,
      models: fieldPredictionModels,
      basis: {
        ...productContext.basis,
        brandId: productContext.brandName,
      },
      precedents: input.precedents,
      // Previous category prompts clipped notes and photo evidence even though
      // their cache keys included the whole text.
      productPromptRevision: 2,
      categories: productContext.taxonomy,
    };
  } else if (input.savedContext && !isProductSavedContext(input.savedContext)) {
    basis = {
      entity: input.entity,
      field: input.field,
      recordId: input.recordId,
      models: fieldPredictionModels,
      subject: input.savedContext.subject,
      categories:
        catalog === "withIcons"
          ? input.savedContext.categories
          : input.savedContext.categories.map(
              ({ emoji: _emoji, ...choice }) => choice,
            ),
    };
  } else {
    basis = {
      ...input,
      models: fieldPredictionModels,
      // Older garment answers could rely on conflicting garment types.
      ...(input.garmentPhotos && { garmentEvidenceRevision: 2 }),
    };
  }
  if (bestGuess && catalog !== "withIcons") {
    basis = { ...basis, bestGuess: true };
  }
  return fieldAnswerHash(feature.feature, feature.promptVersion, basis);
}

/** A matching key alone does not authorize reuse. A foreign prediction
 * occupies the unique key, so avoid paying for a result we cannot save. */
export async function readFieldAnswer(
  db: Database,
  input: FieldAskInput,
  predictionHash: string,
) {
  const [found] = await readFieldAnswers(db, [{ input, predictionHash }]);
  return found ?? null;
}

type FieldAnswerQuestion = { input: FieldAskInput; predictionHash: string };

/** Each question's stored answer, in order, read in one statement. */
async function readFieldAnswers(
  db: Database,
  questions: readonly FieldAnswerQuestion[],
) {
  if (!questions.length) return [];
  const keyed = await Promise.all(
    questions.map(async (question) => ({
      ...question,
      ...(await answerHashes(db, question)),
    })),
  );
  const rows = await answerRows(
    db,
    keyed.flatMap(({ hashes }) => hashes),
  );
  const byHash = new Map(rows.map((row) => [row.inputHash, row]));
  return keyed.map((question) => matchFieldAnswer(question, byHash));
}

async function answerHashes(
  db: Database,
  { input, predictionHash }: FieldAnswerQuestion,
) {
  const researchHash =
    input.itemization ||
    input.garmentPhotos ||
    financeReviewContext(input.entity, input.field)
      ? null
      : await fieldResearchHash(input);
  // The original expense sweep included icons in its key. Keep exact hits
  // readable until those inputs change, without replaying the sweep.
  const hashes = [predictionHash];
  const legacyWithIconsHash =
    !researchHash &&
    input.entity === "expense" &&
    input.field === "spendingCategoryId" &&
    input.savedContext
      ? await fieldPredictionHash(db, input, "withIcons")
      : null;
  if (researchHash) hashes.push(researchHash);
  else if (legacyWithIconsHash) hashes.push(legacyWithIconsHash);
  return { hashes, researchHash, legacyWithIconsHash };
}

const answerRows = (db: Database, hashes: readonly string[]) =>
  repositoryQueries(db)
    .select({
      inputHash: answer.inputHash,
      askId: answer.askId,
      at: answer.createdAt,
      run: run.shortcode,
      model: answer.model,
      output: answer.output,
      feature: answer.feature,
      promptVersion: answer.promptVersion,
      producer: answer.producer,
      recordKey: answer.recordKey,
      field: answer.field,
    })
    .from(answer)
    .leftJoin(
      run,
      and(
        eq(run.id, answer.runId),
        isNull(run.deletedAt),
        isNull(run.retiredAt),
      ),
    )
    .where(inArray(answer.inputHash, [...hashes]));

function matchFieldAnswer(
  {
    input,
    predictionHash,
    hashes,
    researchHash,
    legacyWithIconsHash,
  }: FieldAnswerQuestion & Awaited<ReturnType<typeof answerHashes>>,
  byHash: ReadonlyMap<string, Awaited<ReturnType<typeof answerRows>>[number]>,
) {
  for (const hash of hashes) {
    const row = byHash.get(hash);
    if (
      !row ||
      row.producer !== (input.garmentPhotos ? "source" : "model") ||
      row.recordKey !== recordScopeKey(input.entity, input.recordId) ||
      row.field !== input.field
    )
      continue;
    const prediction = hash !== researchHash;
    if (
      row.feature !==
        (prediction
          ? FIELD_SUGGESTION_FEATURE.feature
          : FIELD_RESEARCH_FEATURE) ||
      row.promptVersion !==
        (prediction
          ? FIELD_SUGGESTION_FEATURE.promptVersion
          : FIELD_RESEARCH_PROMPT_VERSION)
    )
      continue;
    const output = fieldAnswer.safeParse(row.output);
    if (output.success) {
      // Pre-bestGuess legacy keys can hold a "none" answer that the next sweep
      // must re-ask so a best-guess proposal is saved instead.
      if (
        hash === legacyWithIconsHash &&
        usesBestGuess(input.entity, input.field) &&
        output.data.proposal === null
      )
        continue;
      return {
        kind: "answered" as const,
        id: row.askId ?? row.inputHash,
        inputHash: row.inputHash,
        at: row.at,
        model: row.model,
        run: row.run,
        output: output.data,
      };
    }
  }
  return byHash.has(predictionHash)
    ? {
        kind: "skipped" as const,
        reason: "The stored answer does not match this field question",
      }
    : null;
}

/**
 * The fields of each record a `fields` job would neither ask nor write, by
 * record id. Only a finance prediction qualifies: it waits for review, so its
 * job ends once the answer to the current evidence is stored. The key is built
 * from evidence read now, so any changed input leaves its field out.
 */
export async function settledPredictions(
  db: Database,
  plan: EntityFieldsPlan,
  fields: readonly FieldPlan[],
  recordIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const settled = new Map<string, Set<string>>();
  const settle = (recordId: string, field: string) =>
    settled.set(recordId, (settled.get(recordId) ?? new Set()).add(field));
  const predicted = fields.filter(
    (field) =>
      field.apply === "review" && financeReviewContext(plan.entity, field.key),
  );
  if (!predicted.length) return settled;
  const contexts = await savedFinanceContexts(db, plan.entity, recordIds);
  const questions: FieldAnswerQuestion[] = [];
  for (const [recordId, context] of contexts)
    for (const field of predicted) {
      // The job never asks with incomplete evidence.
      if (context.truncated) {
        settle(recordId, field.key);
        continue;
      }
      // The context is this question's whole key; its row only adds columns
      // the key leaves out.
      const input = await fieldQuestionInput(
        db,
        plan,
        field,
        recordId,
        {},
        context,
      );
      questions.push({
        input,
        predictionHash: await fieldPredictionHash(db, input),
      });
    }
  const answers = await readFieldAnswers(db, questions);
  for (const [index, { input }] of questions.entries())
    if (answers[index]) settle(input.recordId, input.field);
  return settled;
}
