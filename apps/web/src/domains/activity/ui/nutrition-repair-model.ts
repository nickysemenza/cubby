import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type { z } from "zod";

import type { repairPreview } from "~/contracts/nutrition-repair";

export type RepairPreviewData = z.output<typeof repairPreview>;
export type RepairPreviewProduct = RepairPreviewData["products"][number];
export type RepairComparisonRow = RepairPreviewData["comparisons"][number];

const UNIT_PATTERNS: Record<"oz" | "lb" | "g" | "kg", string> = {
  oz: "(?:fl\\.?\\s*)?(?:oz\\.?|ounces?)",
  lb: "(?:lbs?\\.?|pounds?)",
  g: "(?:g\\.?|grams?)",
  kg: "(?:kg\\.?|kilograms?)",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Locate a proposed package weight token inside a product title so the UI can
 * highlight the exact text that produced the extraction.
 */
export function highlightPackageUnitInTitle(
  title: string,
  pkg: { value: number; unit: "oz" | "lb" | "g" | "kg" },
): { before: string; match: string; after: string } | null {
  const numText = escapeRegExp(String(pkg.value));
  const unitText = UNIT_PATTERNS[pkg.unit];
  const pattern = new RegExp(
    `(?<![0-9.])${numText}(?:\\.0+)?\\s*${unitText}(?![a-z])`,
    "iu",
  );
  const hit = pattern.exec(title);
  if (!hit || hit.index === undefined) return null;
  return {
    before: title.slice(0, hit.index),
    match: hit[0],
    after: title.slice(hit.index + hit[0].length),
  };
}

const STORED_TITLE_RE =
  /Stored product title:\s*[“"]([^”"]+)[”"]\.?\s*(?:Verify the single package net weight before approving\.?)?/u;

/**
 * Separate the standardized `Stored product title: "…"` boilerplate from any
 * other evidence prose so callers can render a compact highlighted title
 * snippet while preserving arbitrary source prose and entity shortcodes.
 */
export function parseNutritionSource(source: string): {
  quotedTitle: string | null;
  verifyNetWeight: boolean;
  otherParts: string[];
} {
  const splitParts = (text: string) =>
    text
      .split("·")
      .map((part) => part.trim())
      .filter(Boolean);
  const match = STORED_TITLE_RE.exec(source);
  if (!match) {
    return {
      quotedTitle: null,
      verifyNetWeight: false,
      otherParts: splitParts(source),
    };
  }
  const quotedTitle = match[1]?.trim() || null;
  const verifyNetWeight = /Verify the single package net weight/iu.test(
    match[0],
  );
  const remaining = `${source.slice(0, match.index)} ${source.slice(match.index + match[0].length)}`;
  return {
    quotedTitle,
    verifyNetWeight,
    otherParts: splitParts(remaining),
  };
}

export interface SharedUsdaGroup {
  fdcId: number;
  description: string | null;
  genericReference: string | null;
  confirmRawForm: boolean;
  productIds: ProductShortcode[];
  selectedCount: number;
  /** Changed comparison rows shared identically by every selected product in the group. */
  sharedComparisons: Array<{ basis: string; before: string; after: string }>;
}

/**
 * Group products that propose the same USDA FDC link (when 2+ products share
 * it) so multi-product cards can verify the shared nutrition link once.
 */
export function buildSharedUsdaGroups(
  products: readonly RepairPreviewProduct[],
  comparisons: readonly RepairComparisonRow[],
  chosenSet: ReadonlySet<ProductShortcode>,
): SharedUsdaGroup[] {
  const byFdc = new Map<number, RepairPreviewProduct[]>();
  for (const product of products) {
    const fdc = product.change.fdcId;
    if (fdc == null) continue;
    const list = byFdc.get(fdc) ?? [];
    list.push(product);
    byFdc.set(fdc, list);
  }
  const groups: SharedUsdaGroup[] = [];
  for (const [fdcId, items] of byFdc) {
    if (items.length < 2) continue;
    const description =
      items.find((p) => p.fdcDescription)?.fdcDescription ??
      items.find((p) => p.genericReference)?.genericReference ??
      null;
    const genericReference =
      items.find((p) => p.genericReference)?.genericReference ?? null;
    const confirmRawForm = items.some((p) =>
      /confirm raw form/iu.test(p.change.source),
    );
    const selectedItems = items.filter((p) => chosenSet.has(p.id));
    const sharedComparisons: Array<{
      basis: string;
      before: string;
      after: string;
    }> = [];
    if (selectedItems.length > 0) {
      const firstId = selectedItems[0]!.id;
      const firstRows = comparisons.filter(
        (c) =>
          c.productId === firstId &&
          c.basis !== "1 package" &&
          c.before !== c.after,
      );
      for (const candidate of firstRows) {
        const matchesAll = selectedItems.every((item) =>
          comparisons.some(
            (c) =>
              c.productId === item.id &&
              c.basis === candidate.basis &&
              c.before === candidate.before &&
              c.after === candidate.after,
          ),
        );
        if (matchesAll) {
          sharedComparisons.push({
            basis: candidate.basis,
            before: candidate.before,
            after: candidate.after,
          });
        }
      }
    }
    groups.push({
      fdcId,
      description,
      genericReference,
      confirmRawForm,
      productIds: items.map((p) => p.id),
      selectedCount: selectedItems.length,
      sharedComparisons,
    });
  }
  return groups;
}

export interface ProductComparisonView {
  /** Rows that represent a meaningful nutrition change (not covered by a shared banner). */
  visibleChanges: RepairComparisonRow[];
  /** Rows hidden by default (unchanged unknowns, weight-only unknown package lines, or shared-banner duplicates). */
  hiddenRows: RepairComparisonRow[];
}

function isUnknownOnlyPackageRow(row: RepairComparisonRow): boolean {
  return (
    row.basis === "1 package" &&
    row.after.includes("Unknown kcal") &&
    row.after.includes("Unknown g protein")
  );
}

/**
 * Partition one product's comparison rows into meaningful nutrition deltas vs
 * unchanged or redundant rows that collapse behind "Show full breakdown".
 */
export function partitionProductComparisons(
  rows: readonly RepairComparisonRow[],
  sharedGroup?: SharedUsdaGroup,
): ProductComparisonView {
  const visibleChanges: RepairComparisonRow[] = [];
  const hiddenRows: RepairComparisonRow[] = [];
  for (const row of rows) {
    if (row.before === row.after) {
      hiddenRows.push(row);
      continue;
    }
    if (isUnknownOnlyPackageRow(row)) {
      hiddenRows.push(row);
      continue;
    }
    const coveredByBanner = sharedGroup?.sharedComparisons.some(
      (shared) =>
        shared.basis === row.basis &&
        shared.before === row.before &&
        shared.after === row.after,
    );
    if (coveredByBanner) {
      hiddenRows.push(row);
      continue;
    }
    visibleChanges.push(row);
  }
  return { visibleChanges, hiddenRows };
}

/**
 * Whether pressing `A` in the Work inbox may approve the currently selected
 * nutrition repair products without extra confirmation.
 */
export function canHotkeyApproveRepair(params: {
  canHotkey: boolean;
  busy: boolean;
  isError: boolean;
  data: RepairPreviewData | undefined;
  chosenCount: number;
}): boolean {
  if (!params.canHotkey || params.busy || params.isError || !params.data) {
    return false;
  }
  if (params.chosenCount === 0) return false;
  return !params.data.products.some((p) => p.deliberateSelection);
}
