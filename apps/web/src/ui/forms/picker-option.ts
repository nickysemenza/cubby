import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { createElement } from "react";

import { OptionGlyph, optionGlyphName } from "~/ui/domain/option-glyph";

import type { ComboboxItem } from "./combobox-types";
import type { PickerOption } from "./picker-option-types";

export type { PickerOption };

/** The one `PickerOption` → picker row mapping. */
export function pickerOptionItem(option: PickerOption): ComboboxItem {
  // Both roster roles lead with their semantic glyph when no caller mark is supplied.
  const glyph = option.icon == null ? optionGlyphName(option.glyph) : null;
  if (glyph)
    return pickerOptionItem({
      ...option,
      icon: createElement(OptionGlyph, { name: glyph, weight: "fill" }),
    });
  const presentation: NonNullable<ComboboxItem["presentation"]> = {
    ...(option.group && { group: option.group }),
    ...(option.depth != null && { depth: option.depth }),
    ...(option.rowLabel && { rowLabel: option.rowLabel }),
    ...(option.hint && {
      trailing: [
        {
          text: option.hint,
          ...(option.hintSpoken && { spoken: option.hintSpoken }),
        },
      ],
    }),
    ...(option.meta && { meta: true }),
    ...(option.disabledReason && {
      disabledReason: option.disabledReason,
    }),
  };
  return {
    id: option.value,
    name: option.label,
    // A record roster's value is its shortcode: a pasted code matches it.
    ...(parseShortcode(option.value) && { shortcode: option.value }),
    // An option's colour tints its glyph; only a glyph-less option shows the
    // colour as a swatch, so a row never carries both marks.
    ...(option.thumb
      ? { thumb: option.thumb }
      : option.icon != null
        ? {
            icon: createElement(
              "span",
              {
                "aria-hidden": true,
                "data-enum-option-icon": "",
                className: "flex items-center [&>svg]:size-3.5!",
                style: { color: option.color },
              },
              option.icon,
            ),
          }
        : option.color
          ? { color: option.color }
          : {}),
    ...(option.detail && { detail: option.detail }),
    ...(Object.keys(presentation).length > 0 && { presentation }),
  };
}
