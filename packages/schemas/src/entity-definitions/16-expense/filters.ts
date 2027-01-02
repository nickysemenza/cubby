import { historicalDateRangePresets } from "../../date-range";
import {
  EXPENSE_LINE_KIND_LABELS,
  expenseLineKindValues,
  type ExpenseLineKind,
} from "../../expense-line-kind";
import { defineEntityFilters } from "../definition.js";
import {
  booleanOptions,
  presenceOptions,
  relatedFilterTriplet,
} from "../filter-helpers";

const EXPENSE_LINE_KIND_FILTER_COLORS = {
  unclassified: "var(--warning)",
  principal: "var(--slate)",
  tax: "var(--slate)",
  shipping: "var(--slate)",
  discount: "var(--positive)",
  fee: "var(--warning)",
  tip: "var(--plum)",
  other_adjustment: "var(--slate)",
} as const satisfies Record<ExpenseLineKind, string>;

export const expenseFilters = defineEntityFilters({
  schema: {
    module: "@cubby/schemas/project",
    export: "expenseFilterFields",
  },
  descriptors: [
    {
      columnId: "emailId",
      label: "Email",
      kind: "idMulti",
      placeholder: "Lines of an Email's Purchases...",
      brandRef: { entity: "email" },
      deriveSchema: true,
    },
    {
      columnId: "economicRole",
      deriveSchema: true,
    },
    {
      columnId: "name",
      field: "search",
      urlKey: "q",
      kind: "text",
      placeholder: "Search expenses...",
      deriveSchema: true,
      schemaRef: {
        module: "@cubby/schemas/expense-fields",
        export: "expenseSearchTerms",
      },
      anyOf: ["name"],
    },
    {
      columnId: "date",
      deriveSchema: true,
      stored: true,
      range: {
        describe: {
          lower: "Inclusive lower bound on expense date",
          upper: "Inclusive upper bound on expense date",
        },
      },
      options: [...historicalDateRangePresets],
      expandRef: {
        module: "~/lib/date-range-presets",
        export: "resolveDateRange",
      },
    },
    {
      columnId: "dateFrom",
      kind: "text",
      placeholder: "Expense date from...",
    },
    {
      columnId: "dateTo",
      kind: "text",
      placeholder: "Expense date to...",
    },
    {
      columnId: "costType",
      deriveSchema: true,
      derived: "costTypeFilter",
      schemaRef: {
        module: "@cubby/schemas/expense-fields",
        export: "costTypeSchema",
      },
      options: [
        { value: "materials", label: "Materials", color: "var(--chart-1)" },
        { value: "tools", label: "Tools", color: "var(--chart-5)" },
        { value: "services", label: "Services", color: "var(--chart-2)" },
      ],
    },
    {
      columnId: "lineKind",
      deriveSchema: true,
      schemaRef: {
        module: "@cubby/schemas/expense-line-kind",
        export: "expenseLineKindSchema",
      },
      options: expenseLineKindValues.map((value) => ({
        value,
        label: EXPENSE_LINE_KIND_LABELS[value],
        color: EXPENSE_LINE_KIND_FILTER_COLORS[value],
      })),
    },
    {
      columnId: "lineBasis",
      placeholder: "Filter by itemization...",
      deriveSchema: true,
      schemaRef: {
        module: "@cubby/schemas/expense-line-kind",
        export: "expenseLineBasisSchema",
      },
      options: [
        { value: "item_line", label: "Line item", color: "var(--slate)" },
        {
          value: "allocation",
          label: "Share of a lump sum",
          color: "var(--plum)",
        },
      ],
    },
    {
      columnId: "trade",
      deriveSchema: true,
      derived: "tradeFilter",
      nullable: { field: "tradePresenceFilter", label: "trade" },
      schemaRef: {
        module: "@cubby/schemas/task-fields",
        export: "tradeSchema",
      },
      optionsRef: {
        module: "~/entity/presentation/trade-options",
        export: "tradeOptions",
      },
    },
    {
      columnId: "future",
      placeholder: "Filter by status...",
      deriveSchema: true,
      options: booleanOptions("Planned", "Already made"),
    },
    {
      columnId: "cost",
      deriveSchema: true,
      stored: true,
      wire: {
        kind: "range",
        from: "costMin",
        to: "costMax",
        presence: "costPresenceFilter",
      },
      // Signed money: `costMax: 0` is the credits-only worklist.
      range: {
        describe: {
          lower: "Inclusive lower bound on expense cost, in dollars",
          upper: "Inclusive upper bound on expense cost, in dollars",
        },
      },
      options: [
        {
          value: "has",
          label: "Has cost",
          meta: true,
          expand: { costPresenceFilter: "has" },
        },
        {
          value: "none",
          label: "(none)",
          meta: true,
          expand: { costPresenceFilter: "none" },
        },
        { value: "gte500", label: "$500 and up", expand: { costMin: 500 } },
        { value: "gte200", label: "$200 and up", expand: { costMin: 200 } },
        { value: "gte100", label: "$100 and up", expand: { costMin: 100 } },
        {
          value: "credits",
          label: "Credits (≤ $0)",
          expand: { costMax: 0 },
        },
      ],
    },
    {
      columnId: "costMin",
      kind: "text",
      placeholder: "Minimum cost...",
    },
    {
      columnId: "costMax",
      kind: "text",
      placeholder: "Maximum cost...",
    },
    {
      columnId: "costSign",
      kind: "multiselect",
      placeholder: "Filter by cost direction...",
    },
    {
      columnId: "disposalPurchasePresenceFilter",
      kind: "presence",
      derived: "disposalPurchase",
      placeholder: "Filter disposal purchase presence...",
    },
    {
      columnId: "productQuantity",
      placeholder: "Filter by quantity...",
      deriveSchema: true,
      stored: true,
      wire: {
        kind: "range",
        from: "productQuantityMin",
        to: "productQuantityMax",
        presence: "productQuantityPresenceFilter",
      },
      // Negative quantities represent exits, including zero-cost discards.
      range: {
        describe: {
          lower: "Inclusive lower bound on recorded product quantity",
          upper: "Inclusive upper bound on recorded product quantity",
        },
      },
      options: [
        {
          value: "has",
          label: "Has quantity",
          meta: true,
          expand: { productQuantityPresenceFilter: "has" },
        },
        {
          value: "none",
          label: "(none)",
          meta: true,
          expand: { productQuantityPresenceFilter: "none" },
        },
        {
          value: "exactly1",
          label: "Exactly 1",
          expand: { productQuantityMin: 1, productQuantityMax: 1 },
        },
        {
          value: "gte2",
          label: "2+ units",
          expand: { productQuantityMin: 2 },
        },
        {
          value: "gte5",
          label: "5+ units",
          expand: { productQuantityMin: 5 },
        },
      ],
    },
    {
      columnId: "productQuantityMin",
      kind: "text",
      placeholder: "Minimum product quantity...",
    },
    {
      columnId: "productQuantityMax",
      kind: "text",
      placeholder: "Maximum product quantity...",
    },
    {
      // Its own field, never folded into `search`: notes carry an import's
      // provenance, and most rows have none, so ANDing it into the name
      // search would zero out expense search.
      columnId: "notesSearch",
      kind: "text",
      placeholder: "Search notes...",
      deriveSchema: true,
      schemaDescription: "Substring match on notes",
      anyOf: ["notes"],
    },
    {
      columnId: "urlSearch",
      kind: "text",
      placeholder: "Search url...",
      deriveSchema: true,
      schemaDescription: "Substring match on url",
      anyOf: ["url"],
    },
    {
      columnId: "productCategoryId",
      urlKey: "productCategory",
      kind: "idMulti",
      placeholder: "Filter by Product Category...",
      optionsKey: "productCategory",
      brandRef: { entity: "productCategory" },
      deriveSchema: true,
      derived: "productCategoryFilter",
      nullable: {
        field: "productCategoryPresenceFilter",
        label: "Product Category",
      },
    },
    {
      columnId: "productCategoryRemainder",
      kind: "multiselect",
      schemaRef: {
        module: "@cubby/schemas/expense-fields",
        export: "expenseProductCategoryRemainderSchema",
      },
      placeholder: "Filter by Product Category remainder...",
      deriveSchema: true,
      derived: "productCategoryRemainder",
      options: [
        { value: "productless", label: "No Product" },
        { value: "deleted_product", label: "Deleted Product" },
        { value: "uncategorized_product", label: "Product without category" },
        { value: "deleted_category", label: "Deleted Product Category" },
        { value: "unknown_refund", label: "Unidentified refund" },
        { value: "unclassified", label: "Unresolved receipt role" },
        { value: "no_principal", label: "No principal line" },
        { value: "unknown_allocation", label: "Unknown principal weights" },
      ],
    },
    {
      columnId: "spendingCategoryId",
      urlKey: "spendingCategory",
      field: "spendingCategoryId",
      optionsKey: "spendingCategory",
      derived: "spendingCategoryFilter",
      nullable: {
        field: "spendingCategoryPresenceFilter",
        label: "category",
      },
    },
    {
      columnId: "projectId",
      urlKey: "project",
      field: "projectId",
      optionsKey: "project",
      derived: "projectFilter",
      nullable: { field: "projectPresenceFilter", label: "project" },
    },
    {
      columnId: "outingId",
      urlKey: "outing",
      field: "outingId",
      optionsKey: "outing",
      deriveSchema: true,
    },
    {
      columnId: "productIdFilter",
      field: "productId",
      urlKey: "productId",
      wire: { kind: "param", name: "productId" },
      kind: "idMulti",
      placeholder: "Filter by product id...",
      brandRef: { entity: "product" },
      deriveSchema: true,
      stored: { columns: ["productId"] },
    },
    {
      columnId: "productId",
      urlKey: "product",
      field: "productPresenceFilter",
      kind: "presence",
      deriveSchema: true,
      options: presenceOptions("Has product"),
    },
    {
      columnId: "purchaseId",
      urlKey: "vendor",
      field: "vendorId",
      placeholder: "Filter by vendor...",
      optionsKey: "vendor",
      brandRef: { entity: "vendor" },
      deriveSchema: true,
      derived: true,
    },
    {
      columnId: "orderId",
      field: "orderIdPresenceFilter",
      kind: "presence",
      options: presenceOptions("Has order id"),
    },
    {
      columnId: "orderIdExact",
      field: "orderId",
      urlKey: "order",
      kind: "multiselect",
      placeholder: "Filter by order id...",
      derived: "orderId",
    },
    {
      columnId: "purchaserId",
      urlKey: "purchaser",
      label: "Purchaser",
      currentMember: true,
      deriveSchema: true,
      derived: true,
      // No purchaser: no Purchase, or one nothing resolves a purchaser for.
      nullable: { field: "purchaserIdPresenceFilter", label: "purchaser" },
      schemaDescription:
        "Effective purchaser of the Expense's Purchase: Ledger Party codes or @me. Values OR together. The presence filter's none matches expenses with no known purchaser.",
    },
    {
      // Expenses attributed to a ledger party (`ExpenseAttribution`).
      columnId: "ledgerPartyId",
      kind: "idMulti",
      placeholder: "Filter by attributed party...",
      brandRef: { entity: "ledgerParty" },
      currentMember: true,
    },
    {
      columnId: "purchaseIdFilter",
      field: "purchaseId",
      urlKey: "purchaseId",
      wire: { kind: "param", name: "purchaseId" },
      kind: "idMulti",
      placeholder: "Filter by purchase id...",
      brandRef: { entity: "purchase" },
      deriveSchema: true,
      stored: { columns: ["purchaseId"] },
    },
    ...relatedFilterTriplet({
      columnId: "related:expense.transactions",
      field: "financialTransactionSearch",
      urlKey: "related-financialTransaction",
      entity: "financialTransaction",
      label: "related purchase transactions",
      idColumnId: "financialTransactionId",
      presenceColumnId: "financialTransactionPresenceFilter",
    }),
  ],
});
