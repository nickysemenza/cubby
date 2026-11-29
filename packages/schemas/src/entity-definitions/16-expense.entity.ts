import { defineEdge } from "./edges";
import { borrowedImagesField } from "./image-fields";
import { historicalDateRangePresets } from "../date-range";
import { idField, readOnly, timestampField } from "./field-policy";
import { expenseBeneficiaryResult } from "../expense-beneficiaries";
import { EXPENSE_BENEFICIARY_INPUTS } from "./beneficiary-inputs";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { expenseChildren } from "../child-tables/expense.js";
import { spendingCategoryAllocationsSchema } from "@cubby/schemas/spending-classification";
import { financialTransactionShortcode } from "../identifier-fields";
import { spendingCategoryShortcode } from "../identifier-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { selectControlOptions } from "./select-control-options.js";
import { plainDate } from "@cubby/schemas/base-entity";
import {
  costTypeSchema,
  signedProductQuantity,
  expenseEconomicRoleSchema,
} from "@cubby/schemas/expense-fields";
import {
  EXPENSE_LINE_ROLE_EVIDENCE_FIELDS,
  EXPENSE_LINE_ROLE_RULES,
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import {
  expenseShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  vendorShortcode,
} from "../identifier-fields.js";
import { imageUrlSummary } from "@cubby/schemas/image-summary";
import { ledgerAttributions } from "@cubby/schemas/ledger-party-fields";
import {
  ledgerSourceClaims,
  ledgerSourceClaimsOut,
} from "@cubby/schemas/ledger-transfer-fields";
import { wholeCentAmount } from "@cubby/schemas/money";
import { TRADE_SUGGEST_RULE, tradeSchema } from "@cubby/schemas/task-fields";
import { FILTER_NONE } from "../filter-sentinel-fields.js";
import { z } from "zod";
import { optionalProjectAllocationsSchema } from "@cubby/schemas/field-resolution";
export const { definition, readSchemas } = defineEntityModel({
  key: "expense",
  edges: [
    defineEdge({
      key: "ImportSourceProduct.expenseId",
      from: "row:ImportSourceProduct",
      to: "expense",
      cardinality: "one",
      inverse: {
        key: "expense.incoming.ImportSourceProduct.expenseId",
        from: "expense",
        to: "row:ImportSourceProduct",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "ImportSourceProduct.expenseId",
        constrained: true,
      },
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      fromEnd: {
        role: "reference",
        label: "target",
        description: "The referenced record.",
        liveness: {
          kind: "must-target-live",
        },
      },
      toEnd: {
        role: "metadata",
        label: "receipt lines",
        description:
          "The receipt line refers to its current editable Expense; the Expense owns its Product.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "A deleted Expense remains the historical receipt target and contributes no current Product claim.",
        },
      },
      policies: {
        from: {
          delete: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
        to: {
          delete: {
            kind: "disposition",
            disposition: {
              code: "preserve-receipt-line-history",
              effect: "preserve",
              description:
                "Deleting an Expense retains its historical receipt reference so an identity-only association cannot revive a cleared Product claim.",
            },
            handler: null,
            order: 0,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
    defineEdge({
      key: "ExpenseAttribution.expenseId",
      from: "row:ExpenseAttribution",
      to: "expense",
      cardinality: "one",
      inverse: {
        key: "expense.incoming.ExpenseAttribution.expenseId",
        from: "expense",
        to: "row:ExpenseAttribution",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "ExpenseAttribution.expenseId",
        constrained: true,
      },
      ownership: {
        kind: "column",
        column: "ExpenseAttribution.expenseId",
      },
      fromEnd: {
        role: "reference",
        label: "target",
        description: "The referenced record.",
        liveness: {
          kind: "must-target-live",
        },
      },
      toEnd: {
        role: "composition",
        label: "party shares",
        description:
          "Unitless beneficiary or initial-funder weights that allocate this Expense without storing money.",
        liveness: {
          kind: "must-target-live",
        },
      },
      policies: {
        from: {
          delete: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
        to: {
          delete: {
            kind: "disposition",
            disposition: {
              code: "soft-delete-attributions",
              effect: "soft-delete",
              description:
                "Deleting an Expense removes its unitless beneficiary and initial-funder shares; no money exists on those child rows.",
            },
            handler: null,
            order: 1,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
    defineEdge({
      key: "LedgerSourceClaim.expenseId",
      from: "row:LedgerSourceClaim",
      to: "expense",
      cardinality: "one",
      inverse: {
        key: "expense.incoming.LedgerSourceClaim.expenseId",
        from: "expense",
        to: "row:LedgerSourceClaim",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "LedgerSourceClaim.expenseId",
        constrained: true,
      },
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      fromEnd: {
        role: "reference",
        label: "target",
        description: "The referenced record.",
        liveness: {
          kind: "must-target-live",
        },
      },
      toEnd: {
        role: "metadata",
        label: "import source references",
        description:
          "Durable external identity proving which normalized source row became this Expense.",
        liveness: {
          kind: "must-target-live",
        },
      },
      policies: {
        from: {
          delete: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
        to: {
          delete: {
            kind: "disposition",
            disposition: {
              code: "soft-delete-source-references",
              effect: "soft-delete",
              description:
                "Deleting an Expense retires the normalized import references that identify that ledger row.",
            },
            handler: null,
            order: 2,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
    defineEdge({
      key: "expense/EntityExternalId.entityId",
      from: "row:EntityExternalId",
      to: "expense",
      cardinality: "one",
      inverse: {
        key: "expense.incoming.EntityExternalId.entityId",
        from: "expense",
        to: "row:EntityExternalId",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "EntityExternalId.entityId",
        constrained: true,
        partition: {
          column: "EntityExternalId.entityKind",
          value: "expense",
        },
      },
      ownership: {
        kind: "identity",
        column: "EntityExternalId.entityId",
      },
      fromEnd: {
        role: "reference",
        label: "target",
        description: "The referenced record.",
        liveness: {
          kind: "must-target-live",
        },
      },
      toEnd: {
        role: "metadata",
        label: "external ids",
        description:
          "An identifier another system gives this record (an ASIN, a barcode, a settlement reference, a Notion page); says nothing about ownership or spend.",
        liveness: {
          kind: "must-target-live",
        },
      },
      policies: {
        from: {
          delete: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
        to: {
          delete: {
            kind: "disposition",
            disposition: {
              code: "soft-delete-metadata",
              effect: "soft-delete",
              description:
                "Outside identifiers (a Notion page, a Drive folder) are soft-deleted with the record, releasing them to be recorded again.",
            },
            handler: null,
            order: 3,
          },
          merge: {
            kind: "unsupported",
            reason: "This operation is not exposed for this endpoint.",
          },
        },
      },
    }),
  ],

  names: { singular: "Expense", plural: "Expenses" },
  route: {
    listColumns: {
      module: "~/features/expense/list-columns",
      export: "expenseListOverride",
    },
    listReadProjection: {
      module: "~/features/expense/list-read",
      export: "expenseListReadProjection",
    },
    basePath: "finance/expenses",
  },
  table: "Expense",
  children: expenseChildren,
  identifiers: { brand: "ExpenseId", shortcode: "EXP-" },
  presentation: {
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
    icons: {
      phosphor: "Receipt",
      sfSymbol: "dollarsign.circle",
      emoji: "💸",
    },
    detail: {
      summary: [
        {
          kind: "fields",
          id: "cost-line",
          title: "Cost & line",
          fields: ["cost", "lineKind", "date"],
        },
        {
          kind: "records",
          id: "product",
          title: "Product",
          viewKey: "relation:product",
        },
        {
          kind: "fields",
          id: "quantity",
          title: "Quantity",
          fields: ["productQuantity"],
        },
        {
          kind: "records",
          id: "purchase",
          title: "Purchase",
          viewKey: "relation:purchase",
        },
        {
          kind: "fields",
          id: "spending-category",
          title: "Spending category",
          fields: ["spendingCategoryId"],
        },
        {
          kind: "fields",
          id: "project-allocation",
          title: "Project allocation",
          fields: ["projectAllocations"],
        },
        {
          kind: "report",
          id: "settlement",
          title: "Settlement",
          slot: "expense.settlement",
        },
        {
          kind: "report",
          id: "household-attribution",
          title: "Household attribution",
          slot: "expense.attribution-summary",
        },
      ],

      hero: {
        when: { field: "date", label: "Paid" },
        extraActions: ["receive"],
      },
      quickActions: ["receive"],
      quickFields: ["spendingCategoryId"],
      omitRelations: {
        transactions:
          "The settlement slot renders the transactions that settle this expense.",
      },
      sections: [
        {
          kind: "fields",
          id: "overview",
          title: "Record",
          fields: [
            "spendingCategoryId",
            "economicRole",
            "name",
            "projectId",
            "productId",
          ],
        },
        {
          kind: "fields",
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
          kind: "fields",
          id: "schedule",
          title: "Schedule",
          fields: ["date"],
        },
        {
          kind: "fields",
          id: "purchase",
          title: "Purchase",
          fields: ["purchaseId"],
        },
        {
          kind: "slot",
          id: "settlement",
          title: "Settlement",
        },
      ],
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
      savedViews: [
        {
          id: "research-queue",
          label: "Research queue",
          description: "Spending lines missing Products or spending categories",
          filters: [
            {
              id: "dataGaps",
              value: [
                "expense_product_resolution",
                "expense_spending_category",
              ],
            },
          ],
          sort: [{ id: "dataQuality", desc: false }],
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
          description: "Expenses with no Purchase attached",
          // The Purchase column keeps the vendor URL filter despite its new field ID.
          filters: [{ id: "purchaseId", value: [FILTER_NONE] }],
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
  },
  model: {
    fields: [
      {
        display: { detail: false, list: false },
        key: "bookingTransactionCode",
        kind: "text",
        nullable: true,
        validation: readOnly(
          financialTransactionShortcode.nullable().default(null),
        ),
      },
      {
        key: "spendingCategoryId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "spendingCategory" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
          suggest: {
            basis: ["name", "vendor", "productId", "notes", "lineKind"],
            financeReview: { context: "finance" },
          },
        },
        display: {
          columnGroup: "Booking",
          columnLabel: "Category",
          renderer: { detail: "expense-spending-category" },
          mobile: { slot: "meta", priority: 19 },
        },
        resolution: {
          reset: { spendingCategoryId: null },
          resetSource: "expenseCategory",
          redundancy: "eligible",
        },
        explanation: {
          evidence: { kind: "category", allocated: true },
          ruleId: "expense.effective-spending-category",
          description:
            "An explicit Expense category wins over contextual defaults, Product Category mappings, and the stored Purchase fallback. Shared adjustments use the principal lines' category allocation.",
          projections: {
            list: "spendingCategoryId",
            detail: "spendingCategoryId",
            summary: "spendingCategoryId",
          },
          sourceDependencies: [
            {
              path: "fields.spendingCategoryId.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.spendingCategoryId.current.assignment.value",
              label: "Stored override",
            },
          ],
        },
        validation: {
          read: spendingCategoryShortcode.nullable().default(null),
          create: spendingCategoryShortcode.nullable().default(null),
          update: spendingCategoryShortcode.nullable().optional(),
        },
      },
      {
        display: { detail: false, list: false },
        key: "spendingCategoryName",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "economicRole",
        kind: "enum",
        control: {
          kind: "select",
          options: [
            {
              value: "vendor",
              label: "Vendor charge",
              glyph: { phosphor: "Storefront", sfSymbol: "storefront" },
            },
            {
              value: "reimbursement",
              label: "Reimbursement",
              color: "category-2",
              glyph: {
                phosphor: "HandCoins",
                sfSymbol: "dollarsign.arrow.circlepath",
              },
            },
          ],
        },
        display: {
          columnGroup: "Booking",
          columnLabel: "Role",
          // Vendor on most rows.
          listHidden: true,
          optionRole: "category",
          optionColor: "domain-finance",
        },
        validation: {
          read: expenseEconomicRoleSchema.default("vendor"),
          create: expenseEconomicRoleSchema.default("vendor"),
          update: expenseEconomicRoleSchema.optional(),
        },
      },
      {
        display: { detail: false, list: false },
        key: "spendingCategoryAllocations",
        kind: "json",
        validation: readOnly(spendingCategoryAllocationsSchema.optional()),
      },
      {
        display: { detail: false, list: false },
        key: "projectAllocations",
        kind: "json",
        validation: readOnly(optionalProjectAllocationsSchema),
      },
      {
        key: "name",
        kind: "text",
        control: { kind: "text", placeholder: "What did you buy?" },
        display: { standard: "name" },
        validation: {
          read: z.string().min(1),
          create: z.string().min(1),
          update: z.string().min(1).optional(),
        },
      },
      {
        key: "cost",
        kind: "number",
        nullable: true,
        control: {
          kind: "number",
          renderer: "money",
        },
        display: {
          columnGroup: "Booking",
          columnBar: true,
          format: "currency",
          mobile: { slot: "trailing", priority: 1 },
        },
        validation: {
          read: wholeCentAmount.describe("Dollars").nullable(),
          create: wholeCentAmount.nullable().default(null),
          update: wholeCentAmount.nullable().optional(),
        },
      },
      {
        key: "date",
        kind: "date",
        nullable: true,
        control: {
          kind: "date",
          initial: "today",
          // Optional while the cost is unknown; `validateExpenseDate` owns
          // the cost/date pairing.
          required: false,
        },
        display: {
          columnGroup: "Booking",
          format: "plainDate",
          mobile: { slot: "subtitle", priority: 15 },
        },
        validation: {
          read: plainDate.nullable(),
          create: plainDate.nullable(),
          update: plainDate.nullable().optional(),
        },
      },
      {
        key: "lineKind",
        kind: "enum",
        control: {
          kind: "select",
          options: selectControlOptions.expenseLineKind,
          suggest: {
            basis: [...EXPENSE_LINE_ROLE_EVIDENCE_FIELDS],
            allowNone: true,
            // Changes which line contributes principal versus fee/tax accounting.
            apply: "review",
            rules: [EXPENSE_LINE_ROLE_RULES],
          },
        },
        display: {
          columnGroup: "Booking",
          // Principal or Unclassified on most rows.
          listHidden: true,
          width: "md",
          mobile: { slot: "meta", priority: 18 },
        },
        validation: {
          read: expenseLineKindSchema.describe(
            "Receipt role. Principal lines are purchased items or services; unclassified means the evidence has not established a role.",
          ),
          create: expenseLineKindSchema.optional(),
          update: expenseLineKindSchema.optional(),
        },
      },
      {
        key: "lineBasis",
        kind: "enum",
        control: {
          kind: "select",
          options: selectControlOptions.expenseLineBasis,
        },
        display: { columnGroup: "Booking", listHidden: true, width: "md" },
        validation: {
          read: expenseLineBasisSchema.describe(
            "Whether this row is a line item or a slice of a total that was never itemized. 'allocation' means the money was cut by payment schedule (a deposit and a balance on one order) or by an estimated materials/labor split of a lump-sum contract — such a row can never carry a productId, and its costType may be an estimate rather than a vendor-stated fact.",
          ),
          create: expenseLineBasisSchema.default("item_line"),
          update: expenseLineBasisSchema.optional(),
        },
      },
      {
        key: "costType",
        kind: "enum",
        control: {
          kind: "select",
          options: selectControlOptions.costType,
          suggest: {
            basis: ["name", "productId", "vendor"],
            rules: [
              `You are a project-expense classification assistant. Given an expense name and its available context, determine the most appropriate cost type.

Rules:
1. A consumed or installed physical good is "materials".
2. Durable goods that outlast the job and aren't consumed or installed by it are "tools", including equipment, cases, and accessories.
3. Paid labor, delivery fees, permits, and other non-material charges are "services".`,
            ],
          },
        },
        display: {
          columnGroup: "Booking",
          mobile: { slot: "meta", priority: 20 },
        },
        explanation: {
          evidence: { kind: "scalar", allocated: true },
          ruleId: "expense.effective-cost-type",
          description:
            "An item line's cost type is its own. A tax, shipping, or fee line follows the items it was charged on, unless it names its own trade.",
          projections: {
            list: "costType",
            detail: "costType",
            summary: "costType",
          },
          sourceDependencies: [
            {
              path: "fields.costType.current.assignment.value",
              label: "Stored value",
            },
          ],
        },
        validation: {
          read: costTypeSchema,
          create: costTypeSchema,
          update: costTypeSchema.optional(),
        },
      },
      {
        key: "trade",
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          options: selectControlOptions.trade,
          suggest: {
            basis: ["name", "notes", "productId", "vendor", "projectId"],
            rules: [TRADE_SUGGEST_RULE],
          },
        },
        display: {
          columnGroup: "Booking",
          width: "sm",
          mobile: { slot: "meta", priority: 60 },
        },
        resolution: {
          reset: { trade: null },
          resetSource: "expenseInheritance",
          redundancy: "eligible",
        },
        explanation: {
          evidence: { kind: "contextTrade", allocated: true },
          ruleId: "expense.effective-trade",
          description:
            "An expense trade override wins. Otherwise an item line uses its purchase default trade, then its effective project's default trade, and a tax, shipping, or fee line follows the items it was charged on.",
          projections: {
            list: "trade",
            detail: "trade",
            summary: "trade",
          },
          sourceDependencies: [
            {
              path: "fields.trade.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.trade.current.assignment.value",
              label: "Stored override",
            },
          ],
        },
        validation: {
          read: tradeSchema.nullable(),
          create: tradeSchema.nullable().default(null),
          update: tradeSchema.nullable().optional(),
        },
      },
      {
        key: "url",
        kind: "text",
        nullable: true,
        control: { kind: "text", renderer: "url" },
        display: { columnGroup: "Evidence", width: "xs" },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      {
        key: "notes",
        kind: "text",
        nullable: true,
        control: { kind: "textarea" },
        display: { columnGroup: "Evidence", width: "xl" },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      {
        key: "future",
        kind: "boolean",
        control: { kind: "checkbox" },
        display: {
          columnGroup: "Booking",
          // False on most rows; the Future filter finds planned spend.
          listHidden: true,
          mobile: { slot: "meta", priority: 50 },
        },
        validation: {
          read: z.boolean(),
          create: z.boolean().default(false),
          update: z.boolean().optional(),
        },
      },
      {
        key: "projectId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "project" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
          // Moves spend into a Project: a guess, never written automatically.
          suggest: {
            basis: ["name", "vendor", "productId", "date"],
            apply: "offer",
          },
        },
        display: {
          columnGroup: "Links",
          renderer: { detail: "expense-project" },
          width: "md",
          mobile: { slot: "meta", priority: 40, interactive: true },
        },
        resolution: {
          reset: { projectId: null },
          resetSource: "expenseInheritance",
          redundancy: "eligible",
        },
        explanation: {
          evidence: { kind: "contextProject", allocated: true },
          ruleId: "expense.effective-project",
          description:
            "A principal expense project override wins; otherwise the expense uses its purchase's default project, then Household for food or Unassigned. Purchase-level adjustments are allocated across the purchase's principal project totals.",
          projections: {
            list: "projectId",
            detail: "projectId",
            summary: "projectId",
          },
          sourceDependencies: [
            {
              path: "fields.projectId.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.projectId.current.assignment.value",
              label: "Stored override",
            },
          ],
        },
        validation: {
          read: projectShortcode.nullable(),
          create: projectShortcode.nullable().default(null),
          update: projectShortcode.nullable().optional(),
        },
      },
      {
        key: "productId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "product" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
          // Sets a Product's cost basis from name and vendor alone: a guess only.
          suggest: { basis: ["name", "vendor"], apply: "offer" },
        },
        display: {
          columnGroup: "Links",
          width: "md",
          mobile: { slot: "meta", priority: 45, interactive: true },
        },
        validation: {
          read: productShortcode
            .describe(
              "Optional link to the product this expense bought. A negative-cost expense on the same product records an exit (sale, return, or a 0-cost disposal).",
            )
            .nullable(),
          create: productShortcode.nullable().default(null),
          update: productShortcode.nullable().optional(),
        },
      },
      {
        key: "productQuantity",
        kind: "number",
        nullable: true,
        control: { kind: "number" },
        display: {
          columnGroup: "Links",
          columnLabel: "Quantity",
          // One on most product-linked rows.
          listHidden: true,
          width: "sm",
          mobile: { slot: "meta", priority: 47, interactive: true },
        },
        validation: {
          read: signedProductQuantity
            .describe(
              'Product units covered by this expense; fractional values are allowed (half a coil thrown away is -0.5). Null means the receipt does not establish quantity. Signed: money direction wins, so a positive-cost line is an acquisition of |qty| and a negative-cost line is an exit of |qty|. On a $0 line the sign IS the fact — a positive quantity is a free acquisition (promo pack, bundled accessory), a negative quantity is a discard/write-off. Zero is legal ONLY on a negative-cost line and means money came back but no unit left — a price concession with the item kept (Amazon "Account adjustment", a partial refund for shipping damage). Prefer 0 over null there: null says the count is unknown and gets reported as data-entry debt. A positive quantity with cost null and no date records a historical acquisition whose price and date are unknown; it counts toward expected quantity but is never a price sample and never creates stock.',
            )
            .nullable(),
          create: signedProductQuantity
            .nullable()
            .default(null)
            .describe(
              'Product units covered by this expense; fractional values are allowed (half a coil thrown away is -0.5). Null means the receipt does not establish quantity. Signed: money direction wins, so a positive-cost line is an acquisition of |qty| and a negative-cost line is an exit of |qty|. On a $0 line the sign IS the fact — a positive quantity is a free acquisition (promo pack, bundled accessory), a negative quantity is a discard/write-off. Zero is legal ONLY on a negative-cost line and means money came back but no unit left — a price concession with the item kept (Amazon "Account adjustment", a partial refund for shipping damage). Prefer 0 over null there: null says the count is unknown and gets reported as data-entry debt. A positive quantity with cost null and no date records a historical acquisition whose price and date are unknown; it counts toward expected quantity but is never a price sample and never creates stock.',
            ),
          update: signedProductQuantity.nullable().optional(),
        },
      },
      {
        audit: false,
        key: "vendor",
        kind: "text",
        nullable: true,
        control: {
          kind: "specialized",
          renderer: "vendor-name",
          suggest: {
            basis: ["name", "notes", "orderId"],
            backedBy: [
              { column: "purchaseId" },
              { entity: "purchase", column: "vendorId", via: "purchaseId" },
            ],
          },
        },
        display: { list: false },
        provenance: { kind: "relation", sources: [{ entity: "vendor" }] },
        explanation: {
          ruleId: "expense.vendor",
          description:
            "Vendor is resolved from the live purchase linked to this expense.",
          readPath: "vendor",
          sourceDependencies: [
            { path: "purchaseId", label: "Linked purchase" },
          ],
        },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      {
        audit: false,
        key: "orderId",
        semanticRole: "externalIdentifier",
        kind: "text",
        nullable: true,
        control: { kind: "text" },
        display: {
          readFields: ["vendor", "orderUrl"],
          columnGroup: "Links",
          listHidden: true,
        },
        provenance: {
          kind: "relation",
          sources: [{ entity: "purchase", relation: "purchase" }],
        },
        explanation: {
          ruleId: "expense.order-id",
          description:
            "Order number is resolved from the live purchase linked to this expense.",
          readPath: "orderId",
          sourceDependencies: [
            { path: "purchaseId", label: "Linked purchase" },
          ],
        },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      {
        key: "purchaseId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "purchase" },
        control: { kind: "specialized", renderer: "entity-select" },
        display: {
          readFields: [
            "vendor",
            "orderId",
            "purchaseDisplayLabel",
            "purchaseDate",
          ],
          columnGroup: "Links",
          labelPath: "purchaseDisplayLabel",
        },
        validation: {
          read: purchaseShortcode.nullable(),
          create: purchaseShortcode.nullable().default(null),
          update: purchaseShortcode.nullable().optional(),
        },
      },
      {
        key: "effectiveBeneficiaries",
        kind: "json",
        storedKey: "beneficiaryResult",
        storedPath: ["portions"],
        display: { detail: false, list: false },
        provenance: {
          kind: "derived",
          sources: [{ label: "Beneficiary policy" }],
        },
        explanation: {
          ruleId: "expense.effective-beneficiaries",
          description:
            "Recorded beneficiaries win; otherwise paying-account ownership, the effective purchaser and Household supply relative portions. Unpriced lines retain recorded identities only. Monetary allocation remains live.",
          sourceDependencies: [
            {
              path: "storedResult.evidence",
              label: "Published portions and contributor references",
            },
          ],
        },
        validation: readOnly(
          expenseBeneficiaryResult.shape.portions.nullable(),
        ),
      },
      {
        audit: false,
        display: { detail: false, list: false },
        key: "beneficiaries",
        collection: { key: ["partyId"] },
        kind: "json",
        control: { kind: "specialized", renderer: "ledger-attributions" },
        provenance: {
          kind: "relation",
          sources: [{ label: "Ledger attributions" }],
        },
        explanation: {
          ruleId: "expense.beneficiaries",
          description:
            "Beneficiaries are the live beneficiary attributions recorded for this expense; deleted parties remain visible as unresolved attribution rows.",
          resolver: "expenseAttribution",
          readPath: "beneficiaries",
          sourceDependencies: [
            { path: "beneficiaries", label: "Beneficiary attributions" },
          ],
        },
        validation: {
          read: ledgerAttributions,
          create: ledgerAttributions.nullable().default([]),
          update: ledgerAttributions.nullable().optional(),
        },
      },
      {
        audit: false,
        display: { detail: false, list: false },
        key: "funders",
        collection: { key: ["partyId"] },
        kind: "json",
        control: { kind: "specialized", renderer: "ledger-attributions" },
        provenance: {
          kind: "relation",
          sources: [{ label: "Ledger attributions" }],
        },
        explanation: {
          ruleId: "expense.funders",
          description:
            "Funders are the live funder attributions recorded for this expense; deleted parties remain visible as unresolved attribution rows.",
          resolver: "expenseAttribution",
          readPath: "funders",
          sourceDependencies: [
            { path: "funders", label: "Funder attributions" },
          ],
        },
        validation: {
          read: ledgerAttributions,
          create: ledgerAttributions.nullable().default([]),
          update: ledgerAttributions.nullable().optional(),
        },
      },
      {
        audit: false,
        display: { detail: false, list: false },
        key: "sourceClaims",
        semanticRole: "externalIdentifier",
        kind: "json",
        control: {
          kind: "specialized",
          renderer: "structured-field",
        },
        provenance: {
          kind: "relation",
          sources: [{ label: "Source claims" }],
        },
        explanation: {
          ruleId: "expense.source-claims",
          description:
            "Source claims preserve the imported or recorded evidence attached to this expense.",
          readPath: "sourceClaims",
          sourceDependencies: [
            { path: "sourceClaims", label: "Recorded source claims" },
          ],
        },
        validation: {
          read: ledgerSourceClaimsOut,
          create: ledgerSourceClaims.nullable().default([]),
          update: ledgerSourceClaims.nullable().optional(),
        },
      },
      idField(expenseShortcode),
      {
        display: { detail: false, list: false },
        key: "purchaseDate",
        kind: "date",
        nullable: true,
        validation: readOnly(plainDate.nullable()),
      },
      {
        display: {},
        key: "purchaseDisplayLabel",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      {
        display: { detail: false, list: false },
        key: "vendorId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "vendor" },
        validation: readOnly(vendorShortcode.nullable()),
      },
      {
        display: { detail: false, list: false },
        key: "vendorLogo",
        kind: "json",
        nullable: true,
        validation: readOnly(imageUrlSummary.nullable()),
      },
      {
        display: { detail: false, list: false },
        key: "orderUrl",
        kind: "text",
        nullable: true,
        validation: readOnly(z.url().nullable()),
      },
      {
        display: { detail: false, list: false },
        key: "projectName",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      {
        display: { detail: false, list: false },
        key: "productName",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      timestampField("createdAt", { detail: false, list: false }),
      timestampField("updatedAt", { detail: false, list: false }),
      borrowedImagesField([
        { entity: "product", relation: "product" },
        { entity: "purchase", relation: "purchase" },
      ]),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
    ],
    storage: [
      "bookingTransactionCode",
      "spendingCategoryId",
      {
        key: "economicRole",
        specialized: "enum:economicRole",
        defaultValue: "vendor",
      },
      {
        key: "id",
        specialized: "primary-key:ExpenseId",
      },
      { key: "shortcode", specialized: "shortcode" },
      "name",
      { key: "cost", specialized: "minor-unit-money" },
      "date",
      {
        key: "lineKind",
        defaultValue: "'unclassified'",
        specialized: "enum:lineKind",
      },
      {
        key: "lineBasis",
        defaultValue: "'item_line'",
        specialized: "enum:lineBasis",
      },
      { key: "costType", specialized: "enum:costType" },
      { key: "trade", specialized: "enum:trade" },
      "url",
      "notes",
      { key: "future", defaultValue: false },
      "projectId",
      "productId",
      { key: "productQuantity", specialized: "double-precision" },
      "purchaseId",
      { key: "createdAt" },
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
    ],

    stored: {
      beneficiaryResult: {
        compute: "expense.beneficiaries",
        snapshotSource: {
          table: "ExpenseReadSnapshot",
          value: "beneficiaryResult",
          computedAt: "beneficiaryResultComputedAt",
          decidedBy: "beneficiaryResultDecision",
          storage: "json",
          sort: "beneficiaryResultSort",
        },
        publishes: "derivedValue",
        resultSchema: expenseBeneficiaryResult,
        inputs: EXPENSE_BENEFICIARY_INPUTS,
      },
    },
    rows: {
      attributions: {
        label: "Attributions",
        path: [{ edge: "ExpenseAttribution.expenseId", direction: "incoming" }],
      },
      // The expense's computed allocation shares, one per project, spending
      // category, trade and cost type it splits into.
      allocationShares: {
        label: "Allocation shares",
        repository: {
          project: { reference: "project" },
          spendingCategory: { reference: "spendingCategory" },
          productCategory: { reference: "productCategory" },
          productCategoryRemainder: "text",
          trade: "text",
          costType: "text",
        },
      },
    },
    derived: {
      // The allocated spending categories' names.
      spendingCategoryId: { type: "text" },
      // The effective project's name.
      projectId: { type: "text" },
      productId: { via: "product" },
      purchaseId: { via: "purchase.vendor" },
      orderId: { via: "purchase.orderId" },
      costSign: { type: "enum", options: ["negative", "positive"] },
      // Belongs to a disposal Purchase (a relationship, not a negative line).
      disposalPurchase: { type: "boolean" },
      ledgerPartyId: { via: "attributions.ledgerParty" },
      // All four match on the same allocation share.
      projectFilter: { via: "allocationShares.project" },
      spendingCategoryFilter: { via: "allocationShares.spendingCategory" },
      productCategoryFilter: { via: "allocationShares.productCategory" },
      productCategoryRemainder: {
        via: "allocationShares.productCategoryRemainder",
      },
      tradeFilter: { via: "allocationShares.trade" },
      costTypeFilter: { via: "allocationShares.costType" },
    },
    sort: {
      fields: [
        "date",
        "name",
        "cost",
        "lineKind",
        "productQuantity",
        "costType",
        "trade",
        "spendingCategoryId",
        "projectId",
        "productId",
        "purchaseId",
        "orderId",
        "createdAt",
        "updatedAt",
      ],
    },
    grouping: ["costType"],
    intents: {
      fields: {
        capture: [
          "name",
          "lineKind",
          "cost",
          "date",
          "future",
          "projectId",
          "productId",
          "productQuantity",
          "vendor",
          "orderId",
          "trade",
          "costType",
          "beneficiaries",
          "funders",
        ],
        full: [
          "spendingCategoryId",
          "economicRole",
          "name",
          "lineKind",
          "lineBasis",
          "cost",
          "date",
          "future",
          "projectId",
          "productId",
          "productQuantity",
          "vendor",
          "orderId",
          "trade",
          "costType",
          "beneficiaries",
          "funders",
          "url",
          "notes",
          "sourceClaims",
        ],
        planned: ["name", "cost", "date"],
        cost: ["cost"],
        date: ["date"],
        project: ["projectId"],
        product: ["productId"],
        // "Mark purchased" — settles a planned expense in one write: final
        // cost, actual date (defaults to today), and a chance to correct the
        // project/cost type/trade/notes/vendor now that it actually
        // happened. `future: false` is fixed in the editing registry's
        // `buildData`, not listed here, because it's never user-edited.
        settle: [
          "cost",
          "date",
          "projectId",
          "costType",
          "trade",
          "notes",
          "vendor",
          "orderId",
        ],
      },
      create: ["capture", "full"],
      update: [
        "full",
        "planned",
        "cost",
        "date",
        "project",
        "product",
        "settle",
      ],
    },
  },
  fields: {
    create: {
      module: "@cubby/schemas/project",
      export: "expenseCreateInput",
    },

    list: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawExpenseListItemOut",
    },
    detail: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawExpenseOut",
    },

    mcpList: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawExpenseListItemOut",
    },
    mcpDetail: {
      module: "@cubby/schemas/work-raw-read",
      export: "rawExpenseOut",
    },
  },
  storage: {
    indexes: [
      { on: ["date"] },
      { on: ["costType"] },
      { on: ["lineKind"] },
      // Transaction coverage reads a transaction's booked lines by code many
      // times per row; unindexed, a financial transaction list page took ~600 ms.
      { on: ["bookingTransactionCode"] },
      { trigram: "name" },
    ],
    checks: [
      {
        name: "Expense_date_cost_check",
        sql: "{date} IS NOT NULL OR {cost} IS NULL OR {cost} = 0",
      },
      {
        name: "Expense_live_charge_assignment_check",
        sql: "{deletedAt} IS NOT NULL OR {lineKind} IN ('principal', 'unclassified') OR ({projectId} IS NULL AND {purchaseId} IS NOT NULL)",
      },
      {
        name: "Expense_cost_minor_range_check",
        sql: "{cost} IS NULL OR abs({cost}) <= 100000000000000",
      },
      // Signed; zero only where the money is known to be negative — see the
      // ledger rule on `productQuantity`.
      //
      // The `cost IS NOT NULL` guard is load-bearing and is NOT redundant with
      // `cost < 0`. A CHECK rejects only on FALSE, and for an unclassified row
      // `NULL < 0` is NULL, so `(0 <> 0 OR NULL)` is NULL and the row would be
      // ADMITTED — quietly allowing the one shape the rule above forbids. The
      // guard collapses that NULL to FALSE.
      {
        name: "Expense_productQuantity_check",
        sql: "{productQuantity} IS NULL OR ({productId} IS NOT NULL AND ({productQuantity} <> 0 OR ({cost} IS NOT NULL AND {cost} < 0)))",
      },
      {
        name: "Expense_lineKind_productId_check",
        sql: "{lineKind} = 'principal' OR {productId} IS NULL",
      },
    ],
    relations: {
      purchase: "purchaseId",
      project: "projectId",
      product: "productId",
      attributions: { many: "expenseAttribution" },
      sourceClaims: { many: "ledgerSourceClaim" },
    },
  },
  filters: {
    audit: true,
    schema: {
      module: "@cubby/schemas/project",
      export: "expenseFilterFields",
    },
    descriptors: [
      {
        columnId: "economicRole",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter by economic role...",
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
        kind: "range",
        placeholder: "Filter by date...",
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
        kind: "multiselect",
        placeholder: "Filter by cost type...",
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
        kind: "multiselect",
        placeholder: "Filter by line kind...",
        deriveSchema: true,
        schemaRef: {
          module: "@cubby/schemas/expense-line-kind",
          export: "expenseLineKindSchema",
        },
        options: [
          {
            value: "unclassified",
            label: "Unclassified receipt role",
            color: "var(--warning)",
          },
          {
            value: "principal",
            label: "Item or service",
            color: "var(--slate)",
          },
          { value: "tax", label: "Tax", color: "var(--slate)" },
          {
            value: "shipping",
            label: "Shipping or delivery",
            color: "var(--slate)",
          },
          { value: "discount", label: "Discount", color: "var(--positive)" },
          { value: "fee", label: "Fee", color: "var(--warning)" },
          { value: "tip", label: "Tip", color: "var(--plum)" },
          {
            value: "other_adjustment",
            label: "Other adjustment",
            color: "var(--slate)",
          },
        ],
      },
      {
        columnId: "lineBasis",
        kind: "multiselect",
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
        kind: "multiselect",
        placeholder: "Filter by trade...",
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
        kind: "boolean",
        placeholder: "Filter by status...",
        deriveSchema: true,
        options: [
          { value: "true", label: "Planned" },
          { value: "false", label: "Already made" },
        ],
      },
      {
        columnId: "cost",
        kind: "range",
        placeholder: "Filter by cost...",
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
        kind: "range",
        placeholder: "Filter by quantity...",
        deriveSchema: true,
        stored: true,
        wire: {
          kind: "range",
          from: "productQuantityMin",
          to: "productQuantityMax",
          presence: "productQuantityPresenceFilter",
        },
        // Signed, like cost: a negative quantity is a real $0 discard, and
        // `productQuantityMax: -1` is the "everything written off" worklist.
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
        kind: "idMulti",
        placeholder: "Filter by spending category...",
        optionsKey: "spendingCategory",
        brandRef: { entity: "spendingCategory" },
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
        kind: "idMulti",
        placeholder: "Filter by project...",
        optionsKey: "project",
        brandRef: { entity: "project" },
        derived: "projectFilter",
        nullable: { field: "projectPresenceFilter", label: "project" },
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
        placeholder: "Filter by product...",
        options: [
          { value: "has", label: "Has product", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
      },
      {
        columnId: "purchaseId",
        urlKey: "vendor",
        field: "vendorId",
        kind: "idMulti",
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
        placeholder: "Filter by order id...",
        options: [
          { value: "has", label: "Has order id", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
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
      {
        columnId: "related:expense.transactions",
        field: "financialTransactionSearch",
        urlKey: "related-financialTransaction",
        kind: "text",
        placeholder: "Search related purchase transactions...",
      },
      {
        columnId: "financialTransactionId",
        kind: "idMulti",
        placeholder: "Filter by related purchase transactions id...",
        brandRef: { entity: "financialTransaction" },
      },
      {
        columnId: "financialTransactionPresenceFilter",
        kind: "presence",
        placeholder: "Filter related purchase transactions presence...",
      },
    ],
  },

  // Related rows the search document reads (ADR 0021).
  search: {
    mode: "lexical",
    inputs: [
      ...imageDescriptionInputs("expense"),

      {
        table: "Product",
        match: { id: "productId" },
        columns: ["categoryId", "deletedAt"],
      },
      {
        table: "ProductCategory",
        match: { id: "id" },
        columns: [
          "parentId",
          "feature",
          "spendingCategoryId",
          "spendingCategoryMode",
          "deletedAt",
        ],
        path: [
          { table: "Product", from: "categoryId", to: "id" },
          { table: "Expense", from: "productId", to: "id" },
        ],
      },
      {
        table: "Vendor",
        match: { id: "id" },
        columns: ["name", "deletedAt"],
        path: [
          { table: "Purchase", from: "vendorId", to: "id" },
          { table: "Expense", from: "purchaseId", to: "id" },
        ],
      },
      {
        table: "SpendingCategory",
        match: { id: "spendingCategoryId" },
        columns: ["deletedAt", "productExpectation"],
      },
      {
        table: "SpendingCategory",
        match: { id: "id" },
        columns: ["deletedAt", "productExpectation"],
        path: [
          { table: "Purchase", from: "spendingCategoryId", to: "id" },
          { table: "Expense", from: "purchaseId", to: "id" },
        ],
      },
      {
        table: "Expense",
        match: { purchaseId: "purchaseId" },
        columns: [
          "cost",
          "lineKind",
          "productId",
          "projectId",
          "spendingCategoryId",
          "trade",
          "future",
          "deletedAt",
        ],
      },

      { table: "Project", match: { id: "projectId" } },
      // Adjustment lines inherit their principal siblings' Project text.
      {
        table: "Project",
        match: { id: "id" },
        path: [
          { table: "Expense", from: "projectId", to: "purchaseId" },
          { table: "Expense", from: "purchaseId", to: "id" },
        ],
      },
      {
        table: "Project",
        match: { id: "id" },
        path: [
          { table: "Purchase", from: "defaultProjectId", to: "id" },
          { table: "Expense", from: "purchaseId", to: "id" },
        ],
      },
      { table: "Purchase", match: { id: "purchaseId" } },
    ],
  },
  capabilities: {
    backgroundResultAlert: {
      amountField: "cost",
      group: { entity: "purchase", field: "purchaseId" },
    },
    suggestions: [],
    images: {
      storage: false,
      displaySourceOverrides: [
        {
          relationPath: ["product"],
        },
        {
          relationPath: ["purchase"],
        },
        {
          relationPath: ["purchase", "vendor"],
        },
      ],
      ingress: [
        {
          kind: "existingRelated",
          routeId: "expense-purchase",
          relationPath: ["purchase"],
          choice: "prompt",
        },
        {
          kind: "existingRelated",
          routeId: "expense-product",
          relationPath: ["product"],
          choice: "prompt",
        },
        {
          kind: "createSelf",
          routeId: "expense-new",
          enabled: false,
          disabledReason:
            "Expenses have no image storage of their own; attach photos via the purchase or product instead",
        },
      ],
      routing: {
        category: "documents",
        candidateFields: ["name", "notes"],
        temporalFields: ["date"],
        lifecycleFilters: [],
        signals: {
          ocrFields: ["name", "notes"],
          classifierLabels: ["receipt"],
        },
        abstention: { minimumScore: 0.78, minimumMargin: 0.16 },
      },
    },
    delete: { mode: "soft", bulk: true },
    merge: false,
    classificationPolicies: [
      {
        classifier: "lineKind",
        enforced: true,
        fields: [
          {
            field: "productId",
            byValue: { principal: "unknown" },
            otherwise: "not_allowed",
            refusal:
              "Only principal Expenses may link a Product. For a disposal or write-off, use lineKind=principal, cost=0, and a negative productQuantity; use other_adjustment only for purchase-level amounts with no Product.",
          },
          {
            field: "spendingCategoryId",
            byValue: { principal: "unknown" },
            otherwise: "not_allowed",
            refusal:
              "Only a principal item or service line may have a Spending category. Fee, discount, tax and credit lines follow their items' category; leave them out of category assignments, or resolve an unclassified line's receipt role first.",
          },
          {
            field: "projectId",
            byValue: { principal: "unknown" },
            otherwise: "not_allowed",
            refusal:
              "Only a principal item or service line may be assigned to a Project. Fee, discount, tax and credit lines follow their parent item's Project; leave them out of the update, or resolve an unclassified line's receipt role first.",
          },
        ],
      },
      {
        classifier: "lineBasis",
        enforced: true,
        fields: [
          {
            field: "productId",
            byValue: { allocation: "not_allowed" },
            otherwise: "unknown",
            refusal:
              "An allocation Expense may not link a Product — the money is a slice of an un-itemized total, so it buys no particular item. Link the Product to the Purchase instead (entity.link on the Purchase's products relation), or itemize the Purchase so a principal line carries it.",
          },
        ],
      },
    ],
    dataQuality: {
      // Rows the stored evaluator reads beyond its own row (ADR 0021).
      inputs: [
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [{ table: "Expense", from: "productId", to: "id" }],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Expense", from: "productId", to: "id" },
        ]),
        {
          table: "Purchase",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [{ table: "Expense", from: "purchaseId", to: "id" }],
        },
        ...attachedImageInputs([
          { table: "Purchase", from: "id", to: "id" },
          { table: "Expense", from: "purchaseId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [{ table: "Expense", from: "productId", to: "id" }],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            { table: "Expense", from: "productId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Expense", from: "productId", to: "id" },
        ]),
        {
          table: "Expense",
          match: { purchaseId: "id" },
          columns: [
            "deletedAt",
            "productId",
            "purchaseId",
            "projectId",
            "lineKind",
          ],
          path: [
            { table: "Purchase", from: "id", to: "id" },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Expense", from: "productId", to: "purchaseId" },
            { table: "Purchase", from: "id", to: "id" },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Expense", from: "productId", to: "purchaseId" },
          { table: "Purchase", from: "id", to: "id" },
          { table: "Expense", from: "purchaseId", to: "id" },
        ]),
        {
          table: "Purchase",
          match: { id: "id" },
          columns: ["deletedAt", "vendorId"],
          path: [{ table: "Expense", from: "purchaseId", to: "id" }],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Purchase", from: "vendorId", to: "id" },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Purchase", from: "vendorId", to: "id" },
          { table: "Expense", from: "purchaseId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            { table: "Expense", from: "productId", to: "purchaseId" },
            { table: "Purchase", from: "id", to: "id" },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            { table: "Expense", from: "productId", to: "purchaseId" },
            { table: "Purchase", from: "id", to: "id" },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Expense", from: "productId", to: "purchaseId" },
          { table: "Purchase", from: "id", to: "id" },
          { table: "Expense", from: "purchaseId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "productId" },
          columns: ["categoryId", "deletedAt"],
        },
        {
          table: "ProductCategory",
          match: { id: "id" },
          columns: [
            "parentId",
            "feature",
            "spendingCategoryId",
            "spendingCategoryMode",
            "deletedAt",
          ],
          path: [
            { table: "Product", from: "categoryId", to: "id" },
            { table: "Expense", from: "productId", to: "id" },
          ],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["name", "deletedAt"],
          path: [
            { table: "Purchase", from: "vendorId", to: "id" },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        {
          table: "SpendingCategory",
          match: { id: "spendingCategoryId" },
          columns: ["deletedAt", "productExpectation"],
        },
        {
          table: "SpendingCategory",
          match: { id: "id" },
          columns: ["deletedAt", "productExpectation"],
          path: [
            { table: "Purchase", from: "spendingCategoryId", to: "id" },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        {
          table: "Expense",
          match: { purchaseId: "purchaseId" },
          columns: [
            "cost",
            "lineKind",
            "productId",
            "projectId",
            "spendingCategoryId",
            "trade",
            "future",
            "deletedAt",
          ],
        },
        {
          table: "Project",
          match: { id: "projectId" },
          columns: ["deletedAt", "defaultTrade", "parentProjectId"],
        },
        {
          table: "Project",
          match: { id: "id" },
          columns: ["deletedAt", "defaultTrade", "parentProjectId"],
          path: [
            { table: "Purchase", from: "defaultProjectId", to: "id" },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },

        // Inherited Purchase defaults (project, trade, category) change the
        // Expense's effective values.
        { table: "Purchase", match: { id: "purchaseId" } },
        { table: "Product", match: { id: "productId" } },
      ],
      exceptions: true,
      checks: [
        {
          id: "expense_receipt_role",
          satisfiedLabel: "Receipt role classified",
          placement: { field: "lineKind" },
          facet: "identity",
          exceptions: "forbidden",
          label: "Receipt role",
          message:
            "Receipt evidence does not establish whether this Expense is an item or service, or an adjustment.",
        },
        {
          id: "expense_cost",
          satisfiedLabel: "Cost recorded",
          placement: { field: "cost" },
          facet: "ledger",
          label: "Cost",
          message: "No cost is recorded for this expense.",
        },
        {
          id: "expense_spending_category",
          satisfiedLabel: "Category recorded",
          placement: { field: "spendingCategoryId" },
          facet: "identity",
          exceptions: "forbidden",
          label: "Spending category",
          message:
            "Expense has no spending category of its own or inherited from its Purchase.",
        },
        {
          id: "expense_product_resolution",
          satisfiedLabel: "Product identity resolved",
          placement: { field: "productId" },
          facet: "identity",
          label: "Product identity",
          message: "This merchandise line needs its Product identity resolved.",
        },
        {
          id: "expense_quantity",
          satisfiedLabel: "Quantity recorded",
          placement: { field: "productQuantity" },
          facet: "ledger",
          label: "Quantity",
          message: "This merchandise line has no unit quantity.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      reports: {
        module: "~/server/domains/expense/repo/report-bindings",
        export: "reportBindings",
      },
      repository: {
        module: "~/server/domains/expense/repo/repository",
        export: "expenseRepository",
      },
      search: "document",
    },
  },
});

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
        r
          .field("spendingCategoryId")
          .named("spendingCategory", "Category override"),
        "spendingCategory.expenses",
      ),
      r.declare(
        r.field("purchaseId").named("purchase", "Purchase"),
        "purchase.expenses",
      ),
      r.declare(
        r.field("projectId").named("project", "Project"),
        "project.expenses",
      ),
      r.declare(
        r.field("productId").named("product", "Product"),
        "product.expenses",
      ),
      r.declare(
        r
          .path("financialTransaction", "many", [
            { edge: "Expense.purchaseId", direction: "outgoing" },
            {
              edge: "FinancialTransactionAllocation.purchaseId",
              direction: "incoming",
            },
            {
              edge: "FinancialTransactionAllocation.transactionId",
              direction: "outgoing",
            },
          ])
          .named("transactions", "Purchase transactions", {
            view: { columnGroup: "Evidence", order: "newest" },
          }),
        "financialTransaction.expenses",
      ),
    ],
  }),
  readSchemas,
);
