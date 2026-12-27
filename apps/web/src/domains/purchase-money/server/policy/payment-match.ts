import type { ShortcodeFor } from "@cubby/schemas/identifiers";
import type { PaymentTender } from "@cubby/schemas/purchase-import";

import {
  withinPostingDateWindow,
  withinPostingInstantWindow,
} from "~/domains/financial-transaction/server/policy/settlement-window";
export type PaymentMatchRead = {
  amountMinor: bigint;
  chargedAt: Date | null;
  cardLastFour: string | null;
  tender: PaymentTender;
};
export type ChargeMatchRead = {
  id: string;
  amountMinor: bigint;
  occurredAt: Date;
  cardLastFours: readonly string[];
  storedValue: boolean;
};
export function matchesPaymentCharge(
  payment: PaymentMatchRead,
  charge: ChargeMatchRead,
) {
  return (
    charge.amountMinor === payment.amountMinor &&
    (payment.tender === "stored_value"
      ? charge.storedValue
      : payment.tender === "card"
        ? !charge.storedValue
        : true) &&
    (payment.cardLastFour === null ||
      charge.cardLastFours.includes(payment.cardLastFour)) &&
    (payment.chargedAt === null ||
      withinPostingInstantWindow(charge.occurredAt, payment.chargedAt))
  );
}

/**
 * How a stored payment's Vendor relates to a bank charge's merchant.
 * `unmatched`: the charge names no Vendor and its statement text does not
 * name the payment's. `unknown`: the charge carries no merchant text at all.
 */
export type PaymentEvidenceMerchant =
  | "same"
  | "different"
  | "unmatched"
  | "unknown";

export function paymentEvidenceMerchant(read: {
  chargeVendorId: string | null;
  evidenceVendorId: string | null;
  chargeHasMerchantText: boolean;
  merchantNamesMatch: boolean;
}): PaymentEvidenceMerchant {
  if (read.chargeVendorId && read.evidenceVendorId)
    return read.chargeVendorId === read.evidenceVendorId ? "same" : "different";
  if (read.merchantNamesMatch) return "same";
  return read.chargeHasMerchantText ? "unmatched" : "unknown";
}

/** A stored `PurchasePaymentEvidence` row read against one bank charge. */
export type PaymentEvidenceMatchRead = PaymentMatchRead & {
  /** The order's own date (`orderedAt`, else its Purchase date) when the payment prints no instant. */
  fallbackDate: Date | null;
  merchant: PaymentEvidenceMerchant;
};

/**
 * Stored evidence settles a charge only inside the posting window of its own
 * date, falling back to its order's date. Evidence with no date at all needs
 * both the card and the Vendor to agree; amount alone never matches. Evidence
 * naming another Vendor never matches.
 */
export function matchesPaymentEvidenceCharge(
  payment: PaymentEvidenceMatchRead,
  charge: ChargeMatchRead,
) {
  if (payment.merchant === "different") return false;
  if (payment.merchant === "unmatched" && payment.cardLastFour === null)
    return false;
  const chargedAt = payment.chargedAt ?? payment.fallbackDate;
  if (
    chargedAt === null &&
    (payment.cardLastFour === null || payment.merchant !== "same")
  )
    return false;
  return matchesPaymentCharge({ ...payment, chargedAt }, charge);
}

/**
 * Where matched stored evidence points. Only an observation no Purchase holds
 * may be reconciled for a bank charge, and only when its Vendor names that
 * charge; a linked observation's Purchase is a candidate instead.
 */
export function paymentEvidenceTarget(row: {
  paymentPurchaseId: string | null;
  observationId: string | null;
  observationPurchaseId: string | null;
  merchant: PaymentEvidenceMerchant;
}) {
  const purchaseId = row.paymentPurchaseId ?? row.observationPurchaseId;
  return {
    purchaseId,
    unlinkedObservationId:
      purchaseId === null && row.merchant === "same" ? row.observationId : null,
  };
}

/** Reads: the whole retained payment set and eligible charge candidate set; missing candidates reject the entire match. Input order is retained. */
export function completePaymentMatches(
  payments: readonly PaymentMatchRead[],
  candidates: readonly ChargeMatchRead[],
) {
  const chargesByAmount = new Map<bigint, ChargeMatchRead[]>();
  for (const charge of new Map(
    candidates.map((row) => [row.id, row]),
  ).values()) {
    const group = chargesByAmount.get(charge.amountMinor);
    if (group) group.push(charge);
    else chargesByAmount.set(charge.amountMinor, [charge]);
  }
  const eligible = payments.map((payment) =>
    (chargesByAmount.get(payment.amountMinor) ?? [])
      .filter((charge) => matchesPaymentCharge(payment, charge))
      .map((charge) => charge.id),
  );
  // Split tickets print one identical leg per traveller and post one
  // identical charge each; which leg names which charge changes nothing.
  const assigned = uniquePaymentAssignment(
    eligible,
    payments.map(
      (payment) =>
        `${payment.amountMinor}|${payment.chargedAt?.getTime() ?? ""}|${payment.cardLastFour ?? ""}|${payment.tender}`,
    ),
  );
  if (typeof assigned === "string") return null;

  return payments.map((payment, paymentIndex) => ({
    transactionId: assigned.get(paymentIndex)!,
    paymentIndex,
    amountMinor: payment.amountMinor,
  }));
}

/**
 * Find one complete assignment and reject any interchangeable assignment.
 * Rows sharing an `interchangeable` key are indistinguishable: permuting
 * their choices among themselves is the same assignment, not an ambiguity.
 */
export function uniquePaymentAssignment<Choice extends string | number>(
  eligible: readonly (readonly Choice[])[],
  interchangeable?: readonly string[],
): Map<number, Choice> | "incomplete" | "ambiguous" {
  const assigned = strictAssignment(eligible);
  if (assigned !== "ambiguous" || !interchangeable) return assigned;
  const complete = completeAssignment(eligible);
  if (!complete) return "incomplete";
  // A different assignment exists only when some class can give up a
  // choice it holds and still complete.
  for (const [index, choice] of complete) {
    const group = interchangeable[index];
    const pruned = eligible.map((choices, row) =>
      interchangeable[row] === group
        ? choices.filter((other) => other !== choice)
        : choices,
    );
    if (completeAssignment(pruned)) return "ambiguous";
  }
  return complete;
}

function strictAssignment<Choice extends string | number>(
  eligible: readonly (readonly Choice[])[],
) {
  const owners = new Map<Choice, number>();
  const assigned = new Map<number, Choice>();

  // Find an augmenting path. A charge already used by another payment can be
  // taken if that payment can move along the path to a free charge.
  const augment = (root: number, excluded?: Choice) => {
    const queue = [root];
    const visited = new Set(queue);
    const previous = new Map<Choice, number>();
    for (const payment of queue) {
      for (const charge of eligible[payment]!) {
        if (previous.has(charge) || (payment === root && charge === excluded))
          continue;
        previous.set(charge, payment);
        const owner = owners.get(charge);
        if (owner === undefined || owner === root) {
          // With the root's edge excluded, only test for an alternative.
          if (excluded !== undefined) return true;
          let next: Choice | undefined = charge;
          while (next !== undefined) {
            const index = previous.get(next)!;
            const displaced = assigned.get(index);
            assigned.set(index, next);
            owners.set(next, index);
            next = displaced;
          }
          return true;
        }
        if (!visited.has(owner)) {
          visited.add(owner);
          queue.push(owner);
        }
      }
    }
    return false;
  };

  for (const index of eligible.keys()) if (!augment(index)) return "incomplete";
  // Every different complete assignment omits some matched edge. Removing
  // that edge frees its charge and leaves only its payment to augment.
  for (const [index, charge] of assigned)
    if (augment(index, charge)) return "ambiguous";

  return assigned;
}

/** Assign each row a distinct eligible choice, allowing multiple solutions. */
export function completeAssignment<Choice extends string | number>(
  eligible: readonly (readonly Choice[])[],
) {
  const owners = new Map<Choice, number>();
  const assigned = new Map<number, Choice>();
  const visit = (row: number, seen: Set<Choice>): boolean => {
    for (const choice of eligible[row]!) {
      if (seen.has(choice)) continue;
      seen.add(choice);
      const owner = owners.get(choice);
      if (owner === undefined || visit(owner, seen)) {
        owners.set(choice, row);
        assigned.set(row, choice);
        return true;
      }
    }
    return false;
  };
  for (const row of eligible.keys()) if (!visit(row, new Set())) return null;
  return assigned;
}

/** What a corrected Order proof still needs from current evidence. */
const ORDER_PROOF_DEPENDENCIES = {
  source:
    "a current USD Order revision printing its vendor order reference and total",
  orderRef:
    "one live Purchase, on the destination alone, retaining the vendor order reference",
  posting: "a posted bank charge as the destination event",
  amount: "a bank charge equal to the printed Order total",
  date: "a bank charge within the posting window of the Order",
  owner: "the bank charge on the purchaser's own account",
  merchant: "a bank charge merchant that is not another Vendor",
  exclusive:
    "no other Order, bank charge or allocation that could pair at this amount",
  decision: "no decision naming another payment or Purchase for the Order",
} as const;
export type OrderProofDependency = keyof typeof ORDER_PROOF_DEPENDENCIES;

/** Current rows about one Order observation and the event its proof moves to. */
export type OrderProofRead = {
  /** No later revision or reviewed head replaces the observation. */
  head: boolean;
  /** The printed vendor order reference, normalized. */
  orderRef: string | null;
  totalMinor: bigint | null;
  usd: boolean;
  refund: boolean;
  /** `YYYY-MM-DD`. */
  orderedOn: string | null;
  vendorId: string;
  /** The source's member, or the member its Vendor Account names. */
  purchaser: string | null;
  /** Live Purchases at the Vendor retaining that reference, by shortcode. */
  matchingPurchases: readonly string[];
  /** The independently selected bank charge. */
  posting: {
    amountMinor: bigint;
    posted: boolean;
    /** `YYYY-MM-DD`. */
    date: string | null;
    /** The member whose own or solely held card the charge is on. */
    purchaser: string | null;
    /** Live Vendors named by the statement merchant. */
    merchantVendors: readonly string[];
    allocatedElsewhere: boolean;
    /** Other charges and Orders at this amount inside the posting window. */
    rivalPostings: number;
    rivalOrders: number;
  } | null;
  overridden: boolean;
};

/**
 * An Order observation belongs to a destination event when sources other
 * than the accepted binding and the stored allocation agree: the vendor's
 * order reference retained on one Purchase there, and the bank's own posting
 * of the printed total on the purchaser's account. Empty when proven.
 */
export function orderProofGaps(
  read: OrderProofRead,
  purchase: ShortcodeFor<"purchase">,
): OrderProofDependency[] {
  const gaps = new Set<OrderProofDependency>();
  const { posting } = read;
  if (
    !read.head ||
    !read.orderRef ||
    !read.usd ||
    read.refund ||
    read.totalMinor === null ||
    read.totalMinor <= 0n
  )
    gaps.add("source");
  if (
    read.matchingPurchases.length !== 1 ||
    read.matchingPurchases[0] !== purchase
  )
    gaps.add("orderRef");
  if (read.overridden) gaps.add("decision");
  if (!posting?.posted) return [...gaps.add("posting")];
  if (posting.amountMinor !== read.totalMinor) gaps.add("amount");
  if (
    !posting.date ||
    !read.orderedOn ||
    !withinPostingDateWindow(posting.date, read.orderedOn)
  )
    gaps.add("date");
  if (!read.purchaser || posting.purchaser !== read.purchaser)
    gaps.add("owner");
  if (posting.merchantVendors.some((vendor) => vendor !== read.vendorId))
    gaps.add("merchant");
  if (
    posting.allocatedElsewhere ||
    posting.rivalPostings ||
    posting.rivalOrders
  )
    gaps.add("exclusive");
  return [...gaps];
}
