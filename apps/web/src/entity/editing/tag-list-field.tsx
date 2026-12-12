import { AliasesField } from "~/ui/forms/aliases-field";

import type { SpecializedIntentRendererProps } from "./entity-primitive-fields-core";

/**
 * The shared `string[]` list editor for any `control.renderer: "tag-list"`
 * field (ingredient/location aliases, ingredient's enrichment exclusions,
 * …) — one control for every declaration that reuses this convention name,
 * keyed by the field's own key so multiple tag-list fields on one intent
 * render independently.
 */
export function TagListField({ field, form }: SpecializedIntentRendererProps) {
  return <AliasesField form={form} name={field.key} title={field.label} />;
}
