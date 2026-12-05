import { importsContract } from "~/contracts/imports.contract";
import { ingestRetailerCapture } from "~/server/domains/purchase-import/operations/ingest-retailer-capture";
import { createAppError } from "~/server/errors/app-error";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const importsHandlers = implementOperationDomain(importsContract, {
  ingestRetailerCapture: async (context, input) => {
    const member = await context.currentParty();
    if (!member) {
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Ingesting a retailer capture requires a household member.",
      );
    }
    return ingestRetailerCapture(
      context.db,
      context.actorContext,
      member.id,
      input,
    );
  },
});
