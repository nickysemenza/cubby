import {
  importSourceKind,
  type ExtractedOrderCandidate,
} from "@cubby/schemas/purchase-import";
import type { z } from "zod";

type OrderSourceDescriptor = {
  authorityTier:
    | "itemized_complete"
    | "itemized_lump_adjustment"
    | "aggregate_only";
  purchaserProofBasis:
    | "direct_mail"
    | "authenticated_aggregator_account"
    | "member_decision_only";
  shipmentTrust: { requiresEmbeddedLink: boolean; allowsRunCapture: boolean };
  paymentProcessorHint: string | null;
};

const memberSource = {
  authorityTier: "itemized_complete",
  purchaserProofBasis: "member_decision_only",
  shipmentTrust: { requiresEmbeddedLink: true, allowsRunCapture: false },
  paymentProcessorHint: null,
} as const;
const mailSource = {
  ...memberSource,
  purchaserProofBasis: "direct_mail",
  shipmentTrust: { requiresEmbeddedLink: true, allowsRunCapture: true },
} as const;

export const ORDER_SOURCE_DESCRIPTORS = {
  shop_order: {
    authorityTier: "itemized_lump_adjustment",
    purchaserProofBasis: "authenticated_aggregator_account",
    shipmentTrust: { requiresEmbeddedLink: false, allowsRunCapture: true },
    paymentProcessorHint: "shopify",
  },
  browser_order: memberSource,
  receipt_photo: memberSource,
  vendor_export: memberSource,
  mail_message: mailSource,
  mail_attachment: mailSource,
} as const satisfies Record<
  z.infer<typeof importSourceKind>,
  OrderSourceDescriptor
>;

const ranks = {
  aggregate_only: 0,
  itemized_lump_adjustment: 1,
  itemized_complete: 2,
} as const;

export function orderAuthorityRank(
  sourceKind: string,
  candidate: ExtractedOrderCandidate | null | undefined,
) {
  const tier =
    ORDER_SOURCE_DESCRIPTORS[importSourceKind.parse(sourceKind)].authorityTier;
  if (
    !candidate?.lines.some(
      (line) => line.lineKind === "principal" && line.amount !== null,
    )
  )
    return ranks.aggregate_only;
  const rank = ranks[tier];
  return candidate.lines.some((line) => line.lineKind === "other_adjustment")
    ? Math.min(rank, ranks.itemized_lump_adjustment)
    : rank;
}

type PrincipalRefinementLine = {
  lineKind: string;
  title: string;
  amountMinor: bigint | null;
  quantity?: number | null;
};

/**
 * Whether `refined` safely preserves every principal line of `coarser`:
 * identical normalized titles and quantities, with each coarser line's amount
 * either equal or upgrading safely from `null` (unpriced) to a known minor
 * amount. Conflicting known prices or known-to-null downgrades return `false`
 * so material disagreements stay in review.
 */
export function canRefineOrderPrincipals(
  coarser: readonly PrincipalRefinementLine[],
  refined: readonly PrincipalRefinementLine[],
): boolean {
  const coarserPrincipals = coarser.filter(
    (line) => line.lineKind === "principal",
  );
  const refinedPrincipals = refined.filter(
    (line) => line.lineKind === "principal",
  );
  if (coarserPrincipals.length !== refinedPrincipals.length) return false;

  const keyOf = (line: PrincipalRefinementLine) =>
    `${line.title.trim().toLowerCase()}\u0000${line.quantity ?? 1}`;

  const coarserByKey = new Map<string, (bigint | null)[]>();
  for (const line of coarserPrincipals) {
    const key = keyOf(line);
    const list = coarserByKey.get(key) ?? [];
    list.push(line.amountMinor);
    coarserByKey.set(key, list);
  }
  const refinedByKey = new Map<string, (bigint | null)[]>();
  for (const line of refinedPrincipals) {
    const key = keyOf(line);
    const list = refinedByKey.get(key) ?? [];
    list.push(line.amountMinor);
    refinedByKey.set(key, list);
  }
  if (coarserByKey.size !== refinedByKey.size) return false;

  for (const [key, coarserAmounts] of coarserByKey) {
    const refinedAmounts = refinedByKey.get(key);
    if (!refinedAmounts || refinedAmounts.length !== coarserAmounts.length)
      return false;
    const remaining = [...refinedAmounts];
    // Match known coarser prices first; only null coarser prices may bind to
    // newly-known refined prices.
    const knownCoarser = coarserAmounts.filter(
      (amount): amount is bigint => amount !== null,
    );
    const nullCoarserCount = coarserAmounts.length - knownCoarser.length;
    for (const amount of knownCoarser) {
      const idx = remaining.indexOf(amount);
      if (idx === -1) return false;
      remaining.splice(idx, 1);
    }
    if (remaining.length !== nullCoarserCount) return false;
    // Null coarser lines may stay null or upgrade to a known price (any
    // remaining value is allowed; known-to-null was already rejected above).
  }
  return true;
}
