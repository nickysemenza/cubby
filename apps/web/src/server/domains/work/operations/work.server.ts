import { workContract } from "~/contracts/work.contract";
import { readCaptureConvergenceReceipt } from "~/server/domains/purchase-import/operations/capture-convergence";
import { releaseMemberHeldReceipt } from "~/server/domains/retailer-capture/operations/held-receipt-release";
import { readRetailerShortlist } from "~/server/domains/work/repo/retailer-shortlist";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { readRetailerPreview } from "./retailer-preview";

export const workHandlers = implementOperationDomain(workContract, {
  retailerShortlist: (context, input) =>
    readRetailerShortlist(context.db, input),
  retailerPreview: (context, input) => readRetailerPreview(context.db, input),
  captureConvergence: (context, input) =>
    readCaptureConvergenceReceipt(context.db, input),
  releaseHeldReceipt: (context, input) =>
    releaseMemberHeldReceipt(context, input.observationId),
});
