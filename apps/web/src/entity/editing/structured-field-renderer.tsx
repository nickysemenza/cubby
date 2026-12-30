import type { SpecializedIntentRendererProps } from "./entity-primitive-fields-core";
import { useRequiredStructuredFieldSchema } from "./structured-schema";
import { StructuredValueFieldCore } from "./structured-value-field-core";

export function StructuredFieldRenderer({
  entity,
  field,
  form,
  mode,
}: SpecializedIntentRendererProps) {
  const schema = useRequiredStructuredFieldSchema(entity, field.key);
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
