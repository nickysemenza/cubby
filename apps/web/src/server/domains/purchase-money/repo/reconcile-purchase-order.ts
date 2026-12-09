import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import {
  financialTransactionSettlementViolation,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction";
import {
  parseEntityId,
  parseShortcodeFor,
  type EntityId,
  type ExpenseId,
  type LedgerPartyId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { generateShortcode, minorToMoney, moneyToMinor } from "@cubby/shared";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import { entityIdentity } from "~/server/db/retained-tables";
import {
  auditLog,
  email,
  entityAttachment,
  entityExternalId,
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  inventoryEntry,
  ledgerParty,
  purchase,
  purchasePaymentEvidence,
  searchDocument,
  shipment,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  financialAccountPurchaser,
  soleCardAccess,
} from "~/server/domains/financial-account/policy/purchaser";
import { allocationSetViolation } from "~/server/domains/financial-transaction/policy/allocation-set";
import { bookingAction } from "~/server/domains/financial-transaction/policy/booking-action";
import { statementBookingRows } from "~/server/domains/financial-transaction/policy/booking-rows";
import {
  availableSpendingMinor,
  type CapacityRead,
} from "~/server/domains/financial-transaction/policy/recorded-spending";
import {
  opposesSettlementDirection,
  purchaseSettlementDirection,
  type SettlementDirection,
} from "~/server/domains/financial-transaction/policy/settlement-direction";
import { POSTING_WINDOW_DAYS } from "~/server/domains/financial-transaction/policy/settlement-window";
import {
  dismissNeedsYouForRecord,
  upsertNeedsYouQuestion,
} from "~/server/domains/needs-you/repo/needs-you";
import { decideLineWrite } from "~/server/domains/purchase-money/policy/import-lines";
import { orderBookingInput } from "~/server/domains/purchase-money/policy/order-booking";
import {
  canonicalOrderId,
  checkPurchaseMergeSet,
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
} from "~/server/domains/purchase-money/policy/order-identity";
import {
  completePaymentMatches,
  matchesPaymentCharge,
  type ChargeMatchRead,
  type PaymentMatchRead,
} from "~/server/domains/purchase-money/policy/payment-match";
import { vendorNameResolution } from "~/server/domains/vendor/policy/vendor-identity";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";

const DEFAULT_MATCH_WINDOW_DAYS = 14;
const BANK_SPENDING_KINDS = new Set<FinancialTransactionKind>([
  "purchase",
  "fee",
  "refund",
]);
const ISSUER_CARD_FEE_RE =
  /^(foreign transaction fee|annual membership fee|renewal membership fee|membership fee|return payment fee|monthly service fee)$/iu;

export type ReconcilePurchaseOrderTarget =
  | { kind: "order"; observationId: string }
  | { kind: "transaction"; transactionId: string };

export type ReconcilePurchaseOrderOptions = {
  actor?: ActorContext;
  /** Override date window (days) for matching Purchases to bank transactions/orders. */
  windowDays?: number;
};

export type ReconcilePurchaseOrderResult =
  | {
      kind: "noop";
      reason: string;
      purchaseId?: string;
      purchaseShortcode?: string;
      purchaseIds?: string[];
    }
  | {
      kind: "allocated_existing";
      purchaseId: string;
      purchaseShortcode: string;
      transactionId: string;
      allocationId: string;
    }
  | {
      kind: "created_from_transaction";
      purchaseId: string;
      purchaseShortcode: string;
      expenseId: string;
      transactionId: string;
      allocationId: string;
    }
  | {
      kind: "created_from_order";
      purchaseId: string;
      purchaseShortcode: string;
      createdExpenseIds: string[];
      matchedTransactionIds: string[];
    }
  | {
      kind: "enriched_bank_purchase";
      purchaseId: string;
      purchaseShortcode: string;
      replacedExpenseId: string;
      createdExpenseIds: string[];
    }
  | {
      kind: "merged_duplicate";
      purchaseId: string;
      purchaseShortcode: string;
      mergedPurchaseId: string;
      mergedPurchaseShortcode: string;
      transferredAllocations: number;
    }
  | {
      kind: "ambiguous";
      candidatePurchaseIds: string[];
      transactionId?: string;
      observationId?: string;
    }
  | {
      kind: "conservation_mismatch";
      reason: string;
      expectedMinor: bigint | null;
      actualMinor: bigint | null;
      purchaseId?: string;
      transactionId?: string;
      observationId?: string;
    };

export type PurchaseEnrichmentExisting = {
  orderId: string | null;
  statedTotal: bigint | null;
  vendorAccountId: EntityId<"vendorAccount"> | null;
  date: string | null;
  purchaserOverrideId: LedgerPartyId | null;
  sourceCurrency: string | null;
  sourceStatedTotalMinor: number | null;
};

export type PurchaseEnrichmentIncoming = {
  authority: "bank" | "order";
  orderId?: string | null;
  statedTotal?: bigint | null;
  vendorAccountId?: EntityId<"vendorAccount"> | null;
  date?: string | null;
  purchaserOverrideId?: LedgerPartyId | null;
  sourceCurrency?: string | null;
  sourceStatedTotalMinor?: number | null;
};

export type PurchaseEnrichmentPatch = {
  orderId?: string;
  statedTotal?: bigint;
  vendorAccountId?: EntityId<"vendorAccount">;
  date?: string;
  purchaserOverrideId?: LedgerPartyId;
  sourceCurrency?: string;
  sourceStatedTotalMinor?: number | null;
  fxStatus?: "estimated";
};

/**
 * Computes the additive-only enrichment patch for an existing Purchase.
 * Enforces ADR 0036 immutable accepted history:
 * - Bank-authority updates NEVER modify `orderId`, `statedTotal`, or `vendorAccountId`.
 * - Non-null `orderId`, `statedTotal`, `vendorAccountId`, `date`, or `purchaserOverrideId`
 *   are NEVER overwritten with null or lower-authority values.
 */
export function planPurchaseEnrichment(
  existing: PurchaseEnrichmentExisting,
  incoming: PurchaseEnrichmentIncoming,
): PurchaseEnrichmentPatch {
  const patch: PurchaseEnrichmentPatch = {};
  if (incoming.authority === "order") {
    const cleanOrderId = canonicalOrderId(incoming.orderId ?? null);
    if (existing.orderId === null && cleanOrderId !== null) {
      patch.orderId = cleanOrderId;
    }
    if (
      existing.statedTotal === null &&
      incoming.statedTotal !== null &&
      incoming.statedTotal !== undefined
    ) {
      patch.statedTotal = incoming.statedTotal;
    }
    if (
      existing.vendorAccountId === null &&
      incoming.vendorAccountId !== null &&
      incoming.vendorAccountId !== undefined
    ) {
      patch.vendorAccountId = incoming.vendorAccountId;
    }
    if (
      existing.sourceCurrency === null &&
      incoming.sourceCurrency !== null &&
      incoming.sourceCurrency !== undefined
    ) {
      patch.sourceCurrency = incoming.sourceCurrency;
      patch.sourceStatedTotalMinor = incoming.sourceStatedTotalMinor ?? null;
      patch.fxStatus = "estimated";
    }
  }
  if (
    existing.date === null &&
    incoming.date !== null &&
    incoming.date !== undefined
  ) {
    patch.date = incoming.date;
  }
  if (
    existing.purchaserOverrideId === null &&
    incoming.purchaserOverrideId !== null &&
    incoming.purchaserOverrideId !== undefined
  ) {
    patch.purchaserOverrideId = incoming.purchaserOverrideId;
  }
  return patch;
}

/**
 * Structural guard: NEVER insert a lump `lineBasis = 'allocation'` Expense
 * onto a Purchase that already has live `lineBasis = 'item_line'` Expenses.
 */
export function canInsertAllocationExpense(
  liveExpenses: readonly { lineBasis: string }[],
): boolean {
  return !liveExpenses.some((line) => line.lineBasis === "item_line");
}

export type BankLumpExpenseCheck = {
  id: string;
  cost: bigint | null;
  lineBasis: string;
  lineKind: string;
  economicRole: string;
  productId: string | null;
  projectId: string | null;
};

/**
 * Whether a Purchase holds only a single un-edited lump bank allocation Expense
 * that may be replaced cleanly when an itemized order observation arrives.
 */
export function isReplaceableBankLumpPurchase(
  expenses: readonly BankLumpExpenseCheck[],
  memberEditedExpenseIds: ReadonlySet<string>,
): boolean {
  if (expenses.length !== 1) return false;
  const [lump] = expenses;
  if (!lump) return false;
  return (
    lump.lineBasis === "allocation" &&
    lump.economicRole === "vendor" &&
    lump.lineKind === "principal" &&
    lump.productId === null &&
    lump.projectId === null &&
    !memberEditedExpenseIds.has(lump.id)
  );
}

/**
 * Verifies exact money conservation before replacing a bank lump Expense with
 * itemized order Expenses. Hard contradictions return `{ ok: false }` so callers
 * surface them to Problems instead of silently overwriting accepted money.
 */
export function checkLumpReplacementConservation(input: {
  lumpCostMinor: bigint | null;
  settledAllocationsMinor: bigint;
  orderTotalMinor: bigint | null;
  newLineAmountsMinor: readonly (bigint | null)[];
}):
  | { ok: true; totalMinor: bigint | null }
  | {
      ok: false;
      reason: string;
      expectedMinor: bigint | null;
      actualMinor: bigint | null;
    } {
  if (input.newLineAmountsMinor.length === 0) {
    return {
      ok: false,
      reason: "no_itemized_lines",
      expectedMinor: input.lumpCostMinor,
      actualMinor: null,
    };
  }
  const allPriced = input.newLineAmountsMinor.every((amt) => amt !== null);
  if (!allPriced) {
    return {
      ok: false,
      reason: "unpriced_itemized_lines",
      expectedMinor: input.lumpCostMinor,
      actualMinor: null,
    };
  }
  const linesSum = input.newLineAmountsMinor.reduce<bigint>(
    (sum, amt) => sum + (amt ?? 0n),
    0n,
  );
  if (input.orderTotalMinor !== null && linesSum !== input.orderTotalMinor) {
    return {
      ok: false,
      reason: "lines_sum_differs_from_order_total",
      expectedMinor: input.orderTotalMinor,
      actualMinor: linesSum,
    };
  }
  if (input.lumpCostMinor !== null && linesSum !== input.lumpCostMinor) {
    return {
      ok: false,
      reason: "lines_sum_differs_from_lump_expense",
      expectedMinor: input.lumpCostMinor,
      actualMinor: linesSum,
    };
  }
  if (
    input.settledAllocationsMinor !== 0n &&
    linesSum !== input.settledAllocationsMinor
  ) {
    return {
      ok: false,
      reason: "lines_sum_differs_from_settled_bank_charge",
      expectedMinor: input.settledAllocationsMinor,
      actualMinor: linesSum,
    };
  }
  return { ok: true, totalMinor: linesSum };
}

/**
 * Purchasers are compatible when they match or when either side is unpinned
 * (for example, a shared household credit card with no sole cardholder).
 */
export function arePurchasersCompatible(
  leftPartyId: string | null,
  rightPartyId: string | null,
): boolean {
  if (leftPartyId === null || rightPartyId === null) return true;
  return leftPartyId === rightPartyId;
}

export type BankTxMatchInput = {
  id: string;
  vendorId: string;
  kind: FinancialTransactionKind;
  amountMinor: bigint;
  date: string;
  purchaserId: string | null;
  distinctPurchaseIds: ReadonlySet<string>;
};

export type BankPurchaseMatchCandidate = {
  id: string;
  shortcode: string;
  vendorId: string;
  date: string | null;
  statedTotal: bigint | null;
  purchaserId: string | null;
  lifecycleDisposition: string;
  direction: SettlementDirection;
  capacity: CapacityRead;
  previouslySettledSameDirectionMinor: bigint;
};

/**
 * Pure bank-first matcher: finds un-settled order Purchases matching a bank
 * transaction by `(vendorId, date ± window, exact amountMinor)` and compatible
 * purchaser while respecting direction, `availableSpendingMinor`, `bookingAction`,
 * and `allocationSetViolation`.
 */
export function matchBankTransactionToPurchases(
  txInput: BankTxMatchInput,
  candidates: readonly BankPurchaseMatchCandidate[],
  windowDays = DEFAULT_MATCH_WINDOW_DAYS,
):
  | { kind: "unique"; purchase: BankPurchaseMatchCandidate }
  | { kind: "ambiguous"; purchases: BankPurchaseMatchCandidate[] }
  | { kind: "none" } {
  const eligible = candidates.filter((candidate) => {
    if (txInput.distinctPurchaseIds.has(candidate.id)) return false;
    if (candidate.vendorId !== txInput.vendorId) return false;
    if (candidate.lifecycleDisposition === "cancelled") return false;
    if (!candidate.date) return false;
    if (
      Math.abs(plainDateDaysBetween(candidate.date, txInput.date)) > windowDays
    ) {
      return false;
    }
    if (!arePurchasersCompatible(txInput.purchaserId, candidate.purchaserId)) {
      return false;
    }
    if (
      opposesSettlementDirection(candidate.direction, {
        amountMinor: txInput.amountMinor,
        kind: txInput.kind,
      })
    ) {
      return false;
    }
    if (
      allocationSetViolation({
        transactionAmountMinor: txInput.amountMinor,
        kind: txInput.kind,
        next: [{ purchaseId: candidate.id, amountMinor: txInput.amountMinor }],
      }) !== null
    ) {
      return false;
    }
    const available = availableSpendingMinor(
      candidate.capacity,
      txInput.amountMinor,
      txInput.id,
    );
    if (available !== txInput.amountMinor) return false;
    const action = bookingAction({
      economicRole: "vendor",
      transactionAmountMinor: txInput.amountMinor,
      expenses: candidate.capacity.lines.map((line) => ({
        costMinor: line.costMinor,
        future: line.future,
        economicRole: line.economicRole,
        lineKind: line.lineKind,
        carriedElsewhere: false,
      })),
      previouslySettledMinor: candidate.previouslySettledSameDirectionMinor,
    });
    return action.kind === "ready" && action.action === "link_existing";
  });

  if (eligible.length === 1) {
    return { kind: "unique", purchase: eligible[0]! };
  }
  if (eligible.length > 1) {
    return { kind: "ambiguous", purchases: eligible };
  }
  return { kind: "none" };
}

export type OrderMatchInput = {
  vendorId: string;
  canonicalOrderId: string | null;
  date: string | null;
  totalMinor: bigint | null;
  purchaserId: string | null;
  linkedPurchaseId: string | null;
  distinctPurchaseIds: ReadonlySet<string>;
};

export type OrderPurchaseMatchCandidate = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorAccountId: EntityId<"vendorAccount"> | null;
  orderId: string | null;
  date: string | null;
  statedTotal: bigint | null;
  purchaserId: string | null;
  hasItemizedLines: boolean;
  isReplaceableLump: boolean;
  lumpCostMinor: bigint | null;
  itemizedTotalMinor: bigint | null;
  settledMinor: bigint;
  allocationTransactionIds: readonly string[];
};

export type OrderMatchDecision =
  | {
      kind: "merge_bank_into_itemized";
      survivor: OrderPurchaseMatchCandidate;
      bankDuplicate: OrderPurchaseMatchCandidate;
    }
  | { kind: "existing_order"; purchase: OrderPurchaseMatchCandidate }
  | { kind: "enrich_bank_purchase"; purchase: OrderPurchaseMatchCandidate }
  | {
      kind: "ambiguous";
      candidates: OrderPurchaseMatchCandidate[];
      reason: string;
    }
  | { kind: "create_new" };

function withinDateWindow(
  left: string | null,
  right: string | null,
  windowDays: number,
): boolean {
  if (!left || !right) return false;
  return Math.abs(plainDateDaysBetween(left, right)) <= windowDays;
}

function candidateMatchesBankLump(
  orderInput: OrderMatchInput,
  candidate: OrderPurchaseMatchCandidate,
  windowDays: number,
): boolean {
  if (candidate.orderId !== null) return false;
  if (!candidate.isReplaceableLump) return false;
  if (orderInput.totalMinor === null) return false;
  const bankAmount = candidate.lumpCostMinor ?? candidate.statedTotal;
  if (bankAmount !== orderInput.totalMinor) return false;
  if (!withinDateWindow(orderInput.date, candidate.date, windowDays)) {
    return false;
  }
  return arePurchasersCompatible(orderInput.purchaserId, candidate.purchaserId);
}

function candidateMatchesItemizedWithoutOrderId(
  orderInput: OrderMatchInput,
  candidate: OrderPurchaseMatchCandidate,
  windowDays: number,
): boolean {
  if (!candidate.hasItemizedLines) return false;
  if (orderInput.totalMinor === null) return false;
  const candidateTotal = candidate.itemizedTotalMinor ?? candidate.statedTotal;
  if (candidateTotal !== orderInput.totalMinor) return false;
  if (!withinDateWindow(orderInput.date, candidate.date, windowDays)) {
    return false;
  }
  return arePurchasersCompatible(orderInput.purchaserId, candidate.purchaserId);
}

function hasCompatibleMergeAllocations(
  survivor: OrderPurchaseMatchCandidate,
  bankDuplicate: OrderPurchaseMatchCandidate,
): boolean {
  if (bankDuplicate.allocationTransactionIds.length === 0) return false;
  const survivorTxs = new Set(survivor.allocationTransactionIds);
  if (
    bankDuplicate.allocationTransactionIds.some((id) => survivorTxs.has(id))
  ) {
    return false;
  }
  return survivor.settledMinor === 0n;
}

/**
 * Pure order-matching policy covering order-first, order-after-bank, and
 * Souvla-class duplicate convergence (bank lump Purchase + itemized order Purchase
 * sharing vendor, date window, exact total, and compatible purchaser).
 */
export function matchOrderToExistingPurchases(
  orderInput: OrderMatchInput,
  candidates: readonly OrderPurchaseMatchCandidate[],
  windowDays = DEFAULT_MATCH_WINDOW_DAYS,
): OrderMatchDecision {
  const live = candidates.filter(
    (c) =>
      c.vendorId === orderInput.vendorId &&
      !orderInput.distinctPurchaseIds.has(c.id),
  );
  const normKey = orderInput.canonicalOrderId
    ? normalizeOrderKey(orderInput.canonicalOrderId)
    : null;

  const orderIdMatches = normKey
    ? live.filter(
        (c) =>
          c.orderId !== null &&
          normalizeOrderKey(c.orderId) === normKey &&
          (!c.date ||
            !orderInput.date ||
            Math.abs(plainDateDaysBetween(c.date, orderInput.date)) <=
              ORDER_ID_REUSE_DAYS) &&
          arePurchasersCompatible(orderInput.purchaserId, c.purchaserId),
      )
    : [];

  if (orderIdMatches.length > 1) {
    return {
      kind: "ambiguous",
      candidates: orderIdMatches,
      reason: "multiple_order_id_matches",
    };
  }

  const linked = orderInput.linkedPurchaseId
    ? (live.find((c) => c.id === orderInput.linkedPurchaseId) ?? null)
    : null;

  const anchoredOrder =
    orderIdMatches[0] ??
    linked ??
    (() => {
      const itemizedMatches = live.filter(
        (c) =>
          c.orderId === null &&
          candidateMatchesItemizedWithoutOrderId(orderInput, c, windowDays),
      );
      return itemizedMatches.length === 1 ? itemizedMatches[0]! : null;
    })();

  if (!anchoredOrder && !normKey) {
    const itemizedMatches = live.filter((c) =>
      candidateMatchesItemizedWithoutOrderId(orderInput, c, windowDays),
    );
    if (itemizedMatches.length > 1) {
      return {
        kind: "ambiguous",
        candidates: itemizedMatches,
        reason: "multiple_itemized_matches",
      };
    }
  }

  const bankLumpMatches = live.filter(
    (c) =>
      c.id !== anchoredOrder?.id &&
      candidateMatchesBankLump(orderInput, c, windowDays),
  );

  if (anchoredOrder) {
    if (anchoredOrder.hasItemizedLines && bankLumpMatches.length === 1) {
      const bankDuplicate = bankLumpMatches[0]!;
      const mergeViolations = checkPurchaseMergeSet(
        [anchoredOrder, bankDuplicate],
        anchoredOrder,
      );
      if (
        mergeViolations.length === 0 &&
        hasCompatibleMergeAllocations(anchoredOrder, bankDuplicate)
      ) {
        return {
          kind: "merge_bank_into_itemized",
          survivor: anchoredOrder,
          bankDuplicate,
        };
      }
      return {
        kind: "ambiguous",
        candidates: [anchoredOrder, bankDuplicate],
        reason: "bank_duplicate_requires_review",
      };
    }
    if (bankLumpMatches.length > 1) {
      return {
        kind: "ambiguous",
        candidates: [anchoredOrder, ...bankLumpMatches],
        reason: "multiple_bank_duplicates",
      };
    }
    return { kind: "existing_order", purchase: anchoredOrder };
  }

  if (bankLumpMatches.length === 1) {
    return { kind: "enrich_bank_purchase", purchase: bankLumpMatches[0]! };
  }
  if (bankLumpMatches.length > 1) {
    return {
      kind: "ambiguous",
      candidates: bankLumpMatches,
      reason: "multiple_bank_purchases",
    };
  }
  return { kind: "create_new" };
}

function sumMinor(values: readonly bigint[]): bigint {
  return values.reduce((acc, v) => acc + v, 0n);
}

function txEffectiveDate(
  row: Pick<
    typeof financialTransaction.$inferSelect,
    "transactionDate" | "postedDate"
  >,
): string | null {
  return row.transactionDate ?? row.postedDate ?? null;
}

function isIssuerCardFee(
  account: typeof financialAccount.$inferSelect,
  txRow: typeof financialTransaction.$inferSelect,
): boolean {
  if (account.identity.kind !== "credit_card" || txRow.kind !== "fee") {
    return false;
  }
  return [txRow.merchant, txRow.rawDescription].some((value) =>
    ISSUER_CARD_FEE_RE.test(value?.trim() ?? ""),
  );
}

async function resolveAccountPurchaserId(
  tx: Database,
  account: typeof financialAccount.$inferSelect,
  date: string | null,
): Promise<LedgerPartyId | null> {
  const partyIds = [account.ledgerPartyId, account.primaryCardholderId].filter(
    (id): id is LedgerPartyId => id !== null,
  );
  if (partyIds.length === 0) return null;
  const parties = await repositoryQueries(tx)
    .select()
    .from(ledgerParty)
    .where(and(inArray(ledgerParty.id, partyIds), notDeleted(ledgerParty)));
  const partyById = new Map(parties.map((p) => [p.id, p]));
  const ownerParty = account.ledgerPartyId
    ? (partyById.get(account.ledgerPartyId) ?? null)
    : null;
  const primaryCardholder = account.primaryCardholderId
    ? (partyById.get(account.primaryCardholderId) ?? null)
    : null;
  const resolved = financialAccountPurchaser(
    { ...account, ledgerParty: ownerParty },
    {
      soleAccess: soleCardAccess(account.authorizedUsers, date),
      primaryCardholder,
    },
  );
  return resolved ? resolved.id : null;
}

async function resolveTransactionVendor(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  account: typeof financialAccount.$inferSelect,
): Promise<typeof vendor.$inferSelect | null> {
  const q = repositoryQueries(tx);
  const decisions = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        eq(decision.slot, "vendorId"),
        or(
          eq(decision.subject, `purchaseEvent:${ft.id}`),
          eq(decision.subject, `financialTransaction:${ft.id}`),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);

  const liveVendors = await q.select().from(vendor).where(notDeleted(vendor));

  const latest = decisions[0];
  if (latest?.kind === "set" && typeof latest.value === "string") {
    const val = latest.value;
    const matched = liveVendors.find(
      (v) => v.id === val || v.shortcode === val,
    );
    if (matched) return matched;
  }

  if (isIssuerCardFee(account, ft) && account.providerVendorId) {
    const issuer = liveVendors.find((v) => v.id === account.providerVendorId);
    if (issuer) return issuer;
  }

  const labels = [ft.merchant, ft.rawDescription].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  for (const label of labels) {
    const resolution = vendorNameResolution(liveVendors, label, new Set());
    if (resolution.kind === "match") return resolution.row;
  }
  return null;
}

async function loadPurchaseIdentityDecisions(
  tx: Database,
  subjects: readonly string[],
): Promise<{ distinctIds: Set<string>; sameIds: Set<string> }> {
  if (subjects.length === 0) {
    return { distinctIds: new Set(), sameIds: new Set() };
  }
  const subjectSet = new Set(subjects);
  const rows = await repositoryQueries(tx)
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "identity"),
        or(
          inArray(decision.subject, [...subjects]),
          inArray(decision.other, [...subjects]),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const latestByPair = new Map<string, string>();
  for (const row of rows) {
    const peer = subjectSet.has(row.subject)
      ? (row.other ?? row.field)
      : row.subject;
    if (!peer || !peer.startsWith("purchase:")) continue;
    const pid = peer.slice("purchase:".length);
    if (!latestByPair.has(pid)) latestByPair.set(pid, row.kind);
  }
  const distinctIds = new Set<string>();
  const sameIds = new Set<string>();
  for (const [pid, kind] of latestByPair) {
    if (kind === "distinct") distinctIds.add(pid);
    else if (kind === "same") sameIds.add(pid);
  }
  return { distinctIds, sameIds };
}

async function loadDistinctPurchaseIds(
  tx: Database,
  subjects: readonly string[],
): Promise<Set<string>> {
  const { distinctIds } = await loadPurchaseIdentityDecisions(tx, subjects);
  return distinctIds;
}

async function loadMemberEditedExpenseIds(
  tx: Database,
  expenseIds: readonly ExpenseId[],
): Promise<Set<string>> {
  if (expenseIds.length === 0) return new Set();
  const q = repositoryQueries(tx);
  const subjects = expenseIds.map((id) => `expense:${id}`);
  const [auditRows, decisionRows] = await Promise.all([
    q
      .select({ entityId: auditLog.entityId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "expense"),
          inArray(auditLog.entityId, [...expenseIds]),
          eq(auditLog.action, "update"),
          ne(auditLog.channel, "system"),
        ),
      ),
    q
      .select({ subject: decision.subject })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          inArray(decision.subject, subjects),
        ),
      ),
  ]);
  const edited = new Set<string>(auditRows.map((r) => r.entityId));
  for (const row of decisionRows) {
    if (row.subject.startsWith("expense:")) {
      edited.add(row.subject.slice("expense:".length));
    }
  }
  return edited;
}

async function buildPurchaseCapacities(
  tx: Database,
  purchaseRows: readonly (typeof purchase.$inferSelect)[],
  targetAmountSign: -1 | 1,
): Promise<Map<string, BankPurchaseMatchCandidate>> {
  const result = new Map<string, BankPurchaseMatchCandidate>();
  if (purchaseRows.length === 0) return result;
  const q = repositoryQueries(tx);
  const purchaseIds = purchaseRows.map((p) => p.id);

  const [expenses, allocations] = await Promise.all([
    q
      .select()
      .from(expense)
      .where(
        and(inArray(expense.purchaseId, purchaseIds), notDeleted(expense)),
      ),
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          inArray(financialTransactionAllocation.purchaseId, purchaseIds),
          notDeleted(financialTransactionAllocation),
        ),
      ),
  ]);

  const txIds = [...new Set(allocations.map((a) => a.transactionId))];
  const [linkedTxs, allAllocsForTxs] =
    txIds.length > 0
      ? await Promise.all([
          // includes-deleted: capacity checks inspect deleted flag explicitly.
          q
            .select()
            .from(financialTransaction)
            .where(inArray(financialTransaction.id, txIds)),
          q
            .select()
            .from(financialTransactionAllocation)
            .where(
              and(
                inArray(financialTransactionAllocation.transactionId, txIds),
                notDeleted(financialTransactionAllocation),
              ),
            ),
        ])
      : [[], []];

  const accountIds = [...new Set(linkedTxs.map((t) => t.accountId))];
  const accounts =
    accountIds.length > 0
      ? // includes-deleted: capacity checks inspect accountDeleted flag explicitly.
        await q
          .select({
            id: financialAccount.id,
            deletedAt: financialAccount.deletedAt,
          })
          .from(financialAccount)
          .where(inArray(financialAccount.id, accountIds))
      : [];

  const txById = new Map(linkedTxs.map((t) => [t.id, t]));
  const accountDeletedById = new Map(
    accounts.map((a) => [a.id, a.deletedAt !== null]),
  );
  const allocatedByTxId = new Map<string, bigint>();
  for (const alloc of allAllocsForTxs) {
    allocatedByTxId.set(
      alloc.transactionId,
      (allocatedByTxId.get(alloc.transactionId) ?? 0n) + alloc.amountMinor,
    );
  }

  const vendorAccountIds = [
    ...new Set(
      purchaseRows
        .map((p) => p.vendorAccountId)
        .filter((id): id is EntityId<"vendorAccount"> => id !== null),
    ),
  ];
  const vendorAccounts =
    vendorAccountIds.length > 0
      ? await q
          .select({
            id: vendorAccount.id,
            ledgerPartyId: vendorAccount.ledgerPartyId,
          })
          .from(vendorAccount)
          .where(
            and(
              inArray(vendorAccount.id, vendorAccountIds),
              notDeleted(vendorAccount),
            ),
          )
      : [];
  const vaPartyById = new Map(
    vendorAccounts.map((va) => [va.id, va.ledgerPartyId]),
  );

  for (const row of purchaseRows) {
    const pExpenses = expenses.filter((e) => e.purchaseId === row.id);
    const pAllocs = allocations.filter((a) => a.purchaseId === row.id);
    const lines = pExpenses.map((e) => ({
      costMinor: e.cost,
      lineKind: e.lineKind,
      future: e.future,
      economicRole: e.economicRole,
      bookingTransactionCode: e.bookingTransactionCode,
    }));
    const settlements = pAllocs.map((a) => {
      const linked = txById.get(a.transactionId);
      return {
        transactionId: a.transactionId,
        transactionCode: linked?.shortcode ?? "",
        amountMinor: a.amountMinor,
        transactionAmountMinor: linked?.amount ?? 0n,
        allocatedMinor: allocatedByTxId.get(a.transactionId) ?? 0n,
        deleted: !linked || linked.deletedAt !== null,
        accountDeleted: linked
          ? (accountDeletedById.get(linked.accountId) ?? true)
          : true,
        status: linked?.status ?? "void",
        ledgerTransferId: linked?.ledgerTransferId ?? null,
        kind: linked?.kind ?? "other",
      };
    });
    const previouslySettledSameDirectionMinor = pAllocs
      .filter((a) =>
        targetAmountSign < 0 ? a.amountMinor < 0n : a.amountMinor > 0n,
      )
      .reduce((sum, a) => sum + a.amountMinor, 0n);

    result.set(row.id, {
      id: row.id,
      shortcode: row.shortcode,
      vendorId: row.vendorId,
      date: row.date,
      statedTotal: row.statedTotal,
      purchaserId:
        row.purchaserOverrideId ??
        (row.vendorAccountId
          ? (vaPartyById.get(row.vendorAccountId) ?? null)
          : null),
      lifecycleDisposition: row.lifecycleDisposition,
      direction: purchaseSettlementDirection(lines),
      capacity: { lines, settlements },
      previouslySettledSameDirectionMinor,
    });
  }
  return result;
}

async function findPaymentEvidencePurchaseIds(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  account: typeof financialAccount.$inferSelect,
  txDate: string,
): Promise<PurchaseId[]> {
  const minDate = new Date(
    `${shiftPlainDate(txDate, -POSTING_WINDOW_DAYS)}T00:00:00.000Z`,
  );
  const maxDate = new Date(
    `${shiftPlainDate(txDate, POSTING_WINDOW_DAYS)}T23:59:59.999Z`,
  );
  const rows = await repositoryQueries(tx)
    .select()
    .from(purchasePaymentEvidence)
    .where(
      and(
        eq(purchasePaymentEvidence.amountMinor, ft.amount),
        isNotNull(purchasePaymentEvidence.purchaseId),
        or(
          sql`${purchasePaymentEvidence.chargedAt} IS NULL`,
          and(
            gte(purchasePaymentEvidence.chargedAt, minDate),
            lte(purchasePaymentEvidence.chargedAt, maxDate),
          ),
        ),
      ),
    );

  const charge: ChargeMatchRead = {
    id: ft.id,
    amountMinor: ft.amount,
    occurredAt: new Date(`${txDate}T12:00:00.000Z`),
    cardLastFours: cardLastFoursOn(account.cardNumbers, txDate),
    storedValue: account.identity.kind === "stored_value",
  };
  const ids = new Set<PurchaseId>();
  for (const row of rows) {
    if (!row.purchaseId) continue;
    const payment: PaymentMatchRead = {
      amountMinor: row.amountMinor,
      chargedAt: row.chargedAt,
      cardLastFour: row.cardLastFour,
      tender: row.tender,
    };
    if (matchesPaymentCharge(payment, charge)) {
      ids.add(row.purchaseId);
    }
  }
  return [...ids];
}

async function reconcileBankTransactionTarget(
  tx: Database,
  transactionId: string,
  actor: ActorContext,
  windowDays: number,
): Promise<ReconcilePurchaseOrderResult> {
  const q = repositoryQueries(tx);
  const txId = parseEntityId("financialTransaction", transactionId);
  const [ft] = await q
    .select()
    .from(financialTransaction)
    .where(
      and(eq(financialTransaction.id, txId), notDeleted(financialTransaction)),
    )
    .limit(1);

  if (!ft) return { kind: "noop", reason: "missing_transaction" };
  if (ft.status === "void" || ft.status === "expected") {
    return { kind: "noop", reason: "transaction_not_settleable" };
  }
  if (ft.ledgerTransferId !== null) {
    return { kind: "noop", reason: "linked_to_transfer" };
  }
  if (!BANK_SPENDING_KINDS.has(ft.kind)) {
    return { kind: "noop", reason: "non_spending_kind" };
  }
  if (ft.amount === 0n) {
    return { kind: "noop", reason: "zero_amount" };
  }
  const signViolation = financialTransactionSettlementViolation({
    linked: true,
    kind: ft.kind,
    amount: ft.amount < 0n ? -1 : 1,
  });
  if (signViolation) {
    return { kind: "noop", reason: "invalid_settlement_sign" };
  }
  const txDate = txEffectiveDate(ft);
  if (!txDate) return { kind: "noop", reason: "missing_date" };

  const [existingAllocs, existingBookedExpenses] = await Promise.all([
    q
      .select()
      .from(financialTransactionAllocation)
      .where(
        and(
          eq(financialTransactionAllocation.transactionId, ft.id),
          notDeleted(financialTransactionAllocation),
        ),
      ),
    q
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.bookingTransactionCode, ft.shortcode),
          notDeleted(expense),
        ),
      ),
  ]);

  if (existingAllocs.length > 0) {
    const violation = allocationSetViolation({
      transactionAmountMinor: ft.amount,
      kind: ft.kind,
      next: existingAllocs.map((a) => ({
        purchaseId: a.purchaseId,
        amountMinor: a.amountMinor,
      })),
    });
    if (violation) {
      return {
        kind: "conservation_mismatch",
        reason: violation,
        transactionId: ft.id,
        expectedMinor: ft.amount,
        actualMinor: sumMinor(existingAllocs.map((a) => a.amountMinor)),
      };
    }
    await dismissNeedsYouForRecord(tx, "financialTransaction", ft.id);
    return {
      kind: "noop",
      reason: "already_allocated",
      purchaseIds: existingAllocs.map((a) => a.purchaseId),
    };
  }

  if (existingBookedExpenses.length > 0) {
    return { kind: "noop", reason: "already_booked" };
  }

  const [account] = await q
    .select()
    .from(financialAccount)
    .where(
      and(eq(financialAccount.id, ft.accountId), notDeleted(financialAccount)),
    )
    .limit(1);
  if (!account) return { kind: "noop", reason: "missing_account" };

  const purchaserId = await resolveAccountPurchaserId(tx, account, txDate);
  const [resolvedVendor, evidencePurchaseIds, identityDecisions] =
    await Promise.all([
      resolveTransactionVendor(tx, ft, account),
      findPaymentEvidencePurchaseIds(tx, ft, account, txDate),
      loadPurchaseIdentityDecisions(tx, [
        `financialTransaction:${ft.id}`,
        `purchaseEvent:${ft.id}`,
      ]),
    ]);
  const { distinctIds: distinctPurchaseIds, sameIds: samePurchaseIds } =
    identityDecisions;

  const minDate = shiftPlainDate(txDate, -windowDays);
  const maxDate = shiftPlainDate(txDate, windowDays);
  const purchaseFilters = [];
  if (resolvedVendor) {
    purchaseFilters.push(
      and(
        eq(purchase.vendorId, resolvedVendor.id),
        gte(purchase.date, minDate),
        lte(purchase.date, maxDate),
      ),
    );
  }
  if (evidencePurchaseIds.length > 0) {
    purchaseFilters.push(inArray(purchase.id, evidencePurchaseIds));
  }
  if (samePurchaseIds.size > 0) {
    purchaseFilters.push(
      inArray(
        purchase.id,
        [...samePurchaseIds].map((id) => parseEntityId("purchase", id)),
      ),
    );
  }

  const candidateRows =
    purchaseFilters.length > 0
      ? await q
          .select()
          .from(purchase)
          .where(and(notDeleted(purchase), or(...purchaseFilters)))
      : [];

  const targetSign: -1 | 1 = ft.amount < 0n ? -1 : 1;
  const capacityMap = await buildPurchaseCapacities(
    tx,
    candidateRows,
    targetSign,
  );
  const candidates = [...capacityMap.values()];

  const confirmedSameTargets =
    samePurchaseIds.size > 0
      ? candidates.filter(
          (candidate) =>
            samePurchaseIds.has(candidate.id) &&
            !distinctPurchaseIds.has(candidate.id) &&
            allocationSetViolation({
              transactionAmountMinor: ft.amount,
              kind: ft.kind,
              next: [{ purchaseId: candidate.id, amountMinor: ft.amount }],
            }) === null,
        )
      : [];

  if (confirmedSameTargets.length === 1) {
    const target = confirmedSameTargets[0]!;
    const targetPurchaseId = parseEntityId("purchase", target.id);
    const [inserted] = await q
      .insert(financialTransactionAllocation)
      .values({
        transactionId: ft.id,
        purchaseId: targetPurchaseId,
        amountMinor: ft.amount,
        confirmsMerchant: true,
      })
      .returning({ id: financialTransactionAllocation.id });

    await Promise.all([
      logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: targetPurchaseId,
        action: "update",
        changes: {
          allocationAdded: {
            from: null,
            to: {
              transactionId: ft.id,
              transactionShortcode: ft.shortcode,
              amountMinor: ft.amount.toString(),
            },
          },
        },
      }),
      logAuditEntry(tx, actor, {
        entityKind: "financialTransaction",
        entityId: ft.id,
        action: "update",
        changes: {
          allocatedPurchaseId: { from: null, to: targetPurchaseId },
        },
      }),
      dismissNeedsYouForRecord(tx, "financialTransaction", ft.id),
    ]);

    return {
      kind: "allocated_existing",
      purchaseId: targetPurchaseId,
      purchaseShortcode: target.shortcode,
      transactionId: ft.id,
      allocationId: inserted!.id,
    };
  }

  const matchVendorId =
    resolvedVendor?.id ??
    (candidates.length === 1 ? candidates[0]!.vendorId : null);

  if (matchVendorId) {
    const match = matchBankTransactionToPurchases(
      {
        id: ft.id,
        vendorId: matchVendorId,
        kind: ft.kind,
        amountMinor: ft.amount,
        date: txDate,
        purchaserId,
        distinctPurchaseIds,
      },
      candidates,
      windowDays,
    );

    if (match.kind === "unique") {
      const target = match.purchase;
      const targetPurchaseId = parseEntityId("purchase", target.id);
      const [inserted] = await q
        .insert(financialTransactionAllocation)
        .values({
          transactionId: ft.id,
          purchaseId: targetPurchaseId,
          amountMinor: ft.amount,
          confirmsMerchant: true,
        })
        .returning({ id: financialTransactionAllocation.id });

      await Promise.all([
        logAuditEntry(tx, actor, {
          entityKind: "purchase",
          entityId: targetPurchaseId,
          action: "update",
          changes: {
            allocationAdded: {
              from: null,
              to: {
                transactionId: ft.id,
                transactionShortcode: ft.shortcode,
                amountMinor: ft.amount.toString(),
              },
            },
          },
        }),
        logAuditEntry(tx, actor, {
          entityKind: "financialTransaction",
          entityId: ft.id,
          action: "update",
          changes: {
            allocatedPurchaseId: { from: null, to: targetPurchaseId },
          },
        }),
        dismissNeedsYouForRecord(tx, "financialTransaction", ft.id),
      ]);

      return {
        kind: "allocated_existing",
        purchaseId: targetPurchaseId,
        purchaseShortcode: target.shortcode,
        transactionId: ft.id,
        allocationId: inserted!.id,
      };
    }

    if (match.kind === "ambiguous") {
      for (const candidate of match.purchases) {
        await upsertNeedsYouQuestion(tx, {
          dedupeKey: `duplicate:tx-purchase:${ft.id}:${candidate.id}`,
          kind: "duplicate_or_conflict",
          clusterKey: `tx-purchase-match:${ft.id}`,
          prompt: "Which purchase does this bank transaction settle?",
          primaryEntity: "financialTransaction",
          primaryEntityId: ft.id,
          primaryShortcode: ft.shortcode,
          secondaryEntity: "purchase",
          secondaryEntityId: candidate.id,
          secondaryShortcode: candidate.shortcode,
          memberPartyId: purchaserId ?? account.ledgerPartyId ?? null,
          actions: [
            {
              id: `match:${candidate.id}`,
              label: `Matches ${candidate.shortcode}`,
              kind: "merge_same",
              payload: {
                transactionId: ft.id,
                purchaseId: candidate.id,
              },
            },
            {
              id: `distinct:${candidate.id}`,
              label: `Different from ${candidate.shortcode}`,
              kind: "keep_distinct",
              payload: {
                transactionId: ft.id,
                purchaseId: candidate.id,
              },
            },
          ],
        });
      }
      return {
        kind: "ambiguous",
        transactionId: ft.id,
        candidatePurchaseIds: match.purchases.map((p) => p.id),
      };
    }
  }

  if (!resolvedVendor) {
    return { kind: "noop", reason: "unresolved_vendor" };
  }

  // No existing Purchase matched: create a new bank Purchase + single
  // lineBasis='allocation' Expense + FinancialTransactionAllocation conserving SUM(Expense.cost).
  const chargeName = (
    ft.merchant?.trim() ||
    ft.rawDescription?.trim() ||
    resolvedVendor.name
  ).slice(0, 200);
  const purchaserRow = purchaserId
    ? (
        await q
          .select({ shortcode: ledgerParty.shortcode })
          .from(ledgerParty)
          .where(and(eq(ledgerParty.id, purchaserId), notDeleted(ledgerParty)))
          .limit(1)
      )[0]
    : undefined;

  const bookingPlan = statementBookingRows({
    charge: {
      transactionId: parseShortcodeFor("financialTransaction", ft.shortcode),
      amountMinor: ft.amount,
      date: txDate,
      name: chargeName,
    },
    purchaseId: null,
    purchaserId: purchaserRow
      ? parseShortcodeFor("ledgerParty", purchaserRow.shortcode)
      : null,
    vendorId: parseShortcodeFor("vendor", resolvedVendor.shortcode),
    categoryOverride: null,
    economicRole: "vendor",
    costType: "materials",
    trade: "other",
    beneficiaries: undefined,
    confirmsMerchant: true,
    remainingBookedMinor: 0n,
  });

  const { createdPurchase, createdExpense, createdAllocation } =
    await repositoryTransaction(tx, async (innerTx) => {
      const insertedPurchase = await insertPayloadWithIdentity(
        innerTx,
        purchase,
        "purchase",
        {
          shortcode: generateShortcode("purchase"),
          vendorId: resolvedVendor.id,
          vendorAccountId: null,
          purchaserOverrideId: purchaserId,
          orderId: null,
          displayLabel: bookingPlan.purchase?.displayLabel ?? chargeName,
          date: txDate,
          statedTotal: null,
          defaultTrade: "other",
          spendingCategoryId: null,
        },
      );

      const expSpec = bookingPlan.expense!;
      const insertedExpense = await insertPayloadWithIdentity(
        innerTx,
        expense,
        "expense",
        {
          shortcode: generateShortcode("expense"),
          purchaseId: insertedPurchase.id,
          name: expSpec.name,
          cost: expSpec.costMinor,
          date: expSpec.date,
          lineKind: expSpec.lineKind,
          lineBasis: expSpec.lineBasis,
          economicRole: expSpec.economicRole,
          costType: expSpec.costType,
          trade: expSpec.trade,
          bookingTransactionCode: ft.shortcode,
          spendingCategoryId: null,
          future: false,
        },
      );

      const [insertedAllocation] = await innerTx
        .insert(financialTransactionAllocation)
        .values({
          transactionId: ft.id,
          purchaseId: insertedPurchase.id,
          amountMinor: bookingPlan.allocation.amountMinor,
          confirmsMerchant: bookingPlan.allocation.confirmsMerchant,
        })
        .returning({ id: financialTransactionAllocation.id });

      return {
        createdPurchase: insertedPurchase,
        createdExpense: insertedExpense,
        createdAllocation: insertedAllocation!,
      };
    });

  await Promise.all([
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: createdPurchase.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          vendorId: createdPurchase.vendorId,
          date: createdPurchase.date,
          displayLabel: createdPurchase.displayLabel,
          purchaserOverrideId: createdPurchase.purchaserOverrideId,
        },
        ["vendorId", "date", "displayLabel", "purchaserOverrideId"],
      ),
    }),
    logAuditEntry(tx, actor, {
      entityKind: "expense",
      entityId: createdExpense.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          purchaseId: createdExpense.purchaseId,
          name: createdExpense.name,
          cost: createdExpense.cost?.toString() ?? null,
          date: createdExpense.date,
          lineBasis: createdExpense.lineBasis,
          bookingTransactionCode: createdExpense.bookingTransactionCode,
        },
        [
          "purchaseId",
          "name",
          "cost",
          "date",
          "lineBasis",
          "bookingTransactionCode",
        ],
      ),
    }),
    logAuditEntry(tx, actor, {
      entityKind: "financialTransaction",
      entityId: ft.id,
      action: "update",
      changes: {
        allocatedPurchaseId: { from: null, to: createdPurchase.id },
      },
    }),
    dismissNeedsYouForRecord(tx, "financialTransaction", ft.id),
  ]);

  return {
    kind: "created_from_transaction",
    purchaseId: createdPurchase.id,
    purchaseShortcode: createdPurchase.shortcode,
    expenseId: createdExpense.id,
    transactionId: ft.id,
    allocationId: createdAllocation.id,
  };
}

async function softDeleteEntityRows(
  tx: Database,
  entityKind: "purchase" | "expense",
  ids: readonly string[],
  now: Date,
  mergedIntoId?: string,
): Promise<void> {
  if (ids.length === 0) return;
  const q = repositoryQueries(tx);
  if (mergedIntoId) {
    await q
      .update(entityIdentity)
      .set({
        mergedIntoId,
        deletedAt: sql`coalesce(${entityIdentity.deletedAt}, ${now})`,
      })
      .where(
        or(
          inArray(entityIdentity.id, [...ids]),
          inArray(entityIdentity.mergedIntoId, [...ids]),
        ),
      );
  } else {
    await q
      .update(entityIdentity)
      .set({
        deletedAt: sql`coalesce(${entityIdentity.deletedAt}, ${now})`,
      })
      .where(inArray(entityIdentity.id, [...ids]));
  }
  await q
    .update(searchDocument)
    .set({ deletedAt: now })
    .where(
      and(
        eq(searchDocument.entityKind, entityKind),
        inArray(searchDocument.entityId, [...ids]),
        notDeleted(searchDocument),
      ),
    );
}

async function insertItemizedOrderExpenses(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    date: string | null;
    defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
    booking: ReturnType<typeof orderBookingInput>;
    actor: ActorContext;
  },
): Promise<ExpenseId[]> {
  const { purchaseId, date, defaultTrade, booking, actor } = input;
  const createdIds: ExpenseId[] = [];
  const createdRows = await repositoryTransaction(tx, async (innerTx) => {
    const rows: (typeof expense.$inferSelect)[] = [];
    for (const line of booking.lines) {
      const productId =
        line.lineKind === "principal" && line.productId
          ? parseEntityId("product", line.productId)
          : null;
      const validQuantity =
        productId !== null &&
        line.quantity !== undefined &&
        line.quantity !== null &&
        (line.quantity !== 0 ||
          (line.amountMinor !== null && line.amountMinor < 0n))
          ? line.quantity
          : null;
      const inserted = await insertPayloadWithIdentity(
        innerTx,
        expense,
        "expense",
        {
          shortcode: generateShortcode("expense"),
          purchaseId,
          name: line.title.slice(0, 200),
          cost: line.amountMinor,
          sourceCurrency: booking.sourceCurrency,
          sourceCostMinor: line.sourceCostMinor,
          date,
          lineKind: line.lineKind,
          lineBasis: "item_line",
          economicRole: "vendor",
          costType: "materials",
          trade: defaultTrade ?? "other",
          productId,
          productQuantity: validQuantity,
          bookingTransactionCode: null,
          future: false,
        },
      );
      rows.push(inserted);
    }
    return rows;
  });

  for (const row of createdRows) {
    createdIds.push(row.id);
    await logAuditEntry(tx, actor, {
      entityKind: "expense",
      entityId: row.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          purchaseId: row.purchaseId,
          name: row.name,
          cost: row.cost?.toString() ?? null,
          date: row.date,
          lineKind: row.lineKind,
          lineBasis: row.lineBasis,
        },
        ["purchaseId", "name", "cost", "date", "lineKind", "lineBasis"],
      ),
    });
  }
  return createdIds;
}

async function applyPurchaseEnrichment(
  tx: Database,
  existing: typeof purchase.$inferSelect,
  incoming: PurchaseEnrichmentIncoming,
  actor: ActorContext,
): Promise<boolean> {
  const patch = planPurchaseEnrichment(existing, incoming);
  if (Object.keys(patch).length === 0) return false;
  await repositoryQueries(tx)
    .update(purchase)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(purchase.id, existing.id));
  const changes = computeChanges(
    {
      orderId: existing.orderId,
      statedTotal: existing.statedTotal?.toString() ?? null,
      vendorAccountId: existing.vendorAccountId,
      date: existing.date,
      purchaserOverrideId: existing.purchaserOverrideId,
      sourceCurrency: existing.sourceCurrency,
      sourceStatedTotalMinor: existing.sourceStatedTotalMinor,
    },
    {
      orderId: patch.orderId ?? existing.orderId,
      statedTotal:
        (patch.statedTotal ?? existing.statedTotal)?.toString() ?? null,
      vendorAccountId: patch.vendorAccountId ?? existing.vendorAccountId,
      date: patch.date ?? existing.date,
      purchaserOverrideId:
        patch.purchaserOverrideId ?? existing.purchaserOverrideId,
      sourceCurrency: patch.sourceCurrency ?? existing.sourceCurrency,
      sourceStatedTotalMinor:
        patch.sourceStatedTotalMinor ?? existing.sourceStatedTotalMinor,
    },
    [
      "orderId",
      "statedTotal",
      "vendorAccountId",
      "date",
      "purchaserOverrideId",
      "sourceCurrency",
      "sourceStatedTotalMinor",
    ],
  );
  if (changes) {
    await logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: existing.id,
      action: "update",
      changes,
    });
  }
  return true;
}

async function linkObservationToPurchase(
  tx: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  purchaseId: PurchaseId,
): Promise<void> {
  if (observation.purchaseId === purchaseId) return;
  await repositoryQueries(tx)
    .update(sourceOrderObservation)
    .set({ purchaseId })
    .where(eq(sourceOrderObservation.id, observation.id));
}

async function tryAttachUnallocatedTransactionsForOrder(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    vendorId: VendorId;
    orderDate: string | null;
    orderTotalMinor: bigint | null;
    purchaserId: LedgerPartyId | null;
    payments: readonly {
      amount: number;
      chargedAt?: string | null;
      cardLastFour?: string | null;
      tender?: "card" | "stored_value" | "unknown";
    }[];
    actor: ActorContext;
  },
): Promise<string[]> {
  const {
    purchaseId,
    vendorId,
    orderDate,
    orderTotalMinor,
    purchaserId,
    actor,
  } = input;
  if (!orderDate || orderTotalMinor === null || orderTotalMinor === 0n) {
    return [];
  }
  const q = repositoryQueries(tx);
  const paymentReads: PaymentMatchRead[] =
    input.payments.length > 0
      ? input.payments.map((p) => ({
          amountMinor: moneyToMinor(p.amount),
          chargedAt: p.chargedAt
            ? new Date(p.chargedAt)
            : new Date(`${orderDate}T12:00:00.000Z`),
          cardLastFour: p.cardLastFour ?? null,
          tender: p.tender ?? "unknown",
        }))
      : [
          {
            amountMinor: orderTotalMinor,
            chargedAt: new Date(`${orderDate}T12:00:00.000Z`),
            cardLastFour: null,
            tender: "unknown",
          },
        ];

  const amounts = [...new Set(paymentReads.map((p) => p.amountMinor))];
  const minDate = shiftPlainDate(orderDate, -POSTING_WINDOW_DAYS);
  const maxDate = shiftPlainDate(orderDate, POSTING_WINDOW_DAYS);

  const rawTxs = await q
    .select()
    .from(financialTransaction)
    .where(
      and(
        notDeleted(financialTransaction),
        inArray(financialTransaction.amount, amounts),
        inArray(financialTransaction.status, ["observed", "pending", "posted"]),
        inArray(financialTransaction.kind, ["purchase", "fee", "refund"]),
        sql`${financialTransaction.ledgerTransferId} IS NULL`,
        or(
          and(
            gte(financialTransaction.transactionDate, minDate),
            lte(financialTransaction.transactionDate, maxDate),
          ),
          and(
            sql`${financialTransaction.transactionDate} IS NULL`,
            gte(financialTransaction.postedDate, minDate),
            lte(financialTransaction.postedDate, maxDate),
          ),
        ),
      ),
    );
  if (rawTxs.length === 0) return [];

  const txIds = rawTxs.map((t) => t.id);
  const txShortcodes = rawTxs.map((t) => t.shortcode);
  const accountIds = [...new Set(rawTxs.map((t) => t.accountId))];
  const purchaseSubject = `purchase:${purchaseId}`;
  const [existingAllocs, bookedExpenses, accounts, distinctTxDecisions] =
    await Promise.all([
      q
        .select({ transactionId: financialTransactionAllocation.transactionId })
        .from(financialTransactionAllocation)
        .where(
          and(
            inArray(financialTransactionAllocation.transactionId, txIds),
            notDeleted(financialTransactionAllocation),
          ),
        ),
      q
        .select({ code: expense.bookingTransactionCode })
        .from(expense)
        .where(
          and(
            inArray(expense.bookingTransactionCode, txShortcodes),
            notDeleted(expense),
          ),
        ),
      q
        .select()
        .from(financialAccount)
        .where(
          and(
            inArray(financialAccount.id, accountIds),
            notDeleted(financialAccount),
          ),
        ),
      q
        .select()
        .from(decision)
        .where(
          and(
            eq(decision.channel, "identity"),
            or(
              eq(decision.subject, purchaseSubject),
              eq(decision.other, purchaseSubject),
            ),
          ),
        )
        .orderBy(desc(decision.at), desc(decision.id)),
    ]);

  const distinctTxIds = new Set<string>();
  const seenTxDecision = new Set<string>();
  for (const rowDecision of distinctTxDecisions) {
    const peer =
      rowDecision.subject === purchaseSubject
        ? (rowDecision.other ?? rowDecision.field)
        : rowDecision.subject;
    if (!peer || !peer.startsWith("financialTransaction:")) continue;
    const tid = peer.slice("financialTransaction:".length);
    if (seenTxDecision.has(tid)) continue;
    seenTxDecision.add(tid);
    if (rowDecision.kind === "distinct") distinctTxIds.add(tid);
  }

  const allocatedTxIds = new Set(existingAllocs.map((a) => a.transactionId));
  const bookedShortcodes = new Set(
    bookedExpenses.map((e) => e.code).filter((c): c is string => c !== null),
  );
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const allPaymentsHaveCardLastFour = paymentReads.every(
    (p) => p.cardLastFour !== null,
  );
  const chargeCandidates: ChargeMatchRead[] = [];
  const txById = new Map<string, typeof financialTransaction.$inferSelect>();

  for (const row of rawTxs) {
    if (allocatedTxIds.has(row.id)) continue;
    if (bookedShortcodes.has(row.shortcode)) continue;
    if (distinctTxIds.has(row.id)) continue;
    const acc = accountById.get(row.accountId);
    const date = txEffectiveDate(row);
    if (!acc || !date) continue;
    const txVendor = await resolveTransactionVendor(tx, row, acc);
    if (txVendor && txVendor.id !== vendorId) continue;
    if (!txVendor && !allPaymentsHaveCardLastFour) continue;
    const txPurchaser = await resolveAccountPurchaserId(tx, acc, date);
    if (!arePurchasersCompatible(purchaserId, txPurchaser)) continue;
    txById.set(row.id, row);
    chargeCandidates.push({
      id: row.id,
      amountMinor: row.amount,
      occurredAt: new Date(`${date}T12:00:00.000Z`),
      cardLastFours: cardLastFoursOn(acc.cardNumbers, date),
      storedValue: acc.identity.kind === "stored_value",
    });
  }

  const matched = completePaymentMatches(paymentReads, chargeCandidates);
  if (!matched || matched.length === 0) return [];

  const attachedIds: string[] = [];
  for (const leg of matched) {
    const matchedTx = txById.get(leg.transactionId);
    if (!matchedTx) continue;
    if (
      allocationSetViolation({
        transactionAmountMinor: matchedTx.amount,
        kind: matchedTx.kind,
        next: [{ purchaseId, amountMinor: leg.amountMinor }],
      }) !== null
    ) {
      continue;
    }
    await q.insert(financialTransactionAllocation).values({
      transactionId: matchedTx.id,
      purchaseId,
      amountMinor: leg.amountMinor,
      confirmsMerchant: true,
    });
    await Promise.all([
      logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: purchaseId,
        action: "update",
        changes: {
          allocationAdded: {
            from: null,
            to: {
              transactionId: matchedTx.id,
              transactionShortcode: matchedTx.shortcode,
              amountMinor: leg.amountMinor.toString(),
            },
          },
        },
      }),
      dismissNeedsYouForRecord(tx, "financialTransaction", matchedTx.id),
    ]);
    attachedIds.push(matchedTx.id);
  }
  return attachedIds;
}

async function executeSouvlaDuplicateMerge(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    survivorRow: typeof purchase.$inferSelect;
    bankDuplicateRow: typeof purchase.$inferSelect;
    bankDuplicateExpenses: readonly (typeof expense.$inferSelect)[];
    bankDuplicateAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    survivorExpenses: readonly (typeof expense.$inferSelect)[];
    enrichment: PurchaseEnrichmentIncoming;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    survivorRow,
    bankDuplicateRow,
    bankDuplicateExpenses,
    bankDuplicateAllocs,
    survivorExpenses,
    enrichment,
    actor,
  } = input;

  const bankSettledMinor = sumMinor(
    bankDuplicateAllocs.map((a) => a.amountMinor),
  );
  const survivorVendorExpenses = survivorExpenses.filter(
    (e) => !e.future && e.economicRole === "vendor" && e.cost !== null,
  );
  const survivorTotalMinor = sumMinor(
    survivorVendorExpenses.map((e) => e.cost!),
  );
  if (bankSettledMinor !== 0n && survivorTotalMinor !== bankSettledMinor) {
    return {
      kind: "conservation_mismatch",
      reason: "bank_duplicate_amount_mismatch",
      observationId: observation.id,
      purchaseId: survivorRow.id,
      expectedMinor: survivorTotalMinor,
      actualMinor: bankSettledMinor,
    };
  }

  const q = repositoryQueries(tx);
  const now = new Date();
  const allocIds = bankDuplicateAllocs.map((a) => a.id);

  // 1. Transfer live FinancialTransactionAllocation rows to survivor.
  if (allocIds.length > 0) {
    await q
      .update(financialTransactionAllocation)
      .set({ purchaseId: survivorRow.id, updatedAt: now })
      .where(inArray(financialTransactionAllocation.id, allocIds));
  }

  // 2. Soft-delete the bank duplicate's lump allocation Expense(s).
  const lumpIds = bankDuplicateExpenses.map((e) => e.id);
  if (lumpIds.length > 0) {
    await q
      .update(expense)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(expense.id, lumpIds));
    await softDeleteEntityRows(tx, "expense", lumpIds, now);
  }

  // 3. Repoint any auxiliary live FKs from bankDuplicate -> survivor.
  await Promise.all([
    q
      .update(shipment)
      .set({ purchaseId: survivorRow.id, updatedAt: now })
      .where(
        and(eq(shipment.purchaseId, bankDuplicateRow.id), notDeleted(shipment)),
      ),
    q
      .update(purchasePaymentEvidence)
      .set({ purchaseId: survivorRow.id, updatedAt: now })
      .where(eq(purchasePaymentEvidence.purchaseId, bankDuplicateRow.id)),
    q
      .update(inventoryEntry)
      .set({ sourcePurchaseId: survivorRow.id, updatedAt: now })
      .where(
        and(
          eq(inventoryEntry.sourcePurchaseId, bankDuplicateRow.id),
          notDeleted(inventoryEntry),
        ),
      ),
    q
      .update(entityAttachment)
      .set({ entityId: survivorRow.id })
      .where(
        and(
          eq(entityAttachment.entityKind, "purchase"),
          eq(entityAttachment.entityId, bankDuplicateRow.id),
          notDeleted(entityAttachment),
        ),
      ),
    q
      .update(entityExternalId)
      .set({ entityId: survivorRow.id })
      .where(
        and(
          eq(entityExternalId.entityKind, "purchase"),
          eq(entityExternalId.entityId, bankDuplicateRow.id),
          notDeleted(entityExternalId),
        ),
      ),
  ]);

  // 4. Enrich survivor without overwriting accepted non-null order fields.
  await applyPurchaseEnrichment(tx, survivorRow, enrichment, actor);

  // 5. Soft-delete bankDuplicate Purchase + set Entity.mergedIntoId redirect.
  await q
    .update(purchase)
    .set({ deletedAt: now, updatedAt: now })
    .where(eq(purchase.id, bankDuplicateRow.id));
  await softDeleteEntityRows(
    tx,
    "purchase",
    [bankDuplicateRow.id],
    now,
    survivorRow.id,
  );

  // 6. Link observation & dismiss stale duplicate questions.
  await Promise.all([
    linkObservationToPurchase(tx, observation, survivorRow.id),
    dismissNeedsYouForRecord(tx, "purchase", bankDuplicateRow.id),
    dismissNeedsYouForRecord(tx, "purchase", survivorRow.id),
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: survivorRow.id,
      action: "update",
      changes: {
        mergedFrom: { from: null, to: bankDuplicateRow.id },
        transferredAllocations: { from: 0, to: allocIds.length },
      },
    }),
    logAuditEntry(tx, actor, {
      entityKind: "purchase",
      entityId: bankDuplicateRow.id,
      action: "update",
      changes: {
        mergedIntoId: { from: null, to: survivorRow.id },
        deletedAt: { from: null, to: now.toISOString() },
      },
    }),
    ...lumpIds.map((lumpId) =>
      logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: lumpId,
        action: "update",
        changes: {
          deletedAt: { from: null, to: now.toISOString() },
          replacedByMergedPurchaseId: { from: null, to: survivorRow.id },
        },
      }),
    ),
  ]);

  return {
    kind: "merged_duplicate",
    purchaseId: survivorRow.id,
    purchaseShortcode: survivorRow.shortcode,
    mergedPurchaseId: bankDuplicateRow.id,
    mergedPurchaseShortcode: bankDuplicateRow.shortcode,
    transferredAllocations: allocIds.length,
  };
}

async function executeEnrichBankPurchase(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    bankPurchaseRow: typeof purchase.$inferSelect;
    bankExpenses: readonly (typeof expense.$inferSelect)[];
    bankAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    booking: ReturnType<typeof orderBookingInput>;
    enrichment: PurchaseEnrichmentIncoming;
    orderDate: string | null;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    bankPurchaseRow,
    bankExpenses,
    bankAllocs,
    booking,
    enrichment,
    orderDate,
    actor,
  } = input;

  const [lumpExpense] = bankExpenses;
  if (!lumpExpense) {
    return {
      kind: "noop",
      reason: "missing_lump_expense",
      purchaseId: bankPurchaseRow.id,
      purchaseShortcode: bankPurchaseRow.shortcode,
    };
  }

  const settledMinor = sumMinor(bankAllocs.map((a) => a.amountMinor));
  const conservation = checkLumpReplacementConservation({
    lumpCostMinor: lumpExpense.cost,
    settledAllocationsMinor: settledMinor,
    orderTotalMinor: booking.totalMinor,
    newLineAmountsMinor: booking.lines.map((l) => l.amountMinor),
  });
  if (!conservation.ok) {
    return {
      kind: "conservation_mismatch",
      reason: conservation.reason,
      expectedMinor: conservation.expectedMinor,
      actualMinor: conservation.actualMinor,
      purchaseId: bankPurchaseRow.id,
      observationId: observation.id,
    };
  }

  const now = new Date();
  const q = repositoryQueries(tx);

  // Enrich Purchase (never overwrites non-null orderId/statedTotal/vendorAccountId).
  await applyPurchaseEnrichment(tx, bankPurchaseRow, enrichment, actor);

  // Soft-delete ONLY the lump allocation Expense, preserving FinancialTransactionAllocation.
  await q
    .update(expense)
    .set({ deletedAt: now, updatedAt: now })
    .where(eq(expense.id, lumpExpense.id));
  await softDeleteEntityRows(tx, "expense", [lumpExpense.id], now);

  // Insert itemized lineBasis='item_line' Expenses conserving SUM(Expense.cost).
  const createdExpenseIds = await insertItemizedOrderExpenses(tx, {
    purchaseId: bankPurchaseRow.id,
    date: orderDate ?? bankPurchaseRow.date,
    defaultTrade: bankPurchaseRow.defaultTrade,
    booking,
    actor,
  });

  await Promise.all([
    linkObservationToPurchase(tx, observation, bankPurchaseRow.id),
    dismissNeedsYouForRecord(tx, "purchase", bankPurchaseRow.id),
    logAuditEntry(tx, actor, {
      entityKind: "expense",
      entityId: lumpExpense.id,
      action: "update",
      changes: {
        deletedAt: { from: null, to: now.toISOString() },
        replacedByItemization: { from: false, to: true },
      },
    }),
  ]);

  return {
    kind: "enriched_bank_purchase",
    purchaseId: bankPurchaseRow.id,
    purchaseShortcode: bankPurchaseRow.shortcode,
    replacedExpenseId: lumpExpense.id,
    createdExpenseIds,
  };
}

async function loadOrderCandidateGraph(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    canonOrderId: string | null;
    orderDate: string | null;
    windowDays: number;
  },
) {
  const { observation, canonOrderId, orderDate, windowDays } = input;
  const q = repositoryQueries(tx);
  const candidateFilters = [];
  if (canonOrderId) candidateFilters.push(isNotNull(purchase.orderId));
  if (observation.purchaseId) {
    candidateFilters.push(eq(purchase.id, observation.purchaseId));
  }
  if (orderDate) {
    candidateFilters.push(
      and(
        gte(purchase.date, shiftPlainDate(orderDate, -windowDays)),
        lte(purchase.date, shiftPlainDate(orderDate, windowDays)),
      ),
    );
  }

  const purchaseRows =
    candidateFilters.length > 0
      ? await q
          .select()
          .from(purchase)
          .where(
            and(
              notDeleted(purchase),
              eq(purchase.vendorId, observation.vendorId),
              or(...candidateFilters),
            ),
          )
      : [];

  const purchaseIds = purchaseRows.map((p) => p.id);
  const [allExpenses, allAllocs, distinctPurchaseIds] = await Promise.all([
    purchaseIds.length > 0
      ? q
          .select()
          .from(expense)
          .where(
            and(inArray(expense.purchaseId, purchaseIds), notDeleted(expense)),
          )
      : Promise.resolve([]),
    purchaseIds.length > 0
      ? q
          .select()
          .from(financialTransactionAllocation)
          .where(
            and(
              inArray(financialTransactionAllocation.purchaseId, purchaseIds),
              notDeleted(financialTransactionAllocation),
            ),
          )
      : Promise.resolve([]),
    loadDistinctPurchaseIds(tx, [
      `orderObservation:${observation.id}`,
      ...(observation.purchaseId ? [`purchase:${observation.purchaseId}`] : []),
    ]),
  ]);

  const memberEditedExpenseIds = await loadMemberEditedExpenseIds(
    tx,
    allExpenses.map((e) => e.id),
  );

  const vaIds = [
    ...new Set(
      purchaseRows
        .map((p) => p.vendorAccountId)
        .filter((id): id is EntityId<"vendorAccount"> => id !== null),
    ),
  ];
  const candidateVAs =
    vaIds.length > 0
      ? await q
          .select({
            id: vendorAccount.id,
            ledgerPartyId: vendorAccount.ledgerPartyId,
          })
          .from(vendorAccount)
          .where(
            and(inArray(vendorAccount.id, vaIds), notDeleted(vendorAccount)),
          )
      : [];
  const candidateVaParty = new Map(
    candidateVAs.map((va) => [va.id, va.ledgerPartyId]),
  );

  const expensesByPurchase = new Map<string, (typeof expense.$inferSelect)[]>();
  for (const exp of allExpenses) {
    if (!exp.purchaseId) continue;
    const list = expensesByPurchase.get(exp.purchaseId) ?? [];
    list.push(exp);
    expensesByPurchase.set(exp.purchaseId, list);
  }
  const allocsByPurchase = new Map<
    string,
    (typeof financialTransactionAllocation.$inferSelect)[]
  >();
  for (const alloc of allAllocs) {
    const list = allocsByPurchase.get(alloc.purchaseId) ?? [];
    list.push(alloc);
    allocsByPurchase.set(alloc.purchaseId, list);
  }
  const purchaseRowById = new Map<string, typeof purchase.$inferSelect>(
    purchaseRows.map((p) => [p.id, p]),
  );

  const matchCandidates: OrderPurchaseMatchCandidate[] = purchaseRows.map(
    (row) => {
      const pExpenses = expensesByPurchase.get(row.id) ?? [];
      const pAllocs = allocsByPurchase.get(row.id) ?? [];
      const replaceable = isReplaceableBankLumpPurchase(
        pExpenses,
        memberEditedExpenseIds,
      );
      const itemizedLines = pExpenses.filter(
        (e) =>
          e.lineBasis === "item_line" &&
          !e.future &&
          e.economicRole === "vendor",
      );
      const allItemizedPriced =
        itemizedLines.length > 0 && itemizedLines.every((e) => e.cost !== null);
      return {
        id: row.id,
        shortcode: row.shortcode,
        vendorId: row.vendorId,
        vendorAccountId: row.vendorAccountId,
        orderId: row.orderId,
        date: row.date,
        statedTotal: row.statedTotal,
        purchaserId:
          row.purchaserOverrideId ??
          (row.vendorAccountId
            ? (candidateVaParty.get(row.vendorAccountId) ?? null)
            : null),
        hasItemizedLines: itemizedLines.length > 0,
        isReplaceableLump: replaceable,
        lumpCostMinor: replaceable ? (pExpenses[0]?.cost ?? null) : null,
        itemizedTotalMinor: allItemizedPriced
          ? sumMinor(itemizedLines.map((e) => e.cost!))
          : null,
        settledMinor: sumMinor(pAllocs.map((a) => a.amountMinor)),
        allocationTransactionIds: pAllocs.map((a) => a.transactionId),
      };
    },
  );

  return {
    purchaseRowById,
    expensesByPurchase,
    allocsByPurchase,
    matchCandidates,
    distinctPurchaseIds,
  };
}

async function handleExistingOrderPurchase(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    existingRow: typeof purchase.$inferSelect;
    existingExpenses: readonly (typeof expense.$inferSelect)[];
    existingAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    isReplaceableLump: boolean;
    booking: ReturnType<typeof orderBookingInput>;
    candidate: NonNullable<
      (typeof sourceOrderObservation.$inferSelect)["extraction"]["candidate"]
    >;
    enrichment: PurchaseEnrichmentIncoming;
    orderDate: string | null;
    orderTotalMinor: bigint | null;
    purchaserId: LedgerPartyId | null;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    existingRow,
    existingExpenses,
    existingAllocs,
    isReplaceableLump,
    booking,
    candidate,
    enrichment,
    orderDate,
    orderTotalMinor,
    purchaserId,
    actor,
  } = input;

  if (isReplaceableLump) {
    return executeEnrichBankPurchase(tx, {
      observation,
      bankPurchaseRow: existingRow,
      bankExpenses: existingExpenses,
      bankAllocs: existingAllocs,
      booking,
      enrichment,
      orderDate,
      actor,
    });
  }

  await applyPurchaseEnrichment(tx, existingRow, enrichment, actor);
  await linkObservationToPurchase(tx, observation, existingRow.id);

  if (existingExpenses.length === 0 && booking.lines.length > 0) {
    const settledMinor = sumMinor(existingAllocs.map((a) => a.amountMinor));
    const conservation = checkLumpReplacementConservation({
      lumpCostMinor: null,
      settledAllocationsMinor: settledMinor,
      orderTotalMinor,
      newLineAmountsMinor: booking.lines.map((l) => l.amountMinor),
    });
    if (!conservation.ok) {
      return {
        kind: "conservation_mismatch",
        reason: conservation.reason,
        expectedMinor: conservation.expectedMinor,
        actualMinor: conservation.actualMinor,
        purchaseId: existingRow.id,
        observationId: observation.id,
      };
    }
    const createdExpenseIds = await insertItemizedOrderExpenses(tx, {
      purchaseId: existingRow.id,
      date: orderDate ?? existingRow.date,
      defaultTrade: existingRow.defaultTrade,
      booking,
      actor,
    });
    return {
      kind: "created_from_order",
      purchaseId: existingRow.id,
      purchaseShortcode: existingRow.shortcode,
      createdExpenseIds,
      matchedTransactionIds: [],
    };
  }

  // Existing Purchase already has live item_line Expenses: immutable accepted
  // history — never overwrite or insert a lump allocation Expense.
  const settledMinor = sumMinor(existingAllocs.map((a) => a.amountMinor));
  if (
    settledMinor !== 0n &&
    orderTotalMinor !== null &&
    settledMinor !== orderTotalMinor
  ) {
    const lineDecision = decideLineWrite(
      existingExpenses.map((e) => ({
        id: e.id,
        title: e.name,
        amount: e.cost === null ? null : minorToMoney(e.cost),
        lineKind: e.lineKind,
        productId: e.productId,
        tradeId: e.trade,
        projectId: e.projectId,
        costType: e.costType,
        sourceClaimed: e.lineBasis === "item_line",
        lineBasis: e.lineBasis,
        productQuantity: e.productQuantity,
      })),
      candidate.lines,
      booking.policy.valuation,
    );
    if (lineDecision.kind === "conflict") {
      return {
        kind: "conservation_mismatch",
        reason: "order_total_disagrees_with_settled_bank_charge",
        expectedMinor: settledMinor,
        actualMinor: orderTotalMinor,
        purchaseId: existingRow.id,
        observationId: observation.id,
      };
    }
  }

  if (existingAllocs.length === 0) {
    await tryAttachUnallocatedTransactionsForOrder(tx, {
      purchaseId: existingRow.id,
      vendorId: existingRow.vendorId,
      orderDate: orderDate ?? existingRow.date,
      orderTotalMinor: orderTotalMinor ?? existingRow.statedTotal,
      purchaserId,
      payments: candidate.payments,
      actor,
    });
  }

  return {
    kind: "noop",
    reason: "accepted_history_preserved",
    purchaseId: existingRow.id,
    purchaseShortcode: existingRow.shortcode,
  };
}

async function openAmbiguousOrderPurchaseQuestions(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    candidates: readonly OrderPurchaseMatchCandidate[];
    orderDate: string | null;
    purchaserId: LedgerPartyId | null;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const { observation, candidates, orderDate, purchaserId } = input;
  const [primary, ...rest] = candidates;
  if (primary) {
    for (const secondary of rest) {
      const pairKey = [primary.id, secondary.id].sort().join("|");
      await upsertNeedsYouQuestion(tx, {
        dedupeKey: `duplicate:purchase:${pairKey}`,
        kind: "duplicate_or_conflict",
        clusterKey: `purchase-duplicate:${observation.vendorId}:${orderDate ?? observation.id}`,
        prompt: "Are these two purchases the same order?",
        primaryEntity: "purchase",
        primaryEntityId: primary.id,
        primaryShortcode: primary.shortcode,
        secondaryEntity: "purchase",
        secondaryEntityId: secondary.id,
        secondaryShortcode: secondary.shortcode,
        memberPartyId: purchaserId,
        actions: [
          {
            id: `merge:${primary.id}:${secondary.id}`,
            label: `Same order — keep ${primary.shortcode}`,
            kind: "merge_same",
            payload: {
              keepPurchaseId: primary.id,
              mergePurchaseId: secondary.id,
              observationId: observation.id,
            },
          },
          {
            id: `distinct:${primary.id}:${secondary.id}`,
            label: `Different orders (${primary.shortcode} & ${secondary.shortcode})`,
            kind: "keep_distinct",
            payload: {
              primaryPurchaseId: primary.id,
              secondaryPurchaseId: secondary.id,
              observationId: observation.id,
            },
          },
        ],
      });
    }
  }
  return {
    kind: "ambiguous",
    observationId: observation.id,
    candidatePurchaseIds: candidates.map((c) => c.id),
  };
}

async function createNewPurchaseFromOrder(
  tx: Database,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    vendorName: string;
    vendorAccountId: EntityId<"vendorAccount"> | null;
    purchaserId: LedgerPartyId | null;
    canonOrderId: string | null;
    orderDate: string | null;
    orderTotalMinor: bigint | null;
    booking: ReturnType<typeof orderBookingInput>;
    candidate: NonNullable<
      (typeof sourceOrderObservation.$inferSelect)["extraction"]["candidate"]
    >;
    actor: ActorContext;
  },
): Promise<ReconcilePurchaseOrderResult> {
  const {
    observation,
    vendorName,
    vendorAccountId,
    purchaserId,
    canonOrderId,
    orderDate,
    orderTotalMinor,
    booking,
    candidate,
    actor,
  } = input;

  const displayLabel =
    candidate.lines.length === 1
      ? candidate.lines[0]!.title.slice(0, 200)
      : vendorName;
  const createdPurchase = await repositoryTransaction(tx, async (innerTx) =>
    insertPayloadWithIdentity(innerTx, purchase, "purchase", {
      shortcode: generateShortcode("purchase"),
      vendorId: observation.vendorId,
      vendorAccountId,
      purchaserOverrideId: purchaserId,
      orderId: canonOrderId,
      displayLabel,
      date: orderDate,
      statedTotal: orderTotalMinor,
      sourceCurrency: booking.sourceCurrency,
      sourceStatedTotalMinor: booking.sourceStatedTotalMinor,
      fxStatus: booking.sourceCurrency ? "estimated" : null,
      defaultTrade: "other",
      runId: observation.runId ?? null,
    }),
  );

  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: createdPurchase.id,
    action: "create",
    changes: computeChanges(
      {},
      {
        vendorId: createdPurchase.vendorId,
        vendorAccountId: createdPurchase.vendorAccountId,
        orderId: createdPurchase.orderId,
        date: createdPurchase.date,
        statedTotal: createdPurchase.statedTotal?.toString() ?? null,
        purchaserOverrideId: createdPurchase.purchaserOverrideId,
      },
      [
        "vendorId",
        "vendorAccountId",
        "orderId",
        "date",
        "statedTotal",
        "purchaserOverrideId",
      ],
    ),
  });

  const createdExpenseIds = await insertItemizedOrderExpenses(tx, {
    purchaseId: createdPurchase.id,
    date: orderDate,
    defaultTrade: createdPurchase.defaultTrade,
    booking,
    actor,
  });

  await linkObservationToPurchase(tx, observation, createdPurchase.id);

  const matchedTransactionIds = await tryAttachUnallocatedTransactionsForOrder(
    tx,
    {
      purchaseId: createdPurchase.id,
      vendorId: createdPurchase.vendorId,
      orderDate,
      orderTotalMinor,
      purchaserId,
      payments: candidate.payments,
      actor,
    },
  );

  return {
    kind: "created_from_order",
    purchaseId: createdPurchase.id,
    purchaseShortcode: createdPurchase.shortcode,
    createdExpenseIds,
    matchedTransactionIds,
  };
}

function validateOrderBooking(
  observationId: string,
  booking: ReturnType<typeof orderBookingInput>,
): ReconcilePurchaseOrderResult | null {
  if (booking.cancelled) return { kind: "noop", reason: "cancelled_order" };
  if (booking.policy.semanticPlan.writeBlockReason === "sum_mismatch") {
    const pricedSum = booking.lines.every((l) => l.amountMinor !== null)
      ? sumMinor(booking.lines.map((l) => l.amountMinor!))
      : null;
    return {
      kind: "conservation_mismatch",
      reason: "extracted_lines_sum_mismatch",
      observationId,
      expectedMinor: booking.totalMinor,
      actualMinor: pricedSum,
    };
  }
  if (booking.policy.skipsLineWrites && !booking.policy.writesLines) {
    return {
      kind: "noop",
      reason:
        booking.policy.semanticPlan.writeBlockReason ?? "unwritable_order",
    };
  }
  if (
    booking.policy.valuation === "USD" &&
    booking.lines.length > 0 &&
    booking.lines.every((l) => l.amountMinor !== null) &&
    booking.totalMinor !== null
  ) {
    const linesSum = sumMinor(booking.lines.map((l) => l.amountMinor!));
    if (linesSum !== booking.totalMinor) {
      return {
        kind: "conservation_mismatch",
        reason: "lines_sum_differs_from_order_total",
        observationId,
        expectedMinor: booking.totalMinor,
        actualMinor: linesSum,
      };
    }
  }
  return null;
}

async function reconcileOrderObservationTarget(
  tx: Database,
  observationId: string,
  actor: ActorContext,
  windowDays: number,
): Promise<ReconcilePurchaseOrderResult> {
  const q = repositoryQueries(tx);
  const [observation] = await q
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, observationId))
    .limit(1);

  if (!observation) return { kind: "noop", reason: "missing_observation" };

  const [vendorRow, linkedEmail, sourceClaim] = await Promise.all([
    q
      .select()
      .from(vendor)
      .where(and(eq(vendor.id, observation.vendorId), notDeleted(vendor)))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    observation.emailId
      ? q
          .select({ id: email.id, receivedAt: email.receivedAt })
          .from(email)
          .where(and(eq(email.id, observation.emailId), notDeleted(email)))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
    observation.sourceClaimId
      ? q
          .select()
          .from(importSourceClaim)
          .where(eq(importSourceClaim.id, observation.sourceClaimId))
          .limit(1)
          .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);

  if (!vendorRow) return { kind: "noop", reason: "missing_vendor" };

  const vaRow = sourceClaim?.vendorAccountId
    ? await q
        .select()
        .from(vendorAccount)
        .where(
          and(
            eq(vendorAccount.id, sourceClaim.vendorAccountId),
            notDeleted(vendorAccount),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null)
    : null;

  const booking = orderBookingInput(observation, {
    purchaseDate: null,
    receivedAt: linkedEmail?.receivedAt ?? null,
  });
  const candidate = observation.extraction.candidate;
  if (!candidate) return { kind: "noop", reason: "unreadable_extraction" };
  const bookingBlock = validateOrderBooking(observation.id, booking);
  if (bookingBlock) return bookingBlock;

  const canonOrderId = canonicalOrderId(candidate.orderId);
  const orderDate = booking.date;
  const orderTotalMinor = booking.totalMinor;
  const vendorAccountId = vaRow?.id ?? null;
  const purchaserId = vaRow?.ledgerPartyId ?? observation.ledgerPartyId ?? null;
  const enrichment: PurchaseEnrichmentIncoming = {
    authority: "order",
    orderId: canonOrderId,
    statedTotal: orderTotalMinor,
    vendorAccountId,
    date: orderDate,
    purchaserOverrideId: purchaserId,
    sourceCurrency: booking.sourceCurrency,
    sourceStatedTotalMinor: booking.sourceStatedTotalMinor,
  };

  const graph = await loadOrderCandidateGraph(tx, {
    observation,
    canonOrderId,
    orderDate,
    windowDays,
  });

  const match = matchOrderToExistingPurchases(
    {
      vendorId: observation.vendorId,
      canonicalOrderId: canonOrderId,
      date: orderDate,
      totalMinor: orderTotalMinor,
      purchaserId,
      linkedPurchaseId: observation.purchaseId,
      distinctPurchaseIds: graph.distinctPurchaseIds,
    },
    graph.matchCandidates,
    windowDays,
  );

  switch (match.kind) {
    case "merge_bank_into_itemized": {
      const survivorRow = graph.purchaseRowById.get(match.survivor.id)!;
      const bankDuplicateRow = graph.purchaseRowById.get(
        match.bankDuplicate.id,
      )!;
      return executeSouvlaDuplicateMerge(tx, {
        observation,
        survivorRow,
        bankDuplicateRow,
        bankDuplicateExpenses:
          graph.expensesByPurchase.get(bankDuplicateRow.id) ?? [],
        bankDuplicateAllocs:
          graph.allocsByPurchase.get(bankDuplicateRow.id) ?? [],
        survivorExpenses: graph.expensesByPurchase.get(survivorRow.id) ?? [],
        enrichment,
        actor,
      });
    }

    case "enrich_bank_purchase": {
      const bankPurchaseRow = graph.purchaseRowById.get(match.purchase.id)!;
      return executeEnrichBankPurchase(tx, {
        observation,
        bankPurchaseRow,
        bankExpenses: graph.expensesByPurchase.get(bankPurchaseRow.id) ?? [],
        bankAllocs: graph.allocsByPurchase.get(bankPurchaseRow.id) ?? [],
        booking,
        enrichment,
        orderDate,
        actor,
      });
    }

    case "existing_order": {
      const existingRow = graph.purchaseRowById.get(match.purchase.id)!;
      return handleExistingOrderPurchase(tx, {
        observation,
        existingRow,
        existingExpenses: graph.expensesByPurchase.get(existingRow.id) ?? [],
        existingAllocs: graph.allocsByPurchase.get(existingRow.id) ?? [],
        isReplaceableLump: match.purchase.isReplaceableLump,
        booking,
        candidate,
        enrichment,
        orderDate,
        orderTotalMinor,
        purchaserId,
        actor,
      });
    }

    case "ambiguous":
      return openAmbiguousOrderPurchaseQuestions(tx, {
        observation,
        candidates: match.candidates,
        orderDate,
        purchaserId,
      });

    case "create_new":
      return createNewPurchaseFromOrder(tx, {
        observation,
        vendorName: vendorRow.name,
        vendorAccountId,
        purchaserId,
        canonOrderId,
        orderDate,
        orderTotalMinor,
        booking,
        candidate,
        actor,
      });
  }
}

/**
 * Direct transactional replacement for `purchaseEvent`, `order-purchase-event`,
 * and `payment-match` reconcilers (ADR 0036).
 *
 * Serialized under `withMoneyLock`, enforces immutable accepted history
 * (never replays `ManualEntry` cutover baselines, never overwrites accepted
 * order fields with lower-authority values, never inserts a lump allocation
 * Expense onto an itemized Purchase), and converges bank feeds and order
 * receipts in any arrival order without double-counting `Expense.cost`.
 */
export async function reconcilePurchaseOrder(
  db: Database,
  target: ReconcilePurchaseOrderTarget,
  options?: ReconcilePurchaseOrderOptions,
): Promise<ReconcilePurchaseOrderResult> {
  const actor = options?.actor ?? systemActor();
  const windowDays = options?.windowDays ?? DEFAULT_MATCH_WINDOW_DAYS;
  return withMoneyLock(db, async (tx) => {
    if (target.kind === "transaction") {
      return reconcileBankTransactionTarget(
        tx,
        target.transactionId,
        actor,
        windowDays,
      );
    }
    return reconcileOrderObservationTarget(
      tx,
      target.observationId,
      actor,
      windowDays,
    );
  });
}

/**
 * Selects the surviving keeper for a member-confirmed Purchase pair merge
 * (preferring itemized `item_line` Purchases, then `orderId`, then `primary`)
 * and soft-deletes a matching un-edited bank-lump `allocation` Expense on the
 * loser so `mergePurchases` never double-counts spend or attaches a lump line
 * onto an itemized Purchase.
 */
export async function preparePurchasePairMerge(
  tx: Database,
  input: {
    primary: { id: PurchaseId; shortcode: string; orderId: string | null };
    secondary: { id: PurchaseId; shortcode: string; orderId: string | null };
    actor: ActorContext;
  },
): Promise<{
  keeper: { id: PurchaseId; shortcode: string; orderId: string | null };
  loser: { id: PurchaseId; shortcode: string; orderId: string | null };
}> {
  const q = repositoryQueries(tx);
  const liveExpenses = await q
    .select()
    .from(expense)
    .where(
      and(
        inArray(expense.purchaseId, [input.primary.id, input.secondary.id]),
        notDeleted(expense),
      ),
    );
  const primaryExpenses = liveExpenses.filter(
    (e) => e.purchaseId === input.primary.id,
  );
  const secondaryExpenses = liveExpenses.filter(
    (e) => e.purchaseId === input.secondary.id,
  );
  const primaryItemized = primaryExpenses.some(
    (e) => e.lineBasis === "item_line",
  );
  const secondaryItemized = secondaryExpenses.some(
    (e) => e.lineBasis === "item_line",
  );

  let keeper = input.primary;
  let loser = input.secondary;
  if (!primaryItemized && secondaryItemized) {
    keeper = input.secondary;
    loser = input.primary;
  } else if (
    primaryItemized === secondaryItemized &&
    !input.primary.orderId &&
    input.secondary.orderId
  ) {
    keeper = input.secondary;
    loser = input.primary;
  }

  const keeperExpenses =
    keeper.id === input.primary.id ? primaryExpenses : secondaryExpenses;
  const loserExpenses =
    loser.id === input.primary.id ? primaryExpenses : secondaryExpenses;

  const keeperIsItemized = keeperExpenses.some(
    (e) => e.lineBasis === "item_line",
  );
  if (keeperIsItemized && loserExpenses.length > 0) {
    const memberEditedIds = await loadMemberEditedExpenseIds(
      tx,
      loserExpenses.map((e) => e.id),
    );
    const loserIsLump = isReplaceableBankLumpPurchase(
      loserExpenses.map((e) => ({
        id: e.id,
        lineBasis: e.lineBasis,
        lineKind: e.lineKind,
        economicRole: e.economicRole,
        cost: e.cost,
        bookingTransactionCode: e.bookingTransactionCode,
        productId: e.productId,
        projectId: e.projectId,
      })),
      memberEditedIds,
    );
    if (loserIsLump) {
      const keeperTotal = sumMinor(
        keeperExpenses
          .filter(
            (e) => !e.future && e.economicRole === "vendor" && e.cost !== null,
          )
          .map((e) => e.cost!),
      );
      const loserTotal = sumMinor(
        loserExpenses.filter((e) => e.cost !== null).map((e) => e.cost!),
      );
      if (keeperTotal === loserTotal) {
        const now = new Date();
        const lumpIds = loserExpenses.map((e) => e.id);
        await q
          .update(expense)
          .set({ deletedAt: now, updatedAt: now })
          .where(inArray(expense.id, lumpIds));
        await softDeleteEntityRows(tx, "expense", lumpIds, now);
        await Promise.all(
          lumpIds.map((lumpId) =>
            logAuditEntry(tx, input.actor, {
              entityKind: "expense",
              entityId: lumpId,
              action: "update",
              changes: {
                deletedAt: { from: null, to: now.toISOString() },
              },
            }),
          ),
        );
      }
    }
  }

  return { keeper, loser };
}
