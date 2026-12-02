import type { MealType } from "@cubby/schemas/meal-classification";
import { BreadIcon } from "@phosphor-icons/react/dist/csr/Bread";
import { CookieIcon } from "@phosphor-icons/react/dist/csr/Cookie";
import { CookingPotIcon } from "@phosphor-icons/react/dist/csr/CookingPot";
import { IceCreamIcon } from "@phosphor-icons/react/dist/csr/IceCream";
import { MoonIcon } from "@phosphor-icons/react/dist/csr/Moon";
import { SunIcon } from "@phosphor-icons/react/dist/csr/Sun";
import { SunHorizonIcon } from "@phosphor-icons/react/dist/csr/SunHorizon";
import type { Icon } from "@phosphor-icons/react/lib";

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
  breakfast: SunHorizonIcon,
  brunch: BreadIcon,
  lunch: SunIcon,
  dinner: MoonIcon,
  snack: CookieIcon,
  dessert: IceCreamIcon,
} satisfies Record<MealType, Icon>;

/** What an unslotted meal shows — the generic glyph the calendar used for all meals. */
const UNSLOTTED_MEAL_ICON: Icon = CookingPotIcon;

/** The slot glyph, or the generic pot when unslotted. */
export const mealTypeIcon = (mealType: MealType | null): Icon =>
  mealType ? MEAL_TYPE_ICONS[mealType] : UNSLOTTED_MEAL_ICON;
