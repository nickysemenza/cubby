import { recomputeRecipesForPriceAffectedProducts } from "~/domains/expense/server/repo/price-affected-recipes";
import { financialTransactionContract } from "~/domains/finance/finance.contract";
import {
  financialTransactionSourceOptions,
  readPurchasePaymentState,
} from "~/domains/financial-transaction/server/repo/financial-transaction";
import { acceptFinancialTransferPair } from "~/domains/financial-transaction/server/repo/financial-transfer-accept";
import { readLiveDuplicateFold } from "~/domains/purchase-money/server/repo/duplicate-fold";
import {
  bookFinancialTransaction,
  previewFinancialBooking,
  commitFinancialBooking,
} from "~/domains/purchase-money/server/repo/financial-booking";
import {
  commitFinancialBookingBatch,
  previewFinancialBookingBatch,
} from "~/domains/purchase-money/server/repo/financial-booking-batch";
import {
  previewFinancialBookingCorrection,
  commitFinancialBookingCorrection,
} from "~/domains/purchase-money/server/repo/financial-booking-correction";
import { convergeFinancialEvidence } from "~/domains/purchase-money/server/repo/financial-convergence";
import {
  commitFinancialAmountRevision,
  previewFinancialAmountRevision,
  undoFinancialAmountRevision,
} from "~/domains/purchase-money/server/repo/financial-revision";
import { applyFinancialSettlementAllocation } from "~/domains/purchase-money/server/repo/financial-settlement-allocation";
import { undoExpenseSplit } from "~/domains/purchase-money/server/repo/split-undo";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import { createAppError } from "~/server/errors/app-error";
import { isDirectMember } from "~/server/lib/member-actor";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  runCommitDuplicateFold,
  runPreviewPurchaseSeparation,
} from "./purchase-separation";

/**
 * A charge's member commands: booking, correction, settlement and evidence
 * convergence belong to Purchase money; the bank ledger supplies its reads.
 */
export const financialTransactionHandlers = implementOperationDomain(
  financialTransactionContract,
  {
    allocateSettlement: (context, input) =>
      applyFinancialSettlementAllocation(
        context.db,
        input,
        context.actorContext,
      ),
    acceptTransferPair: (context, input) =>
      acceptFinancialTransferPair(context.db, input, context.actorContext),
    converge: (context, input) =>
      convergeFinancialEvidence(context.db, input, context.actorContext),
    bookTransaction: (context, input) =>
      bookFinancialTransaction(context.db, input, context.actorContext),
    previewBookingCorrection: (context, input) =>
      previewFinancialBookingCorrection(context.db, input),
    commitBookingCorrection: (context, input) =>
      commitFinancialBookingCorrection(context.db, input, context.actorContext),
    previewBooking: (context, input) =>
      previewFinancialBooking(context.db, input),
    commitBooking: (context, input) =>
      commitFinancialBooking(context.db, input, context.actorContext),
    previewBookTransactions: (context, input) =>
      previewFinancialBookingBatch(context.db, input),
    bookTransactions: (context, input) =>
      commitFinancialBookingBatch(context.db, input, context.actorContext),
    previewAmountRevision: (context, input) =>
      previewFinancialAmountRevision(context.db, input),
    reviseAmount: (context, input) =>
      commitFinancialAmountRevision(context.db, input, context.actorContext),
    undoAmountRevision: (context, input) =>
      undoFinancialAmountRevision(context.db, input, context.actorContext),
    duplicateFoldReceipt: async (context, { purchaseId }) => {
      if (
        !isDirectMember(context.actorContext) ||
        !(await context.currentParty())
      )
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Read a charge fold receipt from a member session linked to a member ledger party.",
        );
      return {
        reconcileId: await readLiveDuplicateFold(context.db, purchaseId, {
          requireUnique: true,
        }),
      };
    },
    previewPurchaseSeparation: (context, input) =>
      runPreviewPurchaseSeparation(context.db, input, context.actorContext),
    undoDuplicateFold: (context, input) =>
      runCommitDuplicateFold(context.db, input, context.actorContext),
    undoSplit: async (context, input) => {
      const { priceAffectedProductIds, ...result } = await undoExpenseSplit(
        context.db,
        input,
        context.actorContext,
      );
      if (priceAffectedProductIds.length > 0)
        await recomputeRecipesForPriceAffectedProducts(
          context.db,
          context.services.recipeCosting,
          priceAffectedProductIds,
          "purchase.split",
        );
      return result;
    },
    sourceOptions: (context) => financialTransactionSourceOptions(context.db),
    vendorInference: (context, input) =>
      merchantVendorInferenceFor(context.db, input.merchant),
    purchasePaymentState: (context, input) =>
      readPurchasePaymentState(context.db, input.purchaseId),
  },
);
