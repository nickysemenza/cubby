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
