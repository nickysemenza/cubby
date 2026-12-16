import { projectSite } from "~/entity/components/project-sites";
import { AliasesField } from "~/ui/forms/aliases-field";

import type { SpecializedIntentRendererProps } from "./entity-primitive-fields-core";

/**
 * The shared `string[]` list editor for any `control.renderer: "tag-list"`
 * field (ingredient/location aliases, ingredient's enrichment exclusions,
 * …) — one control for every declaration that reuses this convention name,
 * keyed by the field's own key so multiple tag-list fields on one intent
 * render independently.
 */
export function TagListField({
  entity,
  field,
  form,
}: SpecializedIntentRendererProps) {
  const sites = entity === "project" && field.key === "locations";
  return (
    <AliasesField
      form={form}
      name={field.key}
      renderChip={sites ? projectSite : undefined}
      commitOnBlur={sites}
      title={field.label}
      placeholder={sites ? "Add a site name" : undefined}
    />
  );
}
