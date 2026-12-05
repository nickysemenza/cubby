import {
  ingestRetailerCaptureInput,
  ingestRetailerCaptureOut,
} from "@cubby/schemas/retailer-capture";

import { defineContract, mutation } from "~/contracts/define";

export const importsContract = defineContract(
  "imports",
  {
    ingestRetailerCapture: mutation({
      exposure: "capability",
      description:
        "Durably ingest one or more normalized retailer order captures (`vendor_export`) as immutable SourceOrderObservation and PurchasePaymentEvidence facts, and enqueue their purchaseEvent scopes for asynchronous kernel convergence. Replay-safe on identical source/payload; does not block on inline settlement.",
      input: ingestRetailerCaptureInput,
      output: ingestRetailerCaptureOut,
      invalidates: ["purchase", "runOnly"],
    }),
  },
  { exposure: "capability", mcpToolGroup: "imports" },
);
