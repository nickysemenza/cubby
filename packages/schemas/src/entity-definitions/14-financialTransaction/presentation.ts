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
  sections: [
    {
      kind: "facts",
      id: "settlement",
      title: "Settlement",
      weight: "answer",
      fields: ["allocations"],
    },
    {
      kind: "custom",
      id: "booking",
      title: "Booking",
      weight: "answer",
      draws: ["view:booking", "relation:ledger-transfer"],
    },
    {
      kind: "relation",
      id: "expenses",
      title: "Expenses",
      relation: "expenses",
      filter: { descriptor: "financialTransactionId" },
      columns: ["name", "cost", "date", "spendingCategoryId"],
    },
    {
      kind: "relation",
      id: "source-records",
      title: "Source transaction records",
      relation: "sourceRecords",
      filter: { descriptor: "transactionId" },
      columns: ["merchant", "statementDate", "amount", "source", "matchState"],
      weight: "evidence",
      selfReporting: true,
    },
    {
      kind: "figures",
      id: "amount",
      title: "Amount",
      figures: [{ title: "Amount", show: "field:amount" }],
    },
    {
      kind: "facts",
      id: "transaction",
      title: "Transaction",
      fields: [
        "accountId",
        "merchant",
        "merchantVendorId",
        "vendorInference",
        "kind",
        "status",
        "postedDate",
        "proofTier",
        "spendingCategorySummary",
        "sourceRefs",
      ],
    },
    {
      kind: "facts",
      id: "coverage",
      title: "Records on file",
      fold: "folded",
      fields: [
        "itemizationExpectation",
        "bookingCoverage",
        "documentCoverage",
        "itemizationCoverage",
        "productsCoverage",
      ],
    },
  ],
  // Settlement names every purchase this transaction pays, with its share.
  sameOutput: [
    ["field:allocations", "relation:purchase"],
    ["relation:sourceRecords", "report:financialTransaction.source-summary"],
  ],
  detail: {
    hero: { when: { field: "transactionDate", label: "Date" } },
    activityRelations: [
      { relation: "purchase", dateField: "date" },
      { relation: "expenses", dateField: "date" },
    ],
    omitRelations: {
      vendor:
        "Connected names the vendor of each purchase this transaction pays.",
      products:
        "Reached through the purchases this page names; the product path is three joins deep.",
    },
  },
});
