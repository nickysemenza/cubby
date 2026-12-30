import type { ActorContext } from "@cubby/schemas/context";

import { ingestMessage } from "~/domains/message-intake/server/operations/ingest-message";
import { retryMessageIntake } from "~/domains/message-intake/server/operations/process-message-job";
import { parseSettlementNotice } from "~/domains/message-intake/server/policy/settlement-notice";
import { messageIntakeRules } from "~/domains/message-intake/server/repo/safety-filter";
import { importsContract } from "~/domains/purchase-import/imports.contract";
import { readMailFinancialSource } from "~/domains/purchase-money/server/repo/mail-financial-event";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { mailJudgmentEvidence } from "../service/mail-source-judgment";
import { ingestAndSettleRetailerCaptures } from "./ingest-and-settle-captures";
import { commitOrderExport, previewOrderExport } from "./order-export-import";

function assertDirectMember(actor: ActorContext) {
  if (!isDirectMember(actor))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "This action requires a member session.",
    );
}

export const importsHandlers = implementOperationDomain(importsContract, {
  previewOrderExport: async (context, input) => {
    assertDirectMember(context.actorContext);
    const party = await context.currentParty();
    if (!party)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Previewing an export requires a household member.",
      );
    return previewOrderExport(
      context.db,
      { actor: context.actorContext, partyId: party.id },
      input,
    );
  },
  commitOrderExport: async (context, input) => {
    assertDirectMember(context.actorContext);
    const party = await context.currentParty();
    if (!party)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Committing an export requires a household member.",
      );
    return commitOrderExport(
      context.db,
      { actor: context.actorContext, partyId: party.id },
      input,
    );
  },
  settlementNoticePreview: async (context, input) => {
    assertDirectMember(context.actorContext);
    const emailId = await resolveOrThrow(context.db, "email", input.emailId);
    const source = await readMailFinancialSource(
      context.db,
      emailId,
      context.actorContext,
    );
    const notice =
      source && parseSettlementNotice(mailJudgmentEvidence(source.mail));
    if (!notice)
      return {
        status: "unsupported" as const,
        kind: null,
        reference: null,
        amounts: [],
        reason:
          "No supported settlement template was found on the retained original.",
      };
    const { status, kind, reference, amounts, reason } = notice;
    return { status, kind, reference, amounts, reason };
  },
  ingestRetailerCapture: async (context, input) => {
    const member = await context.currentParty();
    if (!member) {
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        "Ingesting a retailer capture requires a household member.",
      );
    }
    return ingestAndSettleRetailerCaptures(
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
