import type { ReactNode } from "react";
import type { FieldValues, UseFormReturn } from "react-hook-form";

import { PickerField } from "~/entity/forms/picker-field";
import type { EntitySearchScope } from "~/entity/picker/entity-search-hooks";
import { requireReferenceEntitySearch } from "~/entity/picker/reference-entity-search";
import type { PickerEntity } from "~/ui/forms/combobox-types";

import type {
  FieldAssignmentPolicy,
  PrimitiveFieldModel,
  SpecializedIntentRendererProps,
} from "./entity-primitive-fields-core";

function suggestFieldFor(hasSuggest: boolean, key: string): string | undefined {
  return hasSuggest ? key : undefined;
}

export function SingularReferencePickerField({
  field,
  form,
  referenceEntity,
  description,
  scope,
  assignment,
}: {
  field: PrimitiveFieldModel;
  form: UseFormReturn<FieldValues>;
  referenceEntity: PickerEntity;
  description?: ReactNode;
  scope: EntitySearchScope | null | undefined;
  assignment: FieldAssignmentPolicy | undefined;
}) {
  return (
    <PickerField
      store="id"
      form={form}
      // SAFETY: `field.key` is one of this entity's own declared
      // model field keys; RHF's conditional path type cannot express
      // a runtime-selected field roster.
      name={field.key as never}
      // SAFETY: `referenceEntity` is a manifest-declared reference
      // target, always one of the picker's supported entities.
      entity={referenceEntity as never}
      label={field.label}
      clearable={field.nullable}
      description={description}
      SearchProvider={(
        assignment?.searchProviderFor ?? requireReferenceEntitySearch
      )(referenceEntity)}
      scope={scope}
      suggestField={suggestFieldFor(Boolean(field.control?.suggest), field.key)}
    />
  );
}

/**
 * `expense.vendor`: a roster-backed **name** (see `PickerField`'s `store="name"` doc
 * comment for why this isn't a plain text box), wired to its `suggest` field
 * the same way every other suggestable control is.
 */
export function VendorNameField({
  field,
  form,
}: SpecializedIntentRendererProps) {
  return (
    <PickerField
      store="name"
      entity="vendor"
      form={form}
      name={field.key}
      label={field.label}
      suggestField={suggestFieldFor(Boolean(field.control?.suggest), field.key)}
    />
  );
}

/**
 * A multi-reference field (`blockedByIds`, `candidateProductIds`): the full
 * id set, edited as member rows with the target’s scoped search picker.
 */
export function EntityMultiSelectField({
  field,
  form,
  scope,
}: SpecializedIntentRendererProps) {
  const referenceEntity = field.reference?.entity;
  if (referenceEntity === undefined)
    throw new Error(`Field ${field.key} is a multi-select without a reference`);
  return (
    <PickerField
      store="ids"
      form={form}
      name={field.key}
      // SAFETY: `referenceEntity` is a manifest-declared reference target,
      // always one of the picker's supported entities.
      entity={referenceEntity as never}
      label={field.label}
      SearchProvider={requireReferenceEntitySearch(referenceEntity)}
      scope={scope}
    />
  );
}
