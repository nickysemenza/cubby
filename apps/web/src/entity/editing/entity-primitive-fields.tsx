import { useQueryClient } from "@tanstack/react-query";
import type { ComponentProps } from "react";

import { FieldProvenance } from "~/entity/fields/field-provenance";
import { AutoSuggestSlot } from "~/entity/suggestions/auto-suggest-slot";
import { FormFieldResolution } from "~/entity/suggestions/form-field-resolution";
import { DateRangeField } from "~/ui/forms/date-span-field";

import {
  type EntityFieldExtensions,
  EntityFieldExtensionsProvider,
} from "./entity-field-extensions";
import {
  EntityIntentFieldsCore,
  EntityPrimitiveFieldsCore,
  renderIntentFieldCore,
  type SpecializedIntentRendererProps,
} from "./entity-primitive-fields-core";
import {
  EntityMultiSelectField,
  SingularReferencePickerField,
  VendorNameField,
} from "./entity-reference-fields";
import {
  ForeignMinorAmountFormField,
  PrimitiveSelectField,
  SourceCurrencyFormField,
} from "./entity-select-controls";
import { structuredSchemaFor } from "./structured-schema";
import { StructuredValueField } from "./structured-value-field";
import { TagListField } from "./tag-list-field";

export {
  controlRendererCoverage,
  requiredFieldModel,
  type PrimitiveFieldModel,
  type SearchProviderFor,
  type SpecializedIntentRendererProps,
} from "./entity-primitive-fields-core";

function SyncStructuredFieldRenderer({
  entity,
  field,
  form,
  mode,
}: SpecializedIntentRendererProps) {
  const queryClient = useQueryClient();
  const schema = structuredSchemaFor(queryClient, entity, field.key);
  if (schema === undefined)
    throw new Error(
      `${entity}.${field.key} is a structured-field with no valueSchema; classify it in nativeCoverage.structuredField`,
    );
  return (
    <StructuredValueField
      form={form}
      name={field.key}
      label={field.label}
      schema={schema}
      creating={mode === "create"}
    />
  );
}

const syncEntityFieldExtensions: EntityFieldExtensions = {
  PrimitiveSelectField,
  SourceCurrencyFormField,
  ForeignMinorAmountFormField,
  TagListField,
  SingularReferenceField: SingularReferencePickerField,
  EntityMultiSelectField,
  VendorNameField,
  StructuredFieldRenderer: SyncStructuredFieldRenderer,
  AutoSuggestSlot: ({ form, name, field, disabled }) => (
    <AutoSuggestSlot
      form={form}
      name={name}
      field={field}
      disabled={disabled}
    />
  ),
  FormFieldResolution: ({ entity, form, field }) => (
    <FormFieldResolution entity={entity} form={form} field={field} />
  ),
  DateRangeField,
  FieldProvenance,
  suspendSpecializedInParent: false,
};

export function EntityPrimitiveFields(
  props: ComponentProps<typeof EntityPrimitiveFieldsCore>,
) {
  return (
    <EntityFieldExtensionsProvider extensions={syncEntityFieldExtensions}>
      <EntityPrimitiveFieldsCore {...props} />
    </EntityFieldExtensionsProvider>
  );
}

export function EntityIntentFields(
  props: ComponentProps<typeof EntityIntentFieldsCore>,
) {
  return (
    <EntityFieldExtensionsProvider extensions={syncEntityFieldExtensions}>
      <EntityIntentFieldsCore {...props} />
    </EntityFieldExtensionsProvider>
  );
}

export function renderIntentField(
  input: Omit<Parameters<typeof renderIntentFieldCore>[0], "extensions">,
) {
  return renderIntentFieldCore({
    ...input,
    extensions: syncEntityFieldExtensions,
  });
}
