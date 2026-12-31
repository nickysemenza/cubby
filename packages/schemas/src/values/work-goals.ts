import { z } from "zod";

/**
 * Household goals that background work and Runs serve, in presentation order,
 * plus `system_upkeep` for plumbing that serves no household goal directly.
 * Shared by Run identity, push subtitles, and the background overview.
 */
export const WORK_GOAL_LABEL = {
  find_old_order_email: "Find old order email",
  read_new_mail: "Read new mail",
  sort_retained_mail: "Sort retained mail",
  import_order_email: "Import order email",
  shop_order_history: "Shop order history",
  itemize_purchases: "Itemize purchases",
  match_payments: "Match payments",
  research_products: "Research products",
  nutrition: "Nutrition",
  parcels: "Parcels",
  photos_and_search: "Photos and search",
  questions_for_you: "Questions for you",
  system_upkeep: "System upkeep",
} as const;

export type WorkGoalId = keyof typeof WORK_GOAL_LABEL;

// SAFETY: `Object.keys` of the literal table is exactly its non-empty key set.
const workGoalIds = Object.keys(WORK_GOAL_LABEL) as [
  WorkGoalId,
  ...WorkGoalId[],
];

export const workGoalId = z.enum(workGoalIds);

export const SYSTEM_UPKEEP_GOAL_ID =
  "system_upkeep" as const satisfies WorkGoalId;

export const HOUSEHOLD_WORK_GOAL_IDS: readonly WorkGoalId[] =
  workGoalIds.filter((id) => id !== SYSTEM_UPKEEP_GOAL_ID);

export function workGoalLabel(id: WorkGoalId): string {
  return WORK_GOAL_LABEL[id];
}
