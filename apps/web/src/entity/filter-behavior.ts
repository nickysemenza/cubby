import type { FilterPatch } from "@cubby/schemas/entity-definitions/list-filters";
import { taskStatusSchema } from "@cubby/schemas/task-fields";

import { resolveDueRange } from "~/entity/presentation/task-options";
import { resolveDateRange } from "~/lib/date-range-presets";

function dateWindow(
  from: string,
  to: string,
  presence?: string,
): (preset: string | undefined) => FilterPatch {
  return (preset) => {
    if (presence && (preset === "has" || preset === "none")) {
      return { [presence]: preset };
    }
    const { dateFrom, dateTo } = resolveDateRange(preset);
    const filters: FilterPatch = {};
    if (dateFrom) filters[from] = dateFrom;
    if (dateTo) filters[to] = dateTo;
    return filters;
  };
}

export const resolveProductPurchaseDateFilter = dateWindow(
  "purchaseDateFrom",
  "purchaseDateTo",
  "purchaseDatePresenceFilter",
);

export const resolveExpenseCount = (value: string | undefined) =>
  value === "has" || value === "none"
    ? { expensePresenceFilter: value }
    : value
      ? { expenseCountMin: Number(value) }
      : {};

export const resolveVendorPurchases = (value: string | undefined) =>
  value === "none"
    ? { purchaseCountMax: 0 }
    : value === "has"
      ? { purchaseCountMin: 1 }
      : value
        ? { purchaseCountMin: Number(value) }
        : {};

export const resolveLatestPurchaseDate = dateWindow(
  "latestPurchaseDateFrom",
  "latestPurchaseDateTo",
  "latestPurchaseDatePresenceFilter",
);

export const resolveVerifiedDate = dateWindow(
  "verifiedFrom",
  "verifiedTo",
  "verifiedPresenceFilter",
);

export const resolveProductTaskFilter = (value: string | undefined) => {
  if (value === "has" || value === "none") {
    return { taskPresenceFilter: value };
  }
  // Open is every status but done, so it unions with a picked status.
  if (value === "open")
    return {
      taskStatusFilter: taskStatusSchema.options.filter(
        (status) => status !== "done",
      ),
    };
  if (taskStatusSchema.safeParse(value).success) {
    return { taskStatusFilter: value };
  }
  const { dueFrom, dueTo } = resolveDueRange(value);
  return { taskDueFrom: dueFrom, taskDueTo: dueTo };
};

export const resolveTaskDueFilter = (value: string | undefined) => {
  if (value === "has" || value === "none") {
    return { duePresenceFilter: value };
  }
  return resolveDueRange(value);
};

export const resolvePostedDate = dateWindow("postedDateFrom", "postedDateTo");
export const resolveCreatedDate = dateWindow("createdFrom", "createdTo");
export const resolveUpdatedDate = dateWindow("updatedFrom", "updatedTo");
