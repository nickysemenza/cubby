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
  sections: [
    {
      kind: "relation",
      id: "expenses",
      title: "Receipt lines",
      weight: "answer",
      // A total beside only some of its lines reads as a mistake.
      rows: "all",
      relation: "expenses",
      filter: { descriptor: "purchaseIdFilter" },
      // In the order a receipt reads.
      columns: [
        "productQuantity",
        "spendingCategoryId",
        "projectId",
        "productId",
        "cost",
      ],
      sort: { field: "receiptOrder", direction: "asc" },
    },
    {
      kind: "custom",
      id: "financial-settlement",
      title: "Payment",
      weight: "answer",
      draws: ["report:purchase.financial-settlement"],
      explains: "financialReconciliation",
    },
    {
      kind: "report",
      id: "reconciliation",
      title: "Does it add up?",
      report: "purchase.reconciliation",
      explains: "reconciliation",
      raiseWarnings: true,
      statedChecks: ["paperwork_mismatch"],
    },
    {
      kind: "facts",
      id: "notes",
      title: "Notes",
      weight: "content",
      fields: ["notes"],
    },
    {
      kind: "relation",
      id: "shipments",
      title: "Shipments",
      relation: "shipments",
      filter: { descriptor: "purchaseId" },
    },
    {
      kind: "custom",
      id: "receiving",
      title: "Receive into inventory",
      fold: "folded",
      draws: ["view:receiving"],
      selfReporting: true,
    },
    {
      kind: "relation",
      id: "inventory",
      title: "Received into inventory",
      relation: "inventory",
      filter: { descriptor: "sourcePurchaseId" },
    },
    {
      kind: "relation",
      id: "emails",
      title: "Emails",
      relation: "emails",
      filter: { descriptor: "purchaseId" },
      // `purchaseId` is a derived filter (`backReferenceColumn` is null); omit `purchaseLinks` on the Purchase page.
      columns: [
        "receivedAt",
        "sender",
        "ledgerPartyId",
        "importOutcome",
        "linkState",
      ],
      // Linked, then suggestions to act on, then dismissals, newest first.
      sort: { field: "linkState", direction: "asc" },
    },
    {
      kind: "relation",
      id: "shop-orders",
      title: "Shop orders",
      relation: "shop-orders",
      filter: { descriptor: "linkedPurchaseId" },
    },
    {
      kind: "relation",
      id: "products",
      title: "Products",
      tab: "always",
      relation: "products",
      filter: { descriptor: "related:product.purchases" },
    },
    {
      kind: "custom",
      id: "project-allocation",
      title: "Projects",
      tab: "always",
      draws: ["report:purchase.project-allocation"],
      when: { path: "expenseCount", op: "gt", value: 0 },
    },
    {
      kind: "report",
      id: "runs",
      title: "Import runs",
      weight: "evidence",
      report: "purchase.runs",
    },
    {
      kind: "figures",
      id: "totals",
      title: "Totals",
      figures: [
        { title: "Stated total", show: "field:statedTotal" },
        { title: "Expense lines", show: "field:expenseTotal" },
      ],
    },
    {
      kind: "facts",
      id: "order",
      title: "Order",
      fields: [
        "vendorId",
        "orderId",
        "date",
        "displayLabel",
        "vendorAccountId",
        "purchaserId",
        "lifecycleDisposition",
      ],
    },
    {
      kind: "facts",
      id: "spending",
      title: "Spending by category",
      fields: ["spendingCategorySummary"],
    },
    {
      kind: "facts",
      id: "points",
      title: "Points and miles",
      fields: ["pointsUsed", "pointsAccountId"],
    },
    {
      kind: "facts",
      id: "defaults",
      title: "Defaults for its expenses",
      fold: "folded",
      fields: [
        "spendingCategoryId",
        "spendingCategoryOrigin",
        "defaultProjectId",
        "defaultOutingId",
        "defaultTrade",
        "purchaserOverrideId",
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
  sameOutput: [
    // Payment states where settlement stands, then lists every transaction with its account and
    // this purchase's share, and any other account it was paid from.
    [
      "report:purchase.financial-settlement",
      "field:financialReconciliationLabel",
      "relation:financial-transactions",
      "relation:paymentAccounts",
    ],
    ["report:purchase.project-allocation", "relation:projects"],
  ],
  detail: {
    activityRelations: [
      { relation: "images", dateField: "capturedAt" },
      { relation: "expenses", dateField: "date" },
    ],
  },
  list: {
    embeddedColumns: [
      "vendorId",
      "date",
      "purchaserId",
      "expenseTotal",
      "products",
      "financialReconciliation",
    ],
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
