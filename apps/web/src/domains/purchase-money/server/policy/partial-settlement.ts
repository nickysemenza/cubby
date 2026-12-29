import { settledMoney } from "@cubby/schemas/money";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";

import { sameLineTitle } from "./import-lines";
import { normalizeOrderKey } from "./order-identity";

function statementOrderReferences(description: string | null) {
  const matches = [
    ...(description ?? "").matchAll(
      /\border\s*(?:number\s*|no\.\s*|id\s*)?[#:]+\s*([a-z0-9-]{8,100})(?![a-z0-9_-])/giu,
    ),
  ];
  return [
    ...new Set(
      matches
        .map((match) => normalizeOrderKey(match[1]!))
        .filter((value) => /\d/u.test(value)),
    ),
  ];
}

export function statementOrderReference(description: string | null) {
  const refs = statementOrderReferences(description);
  return refs.length === 1 ? refs[0]! : null;
}

/** Whose order these bank texts name. Another order's only when a labelled
 * number is whole and differs: a cut-off or longer one may still be this one. */
export function orderOnStatement(
  texts: readonly (string | null)[],
  orderId: string,
) {
  const own = normalizeOrderKey(orderId);
  const references = texts.map(statementOrderReferences);
  const labelled = references.flatMap((refs) =>
    refs.length === 1 ? refs : [],
  );
  if (labelled.includes(own)) return "this";
  return references.every((refs) => refs.length <= 1) &&
    labelled.length > 0 &&
    labelled.every((key) => !key.includes(own) && !own.includes(key))
    ? "another"
    : null;
}

/**
 * Proved shipment invoice date from `vendor_shipped` observations with an
 * explicitly stated event date (`timeBasis === "stated_event"`) when all
 * stated ship days agree. Rejects `estimate`, `notification_received`, absent
 * `timeBasis`, or contradictory dates. Offset-bearing instants are normalized
 * to UTC calendar days to stay identical with SQL date casts.
 */
export function shipmentInvoiceDate(
  candidate: Pick<ExtractedOrderCandidate, "shipments">,
): Date | null {
  const shipments = candidate.shipments ?? [];
  if (shipments.length === 0) return null;
  const anchors: { day: string; instant: Date }[] = [];
  for (const shipment of shipments) {
    for (const obs of shipment.observations ?? []) {
      if (obs.kind !== "vendor_shipped" || obs.timeBasis !== "stated_event")
        continue;
      if (obs.time.kind === "instant") {
        const instant = new Date(obs.time.value);
        if (!Number.isNaN(instant.getTime())) {
          anchors.push({ day: instant.toISOString().slice(0, 10), instant });
        }
      } else if (obs.time.kind === "date") {
        const instant = new Date(`${obs.time.value}T12:00:00.000Z`);
        if (!Number.isNaN(instant.getTime())) {
          anchors.push({ day: obs.time.value, instant });
        }
      }
    }
  }
  if (anchors.length === 0) return null;
  const days = new Set(anchors.map((a) => a.day));
  if (days.size !== 1) return null;
  return anchors[0]!.instant;
}

/**
 * Anchors the narrow payment-proof posting window (`POSTING_WINDOW_DAYS`) to
 * an independently proved `chargedAt` or (for single-payment shipment-backed
 * candidates without explicit `chargedAt`) a stated shipment invoice date,
 * falling back to the order date otherwise.
 */
export function paymentProofAnchor(
  payment: { chargedAt?: string | Date | null },
  candidate:
    | (Pick<ExtractedOrderCandidate, "shipments" | "sourceEvent"> & {
        payments?: readonly unknown[];
      })
    | null,
  fallbackOrderDate: string | null,
): { date: Date; proved: boolean } | null {
  if (payment.chargedAt != null) {
    const instant =
      payment.chargedAt instanceof Date
        ? payment.chargedAt
        : new Date(payment.chargedAt);
    if (!Number.isNaN(instant.getTime())) {
      return { date: instant, proved: true };
    }
  }
  if (
    candidate &&
    (candidate.payments === undefined || candidate.payments.length <= 1)
  ) {
    const shippedAt = shipmentInvoiceDate(candidate);
    if (shippedAt) return { date: shippedAt, proved: true };
  }
  if (fallbackOrderDate) {
    const fallback = new Date(`${fallbackOrderDate}T12:00:00.000Z`);
    if (!Number.isNaN(fallback.getTime())) {
      return { date: fallback, proved: false };
    }
  }
  return null;
}

/** A single priced shipment invoice with its own printed card payment. */
export function shipmentCharge(candidate: ExtractedOrderCandidate) {
  if (
    candidate.sourceEvent !== "shipped" ||
    candidate.currency !== "USD" ||
    !candidate.orderId ||
    candidate.shipments?.length !== 1 ||
    candidate.payments.length !== 1
  )
    return null;

  const shipment = candidate.shipments[0]!;
  const payment = candidate.payments[0]!;
  // oxlint-disable-next-line cubby/no-ad-hoc-order-key -- settlement proofs already stored this spelling
  const tracking = shipment.trackingNumber?.trim().toUpperCase();
  const totalRead = settledMoney.safeParse(candidate.printedGrandTotal);
  if (!totalRead.success) return null;
  const amountMinor = moneyToMinor(totalRead.data);
  const chargedAt = payment.chargedAt
    ? new Date(payment.chargedAt)
    : shipmentInvoiceDate(candidate);
  if (
    shipment.purpose !== "incoming" ||
    !tracking ||
    payment.tender !== "card" ||
    !payment.cardLastFour ||
    !chargedAt ||
    Number.isNaN(chargedAt.getTime()) ||
    amountMinor <= 0n ||
    !settledMoney.safeParse(payment.amount).success ||
    moneyToMinor(payment.amount) !== amountMinor ||
    !candidate.lines.some(
      (line) => line.lineKind === "principal" && (line.amount ?? 0) > 0,
    )
  )
    return null;

  let total = 0n;
  for (const line of candidate.lines) {
    const priced = settledMoney.safeParse(line.amount);
    if (!priced.success || line.lineKind === "unclassified") return null;
    total += moneyToMinor(priced.data);
  }
  if (total !== amountMinor) return null;

  return {
    tracking,
    orderRef: normalizeOrderKey(candidate.orderId),
    payment: {
      amountMinor,
      chargedAt,
      cardLastFour: payment.cardLastFour,
      tender: payment.tender,
    },
  };
}

type BookedLine = {
  name: string;
  cost: bigint | null;
  lineKind: string;
};

/** Each printed line must name one current ledger line, including adjustments. */
export function uniqueShipmentLines<Line extends BookedLine>(
  billed: ExtractedOrderCandidate["lines"],
  booked: readonly Line[],
) {
  const used = new Set<Line>();
  for (const line of billed) {
    const priced = settledMoney.safeParse(line.amount);
    if (!priced.success) return null;
    const amount = moneyToMinor(priced.data);
    const matches = booked.filter(
      (row) =>
        row.cost === amount &&
        row.lineKind === line.lineKind &&
        sameLineTitle(row.name, line.title),
    );
    if (matches.length !== 1 || used.has(matches[0]!)) return null;
    used.add(matches[0]!);
  }
  return [...used];
}
