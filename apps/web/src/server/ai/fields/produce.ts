/**
 * The field Ask's producer: the saved-record decision question for one
 * field, asked only while the record's stored columns equal the Ask's input.
 * A stale input is refused before any model call, so its Ask re-queues.
 */
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { runEntityId } from "@cubby/schemas/identifiers";

import { prepareSuggestionClassification } from "~/domains/spending-category/server/repo/classification-field-policy";
import { withAiInputs } from "~/server/ai/evaluation-inputs";
import {
  prepareSavedFields,
  type PreparedField,
} from "~/server/ai/fields/prepare";
import { loadItemizationEvidence } from "~/server/ai/fields/repo/itemization-evidence";
import {
  fieldPlan,
  itemizationReviewEntity,
} from "~/server/ai/fields/repo/plan";
import { renderFieldPrecedents } from "~/server/ai/fields/repo/precedents";
import { aiRunOwner } from "~/server/ai/policy/call-owner";
import {
  FIELD_SUGGESTION_FEATURE,
  SELECTION_OVERFLOW_FEATURE,
} from "~/server/ai/policy/features";
import { fieldJson, valueKey } from "~/server/ai/policy/field-rules";
import { refusedBeforeSending } from "~/server/ai/produce-ledger";
import type { Database } from "~/server/db";
import { WorkEvidenceObsoleteError } from "~/server/errors/work-errors";

import type { FieldAskInput, Produced } from "./field-question";
import { createProductCategoryOptionsReader } from "./registry";
import type { FieldAnswer } from "./repo/field-answer";
import { isProductSavedContext } from "./repo/saved-context";
import { readStoredRows, storedReferenceId } from "./repo/stored-field";
import {
  suggestFields,
  resolveFieldReferenceLabels,
  type SuggestFieldsPorts,
} from "./suggest";

export type PreparedFieldQuestions = {
  questions: NonNullable<FieldAskInput["questions"]>;
  incomplete: boolean;
};

/** Allocations and names change without touching the record's own row. */
async function sameItemizationEvidence(db: Database, input: FieldAskInput) {
  const entity = itemizationReviewEntity(input.entity, input.field);
  if (!entity) return true;
  const current = await loadItemizationEvidence(db, entity, input.recordId);
  return JSON.stringify(current) === JSON.stringify(input.itemization);
}

async function unchangedFieldInputs(
  db: Database,
  inputs: readonly FieldAskInput[],
) {
  const groups = new Map<
    string,
    {
      plan: NonNullable<ReturnType<typeof fieldPlan>>["entity"];
      inputs: FieldAskInput[];
    }
  >();
  for (const input of inputs) {
    const plan = fieldPlan(input.entity, input.field);
    if (!plan)
      throw new Error(`${input.entity}.${input.field} is not a fields column`);
    const group = groups.get(input.entity) ?? { plan: plan.entity, inputs: [] };
    group.inputs.push(input);
    groups.set(input.entity, group);
  }
  const unchanged = new Set<FieldAskInput>();
  for (const group of groups.values()) {
    const rows = await readStoredRows(
      db,
      group.plan,
      [...new Set(group.inputs.map((input) => input.recordId))],
      [...new Set(group.inputs.flatMap((input) => Object.keys(input.row)))],
    );
    for (const input of group.inputs) {
      const stored = rows.get(input.recordId);
      if (
        stored &&
        (await sameItemizationEvidence(db, input)) &&
        Object.entries(input.row).every(
          ([key, value]) =>
            valueKey(fieldJson(stored[key])) === valueKey(value),
        )
      )
        unchanged.add(input);
    }
  }
  return unchanged;
}

export async function produceFieldAnswer(
  db: Database,
  input: FieldAskInput,
  runId: string | null,
  options?: {
    beforeIncludedRequest?: SuggestFieldsPorts["beforeIncludedRequest"];
  },
): Promise<Produced<FieldAnswer>> {
  if (!input.questions)
    throw refusedBeforeSending(
      new Error("The field question has no prepared model inputs"),
    );
  if (!(await unchangedFieldInputs(db, [input])).has(input))
    throw refusedBeforeSending(
      new WorkEvidenceObsoleteError(
        "The record changed after Cubby read it; the new values file their own question",
      ),
    );
  const [prepared] = await prepareSavedFields(db, [input]);
  if (!prepared)
    throw refusedBeforeSending(
      new WorkEvidenceObsoleteError(
        "The record or its field result is unavailable",
      ),
    );
  return evaluateField(db, input, runId, prepared, {
    prepareOnly: false,
    beforeIncludedRequest: options?.beforeIncludedRequest,
  });
}

/** Prepare tracked rows together; admission is checked again before a producer call. */
export async function prepareFieldQuestions(
  db: Database,
  inputs: readonly FieldAskInput[],
): Promise<PreparedFieldQuestions[]> {
  const unchanged = await unchangedFieldInputs(db, inputs);
  const current = inputs.filter((input) => unchanged.has(input));
  const prepared = await prepareSavedFields(db, current);
  const byInput = new Map(
    current.map((input, index) => [input, prepared[index]]),
  );
  const codes = new Set<string>();
  for (const field of prepared) {
    if (!field) continue;
    for (const model of entityFieldModels[field.entity].fields) {
      const code = field.basis[model.key];
      if (model.reference && code) codes.add(code);
    }
  }
  const [labels, classification] = await Promise.all([
    resolveFieldReferenceLabels(db, [...codes]),
    prepareSuggestionClassification(
      db,
      current.flatMap((input, index) => {
        const field = prepared[index];
        return field
          ? [{ entity: field.entity, field: input.field, basis: field.basis }]
          : [];
      }),
    ),
  ]);
  const resolveLabels: NonNullable<SuggestFieldsPorts["resolveLabels"]> = (
    readDb,
    wanted,
  ) =>
    wanted.every((code) => codes.has(code))
      ? Promise.resolve(labels)
      : resolveFieldReferenceLabels(readDb, wanted);
  const categoryOptions = createProductCategoryOptionsReader(db);
  return Promise.all(
    inputs.map(async (input) => {
      const basis = byInput.get(input);
      if (!basis) return { questions: [], incomplete: false };
      const productContext = isProductSavedContext(input.savedContext)
        ? input.savedContext
        : null;
      const result = await evaluateField(db, input, null, basis, {
        prepareOnly: true,
        resolveLabels,
        classification,
        categoryOptions: productContext
          ? async () => productContext.productCategories
          : categoryOptions,
      });
      return {
        questions: result.output.questions ?? [],
        incomplete: result.output.incomplete ?? false,
      };
    }),
  );
}

async function evaluateField(
  db: Database,
  input: FieldAskInput,
  runId: string | null,
  prepared: PreparedField,
  {
    prepareOnly,
    resolveLabels,
    classification,
    categoryOptions,
    beforeIncludedRequest,
  }: {
    prepareOnly: boolean;
    resolveLabels?: SuggestFieldsPorts["resolveLabels"];
    classification?: SuggestFieldsPorts["classification"];
    categoryOptions?: SuggestFieldsPorts["categoryOptions"];
    beforeIncludedRequest?: SuggestFieldsPorts["beforeIncludedRequest"];
  },
): Promise<Produced<FieldAnswer & Partial<PreparedFieldQuestions>>> {
  const plan = fieldPlan(input.entity, input.field);
  if (!plan)
    throw new Error(`${input.entity}.${input.field} is not a fields column`);
  const references = plan.field.reference;
  const precedentText = await renderFieldPrecedents(
    db,
    references,
    input.precedents,
  );
  const evidence = input.itemization;
  const operation = `suggestFields.${prepared.entity}.${input.field}`;
  // Preserve the actual answering model across included decision fallbacks
  // and structured overflows.
  let overflowModel: string | undefined;
  let decisionAnsweredModel: string | undefined;
  const captured = await withAiInputs(
    prepareOnly,
    () =>
      suggestFields(
        db,
        aiRunOwner(runId ? runEntityId.parse(runId) : null),
        {
          entity: prepared.entity,
          entityId: prepared.publicId,
          targets: [input.field],
          basisMode: "provided",
          basis: prepared.basis,
        },
        {
          savedContext: input.savedContext,
          applicationCache: false,
          decisionModel: input.includedModel,
          funding: "included",
          beforeIncludedRequest,
          onAnswered: (answered) => {
            overflowModel = answered;
          },
          onDecisionAnswered: (answered) => {
            decisionAnsweredModel = answered;
          },
          recordId: input.recordId,
          precedentText,
          // The names the hash covers, including every order of a split charge.
          resolveLabels: evidence
            ? async () => new Map(Object.entries(evidence.labels))
            : resolveLabels,
          classification,
          categoryOptions,
        },
      ),
    {
      providerFree: true,
      expected: prepareOnly ? undefined : input.questions,
    },
  );
  const { result: evaluated, inputs } = captured;
  if (prepareOnly)
    return {
      output: {
        proposal: null,
        outcome: "prepared",
        questions: captured.questions,
        incomplete: captured.incomplete,
      },
      model: null,
    };
  if (captured.incomplete)
    throw refusedBeforeSending(
      new WorkEvidenceObsoleteError(
        "The field's semantic search inputs are incomplete",
      ),
    );
  const model =
    overflowModel ??
    decisionAnsweredModel ??
    [...inputs].reverse().find((call) => call.operation === operation)?.model ??
    null;
  const suggestion = evaluated.suggestions[input.field] ?? null;
  const outcome = evaluated.outcomes?.[input.field];
  const outcomeName =
    outcome?.kind === "evaluated"
      ? outcome.answer
      : (outcome?.reason ?? "none");
  const storedValue = async (value: string) =>
    references ? await storedReferenceId(db, references, value) : value;
  const currentEntries = input.row[input.field];
  const removed = new Set(
    suggestion?.removals.map((entry) => entry.value) ?? [],
  );
  const proposal =
    suggestion?.operation === "remove" &&
    removed.size &&
    Array.isArray(currentEntries)
      ? {
          value: currentEntries.filter(
            (entry): entry is string =>
              typeof entry === "string" && !removed.has(entry),
          ),
          label: null,
          confidence: Math.min(
            ...suggestion.removals.map((entry) => entry.probability),
          ),
          runnerUp: null,
        }
      : suggestion?.value && suggestion.operation === "set"
        ? {
            value: await storedValue(suggestion.value),
            label: suggestion.label,
            confidence: suggestion.probability,
            runnerUp: suggestion.alternatives[0]
              ? {
                  value: await storedValue(suggestion.alternatives[0].value),
                  label: suggestion.alternatives[0].label,
                  confidence: suggestion.alternatives[0].probability,
                }
              : null,
          }
        : null;
  return {
    output: { proposal, outcome: outcomeName },
    model,
    tier: overflowModel
      ? SELECTION_OVERFLOW_FEATURE.tier
      : FIELD_SUGGESTION_FEATURE.tier,
  };
}
