import { workContract } from "~/contracts/work.contract";
import { readRetailerShortlist } from "~/server/domains/work/repo/retailer-shortlist";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const workHandlers = implementOperationDomain(workContract, {
  retailerShortlist: (context, input) =>
    readRetailerShortlist(context.db, input),
});
