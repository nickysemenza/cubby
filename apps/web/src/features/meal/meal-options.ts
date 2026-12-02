import type { MealKind, MealType } from "@cubby/schemas/meal-classification";
import { BreadIcon } from "@phosphor-icons/react/dist/csr/Bread";
import { CircleDashedIcon } from "@phosphor-icons/react/dist/csr/CircleDashed";
import { CookieIcon } from "@phosphor-icons/react/dist/csr/Cookie";
import { CookingPotIcon } from "@phosphor-icons/react/dist/csr/CookingPot";
import { ForkKnifeIcon } from "@phosphor-icons/react/dist/csr/ForkKnife";
import { IceCreamIcon } from "@phosphor-icons/react/dist/csr/IceCream";
import { MoonIcon } from "@phosphor-icons/react/dist/csr/Moon";
import { RepeatIcon } from "@phosphor-icons/react/dist/csr/Repeat";
import { ShoppingBagIcon } from "@phosphor-icons/react/dist/csr/ShoppingBag";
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

/**
 * Kind glyphs, and `cooked` is deliberately absent.
 *
 * Nearly every meal is cooked, so marking it would put a glyph on everything
 * and distinguish nothing — the marker only earns its place on the exception.
 * Same rule as the ICS description, which names the kind only when it isn't
 * `cooked`.
 */
const MEAL_KIND_ICONS = {
  leftovers: RepeatIcon,
  eating_out: ForkKnifeIcon,
  takeout: ShoppingBagIcon,
  other: CircleDashedIcon,
} satisfies Record<Exclude<MealKind, "cooked">, Icon>;

/** The slot glyph, or the generic pot when unslotted. */
export const mealTypeIcon = (mealType: MealType | null): Icon =>
  mealType ? MEAL_TYPE_ICONS[mealType] : UNSLOTTED_MEAL_ICON;

/** The kind glyph, or null for `cooked` — see `MEAL_KIND_ICONS`. */
export const mealKindIcon = (mealKind: MealKind): Icon | null =>
  mealKind === "cooked" ? null : MEAL_KIND_ICONS[mealKind];
