import { purchaseImportContract } from "~/domains/purchase-import/purchase-import.contract";
import {
  previewControlledMailMatches,
  startControlledMailImport,
} from "~/domains/purchase-import/server/operations/gmail/controlled-import";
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
  memberParty,
  promoteMemberMailDiscovery,
  setMailHistory,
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
import { reviewEmailEvidence } from "~/domains/purchase-import/server/repo/mail-decision-review";
import { settleReviewedMailRun } from "~/domains/purchase-import/server/repo/mail-run-settlement";
import {
  commitAcceptedSourceOrderReconciliation,
  readHistoricalReconciliation,
  prepareSourceOrderReconciliation,
} from "~/domains/purchase-import/server/repo/reconciliation";
import {
  previewMailTriage,
  reclassifyEmails,
  rerunEmailPreview,
} from "~/domains/purchase-import/server/service/gmail/reclassify";
import { sweepImportedProductCategories } from "~/domains/purchase-import/server/service/import-category-sweep";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { resolveVendorNames } from "~/domains/vendor/server/repo/vendor";
import { runAfterCommit } from "~/server/db/helpers/core";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { classifySessionMail } from "./gmail/session-classification";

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
    mailCoverage: (context, input) =>
      readMailCoverage(
        context.db,
        context.auth.userId,
        resolveVendorNames,
        input,
      ),
    mailMatchPreview: (context, input) =>
      previewControlledMailMatches(context.db, context.actorContext, input),
    controlledMailImport: async (context, input) => {
      requireMemberControl(context.actorContext);
      await memberParty(context);
      return startControlledMailImport(context.db, context.actorContext, input);
    },
    resumeControlledMailImport: (context, input) =>
      changeMailImport(context, { kind: "resume", ...input }),
    mailImport: (context, input) => mailImportStatusFor(context, input.member),
    setMailImport: (context, input) =>
      changeMailImport(context, { kind: "switch", ...input }),
    setHouseholdReceiptLookup: (context, input) =>
      changeHouseholdReceiptLookup(context, input),
    setMailHistory: (context, { enabled }) => setMailHistory(context, enabled),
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
  },
);
