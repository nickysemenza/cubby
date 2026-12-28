import {
  FILTER_ANY,
  FILTER_NONE,
  MINE_FILTER,
} from "../../filter-sentinel-fields.js";
import { defineEntityPresentation } from "../definition.js";

export const expensePresentation = defineEntityPresentation({
  searchFacts: ["date", "cost"],
  titleField: "name",
  recordQualifierField: "vendor",
  domain: "finance",
  description: "The authoritative record of household spend.",
  emptyState: {
    title: "No expenses yet",
    description:
      "Log what you've bought (or plan to) to keep a project's running cost honest.",
    actionLabel: "New Expense",
  },
  sections: [
    {
      kind: "relation",
      id: "payment",
      title: "Payment",
      weight: "answer",
      relation: "transactions",
      filter: { descriptor: "expenseId" },
      columns: ["merchant", "accountId", "transactionDate", "amount", "status"],
      sort: { field: "transactionDate", direction: "desc" },
    },
    {
      kind: "report",
      id: "attribution-summary",
      title: "Who it counts toward",
      weight: "answer",
      report: "expense.attribution-summary",
    },
    {
      kind: "facts",
      id: "notes",
      title: "Notes",
      weight: "content",
      fields: ["notes", "url"],
    },
    {
      kind: "custom",
      id: "settlement",
      title: "In the same purchase",
      draws: ["report:expense.settlement"],
    },
    {
      kind: "relation",
      id: "expenses",
      title: "Cancelled by",
      relation: "expenses",
      filter: { descriptor: "offsetsExpenseId" },
      columns: ["name", "cost", "date"],
    },
    {
      kind: "relation",
      id: "inventory",
      title: "Received into inventory",
      relation: "inventory",
      filter: { descriptor: "sourceExpenseId" },
      columns: ["amount", "placement", "ownerLedgerPartyId", "verifiedAt"],
    },
    {
      kind: "relation",
      id: "emails",
      title: "Emails",
      relation: "emails",
      filter: { descriptor: "expenseId" },
      columns: ["receivedAt", "sender", "linkState"],
      sort: { field: "linkState", direction: "asc" },
    },
    {
      kind: "figures",
      id: "cost",
      title: "Cost",
      figures: [
        { title: "Cost", show: "field:cost" },
        { title: "Quantity", show: "field:productQuantity" },
      ],
    },
    {
      kind: "facts",
      id: "purchase",
      title: "Purchase",
      fields: [
        "purchaseId",
        "productId",
        "vendor",
        "orderId",
        "printedQuantity",
      ],
    },
    {
      kind: "facts",
      id: "purpose",
      title: "What it was for",
      fields: [
        "spendingCategoryId",
        "projectId",
        "outingId",
        "costType",
        "trade",
      ],
    },
    {
      kind: "facts",
      id: "line",
      title: "Receipt line",
      fold: "folded",
      fields: ["lineKind", "lineBasis", "economicRole", "future"],
    },
  ],
  sameOutput: [
    ["field:vendor", "records:vendor"],
    // The line this one cancels is always in the same purchase.
    ["report:expense.settlement", "relation:offsetsExpense"],
    // Facts of the product itself, which the Product link opens.
    [
      "field:productId",
      "records:inventory",
      "records:plantings",
      "records:plant",
    ],
  ],
  detail: {
    hero: {
      when: { field: "date", label: "Paid" },
      extraActions: ["receive"],
    },
    quickActions: ["receive"],
    quickFields: ["spendingCategoryId"],
  },
  list: {
    extraActions: ["receive"],
    quickActions: ["receive"],
    rowCommand: "receive",
    rail: [{ field: "cost", sub: "date", total: "sum" }],
    titleSubtitle: true,
    // A project page's embedded expense list: expenses with any allocation
    // share in a project its project filters select.
    scopes: {
      projectScope: { via: "allocationShares.project", filters: "project" },
    },
    // Opens on Mine (docs/guide/terminology.md); clearing it shows everyone.
    initialFilter: [{ id: "purchaserId", value: MINE_FILTER }],
    savedViews: [
      {
        id: "research-queue",
        label: "Research queue",
        description: "Spending lines missing Products or spending categories",
        filters: [
          {
            id: "dataGaps",
            value: ["expense_product_resolution", "expense_spending_category"],
          },
        ],
        sort: [{ id: "dataQuality", desc: false }],
      },
      {
        id: "suggested-categories",
        label: "Suggested categories",
        description:
          "Spending lines whose category is suggested or still needs review",
        filters: [
          { id: "spendingCategoryId", value: [FILTER_ANY] },
          { id: "dataGaps", value: ["expense_spending_category"] },
        ],
        sort: [{ id: "cost", desc: true }],
      },
      {
        id: "planned",
        label: "Planned",
        description: "Committed spend that hasn't happened yet",
        filters: [{ id: "future", value: "true" }],
        // Ascending, so the soonest lands first. Undated rows sort last on
        // Postgres's default NULLS LAST — no extra sort logic needed.
        sort: [{ id: "date", desc: false }],
      },
      {
        id: "unassigned",
        label: "Unassigned",
        description: "Spend never attributed to a project",
        // The `(none)` sentinel of the Project column's own picklist — the same
        // value a user gets by picking it by hand.
        filters: [{ id: "projectId", value: [FILTER_NONE] }],
      },
      {
        id: "unclassified",
        label: "Unclassified",
        description: "Trade 'other' with no cost recorded",
        filters: [
          { id: "trade", value: ["other"] },
          { id: "cost", value: "none" },
        ],
      },
      {
        id: "receipt-role-missing",
        label: "Receipt roles to review",
        description: "Expenses whose receipt role is still unresolved",
        filters: [{ id: "lineKind", value: ["unclassified"] }],
        sort: [{ id: "cost", desc: true }],
      },
      {
        id: "unattached",
        label: "Unattached",
        description: "Non-zero expenses with no Purchase attached",
        // Exclude $0 quantity-only discards and free acquisitions (whose
        // costSign is null) so the view surfaces only actual unattached spend.
        filters: [
          { id: "purchaseId", value: [FILTER_NONE] },
          { id: "costSign", value: ["positive", "negative"] },
        ],
      },
      {
        id: "goods-no-product",
        label: "Goods without a product",
        description: "Purchased items and tools not yet linked to a Product",
        // Narrowed to `principal` goods on purpose: services are labor and carry
        // no product by design, and tax/shipping/discount/fee lines structurally
        // can't hold one. Without both filters this reads as a far larger backlog
        // than it is, because correctly product-free rows dominate the count.
        //
        // `lineBasis` excludes the third never-satisfiable class: deposits,
        // balances and estimated materials/labor splits, which are slices of an
        // un-itemized total rather than gaps. Small by count but they dominate
        // the top of this cost-sorted list, because lump-sum structure
        // correlates with size — the largest purchases are the ones paid in
        // installments.
        filters: [
          { id: "lineKind", value: ["principal"] },
          { id: "lineBasis", value: ["item_line"] },
          { id: "costType", value: ["materials", "tools"] },
          { id: "productId", value: "none" },
        ],
        sort: [{ id: "cost", desc: true }],
      },
      {
        id: "legacy-goods",
        label: "Legacy goods lines",
        description: "Hand-entered goods with no product and no purchase",
        // `goods-no-product` plus the no-purchase sentinel: rows typed straight
        // into the ledger before the vendor roster existed, so there is no
        // receipt to promote a Product from. Worth triaging by hand rather than
        // batch-importing.
        filters: [
          { id: "lineKind", value: ["principal"] },
          { id: "lineBasis", value: ["item_line"] },
          { id: "costType", value: ["materials", "tools"] },
          { id: "productId", value: "none" },
          { id: "purchaseId", value: [FILTER_NONE] },
        ],
        sort: [{ id: "cost", desc: true }],
      },
      {
        id: "unknown-quantities",
        label: "Missing quantities",
        description: "Product-linked lines that prove a cost but not a count",
        // The editable half of the product list's view of the same name: that one
        // names the affected Products, this one selects the rows that actually
        // carry the writable field. It's the backlog behind the `+N?` cue on the
        // relationship summary tables, whose `unknownAcquisitionQuantityCount`
        // counts exactly these lines.
        //
        // No `lineKind`/`lineBasis`/`costType` narrowing, unlike `goods-no-product`
        // above — `product: has` already does that work. A quantity is only
        // meaningful once a line names a Product, and the tax/shipping/fee lines
        // those filters exist to exclude never carry one (every product-linked
        // Expense in the ledger is `principal`). Restating it would imply a
        // distinction the data doesn't have.
        filters: [
          { id: "productId", value: "has" },
          { id: "productQuantity", value: "none" },
          // A planned line has no count yet by construction, not by omission —
          // and the `+N?` cue skips it for the same reason.
          { id: "future", value: "false" },
        ],
        // Deliberately NOT mirroring the cue's `cost > 0`: no cost preset
        // expresses it (the closest, `credits`, is `costMax: 0`). The divergence
        // is refunds and $0 lines, which are worth quantifying too — so this view
        // is a superset of the cue, never a subset that hides work.
        sort: [{ id: "cost", desc: true }],
        // Visible by default, but visibility persists per user — someone who has
        // hidden Quantity would otherwise land on a list selected on an invisible
        // signal, with the one field they came to edit missing.
        layout: {
          columnVisibility: { productQuantity: true },
        },
      },
    ],
    totals: [
      {
        id: "cost",
        label: "Ledger cost",
        keys: ["cost"],
        format: "currency",
        group: true,
      },
    ],
    views: [
      "table",
      {
        kind: "slot",
        id: "calendar",
        label: "Calendar",
        searchKeys: ["period", "calendarDate"],
      },
      {
        kind: "slot",
        id: "analytics",
        label: "Analytics",
        searchKeys: [
          "analyzeRows",
          "analyzeColumns",
          "analyzeMetric",
          "analyzeCompare",
          "analyzeShow",
        ],
      },
    ],
  },
  edit: {
    sections: [
      {
        id: "classification",
        title: "Classification",
        fields: ["spendingCategoryId", "economicRole"],
      },
      {
        id: "currency",
        title: "Currency",
        fields: ["sourceCurrency", "sourceCostMinor"],
      },
      { id: "sharing", title: "Sharing", fields: ["beneficiaries", "funders"] },
      {
        id: "details",
        title: "Details",
        fields: [
          "cost",
          "lineKind",
          "lineBasis",
          "costType",
          "trade",
          "url",
          "notes",
          "future",
          "productQuantity",
          "vendor",
          "orderId",
        ],
      },
      {
        id: "schedule",
        title: "Schedule",
        fields: ["date"],
      },
      {
        id: "evidence",
        title: "Evidence",
        fields: ["sourceClaims"],
      },
    ],
    // Mirrors the capture dialog's old hand-rolled behavior: a line with a
    // product picked has no separate "line kind" (it IS the product's
    // purchase), and a quantity is only meaningful once a product is set.
    hiddenWhen: [
      { field: "productId", present: true, fields: ["lineKind"] },
      { field: "productId", present: false, fields: ["productQuantity"] },
    ],
  },
});
