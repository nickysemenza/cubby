import { historicalDateRangePresets } from "../../date-range";
import { defineEntityFilters } from "../definition.js";
import { presenceOptions, relatedFilterTriplet } from "../filter-helpers";

export const purchaseFilters = defineEntityFilters({
  schema: {
    module: "@cubby/schemas/purchase",
    export: "purchaseFilterFields",
  },
  descriptors: [
    {
      columnId: "spendingCategoryOrigin",
      deriveSchema: true,
      placeholder: "Filter by fallback provenance...",
      options: [
        { value: "legacy", label: "Legacy" },
        { value: "manual", label: "Manual" },
        { value: "source", label: "Source" },
      ],
    },
    {
      columnId: "lifecycleDisposition",
      deriveSchema: true,
    },
    {
      columnId: "itemizationExpectation",
      deriveSchema: true,
    },
    {
      columnId: "defaultProjectId",
      deriveSchema: true,
    },
    {
      columnId: "defaultOutingId",
      deriveSchema: true,
    },
    {
      columnId: "pointsAccountId",
      deriveSchema: true,
    },
    {
      columnId: "defaultTrade",
      deriveSchema: true,
    },
    {
      columnId: "purchaserOverrideId",
      currentMember: true,
      deriveSchema: true,
    },
    {
      columnId: "purchaserId",
      urlKey: "purchaser",
      label: "Purchaser",
      currentMember: true,
      deriveSchema: true,
      derived: "effectivePurchaser",
      // No purchaser: neither an override nor evidence resolves one.
      nullable: { field: "purchaserIdPresenceFilter", label: "purchaser" },
      schemaDescription:
        "Effective purchaser (the displayed purchaserId): Ledger Party codes or @me. Values OR together. The presence filter's none matches purchases with no resolved purchaser.",
    },
    {
      columnId: "financialReconciliation",
      kind: "multiselect",
      placeholder: "Filter financial reconciliation...",
    },
    {
      columnId: "purchase",
      field: "search",
      urlKey: "q",
      kind: "text",
      placeholder: "Search order id or label...",
      deriveSchema: true,
      schemaDescription: "Substring match on order id or human display label",
      anyOf: ["orderId", "displayLabel"],
    },
    {
      columnId: "displayLabel",
      field: "displayLabelSearch",
      urlKey: "label",
      kind: "text",
      placeholder: "Search display label...",
      deriveSchema: true,
      anyOf: ["displayLabel"],
      schemaDescription: "Substring match on the human display label only",
    },
    {
      columnId: "vendorId",
      urlKey: "vendor",
      field: "vendorId",
      optionsKey: "vendor",
      deriveSchema: true,
    },
    {
      columnId: "orderId",
      field: "orderIdPresenceFilter",
      kind: "presence",
      deriveSchema: true,
      options: presenceOptions("Has order id"),
    },
    {
      columnId: "date",
      deriveSchema: true,
      stored: true,
      range: {
        describe: {
          lower: "Inclusive lower bound on purchase date",
          upper: "Inclusive upper bound on purchase date",
        },
      },
      options: [...historicalDateRangePresets],
      expandRef: {
        module: "~/lib/date-range-presets",
        export: "resolveDateRange",
      },
    },
    {
      columnId: "statedTotal",
      field: "statedTotalPresenceFilter",
      kind: "presence",
      deriveSchema: true,
      options: presenceOptions("Has stated total"),
    },
    {
      columnId: "expenseCount",
      field: "expenseStatus",
      urlKey: "lines",
      kind: "multiselect",
      derived: "expenseStatus",
      placeholder: "Filter by expense status...",
      options: [
        { value: "empty", label: "No expenses" },
        { value: "unpriced", label: "Has unpriced expenses" },
        { value: "priced", label: "Fully priced" },
      ],
    },
    {
      columnId: "expenseTotal",
      urlKey: "lineTotal",
      derived: "pricedExpenseTotal",
      deriveSchema: true,
      options: [
        {
          value: "gte500",
          label: "$500 and up",
          expand: { expenseTotalMin: 500 },
        },
        {
          value: "gte200",
          label: "$200 and up",
          expand: { expenseTotalMin: 200 },
        },
        {
          value: "gte100",
          label: "$100 and up",
          expand: { expenseTotalMin: 100 },
        },
        {
          value: "nonpositive",
          label: "Non-positive (≤ $0)",
          expand: { expenseTotalMax: 0 },
        },
      ],
    },
    {
      columnId: "reconciliation",
      kind: "multiselect",
      placeholder: "Filter reconciliation...",
      options: [
        { value: "match", label: "Reconciles" },
        { value: "refund_adjusted", label: "Refund-adjusted" },
        { value: "mismatch", label: "Needs review" },
        { value: "unknown", label: "No stated total" },
      ],
    },
    {
      columnId: "documentCount",
      field: "documentPresenceFilter",
      urlKey: "documents",
      kind: "presence",
      derived: "hasDocuments",
      placeholder: "Filter by documents...",
      options: presenceOptions("Has documents"),
    },
    {
      columnId: "transactionCount",
      field: "financialTransactionPresenceFilter",
      urlKey: "transactions",
      kind: "presence",
      options: presenceOptions("Has transactions"),
    },
    {
      // An exact order id (the vendor's own), beside its presence filter.
      columnId: "exactOrderId",
      field: "orderId",
      kind: "multiselect",
      placeholder: "Filter by order id...",
      deriveSchema: true,
      stored: { columns: ["orderId"] },
    },
    {
      columnId: "expenseTotalMin",
      urlKey: "lineTotalMin",
      kind: "text",
      placeholder: "Minimum expense total...",
    },
    {
      columnId: "expenseTotalMax",
      urlKey: "lineTotalMax",
      kind: "text",
      placeholder: "Maximum expense total...",
    },
    ...relatedFilterTriplet({
      columnId: "related:purchase.expenses",
      field: "expenseSearch",
      urlKey: "related-expense",
      entity: "expense",
      label: "related expenses",
      idColumnId: "expenseId",
      presenceColumnId: "expensePresenceFilter",
    }),
    ...relatedFilterTriplet({
      columnId: "related:purchase.transactions",
      field: "financialTransactionSearch",
      urlKey: "related-financialTransaction",
      entity: "financialTransaction",
      label: "related financial transactions",
      idColumnId: "financialTransactionId",
      presenceColumnId: "financialTransactionPresenceFilter",
    }),
    ...relatedFilterTriplet({
      columnId: "related:purchase.products",
      field: "productSearch",
      urlKey: "related-product",
      entity: "product",
      label: "related products",
      idColumnId: "productId",
      presenceColumnId: "productPresenceFilter",
    }),
    {
      columnId: "related:purchase.projects",
      field: "projectId",
      urlKey: "related-project",
      kind: "idMulti",
      placeholder: "Filter by project...",
      optionsKey: "project",
      brandRef: { entity: "project" },
      nullable: { field: "projectPresenceFilter", label: "project" },
    },
    {
      columnId: "projectId",
      kind: "idMulti",
      brandRef: { entity: "project" },
    },
    {
      columnId: "projectPresenceFilter",
      kind: "presence",
      placeholder: "Filter project presence...",
    },
  ],
});
