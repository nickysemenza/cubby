import { sha256Hex } from "@cubby/schemas/values/sha256";
import { z } from "zod";
import { mailMessageRef } from "./mailbox-research";
import {
  preparePurchaseImportInput,
  commitPurchaseImportInput,
  importExtractionOutcome,
  preparedProductResolution,
} from "./purchase-import";

const orderFields = preparePurchaseImportInput.shape.orders.element.shape;
const extractedMailSource = mailMessageRef.extend({
  kind: z.literal("mail"),
  checksum: orderFields.evidenceChecksum,
});
const extractedOrder = z.object({
  source: z.discriminatedUnion("kind", [
    extractedMailSource,
    orderFields.source.extend({ kind: z.literal("shop_order") }),
    orderFields.source.extend({ kind: z.literal("vendor_export") }),
    orderFields.source.extend({ kind: z.literal("receipt_photo") }),
  ]),
  vendorId: orderFields.vendorId,
  vendor: orderFields.vendor,
  targetPurchaseId: orderFields.targetPurchaseId,
  distinctFromPurchases: orderFields.distinctFromPurchases,
  defaultTrade: commitPurchaseImportInput.shape.defaultTrade,
  defaultProjectId: commitPurchaseImportInput.shape.defaultProjectId,
  defaultOutingId: commitPurchaseImportInput.shape.defaultOutingId,
  extraction: importExtractionOutcome,
  products: z
    .array(preparedProductResolution.nullable())
    .max(500)
    .describe(
      "One Product decision per extracted line, in order. Use null for non-principal lines; never guess an existing Product or use expense_only for goods.",
    ),
});

function validateOrder(
  value: z.output<typeof extractedOrder>,
  context: z.RefinementCtx,
) {
  const candidate = value.extraction.candidate;
  if (value.source.kind === "mail" && candidate && !candidate.sourceReferences)
    context.addIssue({
      code: "custom",
      path: ["extraction", "candidate", "sourceReferences"],
      message: "Supply literal excerpts from the retained Email.",
    });
  const lines = candidate?.lines ?? [];
  if (value.products.length !== lines.length)
    context.addIssue({
      code: "custom",
      path: ["products"],
      message: "Supply one Product decision (or null) per extracted line.",
    });
}

export const extractedOrderInput = extractedOrder.superRefine(validateOrder);

// These field names and order are part of the durable operation digest. Keep
// existing Email attempts replayable after the wire contract changes.
function extractionSourceDigestFields(
  source: z.output<typeof extractedOrderInput>["source"],
) {
  if (source.kind !== "mail") return { source };
  const { mailboxId, messageId, checksum } = source;
  return { mail: { mailboxId, messageId, checksum } };
}

export function extractionProposalIdentity(
  proposal: z.output<typeof extractedOrderInput>,
) {
  const facts = Object.fromEntries(
    Object.entries(proposal.extraction).filter(([field]) => field !== "detail"),
  );
  const { source, ...fields } = proposal;
  return sha256Hex(
    JSON.stringify({
      ...extractionSourceDigestFields(source),
      ...fields,
      extraction: facts,
    }),
  );
}
