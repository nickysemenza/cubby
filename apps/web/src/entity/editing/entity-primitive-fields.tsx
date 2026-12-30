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
import { useRequiredStructuredFieldSchema } from "./structured-schema";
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
  const schema = useRequiredStructuredFieldSchema(entity, field.key);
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
  AutoSuggestSlot,
  FormFieldResolution,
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
