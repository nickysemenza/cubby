import { workContract } from "~/contracts/work.contract";
import { readCaptureConvergenceReceipt } from "~/server/domains/purchase-import/operations/capture-convergence";
import { readCapturedOrder } from "~/server/domains/retailer-capture/operations/order-detail";
import { readRetailerShortlist } from "~/server/domains/work/repo/retailer-shortlist";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { readRetailerPreview } from "./retailer-preview";

export const workHandlers = implementOperationDomain(workContract, {
  capturedOrder: async (context, input) => {
    const party = await context.currentParty();
    return party
      ? readCapturedOrder(context.db, party.id, input.orderId)
      : null;
  },
  retailerShortlist: (context, input) =>
    readRetailerShortlist(context.db, input),
  retailerPreview: (context, input) => readRetailerPreview(context.db, input),
  captureConvergence: (context, input) =>
    readCaptureConvergenceReceipt(context.db, input),
});
