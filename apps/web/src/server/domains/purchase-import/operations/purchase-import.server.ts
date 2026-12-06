import { purchaseImportContract } from "~/contracts/purchase-import.contract";
import { runAfterCommit } from "~/server/db/helpers/core";
import { decideEmailPurchase } from "~/server/domains/email/repo/email-purchase-decision";
import {
  previewControlledMailMatches,
  startControlledMailImport,
} from "~/server/domains/purchase-import/operations/gmail/controlled-import";
import {
  commitPurchaseImport,
  preparePurchaseImport,
  purchaseImportOperationStatus,
} from "~/server/domains/purchase-import/operations/import-orders";
import {
  advanceMemberMailBackfill,
  changeMailImport,
  mailImportStatusFor,
  memberParty,
  promoteMemberMailDiscovery,
  setMailHistory,
  startMemberMailDiscovery,
} from "~/server/domains/purchase-import/operations/mail-import-control";
import {
  readMail,
  readMailImportOutcomes,
  resolveMail,
  searchMail,
} from "~/server/domains/purchase-import/operations/mail-tool";
import { startEmailImport } from "~/server/domains/purchase-import/repo/email-actions";
import { listEmailDecisions } from "~/server/domains/purchase-import/repo/email-decisions";
import { readMailCoverage } from "~/server/domains/purchase-import/repo/gmail/mail-coverage";
import { correctEmailRelevance } from "~/server/domains/purchase-import/repo/gmail/relevance-correction";
import { reviewEmailEvidence } from "~/server/domains/purchase-import/repo/mail-decision-review";
import {
  commitAcceptedSourceOrderReconciliation,
  readHistoricalReconciliation,
  prepareSourceOrderReconciliation,
} from "~/server/domains/purchase-import/repo/reconciliation";
import {
  previewMailTriage,
  reclassifyEmails,
  rerunEmailPreview,
} from "~/server/domains/purchase-import/service/gmail/reclassify";
import { sweepImportedProductCategories } from "~/server/domains/purchase-import/service/import-category-sweep";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { resolveVendorNames } from "~/server/domains/vendor/repo/vendor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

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
      const { reviewImportEvidence } =
        await import("~/server/domains/purchase-import/repo/findings");
      try {
        return await reviewImportEvidence(
          context.db,
          input,
          context.actorContext,
        );
      } finally {
        await runAfterCommit(context.db, async (db) => {
          const { settleReviewedMailRun } =
            await import("~/server/domains/purchase-import/repo/mail-run-settlement");
          await settleReviewedMailRun(db, input.id, actor.userId);
        });
      }
    },
    emailImport: (context, input) =>
      startEmailImport(context.db, input, context.actorContext),
    emailPurchaseDecide: (context, input) =>
      decideEmailPurchase(context.db, input, context.actorContext),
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
    emailDecisions: (context, input) => listEmailDecisions(context.db, input),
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
      (
        await import("~/server/domains/purchase-import/repo/gmail/session-classification-read")
      ).mailClassificationQueue(context.db, context.actorContext, input),
    classifyMail: async (context, input) =>
      (await import("./gmail/session-classification")).classifySessionMail(
        context.db,
        context.actorContext,
        input,
      ),
    mailRead: (context, input) =>
      readMail(context.db, input, context.actorContext),
    mailTriagePreview: (context, input) =>
      previewMailTriage(context.db, input, context.actorContext),
    mailSearch: (context, input) =>
      searchMail(context.db, input, context.actorContext),
    mailResolve: (context, input) =>
      resolveMail(context.db, input, context.actorContext),
    mailCoverage: (context) =>
      readMailCoverage(context.db, context.auth.userId, resolveVendorNames),
    mailMatchPreview: (context, input) =>
      previewControlledMailMatches(context.db, context.actorContext, input),
    controlledMailImport: async (context, input) => {
      requireMemberControl(context.actorContext);
      await memberParty(context);
      return startControlledMailImport(context.db, context.actorContext, input);
    },
    resumeControlledMailImport: (context, input) =>
      changeMailImport(context, { kind: "resume", ...input }),
    mailImport: (context) => mailImportStatusFor(context),
    setMailImport: (context, input) =>
      changeMailImport(context, { kind: "switch", ...input }),
    setMailHistory: (context, { enabled }) => setMailHistory(context, enabled),
    discoverMail: (context, input) =>
      startMemberMailDiscovery(context, input.mailboxId, { broad: false }),
    advanceMailBackfill: (context, input) =>
      advanceMemberMailBackfill(context, input.mailboxId, input.maxQueries),
    crawlMailHistory: (context, input) =>
      startMemberMailDiscovery(context, input.mailboxId, { broad: true }),
    promoteMailDiscovery: (context, input) =>
      promoteMemberMailDiscovery(context, input.runId),
  },
);
