import type { FieldSuggestion } from "@cubby/schemas/ai";
import { HIGH_CONFIDENCE_PROBABILITY } from "@cubby/schemas/ai-evaluation";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { suggestApplyPolicy } from "@cubby/schemas/field-suggestion-policy";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import {
  type FieldValues,
  type Path,
  type PathValue,
  useFormState,
  type UseFormReturn,
} from "react-hook-form";
import { z } from "zod";

import { enumFieldLabel } from "~/entity/display/enum-field-display";
import { entityMetadata } from "~/entity/metadata";
import type { ComboboxItem } from "~/ui/forms/combobox-types";

import { basisValueOf } from "./field-suggestion";
import {
  type FieldSuggestionContextValue,
  useFieldSuggestionContext,
} from "./field-suggestion-provider";

export interface UseAutoFieldSuggestionResult {
  currentLabel: string | null;
  currentValue: string | null;
  questionKey: string;
  suggestion: FieldSuggestion | null;
  /** The field's current value already equals the suggestion (auto-filled or
   * manually picked the same thing). */
  applied: boolean;
  isPending: boolean;
  /** Writes the suggestion, dirtying and touching the field — for hint
   * surfaces (edit mode, or once a manual edit has cleared the auto-fill). */
  apply: () => void | Promise<void>;
  /** The suggestion rendered as a `ComboboxItem`, for a reference-valued
   * field whose picker needs a label for an id it just silently wrote (the
   * id alone would otherwise render as a bare shortcode). */
  seedItem: ComboboxItem | null;
  /** The winner plus every alternative, each carrying a pinned "Cubby's guess"
   * `presentation.group` (order -1, ahead of every other group) and a
   * rounded-percent trailing chip — a picker merges these ahead of its own
   * roster so a `suggestField` reference picker always shows the decision model's ranking,
   * not just the single value it silently wrote. Empty with no suggestion. */
  seedItems: readonly ComboboxItem[];
}

/** Stable empty array — `NO_SUGGESTION`'s `seedItems` and the no-suggestion
 * path below must never allocate a fresh `[]` per render (web-runtime
 * hook-default rule). */
const EMPTY_SEED_ITEMS: readonly ComboboxItem[] = [];

const NO_SUGGESTION: UseAutoFieldSuggestionResult = {
  currentLabel: null,
  currentValue: null,
  questionKey: "",
  suggestion: null,
  applied: false,
  isPending: false,
  apply: () => {},
  seedItem: null,
  seedItems: EMPTY_SEED_ITEMS,
};

/** "Cubby's guess" pins ahead of every other picker group (`order: -1`,
 * below every real group's `order >= 0`). */
export const GUESS_GROUP = { id: "guess", label: "Cubby's guess", order: -1 };

/** A runner-up that rounds to "0%" is a distribution artifact, not a
 * candidate worth pinning; the decision model always returns the full map, so the floor is
 * what keeps a confident winner from dragging three noise rows with it. */
const MIN_SEED_PROBABILITY = 0.05;

/** The decision model's confidence as the row's trailing chip. */
const suggestedConfidence = (probability: number | null) =>
  probability == null ? [] : [{ text: `${Math.round(probability * 100)}%` }];

/** What a suggestion writes into a form field: a raw id for `valueKind:"id"`,
 * a full picker item for `"item"`. */
type SuggestionWriteValue = string | ComboboxItem | null;

const comboboxItemIdSchema = z.object({ id: z.string() });

function explicitModeField(entity: string | undefined, field: string) {
  if (entity !== "task") return null;
  if (field === "projectId") return "projectMode";
  return null;
}

function suggestionSeedItem(suggestion: FieldSuggestion): ComboboxItem | null {
  if (!suggestion.value) return null;
  return {
    id: suggestion.value,
    shortcode: suggestion.value,
    name: suggestion.label ?? suggestion.value,
    detail: suggestion.detail ?? undefined,
  };
}

/** The winner plus every alternative, in the decision model's ranked order, each pinned
 * into the "Cubby's guess" group. `[]` when there is no winner to seed from —
 * `alternatives` alone (a stale winner, an unresolved target) is never
 * seeded on its own. */
function suggestionSeedItems(suggestion: FieldSuggestion): ComboboxItem[] {
  const winner = suggestionSeedItem(suggestion);
  if (!winner) return [];
  return [
    {
      ...winner,
      presentation: {
        group: GUESS_GROUP,
        trailing: suggestedConfidence(suggestion.probability),
      },
    },
    ...suggestion.alternatives
      .filter((alternative) => alternative.probability >= MIN_SEED_PROBABILITY)
      .map((alternative): ComboboxItem => ({
        id: alternative.value,
        shortcode: alternative.value,
        name: alternative.label,
        detail: alternative.detail ?? undefined,
        presentation: {
          group: GUESS_GROUP,
          trailing: suggestedConfidence(alternative.probability),
        },
      })),
  ];
}

function suggestionValueFor(
  suggestion: FieldSuggestion,
  valueKind: "id" | "item",
): SuggestionWriteValue {
  return valueKind === "item"
    ? suggestionSeedItem(suggestion)
    : suggestion.value;
}

/** Compares a field's raw current value (untyped — `name` is a generic RHF
 * `Path`, so the caller's concrete field type isn't visible here) against the
 * suggestion, narrowing through zod rather than a hand-rolled `typeof`/`in`
 * check. */
function currentEquals(
  current: unknown,
  suggestion: FieldSuggestion,
  valueKind: "id" | "item",
): boolean {
  if (!suggestion.value) return false;
  if (valueKind === "item") {
    const item = comboboxItemIdSchema.safeParse(current);
    return item.success && item.data.id === suggestion.value;
  }
  const text = z.string().safeParse(current);
  return text.success && text.data === suggestion.value;
}

function financeProposalBelongsToEditor(
  context: FieldSuggestionContextValue | null,
  review: NonNullable<FieldSuggestion["financeReview"]>,
): context is FieldSuggestionContextValue {
  return (
    context !== null &&
    context.mode === "edit" &&
    context.entity === review.entity &&
    context.entityId === review.entityId
  );
}

function sameFinanceEditor(
  current: FieldSuggestionContextValue | null,
  expected: FieldSuggestionContextValue,
) {
  return (
    current?.entityId === expected.entityId &&
    current?.entity === expected.entity &&
    current?.mode === expected.mode &&
    current?.editorScope === expected.editorScope
  );
}

/**
 * Per-field half of the auto-suggest system. Reads the mounted
 * `FieldSuggestionProvider`'s answer for `field` (a manifest target key, e.g.
 * `"trade"` — distinct from `name`, the RHF path, which can differ under
 * `paths` remapping), silently fills it in while the field is untouched in
 * create mode, and exposes an explicit `apply()` for hint surfaces.
 *
 * Without a mounted provider this is a no-op: every field is `null`/`false`,
 * so a component can call this hook unconditionally regardless of whether its
 * surface has opted into suggestions.
 *
 * **Why not `useAiProposal`**: that hook ties a proposal to a `basisKey`
 * snapshot taken at request time and requires a human to trigger `request()`
 * — it's built for the button-driven USDA/description surfaces, where a
 * person decides when to ask. Here the query key IS the basis
 * (`useEntitySuggestionsQuery`), so staleness is structural: a response can
 * never be shown against a basis it wasn't asked about, and there's no
 * separate "is this still the question I asked" check to reproduce.
 *
 */
export function useAutoFieldSuggestion<TFieldValues extends FieldValues>({
  form,
  name,
  field,
  disabled = false,
  valueKind = "id",
  applyPolicy = suggestApplyPolicy,
}: {
  form: UseFormReturn<TFieldValues>;
  name: Path<TFieldValues>;
  field: string;
  disabled?: boolean;
  valueKind?: "id" | "item";
  applyPolicy?: typeof suggestApplyPolicy;
}): UseAutoFieldSuggestionResult {
  const queryClient = useQueryClient();
  const context = useFieldSuggestionContext();
  // Subscribed only so this re-renders when dirtiness changes — `setValue`
  // without options never touches `dirtyFields`, so the silent auto-fill
  // below cannot itself trigger this subscription; the visible value change
  // it causes reaches this component through the caller's own Controller
  // instead (every primitive in step 3 renders its suggest slot inside that
  // Controller's `render` prop).
  const formState = useFormState({ control: form.control, name });
  const state = form.getFieldState(name, formState);
  const isDirty = state.isDirty || state.isTouched;
  const activeContext = useRef(context);
  activeContext.current = context;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const suggestion = context?.suggestions[field] ?? null;
  const outcome = context?.outcomeFor(field) ?? null;
  const isGuess = outcome?.kind === "evaluated" && outcome.answer === "guess";
  const resolution = context?.resolutionFor(field) ?? null;
  const autoApplyAllowed =
    context !== null && applyPolicy(context.entity, field) === "auto";
  const current: unknown = form.getValues(name);
  const applied = suggestion
    ? currentEquals(current, suggestion, valueKind)
    : false;

  useEffect(() => {
    if (
      !context ||
      disabled ||
      context.mode !== "create" ||
      !autoApplyAllowed ||
      suggestion?.financeReview ||
      isDirty ||
      context.isFetching ||
      (resolution !== null &&
        !(
          resolution.current.assignment?.kind === "inherit" &&
          fieldValueOf(resolution) === null
        )) ||
      !suggestion?.value ||
      isGuess ||
      suggestion.confidence === "low" ||
      suggestion.probability == null ||
      suggestion.probability < HIGH_CONFIDENCE_PROBABILITY ||
      applied
    ) {
      return;
    }
    // SAFETY: `name` is a caller-owned `Path<TFieldValues>`; `valueKind`
    // (set by the same caller) declares that this path holds either the raw
    // id string or a `ComboboxItem` — a relationship the generic form type
    // can't express here.
    form.setValue(
      name,
      suggestionValueFor(suggestion, valueKind) as PathValue<
        TFieldValues,
        Path<TFieldValues>
      >,
    );
    const modeField = explicitModeField(context.entity, field);
    if (modeField) {
      // SAFETY: explicitModeField returns only generated Task mode paths, and
      // both accept the literal `explicit` in the mounted Task form.
      form.setValue(
        modeField as Path<TFieldValues>,
        "explicit" as PathValue<TFieldValues, Path<TFieldValues>>,
      );
    }
    context.markAutoFilled(field, suggestion.value);
  }, [
    context,
    disabled,
    autoApplyAllowed,
    isDirty,
    isGuess,
    suggestion,
    applied,
    form,
    name,
    field,
    valueKind,
    resolution,
  ]);

  useEffect(() => {
    if (isDirty) context?.clearAutoFilled(field);
  }, [isDirty, context, field]);

  // Retract a stale auto-fill: the value this hook wrote was the answer to an
  // earlier basis, and the settled query for the current basis has no
  // suggestion for this field (the model declined, or the basis fell below
  // the threshold). Left in place it would read as a live pick with no hint
  // explaining it. `resetField` restores the field's own default without
  // dirtying it, so the field stays eligible for the next suggestion.
  useEffect(() => {
    if (
      !context ||
      disabled ||
      context.mode !== "create" ||
      !autoApplyAllowed ||
      suggestion?.financeReview ||
      isDirty ||
      context.isFetching ||
      (suggestion?.value && !isGuess) ||
      !context.isAutoFilled(field)
    ) {
      return;
    }
    form.resetField(name);
    const modeField = explicitModeField(context.entity, field);
    if (modeField) {
      // SAFETY: explicitModeField returns only generated Task mode paths.
      form.setValue(
        modeField as Path<TFieldValues>,
        "inherit" as PathValue<TFieldValues, Path<TFieldValues>>,
      );
    }
    context.clearAutoFilled(field);
  }, [
    context,
    disabled,
    autoApplyAllowed,
    isDirty,
    isGuess,
    suggestion,
    form,
    name,
    field,
  ]);

  const apply = useCallback(async () => {
    if (
      !suggestion?.value ||
      context?.isFetching ||
      basisValueOf(form.getValues(name)) !== basisValueOf(current)
    )
      return;
    if (suggestion.financeReview) {
      if (!financeProposalBelongsToEditor(context, suggestion.financeReview))
        return;
      const saved = await context.applyFinanceCategory(suggestion);
      if (
        !mounted.current ||
        !sameFinanceEditor(activeContext.current, context)
      )
        return;
      const latestValue = form.getValues(name);
      const changedDuringApply =
        basisValueOf(latestValue) !== basisValueOf(current);
      // SAFETY: the caller-declared valueKind is the same field/value contract
      // as local suggestion application; the server confirms the category ID.
      form.resetField(name, {
        defaultValue: suggestionValueFor(
          {
            ...suggestion,
            value:
              saved[suggestion.financeReview?.field ?? "spendingCategoryId"] ??
              null,
          },
          valueKind,
        ) as PathValue<TFieldValues, Path<TFieldValues>>,
      });
      if (changedDuringApply) {
        // Keep the newer draft against the category actually saved by the RPC.
        form.setValue(name, latestValue, {
          shouldDirty: true,
          shouldTouch: true,
        });
      }
      context.clearAutoFilled(field);
      return;
    }
    // SAFETY: see the auto-fill effect above — same caller-declared
    // `valueKind` relationship.
    form.setValue(
      name,
      suggestionValueFor(suggestion, valueKind) as PathValue<
        TFieldValues,
        Path<TFieldValues>
      >,
      { shouldDirty: true, shouldTouch: true },
    );
    const modeField = explicitModeField(context?.entity, field);
    if (modeField) {
      // SAFETY: the only two modeField literals name Task form fields whose
      // generated input contract accepts the literal "explicit".
      form.setValue(
        modeField as Path<TFieldValues>,
        "explicit" as PathValue<TFieldValues, Path<TFieldValues>>,
        { shouldDirty: true },
      );
    }
  }, [suggestion, valueKind, form, name, context, current, field]);

  if (!context) {
    // A `suggestField` control rendered outside a mounted
    // `FieldSuggestionProvider` used to fail silently here (every suggestion
    // is simply absent), which is exactly why the Discard dialogs' missing
    // provider went unnoticed for as long as it did. Loud in dev only — a
    // caller that intentionally has no provider yet passes `disabled`.
    if (import.meta.env.DEV && !disabled) {
      console.error(
        `useAutoFieldSuggestion: field "${field}" has no FieldSuggestionProvider mounted above it. Wrap the form in one, or pass disabled to suppress this.`,
      );
    }
    return NO_SUGGESTION;
  }

  return {
    currentLabel:
      (entityMetadata(queryClient, context.entity).fields.fields.find(
        (candidate) => candidate.key === field,
      )?.kind === "enum"
        ? enumFieldLabel(
            queryClient,
            context.entity,
            field,
            basisValueOf(current),
          )
        : null) ??
      z.object({ name: z.string() }).safeParse(current).data?.name ??
      basisValueOf(current),
    currentValue: basisValueOf(current),
    questionKey: context.questionKey,
    suggestion,
    applied,
    isPending: context.isFetching,
    apply,
    seedItem: suggestion ? suggestionSeedItem(suggestion) : null,
    seedItems: suggestion ? suggestionSeedItems(suggestion) : EMPTY_SEED_ITEMS,
  };
}
