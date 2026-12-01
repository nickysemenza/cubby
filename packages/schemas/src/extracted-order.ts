import { sha256Hex } from "@cubby/shared/sha256";
import { z } from "zod";
import { mailMessageRef } from "./mailbox-research";
import {
  preparePurchaseImportInput,
  commitPurchaseImportInput,
  importExtractionAgentInput,
  preparedProductResolution,
} from "./purchase-import";

const orderFields = preparePurchaseImportInput.shape.orders.element.shape;
export const extractedOrderInput = z
  .object({
    mail: mailMessageRef.extend({ checksum: orderFields.evidenceChecksum }),
    vendorId: orderFields.vendorId,
    vendor: orderFields.vendor,
    targetPurchaseId: orderFields.targetPurchaseId,
    distinctFromPurchases: orderFields.distinctFromPurchases,
    defaultTrade: commitPurchaseImportInput.shape.defaultTrade,
    defaultProjectId: commitPurchaseImportInput.shape.defaultProjectId,
    extraction: importExtractionAgentInput,
    products: z
      .array(preparedProductResolution.nullable())
      .max(500)
      .describe(
        "One Product decision per extracted line, in order. Use null for non-principal lines; never guess an existing Product or use expense_only for goods.",
      ),
  })
  .superRefine((value, context) => {
    const candidate = value.extraction.candidate;
    const lines = candidate?.lines ?? [];
    if (value.products.length !== lines.length)
      context.addIssue({
        code: "custom",
        path: ["products"],
        message: "Supply one Product decision (or null) per extracted line.",
      });
  });

export function extractionProposalIdentity(
  proposal: z.output<typeof extractedOrderInput>,
) {
  const facts = Object.fromEntries(
    Object.entries(proposal.extraction).filter(([field]) => field !== "detail"),
  );
  return sha256Hex(JSON.stringify({ ...proposal, extraction: facts }));
}
