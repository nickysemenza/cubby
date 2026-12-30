import { z } from "zod";

import {
  fieldEnvelope,
  fieldAssignment,
  fieldDecision,
  fieldDecisionOf,
  fieldProvenance,
} from "./field-envelope";

const INHERITANCE_CONTEXT_KEYS = {
  expense: [
    "lineKind",
    "purchaseId",
    "productId",
    "projectId",
    "trade",
    "cost",
    "productQuantity",
    "future",
  ],
  task: [
    "parentTaskId",
    "projectId",
    "projectMode",
    "subjectProductId",
    "subjectProductMode",
    "trade",
  ],
} as const;

/** Runtime context is shared by live forms and canonical background preparation. */
export function fieldSuggestionContextKeys(
  entity: string,
  basisKeys: readonly string[],
): readonly string[] {
  const inherited =
    entity === "expense"
      ? INHERITANCE_CONTEXT_KEYS.expense
      : entity === "task"
        ? INHERITANCE_CONTEXT_KEYS.task
        : [];
  const finance =
    entity === "financialTransaction"
      ? ["purchaseId", "spendingCategoryId", "itemizationExpectation"]
      : entity === "purchase"
        ? ["vendorId", "spendingCategoryId", "itemizationExpectation"]
        : [];
  return [...new Set([...basisKeys, ...inherited, ...finance])];
}

/** Suggestion evidence excludes refresh timing, work and presentation controls. */
export const fieldSuggestionResolutionEvidence = z.object({
  current: z.object({ assignment: fieldAssignment(z.json()).nullable() }),
  decision: z
    .object({
      outcome: fieldDecision(z.json()).shape.outcome,
      provenanceKind: z
        .enum(fieldProvenance.options.map((option) => option.shape.kind.value))
        .nullable(),
    })
    .nullable(),
});
export type FieldSuggestionResolutionEvidence = z.output<
  typeof fieldSuggestionResolutionEvidence
>;

const rawResolutionContext = z.record(
  z.string(),
  fieldEnvelope(z.unknown(), z.unknown()),
);
const wireResolutionContext = z.record(
  z.string(),
  fieldSuggestionResolutionEvidence,
);

export function fieldSuggestionResolutionContext(
  raw: unknown,
  keys: readonly string[],
): string | null {
  const parsed = rawResolutionContext.safeParse(raw);
  if (!parsed.success) return null;
  const selected = new Set(keys);
  const evidence = Object.fromEntries(
    Object.entries(parsed.data)
      .filter(([key]) => selected.has(key))
      .map(([key, envelope]) => {
        const decision = fieldDecisionOf(envelope);
        return [
          key,
          {
            current: { assignment: envelope.current.assignment },
            decision: decision
              ? {
                  outcome: decision.outcome,
                  provenanceKind: decision.provenance?.kind ?? null,
                }
              : null,
          },
        ];
      }),
  );
  // The JSON boundary normalizes Date-valued field inputs to their wire strings.
  const encoded = JSON.stringify(evidence);
  const normalized = wireResolutionContext.parse(JSON.parse(encoded));
  return JSON.stringify(normalized);
}

const basisIdSchema = z.object({ id: z.string() });
const basisArraySchema = z.array(z.json());

/**
 * A basis value in the shape `ai.suggestFields` wants: a trimmed string, an
 * id pulled off a picker's `{ id }` value (`ComboboxItem`-shaped or a raw
 * `{id}`), or a JSON-encoded number, boolean, array, or owned object.
 * Arrays include a prune target's current entries and sibling fields like
 * `aliases`. An unusable value becomes `null`.
 */
export function basisValueOf(value: unknown): string | null {
  const text = z.string().safeParse(value);
  if (text.success) {
    const trimmed = text.data.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return JSON.stringify(value);
  }
  const withId = basisIdSchema.safeParse(value);
  if (withId.success) {
    const trimmed = withId.data.id.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const array = basisArraySchema.safeParse(value);
  if (array.success) return JSON.stringify(array.data);
  const object = z.record(z.string(), z.json()).safeParse(value);
  if (object.success) return JSON.stringify(object.data);
  return null;
}
