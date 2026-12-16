import { settledMoney } from "@cubby/schemas/money";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";

import { sameLineTitle } from "./import-lines";
import { normalizeOrderKey } from "./order-identity";

export function statementOrderReference(description: string | null) {
  const matches = [
    ...(description ?? "").matchAll(
      /\border\s*(?:number\s*|no\.\s*|id\s*)?[#:]+\s*([a-z0-9-]{8,100})(?![a-z0-9_-])/giu,
    ),
  ];
  const refs = new Set(
    matches
      .map((match) => normalizeOrderKey(match[1]!))
      .filter((value) => /\d/u.test(value)),
  );
  return refs.size === 1 ? [...refs][0]! : null;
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
  const tracking = shipment.trackingNumber?.trim().toUpperCase();
  const totalRead = settledMoney.safeParse(candidate.printedGrandTotal);
  if (!totalRead.success) return null;
  const amountMinor = moneyToMinor(totalRead.data);
  if (
    shipment.purpose !== "incoming" ||
    !tracking ||
    payment.tender !== "card" ||
    !payment.cardLastFour ||
    !payment.chargedAt ||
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
      chargedAt: new Date(payment.chargedAt),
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
