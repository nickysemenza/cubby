import { relationMutationOut } from "@cubby/schemas/common";
import { expenseFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/expense";
import { financialTransactionFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/financialTransaction";
import { purchaseFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/purchase";
import {
  noPaymentFoundOutput,
  noPaymentFoundScope,
} from "@cubby/schemas/no-payment-found";
import {
  linkExpensesToPurchaseInput,
  purchaseAttachProductsInput,
  purchaseLinePeopleInput,
  purchaseLinePeopleOut,
  purchaseLinePeopleUndo,
  purchaseReceiptInput,
  purchaseReceiptOut,
  purchaseLinkExpensesCandidatesInput,
  purchaseLinkExpensesCandidatesOut,
  purchaseLinkExpensesCheckInput,
  purchaseLinkExpensesCheckOut,
  purchaseLinkProductsCandidatesInput,
  purchaseLinkProductsCandidatesOut,
  purchaseSettlementAllocationCheckInput,
  purchaseSettlementAllocationCheckOut,
  purchaseSettlementCandidatesInput,
  purchaseSettlementCandidatesOut,
  purchaseSettlementCandidate,
  purchaseSettlementSuggestInput,
  purchaseSettlementSuggestOut,
  purchaseSplitCheckInput,
  purchaseSplitCheckOut,
  purchaseSplitStartInput,
  purchaseSplitStartOut,
  reclassifyPurchaseDocumentInput,
  setPurchaseLinePersonInput,
  setPurchaseLinePersonOut,
  splitExpenseInput,
  undoPurchaseLinePersonOut,
} from "@cubby/schemas/purchase";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

export const purchaseSettlementCandidateRead =
  purchaseSettlementCandidate.extend({
    transaction: financialTransactionFieldEnvelopeSchemas.detail,
  });
const purchaseSettlementCandidatesRead = purchaseSettlementCandidatesOut.extend(
  {
    candidates: z.array(purchaseSettlementCandidateRead),
  },
);
const splitExpenseRead = z.array(expenseFieldEnvelopeSchemas.detail);

/**
 * `originalCost`/`partsSum`/`delta` confirm a priced split conserved its source
 * amount; `splitExpenseDelta` (`@cubby/schemas/purchase`) is the pure
 * computation, and the write path rejects a non-zero delta before replacing
 * the original Expense.
 */
export const splitExpenseWithDeltaOut = z.object({
  items: splitExpenseRead,
  splitId: z
    .uuid()
    .nullable()
    .describe(
      "Names this split for `finance.undo_split`. Null when it cannot be undone: the original had no cost or a data exception, or the split was stated in a foreign currency.",
    ),
  originalCost: z
    .number()
    .nullable()
    .describe(
      "The original Expense's cost before the split, in dollars. Null only when the original had no recorded cost.",
    ),
  partsSum: z
    .number()
    .describe("Sum of the parts' `cost` as submitted, in dollars."),
  delta: z
    .number()
    .nullable()
    .describe(
      "partsSum minus originalCost, in dollars. Priced splits require zero; null when originalCost is null and there is no source amount to conserve.",
    ),
});

export const purchaseContract = defineContract(
  "purchase",
  {
    noPaymentFound: query({
      exposure: "capability",
      input: noPaymentFoundScope,
      output: noPaymentFoundOutput,
      description:
        "Read the order costs and purchases with no matching payment in the selected spending scope.",
      cache: {
        tags: [
          ["purchase"],
          ["expense"],
          ["financialTransaction"],
          ["financialTransactionAllocation"],
          ["financialAccount"],
          ["spendingCategory"],
          ["ledgerParty"],
          ["sourceOrderObservation"],
        ],
        profile: "live-status",
      },
    }),
    settlementCandidates: query({
      exposure: "capability",
      description:
        "Rank possible Purchase matches for the supplied settlement evidence. This is read-only; confirm the paperwork and transaction before allocating settlement.",
      input: purchaseSettlementCandidatesInput,
      output: purchaseSettlementCandidatesRead,
      cache: { tags: [["purchase"], ["financialTransaction"]] },
    }),
    /**
     * On-demand the decision model tie-break over candidates tied at the top deterministic
     * rank. A mutation because it is person-triggered and bills model usage,
     * not because it writes: it never allocates and invalidates nothing.
     */
    suggestSettlementMatch: mutation({
      note: "A person asks for a tie-break; agents keep the deterministic candidates",
      input: purchaseSettlementSuggestInput,
      output: purchaseSettlementSuggestOut,
    }),
    /**
     * Whether typed allocation rows can be saved against a statement entry, and why not. The
     * allocation form's rules (whole cents, one row per Purchase, sums to the entry,
     * and no offsetting allocations except on income),
     * so no client restates it; the write still validates on its own.
     */
    checkSettlementAllocation: query({
      note: "Allocation form check; the write validates on its own",
      input: purchaseSettlementAllocationCheckInput,
      output: purchaseSettlementAllocationCheckOut,
      cache: { tags: [] },
    }),
    link: mutation({
      exposure: "capability",
      description:
        "Re-parent existing Expenses onto ONE existing purchase — e.g. one plumbing transaction that spans both rough-in and fixtures. Only rewrites `purchaseId` on the given expenses: no cost/trade/costType/project changes, and the target purchase's identity (vendorId/orderId/date/statedTotal/documents) stays untouched aside from gaining those expenses. NOT for payment schedules: a contractor's progress payments are separate transactions and therefore separate purchases; use the Project rollup for that view. Refuses when `purchaseId` is not a live purchase.",
      command: { label: "Attach expenses", confirmation: null },
      input: linkExpensesToPurchaseInput,
      output: purchaseFieldEnvelopeSchemas.detail,
      invalidates: ["purchase"],
    }),
    split: mutation({
      note: "Split form submit; agents split through finance.split_with_delta",
      command: { label: "Split expense", confirmation: null },
      input: splitExpenseInput,
      output: splitExpenseRead,
      invalidates: ["expense"],
    }),
    /**
     * The split form's starting point and its one rule: the parts to start from, and whether typed
     * parts can be saved (whole cents that add up to the original, a name each, one product part,
     * an attribution choice). Both clients consult it; `split` re-checks on write.
     */
    splitStart: query({
      input: purchaseSplitStartInput,
      output: purchaseSplitStartOut,
      cache: { tags: [["expense"]] },
    }),
    checkSplit: query({
      input: purchaseSplitCheckInput,
      output: purchaseSplitCheckOut,
      cache: { tags: [] },
    }),
    /** Expenses worth attaching to a Purchase for a scope and search, already worded. */
    linkExpenseCandidates: query({
      input: purchaseLinkExpensesCandidatesInput,
      output: purchaseLinkExpensesCandidatesOut,
      cache: { tags: [["expense"], ["purchase"]] },
    }),
    /** Whether a selection can be attached and what it does to the Purchase's expense total. */
    checkLinkExpenses: query({
      input: purchaseLinkExpensesCheckInput,
      output: purchaseLinkExpensesCheckOut,
      cache: { tags: [] },
    }),
    /** Products worth attaching to a Purchase: a search minus what is already attached. */
    linkProductCandidates: query({
      input: purchaseLinkProductsCandidatesInput,
      output: purchaseLinkProductsCandidatesOut,
      cache: { tags: [["product"], ["purchase"]] },
    }),
    attachProducts: mutation({
      note: "entity.link on purchase products",
      command: { label: "Attach products", confirmation: null },
      input: purchaseAttachProductsInput,
      output: relationMutationOut,
      invalidates: ["purchaseProduct"],
    }),
    linePeople: query({
      exposure: "capability",
      description:
        "Who each line of a Purchase is for, which lines name nobody yet, and the fingerprint setLinePerson needs.",
      input: purchaseLinePeopleInput,
      output: purchaseLinePeopleOut,
      cache: { tags: [["expense"], ["purchase"]] },
    }),
    setLinePerson: mutation({
      exposure: "capability",
      description:
        "Record that the given open lines of a Purchase were for one member or guest; each line's cost counts toward them and stock inherits it. Refuses a line that already names someone. Returns an undo for undoLinePerson.",
      command: { label: "Set who it is for", confirmation: null },
      input: setPurchaseLinePersonInput,
      output: setPurchaseLinePersonOut,
      invalidates: ["inventory", "product", "expense", "purchase"],
    }),
    undoLinePerson: mutation({
      exposure: "capability",
      description:
        "Undo setLinePerson with the undo it returned. Refuses if a line changed since.",
      command: { label: "Undo who it is for", confirmation: null },
      input: purchaseLinePeopleUndo,
      output: undoPurchaseLinePersonOut,
      invalidates: ["inventory", "product", "expense", "purchase"],
    }),
    // Agent-facing (MCP `expenses`, `purchase_import`).
    /** `split` plus the conservation check an agent confirms before moving on. */
    splitWithDelta: mutation({
      exposure: "capability",
      description:
        'Split ONE Expense into 2–100 Expenses on the SAME purchase — how an aggregate record (a combo kit or multi-item receipt entered as one Expense) gets a real per-product cost basis; a product whose only Expense is inside an aggregate has NO cost basis until it is split out. Each part gets its own name/cost/costType/trade/projectId/productId/productQuantity; productQuantity is SIGNED, and zero only on a negative-cost part. Pass `lineBasis: "item_line"` when splitting an unitemized `allocation` lump into itemized receipt lines so Purchase itemization coverage updates and `finance.undo_split` stays intact (downgrading `item_line` to `allocation` is refused). Omitted notes inherit the original\'s; explicit null clears them for that part. URL, date and future state are preserved. Give each part its own real name — never the old `(combo, saw portion)` naming convention. ' +
        "When the original has a recorded cost, the parts must sum to it exactly or the split is refused without replacing the original; record a purchase-level discount or refund as its own Expense instead. The response confirms `originalCost`, `partsSum`, and a zero `delta` (null for an unpriced original). The original is soft-deleted and every part lands on its `purchaseId`; `finance.undo_split` with the returned `splitId` reverses it while no part has changed. Refuses when the Expense has no purchase — entity.update(expense) with a `vendor` (and `orderId` if known) first.",
      command: { label: "Split expense", confirmation: null },
      input: splitExpenseInput,
      output: splitExpenseWithDeltaOut,
      invalidates: ["expense"],
    }),
    reclassifyDocument: mutation({
      exposure: "capability",
      description:
        "Reclassify one existing attachment on a Purchase. Primary evidence is exactly order_confirmation, invoice, or receipt; quotes, contracts, statements, and other files stay useful but do not make the Purchase's itemization expected. Returns the Purchase with freshly computed dataQuality.",
      input: reclassifyPurchaseDocumentInput,
      output: purchaseFieldEnvelopeSchemas.detail,
      invalidates: ["purchase"],
    }),
    receipt: query({
      native: { method: "purchaseReceipt" },
      exposure: "view",
      input: purchaseReceiptInput,
      output: purchaseReceiptOut,
      cache: {
        tags: [
          ["purchase"],
          ["expense"],
          ["product"],
          ["shipment"],
          ["financialTransaction"],
        ],
      },
    }),
  },
  { exposure: "view", mcpToolGroup: "finance" },
);
