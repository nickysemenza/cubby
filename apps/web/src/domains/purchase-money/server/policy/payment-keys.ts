import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { z } from "zod";

import { paymentAmountKey } from "~/domains/financial-transaction/server/policy/payment-amount-key";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import type { sourceOrderObservation } from "~/server/db/retained-tables";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

type IdentityCandidate = Partial<
  Pick<ExtractedOrderCandidate, "orderId" | "orderAliases">
>;
/** Printed identifiers are uppercased. The lowercase alias prefix reserves a separate namespace. */
export function orderIdentityTokens(
  candidate: IdentityCandidate | null | undefined,
) {
  const printed = normalizeOrderKey(candidate?.orderId ?? "");
  const aliases = (candidate?.orderAliases ?? [])
    .filter((alias) => alias.kind !== "invoice_number")
    .map((alias) => `alias:${alias.source}:${alias.kind}:${alias.value}`)
    .sort();
  return [...new Set([...(printed ? [printed] : []), ...aliases])];
}

export const orderEventKey = (
  row: Pick<
    typeof sourceOrderObservation.$inferSelect,
    | "ledgerPartyId"
    | "vendorId"
    | "orderKey"
    | "sourceKind"
    | "sourceExternalKey"
    | "sourceClaimId"
  > & {
    extraction: { candidate?: IdentityCandidate | null };
    orderScopeKey?: string | null;
    orderVendorId?: string;
  },
) => {
  const vendorId = row.orderVendorId ?? row.vendorId;
  if (row.orderScopeKey) return `order:vendor:${vendorId}:${row.orderScopeKey}`;
  const first = orderIdentityTokens(row.extraction.candidate)[0];
  if (first) return `order:vendor:${vendorId}:${first}`;
  return `order:source:${row.ledgerPartyId}:${row.orderKey}/source/${row.sourceKind}:${row.sourceExternalKey || row.sourceClaimId}`;
};

export const orderPaymentKeys = (
  row: Pick<
    typeof sourceOrderObservation.$inferSelect,
    | "ledgerPartyId"
    | "vendorId"
    | "orderKey"
    | "extraction"
    | "sourceKind"
    | "sourceExternalKey"
    | "sourceClaimId"
  > & { orderVendorId?: string; orderScopeKey?: string | null },
): string[] => {
  const candidate = row.extraction.candidate;
  if (!candidate) return [];
  const printed = candidate.orderId ? normalizeOrderKey(candidate.orderId) : "";
  const keys = [
    ...new Set([
      ...(printed
        ? [`payment:order:${row.orderVendorId ?? row.vendorId}:${printed}`]
        : []),
      ...(candidate.currency === "USD"
        ? candidate.payments.map((payment) =>
            paymentAmountKey(moneyToMinor(payment.amount)),
          )
        : []),
    ]),
  ];
  // A payment-free receipt still needs its explicit Purchase assignment routed.
  return keys.length ? keys : [`payment:source:${orderEventKey(row)}`];
};

/**
 * The stored `SourceOrderObservation.factKeys`: its order scope, its other
 * identity tokens and its payment keys, which order identity, alias and
 * decision reads look the observation up by.
 */
export const orderObservationFactKeys = (
  row: Parameters<typeof orderPaymentKeys>[0],
): string[] => [
  ...new Set([
    orderEventKey(row),
    ...orderIdentityTokens(row.extraction.candidate)
      .filter((token) => token !== row.orderScopeKey)
      .map((token) => `order-identity:${row.vendorId}:${token}`),
    ...orderPaymentKeys(row),
  ]),
];

/** Retained payment rows keep their original source claim and Purchase link;
 * appended observations carry their immutable direct observation link. */
type OrderOriginal = Pick<
  typeof sourceOrderObservation.$inferSelect,
  | "id"
  | "ledgerPartyId"
  | "vendorId"
  | "sourceKind"
  | "sourceExternalKey"
  | "sourceClaimId"
  | "purchaseId"
  | "orderKey"
  | "checksum"
  | "extraction"
  | "createdAt"
>;

/** An explicit review supersedes only the named accepted captures. */
export const reviewedOrderHead = z.object({
  observationId: z.string(),
  supersedes: z.array(z.string()),
});
export const orderSourceHeadField = (
  row: Pick<
    OrderOriginal,
    "sourceClaimId" | "sourceKind" | "sourceExternalKey"
  >,
) =>
  `source-head:${row.sourceClaimId ?? `${row.sourceKind}:${row.sourceExternalKey}`}`;

/** Binding choices do not retrieve a new original or create another payment fact. */
export function sameOrderOriginal(
  left: OrderOriginal,
  right: OrderOriginal,
): boolean {
  const source = left.sourceExternalKey || left.sourceClaimId;
  return (
    !!left.ledgerPartyId &&
    !!source &&
    left.ledgerPartyId === right.ledgerPartyId &&
    left.vendorId === right.vendorId &&
    left.sourceKind === right.sourceKind &&
    source === (right.sourceExternalKey || right.sourceClaimId) &&
    left.orderKey === right.orderKey &&
    left.checksum === right.checksum &&
    canonicalJson(jsonSnapshot.parse(left.extraction)) ===
      canonicalJson(jsonSnapshot.parse(right.extraction))
  );
}
