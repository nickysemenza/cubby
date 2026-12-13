import type { WAmount } from "@cubby/recipebridge";
import type {
  DisplayUnit,
  PackagePresentation,
  QuantityPresentation,
} from "@cubby/schemas/availability";
import type { ReadonlyDeep } from "type-fest";

import { wasm } from "~/lib/wasm";

type FormatAmountRequest = Pick<WAmount, "value" | "unit"> & {
  upper_value?: number;
};

/**
 * Safely formats a measure, returning error string on failure.
 * Native renders the same text through `cubby-ffi`'s `format_amount`.
 */
export const tryFormatAmount = (
  // Accepts both the engine's WAmount (snake `upper_value`) and the persisted
  // Amount (camel `upperValue`) so the written-amount cell and the resolved
  // cost/weight cells both render ranges ("2 - 3 cup").
  amount: ReadonlyDeep<{
    value: number;
    unit: string;
    upper_value?: number;
    upperValue?: number;
  }>,
): string => {
  try {
    const upper = amount.upper_value ?? amount.upperValue;
    const request: FormatAmountRequest = {
      value: amount.value,
      unit: amount.unit,
    };
    if (upper != null) request.upper_value = upper;
    // Rust owns the shared display rules (a visible "each", a bare count as a
    // plain number), pinned by the `amount` golden vectors.
    return wasm.format_amount_labeled(request);
  } catch (error) {
    return `Error formatting amount: ${String(error)}`;
  }
};

export type UnitSystemPreference = "auto" | "us" | "metric" | "all";

export const UNIT_SYSTEM_PREFERENCE_OPTIONS: readonly {
  value: UnitSystemPreference;
  label: string;
}[] = [
  { value: "auto", label: "Match" },
  { value: "us", label: "US" },
  { value: "metric", label: "Metric" },
  { value: "all", label: "All" },
];

/**
 * Cleanly formats a single numeric quantity + unit for tables, reports, and
 * shopping displays via Rust's `format_display_quantity` so web, server
 * reports, and native never drift.
 */
export function formatDisplayQuantity(
  value: number,
  unit: string | null | undefined,
): string {
  const trimmed = unit?.trim() ?? "";
  if (!Number.isFinite(value)) return "—";
  try {
    return wasm.format_display_quantity(value, trimmed || "whole");
  } catch {
    // SILENT: fall back to the general labeled formatter if an unrecognized unit fails.
    try {
      return wasm.format_amount({ value, unit: trimmed || "whole" });
    } catch {
      return trimmed ? `${value} ${trimmed}` : `${value}`;
    }
  }
}

function packageCountForShortfall(
  shortfall: number,
  basisPerPackage: number,
): number {
  if (
    !Number.isFinite(shortfall) ||
    shortfall <= 0 ||
    !Number.isFinite(basisPerPackage) ||
    basisPerPackage <= 0
  ) {
    return 0;
  }
  return wasm.package_count_for(shortfall, basisPerPackage);
}

const IRREGULAR_PLURALS: Record<string, string> = {
  box: "boxes",
  pouch: "pouches",
  bunch: "bunches",
  loaf: "loaves",
  glass: "glasses",
  dish: "dishes",
};

function pluralizePackageNoun(noun: string, count: number): string {
  const trimmed = noun.trim().toLowerCase();
  if (count === 1) return trimmed;
  if (IRREGULAR_PLURALS[trimmed]) return IRREGULAR_PLURALS[trimmed];
  if (
    trimmed.endsWith("s") ||
    trimmed.endsWith("x") ||
    trimmed.endsWith("ch")
  ) {
    return `${trimmed}es`;
  }
  return `${trimmed}s`;
}

export type FormattedEquivalent = {
  unit: string;
  system: DisplayUnit["system"];
  family: DisplayUnit["family"];
  value: number;
  label: string;
};

export type EquivalentFamilyGroup = {
  family: DisplayUnit["family"];
  label: string;
  items: FormattedEquivalent[];
};

const FAMILY_GROUP_ORDER: readonly DisplayUnit["family"][] = [
  "count",
  "weight",
  "volume",
];

const FAMILY_GROUP_LABELS: Record<DisplayUnit["family"], string> = {
  count: "Count",
  weight: "Weight",
  volume: "Volume",
};

const CULINARY_US_VOLUMES = new Set(["cup", "cups", "tbsp", "tsp"]);

/**
 * Group resolved unit equivalents by physical dimension (`Count`, `Weight`,
 * `Volume`) so weight (`7.05 oz`) and fluid volume (`7.14 fl oz`) are clearly
 * distinguished rather than appearing side-by-side under generic "US" labels.
 * Within `Volume`, drops redundant `fl oz` when a culinary US volume (`cup`,
 * `tbsp`, `tsp`) is already present unless `fl oz` is the primary unit.
 */
export function groupEquivalentsByFamily(
  equivalents: readonly FormattedEquivalent[],
  primaryUnit?: string | null,
): EquivalentFamilyGroup[] {
  const normalizedPrimary = primaryUnit?.trim().toLowerCase() ?? null;
  const groups: EquivalentFamilyGroup[] = [];

  for (const family of FAMILY_GROUP_ORDER) {
    let items = equivalents.filter((eq) => eq.family === family);
    if (items.length === 0) continue;
    if (family === "volume" && normalizedPrimary !== "fl oz") {
      const hasCulinaryUs = items.some((eq) =>
        CULINARY_US_VOLUMES.has(eq.unit.trim().toLowerCase()),
      );
      if (hasCulinaryUs) {
        items = items.filter((eq) => eq.unit.trim().toLowerCase() !== "fl oz");
      }
    }
    if (items.length === 0) continue;
    groups.push({
      family,
      label: FAMILY_GROUP_LABELS[family],
      items,
    });
  }

  return groups;
}

export type ResolvedQuantityDisplay = {
  primary: string;
  primaryUnit: string;
  secondary: string | null;
  /** Additional inline labels shown only when preference === "all". */
  extra: string[];
  /** Complete deduplicated list across every reachable system (US, Metric, Volume, Weight, Count). */
  equivalents: FormattedEquivalent[];
};

const SYSTEM_GROUP_ORDER: Record<DisplayUnit["system"], number> = {
  us: 0,
  metric: 1,
  count: 2,
};

/**
 * Resolve a basis-unit numeric value into primary, secondary, inline-extra,
 * and full cross-system equivalent strings according to `preference`.
 */
export function resolveQuantityDisplay(
  basisValue: number,
  basisUnit: string | null,
  presentation: QuantityPresentation | null | undefined,
  preference: UnitSystemPreference = "auto",
): ResolvedQuantityDisplay {
  if (!presentation) {
    const label = formatDisplayQuantity(basisValue, basisUnit);
    return {
      primary: label,
      primaryUnit: basisUnit ?? "whole",
      secondary: null,
      extra: [],
      equivalents: [
        {
          unit: basisUnit ?? "whole",
          system: "count",
          family: "count",
          value: basisValue,
          label,
        },
      ],
    };
  }

  const formatUnit = (u: DisplayUnit): FormattedEquivalent => {
    const converted = basisValue * u.perBasis;
    return {
      unit: u.unit,
      system: u.system,
      family: u.family,
      value: converted,
      label: formatDisplayQuantity(converted, u.unit),
    };
  };

  // Deduplicate equivalents by normalized unit while preserving order.
  const seenUnits = new Set<string>();
  const equivalents: FormattedEquivalent[] = [];
  const pushUnique = (u: DisplayUnit | null | undefined) => {
    if (!u) return;
    const key = u.unit.trim().toLowerCase();
    if (seenUnits.has(key)) return;
    seenUnits.add(key);
    equivalents.push(formatUnit(u));
  };

  pushUnique(presentation.primary);
  pushUnique(presentation.secondary);
  for (const eq of presentation.equivalents) {
    pushUnique(eq);
  }

  let primaryEq = equivalents[0]!;
  let secondaryEq: FormattedEquivalent | null = equivalents[1] ?? null;

  if (preference === "us") {
    const usSameFamily = equivalents.find(
      (eq) => eq.system === "us" && eq.family === presentation.family,
    );
    const usAny = equivalents.find((eq) => eq.system === "us");
    const chosen = usSameFamily ?? usAny ?? primaryEq;
    const alt =
      equivalents.find(
        (eq) =>
          eq.unit !== chosen.unit &&
          eq.system === "metric" &&
          eq.family === chosen.family,
      ) ??
      equivalents.find((eq) => eq.unit !== chosen.unit) ??
      null;
    primaryEq = chosen;
    secondaryEq = alt;
  } else if (preference === "metric") {
    const metricSameFamily = equivalents.find(
      (eq) => eq.system === "metric" && eq.family === presentation.family,
    );
    const metricAny = equivalents.find((eq) => eq.system === "metric");
    const chosen = metricSameFamily ?? metricAny ?? primaryEq;
    const alt =
      equivalents.find(
        (eq) =>
          eq.unit !== chosen.unit &&
          eq.system === "us" &&
          eq.family === chosen.family,
      ) ??
      equivalents.find((eq) => eq.unit !== chosen.unit) ??
      null;
    primaryEq = chosen;
    secondaryEq = alt;
  }

  const extra =
    preference === "all"
      ? equivalents
          .filter(
            (eq) => eq.unit !== primaryEq.unit && eq.unit !== secondaryEq?.unit,
          )
          .sort(
            (a, b) =>
              SYSTEM_GROUP_ORDER[a.system] - SYSTEM_GROUP_ORDER[b.system],
          )
          .slice(0, 2)
          .map((eq) => eq.label)
      : [];

  return {
    primary: primaryEq.label,
    primaryUnit: primaryEq.unit,
    secondary: secondaryEq?.label ?? null,
    extra,
    equivalents,
  };
}

/**
 * Lightweight `QuantityPresentation` builder for any plain gram weight (e.g.
 * Recipe ingredient derived weight, Meal Prep batch yield, or Inventory weight)
 * so every surface in Cubby shares the exact same multi-unit presentation.
 */
export function buildWeightPresentation(grams: number): QuantityPresentation {
  const abs = Math.abs(grams);
  const metricUnit: DisplayUnit =
    abs >= 1000
      ? { unit: "kg", perBasis: 1 / 1000, system: "metric", family: "weight" }
      : { unit: "g", perBasis: 1, system: "metric", family: "weight" };
  const oz = abs / 28.349523125;
  const usUnit: DisplayUnit =
    oz >= 16
      ? {
          unit: "lb",
          perBasis: 1 / 453.59237,
          system: "us",
          family: "weight",
        }
      : {
          unit: "oz",
          perBasis: 1 / 28.349523125,
          system: "us",
          family: "weight",
        };
  const equivalents: DisplayUnit[] = [metricUnit, usUnit];
  if (abs >= 1000) {
    equivalents.push({
      unit: "g",
      perBasis: 1,
      system: "metric",
      family: "weight",
    });
  }
  if (oz >= 16) {
    equivalents.push({
      unit: "oz",
      perBasis: 1 / 28.349523125,
      system: "us",
      family: "weight",
    });
  }
  return {
    family: "weight",
    primary: metricUnit,
    secondary: usUnit,
    equivalents,
    package: null,
  };
}

export type ResolvedPackageBuy = {
  hasPackage: boolean;
  /** Primary shoppable count/amount, e.g. `"5 cans"`, `"2 × 16 fl oz"`, or `"7.2 lb"`. */
  primary: string;
  /** Package size badge/parenthetical when a noun is used, e.g. `"28 oz"`. */
  sizeLabel: string | null;
  /** Whole package count when `hasPackage` is true. */
  count: number | null;
  /** Exact leftover overage note when whole packages exceed shortfall. */
  overageLabel: string | null;
  /** Alternate package sizes stocked for this ingredient, e.g. `["14.5 oz"]`. */
  otherSizeLabels: string[];
  /** Plain text spelling for clipboard / mobile cards. */
  plainText: string;
};

/**
 * Resolve a shortfall into a retail buy instruction (`5 cans (28 oz)` or
 * `2 × 16 fl oz` or `7.2 lb`) plus leftover overage calculation.
 */
export function resolvePackageBuy(
  shortfall: number,
  basisUnit: string | null,
  presentation: QuantityPresentation | null | undefined,
  preference: UnitSystemPreference = "auto",
): ResolvedPackageBuy {
  const pkg: PackagePresentation | null = presentation?.package ?? null;
  if (pkg && pkg.basisPerPackage > 0 && shortfall > 0) {
    const count = packageCountForShortfall(shortfall, pkg.basisPerPackage);
    const sizeLabel = formatDisplayQuantity(pkg.size.value, pkg.size.unit);
    const otherSizeLabels = pkg.otherSizes.map((s) =>
      formatDisplayQuantity(s.value, s.unit),
    );
    const boughtBasis = count * pkg.basisPerPackage;
    const overageBasis = boughtBasis - shortfall;
    // Show overage whenever leftover exceeds ~5% of one package.
    const overageLabel =
      overageBasis > pkg.basisPerPackage * 0.05
        ? `~${resolveQuantityDisplay(overageBasis, basisUnit, presentation, preference).primary} left over`
        : null;

    if (pkg.noun) {
      const nounText = pluralizePackageNoun(pkg.noun, count);
      const primary = `${count} ${nounText}`;
      return {
        hasPackage: true,
        primary,
        sizeLabel,
        count,
        overageLabel,
        otherSizeLabels,
        plainText: `${primary} (${sizeLabel})`,
      };
    }

    const primary = `${count} × ${sizeLabel}`;
    return {
      hasPackage: true,
      primary,
      sizeLabel: null,
      count,
      overageLabel,
      otherSizeLabels,
      plainText: primary,
    };
  }

  const resolved = resolveQuantityDisplay(
    shortfall,
    basisUnit,
    presentation,
    preference,
  );
  return {
    hasPackage: false,
    primary: resolved.primary,
    sizeLabel: null,
    count: null,
    overageLabel: null,
    otherSizeLabels: [],
    plainText: resolved.primary,
  };
}

export type DualCostItemInput = {
  /** Exact fractional consumption cost of the needed/shortfall quantity. */
  estimatedCost: number | null | undefined;
  /** Whole-package checkout cost (with overages); falls back to `estimatedCost` when absent. */
  checkoutCost?: number | null | undefined;
  /** Optional shortfall + package metadata so client-filtered subsets recompute checkout cost dynamically. */
  shortfall?: number | null | undefined;
  presentation?: QuantityPresentation | null | undefined;
};

export type DualCostSummary = {
  /** Sum of fractional consumption cost across priced items. */
  usedTotal: number;
  /** Sum of whole-package checkout cost (with overages) across priced items. */
  checkoutTotal: number;
  /** `checkoutTotal - usedTotal` (non-negative). */
  overageDelta: number;
  /** True when `overageDelta >= $0.05` (or real pantry stock reduction beyond 5% slack). */
  hasOverages: boolean;
  pricedCount: number;
  totalCount: number;
  unpricedCount: number;
};

/**
 * Shared cost helper across Shopping List, Meal detail, and Recipe detail:
 * computes BOTH actual fractional consumption cost ("used") AND whole-package
 * checkout cost ("to buy", including leftover package overages).
 */
export function computeDualCost(
  items: readonly DualCostItemInput[],
): DualCostSummary {
  let usedTotal = 0;
  let checkoutTotal = 0;
  let pricedCount = 0;

  for (const item of items) {
    const used =
      item.estimatedCost != null && Number.isFinite(item.estimatedCost)
        ? item.estimatedCost
        : null;

    let checkout =
      item.checkoutCost != null && Number.isFinite(item.checkoutCost)
        ? item.checkoutCost
        : null;

    if (
      checkout == null &&
      item.shortfall != null &&
      item.shortfall > 0 &&
      item.presentation?.package?.packagePrice != null &&
      item.presentation.package.basisPerPackage > 0
    ) {
      const count = packageCountForShortfall(
        item.shortfall,
        item.presentation.package.basisPerPackage,
      );
      checkout = count * item.presentation.package.packagePrice;
    }

    if (used != null || checkout != null) {
      pricedCount += 1;
      const effectiveUsed = used ?? checkout ?? 0;
      const effectiveCheckout = checkout ?? effectiveUsed;
      usedTotal += effectiveUsed;
      checkoutTotal += effectiveCheckout;
    }
  }

  const overageDelta = checkoutTotal - usedTotal;
  const totalCount = items.length;
  // Show dual cost when whole-package rounding adds >= $0.05, OR when pantry
  // stock meaningfully reduces checkout below used cost.
  const hasOverages = overageDelta >= 0.05 || overageDelta <= -0.05;
  return {
    usedTotal,
    checkoutTotal,
    overageDelta,
    hasOverages,
    pricedCount,
    totalCount,
    unpricedCount: Math.max(0, totalCount - pricedCount),
  };
}
