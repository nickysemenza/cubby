import { useQueryClient } from "@tanstack/react-query";

import type { SpecializedIntentRendererProps } from "./entity-primitive-fields-core";
import { structuredSchemaFor } from "./structured-schema";
import { StructuredValueFieldCore } from "./structured-value-field-core";

export function StructuredFieldRenderer({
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
    <StructuredValueFieldCore
      form={form}
      name={field.key}
      label={field.label}
      schema={schema}
      creating={mode === "create"}
    />
  );
}
