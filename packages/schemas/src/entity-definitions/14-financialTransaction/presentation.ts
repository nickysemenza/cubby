import { MINE_FILTER } from "../../filter-sentinel-fields.js";
import { defineEntityPresentation } from "../definition.js";

export const financialTransactionPresentation = defineEntityPresentation({
  searchFacts: ["transactionDate", "amount"],
  edit: {
    sections: [
      {
        id: "identity",
        title: "Identity",
        fields: ["merchant", "merchantVendorId"],
      },
      { id: "main" },
      {
        id: "schedule",
        title: "Schedule",
        fields: ["transactionDate", "postedDate"],
      },

      {
        id: "details",
        title: "Details",
        fields: ["rawDescription", "sourceCategory"],
      },
      {
        id: "notes",
        title: "Notes",
        fields: ["notes"],
      },
    ],
  },
  list: {
    rail: [{ field: "amount", sub: "transactionDate" }],
    // Opens on Mine (docs/guide/terminology.md); clearing it shows everyone.
    initialFilter: [{ id: "cardholderId", value: MINE_FILTER }],
    savedViews: [
      {
        id: "outstanding",
        label: "Outstanding",
        description: "Expected or pending — money that hasn't moved yet",
        // The owed-money list: an expected refund a vendor never issued, or a
        // credit still in flight. Sort by when Cubby recorded them.
        filters: [{ id: "status", value: ["expected", "pending"] }],
        sort: [{ id: "createdAt", desc: true }],
      },
      {
        id: "unlinked",
        label: "Not linked to a purchase",
        description: "Settlement evidence with no order attached",
        filters: [{ id: "purchasePresence", value: "none" }],
        sort: [{ id: "effectiveDate", desc: true }],
      },
      {
        id: "assumed",
        label: "Assumed",
        description:
          "Booked at best guess without full proof — included in totals",
        filters: [{ id: "proofTier", value: ["assumed"] }],
        sort: [{ id: "effectiveDate", desc: true }],
      },
    ],
  },
  titleField: "displayName",
  domain: "finance",
  description: "Imported and matched settlement activity.",
  emptyState: {
    title: "No financial transactions yet",
    description:
      "Record settlement evidence without changing the expense ledger.",
    actionLabel: "New Transaction",
  },
  detail: {
    summary: [
      {
        kind: "fields",
        id: "amount",
        title: "Amount",
        fields: ["amount"],
      },
      {
        kind: "fields",
        id: "date",
        title: "Date",
        fields: ["transactionDate"],
      },
      {
        kind: "records",
        id: "account",
        title: "Account",
        viewKey: "relation:account",
      },
      {
        kind: "records",
        id: "purchase",
        title: "Purchase",
        viewKey: "relation:purchase",
      },
      {
        kind: "fields",
        id: "reconciliation",
        title: "Reconciliation",
        fields: ["allocations"],
        surfaces: ["native"],
      },
      {
        kind: "records",
        id: "expenses",
        title: "Expenses",
        viewKey: "relation:expenses",
      },
    ],

    activityRelations: [
      { relation: "purchase", dateField: "date" },
      { relation: "expenses", dateField: "date" },
    ],
    omitRelations: {
      products:
        "Reached through the Purchases table on this page; the product path is three joins deep.",
    },
    sections: [
      {
        kind: "fields",
        id: "overview",
        title: "Record",
        fields: [
          "amount",
          "accountId",
          "kind",
          "status",
          "proofTier",
          "allocations",
          "itemizationExpectation",
          "sourceRefs",
        ],
      },
      {
        kind: "fields",
        id: "schedule",
        title: "Schedule",
        fields: ["postedDate"],
      },
      {
        kind: "fields",
        id: "identity",
        title: "Identity",
        fields: ["merchant", "merchantVendorId"],
      },
      {
        kind: "fields",
        id: "coverage",
        title: "Coverage and summaries",
        fields: [
          "bookingCoverage",
          "documentCoverage",
          "itemizationCoverage",
          "productsCoverage",
          "spendingCategorySummary",
          "vendorInference",
        ],
      },
    ],
  },
});
