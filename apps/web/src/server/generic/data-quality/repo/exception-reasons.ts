import {
  type DataCheck,
  type DataExceptionReason,
  dataCheckEntity,
  dataCheckExemptible,
  dataQualityExceptionEntities,
} from "@cubby/schemas/data-quality";
import { researchChecks } from "@cubby/schemas/work-queue-policy";
import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";

export const researchWaitReasons = [
  "research_no_public_source",
  "research_not_identifiable",
] as const satisfies readonly DataExceptionReason[];

export const isResearchWaitReason = (reason: string) =>
  researchWaitReasons.some((candidate) => candidate === reason);

export const researchDuplicateReason = "research_duplicate_pending";
// A source being unavailable cannot establish that a fact was never issued.
// Email is exceptional because its writer requires provider-confirmed deletion.
const waitingQualityReasons = [
  ...researchWaitReasons,
  researchDuplicateReason,
  "unavailable",
  "history_expired",
  "insufficient_detail",
] as const satisfies readonly DataExceptionReason[];
export const isWaitingQualityReason = (reason: string, check: string) =>
  check !== "email_original_missing" &&
  waitingQualityReasons.some((candidate) => candidate === reason);

export const researchDistinctReason = "research_duplicate_distinct";

export const isResearchOutcome = (reason: string) =>
  isResearchWaitReason(reason) ||
  reason === researchDuplicateReason ||
  reason === researchDistinctReason;

const protectedResearchChecks = new Set<DataCheck>([
  "purchase_itemization",
  "order_id",
  "expense_product_resolution",
]);

/** The one source of the reasons each exemptible check accepts. */
const EXCEPTION_REASONS = {
  email_original_missing: ["unavailable"],
  order_id: ["not_issued", "unavailable"],
  stated_total: ["not_issued", "unavailable"],
  empty_expenses: ["unavailable", "history_expired"],
  purchase_itemization: ["unavailable", "history_expired"],
  financial_transaction_itemization: ["unavailable", "history_expired"],
  financial_transaction_products: ["unavailable", "insufficient_detail"],
  settlement_reference: ["not_applicable", "insufficient_detail"],
  // Settlement evidence and the expense ledger can both be correct while a
  // source leaves a small residual. This is never a tolerance: it requires a
  // reasoned, evidence-bound exception and reopens on any evidence change.
  settlement_mismatch: ["expected_mismatch"],
  paperwork_mismatch: ["expected_mismatch"],
  // A member may genuinely pay for another member's order (a shared card, a
  // gift); the order's own payment evidence may also omit a tender. Both are
  // member assertions, recorded with the acknowledged write or afterwards.
  settlement_party_conflict: ["confirmed_shared_use"],
  settlement_tender_conflict: ["confirmed_tender"],
  amazon_asin: ["unavailable", "insufficient_detail"],
  // A check absent from this map admits no reason and cannot be excepted.
  // Unbranded components and separately uncatalogued kit parts may have no
  // brandName or issued identifier to record.
  product_brand: ["not_applicable"],
  product_category: ["not_applicable"],
  product_external_id: ["not_issued"],
  // A catalogue bucket has no single representative image.
  product_image: ["not_applicable"],
  // A subject may not lift from its photo, and some stock never needs a cutout.
  product_cutout: ["unavailable", "not_applicable"],
  // A regional or defunct vendor can have no mark or site worth recording.
  vendor_website: ["not_applicable"],
  vendor_order_evidence: ["not_applicable"],
  // A price that enrichment could not find stays unknowable; a freebie or
  // sample has none to find.
  product_price: ["unavailable", "not_applicable"],
  // Gifts and previously owned items are already out of scope via
  // `acquisitionOrigin`; this covers stock acquired without a receipt, such as
  // a market stall or hand-me-down recorded under another origin.
  product_unpurchased: ["not_issued", "unavailable"],
  // Ingredient-linked foods without a public nutrition source or priced by count.
  product_nutrition: ["unavailable", "not_applicable"],
  product_package_size: ["unavailable", "not_applicable"],
  // Heuristic integrity checks: a genuinely countable item the category
  // reading missed, or a hand-entered energy edge with no other source.
  product_whole_unit_mapping: ["not_applicable"],
  product_manual_kcal_mapping: ["unavailable", "not_applicable"],
  purchase_date: ["unavailable"],
  unpriced_expense: ["unavailable", "history_expired"],
  expense_cost: ["unavailable", "history_expired"],
  expense_product_resolution: ["unavailable", "insufficient_detail"],
  // A receipt that prices a line without counting it (by weight, a bundle).
  expense_quantity: ["unavailable", "insufficient_detail"],
  // A hand-to-hand cash transfer leaves no statement transaction.
  ledger_transfer_transaction: ["not_issued", "unavailable"],
  // A crop the garden guide does not cover has no guide key to record.
  plant_crop: ["not_applicable"],
  // Statement-sourced facts that no source states: a blank merchant, or a
  // booking that cannot be allocated from the detail the statement carries.
  financial_transaction_merchant: ["unavailable"],
  financial_transaction_allocation: ["unavailable", "insufficient_detail"],
  financial_transaction_booking: ["unavailable", "insufficient_detail"],
  // Checks whose gap is closed by classifying the record (category origin,
  // itemization expectation, transaction kind, duplicate ids) declare
  // `exceptions: "forbidden"` instead of carrying a reason list.
} satisfies Partial<Record<DataCheck, readonly DataExceptionReason[]>>;

export const exceptionReasonsFor = (
  check: DataCheck,
): readonly DataExceptionReason[] =>
  dataCheckExemptible[check] &&
  dataQualityExceptionEntities[dataCheckEntity[check]]
    ? [
        ...(Object.entries(EXCEPTION_REASONS).find(
          ([key]) => key === check,
        )?.[1] ?? []),
        ...(researchChecks.has(check) && !protectedResearchChecks.has(check)
          ? researchWaitReasons
          : []),
      ]
    : [];

export const canWaitForEvidence = (check: DataCheck) =>
  researchChecks.has(check) ||
  exceptionReasonsFor(check).some((reason) =>
    isWaitingQualityReason(reason, check),
  );

export const waitingQualitySql = (alias: SQL) =>
  sql`(${alias}."check" <> ${"email_original_missing"} AND ${alias}.reason=ANY(${textArrayParam([...waitingQualityReasons])}))`;
