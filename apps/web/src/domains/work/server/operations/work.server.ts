import { readCaptureConvergenceReceipt } from "~/domains/purchase-import/server/operations/capture-convergence";
import { releaseMemberHeldReceipt } from "~/domains/retailer-capture/server/operations/held-receipt-release";
import { readRetailerShortlist } from "~/domains/work/server/repo/retailer-shortlist";
import { workContract } from "~/domains/work/work.contract";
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
