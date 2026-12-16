import type { MealType } from "@cubby/schemas/meal-classification";

import type { Icon } from "~/ui/icon";
import { BreakfastIcon } from "~/ui/icons/breakfast.gen";
import { BrunchIcon } from "~/ui/icons/brunch.gen";
import { CookIcon } from "~/ui/icons/cook.gen";
import { DessertIcon } from "~/ui/icons/dessert.gen";
import { DinnerIcon } from "~/ui/icons/dinner.gen";
import { LunchIcon } from "~/ui/icons/lunch.gen";
import { SnackIcon } from "~/ui/icons/snack.gen";

/**
 * Presentation for the two meal classification enums.
 *
 * A leaf module on purpose: `filter-manifest.tsx` imports these option lists,
 * and the manifest is itself reached from `useStandardColumns`. Putting them
 * in `meal-table.tsx` would close that loop (same reason `trade-options.tsx`
 * sits apart from `projects/shared.tsx`). Labels live in `@cubby/schemas` so
 * the server can name a slot too; only the glyphs are client-side.
 */

/**
 * Slot glyphs for tight surfaces — the calendar chip, where the label is
 * either already the title or has no room. Breakfast/lunch/dinner take the
 * time-of-day triad because they *are* the day's anchors; the three minor
 * slots take food glyphs. Monochrome Phosphor on `currentColor`, never emoji
 * (same rule as `TRADE_ICONS`).
 */
const MEAL_TYPE_ICONS = {
  breakfast: BreakfastIcon,
  brunch: BrunchIcon,
  lunch: LunchIcon,
  dinner: DinnerIcon,
  snack: SnackIcon,
  dessert: DessertIcon,
} satisfies Record<MealType, Icon>;

/** What an unslotted meal shows — the generic glyph the calendar used for all meals. */
const UNSLOTTED_MEAL_ICON: Icon = CookIcon;

/** The slot glyph, or the generic pot when unslotted. */
export const mealTypeIcon = (mealType: MealType | null): Icon =>
  mealType ? MEAL_TYPE_ICONS[mealType] : UNSLOTTED_MEAL_ICON;
