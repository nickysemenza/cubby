import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import type { EnumIcon, EnumRole } from "@cubby/schemas/values/enum-palette";
import { createElement, type ReactNode } from "react";

import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";
import { expenseLineAutoOption } from "~/ui/forms/select-options";

/** One picker option: a value/label pair plus an optional leading icon or swatch color. */
export type EntitySelectOption = Readonly<{
  stage?: KernelStage;
  value: string;
  label: string;
  /** What choosing this option means; shown as the pill's tooltip. */
  description?: string;
  icon?: ReactNode;
  color?: string;
  /** Compiler-filled roster role. */
  role?: EnumRole;
  /** Compiled contextual glyph; becomes `icon` for pickers. */
  glyph?: EnumIcon;
}>;

/**
 * Merges compiled choices with explicitly presented web-only sentinels. Declared values stay first; sentinel-only values follow in
 * their source order. A declared `glyph` becomes the picker's leading icon,
 * tinted with the option's color; a caller's explicit icon wins.
 */
export function presentEntitySelectOptions(
  entity: string,
  key: string,
  declaredOptions: readonly EntitySelectOption[] = [],
  mode?: "create" | "edit",
): EntitySelectOption[] {
  const sentinels = entitySelectOptionsFor(entity, key, mode) ?? [];
  const [sentinel] = sentinels;
  const seen = new Set<string>();
  const options: EntitySelectOption[] = [];
  for (const declared of [...declaredOptions, ...sentinels]) {
    if (seen.has(declared.value)) continue;
    seen.add(declared.value);
    const option =
      sentinel?.value === declared.value
        ? { ...sentinel, ...declared }
        : declared;
    const glyph =
      option.icon === undefined ? optionGlyphName(option.glyph) : null;
    options.push(
      glyph
        ? {
            ...option,
            icon: createElement(OptionGlyph, {
              name: glyph,
              color: option.color,
            }),
          }
        : option,
    );
  }
  return options;
}

const EXPENSE_LINE_CREATE_OPTIONS = [expenseLineAutoOption];

/**
 * `mode` filters out create-only sentinel options (`"expense.lineKind"`'s
 * `"auto"`) once the field is editing a stored record: the update schema
 * has no `"auto"` member, so an edit surface offering it would let a
 * submit fail validation on a value the create-only `buildData` strip
 * never sees.
 */
export function entitySelectOptionsFor(
  entity: string,
  key: string,
  mode?: "create" | "edit",
): readonly EntitySelectOption[] | undefined {
  if (entity !== "expense" || key !== "lineKind") return undefined;
  return mode === "edit" ? [] : EXPENSE_LINE_CREATE_OPTIONS;
}
