import { undoVendorSenderQuestionAnswer } from "~/domains/needs-you/server/repo/answer-needs-you";
import { purchaseImportContract } from "~/domains/purchase-import/purchase-import.contract";
import {
  commitPurchaseImport,
  preparePurchaseImport,
  purchaseImportOperationStatus,
} from "~/domains/purchase-import/server/operations/import-orders";
import {
  advanceMemberMailBackfill,
  changeHouseholdReceiptLookup,
  changeMailImport,
  mailImportStatusFor,
  mailSourcePauseReview,
  previewMemberControlledMailMatches,
  promoteMemberMailDiscovery,
  setMailHistory,
  startMemberControlledMailImport,
  startMemberMailDiscovery,
} from "~/domains/purchase-import/server/operations/mail-import-control";
import {
  readMail,
  readMailImportOutcomes,
  resolveMail,
  searchMail,
} from "~/domains/purchase-import/server/operations/mail-tool";
import {
  answerEmailPurchase,
  startEmailImport,
} from "~/domains/purchase-import/server/repo/email-actions";
import { listEmailDecisions } from "~/domains/purchase-import/server/repo/email-decisions";
import { reviewImportEvidence } from "~/domains/purchase-import/server/repo/findings";
import { readMailCoverage } from "~/domains/purchase-import/server/repo/gmail/mail-coverage";
import { correctEmailRelevance } from "~/domains/purchase-import/server/repo/gmail/relevance-correction";
import { mailClassificationQueue } from "~/domains/purchase-import/server/repo/gmail/session-classification-read";
import { readVendorMailSearch } from "~/domains/purchase-import/server/repo/gmail/vendor-mail-search";
import { reviewEmailEvidence } from "~/domains/purchase-import/server/repo/mail-decision-review";
import { settleReviewedMailRun } from "~/domains/purchase-import/server/repo/mail-run-settlement";
import {
  commitAcceptedSourceOrderReconciliation,
  readHistoricalReconciliation,
  prepareSourceOrderReconciliation,
} from "~/domains/purchase-import/server/repo/reconciliation";
import { undoSenderAttribution } from "~/domains/purchase-import/server/repo/sender-attribution";
import {
  previewMailTriage,
  reclassifyEmails,
  rerunEmailPreview,
} from "~/domains/purchase-import/server/service/gmail/reclassify";
import { sweepImportedProductCategories } from "~/domains/purchase-import/server/service/import-category-sweep";
import { resolveVendorNames } from "~/domains/vendor/server/repo/vendor";
import {
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { publishBackgroundTasks } from "~/server/workflows/background-tasks/publish";

import { classifySessionMail } from "./gmail/session-classification";

/** Members run each other's mailboxes; a Run, an agent or the system does not. */
const controlsOtherMailboxes = async (
  context: Pick<AuthenticatedRequestContext, "actorContext" | "currentParty">,
) =>
  isDirectMember(context.actorContext) &&
  (await context.currentParty()) !== null;

export const purchaseImportHandlers = implementOperationDomain(
  purchaseImportContract,
  {
    correctEmailRelevance: (context, input) =>
      correctEmailRelevance(context.db, input, context.actorContext),
    commitAcceptedReconciliation: (context, input) =>
      commitAcceptedSourceOrderReconciliation(
        context.db,
        input,
        context.actorContext,
      ),
    reviewImportEvidence: async (context, input) => {
      const actor = context.actorContext;
      if (actor.runId)
        throw new Error(
          "Reviewing import evidence requires a household member.",
        );
      try {
        return await reviewImportEvidence(
          context.db,
          input,
          context.actorContext,
        );
      } finally {
        await runAfterCommit(context.db, async (db) => {
          await settleReviewedMailRun(db, input.id, actor.userId);
        });
      }
    },
    emailImport: (context, input) =>
      startEmailImport(context.db, input, context.actorContext),
    emailPurchaseDecide: (context, input) =>
      answerEmailPurchase(context.db, input, context.actorContext),
    emailReclassify: (context, input) =>
      reclassifyEmails(context.db, input, context.actorContext),
    emailPreviewRerun: (context, input) =>
      rerunEmailPreview(context.db, input, context.actorContext),
    historicalReconciliation: (context, input) =>
      readHistoricalReconciliation(context.db, input.id, context.actorContext),
    prepareReconciliation: (context, input) =>
      prepareSourceOrderReconciliation(context.db, input, context.actorContext),
    prepare: (context, input) =>
      preparePurchaseImport(context.db, input, context.actorContext),
    commit: (context, input) =>
      commitPurchaseImport(context.db, input, context.actorContext, undefined, {
        onProductsCreated: (productIds, runId) =>
          sweepImportedProductCategories(context, productIds, runId),
      }),
    operationStatus: (context, input) =>
      purchaseImportOperationStatus(context.db, input, context.actorContext),
    emailDecisions: (context, input) =>
      listEmailDecisions(context.db, input, context.actorContext),
    reviewEmailEvidence: (context, input) =>
      reviewEmailEvidence(context.db, context, input),
    mailImportOutcomes: async (context, input) => {
      const result = await readMailImportOutcomes(
        context.db,
        input,
        context.actorContext,
      );
      return {
        ...result,
        items: result.items.map(({ suggestionId, ...item }) => ({
          ...item,
          id: suggestionId,
        })),
      };
    },
    mailClassificationQueue: async (context, input) =>
      mailClassificationQueue(context.db, context.actorContext, input),
    classifyMail: async (context, input) =>
      classifySessionMail(context.db, context.actorContext, input),
    mailRead: (context, input) =>
      readMail(context.db, input, context.actorContext),
    mailTriagePreview: (context, input) =>
      previewMailTriage(context.db, input, context.actorContext),
    mailSearch: (context, input) =>
      searchMail(context.db, input, context.actorContext),
    mailResolve: (context, input) =>
      resolveMail(context.db, input, context.actorContext),
    mailCoverage: async (context, input) =>
      readMailCoverage(
        context.db,
        context.auth.userId,
        resolveVendorNames,
        input,
        { canControlOtherMembers: await controlsOtherMailboxes(context) },
      ),
    vendorMailSearch: async (context, { vendorId }) =>
      readVendorMailSearch(
        context.db,
        await resolveOrThrow(context.db, "vendor", vendorId),
        {
          userId: context.auth.userId,
          canControlOtherMembers: await controlsOtherMailboxes(context),
        },
      ),
    mailMatchPreview: (context, input) =>
      previewMemberControlledMailMatches(context, input),
    controlledMailImport: (context, input) =>
      startMemberControlledMailImport(context, input),
    mailImport: (context, input) => mailImportStatusFor(context, input.member),
    mailSourcePauseReview,
    setMailImport: (context, input) => changeMailImport(context, input),
    setHouseholdReceiptLookup: (context, input) =>
      changeHouseholdReceiptLookup(context, input),
    setMailHistory: (context, input) => setMailHistory(context, input),
    discoverMail: (context, input) =>
      startMemberMailDiscovery(context, input.mailboxId, {
        broad: false,
        member: input.member,
      }),
    advanceMailBackfill: (context, input) =>
      advanceMemberMailBackfill(
        context,
        input.mailboxId,
        input.maxQueries,
        input.member,
      ),
    crawlMailHistory: (context, input) =>
      startMemberMailDiscovery(context, input.mailboxId, { broad: true }),
    promoteMailDiscovery: (context, input) =>
      promoteMemberMailDiscovery(context, input.runId),
    undoSenderAttribution: async (context, input) => {
      const party = isDirectMember(context.actorContext)
        ? await context.currentParty()
        : null;
      if (!party) {
        throw createAppError(
          "HOUSEHOLD_MEMBER_REQUIRED",
          "A household member must undo a sender attribution.",
        );
      }
      if ("questionId" in input) {
        const undone = await undoVendorSenderQuestionAnswer(
          context.db,
          context.actorContext,
          { questionId: input.questionId, memberPartyId: party.id },
        );
        return {
          operationId: undone.operationId,
          sender: undone.sender,
          restoredVendorIds: undone.restoredVendorShortcodes,
          replayed: undone.replayed,
        };
      }
      const undone = await withTransactionDatabase(context.db, async (db) => {
        const result = await undoSenderAttribution(
          db,
          "operationId" in input
            ? {
                operationId: input.operationId,
                sender: input.sender,
                auditEntryKeys: input.auditEntryKeys,
              }
            : {
                sender: input.sender,
                auditEntryKeys: input.auditEntryKeys,
              },
          context.actorContext,
        );
        if (!result.replayed) {
          await publishBackgroundTasks(db, [
            {
              kind: "maintenance.purchase-discovery",
              wake: "repair",
              requestedAt: new Date().toISOString(),
            },
          ]);
        }
        return result;
      });
      return {
        operationId: undone.operationId,
        sender: undone.sender,
        restoredVendorIds: undone.restoredVendorShortcodes,
        replayed: undone.replayed,
      };
    },
  },
);
