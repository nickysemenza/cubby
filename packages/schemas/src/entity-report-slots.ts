import { ENTITY_KEYS } from "@cubby/schemas/values/entity-identities";
import { z } from "zod";

type OperatorSlot = `${(typeof ENTITY_KEYS)[number]}.operator`;

/**
 * Every entity's Operator Inspector (`<entity>.operator`): the generic baseline every record
 * gets, plus the deep pipeline view a domain declares under the same key in its report
 * bindings. See docs/guide/operator-inspector.md.
 */
const operatorSlots = ENTITY_KEYS.map(
  (entity): OperatorSlot => `${entity}.operator`,
);

/** The Operator Inspector slot of one entity. */
export const operatorSlotOf = <const E extends (typeof ENTITY_KEYS)[number]>(
  entity: E,
): `${E}.operator` => `${entity}.operator`;

export const isOperatorSlot = (slot: string): slot is OperatorSlot =>
  operatorSlots.some((candidate) => candidate === slot);

/** Reports over a collection, which no single record has. */
const COLLECTION_REPORTS = ["task.briefing"] as const;
export const isCollectionReport = (
  slot: string,
): slot is (typeof COLLECTION_REPORTS)[number] =>
  COLLECTION_REPORTS.some((candidate) => candidate === slot);

const declaredSlots = [
  ...COLLECTION_REPORTS,
  "shipment.tracking",
  "email.review",
  "recipe.availability",
  "recipe.costing-coverage",
  "recipe.walkthrough",
  "project.budget",
  "project.contribution",
  "project.analytics",
  "project.schedule",
  "location.contents-valuation",
  // Each of a Vendor's Mail searches in each connected mailbox.
  "vendor.mail-search",
  "meal.composition",
  "product.sellers",
  "ingredient.sellers",
  "ingredient.prices",
  "vendor.frequent-products",
  "cookbook.recent-recipes",
  "ledgerParty.contribution-summary",
  "ledgerParty.owned-holdings",
  "expense.attribution-summary",
  "financialAccount.review-summary",
  "transactionImport.reconciliation-summary",
  "product.stock-summary",
  "product.ownership",
  "product.kit-value",
  "product.prices",
  "product.labels",
  "product.runs",
  "product.cookbooks",
  "product.recipe-appearances",
  "ingredient.recipe-usages",
  "cookbook.extraction-report",
  "cookbook.import-progress",
  "image.associations",
  // An Image job's attempts with their diagnostics, then its events.
  "imageJob.attempts",
  "purchase.runs",
  "location.ai-description",
  "purchase.reconciliation",
  "purchase.project-allocation",
  "purchase.financial-settlement",
  "expense.settlement",
  // A Run's detail: steps, progress, findings, transcript, log, AI usage and changes.
  "run.steps",
  "run.results",
  "run.live-progress",
  "run.import-stats",
  "run.import-progress-live",
  "run.import-progress-stopped",
  "run.import-purchases",
  "run.open-work",
  "run.import-targets",
  "run.import-prepared-orders",
  "run.import-timeline",
  "run.import-debug-log",
  "run.ai-usage",
  "run.diagnostics",
  "run.changes",
] as const;
// SAFETY: `declaredSlots` is a non-empty literal tuple, so the spread array has a first element.
const reportSlots = [...declaredSlots, ...operatorSlots] as [
  (typeof declaredSlots)[number] | OperatorSlot,
  ...((typeof declaredSlots)[number] | OperatorSlot)[],
];
export const reportSlot = z.enum(reportSlots);
