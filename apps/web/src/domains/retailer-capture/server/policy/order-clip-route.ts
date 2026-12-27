import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import type { PurchaseState } from "../repo/purchase-state";
import {
  autoSettleDecision,
  type ConservationRefusal,
  isAnsweredByRecord,
  lacksOnlyPaidAmount,
  tenderClean,
} from "./ai-receipt-extraction";

/** Whether two printed order numbers name one order. */
export const sameOrder = (left: string, right: string) =>
  normalizeOrderKey(left) !== "" &&
  normalizeOrderKey(left) === normalizeOrderKey(right);

/**
 * Every reason a verified order has to wait for its member, none when it may
 * settle. `open` is what its page or its verification left in doubt. Without a
 * number, a second copy of the order could not be told from it.
 */
export function savedOrderDoubts(
  order: BrowserExtractedOrder,
  facts: {
    conservation: ConservationRefusal | null;
    corroborated: boolean;
    open: readonly string[];
  },
): string[] {
  const { reasons } = autoSettleDecision({
    conservation: facts.conservation,
    vendor: "resolved",
    tenderClean: tenderClean(order),
    corroboratedByLedger: facts.corroborated,
    confidence: order.confidence,
    warnings: order.warnings,
    refundPresent: order.refunds.length > 0,
  });
  return [
    ...new Set([
      ...reasons,
      ...facts.open,
      ...(order.orderId ? [] : ["missing_order_number"]),
    ]),
  ];
}

type RecordedOrder = {
  orderId: string | null;
  totalMinor?: bigint | null;
  state: PurchaseState;
};

/** Whether the page leaves open only what an itemized Purchase of the same
 * order and total may answer, so there may be nothing to review. */
export const addsNothingTo = <T extends RecordedOrder>(
  existing: T | null,
  order: BrowserExtractedOrder,
  doubts: readonly string[],
  previouslySeen = false,
): existing is T =>
  !!existing?.orderId &&
  !!order.orderId &&
  order.total !== null &&
  sameOrder(existing.orderId, order.orderId) &&
  existing.state.itemized &&
  !existing.state.hasHeldEvidence &&
  existing.state.stage !== "needs_review" &&
  existing.totalMinor === BigInt(centsOf(order.total)) &&
  (isAnsweredByRecord(doubts) || (previouslySeen && !doubts.length)) &&
  lacksOnlyPaidAmount(order);

const needsEnrichment = (state: PurchaseState) =>
  state.itemized &&
  (state.unlinkedItemCount > 0 || state.missingCoverCount > 0);

const isCurrentFingerprint = (value: string | null): value is string =>
  value !== null && (value.startsWith("v3:") || value.startsWith("client:"));

const centsOf = (value: number) => Math.round(value * 100);

/**
 * Whether a first passive visit (no v3 `recordedFingerprint`) to an already
 * itemized Purchase needing enrichment may enrich directly after a verified
 * reading, without ingesting or settling it again.
 *
 * Every financial-equivalence and conflict check must pass: matching grand
 * total in minor units, zero open doubts, zero refunds, zero warnings, clean
 * conservation, non-split tender, and at least one verified enrichment asset.
 */
export function canFirstVisitEnrich(input: {
  authority: "member" | "passive";
  recordedFingerprint: string | null;
  existing: RecordedOrder | null;
  extracted: BrowserExtractedOrder;
  /** What the page or its verification left open. */
  doubts: readonly string[];
  conservation: string | null;
  hasEnrichmentData: boolean;
}): boolean {
  const effectiveRecorded = isCurrentFingerprint(input.recordedFingerprint)
    ? input.recordedFingerprint
    : null;
  if (
    input.authority !== "passive" ||
    effectiveRecorded !== null ||
    !input.existing ||
    input.existing.state.hasHeldEvidence ||
    !needsEnrichment(input.existing.state) ||
    !input.hasEnrichmentData
  )
    return false;
  const paymentClean =
    (input.extracted.payments.length === 0 &&
      input.extracted.tender === "not_printed" &&
      input.extracted.tenderNotes.length === 0) ||
    tenderClean(input.extracted);
  if (
    input.doubts.length > 0 ||
    input.conservation !== null ||
    input.extracted.refunds.length > 0 ||
    input.extracted.warnings.length > 0 ||
    input.extracted.confidence === "low" ||
    !paymentClean ||
    input.extracted.lines.length === 0 ||
    input.extracted.total === null ||
    input.existing.totalMinor === null
  )
    return false;
  return BigInt(centsOf(input.extracted.total)) === input.existing.totalMinor;
}
