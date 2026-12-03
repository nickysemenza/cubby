import {
  financialTransactionContract,
  ledgerPartyContract,
} from "~/contracts/finance.contract";
import {
  bookFinancialTransaction,
  previewFinancialBooking,
  commitFinancialBooking,
} from "~/server/domains/financial-transaction/repo/financial-booking";
import {
  previewFinancialBookingCorrection,
  commitFinancialBookingCorrection,
} from "~/server/domains/financial-transaction/repo/financial-booking-correction";
import { convergeFinancialEvidence } from "~/server/domains/financial-transaction/repo/financial-convergence";
import { applyFinancialSettlementAllocation } from "~/server/domains/financial-transaction/repo/financial-settlement-allocation";
import { financialTransactionSourceOptions } from "~/server/domains/financial-transaction/repo/financial-transaction";
import { acceptFinancialTransferPair } from "~/server/domains/financial-transaction/repo/financial-transfer-accept";
import {
  listMemberLogins,
  setMemberLoginParty,
} from "~/server/domains/ledger-party/repo/member-login";
import { merchantVendorInferenceFor } from "~/server/domains/vendor/repo/merchant-vendor-inference";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const ledgerPartyHandlers = implementOperationDomain(
  ledgerPartyContract,
  {
    memberLogins: (context) => listMemberLogins(context.db),
    setMemberLogin: async (context, input) => {
      await setMemberLoginParty(
        context.db,
        input.userId,
        input.ledgerParty,
        context.actorContext,
      );
      return listMemberLogins(context.db);
    },
  },
);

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
    sourceOptions: (context) => financialTransactionSourceOptions(context.db),
    vendorInference: (context, input) =>
      merchantVendorInferenceFor(context.db, input.merchant),
  },
);
