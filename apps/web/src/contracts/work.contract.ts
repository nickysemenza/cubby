import {
  captureConvergenceInput,
  captureConvergenceOut,
  retailerPreviewInput,
  retailerPreviewOut,
  retailerShortlistInput,
  retailerShortlistOut,
} from "@cubby/schemas/retailer-capture";
import {
  capturedOrderInput,
  capturedOrderOut,
} from "@cubby/schemas/retailer-intake";

import { defineContract, query } from "~/contracts/define";

export const workContract = defineContract(
  "work",
  {
    capturedOrder: query({
      exposure: "view",
      readPolicy: "strong",
      input: capturedOrderInput,
      output: capturedOrderOut,
      cache: {
        tags: [
          ["purchase"],
          ["runOnly"],
          ["workQueue"],
          ["shipment"],
          ["financialTransaction"],
        ],
        profile: "live-status",
      },
    }),
    retailerShortlist: query({
      exposure: "capability",
      description:
        "Ranked unitemized purchases grouped by verified vendor account. Use lane laptop for actionable visits and exports, engineering for failed extraction, unassigned for unresolved ownership. Never infer ownership from a vendor alone. Review blockers and preview before capture.",
      input: retailerShortlistInput,
      output: retailerShortlistOut,
      cache: {
        tags: [["purchase"], ["vendor"], ["vendorAccount"], ["workQueue"]],
        profile: "live-status",
      },
    }),
    retailerPreview: query({
      exposure: "capability",
      description:
        "Set-based bulk preview for up to 100 retailer orders in one read: checks already-captured observations, existing Purchase and payment candidates, explicit unknown reasons, and deduplicated Product candidates across all supplied order lines before calling imports.ingest_retailer_capture.",
      input: retailerPreviewInput,
      output: retailerPreviewOut,
      cache: {
        tags: [["purchase"], ["vendor"], ["product"], ["workQueue"]],
        profile: "live-status",
      },
    }),
    captureConvergence: query({
      exposure: "capability",
      description:
        "Compact capture-to-settlement convergence receipt keyed by Run or capture externalKeys: returns captured, pending-reconcile, materialized, itemized, settled, cancelled-zero-net, and unresolved totals plus unresolvedExternalKeys in one readback (pass includeItems: true for per-order details).",
      input: captureConvergenceInput,
      output: captureConvergenceOut,
      readPolicy: "strong",
      cache: {
        tags: [
          ["purchase"],
          ["runOnly"],
          ["workQueue"],
          ["product"],
          ["expense"],
          ["financialTransaction"],
        ],
        profile: "live-status",
      },
    }),
  },
  { exposure: "capability", mcpToolGroup: "work" },
);
