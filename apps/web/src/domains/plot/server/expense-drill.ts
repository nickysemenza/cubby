import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type {
  PlotDrillFilter,
  PlotDrillTarget,
  PlotMetricId,
} from "@cubby/schemas/plot";
import { expenseCostSign } from "@cubby/schemas/project";

import {
  rootSpendingCategoryBucketFilter,
  UNCATEGORIZED_BUCKET,
  UNCLASSIFIED_BUCKET,
} from "~/domains/expense/server/repo/spending-category-root";

import { OTHER_BUCKET } from "./fold";
import {
  DIRECT_PARENT_BUCKET,
  UNATTRIBUTED_VENDOR_BUCKET,
} from "./money-reconcile";
import type { PlotSourceContext } from "./types";

export type ExpensePlotMetricId = Extract<PlotMetricId, `expense.${string}`>;

export type ExpensePlotDimension =
  | "spendingCategory"
  | "vendor"
  | "project"
  | "costType"
  | "trade"
  | "beneficiary"
  | "funder";

export interface ExpensePivotPathSegment {
  dimension: ExpensePlotDimension;
  key: string;
  label: string;
}

export const UNATTRIBUTED_PROJECT_BUCKET = "__unattributed_project__";
export const UNSPECIFIED_COST_TYPE_BUCKET = "__unspecified__";
export const UNALLOCATED_TRADE_BUCKET = "__unallocated__";
export const UNATTRIBUTED_BENEFICIARY_BUCKET = "__unattributed_beneficiary__";
export const UNATTRIBUTED_FUNDER_BUCKET = "__unattributed_funder__";

export const EXPENSE_GROUP_FILTER_IDS: Record<ExpensePlotDimension, string> = {
  vendor: "purchaseId",
  project: "projectId",
  spendingCategory: "spendingCategoryId",
  costType: "costType",
  trade: "trade",
  beneficiary: "ledgerPartyId",
  funder: "ledgerPartyId",
};

const CLASSIFIED_LINE_KINDS = expenseLineKindSchema.options.filter(
  (kind) => kind !== expenseLineKindSchema.enum.unclassified,
);

export function isUnresolvedExpenseKey(key: string): boolean {
  if (key === DIRECT_PARENT_BUCKET || key === OTHER_BUCKET) return false;
  return (
    key === UNCATEGORIZED_BUCKET ||
    key === UNCLASSIFIED_BUCKET ||
    key === UNATTRIBUTED_VENDOR_BUCKET ||
    key === UNATTRIBUTED_PROJECT_BUCKET ||
    key === UNSPECIFIED_COST_TYPE_BUCKET ||
    key === UNALLOCATED_TRADE_BUCKET ||
    key === UNATTRIBUTED_BENEFICIARY_BUCKET ||
    key === UNATTRIBUTED_FUNDER_BUCKET ||
    key.startsWith("__")
  );
}

export function isReservedExpenseKey(key: string): boolean {
  return key === DIRECT_PARENT_BUCKET || isUnresolvedExpenseKey(key);
}

/**
 * Intersect an existing string-list drill filter with incoming allowed values.
 * Returns `null` when the intersection is empty (the slice is unsatisfiable).
 */
export function intersectDrillValues(
  existing: PlotDrillFilter["value"] | undefined,
  incoming: readonly string[],
): string[] | null {
  const incomingList = [...new Set(incoming)];
  if (existing === undefined) return incomingList;
  const incomingSet = new Set(incomingList);
  if (Array.isArray(existing)) {
    const kept = existing.filter((v) => incomingSet.has(v));
    return kept.length > 0 ? kept : null;
  }
  if (typeof existing === "string") {
    return incomingSet.has(existing) ? [existing] : null;
  }
  return incomingList;
}

function categoryDrillFilters(key: string): PlotDrillFilter[] {
  const filter = rootSpendingCategoryBucketFilter(key);
  return Object.entries(filter).map(([name, value]) =>
    name === "spendingCategory"
      ? { id: "spendingCategoryId", value: [value] }
      : name === "includeSubSpendingCategories"
        ? { id: name, value: value === "true" }
        : { id: "lineKind", value: value.split(",") },
  );
}

function applyPathSegmentToDrillFilters(
  segment: ExpensePivotPathSegment,
  f: PlotSourceContext["request"]["filters"],
  filterMap: Map<string, PlotDrillFilter>,
  set: (id: string, value: PlotDrillFilter["value"] | undefined) => void,
  intersect: (id: string, incoming: readonly string[]) => boolean,
): boolean {
  const { dimension, key } = segment;
  const unresolved = isUnresolvedExpenseKey(key);

  if (dimension === "spendingCategory") {
    if (key === UNCLASSIFIED_BUCKET) {
      return intersect("lineKind", [expenseLineKindSchema.enum.unclassified]);
    }
    if (key === UNCATEGORIZED_BUCKET) {
      if (!intersect("lineKind", CLASSIFIED_LINE_KINDS)) return false;
      set("spendingCategoryId", [FILTER_NONE]);
      filterMap.delete("includeSubSpendingCategories");
      return true;
    }
    if (key === DIRECT_PARENT_BUCKET) {
      if (!f?.spendingCategoryParent) return false;
      set("spendingCategoryId", [f.spendingCategoryParent]);
      set("includeSubSpendingCategories", false);
      return true;
    }
    if (f?.spendingCategoryParent) {
      set("spendingCategoryId", [key]);
      set("includeSubSpendingCategories", true);
      return true;
    }
    if (!f?.spendingCategory) {
      for (const item of categoryDrillFilters(key)) {
        if (item.id === "lineKind" && Array.isArray(item.value)) {
          if (!intersect("lineKind", item.value)) return false;
        } else {
          set(item.id, item.value);
        }
      }
    }
    return true;
  }

  const value = unresolved ? FILTER_NONE : key;
  if (dimension === "beneficiary" || dimension === "funder") {
    if (unresolved) return true;
    return intersect("ledgerPartyId", [value]);
  }
  if (dimension === "project") {
    set("projectId", [value]);
    set("includeSubProjects", false);
    return true;
  }
  return intersect(EXPENSE_GROUP_FILTER_IDS[dimension], [value]);
}

export function buildExpenseDrillTarget(params: {
  metric: ExpensePlotMetricId;
  filters: PlotSourceContext["request"]["filters"];
  dimensions: readonly ExpensePlotDimension[];
  path?: readonly ExpensePivotPathSegment[];
}): PlotDrillTarget | null {
  const { metric, filters: f, dimensions, path = [] } = params;

  // A plain Expense list cannot express an exact Other complement or derived
  // contribution attribution (payment account ownership, household defaults,
  // or 50/50 Household splits). PlotEvidenceInspector drills all of these
  // directly through `plot.expenseRows`.
  if (
    path.some(
      (segment) =>
        segment.key === OTHER_BUCKET ||
        segment.dimension === "beneficiary" ||
        segment.dimension === "funder",
    ) ||
    Boolean(f?.beneficiaries && f.beneficiaries.length > 0) ||
    Boolean(f?.funders && f.funders.length > 0) ||
    Boolean(f?.effectiveHouseholdSplit)
  ) {
    return null;
  }

  const filterMap = new Map<string, PlotDrillFilter>();
  const set = (id: string, value: PlotDrillFilter["value"] | undefined) => {
    if (value !== undefined) filterMap.set(id, { id, value });
  };
  const intersect = (id: string, incoming: readonly string[]): boolean => {
    const next = intersectDrillValues(filterMap.get(id)?.value, incoming);
    if (next === null) return false;
    filterMap.set(id, { id, value: next });
    return true;
  };

  const baseCategory = f?.spendingCategoryParent ?? f?.spendingCategory;
  if (baseCategory) {
    set("spendingCategoryId", [baseCategory]);
    set("includeSubSpendingCategories", true);
  }
  if (f?.vendor) set("purchaseId", [f.vendor]);
  if (f?.project) {
    set("projectId", [f.project]);
    set("includeSubProjects", true);
  }
  if (f?.costType) set("costType", f.costType.split(","));
  if (f?.lineKind) set("lineKind", f.lineKind.split(","));
  if (!f?.includeFuture) set("future", false);

  // Honor gross/credit sign filters on drills.
  if (metric === "expense.spending_gross") {
    if (!intersect("costSign", [expenseCostSign.enum.positive])) return null;
  } else if (metric === "expense.spending_credits") {
    if (!intersect("costSign", [expenseCostSign.enum.negative])) return null;
  }

  for (const segment of path) {
    if (
      !applyPathSegmentToDrillFilters(segment, f, filterMap, set, intersect)
    ) {
      return null;
    }
  }

  const singleDim = dimensions.length === 1 ? dimensions[0] : undefined;
  const pivotGroupBy =
    singleDim &&
    singleDim !== "vendor" &&
    singleDim !== "beneficiary" &&
    singleDim !== "funder"
      ? EXPENSE_GROUP_FILTER_IDS[singleDim]
      : undefined;

  return {
    entity: "expense",
    filters: [...filterMap.values()],
    supportsPivot: true,
    pivotGroupBy,
    dateFilterId: "date",
  };
}

export function explainExpenseContributionDrill(params: {
  metric: ExpensePlotMetricId;
  hasOtherSegment: boolean;
  excludedKeyCount: number;
  distinctExpenseCount: number;
  contributingRowCount: number;
  allocatedNetCents: number;
  receiptTotalCents: number;
  hasAttributionScope?: boolean;
  effectiveHouseholdSplit?: boolean;
}): string | null {
  const reasons: string[] = [];

  if (params.hasOtherSegment) {
    reasons.push(
      `Other is the complement excluding ${params.excludedKeyCount} kept/reserved group${params.excludedKeyCount === 1 ? "" : "s"}, which a plain Expense list filter cannot express.`,
    );
  }

  if (params.effectiveHouseholdSplit) {
    reasons.push(
      "Effective personal cost mode splits Household shares evenly across active household members.",
    );
  } else if (params.hasAttributionScope) {
    reasons.push(
      "Allocated cents reflect each party's derived contribution share (explicit overrides, account funding/ownership, purchaser, or Household).",
    );
  }

  if (params.metric === "expense.spending_credits") {
    reasons.push(
      "Filtered to negative allocated credit contributions at the allocation grain.",
    );
  } else if (params.metric === "expense.spending_gross") {
    reasons.push(
      "Filtered to positive allocated gross contributions at the allocation grain.",
    );
  }

  if (
    params.contributingRowCount > params.distinctExpenseCount ||
    params.allocatedNetCents !== params.receiptTotalCents
  ) {
    reasons.push(
      "Allocated cents reflect each share attributed to this slice and may differ from full receipt totals on split expenses.",
    );
  }

  return reasons.length > 0 ? reasons.join(" ") : null;
}
