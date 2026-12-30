import type { Entity } from "@cubby/schemas/entity";
import { type ReactNode, useEffect, useMemo } from "react";
import {
  Controller,
  type FieldValues,
  type UseFormReturn,
  useWatch,
} from "react-hook-form";

import {
  COMMON_FOREIGN_CURRENCY_OPTIONS,
  ForeignAmountInput,
} from "~/ui/forms/foreign-amount-field";
import { FormFieldGroup } from "~/ui/forms/form-field-group";

import type { EntityFieldExtensions } from "./entity-field-extensions";
import type { EditMode } from "./entity-field-presentation";
import type {
  PrimitiveFieldModel,
  PrimitiveFieldOptions,
} from "./entity-primitive-fields-core";
import { OptionSelectField } from "./option-select-field";
import {
  presentEntitySelectOptions,
  type EntitySelectOption,
} from "./select-options";

function selectOptionsFor(
  entity: Entity,
  field: PrimitiveFieldModel,
  mode: EditMode,
  overrides: readonly EntitySelectOption[] | undefined,
) {
  const declared =
    overrides ??
    (mode === "edit"
      ? (field.control?.options ?? field.display.valueOptions ?? [])
      : (field.control?.options ?? []));
  return presentEntitySelectOptions(entity, field.key, declared, mode);
}

/** Keep the picker roster stable within this mounted control's metadata scope. */
export function PrimitiveSelectField({
  entity,
  field,
  mode,
  fieldOptions,
  extensions,
  ...props
}: {
  entity: Entity;
  field: PrimitiveFieldModel;
  mode: EditMode;
  fieldOptions: PrimitiveFieldOptions;
  extensions: EntityFieldExtensions;
  form: UseFormReturn<FieldValues>;
  name: string;
  label: string;
  placeholder?: string;
  description?: ReactNode;
}) {
  const overrides = fieldOptions.options;
  const options = useMemo(
    () => selectOptionsFor(entity, field, mode, overrides),
    [entity, field, mode, overrides],
  );
  const suggestField = field.control?.suggest ? field.key : undefined;
  const SuggestSlot = extensions.AutoSuggestSlot;
  return (
    <OptionSelectField
      {...props}
      options={options}
      nullable={field.nullable}
      noneLabel={
        field.resolution?.reset[field.key] === null && !field.resolution.none
          ? "Inherit"
          : undefined
      }
      disabled={fieldOptions.disabled}
      suggestion={
        suggestField ? (
          <SuggestSlot
            form={props.form}
            name={props.name}
            field={suggestField}
            disabled={fieldOptions.disabled}
          />
        ) : undefined
      }
    />
  );
}

export function SourceCurrencyFormField({
  entity,
  name,
  form,
  label,
  description,
}: {
  entity: "purchase" | "expense";
  name: string;
  form: UseFormReturn<FieldValues>;
  label: string;
  description?: ReactNode;
}) {
  const watchedCurrency = useWatch({ control: form.control, name });
  useEffect(() => {
    if (watchedCurrency !== null && watchedCurrency !== "") return;
    if (entity === "purchase") {
      if (form.getValues("sourceStatedTotalMinor") != null)
        form.setValue("sourceStatedTotalMinor", null);
      if (form.getValues("fxStatus") != null) form.setValue("fxStatus", null);
      if (form.getValues("fxRate") != null) form.setValue("fxRate", null);
      if (form.getValues("fxRateDate") != null)
        form.setValue("fxRateDate", null);
    } else if (form.getValues("sourceCostMinor") != null) {
      form.setValue("sourceCostMinor", null);
    }
  }, [entity, form, watchedCurrency]);

  return (
    <OptionSelectField
      form={form}
      name={name}
      mode="search"
      nullable
      noneLabel="USD (default)"
      label={label}
      description={description}
      placeholder="USD (default)"
      options={COMMON_FOREIGN_CURRENCY_OPTIONS}
    />
  );
}

export function ForeignMinorAmountFormField({
  controlId,
  descriptionId,
  errorId,
  name,
  form,
  label,
  description,
  placeholder,
}: {
  controlId: string;
  descriptionId: string;
  errorId: string;
  name: string;
  form: UseFormReturn<FieldValues>;
  label: string;
  description?: ReactNode;
  placeholder?: string;
}) {
  const watchedCurrency = useWatch({
    control: form.control,
    name: "sourceCurrency",
  });
  const currency = typeof watchedCurrency === "string" ? watchedCurrency : null;
  return (
    <Controller
      control={form.control}
      name={name}
      render={({ field: rhfField, fieldState }) => (
        <FormFieldGroup
          htmlFor={controlId}
          descriptionId={descriptionId}
          errorId={errorId}
          label={label}
          description={description}
          invalid={fieldState.invalid}
          error={fieldState.error}
        >
          <ForeignAmountInput
            id={controlId}
            name={rhfField.name}
            ref={rhfField.ref}
            currency={currency}
            minorValue={
              typeof rhfField.value === "number" ? rhfField.value : null
            }
            onBlur={rhfField.onBlur}
            placeholder={placeholder}
            onMinorChange={(nextMinor) => rhfField.onChange(nextMinor)}
            ariaInvalid={fieldState.invalid}
            ariaDescribedBy={
              [
                description ? descriptionId : null,
                fieldState.error ? errorId : null,
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
          />
        </FormFieldGroup>
      )}
    />
  );
}
