import { type ReactNode, useMemo } from "react";
import {
  Controller,
  type FieldValues,
  type Path,
  type UseFormReturn,
} from "react-hook-form";

import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";

/** Above this many options a typed filter beats scanning the list. */
const CHOOSE_MODE_MAX = 12;
const NONE = "__none__";

/**
 * Lightweight option-only select field over `~/ui/forms/picker` — avoids
 * pulling entity record pickers, list queries, and suggestion machinery into
 * dialogs that only render static enum/option choices.
 */
export function OptionSelectField<TFieldValues extends FieldValues>({
  form,
  name,
  label,
  hideLabel,
  options,
  placeholder,
  nullable = false,
  noneLabel = "None",
  isLoading,
  disabled = false,
  description,
  suggestion,
  mode,
}: {
  form: UseFormReturn<TFieldValues>;
  name: Path<TFieldValues>;
  label?: string;
  hideLabel?: boolean;
  options: readonly PickerOption[];
  placeholder?: string;
  nullable?: boolean;
  noneLabel?: string;
  isLoading?: boolean;
  disabled?: boolean;
  description?: ReactNode;
  suggestion?: ReactNode;
  mode?: "search" | "choose";
}) {
  const items = useMemo(
    () =>
      nullable ? [{ value: NONE, label: noneLabel }, ...options] : options,
    [nullable, noneLabel, options],
  );
  return (
    <Controller
      control={form.control}
      name={name}
      render={({ field, fieldState }) => (
        <FormFieldGroup
          label={label}
          hideLabel={hideLabel}
          description={description}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          {({ controlId, describedBy, invalid }) => (
            <>
              <Picker
                mode={
                  mode ?? (items.length > CHOOSE_MODE_MAX ? "search" : "choose")
                }
                inputId={controlId}
                inputRef={field.ref}
                options={items}
                isLoading={isLoading}
                value={field.value ?? (nullable ? NONE : null)}
                onOpenChange={(open) => {
                  if (!open) field.onBlur();
                }}
                onValueChange={(value) => {
                  field.onBlur();
                  field.onChange(value === NONE ? null : value);
                }}
                placeholder={
                  placeholder ??
                  (label ? `Choose ${label.toLowerCase()}…` : undefined)
                }
                label={label}
                aria-describedby={describedBy}
                aria-invalid={invalid}
                disabled={disabled}
              />
              {suggestion}
            </>
          )}
        </FormFieldGroup>
      )}
    />
  );
}
