import type { Entity } from "@cubby/schemas/entity";
import type { FilterOptionItem } from "@cubby/schemas/filter-options";
import {
  preferredImageUrl,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { createElement } from "react";

import type { PickerOption } from "~/ui/forms/picker-option";

import { EntityIdentityMark } from "./components/entity-identity-mark";

const optionCountHint = (count: number | undefined): string | undefined =>
  count === undefined ? undefined : String(count);

/** Shared tag-option projection used by both table filter rosters and tag inputs. */
export function tagFilterOption(item: FilterOptionItem): PickerOption {
  return {
    value: item.id,
    label: item.label,
    hint: optionCountHint(item.count),
  };
}

/** Preserve identity metadata without starting record reads from option rows. */
export function recordFilterOption(
  entity: Entity,
  item: FilterOptionItem,
  displayImage: ImageUrlSummary | null,
): PickerOption {
  return {
    value: item.id,
    label: item.label,
    detail: item.detail,
    hint: optionCountHint(item.count),
    thumb: {
      imageUrl: displayImage ? preferredImageUrl(displayImage) : null,
      fallback: createElement(EntityIdentityMark, {
        entity,
        id: item.id,
        name: item.label,
        displayImage: null,
        emoji: item.emoji,
        size: "pill",
      }),
    },
  };
}
