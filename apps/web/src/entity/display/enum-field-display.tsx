import type { Entity } from "@cubby/schemas/entity";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { QueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { entityMetadata } from "~/entity/metadata";
import {
  fieldSuggestionBasisFromRecord,
  savedRecordShortcode,
  type FieldSuggestionSource,
} from "~/entity/suggestions/field-suggestion";
import { suggestTargetsFor } from "~/entity/suggestions/suggestion-targets";
import type { PickerOption } from "~/entity/table/editable-cell";
import {
  renderScalarValue,
  type ScalarDisplayValue,
} from "~/ui/data-ink/scalar-value";
import { NoneValue } from "~/ui/primitives/none-value";

import {
  presentEntitySelectOptions,
  type EntitySelectOption,
} from "../editing/select-options";
import { readRecordField } from "../entity-references";

type EnumField = Pick<
  EntityFieldModel["fields"][number],
  "key" | "control" | "display"
>;

/** A stored value the roster never declared still needs a tint. */
const UNKNOWN_ENUM_COLOR = "var(--slate)";

/**
 * The one option roster every enum surface reads — list cell, detail value,
 * hero chip, inline editor, previews. Declared `control.options` (or, for a
 * value with no select control, `display.valueOptions`) merged with the rich
 * `ENTITY_SELECT_OPTIONS` table, colorized; `"edit"` mode drops
 * create-only sentinels (`expense.lineKind`'s `"auto"`) because a stored
 * value is never one. The caller owns the metadata scope.
 */
export function enumFieldOptions(
  _queryClient: QueryClient,
  entity: Entity,
  field: EnumField,
): EntitySelectOption[] {
  const options = presentEntitySelectOptions(
    entity,
    field.key,
    field.control?.options ?? field.display.valueOptions ?? [],
    "edit",
  );
  return options;
}

/** `enumFieldOptions` by field key, for surfaces outside a field model loop
 * (filters, dialogs, calendar chips). */
export function fieldEnumOptions(
  queryClient: QueryClient,
  entity: Entity,
  key: string,
): EntitySelectOption[] {
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === key,
  );
  if (!field) throw new Error(`${entity}.${key} is not a declared field`);
  return enumFieldOptions(queryClient, entity, field);
}

function enumFieldOption(
  queryClient: QueryClient,
  entity: Entity,
  field: EnumField,
  raw: string,
): EntitySelectOption | undefined {
  return enumFieldOptions(queryClient, entity, field).find(
    (option) => option.value === raw,
  );
}

/**
 * The display value a stored enum reads as: its roster presentation, or the
 * value itself in the unknown tint when the roster forgot it — hiding a real
 * stored value behind "—" is how it would stay forgotten.
 */
export function enumDisplayValue(
  queryClient: QueryClient,
  entity: Entity,
  field: EnumField,
  raw: string,
): Extract<ScalarDisplayValue, { kind: "enum" }> {
  return enumOptionValue(raw, enumFieldOption(queryClient, entity, field, raw));
}

export function renderOptionCell(
  raw: string | null | undefined,
  options: readonly PickerOption[],
) {
  return raw ? (
    renderScalarValue(
      enumOptionValue(
        raw,
        options.find((option) => option.value === raw),
      ),
      "list",
    )
  ) : (
    <NoneValue />
  );
}

function enumOptionValue(
  raw: string,
  option: PickerOption | undefined,
): Extract<ScalarDisplayValue, { kind: "enum" }> {
  return {
    kind: "enum",
    raw,
    label: option?.label ?? raw,
    color: option?.color ?? UNKNOWN_ENUM_COLOR,
    icon: option?.icon,
    role:
      option?.role === "category" || option?.role === "status"
        ? option.role
        : undefined,
    stage: option?.stage,
    glyph: option?.glyph,
    description: option?.description,
  };
}

/**
 * The rich label for a stored enum value, or the value itself when the
 * roster forgot it — hiding a real stored value behind "—" is how it would
 * stay forgotten. For prose surfaces (previews, search rows, hero chip).
 */
export function enumFieldLabel(
  queryClient: QueryClient,
  entity: Entity,
  key: string,
  raw: string | null | undefined,
): string | null {
  if (raw == null || raw === "") return null;
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === key,
  );
  if (!field) return raw;
  return enumFieldOption(queryClient, entity, field, raw)?.label ?? raw;
}

const chipValue = z.union([z.string(), z.boolean()]).nullish();

/**
 * The label a hero chip field's value reads as: its option label, or the
 * field label / "Not …" for a boolean. Shared by the detail hero and the
 * preview card's identity line.
 */
export function heroChipLabel<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: EnumField & { label: string; readKey: string | null },
): string | null {
  const value = readRecordField(record, field.readKey ?? field.key, chipValue);
  if (value === null || value === undefined) return null;
  if (value === true) return field.label;
  if (value === false) return `Not ${field.label.toLocaleLowerCase()}`;
  return enumFieldLabel(queryClient, entity, field.key, value);
}

/**
 * The editor-level decision source for a field that declares `control.suggest`:
 * always `"provided"` so the apply affordance works whether or not a value is
 * already stored. Shared by the generic list editor and the detail editor so
 * neither surface forgets it.
 */
export function enumFieldSuggestSource<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  field: EnumField,
  record: TRecord,
): FieldSuggestionSource | undefined {
  if (!field.control?.suggest) return undefined;
  // SAFETY: only a shortcode entity reaches an editable surface; `Entity` is
  // the wider display-field plumbing type.
  const shortcodeEntity = entity as ShortcodeEntity;
  const entityId = savedRecordShortcode(shortcodeEntity, record);
  return {
    ...(entityId && { entityId }),
    basisMode: "provided",
    entity: shortcodeEntity,
    targets: [field.key],
    basis: fieldSuggestionBasisFromRecord(
      queryClient,
      shortcodeEntity,
      suggestTargetsFor(queryClient, shortcodeEntity, [field.key]),
      record,
    ),
  };
}
