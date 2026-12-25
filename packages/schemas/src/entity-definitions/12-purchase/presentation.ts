import { MINE_FILTER } from "../../filter-sentinel-fields.js";
import { defineEntityPresentation } from "../definition.js";

export const purchasePresentation = defineEntityPresentation({
  searchFacts: ["date", "expenseTotal"],
  state: { field: "reconciliation" },
  edit: {
    // Vendor, date, and total lead (the untitled remainder); how the
    // order is classified follows.
    sections: [
      {
        id: "currency",
        title: "Currency",
        fields: [
          "sourceCurrency",
          "sourceStatedTotalMinor",
          "fxStatus",
          "fxRate",
          "fxRateDate",
        ],
      },
      {
        id: "points",
        title: "Points and miles",
        fields: ["pointsAccountId", "pointsUsed"],
      },
      {
        id: "order",
        title: "Order",
        fields: [
          "orderId",
          "vendorAccountId",
          "displayLabel",
          "purchaserOverrideId",
        ],
      },
      {
        id: "classification",
        title: "Classification",
        fields: [
          "defaultProjectId",
          "defaultOutingId",
          "defaultTrade",
          "spendingCategoryId",
          "itemizationExpectation",
        ],
      },
    ],
  },
  titleField: "displayName",
  recordQualifierField: "orderId",
  domain: "purchases",
  description: "Orders and their itemized expense lines.",
  emptyState: {
    title: "No purchases yet",
    description:
      "A purchase is created automatically the first time an expense records a vendor. Add one directly to file its invoice ahead of time.",
    actionLabel: "New Purchase",
  },
  detail: {
    primarySection: "expenses",
    summary: [
      {
        kind: "fields",
        id: "stated-total",
        title: "Stated total",
        fields: ["statedTotal"],
      },
      {
        kind: "fields",
        id: "expense-lines",
        title: "Expense lines",
        fields: ["expenseTotal"],
      },
      {
        kind: "fields",
        id: "settled",
        title: "Settlement",
        fields: ["financialReconciliationLabel"],
      },
      {
        kind: "fields",
        id: "vendor",
        title: "Vendor",
        fields: ["vendorId"],
      },
      {
        kind: "fields",
        id: "date",
        title: "Date",
        fields: ["date"],
      },
      {
        kind: "chart",
        id: "monthly-spend",
        title: "Spend",
        viewKey: "relation:expenses",
      },
    ],

    activityRelations: [
      { relation: "images", dateField: "capturedAt" },
      { relation: "expenses", dateField: "date" },
    ],
    omitRelations: {
      projects:
        "The project-allocation slot renders the split for each project.",
      "financial-transactions":
        "The financial-settlement slot renders the allocations with their amounts.",
    },
    sections: [
      {
        kind: "relation",
        id: "expenses",
        title: "Expenses",
        relation: "expenses",
        filter: { descriptor: "purchaseIdFilter" },
        columns: [
          "name",
          "cost",
          "printedQuantity",
          "productId",
          "spendingCategoryId",
          "projectId",
          "lineKind",
          "costType",
          "trade",
        ],
      },
      {
        kind: "slot",
        id: "reconciliation",
        group: "standalone",
        title: "Expense reconciliation",
        explanationField: "reconciliation",
      },
      {
        kind: "slot",
        id: "financial-settlement",
        group: "standalone",
        title: "Financial settlement",
        explanationField: "financialReconciliation",
      },
      {
        kind: "slot",
        id: "receiving",
        group: "standalone",
        title: "Receive into Inventory",
      },
      {
        kind: "relation",
        id: "products",
        title: "Products",
        relation: "products",
        filter: { descriptor: "related:product.purchases" },
        columns: ["name", "brandId", "categoryId", "expenseTotal"],
      },
      {
        kind: "slot",
        id: "project-allocation",
        group: "standalone",
        title: "Project allocation",
      },
      {
        kind: "fields",
        id: "spending",
        title: "Spending by category",
        fields: ["spendingCategorySummary"],
      },
      {
        kind: "relation",
        id: "payment-accounts",
        title: "Payment accounts",
        relation: "paymentAccounts",
        filter: { descriptor: "purchaseId" },
      },
      {
        kind: "relation",
        id: "emails",
        title: "Emails",
        relation: "emails",
        filter: { descriptor: "purchaseId" },
        columns: ["receivedAt", "sender", "linkState"],
        // Linked, then suggestions to act on, then dismissals, newest first.
        sort: { field: "linkState", direction: "asc" },
      },
      { kind: "slot", id: "runs", title: "Import runs" },
      {
        kind: "relation",
        id: "shipments",
        title: "Shipments",
        relation: "shipments",
        filter: { descriptor: "purchaseId" },
      },
      {
        kind: "fields",
        id: "order",
        title: "Order",
        // Date, account and stated total draw in the header and key facts;
        // they stay named here because their quality checks place on them.
        fields: [
          "orderId",
          "date",
          "vendorAccountId",
          "statedTotal",
          "purchaserId",
          "purchaserOverrideId",
        ],
      },
      {
        kind: "fields",
        id: "points",
        title: "Points and miles",
        fields: ["pointsUsed", "pointsAccountId"],
      },
      {
        kind: "fields",
        id: "context",
        title: "Project and notes",
        fields: [
          "defaultProjectId",
          "defaultOutingId",
          "displayLabel",
          "notes",
        ],
      },
      {
        kind: "fields",
        id: "classification",
        title: "Classification",
        fields: [
          "spendingCategoryId",
          "itemizationExpectation",
          "spendingCategoryOrigin",
          "lifecycleDisposition",
          "defaultTrade",
        ],
      },
      {
        kind: "fields",
        id: "coverage",
        title: "Coverage",
        fields: [
          "bookingCoverage",
          "documentCoverage",
          "itemizationCoverage",
          "productsCoverage",
        ],
      },
    ],
  },
  list: {
    rail: [{ field: "expenseTotal", sub: "date", total: "sum" }],
    titleSubtitle: true,
    shelfSubtitleOverride: ["vendorId", "displayLabel"],
    // Opens on Mine (docs/guide/terminology.md); clearing it shows everyone.
    initialFilter: [{ id: "purchaserId", value: MINE_FILTER }],
    savedViews: [
      {
        id: "research-queue",
        label: "Research queue",
        description:
          "Purchases missing account attribution, lines, or paperwork, most missing first",
        // Missing account attribution and order facts are actionable here.
        filters: [
          {
            id: "dataGaps",
            value: [
              "purchase_itemization",
              "order_id",
              "purchase_vendor_account",
            ],
          },
        ],
        sort: [{ id: "dataQuality", desc: false }],
      },
      {
        id: "needs-review",
        label: "Needs review",
        description: "Stated total the expense lines don't explain",
        // `mismatch` is already the narrow signal: a purchase whose stated total
        // differs from its expense total by more than tolerance AND whose posted
        // refunds don't account for the gap. `refund_adjusted` is the explained
        // case and stays out — this view is the money that doesn't add up.
        filters: [{ id: "reconciliation", value: ["mismatch"] }],
      },
      {
        id: "unsettled",
        label: "No settlement evidence",
        description:
          "Orders with no posted transaction carrying proof of payment",
        // Narrower than "has no transactions": the gap only clears for a POSTED
        // transaction of a settlement kind that either carries a sourceRef or
        // sits on a cash account. An expected refund or an evidence-free row
        // doesn't close it. See `purchaseGapRaw`.
        //
        // This is a large list — a bit under half of all purchases — because it's
        // dominated by Home Depot and Amazon, whose per-visit and per-shipment
        // billing don't line up with per-order purchases. Combine it with the
        // vendor filter to get at the scattered remainder.
        filters: [{ id: "dataGaps", value: ["settlement_reference"] }],
        sort: [{ id: "date", desc: true }],
      },
    ],
    totals: [
      {
        id: "expenseTotal",
        label: "Spend",
        keys: ["expenseTotal"],
        format: "currency",
      },
      {
        id: "expenseCount",
        label: "Expense lines",
        keys: ["expenseCount"],
        format: "integer",
      },
    ],
  },
});
