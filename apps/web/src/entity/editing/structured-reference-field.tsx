import type { StructuredValueSchema } from "@cubby/schemas/structured-value-schema";
import type { FieldValues, UseFormReturn } from "react-hook-form";
import type { z } from "zod";

import { PickerField } from "~/entity/forms/picker-field";
import { requireReferenceEntitySearch } from "~/entity/picker/reference-entity-search";
import { useSelectedPickerItems } from "~/entity/picker/selected-items";
import type { PickerEntity } from "~/ui/forms/combobox-types";

import type { SearchProviderFor } from "./entity-primitive-fields-core";
import { rowTitle } from "./structured-value";

// SAFETY: a nested structured path (`rows.0.ingredientId`) is a runtime string,
// and RHF's field-path type cannot express a schema-driven path.
const asPath = (path: string) => path as never;

export function StructuredReferencePicker({
  form,
  path,
  label,
  entity,
  clearable,
  searchProviderFor,
}: {
  form: UseFormReturn<FieldValues>;
  path: string;
  label: string;
  entity: PickerEntity;
  clearable: boolean;
  searchProviderFor: SearchProviderFor | undefined;
}) {
  return (
    <PickerField
      store="id"
      form={form}
      name={asPath(path)}
      entity={entity}
      label={label}
      clearable={clearable}
      SearchProvider={(searchProviderFor ?? requireReferenceEntitySearch)(
        entity,
      )}
    />
  );
}

export function StructuredArrayRowReferenceTitle({
  entity,
  referenceId,
  value,
  item,
  fallback,
}: {
  entity: PickerEntity;
  referenceId: string;
  value: z.core.util.JSONType;
  item: StructuredValueSchema;
  fallback: string;
}) {
  const [record] = useSelectedPickerItems(entity, [referenceId], []);
  const referenceName = () =>
    record && !record.pending && record.name !== record.id ? record.name : null;
  return (
    <h4 className="my-0 truncate text-xs font-medium text-muted-foreground">
      {rowTitle(value, item, referenceName) ?? fallback}
    </h4>
  );
}
