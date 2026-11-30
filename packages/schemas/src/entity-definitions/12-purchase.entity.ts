import { defineEdge } from "./edges";
import { galleryWriteFields } from "./image-fields";
import { historicalDateRangePresets } from "../date-range";
import { idField, readOnly, timestampField } from "./field-policy";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { labelField } from "./label-field.js";
import { NORMALIZED_ORDER_ID_SQL } from "../purchase-order-identity";
import { purchaseChildren } from "../child-tables/purchase.js";
import { spendingCategorySummarySchema } from "../spending-classification";
import { purchaseEvidenceCoverage } from "../purchase-evidence-policy";
import { spendingCategoryShortcode } from "../identifier-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { selectControlOptions } from "./select-control-options.js";
import { plainDate } from "@cubby/schemas/base-entity";
import { financialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";
import {
  ledgerPartyShortcode,
  imageShortcode,
  purchaseShortcode,
  projectShortcode,
  vendorShortcode,
  vendorAccountShortcode,
} from "../identifier-fields.js";
import { imageUrlSummary } from "@cubby/schemas/image-summary";
import { money, wholeCentAmount } from "@cubby/schemas/money";
import {
  purchaseImages,
  purchaseReconciliation,
  purchaseSpendingCategoryOrigin,
} from "@cubby/schemas/purchase-fields";
import { z } from "zod";
import { TRADE_SUGGEST_RULE, tradeSchema } from "@cubby/schemas/task-fields";
export const { definition, readSchemas } = defineEntityModel({
  key: "purchase",
  edges: [
    defineEdge({
      key: "Expense.purchaseId",
      from: "expense",
      to: "purchase",
      cardinality: "one",
      inverse: {
        key: "purchase.incoming.Expense.purchaseId",
        from: "purchase",
        to: "expense",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "Expense.purchaseId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "expense",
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
        role: "ledger",
        label: "expenses",
        description:
          "A categorized line of spend booked against this purchase. All money lives on Expense.cost; the purchase's own statedTotal is a soft reconciliation cue and is never summed into spend.",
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
              code: "clear-live-fk-with-audit",
              effect: "detach",
              description:
                "Deleting a purchase nulls its expenses' purchaseId rather than deleting them — an expense is the money, and deleting a purchase must never delete spend. Each detach is logged to the audit trail.",
            },
            handler: null,
            before: {
              module: "~/server/domains/purchase/repo/purchase",
              export: "purchaseDeleteEdgeHandlers",
              member: "preserveItemAttribution",
            },
            order: 5,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-live-fk-with-audit",
              effect: "repoint",
              description:
                "Merging a purchase re-points its expenses onto the surviving purchase, logged to the audit trail.",
            },
            handler: {
              module: "~/server/domains/purchase/repo/purchase",
              export: "purchaseMergeEdgeHandlers",
              member: "moveExpenses",
            },
            order: 5,
          },
        },
      },
    }),
    defineEdge({
      key: "Shipment.purchaseId",
      from: "shipment",
      to: "purchase",
      cardinality: "one",
      inverse: {
        key: "purchase.incoming.Shipment.purchaseId",
        from: "purchase",
        to: "shipment",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "Shipment.purchaseId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "shipment",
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
        role: "reference",
        label: "shipments",
        description: "The package's currently accepted order association.",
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
              code: "detach-shipment",
              effect: "detach",
              description:
                "Packages and their tracking evidence survive without a Purchase association.",
            },
            handler: null,
            order: 0,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-shipment",
              effect: "repoint",
              description:
                "Packages follow the surviving Purchase without changing tracking evidence.",
            },
            handler: null,
            order: 0,
          },
        },
      },
    }),
    defineEdge({
      key: "SourceOrderObservation.purchaseId",
      from: "row:SourceOrderObservation",
      to: "purchase",
      cardinality: "one",
      inverse: {
        key: "purchase.incoming.SourceOrderObservation.purchaseId",
        from: "purchase",
        to: "row:SourceOrderObservation",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "SourceOrderObservation.purchaseId",
        constrained: true,
      },
      ownership: {
        kind: "excluded",
        reason: "Immutable source extraction history.",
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
        role: "history",
        label: "source order observations",
        description:
          "The original Purchase subject of an immutable source extraction.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Immutable observation history retains its original subject UUID through deletion and merge.",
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
              code: "preserve-source-observation",
              effect: "preserve",
              description:
                "Immutable extraction history retains its original subject UUID and tombstone without being repointed.",
            },
            handler: null,
            order: 1,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "preserve-source-observation",
              effect: "preserve",
              description:
                "Immutable extraction history retains its original subject UUID and tombstone without being repointed.",
            },
            handler: null,
            order: 1,
          },
        },
      },
    }),
    defineEdge({
      key: "ImportPreparedOrder.targetPurchaseId",
      from: "row:ImportPreparedOrder",
      to: "purchase",
      cardinality: "one",
      inverse: {
        key: "purchase.incoming.ImportPreparedOrder.targetPurchaseId",
        from: "purchase",
        to: "row:ImportPreparedOrder",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "ImportPreparedOrder.targetPurchaseId",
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
        role: "history",
        label: "prepared purchase targets",
        description:
          "The explicitly reviewed target captured during import preparation.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Preparation retains its original target tombstone. Deletion or merge invalidates commit and requires preparation against the current Purchase.",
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
              code: "preserve-prepared-target",
              effect: "preserve",
              description:
                "An import preparation retains its reviewed target tombstone and must be prepared again before commit.",
            },
            handler: null,
            order: 2,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "preserve-prepared-target",
              effect: "preserve",
              description:
                "A merge invalidates preparation against the original target rather than silently changing its approved identity.",
            },
            handler: null,
            order: 2,
          },
        },
      },
    }),
    defineEdge({
      key: "ImportSourceOrder.purchaseId",
      from: "row:ImportSourceOrder",
      to: "purchase",
      cardinality: "one",
      inverse: {
        key: "purchase.incoming.ImportSourceOrder.purchaseId",
        from: "purchase",
        to: "row:ImportSourceOrder",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "ImportSourceOrder.purchaseId",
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
        role: "history",
        label: "import source claims",
        description:
          "The accepted source order that produced this purchase and fences its replay. Deleting the purchase clears the link and keeps the row as the Email's accepted history.",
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
              code: "detach-import-order",
              effect: "detach",
              description:
                "The order association stays as the Email's accepted history with its Purchase link cleared, and its original-line Product bindings are removed; importing the same order again adds a new association beside it.",
            },
            handler: {
              module: "~/server/domains/purchase/repo/purchase",
              export: "purchaseDeleteEdgeHandlers",
              member: "detachSourceOrders",
            },
            order: 3,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-import-claim",
              effect: "repoint",
              description: "Source claims follow the surviving purchase.",
            },
            handler: null,
            order: 3,
          },
        },
      },
    }),
    defineEdge({
      key: "PurchasePaymentEvidence.purchaseId",
      from: "row:PurchasePaymentEvidence",
      to: "purchase",
      cardinality: "one",
      inverse: {
        key: "purchase.incoming.PurchasePaymentEvidence.purchaseId",
        from: "purchase",
        to: "row:PurchasePaymentEvidence",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "PurchasePaymentEvidence.purchaseId",
        constrained: true,
      },
      ownership: {
        kind: "column",
        column: "PurchasePaymentEvidence.purchaseId",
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
        role: "transaction",
        label: "payment evidence",
        description:
          "A captured shipment or order payment tied to this purchase.",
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
              code: "delete-payment-evidence",
              effect: "hard-delete",
              description:
                "Captured payment evidence has no meaning without its purchase.",
            },
            handler: null,
            order: 4,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-payment-evidence",
              effect: "repoint",
              description:
                "Captured payment evidence follows the surviving purchase.",
            },
            handler: null,
            order: 4,
          },
        },
      },
    }),
    defineEdge({
      key: "purchase/EntityAttachment.entityId",
      from: "row:EntityAttachment",
      to: "purchase",
      cardinality: "one",
      inverse: {
        key: "purchase.incoming.EntityAttachment.entityId",
        from: "purchase",
        to: "row:EntityAttachment",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "EntityAttachment.entityId",
        constrained: true,
        partition: {
          column: "EntityAttachment.entityKind",
          value: "purchase",
        },
      },
      ownership: {
        kind: "identity",
        column: "EntityAttachment.entityId",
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
        role: "media",
        label: "purchase documents",
        description:
          "A receipt, invoice, or other document attached to this purchase.",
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
              code: "soft-delete-association",
              effect: "soft-delete",
              description:
                "Image associations are soft-deleted with the purchase, and each file is\n      deleted too unless something else still references it.",
            },
            handler: null,
            order: 6,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "move-dedupe-and-soft-delete-source",
              effect: "move-dedupe",
              description:
                "The absorbed purchase's images move onto the survivor, skipping any already filed there, and the source associations are soft-deleted.",
            },
            handler: {
              module: "~/server/domains/purchase/repo/purchase",
              export: "purchaseMergeEdgeHandlers",
              member: "foldImages",
            },
            order: 6,
          },
        },
      },
    }),
    defineEdge({
      key: "FinancialTransactionAllocation.purchaseId",
      from: "row:FinancialTransactionAllocation",
      to: "purchase",
      cardinality: "one",
      inverse: {
        key: "purchase.incoming.FinancialTransactionAllocation.purchaseId",
        from: "purchase",
        to: "row:FinancialTransactionAllocation",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "FinancialTransactionAllocation.purchaseId",
        constrained: true,
      },
      ownership: {
        kind: "column",
        column: "FinancialTransactionAllocation.transactionId",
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
        role: "transaction",
        label: "settlement allocations",
        description:
          "A slice of one card or bank transaction attributed to this purchase. One real charge can settle several purchases, so the slice — not the whole transaction — is what this order settled. The amount is evidence only; spend remains SUM(Expense.cost).",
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
              code: "soft-delete-allocations-of-affected-transactions",
              effect: "soft-delete",
              description:
                "Deleting a purchase removes its settlement allocations — and, for a transaction that was split across this purchase and others, the sibling slices too, because a partial allocation set is not a legal state: a transaction has either none, or a set summing to its amount. Those transactions revert to unlinked evidence on their accounts; no amount changes. For the ordinary single-allocation transaction this is exactly equivalent to detaching it.",
            },
            handler: {
              module: "~/server/domains/purchase/repo/purchase",
              export: "purchaseDeleteEdgeHandlers",
              member: "removeWholeAllocationSets",
            },
            order: 9,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "move-and-sum-amounts-then-soft-delete-source",
              effect: "move-dedupe",
              description:
                "The absorbed purchase's settlement allocations move onto the survivor. Where BOTH purchases held a slice of the SAME transaction the two slices are SUMMED into one row rather than one being skipped — unlike images and product links an allocation carries an amount, so dropping the duplicate would destroy evidence and break the transaction's sum-to-amount invariant. The source rows are soft-deleted.",
            },
            handler: {
              module: "~/server/domains/purchase/repo/purchase",
              export: "purchaseMergeEdgeHandlers",
              member: "foldAllocations",
            },
            order: 9,
          },
        },
      },
    }),
  ],

  names: { singular: "Purchase", plural: "Purchases" },
  route: {
    listColumns: {
      module: "~/features/purchase/list-columns",
      export: "purchaseListOverride",
    },
    basePath: "purchases",
  },
  table: "Purchase",
  children: purchaseChildren,
  identifiers: { brand: "PurchaseId", shortcode: "PUR-" },
  presentation: {
    searchFacts: ["date", "expenseTotal"],
    state: { field: "reconciliation" },
    edit: {
      // Vendor, date, and total lead (the untitled remainder); how the
      // order is classified follows.
      sections: [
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
            "defaultTrade",
            "spendingCategoryId",
            "itemizationExpectation",
          ],
        },
      ],
    },
    titleField: "displayName",
    domain: "purchases",
    description: "Orders and their itemized expense lines.",
    emptyState: {
      title: "No purchases yet",
      description:
        "A purchase is created automatically the first time an expense records a vendor. Add one directly to file its invoice ahead of time.",
      actionLabel: "New Purchase",
    },
    icons: { phosphor: "Receipt", sfSymbol: "cart", emoji: "🧾" },
    detail: {
      // The header's key money facts.
      lines: [
        { label: "Stated total", field: "statedTotal" },
        { label: "Expense lines", field: "expenseTotal" },
        { label: "Settled", field: "financialReconciliationLabel" },
      ],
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
          title: "Settled",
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
      groups: [
        { id: "overview", title: "Overview" },
        { id: "money", title: "Money" },
        { id: "evidence", title: "Evidence" },
        { id: "record", title: "Record" },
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
          tab: "overview",
          title: "Expenses",
          relation: "expenses",
          filter: { descriptor: "purchaseIdFilter" },
          columns: [
            "name",
            "cost",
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
          id: "receiving",
          tab: "overview",
          title: "Receive into Inventory",
        },
        {
          kind: "relation",
          id: "products",
          tab: "overview",
          title: "Products",
          relation: "products",
          filter: { descriptor: "related:product.purchases" },
          columns: ["name", "brandId", "categoryId", "expenseTotal"],
        },
        {
          kind: "slot",
          id: "financial-settlement",
          tab: "money",
          group: "standalone",
          title: "Financial settlement",
          explanationField: "financialReconciliation",
        },
        {
          kind: "slot",
          id: "reconciliation",
          tab: "money",
          group: "standalone",
          title: "Reconciliation",
          explanationField: "reconciliation",
        },
        {
          kind: "slot",
          id: "project-allocation",
          tab: "money",
          group: "standalone",
          title: "Project allocation",
        },
        {
          kind: "fields",
          id: "spending",
          tab: "money",
          title: "Spending by category",
          fields: ["spendingCategorySummary"],
        },
        {
          kind: "relation",
          id: "payment-accounts",
          tab: "money",
          title: "Payment accounts",
          relation: "paymentAccounts",
          filter: { descriptor: "purchaseId" },
        },
        {
          kind: "relation",
          id: "emails",
          tab: "evidence",
          title: "Emails",
          relation: "emails",
          filter: { descriptor: "purchaseId" },
          columns: ["receivedAt", "sender", "linkState"],
          // Linked, then suggestions to act on, then dismissals, newest first.
          sort: { field: "linkState", direction: "asc" },
        },
        { kind: "slot", id: "runs", tab: "evidence", title: "Import runs" },
        {
          kind: "relation",
          id: "shipments",
          tab: "evidence",
          title: "Shipments",
          relation: "shipments",
          filter: { descriptor: "purchaseId" },
        },
        {
          kind: "fields",
          id: "order",
          tab: "record",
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
          id: "context",
          tab: "record",
          title: "Project and notes",
          fields: ["defaultProjectId", "displayLabel", "notes"],
        },
        {
          kind: "fields",
          id: "classification",
          tab: "record",
          title: "Classification",
          fields: [
            "spendingCategoryId",
            "itemizationExpectation",
            "spendingCategoryOrigin",
            "defaultTrade",
          ],
        },
        {
          kind: "fields",
          id: "coverage",
          tab: "record",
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
  },
  model: {
    research: { fillFields: ["spendingCategoryId"] },
    fields: [
      {
        key: "purchaserOverrideId",
        kind: "identifier",
        nullable: true,
        description:
          "Explicit purchaser. Clear to inherit from card access or linked vendor/email evidence.",
        reference: { entity: "ledgerParty" },
        control: { kind: "specialized", renderer: "entity-select" },
        display: { list: false },
        validation: {
          read: ledgerPartyShortcode.nullable(),
          create: ledgerPartyShortcode.nullable().default(null),
          update: ledgerPartyShortcode.nullable().optional(),
        },
      },
      {
        key: "purchaserId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "ledgerParty" },
        display: { list: false },
        validation: readOnly(ledgerPartyShortcode.nullable()),
      },
      {
        key: "bookingCoverage",
        kind: "enum",
        provenance: {
          kind: "derived",
          sources: [{ label: "Source evidence and booked expenses" }],
        },
        control: {
          kind: "select",
          options: [
            {
              value: "missing",
              label: "Missing",
              color: "destructive",
            },
            {
              value: "partial",
              label: "Partial",
              color: "warning",
            },
            {
              value: "recorded",
              label: "Recorded",
              color: "positive",
            },
          ],
        },
        display: {
          columnGroup: "Evidence",
          columnLabel: "Booked",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: readOnly(purchaseEvidenceCoverage.shape.booking),
      },
      {
        key: "documentCoverage",
        kind: "enum",
        provenance: {
          kind: "derived",
          sources: [{ label: "Source evidence and booked expenses" }],
        },
        control: {
          kind: "select",
          options: [
            {
              value: "missing",
              label: "Missing",
              color: "destructive",
            },
            {
              value: "present",
              label: "Present",
              color: "positive",
            },
            {
              value: "not_expected",
              label: "Not expected",
              color: "neutral-status",
            },
            {
              value: "unknown",
              label: "Unclassified",
              color: "neutral-status",
              glyph: {
                phosphor: "Question",
                sfSymbol: "questionmark.circle",
              },
            },
          ],
        },
        display: {
          columnGroup: "Evidence",
          columnLabel: "Documented",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: readOnly(purchaseEvidenceCoverage.shape.document),
      },
      {
        key: "itemizationCoverage",
        kind: "enum",
        provenance: {
          kind: "derived",
          sources: [{ label: "Source evidence and booked expenses" }],
        },
        control: {
          kind: "select",
          options: [
            {
              value: "missing",
              label: "Missing",
              color: "destructive",
            },
            {
              value: "present",
              label: "Present",
              color: "positive",
            },
            {
              value: "not_expected",
              label: "Not expected",
              color: "neutral-status",
            },
            {
              value: "unknown",
              label: "Unclassified",
              color: "neutral-status",
              glyph: {
                phosphor: "Question",
                sfSymbol: "questionmark.circle",
              },
            },
          ],
        },
        display: {
          columnGroup: "Evidence",
          columnLabel: "Itemized",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: readOnly(purchaseEvidenceCoverage.shape.itemization),
      },
      {
        key: "productsCoverage",
        kind: "enum",
        provenance: {
          kind: "derived",
          sources: [{ label: "Source evidence and booked expenses" }],
        },
        control: {
          kind: "select",
          options: [
            {
              value: "missing",
              label: "Missing",
              color: "destructive",
            },
            {
              value: "partial",
              label: "Partial",
              color: "warning",
            },
            {
              value: "present",
              label: "Present",
              color: "positive",
            },
            {
              value: "not_expected",
              label: "Not expected",
              color: "neutral-status",
            },
            {
              value: "unknown",
              label: "Unclassified",
              color: "neutral-status",
              glyph: {
                phosphor: "Question",
                sfSymbol: "questionmark.circle",
              },
            },
          ],
        },
        display: {
          columnGroup: "Evidence",
          columnLabel: "Products",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: readOnly(purchaseEvidenceCoverage.shape.products),
      },
      {
        display: { detail: false, list: false },
        key: "coverage",
        kind: "json",
        provenance: {
          kind: "derived",
          sources: [{ label: "Source evidence and booked expenses" }],
        },
        explanation: {
          ruleId: "purchase.coverage",
          description:
            "Booking, itemization, and Product coverage are evaluated independently against household expectations; documents are optional.",
        },
        validation: readOnly(purchaseEvidenceCoverage),
      },
      {
        key: "spendingCategorySummary",
        kind: "json",
        label: "Expense categories",
        provenance: {
          kind: "derived",
          sources: [{ label: "Live Expense category allocations" }],
        },
        display: {
          columnGroup: "Booking",
          columnLabel: "Categories",
          renderer: {
            detail: "spending-category-summary",
            list: "spending-category-summary",
          },
        },
        explanation: {
          ruleId: "purchase.expense-category-summary",
          description:
            "Category amounts come from the live Expense ledger and its canonical adjustment allocations. The Purchase fallback is not its category summary.",
        },
        validation: readOnly(spendingCategorySummarySchema),
      },
      {
        audit: true,
        key: "spendingCategoryOrigin",
        kind: "enum",
        label: "Fallback provenance",
        display: {
          list: false,
          optionRole: "category",
          optionColor: "domain-purchases",
          optionGlyph: { phosphor: "Clock", sfSymbol: "clock" },
          valueOptions: [
            { value: "legacy", label: "Legacy" },
            { value: "manual", label: "Manual" },
            { value: "source", label: "Source" },
          ],
        },
        validation: readOnly(purchaseSpendingCategoryOrigin.default("legacy")),
      },
      {
        key: "spendingCategoryId",
        label: "Fallback category",
        description:
          "Explicit fallback used only when an Expense has no more specific classification. Mixed Purchase categories come from its Expense lines.",
        kind: "identifier",
        nullable: true,
        reference: { entity: "spendingCategory" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
          suggest: {
            fillOnly: true,
            basis: ["displayLabel", "vendorId", "notes"],
            financeReview: { context: "finance" },
          },
        },
        // Empty on most rows; the expense categories column carries the booking.
        display: {
          columnGroup: "Booking",
          columnLabel: "Fallback",
          listHidden: true,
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
        key: "itemizationExpectation",
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          suggest: {
            basis: ["displayLabel", "vendorId", "spendingCategoryId", "notes"],
            rules: [
              `Suggest whether the household expects these purchases to be itemized: recorded as the order's own item lines, each goods line naming its Product. Online orders with retrievable order history (Amazon, Home Depot) are expected (required). Restaurant meals, groceries, in-store shops whose receipts are usually not kept, one-amount services, subscriptions and friend reimbursements are not_expected. No policy ever requires a receipt document. Use the actual purchase/source description when available; broad or mixed vendor/category evidence without a clear purpose remains unknown. Return a reviewed proposal only; never overwrite explicit decisions.`,
            ],
          },
          options: [
            {
              value: "unknown",
              label: "Unclassified",
              description:
                "Insufficient or mixed evidence; leave itemization expectation unclassified",
              color: "neutral-status",
              glyph: {
                phosphor: "Question",
                sfSymbol: "questionmark.circle",
              },
            },
            {
              value: "required",
              label: "Expected",
              description:
                "Household expects the order's item lines with their Products",
              color: "info",
            },
            {
              value: "not_expected",
              label: "Not expected",
              description:
                "Household does not expect item lines; one amount is enough",
              color: "neutral-status",
            },
          ],
        },
        display: {
          columnGroup: "Evidence",
          columnLabel: "Evidence",
          // A policy setting, Unknown on most rows; the coverage columns show
          // the outcome.
          listHidden: true,
          optionRole: "status",
          optionColor: "neutral-status",
        },
        resolution: {
          reset: { itemizationExpectation: null },
          resetSource: "purchaseEvidence",
          redundancy: "eligible",
        },
        explanation: {
          evidence: { kind: "policy" },
          ruleId: "purchase.effective-evidence-expectation",
          description:
            "An explicit Purchase itemization policy wins; otherwise the live Vendor policy supplies it, followed by the Purchase spending category.",
          projections: {
            list: "itemizationExpectation",
            detail: "itemizationExpectation",
            summary: "itemizationExpectation",
          },
          sourceDependencies: [
            {
              path: "fields.itemizationExpectation.result.decision.provenance.source",
              label: "Source",
            },
            {
              path: "fields.itemizationExpectation.current.assignment.value",
              label: "Stored override",
            },
          ],
        },
        validation: {
          read: z
            .enum(["unknown", "required", "not_expected"])
            .nullable()
            .default(null),
          create: z
            .enum(["unknown", "required", "not_expected"])
            .nullable()
            .default(null),
          update: z
            .enum(["unknown", "required", "not_expected"])
            .nullable()
            .optional(),
        },
      },
      {
        key: "defaultProjectId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "project" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
          suggest: {
            basis: ["displayLabel", "vendorId", "notes"],
            fillOnly: true,
          },
        },
        display: { list: false },
        validation: {
          read: projectShortcode.nullable(),
          create: projectShortcode.nullable().default(null),
          update: projectShortcode.nullable().optional(),
        },
      },
      {
        key: "defaultTrade",
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          options: selectControlOptions.trade,
          // Purchase has no "name" field — `displayLabel` is its closest
          // equivalent (the operator-facing text for the purchase).
          suggest: {
            fillOnly: true,
            basis: ["displayLabel", "vendorId", "notes"],
            rules: [TRADE_SUGGEST_RULE],
          },
        },
        display: { list: false },
        validation: {
          read: tradeSchema.nullable(),
          create: tradeSchema.nullable().default(null),
          update: tradeSchema.nullable().optional(),
        },
      },
      {
        key: "vendorId",
        kind: "identifier",
        reference: { entity: "vendor" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
          suggest: { basis: ["displayLabel", "orderId", "notes"] },
        },
        display: {
          columnGroup: "Order",
          // Vendor, date and total lead; the coverage statuses follow.
          listOrder: 1,
          labelPath: "vendorName",
          renderer: { list: "vendor-cell" },
        },
        validation: {
          read: vendorShortcode,
          create: vendorShortcode,
          update: vendorShortcode.optional(),
        },
      },
      {
        key: "orderId",
        semanticRole: "externalIdentifier",
        kind: "text",
        nullable: true,
        control: {
          kind: "text",
          placeholder: "Vendor order / receipt #",
        },
        display: {
          columnGroup: "Order",
          labelPath: "orderId",
          renderer: { list: "order-link" },
        },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      {
        key: "vendorAccountId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "vendorAccount" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
        },
        display: { list: false },
        validation: {
          read: vendorAccountShortcode.nullable(),
          create: vendorAccountShortcode.nullable().default(null),
          update: vendorAccountShortcode.nullable().optional(),
        },
      },
      {
        key: "displayLabel",
        kind: "text",
        nullable: true,
        control: {
          kind: "text",
          placeholder: "e.g. pocket hole jig + bits",
        },
        display: {
          columnLabel: "Label",
          width: "lg",
          mobile: { slot: "subtitle", priority: 5, interactive: true },
        },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().optional(),
          update: z.string().nullable().optional(),
        },
      },
      {
        key: "date",
        kind: "date",
        nullable: true,
        control: {
          kind: "date",
          initial: "today",
        },
        display: {
          columnGroup: "Order",
          listOrder: 2,
          format: "plainDate",
          mobile: { slot: "meta", priority: 30 },
        },
        validation: {
          read: plainDate
            .nullable()
            .describe(
              "The vendor order or receipt date, when supported by evidence",
            ),
          create: plainDate.nullable().optional(),
          update: plainDate.nullable().optional(),
        },
      },
      {
        key: "statedTotal",
        kind: "number",
        nullable: true,
        control: {
          kind: "number",
          renderer: "money",
          placeholder: "What the receipt says",
        },
        display: {
          columnGroup: "Booking",
          listOrder: 7,
          format: "currency",
          mobile: { slot: "trailing", priority: 1 },
          width: "sm",
        },
        validation: {
          read: wholeCentAmount.nullable(),
          create: wholeCentAmount.nullable().default(null),
          update: wholeCentAmount.nullable().optional(),
        },
      },
      {
        key: "notes",
        kind: "text",
        nullable: true,
        control: {
          kind: "textarea",
          placeholder: "Anything worth remembering",
        },
        display: { columnGroup: "Order", width: "xl" },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      ...galleryWriteFields({
        pickers: true,
        order: z
          .array(imageShortcode)
          .describe("existing document ids in display order")
          .optional(),
      }),
      idField(purchaseShortcode),
      {
        display: {},
        // Resolved through the join; null only if the vendor was soft-deleted.
        key: "vendorName",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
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
        // Link out to the vendor's own order page, derived at read time from
        // `vendor.orderUrlTemplate` + `orderId` (see `purchaseOrderUrl`). Read-only
        // and absent from the create/update shapes — nothing stores it, and null
        // simply means this order isn't linkable.
        key: "orderUrl",
        kind: "text",
        nullable: true,
        validation: readOnly(z.url().nullable()),
      },
      {
        key: "expenseCount",
        kind: "number",
        // The count beside its unpriced lines ("5 · 2 unpriced"), composed by
        // the server; the field itself stays the numeric sort value.
        display: {
          columnGroup: "Booking",
          columnBar: true,
          detail: false,
          labelPath: "expenseCountLabel",
          width: "sm",
          mobile: { slot: "meta", priority: 50 },
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "expense", relation: "expenses" }],
        },
        explanation: {
          ruleId: "purchase.expense-count",
          description:
            "Expense count is the number of live expense lines linked to this purchase.",
          readPath: "expenseCount",
        },
        validation: readOnly(z.number().int()),
      },
      {
        display: { detail: false, list: false },
        // Live Expenses whose cost has not been recorded yet.
        key: "unpricedExpenseCount",
        kind: "number",
        validation: readOnly(z.number().int()),
      },
      {
        // `SUM(cost)` over this purchase's live expenses. THIS is the purchase's
        // spend; `statedTotal` is only what the paperwork claimed. They may
        // legitimately disagree — see the reconciliation note on `statedTotal`.
        key: "expenseTotal",
        kind: "number",
        // `SUM(Expense.cost)`: a negative total (a net credit) reads as money
        // in, a positive one (spend) stays neutral.
        display: {
          columnGroup: "Booking",
          columnBar: true,
          detail: false,
          columnLabel: "Total",
          width: "sm",
          format: "signedCurrency",
          mobile: { slot: "trailing", priority: 5 },
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "expense", relation: "expenses" }],
        },
        explanation: {
          ruleId: "purchase.expense-total",
          description:
            "Expense total is the sum of cost across this purchase's live expense lines, including refunds.",
          readPath: "expenseTotal",
          sourceDependencies: [
            { path: "expenseCount", label: "Live expense count" },
            { path: "unpricedExpenseCount", label: "Unpriced expense count" },
          ],
        },
        validation: readOnly(money),
      },
      {
        key: "reconciliation",
        kind: "json",
        display: {
          columnGroup: "Booking",
          detail: false,
          labelPath: "reconciliationLabel",
          renderer: { list: "reconciliation-status" },
          valueOptions: [
            {
              value: "match",
              quiet: true,
              label: "Reconciles",
              phase: "finished",
              stage: "done",
              color: "positive",
            },
            {
              value: "refund_adjusted",
              label: "Refund-adjusted",
              phase: "finished",
              stage: "done",
              color: "neutral-status",
            },
            {
              value: "mismatch",
              label: "Needs review",
              phase: "needs",
              stage: "needs_you",
              color: "warning",
            },
            {
              value: "unknown",
              label: "No stated total",
              phase: "active",
              stage: "waiting",
              color: "neutral-status",
              glyph: {
                phosphor: "Question",
                sfSymbol: "questionmark.circle",
              },
            },
          ],
          optionRole: "status",
          optionColor: "neutral-status",
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "expense", relation: "expenses" }],
        },
        explanation: {
          ruleId: "purchase.expense-reconciliation",
          description:
            "Expense reconciliation compares the stated total with the live expense total and records missing-price coverage.",
          readPath: "reconciliation",
          sourceDependencies: [
            { path: "statedTotal", label: "Stated total" },
            { path: "expenseTotal", label: "Live expense total" },
            { path: "unpricedExpenseCount", label: "Unpriced expense count" },
          ],
        },
        validation: readOnly(purchaseReconciliation),
      },
      labelField("expenseCountLabel", "Live expense lines"),
      labelField("reconciliationLabel", "Stated and expense totals"),
      labelField("financialReconciliationLabel", "Settlement allocations"),
      {
        // Settlement evidence only; never participates in spend rollups.
        key: "financialReconciliation",
        kind: "json",
        display: {
          columnGroup: "Settlement",
          detail: false,
          columnLabel: "Financial",
          labelPath: "financialReconciliationLabel",
          renderer: { list: "financial-settlement" },
          valueOptions: [
            {
              value: "unknown",
              label: "No evidence",
              stage: "waiting",
              color: "neutral-status",
              glyph: {
                phosphor: "Question",
                sfSymbol: "questionmark.circle",
              },
            },
            {
              value: "pending",
              label: "Pending",
              stage: "waiting",
              color: "warning",
            },
            {
              value: "match",
              label: "Settled",
              stage: "done",
              color: "positive",
            },
            {
              value: "mismatch",
              label: "Mismatch",
              stage: "needs_you",
              color: "destructive",
            },
          ],
          optionRole: "status",
          optionColor: "neutral-status",
        },
        provenance: {
          kind: "derived",
          sources: [
            {
              entity: "financialTransaction",
              relation: "financial-transactions",
            },
          ],
        },
        explanation: {
          ruleId: "purchase.financial-reconciliation",
          description:
            "Financial reconciliation compares the purchase total with confirmed settlement allocations; it does not change purchase spend.",
          readPath: "financialReconciliation",
          sourceDependencies: [
            { path: "statedTotal", label: "Stated purchase total" },
            {
              path: "financialReconciliation",
              label: "Settlement allocation summary",
            },
          ],
        },
        validation: readOnly(financialReconciliationSummary),
      },
      {
        key: "documentCount",
        kind: "number",
        display: {
          columnGroup: "Evidence",
          columnBar: true,
          detail: false,
          // Document coverage already reports whether evidence is attached.
          listHidden: true,
          width: "xs",
          mobile: { slot: "meta", priority: 70 },
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "image", relation: "images" }],
        },
        explanation: {
          ruleId: "purchase.document-count",
          description:
            "Document count is the number of live images attached to this purchase.",
          readPath: "documentCount",
        },
        validation: readOnly(z.number().int()),
      },
      {
        display: { detail: false, list: false },
        key: "images",
        kind: "json",
        provenance: {
          kind: "derived",
          sources: [{ entity: "image", relation: "images" }],
        },
        explanation: {
          ruleId: "purchase.images",
          description:
            "Purchase images are the current live document attachments in canonical attachment order; detail keeps each document classification while list and summary surfaces select the same images through the display-image projection.",
          projections: {
            list: "displayImages",
            detail: "images",
            summary: "displayImages",
          },
          sourceDependencies: [
            { path: "displayImages", label: "Selected purchase images" },
          ],
        },
        validation: readOnly(purchaseImages),
      },
      {
        output: false,
        key: "transactionCount",
        kind: "number",
        label: "Transactions",
        display: {
          columnGroup: "Settlement",
          detail: false,
          listHidden: true,
          width: "xs",
          readPath: "financialReconciliation.transactionCount",
          format: "count",
        },
        provenance: {
          kind: "derived",
          sources: [
            {
              entity: "financialTransaction",
              relation: "financial-transactions",
            },
          ],
        },
        explanation: {
          ruleId: "purchase.transaction-count",
          description:
            "Transaction count is the number of confirmed financial transactions included in this purchase's settlement reconciliation.",
          projections: {
            list: "financialReconciliation.transactionCount",
            summary: "financialReconciliation.transactionCount",
          },
          sourceDependencies: [
            {
              path: "financialReconciliation",
              label: "Financial reconciliation",
            },
          ],
        },
      },
      {
        display: { detail: false, list: false },
        // `purchaseLabel({...})` — order id, else vendor + date, else vendor,
        // with a nonblank `displayLabel` appended. `displayLabel` alone is
        // nullable and user-editable, so it cannot serve as the title field.
        key: "displayName",
        kind: "text",
        validation: readOnly(z.string()),
      },
      timestampField("createdAt", { detail: false, list: false }),
      timestampField("updatedAt", { detail: false, list: false }),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
    ],
    storage: [
      "spendingCategoryId",
      {
        key: "spendingCategoryOrigin",
        specialized: "enum:spendingCategoryOrigin",
        defaultValue: "legacy",
      },
      {
        key: "itemizationExpectation",
        specialized: "enum:itemizationExpectation",
      },
      {
        key: "id",
        specialized: "primary-key:PurchaseId",
      },
      { key: "shortcode", specialized: "shortcode" },
      "vendorId",
      "vendorAccountId",
      "purchaserOverrideId",
      "defaultProjectId",
      { key: "defaultTrade", specialized: "enum:trade" },
      "orderId",
      "displayLabel",
      "date",
      { key: "statedTotal", specialized: "minor-unit-money" },
      "notes",
      { key: "createdAt" },
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
    ],

    derived: {
      reconciliationGap: { type: "number" },
      // The live vendor's name.
      vendorId: { type: "text" },
      expenseCount: { rollup: "count", via: "expenses" },
      expenseTotal: { rollup: "sum", via: "expenses.cost" },
      documentCount: { rollup: "count", via: "images" },
      // The expense total of a purchase with at least one priced line.
      pricedExpenseTotal: { type: "number" },
      expenseStatus: {
        type: "enum",
        options: ["empty", "unpriced", "priced"],
      },
      hasDocuments: { type: "boolean" },
      // The settlement-mismatch gap, less an active evidence-bound exception.
      financialReconciliation: { type: "enum", options: ["mismatch"] },
      // The paperwork verdict; an excepted mismatch has none.
      reconciliation: {
        type: "enum",
        options: [...purchaseReconciliation.options],
      },
      // The effective purchaserId, filtered through its candidate row set.
      effectivePurchaser: { type: "text" },
    },
    sort: {
      fields: [
        "date",
        "orderId",
        "displayLabel",
        "statedTotal",
        "vendorId",
        "expenseCount",
        "expenseTotal",
        "reconciliationGap",
        "reconciliation",
        "documentCount",
        "createdAt",
        "updatedAt",
      ],
    },
    grouping: ["reconciliation"],
    intents: {
      fields: {
        capture: [
          "vendorId",
          "vendorAccountId",
          "defaultProjectId",
          "defaultTrade",
          "date",
          "orderId",
          "displayLabel",
          "statedTotal",
          "notes",
        ],
        full: [
          "purchaserOverrideId",
          "spendingCategoryId",
          "itemizationExpectation",
          "vendorId",
          "vendorAccountId",
          "defaultProjectId",
          "defaultTrade",
          "date",
          "orderId",
          "displayLabel",
          "statedTotal",
          "notes",
        ],
        vendor: ["vendorId"],
        identity: ["date", "orderId", "notes"],
      },
      create: ["capture", "full"],
      update: ["full", "vendor", "identity"],
    },
  },
  fields: {
    create: {
      module: "@cubby/schemas/purchase",
      export: "purchaseCreateInput",
    },
    update: {
      module: "@cubby/schemas/purchase",
      export: "purchaseUpdateData",
    },

    list: {
      module: "@cubby/schemas/purchase-raw-read",
      export: "rawPurchaseListItemOut",
    },
  },
  // One vendor order, receipt, or deliberately separate purchase event — the
  // home for vendor-side truth (literal stated total, documents, identity).
  // No money is summed from this table: spend is `SUM(Expense.cost)`.
  storage: {
    columns: [{ key: "runId", kind: "identifier", reference: "run" }],
    indexes: [
      // One order = one purchase. PARTIAL on `orderId IS NOT NULL`, which is
      // what lets the many `(vendorId, null)` purchase events coexist. This
      // index is also what makes `findOrCreatePurchase` unambiguous (no
      // "which purchase?" branch on the import hot path) and why no
      // `splitPurchase` operation is needed at all.
      {
        on: ["vendorId", "orderId"],
        unique: true,
        where: "{orderId} IS NOT NULL AND {deletedAt} IS NULL",
      },
      { on: ["date"] },
      { trigram: "orderId" },
      {
        name: "Purchase_normalized_order_hash_idx",
        on: [{ sql: `md5(${NORMALIZED_ORDER_ID_SQL.join("{orderId}")})` }],
        where: "{orderId} IS NOT NULL AND {deletedAt} IS NULL",
      },
      { trigram: "displayLabel" },
    ],
    checks: [
      { column: "spendingCategoryOrigin" },
      {
        name: "Purchase_statedTotal_minor_range_check",
        sql: "{statedTotal} IS NULL OR abs({statedTotal}) <= 100000000000000",
      },
    ],
    relations: {
      vendor: "vendorId",
      expenses: { many: "expense" },
      images: { many: "entityAttachment" },
      settlementAllocations: { many: "financialTransactionAllocation" },
    },
  },
  filters: {
    audit: true,
    schema: {
      module: "@cubby/schemas/purchase",
      export: "purchaseFilterFields",
    },
    descriptors: [
      {
        columnId: "spendingCategoryOrigin",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter by fallback provenance...",
        options: [
          { value: "legacy", label: "Legacy" },
          { value: "manual", label: "Manual" },
          { value: "source", label: "Source" },
        ],
      },
      {
        columnId: "itemizationExpectation",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter by itemization expectation...",
      },
      {
        columnId: "defaultProjectId",
        kind: "idMulti",
        deriveSchema: true,
        brandRef: { entity: "project" },
        placeholder: "Filter by default project...",
      },
      {
        columnId: "defaultTrade",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter by default trade...",
      },
      {
        columnId: "purchaserOverrideId",
        placeholder: "Filter by purchaser override...",
        kind: "idMulti",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
      },
      {
        columnId: "purchaserId",
        urlKey: "purchaser",
        kind: "idMulti",
        label: "Purchaser",
        placeholder: "Filter by purchaser...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
        derived: "effectivePurchaser",
        schemaDescription:
          "Effective purchaser (the displayed purchaserId): Ledger Party codes or @me. Values OR together.",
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
        kind: "idMulti",
        placeholder: "Filter by vendor...",
        optionsKey: "vendor",
        brandRef: { entity: "vendor" },
        deriveSchema: true,
      },
      {
        columnId: "orderId",
        field: "orderIdPresenceFilter",
        kind: "presence",
        deriveSchema: true,
        placeholder: "Filter by order id...",
        options: [
          { value: "has", label: "Has order id", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
      },
      {
        columnId: "date",
        kind: "range",
        placeholder: "Filter by date...",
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
        placeholder: "Filter by stated total...",
        deriveSchema: true,
        options: [
          { value: "has", label: "Has stated total", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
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
        kind: "range",
        derived: "pricedExpenseTotal",
        placeholder: "Filter by expense total...",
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
        options: [
          { value: "has", label: "Has documents", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
      },
      {
        columnId: "transactionCount",
        field: "financialTransactionPresenceFilter",
        urlKey: "transactions",
        kind: "presence",
        placeholder: "Filter by transactions...",
        options: [
          { value: "has", label: "Has transactions", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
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
      {
        columnId: "related:purchase.expenses",
        field: "expenseSearch",
        urlKey: "related-expense",
        kind: "text",
        placeholder: "Search related expenses...",
      },
      {
        columnId: "expenseId",
        kind: "idMulti",
        placeholder: "Filter by related expenses id...",
        brandRef: { entity: "expense" },
      },
      {
        columnId: "expensePresenceFilter",
        kind: "presence",
        placeholder: "Filter related expenses presence...",
      },
      {
        columnId: "related:purchase.transactions",
        field: "financialTransactionSearch",
        urlKey: "related-financialTransaction",
        kind: "text",
        placeholder: "Search related financial transactions...",
      },
      {
        columnId: "financialTransactionId",
        kind: "idMulti",
        placeholder: "Filter by related financial transactions id...",
        brandRef: { entity: "financialTransaction" },
      },
      {
        columnId: "financialTransactionPresenceFilter",
        kind: "presence",
        placeholder: "Filter related financial transactions presence...",
      },
      {
        columnId: "related:purchase.products",
        field: "productSearch",
        urlKey: "related-product",
        kind: "text",
        placeholder: "Search related products...",
      },
      {
        columnId: "productId",
        kind: "idMulti",
        placeholder: "Filter by related products id...",
        brandRef: { entity: "product" },
      },
      {
        columnId: "productPresenceFilter",
        kind: "presence",
        placeholder: "Filter related products presence...",
      },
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
        placeholder: "Filter by project id...",
        brandRef: { entity: "project" },
      },
      {
        columnId: "projectPresenceFilter",
        kind: "presence",
        placeholder: "Filter project presence...",
      },
    ],
  },

  // Related rows the search document reads (ADR 0021).
  search: {
    mode: "lexical",
    inputs: [
      ...imageDescriptionInputs("purchase"),
      { table: "Vendor", match: { id: "vendorId" } },
    ],
  },
  capabilities: {
    backgroundResultAlert: { amountField: "statedTotal" },
    suggestions: [],
    dataQuality: {
      // Rows the stored evaluator reads beyond its own row (ADR 0021).
      inputs: [
        {
          table: "Email",
          match: { id: "id" },
          columns: ["orderMailId", "ledgerPartyId", "deletedAt"],
          path: [
            { table: "Email", from: "id", to: "orderMailId" },
            { table: "OrderMailEvent", from: "orderMailId", to: "id" },
            {
              table: "EmailPurchaseDecision",
              from: "eventId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "OrderMail",
          match: { id: "id" },
          path: [
            { table: "OrderMailEvent", from: "orderMailId", to: "id" },
            {
              table: "EmailPurchaseDecision",
              from: "eventId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "OrderMailEvent",
          match: { id: "id" },
          path: [
            {
              table: "EmailPurchaseDecision",
              from: "eventId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "OrderMailAttachment",
          match: { orderMailId: "id" },
          path: [
            { table: "OrderMailEvent", from: "orderMailId", to: "id" },
            {
              table: "EmailPurchaseDecision",
              from: "eventId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "LedgerParty",
          match: { id: "id" },
          path: [
            { table: "VendorAccount", from: "ledgerPartyId", to: "id" },
            { table: "Purchase", from: "vendorAccountId", to: "id" },
          ],
        },
        {
          table: "EntityLink",
          match: { fromEntityId: "id" },
          where: { kind: "purchaseProduct" },
        },

        {
          table: "EntityExternalId",
          match: { entityId: "id" },
          where: { entityKind: "purchase" },
        },

        {
          // An explicit path keeps this a fanout input: pending tickets name it.
          table: "EmailPurchaseDecision",
          match: { purchaseId: "id" },
          path: [{ table: "Purchase", from: "id", to: "id" }],
        },
        {
          table: "Suggestion",
          match: { recordId: "id" },
          where: { entity: "purchase" },
        },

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
          path: [{ table: "Purchase", from: "id", to: "id" }],
        },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Expense", from: "productId", to: "purchaseId" },
            { table: "Purchase", from: "id", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Expense", from: "productId", to: "purchaseId" },
          { table: "Purchase", from: "id", to: "id" },
        ]),
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [{ table: "Purchase", from: "vendorId", to: "id" }],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Purchase", from: "vendorId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [
            { table: "Expense", from: "productId", to: "purchaseId" },
            { table: "Purchase", from: "id", to: "id" },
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
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Expense", from: "productId", to: "purchaseId" },
          { table: "Purchase", from: "id", to: "id" },
        ]),
        {
          table: "FinancialTransactionAllocation",
          match: { purchaseId: "id" },
        },
        {
          table: "FinancialTransaction",
          match: { id: "id" },
          path: [
            {
              table: "FinancialTransactionAllocation",
              from: "transactionId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "FinancialAccount",
          match: { id: "id" },
          path: [
            { table: "FinancialTransaction", from: "accountId", to: "id" },
            {
              table: "FinancialTransactionAllocation",
              from: "transactionId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "FinancialAccount",
          match: { providerVendorId: "id" },
          columns: [
            "identity",
            "ledgerPartyId",
            "providerVendorId",
            "deletedAt",
          ],
          path: [{ table: "Purchase", from: "vendorId", to: "id" }],
        },
        {
          table: "EntityLink",
          match: { fromEntityId: "id" },
          where: { kind: "purchasePaymentAccount" },
        },
        {
          table: "FinancialAccount",
          match: { id: "id" },
          path: [
            {
              table: "EntityLink",
              from: "toEntityId",
              to: "fromEntityId",
              where: { kind: "purchasePaymentAccount" },
            },
          ],
        },
        { table: "ImportSourceOrder", match: { purchaseId: "id" } },
        { table: "PurchasePaymentEvidence", match: { purchaseId: "id" } },
        {
          table: "SpendingCategory",
          match: { id: "spendingCategoryId" },
          columns: ["deletedAt", "itemizationExpectation"],
        },
        { table: "VendorAccount", match: { id: "vendorAccountId" } },
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "categoryId"],
          path: [
            {
              table: "EntityLink",
              from: "toEntityId",
              to: "fromEntityId",
              where: { kind: "purchaseProduct" },
            },
          ],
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
            { table: "Expense", from: "productId", to: "purchaseId" },
          ],
        },
        {
          table: "Email",
          match: { ledgerPartyId: "id" },
          path: [
            { table: "ImportSourceClaim", from: "ledgerPartyId", to: "id" },
            {
              table: "ImportSourceOrder",
              from: "sourceClaimId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "ImportSourceClaim",
          match: { ledgerPartyId: "id" },
          path: [
            { table: "ImportSourceClaim", from: "ledgerPartyId", to: "id" },
            {
              table: "ImportSourceOrder",
              from: "sourceClaimId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "OrderMail",
          match: { ledgerPartyId: "id" },
          path: [
            { table: "ImportSourceClaim", from: "ledgerPartyId", to: "id" },
            {
              table: "ImportSourceOrder",
              from: "sourceClaimId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "LedgerParty",
          match: { id: "id" },
          path: [
            { table: "ImportSourceClaim", from: "ledgerPartyId", to: "id" },
            {
              table: "ImportSourceOrder",
              from: "sourceClaimId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "LedgerParty",
          match: { id: "id" },
          path: [{ table: "Purchase", from: "purchaserOverrideId", to: "id" }],
        },
        {
          table: "OrderMailEvent",
          match: { orderMailId: "id" },
          path: [
            { table: "Email", from: "orderMailId", to: "ledgerPartyId" },
            { table: "ImportSourceClaim", from: "ledgerPartyId", to: "id" },
            {
              table: "ImportSourceOrder",
              from: "sourceClaimId",
              to: "purchaseId",
            },
          ],
        },
        {
          table: "OrderMailAttachment",
          match: { orderMailId: "id" },
          path: [
            { table: "Email", from: "orderMailId", to: "ledgerPartyId" },
            { table: "ImportSourceClaim", from: "ledgerPartyId", to: "id" },
            {
              table: "ImportSourceOrder",
              from: "sourceClaimId",
              to: "purchaseId",
            },
          ],
        },

        { table: "Expense", match: { purchaseId: "id" } },
        { table: "Vendor", match: { id: "vendorId" } },
        {
          table: "ImportSourceProduct",
          match: { sourceOrderId: "id" },
          path: [{ table: "ImportSourceOrder", from: "id", to: "purchaseId" }],
        },
      ],
      exceptions: true,
      related: ["product"],
      checks: [
        {
          id: "purchase_vendor_account",
          satisfiedLabel: "Vendor account recorded",
          placement: { field: "vendorAccountId" },
          facet: "identity",
          exceptions: "forbidden",
          label: "Missing vendor account",
          message: "Purchase is not assigned to a member's vendor account.",
        },
        {
          id: "purchase_date",
          satisfiedLabel: "Date recorded",
          placement: { field: "date" },
          facet: "identity",
          label: "Missing date",
          message: "Purchase date is not recorded.",
        },
        {
          id: "order_id",
          satisfiedLabel: "Order ID recorded",
          placement: { field: "orderId" },
          facet: "paperwork",
          label: "Missing order ID",
          message: "Vendor order or receipt ID is not recorded.",
        },
        {
          id: "stated_total",
          satisfiedLabel: "Stated total recorded",
          placement: { field: "statedTotal" },
          facet: "paperwork",
          label: "Missing stated total",
          message: "Literal vendor-stated total is not recorded.",
        },
        {
          id: "empty_expenses",
          satisfiedLabel: "Expenses recorded",
          placement: { section: "expenses" },
          facet: "ledger",
          label: "No expense lines",
          message: "Purchase has no live Expenses.",
        },
        {
          id: "purchase_spending_category_origin",
          satisfiedLabel: "Fallback provenance reviewed",
          placement: { field: "spendingCategoryOrigin" },
          facet: "identity",
          exceptions: "forbidden",
          label: "Review legacy fallback",
          message:
            "This stored Purchase fallback predates classification provenance. Review it before treating it as a deliberate default.",
        },
        {
          id: "purchase_itemization_expectation",
          satisfiedLabel: "Itemization expectation classified",
          placement: { field: "itemizationExpectation" },
          facet: "paperwork",
          exceptions: "forbidden",
          label: "Itemization expectation",
          message: "Whether this Purchase should be itemized is unclassified.",
        },
        {
          id: "purchase_itemization",
          satisfiedLabel: "Itemized",
          placement: { section: "expenses" },
          facet: "ledger",
          label: "Itemization",
          message:
            "The order is not yet broken into item lines with their Products.",
        },
        {
          id: "unpriced_expense",
          satisfiedLabel: "Expense prices complete",
          placement: { section: "expenses" },
          facet: "ledger",
          label: "Unpriced expense line",
          message: "At least one linked, non-future Expense is unpriced.",
        },
        {
          id: "paperwork_mismatch",
          satisfiedLabel: "Paperwork consistent",
          placement: { section: "reconciliation" },
          facet: "paperwork",
          kind: "defect",
          label: "Paperwork mismatch",
          message:
            "Expense total differs from the literal vendor-stated total, and posted refunds do not fully explain it.",
        },
        {
          id: "settlement_reference",
          satisfiedLabel: "Settlement evidence linked",
          placement: { section: "financial-settlement" },
          facet: "settlement",
          label: "No settlement evidence",
          message:
            "No posted qualifying FinancialTransaction with external or cash-account evidence is linked.",
        },
        {
          id: "settlement_mismatch",
          satisfiedLabel: "Settlement consistent",
          placement: { section: "financial-settlement" },
          facet: "settlement",
          kind: "defect",
          label: "Settlement mismatch",
          message:
            "Settlement evidence differs from incurred Expenses. Review the ledger and source evidence, or record a reasoned expected mismatch.",
        },
        {
          id: "settlement_party_conflict",
          satisfiedLabel: "Settled by the order's member",
          placement: { section: "financial-settlement" },
          facet: "settlement",
          kind: "defect",
          label: "Settled from another member's account",
          message:
            "A settling transaction's account is not one this order's member could use on that date. Move the charge to its own order, or record confirmed shared use.",
        },
        {
          id: "settlement_tender_conflict",
          satisfiedLabel: "Settled by a paying account",
          placement: { section: "financial-settlement" },
          facet: "settlement",
          kind: "defect",
          label: "Settled from an account that did not pay",
          message:
            "A settling transaction's account is not among the accounts this order's payment evidence or payment-account links name. Move the charge, link the paying account, or record the confirmed payment method.",
        },
      ],
    },
    images: {
      storage: "gallery",
      preserveGalleryProjection: true,
      displaySources: [
        {
          relationPath: ["products"],
        },
        {
          relationPath: ["vendor"],
        },
      ],
      ingress: [
        { kind: "self", routeId: "purchase-self" },
        {
          kind: "createSelf",
          routeId: "purchase-new",
          enabled: false,
          disabledReason:
            "Purchases need vendor and order details a photo can't supply; create one in Purchases first",
        },
      ],
      routing: {
        category: "documents",
        candidateFields: ["displayLabel", "orderId", "notes"],
        temporalFields: ["date"],
        lifecycleFilters: [],
        signals: {
          ocrFields: ["displayLabel", "orderId", "notes"],
          classifierLabels: ["receipt"],
        },
        abstention: { minimumScore: 0.76, minimumMargin: 0.14 },
      },
    },
    delete: { mode: "soft", bulk: true },
    merge: true,
    // Web refuses a merge across vendors before the kernel merge runs.
    mergeFlow: "specialized",
  },
  extensions: {
    ports: {
      reports: {
        module: "~/server/domains/purchase/repo/report-bindings",
        export: "reportBindings",
      },
      repository: {
        module: "~/server/domains/purchase/repo/purchase.repository",
        export: "purchaseRepository",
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
          .field("purchaserOverrideId")
          .named("purchaser-override", "Purchaser override", {
            inverseOmit:
              "LedgerParty.purchases lists the effective purchaser, which every override already decides.",
          }),
        "ledgerParty.purchase.purchaser-override",
      ),
      // Accepted import sources, reviewed links and live suggestions (ADR 0011).
      r.declare(
        r
          .derived("email", "many", "purchaseId", [
            "ImportSourceOrder",
            "EmailPurchaseDecision",
            "OrderMailEvent",
          ])
          .named("emails", "Emails", {
            sources: [
              r
                .query("purchaseEmails", "many")
                .source("accepted", "Accepted Email evidence"),
            ],
          }),
        "email.purchase.emails",
      ),
      r.declare(
        r
          .field("spendingCategoryId")
          .named("spendingCategory", "Spending category"),
        "spendingCategory.purchases",
      ),
      r.declare(
        r.field("vendorId").named("vendor", "Vendor"),
        "vendor.purchases",
      ),
      r.declare(
        r.field("vendorAccountId").named("vendor-account", "Vendor account"),
        "vendorAccount.purchases",
      ),
      r.declare(r.images(), "image.purchase.images"),
      r.declare(
        r
          .path("financialTransaction", "many", [
            {
              edge: "FinancialTransactionAllocation.purchaseId",
              direction: "incoming",
            },
            {
              edge: "FinancialTransactionAllocation.transactionId",
              direction: "outgoing",
            },
          ])
          .named("financial-transactions", "Financial transactions", {
            view: {
              key: "transactions",
              columnGroup: "Settlement",
              order: "newest",
              defaultVisible: true,
            },
          }),
        "financialTransaction.purchase",
      ),
      r.declare(
        r
          .path("expense", "many", [
            { edge: "Expense.purchaseId", direction: "incoming" },
          ])
          .named("expenses", "Expenses", {
            view: {
              columnGroup: "Booking",
              order: "newest",
              defaultVisible: true,
            },
          }),
        "expense.purchase",
      ),
      r.declare(
        r
          .path("product", "many", [
            { edge: "Expense.purchaseId", direction: "incoming" },
            { edge: "Expense.productId", direction: "outgoing" },
          ])
          .named("products", "Products", {
            view: { columnGroup: "Booking" },
            sourceKey: "expense",
            sources: [
              r
                .link("purchaseProduct", "outgoing")
                .source("explicit", "Explicit product link"),
            ],
            mutation: {
              source: "explicit",
              itemSchema: {
                module: "@cubby/schemas/common",
                export: "entityRelationReferenceItemSchema",
              },
              rowSchema: {
                module: "@cubby/schemas/purchase",
                export: "purchaseProductOut",
              },
              adapter: {
                module: "~/server/domains/purchase/repo/purchase-products",
                export: "purchaseProductsRelationAdapter",
              },
              audiences: ["browser", "mcp"],
            },
          }),
        "product.purchases",
      ),
      r.declare(
        r
          .link("purchasePaymentAccount", "outgoing")
          .named("paymentAccounts", "Payment accounts", {
            sourceKey: "explicit",
            mutation: {
              source: "explicit",
              itemSchema: {
                module: "@cubby/schemas/common",
                export: "entityRelationReferenceItemSchema",
              },
              rowSchema: {
                module: "@cubby/schemas/purchase",
                export: "purchasePaymentAccountOut",
              },
              adapter: {
                module:
                  "~/server/domains/purchase/repo/purchase-payment-accounts",
                export: "purchasePaymentAccountsRelationAdapter",
              },
              audiences: ["browser", "mcp"],
            },
          }),
        "financialAccount.purchase.paymentAccounts",
      ),
      r.declare(
        r.field("defaultProjectId").named("defaultProject", "Default project"),
        "project.defaultPurchases",
      ),
      r.declare(
        r
          .path("project", "many", [
            { edge: "Expense.purchaseId", direction: "incoming" },
            { edge: "Expense.projectId", direction: "outgoing" },
          ])
          .named("projects", "Projects", {
            view: { columnGroup: "Booking" },
          }),
        "project.purchases",
      ),
    ],
  }),
  readSchemas,
);
