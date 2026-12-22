import {
  ingestMessageInput,
  ingestMessageOut,
  messageIntakeRulesInput,
  messageIntakeRulesOut,
  retryMessageIntakeInput,
  retryMessageIntakeOut,
} from "@cubby/schemas/message-intake";
import {
  orderExportCommitInput,
  orderExportCommitOut,
  orderExportInput,
  orderExportPreviewOut,
  settlementNoticePreviewInput,
  settlementNoticePreviewOut,
} from "@cubby/schemas/order-export";
import {
  ingestRetailerCaptureInput,
  ingestRetailerCaptureOut,
} from "@cubby/schemas/retailer-capture";

import { defineContract, mutation, query } from "~/contracts/define";

export const importsContract = defineContract(
  "imports",
  {
    previewOrderExport: mutation({
      exposure: "view",
      note: "Member-only upload preview. The CSV may contain private retailer account details.",
      description:
        "Preview one page of an Amazon order history or eBay Seller Hub transaction CSV without writing records.",
      input: orderExportInput,
      output: orderExportPreviewOut,
    }),
    commitOrderExport: mutation({
      exposure: "view",
      note: "Member confirmation of a previewed retailer file page.",
      description:
        "Commit only selected rows from the current file preview. eBay report rows are retained as evidence.",
      input: orderExportCommitInput,
      output: orderExportCommitOut,
      invalidates: ["purchase", "runOnly", "expense", "product"],
    }),
    settlementNoticePreview: query({
      exposure: "view",
      readPolicy: "strong",
      note: "Member preview of the deterministic fields in a retained settlement Email.",
      description:
        "Read the payment, refund or payout evidence printed on a retained notice.",
      input: settlementNoticePreviewInput,
      output: settlementNoticePreviewOut,
    }),
    ingestRetailerCapture: mutation({
      exposure: "capability",
      description:
        "Durably ingest one or more normalized retailer order captures (`vendor_export`) as immutable SourceOrderObservation and PurchasePaymentEvidence facts, then settle each ready order. Each item returns its settlementStatus and Purchase. One order that cannot settle keeps the others and all evidence. Replay-safe on identical source/payload; a replay tries again to settle an order that is not on a Purchase yet.",
      input: ingestRetailerCaptureInput,
      output: ingestRetailerCaptureOut,
      invalidates: ["purchase", "runOnly", "expense", "product"],
    }),
    ingestMessage: mutation({
      native: {
        method: "ingestMessage",
        doc: "Forward one received text to Cubby; the server records what it recognizes and ignores the rest.",
      },
      exposure: "capability",
      description:
        "Route one forwarded text message (carrier delivery SMS, Toast receipt link) to its domain handler. Verification codes are dropped before anything is stored. A deterministic carrier text records Shipment evidence inline; a Toast receipt or a text needing a model reading is queued and returns `queued`. The same sender, household day and text are idempotent (`duplicate`). `dryRun` classifies and previews without writing anything.",
      input: ingestMessageInput,
      output: ingestMessageOut,
      openWorld: true,
      invalidates: ["shipment", "purchase", "meal", "vendor"],
    }),
    messageIntakeRules: query({
      native: { method: "messageIntakeRules" },
      exposure: "view",
      description:
        "Versioned positive cue patterns the phone caches to decide which texts to forward to message intake.",
      input: messageIntakeRulesInput,
      output: messageIntakeRulesOut,
    }),
    retryMessageIntake: mutation({
      exposure: "view",
      note: "System console retry of a failed message intake receipt; agents send messages through ingestMessage",
      description:
        "Re-queue one failed or unmatched message intake receipt from its retained text.",
      input: retryMessageIntakeInput,
      output: retryMessageIntakeOut,
      invalidates: ["shipment", "purchase", "meal", "vendor"],
    }),
  },
  { exposure: "capability", mcpToolGroup: "imports" },
);
