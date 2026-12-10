import { importsContract } from "~/contracts/imports.contract";
import { ingestMessage } from "~/server/domains/message-intake/operations/ingest-message";
import { retryMessageIntake } from "~/server/domains/message-intake/operations/process-message-job";
import { messageIntakeRules } from "~/server/domains/message-intake/repo/safety-filter";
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
  ingestMessage: async (context, input) => {
    const member = await context.currentParty();
    if (!member) {
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Sending a message to Cubby requires a household member.",
      );
    }
    return ingestMessage(
      context.db,
      { userId: context.actorContext.userId, ledgerPartyId: member.id },
      input,
    );
  },
  messageIntakeRules: async () => messageIntakeRules(),
  retryMessageIntake: async (context, input) =>
    retryMessageIntake(context.db, input.receiptId),
});
