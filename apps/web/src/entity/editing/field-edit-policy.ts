import type { Entity } from "@cubby/schemas/entity";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import type { QueryClient } from "@tanstack/react-query";

import { isGeneratedBrowserCrudEntity } from "~/entity/entity-contracts";
import { entityMetadata } from "~/entity/metadata";
import { isReferencePickerEntity } from "~/ui/forms/reference-picker-entities";

type Field = EntityFieldModel["fields"][number];

/** Scalar controls that the shared inline editor renders as an `EditableCell`. */
const INLINE_EDITABLE_CONTROLS: ReadonlySet<string> = new Set([
  "text",
  "textarea",
  "number",
  "date",
  "dateRange",
  "select",
  "checkbox",
]);

/**
 * Consequential scalar or single-reference fields that alter financial totals,
 * settlement links, or ledger reconciliation. These stay out of single-click
 * inline saves and require explicit save & review instead.
 */
const CONSEQUENTIAL_FIELD_REASONS: Partial<
  Record<Entity, Readonly<Record<string, string>>>
> = {
  expense: {
    cost: "Changes recorded spending totals and may affect date requirements.",
    economicRole: "Changes how this line is classified in household spending.",
    purchaseId:
      "Changes which purchase and settlement evidence this line belongs to.",
  },
  financialTransaction: {
    amount: "Changes settlement ledger amount and reconciliation.",
    accountId: "Changes which settlement account owns this transaction.",
    purchaseId: "Changes purchase settlement linkage and reconciliation.",
    status: "Changes transaction booking and settlement status.",
    kind: "Changes how this transaction counts in cash flow and reconciliation.",
    proofTier: "Changes the recorded verification level of this booking.",
  },
  purchase: {
    statedTotal: "Changes the order total used for reconciliation.",
    vendorId: "Changes the vendor identity associated with this order.",
  },
  ledgerTransfer: {
    amount: "Changes household settlement transfer totals.",
    fromPartyId: "Changes who funded this transfer.",
    toPartyId: "Changes who received this transfer.",
    fromAccountId: "Changes the source settlement account.",
    toAccountId: "Changes the destination settlement account.",
  },
};

export type FieldEditMode = "inline" | "explicit" | "readonly";

/**
 * Parent pickers on category taxonomies may target `groupOnly` containers;
 * every regular category assignment keeps `groupOnly` rows disabled.
 */
export function allowGroupOnlyReferenceField(
  entity: Entity,
  fieldKey: string,
): boolean {
  return (
    (entity === "productCategory" || entity === "spendingCategory") &&
    fieldKey === "parentId"
  );
}

/**
 * Why editing this field requires explicit save and review instead of an
 * immediate inline save, or `null` when it is a simple field.
 */
export function fieldEditConsequence(
  entity: Entity,
  field: Pick<Field, "key" | "kind" | "collection" | "reference" | "control">,
): string | null {
  const named = CONSEQUENTIAL_FIELD_REASONS[entity]?.[field.key];
  if (named) return named;
  if (field.collection != null) {
    return "Updates a structured collection; review rows before saving.";
  }
  if (field.reference?.multiple) {
    return "Updates multiple linked records; review links before saving.";
  }
  if (
    field.kind === "json" &&
    (field.control == null || !INLINE_EDITABLE_CONTROLS.has(field.control.kind))
  ) {
    return "Updates structured data; review changes before saving.";
  }
  return null;
}

/** Whether a single-value field has a supported generic inline control. */
function hasInlineControl(
  field: Pick<Field, "readKey" | "control" | "reference">,
): boolean {
  if (field.readKey == null || field.control == null) return false;
  if (field.reference != null) {
    return (
      !field.reference.multiple &&
      isReferencePickerEntity(field.reference.entity)
    );
  }
  return INLINE_EDITABLE_CONTROLS.has(field.control.kind);
}

/**
 * Canonical edit mode for one entity field on either a detail/inspector
 * surface or a list cell:
 * - `"inline"` for simple scalar / single-reference fields
 * - `"explicit"` for consequential, structured, collection, or multi-reference fields
 * - `"readonly"` for fields outside the generated update contract or surface
 */
export function fieldEditMode(
  queryClient: QueryClient,
  entity: Entity,
  field: Field,
  surface: "detail" | "list",
): FieldEditMode {
  if (!isGeneratedBrowserCrudEntity(entity)) return "readonly";
  return classifyField(
    entity,
    field,
    surface,
    entityMetadata(queryClient, entity).fields.update,
  );
}

function classifyField(
  entity: Entity,
  field: Field,
  surface: "detail" | "list",
  updateRoster: readonly string[],
): FieldEditMode {
  if (!updateRoster.includes(field.key) || field.control == null) {
    return "readonly";
  }
  if (surface === "detail" && !field.display.detail) {
    return "readonly";
  }
  if (fieldEditConsequence(entity, field) !== null) {
    return "explicit";
  }
  return hasInlineControl(field) ? "inline" : "explicit";
}

/**
 * Simple fields of a detail/inspector section that edit inline through
 * `EditableCell` / `EditableEntityCell` / `EditableDateRangeCell`.
 */
export function inlineEditableDetailKeys(
  queryClient: QueryClient,
  entity: Entity,
  fields: readonly string[],
): string[] {
  if (!isGeneratedBrowserCrudEntity(entity)) return [];
  const model = entityMetadata(queryClient, entity).fields;
  const byKey = new Map(model.fields.map((field) => [field.key, field]));
  return fields.filter((key) => {
    const field = byKey.get(key);
    return (
      field !== undefined &&
      classifyField(entity, field, "detail", model.update) === "inline"
    );
  });
}

/**
 * Consequential, structured, or multi-reference fields of a detail/inspector
 * section that require an explicit save-and-review editor (`RowEditor`).
 * Entities with a dedicated record editor keep that override as the entry point.
 */
export function explicitEditorDetailKeys(
  queryClient: QueryClient,
  entity: Entity,
  fields: readonly string[],
  options: { hasDetailOverride: boolean },
): string[] {
  if (!isGeneratedBrowserCrudEntity(entity) || options.hasDetailOverride) {
    return [];
  }
  const model = entityMetadata(queryClient, entity).fields;
  const byKey = new Map(model.fields.map((field) => [field.key, field]));
  return fields.filter((key) => {
    const field = byKey.get(key);
    return (
      field !== undefined &&
      classifyField(entity, field, "detail", model.update) === "explicit"
    );
  });
}

/** Whether a list cell may write directly through `onSaveField`. */
export function isInlineEditableListField(
  queryClient: QueryClient,
  entity: Entity,
  field: Field,
): boolean {
  return fieldEditMode(queryClient, entity, field, "list") === "inline";
}
