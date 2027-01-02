import type { ShortcodeType } from "@cubby/schemas/values/shortcode";

/** Standard two-choice boolean filter option pair. */
export const booleanOptions = (trueLabel: string, falseLabel: string) => [
  { value: "true", label: trueLabel },
  { value: "false", label: falseLabel },
];

/** Standard presence filter option pair (`has` / `none`, both meta). */
export const presenceOptions = (hasLabel: string, noneLabel = "(none)") => [
  { value: "has", label: hasLabel, meta: true as const },
  { value: "none", label: noneLabel, meta: true as const },
];

/**
 * Standard 3-descriptor set for a cross-entity relation filter:
 * text search on `related:<entity>.<relation>`, `idMulti` on `<idColumn>`,
 * and presence on `<presenceColumn>`.
 */
export const relatedFilterTriplet = (spec: {
  columnId: string;
  field: string;
  urlKey: string;
  entity: ShortcodeType;
  label: string;
  idColumnId: string;
  presenceColumnId: string;
  idPlaceholder?: string;
  presencePlaceholder?: string;
  searchPlaceholder?: string;
}) => [
  {
    columnId: spec.columnId,
    field: spec.field,
    urlKey: spec.urlKey,
    kind: "text" as const,
    deriveSchema: false as const,
    placeholder: spec.searchPlaceholder ?? `Search ${spec.label}...`,
  },
  {
    columnId: spec.idColumnId,
    kind: "idMulti" as const,
    deriveSchema: false as const,
    placeholder: spec.idPlaceholder ?? `Filter by ${spec.label} id...`,
    brandRef: { entity: spec.entity },
  },
  {
    columnId: spec.presenceColumnId,
    kind: "presence" as const,
    deriveSchema: false as const,
    placeholder: spec.presencePlaceholder ?? `Filter ${spec.label} presence...`,
  },
];
