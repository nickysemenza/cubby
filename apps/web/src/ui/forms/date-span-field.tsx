import { dateRangeSchema, dateRangeFromDates } from "@cubby/schemas/date-range";
import {
  Controller,
  type FieldValues,
  type UseFormReturn,
} from "react-hook-form";
import { z } from "zod";

import { DateSpanInput } from "~/ui/data-ink/date-span-input";

import { FormFieldGroup } from "./form-field-group";

// Keep invalid endpoint ordering visible while the form reports its schema error.
const editableRange = z.object(dateRangeSchema.shape).nullish();

export function DateRangeField({
  form,
  name,
  label,
  clearable,
  semantics,
}: {
  form: UseFormReturn<FieldValues>;
  name: string;
  label: string;
  clearable: boolean;
  semantics: "deadline" | "period";
}) {
  return (
    <Controller
      control={form.control}
      name={name}
      render={({ field, fieldState }) => {
        const value = editableRange.parse(field.value);
        return (
          <FormFieldGroup
            label={label}
            error={fieldState.error}
            invalid={fieldState.invalid}
          >
            {({ controlId, describedBy }) => (
              <DateSpanInput
                id={controlId}
                label={label}
                semantics={semantics}
                start={value?.start ?? null}
                end={value?.end ?? null}
                clearable={clearable}
                invalid={fieldState.invalid}
                describedBy={describedBy}
                inputRef={field.ref}
                onBlur={field.onBlur}
                onChange={({ start, end }) =>
                  field.onChange(dateRangeFromDates(start, end))
                }
              />
            )}
          </FormFieldGroup>
        );
      }}
    />
  );
}
