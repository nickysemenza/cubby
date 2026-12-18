import type { Entity } from "@cubby/schemas/entity";
import { filterSpecFromDescriptor } from "@cubby/schemas/entity-definitions/filter-descriptor-spec";
import type { GeneratedListFieldPresentation } from "@cubby/schemas/entity-projection-types";
import { filterFieldLabel } from "@cubby/schemas/filter-sentinel-fields";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import type { QueryClient } from "@tanstack/react-query";
import { match } from "ts-pattern";

import { resolveDateRange } from "~/lib/date-range-presets";
import type { FilterValueType } from "~/ui/data-ink/table/filter-bar-core";
import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import type { PickerOption } from "~/ui/forms/picker-option";

import * as behavior from "./filter-behavior";
import type { FilterSpecCore } from "./filters";
import {
  entityMetadata,
  listFieldPresentation,
  type EntityMetadataFor,
} from "./metadata";

/** A declared option glyph as the picker row's leading icon. */
const optionGlyphIcon = (glyph: string | null | undefined) => {
  const name = optionGlyphName(glyph);
  return name ? { icon: <OptionGlyph name={name} className="size-3.5" /> } : {};
};

export interface FilterSpec extends FilterSpecCore {
  presentation?: GeneratedListFieldPresentation;
  /** The filter's attribute icon (the descriptor's, or a custom spec's). */
  icon: CrossPlatformIconName;
  unsupportedReason?: string;
  group?: string;
  placeholder: string;
  options?: PickerOption[];
  optionsKey?: string;
  label?: string;
}

type FilterDescriptor = EntityMetadataFor<Entity>["filterDescriptors"][number];

const expandRules = {
  dateRange: resolveDateRange,
  expenseCount: behavior.resolveExpenseCount,
  vendorPurchases: behavior.resolveVendorPurchases,
  latestPurchaseDate: behavior.resolveLatestPurchaseDate,
  verifiedDate: behavior.resolveVerifiedDate,
  productPurchaseDate: behavior.resolveProductPurchaseDateFilter,
  productTask: behavior.resolveProductTaskFilter,
  taskDue: behavior.resolveTaskDueFilter,
  postedDate: behavior.resolvePostedDate,
  createdDate: behavior.resolveCreatedDate,
  updatedDate: behavior.resolveUpdatedDate,
};

/** What a declared filter's values are — the panel's glyph and editor. */
export const filterValueType = (spec: FilterSpec): FilterValueType =>
  match(spec.kind)
    .with("text", () => "text" as const)
    .with("boolean", () => "boolean" as const)
    .with("presence", () => "presence" as const)
    .with("idMulti", () => "entity" as const)
    .with("range", () =>
      spec.range?.number ? ("number" as const) : ("date" as const),
    )
    .otherwise(() =>
      spec.referenceEntity ? ("entity" as const) : ("enum" as const),
    );

/**
 * The Filters panel section a declared filter sits in: the titled edit
 * section holding its field, else one named by what its values are.
 */
export const filterGroup = (
  spec: FilterSpec,
  summary?: EntityMetadataFor<Entity>["summary"],
): string => {
  const keys = [spec.columnId, spec.field].filter(Boolean);
  const section = summary?.edit.sections.find(
    (candidate) =>
      candidate.title !== null &&
      candidate.fields.some((key) => keys.includes(key)),
  );
  if (section?.title) return section.title;
  const type = filterValueType(spec);
  return type === "entity"
    ? "Relations"
    : type === "date" || type === "number"
      ? "Dates & numbers"
      : type === "boolean" || type === "presence"
        ? "Quality"
        : "Other";
};

// Column filters share one compilation; a new metadata admission gets fresh descriptors.
// Compilation must use only frozen declaration data, never session, actor or request state.
const filtersByMetadata = new WeakMap<
  EntityMetadataFor<Entity>,
  readonly FilterSpec[]
>();

/** Adapt only the requested compiler slice. Exact wire semantics stay server-owned. */
export const getEntityFilters = (
  queryClient: QueryClient,
  entity: Entity,
): readonly FilterSpec[] => {
  const metadata = entityMetadata(queryClient, entity);
  const existing = filtersByMetadata.get(metadata);
  if (existing) return existing;
  const filters = metadata.filterDescriptors.map(
    (descriptor: FilterDescriptor): FilterSpec => {
      const brand = descriptor.brand;
      const spec: FilterSpec = {
        ...filterSpecFromDescriptor(descriptor, {
          ...(brand === null
            ? {}
            : {
                brand: (value: string) =>
                  parseShortcodeFor(brand.entity, value),
              }),
          ...(descriptor.expandRule === null
            ? {}
            : { rule: expandRules[descriptor.expandRule] }),
        }),
        presentation: listFieldPresentation(
          queryClient,
          entity,
          descriptor.columnId,
        ),
        placeholder: descriptor.placeholder,
        icon: descriptor.icon,
        ...(descriptor.optionSource
          ? { optionSource: descriptor.optionSource }
          : {}),
        ...(descriptor.options === null
          ? {}
          : {
              options: descriptor.options.map((option): PickerOption => ({
                value: option.value,
                label: option.label,
                ...("meta" in option ? { meta: option.meta } : {}),
                ...("color" in option ? { color: option.color } : {}),
                ...("role" in option ? { role: option.role } : {}),
                ...("glyph" in option && option.glyph
                  ? { glyph: option.glyph }
                  : {}),
                ...optionGlyphIcon("glyph" in option ? option.glyph : null),
              })),
            }),
        ...(descriptor.optionsKey === null
          ? {}
          : { optionsKey: descriptor.optionsKey }),
        ...(descriptor.label === null ? {} : { label: descriptor.label }),
        ...(brand === null
          ? {}
          : {
              referenceEntity: brand.entity,
              ...("optionsKind" in brand && brand.optionsKind
                ? { referenceOptionsKind: brand.optionsKind }
                : {}),
            }),
      };
      return { ...spec, group: filterGroup(spec, metadata.summary) };
    },
  );
  filtersByMetadata.set(metadata, filters);
  return filters;
};

/**
 * A spec's Filters-menu label: its declared `label`, else the noun its
 * placeholder names ("Filter by related expenses id..." → "Expenses"). A
 * presence filter reads as its predicate ("Has expenses") so it never
 * shares a label with the relation's picker.
 */
export const filterSpecLabel = (
  spec: Pick<
    FilterSpec,
    "label" | "placeholder" | "columnId" | "kind" | "presentation"
  >,
): string => spec.presentation?.filter.label ?? filterFieldLabel(spec);
