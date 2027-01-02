import {
  CASH_FLOW_BASELINE_MONTHS,
  CASH_FLOW_HORIZON_MONTHS,
  CASH_FLOW_IRREGULAR_BELOW_ACTIVE_MONTHS,
  cashFlowProjectionInput,
  cashFlowProjectionOut,
} from "@cubby/schemas/cash-flow";
import {
  AMOUNT_REVISION_TIP_CEILING_PERCENT,
  FINANCIAL_BOOKING_BATCH_LIMIT,
  duplicateFoldReceipt,
  duplicateFoldReceiptInput,
  duplicateFoldUndoInput,
  duplicateFoldUndoResult,
  expenseSplitUndoInput,
  expenseSplitUndoResult,
  financialAmountRevisionInput,
  financialAmountRevisionPreview,
  financialAmountRevisionResult,
  financialAmountRevisionUndoInput,
  financialAmountRevisionUndoResult,
  financialBookingBatchInput,
  financialBookingBatchPreview,
  financialBookingBatchPreviewInput,
  financialBookingBatchResult,
  financialBookingInput,
  financialBookingPreview,
  financialBookingResult,
  financialBookingCorrectionInput,
  financialBookingCorrectionPreview,
  financialBookingCorrectionResult,
  financialConvergenceInput,
  financialConvergenceResult,
  financialSettlementAllocationInput,
  purchaseSeparationPreview,
  purchaseSeparationPreviewInput,
} from "@cubby/schemas/financial-booking";
import {
  financialTransactionSourceOptionsOut,
  merchantVendorInference,
  merchantVendorInferenceInput,
  purchasePaymentStateInput,
  purchasePaymentStateOut,
} from "@cubby/schemas/financial-transaction";
import {
  acceptFinancialTransferPairInput,
  acceptFinancialTransferPairOut,
} from "@cubby/schemas/household-contribution";
import { ledgerPartyShortcode, userId } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

const memberLogins = z.object({
  users: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.email(),
      image: z.string().nullable(),
      ledgerParty: z
        .object({ shortcode: ledgerPartyShortcode, name: z.string() })
        .nullable(),
    }),
  ),
  parties: z.array(
    z.object({
      shortcode: ledgerPartyShortcode,
      name: z.string(),
      userId: z.string().nullable(),
    }),
  ),
});

export const ledgerPartyContract = defineContract(
  "ledgerParty",
  {
    /** Every signed-in login and the member ledger party it represents. */
    memberLogins: query({
      exposure: "view",
      input: z.null(),
      output: memberLogins,
      native: true,
    }),
    /** Links (or unlinks) one login to a member ledger party. */
    setMemberLogin: mutation({
      input: z.object({
        userId,
        ledgerParty: ledgerPartyShortcode.nullable(),
      }),
      output: memberLogins,
      invalidates: ["memberLogins"],
    }),
  },
  { exposure: "internal" },
);

export const cashFlowContract = defineContract(
  "cashFlow",
  {
    /** Forward monthly projection over Expenses and project estimates (MCP `finance_read`). */
    projection: query({
      description: `Forward monthly cash flow over horizonMonths (${CASH_FLOW_HORIZON_MONTHS.join(", ")}), computed on read and never stored. Baseline: per root Spending Category, the mean (trailing total ÷ ${CASH_FLOW_BASELINE_MONTHS}) of the ${CASH_FLOW_BASELINE_MONTHS} complete household months of landed spend with no project or on the standing Household project, carried flat; categories with spend in fewer than ${CASH_FLOW_IRREGULAR_BELOW_ACTIVE_MONTHS} of the ${CASH_FLOW_BASELINE_MONTHS} months are Irregular, grouped as one row or separate. Envelopes: remaining = max(0, estimate − subtree net spend, which already includes committed rows and nets credits) for in_progress projects (not_started with includeNotStarted, planning only with an estimate). A counted parent's estimate includes its sub-projects unless one is marked extra, which gets its own envelope; a parent that is not counted hides nothing beneath it. Each project's spend draws down one envelope. Envelopes are spread evenly to a future end date; otherwise unscheduled. Upper estimates are reported beside the plan, never added to it. Committed future Expenses land in their month, overdue ones in the current month, never also in an envelope. Scenarios are what-if inflows/outflows; inflows exist only as scenarios.`,
      input: cashFlowProjectionInput,
      output: cashFlowProjectionOut,
      // Scenarios are an array of objects; keep them out of a bounded URL.
      cache: { tags: [["expense"], ["project"], ["spendingCategory"]] },
    }),
  },
  { exposure: "capability", mcpToolGroup: "finance" },
);

export const financialTransactionContract = defineContract(
  "financialTransaction",
  {
    allocateSettlement: mutation({
      description:
        "Save explicitly reviewed Purchase settlement allocations only while the exact prior graph remains current. Read all current allocations first and preserve unrelated edges; stale proposals are refused without mutation. Model ranking alone does not authorize an allocation. A charge whose account belongs to another member than the order's vendor account, or is not among the accounts the order's payment evidence or payment-account links name, is refused unless `acknowledgeConflicts.note` explains why; that note becomes the Purchase's confirmed data exception on the conflict check.",
      command: { label: "Allocate settlement", confirmation: null },
      input: financialSettlementAllocationInput,
      output: financialSettlementAllocationInput.omit({
        priorAllocations: true,
      }),
      invalidates: ["financialTransaction", "purchase", "expense"],
    }),
    acceptTransferPair: mutation({
      description:
        "Pair two existing legs directly. Pass the positive (outflow) and negative (inflow) FTX- legs. In one transaction it creates a Ledger Transfer from the outflow account's owner to the inflow account's owner for the absolute amount, dated the earlier leg, and links both legs as its evidence. A same-owner pair is recorded as an internal move. Refuses as data (canProceed false with the reason naming the record) unless the signs are opposite, the amounts equal, the accounts differ, both accounts have an owner, and neither leg already evidences a transfer; a refusal writes nothing.",
      command: { label: "Accept transfer pair", confirmation: null },
      input: acceptFinancialTransferPairInput,
      output: acceptFinancialTransferPairOut,
      invalidates: ["financialTransaction", "ledgerTransfer"],
    }),
    converge: mutation({
      description:
        "Automatically book a posted genuine purchase payment only when current server evidence establishes identity, account authority, exact money and unchanged accepted facts. Optionally provide a retained Email for checksum-fenced financial event extraction; transfers, card repayments, refunds, reimbursements and incoming payments are never turned into new purchases. A sole candidate or model ranking grants no write authority. Returns review_required without spending writes when evidence is incomplete or ambiguous.",
      input: financialConvergenceInput,
      output: financialConvergenceResult,
      invalidates: ["financialTransaction", "purchase", "expense", "email"],
    }),
    bookTransaction: mutation({
      description:
        'Book one posted Financial Transaction into spending through the reviewed booking checks (the same preview/commit as the web review, in one call; replays an identical booking). Name `purchaseId` to book into an existing Purchase, or `vendorId` to book into a new lump Purchase dated the transaction day. Incoming credits (income) book only as `economicRole: "reimbursement"`, as a negative reimbursement Expense; a reimbursement naming neither resolves the Vendor its merchant names exactly (name or alias) and refuses an unknown merchant. Links the transaction to the Purchase; never creates a Vendor. Transfers and card repayments are refused.',
      command: { label: "Book transaction", confirmation: null },
      input: financialBookingInput,
      output: financialBookingResult,
      invalidates: ["financialTransaction", "purchase", "expense"],
    }),
    previewBookingCorrection: query({
      description:
        "Preview a correction to existing Financial Transaction booking data. It is read-only and returns the proposed changes and blockers; commit only the reviewed correction.",
      input: financialBookingCorrectionInput,
      output: financialBookingCorrectionPreview,
      cache: {
        tags: [
          ["financialTransaction"],
          ["purchase"],
          ["expense"],
          ["ledgerTransfer"],
        ],
      },
    }),
    commitBookingCorrection: mutation({
      description:
        "Apply a reviewed Financial Transaction booking correction using the expected state returned by preview_booking_correction. Re-read the affected transactions if the expected state no longer matches.",
      command: { label: "Commit booking correction", confirmation: null },
      input: financialBookingCorrectionPreview,
      output: financialBookingCorrectionResult,
      invalidates: [
        "financialTransaction",
        "purchase",
        "expense",
        "ledgerTransfer",
      ],
    }),
    previewBooking: query({
      description:
        "Preview booking for the selected transaction evidence without writing. Review candidate account, date, and amount assignments before calling commit_booking.",
      input: financialBookingInput,
      output: financialBookingPreview,
      cache: { tags: [["financialTransaction"], ["purchase"], ["expense"]] },
    }),
    commitBooking: mutation({
      description:
        "Book the reviewed transaction evidence using the expected state from preview_booking. It writes Financial Transaction records; re-read them after a stale-state refusal.",
      command: { label: "Commit booking", confirmation: null },
      input: financialBookingPreview,
      output: financialBookingResult,
      invalidates: ["financialTransaction", "purchase", "expense"],
    }),
    previewBookTransactions: query({
      description: `Preview up to ${FINANCIAL_BOOKING_BATCH_LIMIT} bookings in one read without writing. Each item is ready with its preview or refused with its reason; a transaction named twice or two bookings into one existing Purchase are refused. Pass the ready previews unchanged to book_transactions.`,
      input: financialBookingBatchPreviewInput,
      output: financialBookingBatchPreview,
    }),
    bookTransactions: mutation({
      description: `Book up to ${FINANCIAL_BOOKING_BATCH_LIMIT} reviewed previews from preview_book_transactions atomically under one money lock with the queued write budget. Every item is re-validated under the lock before any write; one stale, refused or failed item rolls the whole batch back and each item reports booked, replayed, refused, rolled_back or not_attempted with its reason. Resubmitting a committed batch replays. Reports the lock wait and hold in milliseconds. Split larger submissions.`,
      command: { label: "Book transactions", confirmation: null },
      input: financialBookingBatchInput,
      output: financialBookingBatchResult,
      invalidates: ["financialTransaction", "purchase", "expense"],
    }),
    previewAmountRevision: query({
      description: `Preview the tip revision of an accepted pending charge whose provider later posted a higher amount. Read-only. Refuses unless one provider occurrence holds exactly one pending row at the charge amount and one later posted row for the same provider transaction and account, the increase is positive and at most ${AMOUNT_REVISION_TIP_CEILING_PERCENT}% of the pending amount in whole cents, the charge settles exactly one Purchase at a restaurant, coffee shop or single-category Vendor (such as a ride service), and either the Purchase's tip lines already total the increase or a ready retained receipt prints exactly that tip and the posted total.`,
      input: financialAmountRevisionInput,
      output: financialAmountRevisionPreview,
      cache: {
        tags: [
          ["financialTransaction"],
          ["purchase"],
          ["expense"],
          ["sourceTransactionRecord"],
        ],
      },
    }),
    reviseAmount: mutation({
      description:
        "Apply a reviewed preview_amount_revision atomically under the money lock: add the receipt's tip as one Expense when the Purchase lacks it, move the charge and its sole allocation to the posted amount, and make the posted observation current. Statement rows and principal lines are kept. Replays an identical revision; refuses when anything changed after review. Returns the revision token that undo_amount_revision takes.",
      command: { label: "Revise amount", confirmation: null },
      input: financialAmountRevisionPreview,
      output: financialAmountRevisionResult,
      invalidates: [
        "financialTransaction",
        "purchase",
        "expense",
        "sourceTransactionRecord",
      ],
    }),
    undoAmountRevision: mutation({
      description:
        "Undo the live amount revision: restore the pending amount, status and allocation, retire the tip Expense it created and return the source occurrence to its prior review state. Refuses when the charge, its Purchase lines or allocations, or the occurrence changed since the revision. Replays an identical Undo.",
      command: { label: "Undo amount revision", confirmation: null },
      input: financialAmountRevisionUndoInput,
      output: financialAmountRevisionUndoResult,
      invalidates: [
        "financialTransaction",
        "purchase",
        "expense",
        "sourceTransactionRecord",
      ],
    }),
    duplicateFoldReceipt: query({
      description:
        "Find the live reconcileId for a duplicate booking folded into an order or a charge joined to an order. In a member session, pass the order's Purchase shortcode. Returns a null reconcileId when there is no live receipt and refuses when more than one is live. Use the same Purchase and reconcileId in finance_read.preview_purchase_separation before separating.",
      input: duplicateFoldReceiptInput,
      output: duplicateFoldReceipt,
    }),
    previewPurchaseSeparation: query({
      description:
        "Preview signed Expense spend before and after separating Purchases. Pass the original survivor's Purchase shortcode and exactly one receipt. Use receiptId from the audit log for a Purchase merge, or reconcileId from finance_read.duplicate_fold_receipt for a duplicate booking or joined charge. Pass the returned expectedState to entity.undo_merge or finance.undo_duplicate_fold with the same receipt. Preview leaves records unchanged.",
      input: purchaseSeparationPreviewInput,
      output: purchaseSeparationPreview,
    }),
    undoDuplicateFold: mutation({
      description:
        "Separate a duplicate booking or joined charge from its order. Find reconcileId with finance_read.duplicate_fold_receipt and supply expectedState from finance_read.preview_purchase_separation for the same Purchase and reconcileId. Refuses if the reviewed state changed. Replays a completed separation with its original expectedState.",
      command: { label: "Separate purchases", confirmation: null },
      input: duplicateFoldUndoInput,
      output: duplicateFoldUndoResult,
      invalidates: ["financialTransaction", "purchase", "expense"],
    }),
    undoSplit: mutation({
      description:
        "Undo one Expense split: restores the original Expense with its party shares and removes the parts, leaving the Purchase's total and bank allocations as they are. Name the original Expense, not a part, and the splitId the split returned. Refuses when any part was edited, or anything refers to a part, since the split. Refuses too when the original's project, outing or another record it names is gone. A split that returned no splitId cannot be undone. Replays an identical Undo.",
      command: { label: "Undo split", confirmation: null },
      input: expenseSplitUndoInput,
      output: expenseSplitUndoResult,
      invalidates: ["expense", "purchase"],
    }),
    sourceOptions: query({
      exposure: "view",
      input: z.null(),
      output: financialTransactionSourceOptionsOut,
    }),
    vendorInference: query({
      exposure: "view",
      note: "The booking form's vendor prefill for one merchant string",
      input: merchantVendorInferenceInput,
      output: merchantVendorInference,
      cache: { tags: [["financialTransaction"], ["purchase"], ["vendor"]] },
    }),
    purchasePaymentState: query({
      exposure: "view",
      note: "The manual payment form's opening Purchase state and concurrency revision",
      input: purchasePaymentStateInput,
      output: purchasePaymentStateOut,
      cache: { tags: [["financialTransaction"], ["purchase"], ["expense"]] },
    }),
  },
  { exposure: "capability", mcpToolGroup: "finance" },
);
