import type { MealType } from "@cubby/schemas/meal-classification";

import { MEAL_TYPE_ICONS } from "~/entity/generated/meal-type-icons.gen";
import type { Icon } from "~/ui/icon";
import { CookIcon } from "~/ui/icons/cook.gen";

/**
 * Slot glyphs for tight surfaces — the calendar chip and meal diary, where the
 * label is either already the title or has no room. Generated from
 * `selectControlOptions.mealType` (`meal.mealType` option glyphs), so pickers,
 * inspectors, Decisions, calendar, and Apple share one source of truth.
 */

/** What an unslotted meal shows — the generic glyph the calendar used for all meals. */
const UNSLOTTED_MEAL_ICON: Icon = CookIcon;

/** The slot glyph, or the generic pot when unslotted. */
export const mealTypeIcon = (mealType: MealType | null): Icon =>
  mealType ? MEAL_TYPE_ICONS[mealType] : UNSLOTTED_MEAL_ICON;
