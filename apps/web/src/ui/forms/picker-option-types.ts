import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import type React from "react";

import type { RecordStage } from "~/ui/primitives/record-stage";

import type { ComboboxItem } from "./combobox-types";

/**
 * A string-valued choice: an enum, a filter value, a fixed setting. The filter
 * spine (`filter-manifest`, `filter-bar-core`, list-column option builders)
 * declares its options in this shape; `Picker`'s `options` prop maps them onto
 * `ComboboxItem` rows at the boundary.
 */
export interface PickerOption {
  stage?: RecordStage;
  value: string;
  label: string;
  /** Leading glyph — a trade icon, a category mark, a vendor's brand logo. */
  icon?: React.ReactNode;
  /** Canonical record media, retained as data for asynchronous image updates. */
  thumb?: ComboboxItem["thumb"];
  color?: string;
  role?: string;
  /**
   * The option's semantic glyph (`packages/schemas/src/values/icons.ts` name).
   * The compiler supplies declared presentation; UI-only choices declare their own.
   */
  glyph?: CrossPlatformIconName;
  /**
   * Trailing micro-annotation ABOUT the option — today, how many rows carry it
   * ("254"). Deliberately its own field rather than baked into `label`: the
   * label is interpolated verbatim into `LedgerFilters` and the collapsed
   * multi-select summary (`"Amazon (254) +1"` reads as nonsense), and the local
   * type-ahead matches on `label`, so a count in there means typing digits
   * filters the roster by its counts.
   */
  hint?: string;
  /** How the row's accessible name reads `hint` ("Cubby's guess, 62% sure"). */
  hintSpoken?: string;
  /**
   * Second-line prose that DISAMBIGUATES the option — today, a location's
   * ancestor breadcrumb, because "shelf 1" exists in four rooms. Stays out of
   * `label` for the same interpolation reason as `hint`.
   */
  detail?: string;
  /** What choosing the option means — a tooltip on surfaces that show the stored value. */
  description?: string;
  /**
   * A meta option is a predicate ABOUT the data (e.g. "Has project" / "(none)"
   * nullable-filter sentinels), not a value drawn FROM it — it renders in the
   * eyebrow register above a divider. `label` still MUST stay a plain string:
   * `LedgerFilters` and the collapsed multi-select summary interpolate it.
   */
  meta?: boolean;
  /** Optional result section for a hierarchical roster (`treePickerItems`). */
  group?: { id: string; label: string; order: number };
  /** Optional leading visual on a group header (e.g. a domain dot or icon). */
  groupLeading?: React.ReactNode;
  /** Non-disabling warning or status trailing badge (e.g. unavailable source). */
  status?: { tone: "warning" | "muted"; label: string; tooltip?: string };
  /** Explicit dashed empty swatch marker (e.g. `"No color yet"`). */
  swatch?: "none";
  /** Distance from the root of a hierarchical roster (0 = root). */
  depth?: number;
  /** Compact row text when `label` contains the complete ancestry path. */
  rowLabel?: string;
  /** Shown under a choice that stays visible but cannot be picked. */
  disabledReason?: string;
}
