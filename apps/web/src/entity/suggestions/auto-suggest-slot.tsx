import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import { suggestApplyPolicy } from "@cubby/schemas/field-suggestion-policy";
import { useQueryClient } from "@tanstack/react-query";
import type { FieldValues, Path, UseFormReturn } from "react-hook-form";

import { renderSuggestedListFieldValue } from "~/entity/display/field-value-renderers";
import { entityMetadata } from "~/entity/metadata";
import { Button } from "~/ui/primitives/button";

import { FieldSuggestionHint } from "./field-suggestion-hint";
import { useFieldSuggestionContext } from "./field-suggestion-provider";
import { FormFieldResolution } from "./form-field-resolution";
import {
  useAutoFieldSuggestion,
  type UseAutoFieldSuggestionResult,
} from "./use-auto-field-suggestion";

/**
 * The `useAutoFieldSuggestion` + suggestion controls pairing for a field that
 * has no candidate roster of its own (a text field). Mounted only when the
 * field's `suggestField` is set — a no-op without a `FieldSuggestionProvider`
 * above it, same as the hook it wraps. `PickerField` calls the hook itself,
 * because its roster needs the seed items, and renders
 * {@link AutoSuggestControls}.
 */
export function AutoSuggestSlot<TFieldValues extends FieldValues>({
  form,
  name,
  field,
  disabled,
}: {
  form: UseFormReturn<TFieldValues>;
  name: Path<TFieldValues>;
  /** The manifest target key this field suggests, e.g. `"trade"`. */
  field: string;
  disabled?: boolean;
}) {
  const result = useAutoFieldSuggestion({
    form,
    name,
    field,
    disabled,
  });
  return (
    <AutoSuggestControls
      form={form}
      field={field}
      result={result}
      disabled={disabled}
    />
  );
}

/**
 * Everything a suggest-enabled field renders under its control: the
 * review-required "Suggest …" request, the field's resolution line, and the
 * suggestion hint. `currentLabel` overrides the hook's own label when the
 * caller knows a better one (a picker's selected record name).
 */
export function AutoSuggestControls<TFieldValues extends FieldValues>({
  form,
  field,
  result,
  currentLabel,
  disabled,
}: {
  form: UseFormReturn<TFieldValues>;
  field: string;
  result: UseAutoFieldSuggestionResult;
  currentLabel?: string;
  disabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const context = useFieldSuggestionContext();
  // Widened first: `find` across every entity's field tuple is too complex a union.
  const fields: EntityFieldModel["fields"] = context
    ? entityMetadata(queryClient, context.entity).fields.fields
    : [];
  const definition = fields.find((item) => item.key === field);
  return (
    <>
      {definition &&
        context &&
        suggestApplyPolicy(context.entity, field) === "review" &&
        context.requestSuggestions && (
          <Button
            type="button"
            variant="link"
            size="sm"
            disabled={result.isPending || disabled}
            onClick={() => context.requestSuggestions?.()}
          >
            Suggest {definition.label.toLowerCase()}
          </Button>
        )}
      <FormFieldResolution form={form} field={field} />
      <FieldSuggestionHint
        renderValue={
          context
            ? (value, label) =>
                renderSuggestedListFieldValue(
                  queryClient,
                  context.entity,
                  { id: context.entityId ?? "" },
                  field,
                  value,
                  label,
                )
            : undefined
        }
        currentLabel={currentLabel ?? result.currentLabel}
        currentValue={result.currentValue}
        questionKey={result.questionKey}
        suggestion={result.suggestion}
        applied={result.applied}
        pending={result.isPending}
        onApply={result.apply}
        outcome={context?.outcomeFor(field) ?? null}
      />
    </>
  );
}
