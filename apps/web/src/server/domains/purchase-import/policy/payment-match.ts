import type { PaymentTender } from "@cubby/schemas/purchase-import";

import {
  withinPostingDateWindow,
  withinPostingInstantWindow,
} from "~/server/domains/financial-transaction/policy/settlement-window";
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

/** Reads: the whole retained payment set and eligible charge candidate set; missing candidates reject the entire match. Input order is retained. */
export function completePaymentMatches(
  payments: readonly PaymentMatchRead[],
  candidates: readonly ChargeMatchRead[],
) {
  const unused = new Map(candidates.map((row) => [row.id, row]));
  const allocations: {
    transactionId: string;
    paymentIndex: number;
    amountMinor: bigint;
  }[] = [];
  for (const [paymentIndex, payment] of payments.entries()) {
    const matches = [...unused.values()].filter((charge) =>
      matchesPaymentCharge(payment, charge),
    );
    const [match] = matches;
    if (matches.length !== 1 || !match) return null;
    unused.delete(match.id);
    allocations.push({
      transactionId: match.id,
      paymentIndex,
      amountMinor: payment.amountMinor,
    });
  }
  return allocations;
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
  /** Live Purchases at the Vendor retaining that reference, by owning event. */
  refEvents: readonly string[];
  /** The destination event's own bank charge. */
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
  destination: string,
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
    read.refEvents.length !== 1 ||
    read.refEvents.some((event) => event !== destination)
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
