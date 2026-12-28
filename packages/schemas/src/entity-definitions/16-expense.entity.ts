import { fkEdge } from "./edges";
import { borrowedImagesField } from "./image-fields";
import {
  defaultVal,
  entitySelect,
  hiddenField,
  idField,
  readField,
  requiredVal,
  timestampField,
} from "./field-policy";
import { expenseBeneficiaryResult } from "../expense-beneficiaries";
import {
  EXPENSE_BENEFICIARY_INPUTS,
  EXPENSE_CONTRIBUTION_INPUTS,
  EXPENSE_PRODUCT_INPUT,
  expenseProductCategoryInput,
  expenseProjectInput,
} from "./beneficiary-inputs";
import {
  attachedImageInputs,
  borrowedProductCoverInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { spendingCategoryAllocationsSchema } from "@cubby/schemas/spending-classification";
import { financialTransactionShortcode } from "../identifier-fields";
import { spendingCategoryShortcode } from "../identifier-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { expenseFilters } from "./16-expense/filters.js";
import { expensePresentation } from "./16-expense/presentation.js";
import { selectControlOptions } from "./select-control-options.js";
import { plainDate } from "@cubby/schemas/base-entity";
import {
  costTypeSchema,
  productQuantityUnitSchema,
  productQuantityUnits,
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
  outingShortcode,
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
import {
  foreignCurrencyCode,
  sourceMinorAmount,
  wholeCentAmount,
} from "@cubby/schemas/money";
import { TRADE_SUGGEST_RULE, tradeSchema } from "@cubby/schemas/task-fields";
import { z } from "zod";
import { optionalProjectAllocationsSchema } from "@cubby/schemas/field-resolution";
const { definition, readSchemas } = defineEntityModel({
  key: "expense",
  edges: [
    fkEdge({
      column: "Expense.offsetsExpenseId",
      order: 5,
      from: "expense",
      to: "expense",
      toEnd: {
        role: "history",
        label: "cancellation offsets",
        description:
          "Signed reversals retain the identity of the original line.",
      },
      onDelete: {
        code: "block-live-offsets",
        effect: "block",
        description:
          "A live cancellation offset requires its original Expense.",
      },
    }),
    fkEdge({
      column: "ImportSourceProduct.expenseId",
      from: "row:ImportSourceProduct",
      to: "expense",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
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
      order: 0,
      onDelete: {
        code: "preserve-receipt-line-history",
        effect: "preserve",
        description:
          "Deleting an Expense retains its historical receipt reference so an identity-only association cannot revive a cleared Product claim.",
      },
    }),
    fkEdge({
      column: "ExpenseAttribution.expenseId",
      from: "row:ExpenseAttribution",
      to: "expense",
      ownership: { kind: "column", column: "ExpenseAttribution.expenseId" },
      toEnd: {
        role: "composition",
        label: "party shares",
        description:
          "Unitless beneficiary or initial-funder weights that allocate this Expense without storing money.",
      },
      order: 1,
      onDelete: {
        code: "soft-delete-attributions",
        effect: "soft-delete",
        description:
          "Deleting an Expense removes its unitless beneficiary and initial-funder shares; no money exists on those child rows.",
      },
    }),
    fkEdge({
      column: "LedgerSourceClaim.expenseId",
      from: "row:LedgerSourceClaim",
      to: "expense",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "metadata",
        label: "import source references",
        description:
          "Durable external identity proving which normalized source row became this Expense.",
      },
      order: 2,
      onDelete: {
        code: "soft-delete-source-references",
        effect: "soft-delete",
        description:
          "Deleting an Expense retires the normalized import references that identify that ledger row.",
      },
    }),
    fkEdge({
      column: "ShipmentItem.expenseId",
      from: "row:ShipmentItem",
      to: "expense",
      ownership: { kind: "column", column: "ShipmentItem.shipmentId" },
      toEnd: {
        role: "reference",
        label: "shipment items",
        description: "Optional expense line link for a parcel item.",
      },
      order: 3,
      onDelete: {
        code: "preserve-shipment-item-expense",
        effect: "preserve",
        description:
          "Soft-deleting an Expense preserves historical parcel item references.",
      },
    }),
    fkEdge({
      column: "InventoryEntry.sourceExpenseId",
      from: "inventory",
      to: "expense",
      toEnd: {
        role: "reference",
        label: "inventory copies",
        description:
          "Physical inventory copies durably linked to this acquisition Expense line.",
      },
      order: 4,
      onDelete: {
        code: "detach-inventory-acquisition-expense",
        effect: "detach",
        description:
          "Deleting an Expense clears InventoryEntry.sourceExpenseId without removing stocked physical copies.",
      },
    }),
  ],

  names: { singular: "Expense", plural: "Expenses" },
  route: {
    listColumns: {
      module: "~/domains/expense/ui/list-columns",
      export: "expenseListOverride",
    },
    listReadProjection: {
      module: "~/domains/expense/ui/list-read",
      export: "expenseListReadProjection",
    },
    basePath: "finance/expenses",
  },
  table: "Expense",
  identifiers: { brand: "ExpenseId", shortcode: "EXP-" },
  presentation: expensePresentation,
  model: {
    fields: [
      hiddenField(
        "offsetsExpenseId",
        "identifier",
        expenseShortcode.nullable().default(null),
        {
          column: true,
          nullable: true,
          reference: { entity: "expense" },
        },
      ),
      hiddenField(
        "bookingTransactionCode",
        "text",
        financialTransactionShortcode.nullable().default(null),
        {
          column: true,
          nullable: true,
        },
      ),
      {
        key: "spendingCategoryId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "spendingCategory" },
        control: entitySelect({
          suggest: {
            basis: ["name", "vendor", "productId", "notes", "lineKind"],
            apply: "review",
            financeReview: { context: "finance" },
          },
        }),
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
          labels: { unresolved: "Uncategorized", default: "Suggested" },
          // Eligibility (principal lines, Vendor spending profile, the
          // Product's food feature, a blocked mapping) is the resolver's
          // guard in repo/expense-category-resolution.ts.
          chain: {
            rungs: [
              {
                key: "override",
                reads: "self",
                field: "spendingCategoryId",
                label: "expense override",
              },
              {
                key: "context",
                reads: "purchase.vendor",
                field: "defaultSpendingCategoryId",
                label: "vendor food context",
              },
              {
                key: "mapping",
                reads: "product.category",
                hierarchy: true,
                field: "spendingCategoryId",
                label: "product category mapping",
              },
              {
                key: "purchase",
                reads: "purchase",
                field: "spendingCategoryId",
                label: "purchase default",
                labelWhen: {
                  field: "spendingCategoryOrigin",
                  value: "legacy",
                  label: "legacy purchase default; provenance needs review",
                },
              },
              {
                key: "merchant",
                reads: "purchase.vendor",
                field: "defaultSpendingCategoryId",
                label: "vendor default",
              },
              {
                key: "blocked",
                reads: "product.category",
                hierarchy: true,
                field: "spendingCategoryMode",
                label: "product category blocked",
                blocks: true,
              },
              // The winning saved suggestion (AI or seller history), read from
              // Answer when nothing above decides. It is a guess: it never counts as a fallback.
              {
                key: "suggestion",
                reads: "self",
                field: "spendingCategoryId",
                label: "Suggested",
              },
            ],
          },
        },
        explanation: {
          evidence: { kind: "category", allocated: true },
          ruleId: "expense.effective-spending-category",
          description:
            "An explicit Expense category wins over contextual defaults, Product Category mappings, and the stored Purchase fallback. When none of these decides, the strongest saved suggestion applies: it reads as a default with no source record and stays open for review. Shared adjustments use the principal lines' category allocation.",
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
      hiddenField("spendingCategoryName", "text", z.string().nullable(), {
        nullable: true,
      }),
      {
        key: "economicRole",
        column: {
          specialized: "enum:economicRole",
          defaultValue: "vendor",
        },
        kind: "enum",
        control: {
          kind: "select",
          options: [
            {
              value: "vendor",
              label: "Vendor charge",
              glyph: "vendor",
            },
            {
              value: "reimbursement",
              label: "Reimbursement",
              color: "category-2",
              glyph: "reimbursement",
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
      hiddenField(
        "spendingCategoryAllocations",
        "json",
        spendingCategoryAllocationsSchema.optional(),
      ),
      hiddenField(
        "projectAllocations",
        "json",
        optionalProjectAllocationsSchema,
      ),
      {
        key: "name",
        column: true,
        kind: "text",
        control: { kind: "text", placeholder: "What did you buy?" },
        display: { standard: "name" },
        validation: requiredVal(z.string().min(1)),
      },
      {
        key: "cost",
        column: { specialized: "minor-unit-money" },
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
        key: "sourceCurrency",
        column: true,
        kind: "text",
        nullable: true,
        description:
          "The non-USD ISO-4217 code the expense line was stated in; null for USD.",
        control: { kind: "text", width: "half", placeholder: "EUR" },
        display: { columnGroup: "Booking", listHidden: true, width: "sm" },
        validation: defaultVal(foreignCurrencyCode.nullable(), null),
      },
      {
        key: "sourceCostMinor",
        column: { specialized: "bigint" },
        kind: "number",
        nullable: true,
        label: "Source cost",
        description:
          "The line's cost in the source currency's ISO-4217 minor units (cents for EUR, yen for JPY).",
        control: { kind: "number", width: "half" },
        display: { columnGroup: "Booking", listHidden: true, width: "sm" },
        validation: defaultVal(sourceMinorAmount.nullable(), null),
      },
      {
        key: "date",
        column: true,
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
        validation: requiredVal(plainDate.nullable()),
      },
      {
        key: "lineKind",
        column: {
          defaultValue: "'unclassified'",
          specialized: "enum:lineKind",
        },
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
        column: {
          defaultValue: "'item_line'",
          specialized: "enum:lineBasis",
        },
        kind: "enum",
        control: {
          kind: "select",
          width: "half",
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
        column: { specialized: "enum:costType" },
        kind: "enum",
        control: {
          kind: "select",
          width: "half",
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
        validation: requiredVal(costTypeSchema),
      },
      {
        key: "trade",
        column: { specialized: "enum:trade" },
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
        validation: defaultVal(tradeSchema.nullable(), null),
      },
      {
        key: "url",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "text", renderer: "url" },
        display: { columnGroup: "Evidence", width: "xs" },
        validation: defaultVal(z.string().nullable(), null),
      },
      {
        key: "notes",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "textarea" },
        display: { columnGroup: "Evidence", width: "xl" },
        validation: defaultVal(z.string().nullable(), null),
      },
      {
        key: "future",
        column: { defaultValue: false },
        kind: "boolean",
        control: { kind: "checkbox" },
        display: {
          columnGroup: "Booking",
          // False on most rows; the Future filter finds planned spend.
          listHidden: true,
          mobile: { slot: "meta", priority: 50 },
        },
        validation: defaultVal(z.boolean(), false),
      },
      {
        key: "projectId",
        column: true,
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
          // Principal lines only, and only live Projects decide; the
          // household fallback is guarded by the Product's food feature
          // (repo/expense-inheritance.ts).
          chain: {
            rungs: [
              {
                key: "override",
                reads: "self",
                field: "projectId",
                label: "expense override",
              },
              {
                key: "purchase",
                reads: "purchase",
                field: "defaultProjectId",
                label: "purchase default",
              },
              {
                key: "householdFood",
                reads: "product.category",
                hierarchy: true,
                field: "feature",
                label: "household food default",
                explain: "reference",
              },
            ],
          },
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
        validation: defaultVal(projectShortcode.nullable(), null),
      },
      {
        key: "productId",
        column: true,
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
        key: "outingId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "outing" },
        control: entitySelect(),
        display: {
          columnGroup: "Links",
          listHidden: true,
          width: "md",
        },
        resolution: {
          reset: { outingId: null },
          resetSource: "expenseInheritance",
          redundancy: "eligible",
          chain: {
            rungs: [
              {
                key: "override",
                reads: "self",
                field: "outingId",
                label: "expense override",
              },
              {
                key: "purchase",
                reads: "purchase",
                field: "defaultOutingId",
                label: "purchase default",
              },
            ],
          },
        },
        validation: defaultVal(outingShortcode.nullable(), null),
      },
      {
        key: "productQuantity",
        column: { specialized: "double-precision" },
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
        key: "productQuantityUnit",
        column: {},
        kind: "text",
        nullable: true,
        display: { columnGroup: "Links", listHidden: true },
        validation: defaultVal(
          productQuantityUnitSchema
            .nullable()
            .describe(
              "Mass unit explicitly established for the product quantity. Null for counts and quantities with no established mass unit.",
            ),
          null,
        ),
      },
      readField(
        "printedQuantity",
        "number",
        z
          .number()
          .int()
          .positive()
          .nullable()
          .describe(
            "How many the order printed, on a line without a Product that a repair Run booked. Null when no count was printed or the line changed since. Moves no stock; linking a Product fills productQuantity.",
          ),
        {
          nullable: true,
          display: {
            columnLabel: "Printed count",
            listHidden: true,
            width: "sm",
          },
          provenance: {
            kind: "derived",
            sources: [{ label: "The order as a repair Run read it" }],
          },
        },
      ),
      {
        audit: false,
        key: "vendor",
        kind: "text",
        nullable: true,
        control: {
          kind: "specialized",
          renderer: "vendor-name",
          width: "half",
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
        validation: defaultVal(z.string().nullable(), null),
      },
      {
        audit: false,
        key: "orderId",
        semanticRole: "externalIdentifier",
        kind: "text",
        nullable: true,
        control: { kind: "text", width: "half" },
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
        validation: defaultVal(z.string().nullable(), null),
      },
      {
        key: "purchaseId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "purchase" },
        control: entitySelect(),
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
        validation: defaultVal(purchaseShortcode.nullable(), null),
      },
      hiddenField(
        "effectiveBeneficiaries",
        "json",
        expenseBeneficiaryResult.shape.portions.nullable(),
        {
          storedKey: "beneficiaryResult",
          storedPath: ["portions"],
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
        },
      ),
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
      hiddenField("purchaseDate", "date", plainDate.nullable(), {
        nullable: true,
      }),
      readField("purchaseDisplayLabel", "text", z.string().nullable(), {
        display: {},
        nullable: true,
      }),
      hiddenField("vendorId", "identifier", vendorShortcode.nullable(), {
        nullable: true,
        reference: { entity: "vendor" },
      }),
      hiddenField("vendorLogo", "json", imageUrlSummary.nullable(), {
        nullable: true,
      }),
      hiddenField("orderUrl", "text", z.url().nullable(), { nullable: true }),
      hiddenField("projectName", "text", z.string().nullable(), {
        nullable: true,
      }),
      hiddenField("productName", "text", z.string().nullable(), {
        nullable: true,
      }),
      hiddenField("outingName", "text", z.string().nullable(), {
        nullable: true,
      }),
      timestampField("createdAt", { detail: false, list: false }),
      timestampField("updatedAt", { detail: false, list: false }),
      borrowedImagesField([
        { entity: "product", relation: "product" },
        { entity: "purchase", relation: "purchase" },
      ]),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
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
      shares: {
        compute: "expense.shares",
        publishes: "ownTable",
        rebuildPhase: "facts",
        inputs: [
          {
            table: "Expense",
            match: { id: "id" },
            columns: [
              "purchaseId",
              "projectId",
              "productId",
              "spendingCategoryId",
              "lineKind",
              "trade",
              "costType",
              "costMinor",
              "deletedAt",
            ],
          },
          {
            table: "Expense",
            match: { purchaseId: "purchaseId" },
            columns: [
              "purchaseId",
              "projectId",
              "productId",
              "spendingCategoryId",
              "lineKind",
              "trade",
              "costType",
              "costMinor",
              "deletedAt",
            ],
          },
          {
            table: "Purchase",
            match: { id: "purchaseId" },
            columns: [
              "defaultProjectId",
              "defaultOutingId",
              "defaultTrade",
              "vendorId",
              "spendingCategoryId",
              "spendingCategoryOrigin",
              "deletedAt",
            ],
          },
          EXPENSE_PRODUCT_INPUT,
          expenseProductCategoryInput([
            "parentId",
            "spendingCategoryMode",
            "spendingCategoryId",
            "feature",
            "deletedAt",
          ]),
          {
            table: "Vendor",
            match: { id: "id" },
            columns: [
              "spendingProfile",
              "defaultSpendingCategoryId",
              "deletedAt",
            ],
            path: [
              { table: "Purchase", from: "vendorId", to: "id" },
              { table: "Expense", from: "purchaseId", to: "id" },
            ],
          },
          expenseProjectInput(["parentProjectId", "defaultTrade", "deletedAt"]),
          {
            table: "SpendingCategory",
            match: { id: "id" },
            targetWhere: { deletedAt: null },
            columns: ["deletedAt", "groupOnly"],
          },
        ],
      },
      contributions: {
        compute: "expense.contributions",
        publishes: "ownTable",
        rebuildPhase: "facts",
        inputs: EXPENSE_CONTRIBUTION_INPUTS,
      },
    },
    rows: {
      attributions: {
        label: "Attributions",
        path: [{ edge: "ExpenseAttribution.expenseId", direction: "incoming" }],
      },
      // The expense's computed allocation shares, one per project, spending
      // category, trade and cost type it splits into.
      // The Emails associated with each line's Purchase (#2264).
      emailPurchaseLines: {
        label: "Email Purchase lines",
        repository: { email: { reference: "email" } },
      },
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
      outingId: { via: "outing" },
      purchaseId: { via: "purchase.vendor" },
      orderId: { via: "purchase.orderId" },
      costSign: { type: "enum", options: ["negative", "positive"] },
      // Belongs to a disposal Purchase (a relationship, not a negative line).
      disposalPurchase: { type: "boolean" },
      ledgerPartyId: { via: "attributions.ledgerParty" },
      // The Purchase's effective purchaser, never the beneficiary.
      purchaserId: { type: "text" },
      // All four match on the same allocation share.
      projectFilter: { via: "allocationShares.project" },
      spendingCategoryFilter: { via: "allocationShares.spendingCategory" },
      productCategoryFilter: { via: "allocationShares.productCategory" },
      productCategoryRemainder: {
        via: "allocationShares.productCategoryRemainder",
      },
      tradeFilter: { via: "allocationShares.trade" },
      costTypeFilter: { via: "allocationShares.costType" },
      emailId: { via: "emailPurchaseLines.email" },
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
          "outingId",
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
          "outingId",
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
          "sourceCurrency",
          "sourceCostMinor",
        ],
        planned: ["name", "cost", "date"],
        cost: ["cost"],
        date: ["date"],
        project: ["projectId"],
        product: ["productId"],
        outing: ["outingId"],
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
        "outing",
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
      { on: ["outingId"] },
      // Transaction coverage reads a transaction's booked lines by code many
      // times per row; unindexed, a financial transaction list page took ~600 ms.
      { on: ["bookingTransactionCode"] },
      {
        on: ["offsetsExpenseId"],
        unique: true,
        where: "{deletedAt} IS NULL AND {offsetsExpenseId} IS NOT NULL",
      },
      { trigram: "name" },
    ],
    checks: [
      {
        name: "Expense_offset_original_check",
        sql: "{offsetsExpenseId} IS NULL OR ({offsetsExpenseId} <> {id} AND {purchaseId} IS NOT NULL AND {economicRole} = 'vendor')",
      },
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
      {
        name: "Expense_sourceCurrency_check",
        sql: "{sourceCurrency} IS NULL OR ({sourceCurrency} ~ '^[A-Z]{3}$' AND {sourceCurrency} <> 'USD')",
      },
      {
        name: "Expense_sourceCostMinor_check",
        sql: "{sourceCostMinor} IS NULL OR ({sourceCurrency} IS NOT NULL AND abs({sourceCostMinor}) <= 100000000000000)",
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
        name: "Expense_productQuantityUnit_check",
        sql: `{productQuantityUnit} IS NULL OR ({productQuantity} IS NOT NULL AND {productQuantity} <> 0 AND {productQuantityUnit} IN (${Object.values(
          productQuantityUnits,
        )
          .map((unit) => `'${unit}'`)
          .join(", ")}))`,
      },
      {
        name: "Expense_lineKind_productId_check",
        sql: "{lineKind} = 'principal' OR {productId} IS NULL",
      },
    ],
    relations: {
      attributions: { many: "expenseAttribution" },
      sourceClaims: { many: "ledgerSourceClaim" },
    },
  },
  filters: expenseFilters,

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
      {
        table: "Outing",
        match: { id: "id" },
        path: [
          { table: "Purchase", from: "defaultOutingId", to: "id" },
          { table: "Expense", from: "purchaseId", to: "id" },
        ],
      },
      { table: "Purchase", match: { id: "purchaseId" } },
      ...borrowedProductCoverInputs({ productIdColumn: "productId" }),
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
      displaySources: [
        {
          relationPath: ["product"],
          sourceClass: "catalog-reference",
          galleryEligible: true,
        },
        {
          relationPath: ["product", "brand"],
          sourceClass: "brand-mark",
        },
        {
          relationPath: ["purchase"],
          sourceClass: "context",
        },
        {
          relationPath: ["purchase", "vendor"],
          sourceClass: "brand-mark",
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
      displayImage: false,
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
          columns: [
            "name",
            "deletedAt",
            "spendingProfile",
            "defaultSpendingCategoryId",
            "itemizationExpectation",
            "orderEvidence",
          ],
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
          columns: [
            "deletedAt",
            "itemizationExpectation",
            "productExpectation",
          ],
          paths: [
            [
              { table: "Purchase", from: "spendingCategoryId", to: "id" },
              { table: "Expense", from: "purchaseId", to: "id" },
            ],
            [
              { table: "Vendor", from: "defaultSpendingCategoryId", to: "id" },
              { table: "Purchase", from: "vendorId", to: "id" },
              { table: "Expense", from: "purchaseId", to: "id" },
            ],
            [
              {
                table: "Expense",
                from: "spendingCategoryId",
                to: "purchaseId",
              },
              { table: "Expense", from: "purchaseId", to: "id" },
            ],
          ],
        },
        {
          table: "Expense",
          match: { purchaseId: "purchaseId" },
          columns: [
            "cost",
            "costMinor",
            "costType",
            "economicRole",
            "lineBasis",
            "lineKind",
            "productId",
            "projectId",
            "spendingCategoryId",
            "trade",
            "future",
            "deletedAt",
          ],
        },
        // Purchase-level itemization inputs (`expense_itemization`): primary
        // receipts, linked goods, and accepted receipt observations/reimports.
        {
          table: "EntityAttachment",
          match: { entityId: "purchaseId" },
          columns: ["deletedAt", "imageId", "documentKind"],
          where: { entityKind: "purchase" },
        },
        {
          table: "EntityLink",
          match: { fromEntityId: "purchaseId" },
          where: { kind: "purchaseProduct" },
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt"],
          path: [
            {
              table: "EntityLink",
              from: "toEntityId",
              to: "fromEntityId",
              where: { kind: "purchaseProduct" },
            },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        {
          table: "SourceOrderObservation",
          match: { purchaseId: "id" },
          path: [
            {
              table: "Entity",
              from: "id",
              to: "mergedIntoId",
              recursive: { maxDepth: 1 },
            },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        {
          table: "SourceOrderObservation",
          match: { id: "id" },
          path: [
            {
              table: "Decision",
              from: "value",
              fromJsonKey: "observationId",
              to: "value",
              jsonKey: "purchaseId",
              where: {
                channel: "assignment",
                field: "reimport-purchase",
                kind: "set",
              },
            },
            {
              table: "Entity",
              from: "id",
              to: "mergedIntoId",
              recursive: { maxDepth: 1 },
            },
            { table: "Expense", from: "purchaseId", to: "id" },
          ],
        },
        {
          table: "Decision",
          match: { value: "id" },
          json: { key: "purchaseId" },
          where: { channel: "assignment" },
          path: [
            { table: "Purchase", from: "id", to: "id" },
            {
              table: "Entity",
              from: "id",
              to: "mergedIntoId",
              recursive: { maxDepth: 1 },
            },
            { table: "Expense", from: "purchaseId", to: "id" },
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
          id: "expense_label",
          satisfiedLabel: "Label recorded",
          placement: { field: "name" },
          facet: "identity",
          kind: "defect",
          exceptions: "forbidden",
          label: "Blank label",
          message: "Expense name is empty or whitespace-only.",
        },
        {
          id: "expense_receipt_role",
          satisfiedLabel: "Receipt role classified",
          placement: { field: "lineKind" },
          facet: "identity",
          kind: "defect",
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
          tier: "essential",
          label: "Cost",
          message: "No cost is recorded for this expense.",
        },
        {
          id: "expense_spending_category",
          satisfiedLabel: "Category recorded",
          placement: { field: "spendingCategoryId" },
          facet: "identity",
          tier: "essential",
          exceptions: "forbidden",
          label: "Spending category",
          message:
            "Expense has no confirmed spending category. A suggested category still needs review.",
        },
        {
          id: "expense_itemization",
          tier: "essential",
          satisfiedLabel: "Order itemized",
          placement: { field: "purchaseId" },
          facet: "ledger",
          exceptions: "forbidden",
          label: "Order items",
          message: "This expense covers an order whose items are not recorded.",
        },
        {
          id: "expense_purchase",
          satisfiedLabel: "Linked to purchase",
          placement: { field: "purchaseId" },
          facet: "ledger",
          label: "Purchase",
          message: "This expense line is not linked to a purchase.",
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
          tier: "polish",
          label: "Quantity",
          message: "This merchandise line has no unit quantity.",
        },
        {
          id: "expense_quantity_sign",
          satisfiedLabel: "Quantity sign valid",
          placement: { field: "productQuantity" },
          facet: "integrity",
          kind: "defect",
          exceptions: "forbidden",
          label: "Quantity sign",
          message: "Recorded quantity sign conflicts with the expense cost.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/expense/server/repo/repository",
    },
  },
});

export default defineEntity(
  definition,
  (r) => [
    r
      .field("spendingCategoryId")
      .named("spendingCategory", "Category override"),
    // The Emails behind this line's Purchase (#2264).
    r
      .derived("email", "many", "expenseId", [
        "ImportSourceOrder",
        "Decision",
        "OrderMailEvent",
      ])
      .named("emails", "Emails"),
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
  ],
  readSchemas,
);

export { readSchemas };
