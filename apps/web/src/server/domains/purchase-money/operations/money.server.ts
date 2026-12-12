import { financialTransactionContract } from "~/contracts/finance.contract";
import { financialTransactionSourceOptions } from "~/server/domains/financial-transaction/repo/financial-transaction";
import { acceptFinancialTransferPair } from "~/server/domains/financial-transaction/repo/financial-transfer-accept";
import {
  bookFinancialTransaction,
  previewFinancialBooking,
  commitFinancialBooking,
} from "~/server/domains/purchase-money/repo/financial-booking";
import {
  commitFinancialBookingBatch,
  previewFinancialBookingBatch,
} from "~/server/domains/purchase-money/repo/financial-booking-batch";
import {
  previewFinancialBookingCorrection,
  commitFinancialBookingCorrection,
} from "~/server/domains/purchase-money/repo/financial-booking-correction";
import { convergeFinancialEvidence } from "~/server/domains/purchase-money/repo/financial-convergence";
import {
  commitFinancialAmountRevision,
  previewFinancialAmountRevision,
  undoFinancialAmountRevision,
} from "~/server/domains/purchase-money/repo/financial-revision";
import { applyFinancialSettlementAllocation } from "~/server/domains/purchase-money/repo/financial-settlement-allocation";
import { merchantVendorInferenceFor } from "~/server/domains/vendor/repo/merchant-vendor-inference";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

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
    sourceOptions: (context) => financialTransactionSourceOptions(context.db),
    vendorInference: (context, input) =>
      merchantVendorInferenceFor(context.db, input.merchant),
  },
);
