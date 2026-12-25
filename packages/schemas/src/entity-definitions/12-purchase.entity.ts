import { fkEdge } from "./edges";
import { galleryWriteFields } from "./image-fields";
import {
  defaultVal,
  entitySelect,
  hiddenField,
  idField,
  optionalVal,
  readField,
  readOnly,
  requiredVal,
  timestampField,
} from "./field-policy";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import { labelField } from "./label-field.js";
import { NORMALIZED_ORDER_ID_SQL } from "../purchase-order-identity";
import { spendingCategorySummarySchema } from "../spending-classification";
import {
  purchaseEvidenceCoverage,
  ITEMIZATION_SUGGEST_RULE,
  itemizationExpectationOptions,
  itemizationExpectationOverride,
} from "../purchase-evidence-policy";
import { spendingCategoryShortcode } from "../identifier-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { purchaseFilters } from "./12-purchase/filters.js";
import { purchasePresentation } from "./12-purchase/presentation.js";
import { selectControlOptions } from "./select-control-options.js";
import { plainDate } from "@cubby/schemas/base-entity";
import { FILTER_ANY } from "@cubby/schemas/filter-sentinel-fields";
import { financialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";
import {
  emailShortcode,
  financialAccountShortcode,
  ledgerPartyShortcode,
  imageShortcode,
  outingShortcode,
  productShortcode,
  purchaseShortcode,
  projectShortcode,
  shipmentShortcode,
  vendorShortcode,
  vendorAccountShortcode,
} from "../identifier-fields.js";
import { imageUrlSummary } from "@cubby/schemas/image-summary";
import {
  foreignCurrencyCode,
  fxStatusSchema,
  money,
  positiveFxRate,
  sourceMinorAmount,
  wholeCentAmount,
} from "@cubby/schemas/money";
import {
  pointsAmount,
  purchaseImages,
  purchaseLifecycleDisposition,
  purchaseReconciliation,
  purchaseSpendingCategoryOrigin,
} from "@cubby/schemas/purchase-fields";
import { z } from "zod";

/** A merged-away Purchase reaches its survivor too (quality binds the live owner). */
const MERGED_PURCHASE = {
  table: "Entity",
  from: "id",
  to: "mergedIntoId",
  recursive: { maxDepth: 1 },
};
/** A mail-link Decision from one OrderMailEvent to the Purchase it supplies. */
const LINKED_BY_EVENT = {
  table: "Decision",
  from: "value",
  fromJsonKey: "eventId",
  to: "value",
  jsonKey: "purchaseId",
  where: { channel: "assignment" },
  prefix: { field: "link:" },
};
/** A mail-link Decision by its original OrderMail, which member links keep without an event. */
const LINKED_BY_ORIGINAL = {
  table: "Decision",
  from: "value",
  fromJsonKey: "originalId",
  to: "value",
  jsonKey: "purchaseId",
  where: { channel: "assignment" },
  prefix: { field: "link:", subject: "email:" },
};
/** A reimport Decision rebinds an accepted observation to another Purchase. */
const REIMPORTED_PURCHASE = {
  table: "Decision",
  from: "value",
  fromJsonKey: "observationId",
  to: "value",
  jsonKey: "purchaseId",
  where: { channel: "assignment", field: "reimport-purchase", kind: "set" },
};
import { TRADE_SUGGEST_RULE, tradeSchema } from "@cubby/schemas/task-fields";
const { definition, readSchemas } = defineEntityModel({
  key: "purchase",
  edges: [
    fkEdge({
      column: "EntityExternalId.entityId",
      from: "row:EntityExternalId",
      to: "purchase",
      partitioned: true,
      toEnd: {
        role: "metadata",
        label: "external ids",
        description: "Identifiers assigned by an external source.",
      },
      order: 10,
      onDelete: {
        code: "soft-delete-metadata",
        effect: "soft-delete",
        description:
          "Release external identifiers when the purchase is deleted.",
      },
      onMerge: {
        code: "repoint-external-identifiers",
        effect: "repoint",
        description: "Move external identifiers to the surviving purchase.",
      },
    }),
    fkEdge({
      column: "InventoryEntry.sourcePurchaseId",
      from: "inventory",
      to: "purchase",
      toEnd: {
        role: "reference",
        label: "inventory copies",
        description:
          "Physical inventory copies durably linked to this acquisition Purchase.",
      },
      order: 11,
      onDelete: {
        code: "detach-inventory-acquisition-purchase",
        effect: "detach",
        description:
          "Deleting a Purchase clears InventoryEntry.sourcePurchaseId without removing stocked physical copies.",
      },
      onMerge: {
        code: "repoint-inventory-acquisition-purchase",
        effect: "repoint",
        description:
          "Merging a Purchase repoints linked inventory acquisition references onto the surviving Purchase.",
      },
    }),
    fkEdge({
      column: "UtilityBill.purchaseId",
      from: "row:UtilityBill",
      to: "purchase",
      ownership: { kind: "column", column: "UtilityBill.vendorAccountId" },
      toEnd: {
        role: "metadata",
        label: "utility bills",
        description: "The utility bill this purchase paid.",
      },
      order: 12,
      onDelete: {
        code: "detach-utility-bill",
        effect: "detach",
        description: "The bill stays, as one that has no booked payment.",
      },
      onMerge: {
        code: "repoint-utility-bill",
        effect: "repoint",
        description: "The bill names the surviving purchase as its payment.",
      },
    }),
    fkEdge({
      column: "Expense.purchaseId",
      from: "expense",
      to: "purchase",
      toEnd: {
        role: "ledger",
        label: "expenses",
        description:
          "A categorized line of spend booked against this purchase. All money lives on Expense.cost; the purchase's own statedTotal is a soft reconciliation cue and is never summed into spend.",
      },
      order: 5,
      onDelete: {
        code: "block-live-expenses",
        effect: "block",
        description:
          "A purchase with live expenses cannot be deleted — delete or reassign its expenses first.",
      },
      onMerge: {
        code: "repoint-live-fk-with-audit",
        effect: "repoint",
        description:
          "Merging a purchase re-points its expenses onto the surviving purchase, logged to the audit trail.",
        handler: {
          module: "~/domains/purchase/server/repo/purchase",
          export: "purchaseMergeEdgeHandlers",
          member: "moveExpenses",
        },
      },
    }),
    fkEdge({
      column: "ShipmentTrackingLink.purchaseId",
      from: "row:ShipmentTrackingLink",
      to: "purchase",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "tracking pages",
        description: "Public tracking pages found for this order.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "A registered tracking page outlives the record it was found on.",
        },
      },
    }),
    fkEdge({
      column: "Shipment.purchaseId",
      from: "shipment",
      to: "purchase",
      toEnd: {
        role: "reference",
        label: "shipments",
        description: "The package's currently accepted order association.",
      },
      order: 0,
      onDelete: {
        code: "detach-shipment",
        effect: "detach",
        description:
          "Packages and their tracking evidence survive without a Purchase association.",
      },
      onMerge: {
        code: "repoint-shipment",
        effect: "repoint",
        description:
          "Packages follow the surviving Purchase without changing tracking evidence.",
      },
    }),
    fkEdge({
      column: "SourceOrderObservation.purchaseId",
      from: "row:SourceOrderObservation",
      to: "purchase",
      ownership: {
        kind: "excluded",
        reason: "Immutable source extraction history.",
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
      order: 1,
      onDelete: {
        code: "preserve-source-observation",
        effect: "preserve",
        description:
          "Immutable extraction history retains its original subject UUID and tombstone without being repointed.",
      },
      onMerge: {
        code: "preserve-source-observation",
        effect: "preserve",
        description:
          "Immutable extraction history retains its original subject UUID and tombstone without being repointed.",
      },
    }),
    fkEdge({
      column: "ImportPreparedOrder.targetPurchaseId",
      from: "row:ImportPreparedOrder",
      to: "purchase",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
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
      order: 2,
      onDelete: {
        code: "preserve-prepared-target",
        effect: "preserve",
        description:
          "An import preparation retains its reviewed target tombstone and must be prepared again before commit.",
      },
      onMerge: {
        code: "preserve-prepared-target",
        effect: "preserve",
        description:
          "A merge invalidates preparation against the original target rather than silently changing its approved identity.",
      },
    }),
    fkEdge({
      column: "BrowserOrderLocator.purchaseId",
      from: "row:BrowserOrderLocator",
      to: "purchase",
      ownership: {
        kind: "excluded",
        reason:
          "Browser Companion memory about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "browser order locators",
        description:
          "The verified order detail page a member's browser read for this purchase.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Order memory is advisory; purchase state is always read from the Purchase itself.",
        },
      },
      order: 12,
      onDelete: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Order memory is advisory; purchase state is always read from the Purchase itself.",
      },
      onMerge: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Order memory is advisory; lookups match the surviving purchase by its order number.",
      },
    }),
    fkEdge({
      column: "BrowserRepairProposal.purchaseId",
      from: "row:BrowserRepairProposal",
      to: "purchase",
      ownership: {
        kind: "excluded",
        reason: "Run-owned purchase repair proposal record.",
      },
      toEnd: {
        role: "history",
        label: "browser repair proposals",
        description:
          "Browser-backed repair proposals inspected for this Purchase.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Proposals cascade on hard delete and refuse application if the Purchase was deleted.",
        },
      },
      order: 13,
      onDelete: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Soft-deleting a Purchase keeps historical proposals readable while refusing writes.",
      },
      onMerge: {
        code: "preserve-browser-companion",
        effect: "preserve",
        description:
          "Proposals stay bound to their original Purchase target and never silently retarget on merge.",
      },
    }),
    fkEdge({
      column: "ImportSourceOrder.purchaseId",
      from: "row:ImportSourceOrder",
      to: "purchase",
      ownership: {
        kind: "excluded",
        reason:
          "Workflow evidence about entities, not a relationship between them.",
      },
      toEnd: {
        role: "history",
        label: "import source claims",
        description:
          "The accepted source order that produced this purchase and fences its replay. Deleting the purchase clears the link and keeps the row as the Email's accepted history.",
      },
      order: 3,
      onDelete: {
        code: "detach-import-order",
        effect: "detach",
        description:
          "The order association stays as the Email's accepted history with its Purchase link cleared, and its original-line Product bindings are removed; importing the same order again adds a new association beside it.",
        handler: {
          module: "~/domains/purchase/server/repo/purchase",
          export: "purchaseDeleteEdgeHandlers",
          member: "detachSourceOrders",
        },
      },
      onMerge: {
        code: "repoint-import-claim",
        effect: "repoint",
        description: "Source claims follow the surviving purchase.",
      },
    }),
    fkEdge({
      column: "PurchasePaymentEvidence.purchaseId",
      from: "row:PurchasePaymentEvidence",
      to: "purchase",
      ownership: {
        kind: "column",
        column: "PurchasePaymentEvidence.purchaseId",
      },
      toEnd: {
        role: "transaction",
        label: "payment evidence",
        description:
          "A captured shipment or order payment tied to this purchase.",
      },
      order: 4,
      onDelete: {
        code: "delete-payment-evidence",
        effect: "hard-delete",
        description:
          "Captured payment evidence has no meaning without its purchase.",
      },
      onMerge: {
        code: "repoint-payment-evidence",
        effect: "repoint",
        description:
          "Captured payment evidence follows the surviving purchase.",
      },
    }),
    fkEdge({
      column: "EntityAttachment.entityId",
      from: "row:EntityAttachment",
      to: "purchase",
      partitioned: true,
      toEnd: {
        role: "media",
        label: "purchase documents",
        description:
          "A receipt, invoice, or other document attached to this purchase.",
      },
      order: 6,
      onDelete: {
        code: "soft-delete-association",
        effect: "soft-delete",
        description:
          "Image associations are soft-deleted with the purchase, and each file is\n      deleted too unless something else still references it.",
      },
      onMerge: {
        code: "move-dedupe-and-soft-delete-source",
        effect: "move-dedupe",
        description:
          "The absorbed purchase's images move onto the survivor, skipping any already filed there, and the source associations are soft-deleted.",
        handler: {
          module: "~/domains/purchase/server/repo/purchase",
          export: "purchaseMergeEdgeHandlers",
          member: "foldImages",
        },
      },
    }),
    fkEdge({
      column: "FinancialTransactionAllocation.purchaseId",
      from: "row:FinancialTransactionAllocation",
      to: "purchase",
      ownership: {
        kind: "column",
        column: "FinancialTransactionAllocation.transactionId",
      },
      toEnd: {
        role: "transaction",
        label: "settlement allocations",
        description:
          "A slice of one card or bank transaction attributed to this purchase. One real charge can settle several purchases, so the slice — not the whole transaction — is what this order settled. The amount is evidence only; spend remains SUM(Expense.cost).",
      },
      order: 9,
      onDelete: {
        code: "soft-delete-allocations-of-affected-transactions",
        effect: "soft-delete",
        description:
          "Deleting a purchase removes its settlement allocations — and, for a transaction that was split across this purchase and others, the sibling slices too, because a partial allocation set is not a legal state: a transaction has either none, or a set summing to its amount. Those transactions revert to unlinked evidence on their accounts; no amount changes. For the ordinary single-allocation transaction this is exactly equivalent to detaching it.",
        handler: {
          module: "~/domains/purchase/server/repo/purchase",
          export: "purchaseDeleteEdgeHandlers",
          member: "removeWholeAllocationSets",
        },
      },
      onMerge: {
        code: "move-and-sum-amounts-then-soft-delete-source",
        effect: "move-dedupe",
        description:
          "The absorbed purchase's settlement allocations move onto the survivor. Where BOTH purchases held a slice of the SAME transaction the two slices are SUMMED into one row rather than one being skipped — unlike images and product links an allocation carries an amount, so dropping the duplicate would destroy evidence and break the transaction's sum-to-amount invariant. The source rows are soft-deleted.",
        handler: {
          module: "~/domains/purchase/server/repo/purchase",
          export: "purchaseMergeEdgeHandlers",
          member: "foldAllocations",
        },
      },
    }),
  ],

  names: { singular: "Purchase", plural: "Purchases" },
  route: {
    listColumns: {
      module: "~/domains/purchase/ui/list-columns",
      export: "purchaseListOverride",
    },
    basePath: "purchases",
  },
  table: "Purchase",
  identifiers: { brand: "PurchaseId", shortcode: "PUR-" },
  presentation: purchasePresentation,
  model: {
    research: { fillFields: ["spendingCategoryId"] },
    fields: [
      {
        key: "purchaserOverrideId",
        column: true,
        kind: "identifier",
        nullable: true,
        description:
          "Explicit purchaser. Clear to inherit from card access or linked vendor/email evidence.",
        reference: { entity: "ledgerParty" },
        control: entitySelect(),
        display: { list: false },
        validation: defaultVal(ledgerPartyShortcode.nullable(), null),
      },
      {
        key: "purchaserId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "ledgerParty" },
        display: {
          columnGroup: "Order",
          columnLabel: "Purchaser",
          listOrder: 3,
          mobile: { slot: "meta", priority: 25 },
          preview: true,
        },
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
              glyph: "unknown",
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
              glyph: "unknown",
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
              glyph: "unknown",
            },
          ],
        },
        display: {
          columnGroup: "Evidence",
          columnLabel: "Product links",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: readOnly(purchaseEvidenceCoverage.shape.products),
      },
      hiddenField("coverage", "json", purchaseEvidenceCoverage, {
        provenance: {
          kind: "derived",
          sources: [{ label: "Source evidence and booked expenses" }],
        },
        explanation: {
          ruleId: "purchase.coverage",
          description:
            "Booking, itemization, and Product coverage are evaluated independently against household expectations; documents are optional.",
        },
      }),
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
        column: {
          specialized: "enum:spendingCategoryOrigin",
          defaultValue: "legacy",
        },
        kind: "enum",
        label: "Fallback provenance",
        display: {
          list: false,
          optionRole: "category",
          optionColor: "domain-purchases",
          optionGlyph: "pending",
          valueOptions: [
            { value: "legacy", label: "Legacy" },
            { value: "manual", label: "Manual" },
            { value: "source", label: "Source" },
          ],
        },
        validation: readOnly(purchaseSpendingCategoryOrigin.default("legacy")),
      },
      {
        audit: true,
        key: "lifecycleDisposition",
        column: {
          specialized: "enum:lifecycleDisposition",
          defaultValue: "active",
        },
        kind: "enum",
        label: "Lifecycle",
        description:
          "Explicit order lifecycle state: active, cancelled (retained with signed offsets netting to zero), or refunded.",
        display: {
          columnGroup: "Order",
          columnLabel: "Lifecycle",
          listHidden: true,
          optionRole: "status",
          optionColor: "neutral-status",
          valueOptions: [
            { value: "active", label: "Active", color: "positive" },
            {
              value: "cancelled",
              label: "Cancelled",
              color: "neutral-status",
            },
            { value: "refunded", label: "Refunded", color: "warning" },
          ],
        },
        validation: defaultVal(purchaseLifecycleDisposition, "active"),
      },
      {
        key: "spendingCategoryId",
        column: true,
        label: "Fallback category",
        description:
          "Explicit fallback used only when an Expense has no more specific classification. Mixed Purchase categories come from its Expense lines.",
        kind: "identifier",
        nullable: true,
        reference: { entity: "spendingCategory" },
        control: entitySelect({
          width: "half",
          suggest: {
            fillOnly: true,
            basis: ["displayLabel", "vendorId", "notes"],
            apply: "review",
            financeReview: { context: "finance" },
          },
        }),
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
      hiddenField("spendingCategoryName", "text", z.string().nullable(), {
        nullable: true,
      }),
      {
        key: "itemizationExpectation",
        column: {
          specialized: "enum:itemizationExpectation",
        },
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          width: "half",
          suggest: {
            basis: ["displayLabel", "vendorId", "spendingCategoryId", "notes"],
            rules: [
              `${ITEMIZATION_SUGGEST_RULE} Return a reviewed proposal only; never overwrite explicit decisions.`,
            ],
          },
          options: [...itemizationExpectationOptions],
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
          // The Vendor rung reads its own policy, or the one its order
          // evidence implies (repo/purchase-evidence-policy.ts).
          chain: {
            rungs: [
              {
                key: "override",
                reads: "self",
                field: "itemizationExpectation",
                label: "purchase override",
                explain: "record",
              },
              {
                key: "vendor",
                reads: "vendor",
                field: "itemizationExpectation",
                label: "vendor policy",
              },
              {
                key: "category",
                reads: "spendingCategory",
                field: "itemizationExpectation",
                label: "spending category policy",
              },
            ],
          },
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
        validation: itemizationExpectationOverride,
      },
      {
        key: "defaultProjectId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "project" },
        control: entitySelect({
          width: "half",
          suggest: {
            basis: ["displayLabel", "vendorId", "date", "notes"],
            fillOnly: true,
          },
        }),
        display: { list: false },
        validation: defaultVal(projectShortcode.nullable(), null),
      },
      {
        key: "defaultOutingId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "outing" },
        control: entitySelect({ width: "half" }),
        display: { list: false },
        validation: defaultVal(outingShortcode.nullable(), null),
      },
      {
        key: "defaultTrade",
        column: { specialized: "enum:trade" },
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          width: "half",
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
        validation: defaultVal(tradeSchema.nullable(), null),
      },
      {
        key: "vendorId",
        column: true,
        kind: "identifier",
        reference: { entity: "vendor" },
        control: entitySelect({
          suggest: { basis: ["displayLabel", "orderId", "notes"] },
        }),
        display: {
          columnGroup: "Order",
          // Vendor, date and total lead; the coverage statuses follow.
          listOrder: 1,
          labelPath: "vendorName",
          renderer: { list: "vendor-cell" },
        },
        validation: requiredVal(vendorShortcode),
      },
      {
        key: "orderId",
        column: true,
        semanticRole: "externalIdentifier",
        kind: "text",
        nullable: true,
        control: {
          kind: "text",
          width: "half",
          placeholder: "Vendor order / receipt #",
        },
        display: {
          columnGroup: "Order",
          labelPath: "orderId",
          renderer: { list: "order-link" },
          preview: true,
        },
        validation: defaultVal(z.string().nullable(), null),
      },
      {
        key: "vendorAccountId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "vendorAccount" },
        control: entitySelect({ width: "half" }),
        display: { list: false },
        validation: defaultVal(vendorAccountShortcode.nullable(), null),
      },
      {
        key: "displayLabel",
        column: true,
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
        validation: optionalVal(z.string().nullable()),
      },
      {
        key: "date",
        column: true,
        kind: "date",
        nullable: true,
        control: {
          kind: "date",
          width: "half",
          initial: "today",
        },
        display: {
          columnGroup: "Order",
          listOrder: 2,
          format: "plainDate",
          mobile: { slot: "meta", priority: 30 },
          preview: true,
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
        column: { specialized: "minor-unit-money" },
        kind: "number",
        nullable: true,
        control: {
          kind: "number",
          renderer: "money",
          width: "half",
          placeholder: "What the receipt says",
        },
        display: {
          columnGroup: "Booking",
          listOrder: 7,
          format: "currency",
          mobile: { slot: "trailing", priority: 1 },
          width: "sm",
          preview: true,
        },
        validation: defaultVal(wholeCentAmount.nullable(), null),
      },
      {
        key: "sourceCurrency",
        column: true,
        kind: "text",
        nullable: true,
        description:
          "The non-USD ISO-4217 code the purchase was stated in; null for USD.",
        control: { kind: "text", width: "half", placeholder: "EUR" },
        display: { columnGroup: "Booking", listHidden: true, width: "sm" },
        validation: defaultVal(foreignCurrencyCode.nullable(), null),
      },
      {
        key: "sourceStatedTotalMinor",
        column: { specialized: "bigint" },
        kind: "number",
        nullable: true,
        label: "Source stated total",
        description:
          "The stated total in the source currency's ISO-4217 minor units (cents for EUR, yen for JPY).",
        control: { kind: "number", width: "half" },
        display: { columnGroup: "Booking", listHidden: true, width: "sm" },
        validation: defaultVal(sourceMinorAmount.nullable(), null),
      },
      {
        key: "fxStatus",
        column: { specialized: "enum:fxStatus" },
        kind: "enum",
        nullable: true,
        label: "FX status",
        description:
          "How the USD figures were reached: estimated from a reference rate, settled from the posted charge, or entered manually.",
        control: {
          kind: "select",
          options: [
            { value: "estimated", label: "Estimated", color: "warning" },
            { value: "settled", label: "Settled", color: "positive" },
            { value: "manual", label: "Manual", color: "info" },
          ],
        },
        display: {
          columnGroup: "Booking",
          listHidden: true,
          width: "sm",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        validation: defaultVal(fxStatusSchema.nullable(), null),
      },
      {
        key: "fxRate",
        column: { specialized: "double-precision" },
        kind: "number",
        nullable: true,
        label: "FX rate",
        description: "USD per one source-currency unit.",
        control: { kind: "number", width: "half" },
        display: { columnGroup: "Booking", listHidden: true, width: "sm" },
        validation: defaultVal(positiveFxRate.nullable(), null),
      },
      {
        key: "fxRateDate",
        column: true,
        kind: "text",
        nullable: true,
        label: "FX rate date",
        description: "The date the FX rate applies to.",
        control: { kind: "text", width: "half", placeholder: "YYYY-MM-DD" },
        display: { columnGroup: "Booking", listHidden: true, width: "sm" },
        validation: defaultVal(plainDate.nullable(), null),
      },
      {
        key: "pointsAccountId",
        column: true,
        kind: "identifier",
        nullable: true,
        reference: { entity: "financialAccount" },
        label: "Points program",
        description:
          "The points or miles account that `pointsUsed` came from. Set both or neither.",
        control: entitySelect({ width: "half" }),
        display: { columnGroup: "Booking", listHidden: true },
        validation: defaultVal(financialAccountShortcode.nullable(), null),
      },
      {
        key: "pointsUsed",
        column: { specialized: "bigint" },
        kind: "number",
        nullable: true,
        description:
          "Points or miles spent on this Purchase, as a number of points. Never money: an Expense holds what was spent, and a printed dollar value is a payment.",
        control: { kind: "number", width: "half" },
        display: { columnGroup: "Booking", listHidden: true, width: "sm" },
        validation: defaultVal(pointsAmount.nullable(), null),
      },
      {
        key: "notes",
        column: true,
        kind: "text",
        nullable: true,
        control: {
          kind: "textarea",
          placeholder: "Anything worth remembering",
        },
        display: { columnGroup: "Order", width: "xl" },
        validation: defaultVal(z.string().nullable(), null),
      },
      ...galleryWriteFields({
        pickers: true,
        order: z
          .array(imageShortcode)
          .describe("existing document ids in display order")
          .optional(),
      }),
      idField(purchaseShortcode),
      readField(
        "products",
        "identifier",
        z.array(z.object({ id: productShortcode, name: z.string() })),
        {
          reference: { entity: "product", multiple: true },
          display: {
            detail: false,
            columnGroup: "Booking",
            columnLabel: "Products",
            listOrder: 4,
            width: "lg",
            referencePreviewLimit: 3,
          },
        },
      ),
      readField(
        "shipments",
        "identifier",
        z.array(z.object({ id: shipmentShortcode, name: z.string() })),
        {
          reference: { entity: "shipment", multiple: true },
          display: {
            detail: false,
            columnGroup: "Order",
            columnLabel: "Shipments",
            listHidden: true,
            width: "md",
            referencePreviewLimit: 2,
          },
        },
      ),
      // Cross-source delivery progress from linked Shipments (directly or via
      // a linked ShopOrder); stale parcels never decide it.
      readField("effectiveDeliveryStatus", "text", z.string().nullable(), {
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Linked Shipments" }],
        },
        display: {
          detail: false,
          columnGroup: "Order",
          columnLabel: "Delivery",
          listHidden: true,
          optionRole: "status",
          optionColor: "neutral-status",
          valueOptions: [
            { value: "delivered", label: "Delivered" },
            { value: "delivered_partially", label: "Partially delivered" },
            { value: "out_for_delivery", label: "Out for delivery" },
            { value: "in_transit", label: "In transit" },
            { value: "delayed", label: "Delayed" },
            { value: "exception", label: "Exception" },
            { value: "pending", label: "Pending" },
          ],
        },
      }),
      readField(
        "emails",
        "identifier",
        z.array(z.object({ id: emailShortcode, name: z.string() })),
        {
          reference: { entity: "email", multiple: true },
          display: {
            detail: false,
            columnGroup: "Evidence",
            columnLabel: "Emails",
            listHidden: true,
            width: "lg",
            referencePreviewLimit: 2,
          },
        },
      ),
      {
        display: {},
        // Resolved through the join; null only if the vendor was soft-deleted.
        key: "vendorName",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      hiddenField("vendorLogo", "json", imageUrlSummary.nullable(), {
        nullable: true,
      }),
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
        // `SUM(cost)` over this purchase's incurred expenses. THIS is the purchase's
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
          // Beside Vendor and Date, so the amount is on screen at 1280px.
          listOrder: 2,
          width: "sm",
          format: "signedCurrency",
          mobile: { slot: "trailing", priority: 5 },
          preview: true,
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "expense", relation: "expenses" }],
        },
        explanation: {
          ruleId: "purchase.expense-total",
          description:
            "Expense total is the sum of cost across this purchase's incurred expense lines, including refunds. Planned lines are left out.",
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
              glyph: "unknown",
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
              label: "Unknown",
              stage: "waiting",
              color: "neutral-status",
              glyph: "unknown",
            },
            {
              value: "pending",
              label: "Pending",
              stage: "waiting",
              color: "warning",
            },
            {
              value: "partly_settled",
              label: "Partly settled",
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
            "Expected settlement is the incurred Expense total less verified posted allocations.",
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
      hiddenField("images", "json", purchaseImages, {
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
      }),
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

    stored: {
      readSnapshot: {
        compute: "purchase.readSnapshot",
        publishes: "ownTable",
        rebuildPhase: "facts",
        inputs: [
          {
            table: "Purchase",
            match: { id: "id" },
            columns: [
              "vendorId",
              "vendorAccountId",
              "purchaserOverrideId",
              "runId",
              "date",
              "statedTotalMinor",
              "sourceCurrency",
              "sourceStatedTotalMinor",
              "itemizationExpectation",
              "spendingCategoryId",
              "deletedAt",
            ],
          },
          {
            table: "Expense",
            match: { purchaseId: "id" },
            columns: [
              "purchaseId",
              "date",
              "costMinor",
              "sourceCostMinor",
              "sourceCurrency",
              "bookingTransactionCode",
              "lineKind",
              "lineBasis",
              "economicRole",
              "future",
              "deletedAt",
            ],
          },
          {
            table: "EntityAttachment",
            match: { entityId: "id" },
            where: { entityKind: "purchase" },
            columns: ["documentKind", "deletedAt"],
          },
          {
            table: "EntityLink",
            match: { fromEntityId: "id" },
            where: { kind: "purchaseProduct" },
            columns: ["deletedAt"],
          },
          {
            table: "SourceOrderObservation",
            match: { purchaseId: "id" },
            columns: [
              "purchaseId",
              "vendorId",
              "ledgerPartyId",
              "extraction",
              "runId",
            ],
          },
          {
            table: "FinancialTransactionAllocation",
            match: { purchaseId: "id" },
            columns: ["purchaseId", "amountMinor", "deletedAt"],
          },
          {
            table: "FinancialTransaction",
            match: { id: "id" },
            columns: [
              "kind",
              "status",
              "transactionDate",
              "postedDate",
              "accountId",
              "deletedAt",
            ],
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
            columns: ["primaryCardholderId", "authorizedUsers", "deletedAt"],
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
            table: "ShopOrder",
            match: { linkedPurchaseId: "id" },
            columns: ["linkedPurchaseId", "source", "deletedAt"],
          },
          {
            table: "Shipment",
            match: { purchaseId: "id" },
            columns: ["purchaseId", "deletedAt"],
          },
          {
            table: "EmailPurchaseLink",
            match: { purchaseId: "id" },
            columns: ["purchaseId", "kind", "ownerEligible"],
          },
          {
            table: "Email",
            match: { id: "id" },
            columns: ["ledgerPartyId", "deletedAt"],
            path: [
              { table: "EmailPurchaseLink", from: "emailId", to: "purchaseId" },
            ],
          },
          {
            table: "SpendingCategory",
            match: { id: "spendingCategoryId" },
            columns: ["itemizationExpectation", "deletedAt"],
          },
          {
            table: "Run",
            match: { id: "runId" },
            columns: [
              "vendorAccountId",
              "vendorId",
              "ledgerPartyId",
              "status",
              "purpose",
              "deletedAt",
            ],
          },
          {
            table: "LedgerParty",
            match: { id: "id" },
            columns: ["kind", "shortcode", "deletedAt"],
            targetWhere: { deletedAt: null },
          },
          {
            table: "Vendor",
            match: { id: "vendorId" },
            columns: [
              "orderEvidence",
              "itemizationExpectation",
              "spendingProfile",
              "deletedAt",
            ],
          },
          {
            table: "VendorAccount",
            match: { id: "vendorAccountId" },
            columns: ["vendorId", "ledgerPartyId", "deletedAt"],
          },
          {
            table: "DataException",
            match: { entityId: "id" },
            where: { entityKind: "purchase" },
            columns: ["check", "state"],
          },
        ],
      },
    },

    derived: {
      reconciliationGap: { type: "number" },
      // The live vendor's name.
      vendorId: { type: "text" },
      expenseCount: { rollup: "count", via: "expenses" },
      // Incurred lines only, so the repository supplies it, not a rollup.
      expenseTotal: { type: "number" },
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
          "defaultOutingId",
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
          "defaultOutingId",
          "defaultTrade",
          "date",
          "orderId",
          "displayLabel",
          "statedTotal",
          "sourceCurrency",
          "sourceStatedTotalMinor",
          "fxStatus",
          "fxRate",
          "fxRateDate",
          "pointsAccountId",
          "pointsUsed",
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
      { on: ["date"] },
      { trigram: "orderId" },
      {
        name: "Purchase_vendor_order_hash_idx",
        on: [{ sql: `md5(${NORMALIZED_ORDER_ID_SQL.join("{orderId}")})` }],
        where: "{orderId} IS NOT NULL AND {deletedAt} IS NULL",
      },
      { trigram: "displayLabel" },
    ],
    checks: [
      { column: "spendingCategoryOrigin" },
      { column: "lifecycleDisposition" },
      {
        name: "Purchase_statedTotal_minor_range_check",
        sql: "{statedTotal} IS NULL OR abs({statedTotal}) <= 100000000000000",
      },
      {
        name: "Purchase_sourceCurrency_check",
        sql: "{sourceCurrency} IS NULL OR ({sourceCurrency} ~ '^[A-Z]{3}$' AND {sourceCurrency} <> 'USD')",
      },
      {
        name: "Purchase_sourceStatedTotalMinor_check",
        sql: "{sourceStatedTotalMinor} IS NULL OR ({sourceCurrency} IS NOT NULL AND abs({sourceStatedTotalMinor}) <= 100000000000000)",
      },
      {
        name: "Purchase_fxStatus_check",
        sql: "{fxStatus} IS NULL OR ({sourceCurrency} IS NOT NULL AND {fxStatus} IN ('estimated', 'settled', 'manual'))",
      },
      {
        name: "Purchase_fxRate_check",
        sql: "{fxRate} IS NULL OR ({sourceCurrency} IS NOT NULL AND {fxRate} > 0 AND {fxRate} < 1000000)",
      },
      {
        name: "Purchase_fxRateDate_check",
        sql: "{fxRateDate} IS NULL OR {sourceCurrency} IS NOT NULL",
      },
      {
        name: "Purchase_points_check",
        sql: "({pointsAccountId} IS NULL) = ({pointsUsed} IS NULL) AND ({pointsUsed} IS NULL OR {pointsUsed} > 0)",
      },
    ],
    relations: {
      expenses: { many: "expense" },
      images: { many: "entityAttachment" },
      settlementAllocations: { many: "financialTransactionAllocation" },
    },
  },
  filters: purchaseFilters,

  // Related rows the search document reads (ADR 0021).
  search: {
    mode: "lexical",
    inputs: [
      ...imageDescriptionInputs("purchase"),
      { table: "Vendor", match: { id: "vendorId" } },
      // Hits show the Purchase's total.
      {
        table: "Expense",
        match: { purchaseId: "id" },
        columns: ["purchaseId", "costMinor", "future", "deletedAt"],
      },
    ],
  },
  capabilities: {
    backgroundResultAlert: { amountField: "statedTotal" },
    suggestions: [],
    dataQuality: {
      displayImage: false,
      // Rows the stored evaluator reads beyond its own row (ADR 0021).
      inputs: [
        // Mail-link Decisions name their original; its holder is whichever
        // Email carries it now, so a repointed Email reaches both originals'
        // links (the trigger records the prior orderMailId).
        {
          table: "Email",
          match: { orderMailId: "id" },
          columns: ["orderMailId", "ledgerPartyId", "deletedAt"],
          path: [LINKED_BY_ORIGINAL, MERGED_PURCHASE],
        },
        {
          table: "OrderMail",
          match: { id: "id" },
          columns: ["ledgerPartyId"],
          path: [LINKED_BY_ORIGINAL, MERGED_PURCHASE],
        },
        {
          table: "Email",
          match: { id: "id" },
          columns: ["orderMailId", "ledgerPartyId", "deletedAt"],
          path: [
            { table: "Email", from: "id", to: "orderMailId" },
            { table: "OrderMailEvent", from: "orderMailId", to: "id" },
            LINKED_BY_EVENT,
            MERGED_PURCHASE,
          ],
        },
        {
          table: "OrderMail",
          match: { id: "id" },
          path: [
            { table: "OrderMailEvent", from: "orderMailId", to: "id" },
            LINKED_BY_EVENT,
            MERGED_PURCHASE,
          ],
        },
        {
          table: "OrderMailEvent",
          match: { id: "id" },
          path: [LINKED_BY_EVENT, MERGED_PURCHASE],
        },
        {
          table: "OrderMailAttachment",
          match: { orderMailId: "id" },
          path: [
            { table: "OrderMailEvent", from: "orderMailId", to: "id" },
            LINKED_BY_EVENT,
            MERGED_PURCHASE,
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
          table: "Decision",
          match: { value: "id" },
          json: { key: "purchaseId" },
          where: { channel: "assignment" },
          path: [{ table: "Purchase", from: "id", to: "id" }, MERGED_PURCHASE],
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
        { table: "EmailPurchaseLink", match: { purchaseId: "id" } },
        { table: "PurchasePaymentEvidence", match: { purchaseId: "id" } },
        {
          table: "SpendingCategory",
          match: { id: "spendingCategoryId" },
          columns: [
            "deletedAt",
            "itemizationExpectation",
            "productExpectation",
          ],
        },
        {
          table: "SpendingCategory",
          match: { id: "id" },
          columns: ["deletedAt", "productExpectation"],
          paths: [
            [
              {
                table: "Expense",
                from: "spendingCategoryId",
                to: "purchaseId",
              },
            ],
            [
              {
                table: "Vendor",
                from: "defaultSpendingCategoryId",
                to: "id",
              },
              { table: "Purchase", from: "vendorId", to: "id" },
            ],
          ],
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
        // Accepted import evidence binds an Email to its Purchase through the
        // observation (or a reimport Decision naming it), and quality reads the
        // Email's ledger party only on that row: never every order of the party.
        {
          table: "Email",
          match: { id: "id" },
          columns: ["ledgerPartyId", "deletedAt"],
          paths: [
            [
              {
                table: "SourceOrderObservation",
                from: "emailId",
                to: "purchaseId",
              },
              MERGED_PURCHASE,
            ],
            [
              { table: "SourceOrderObservation", from: "emailId", to: "id" },
              REIMPORTED_PURCHASE,
              MERGED_PURCHASE,
            ],
          ],
        },
        {
          table: "SourceOrderObservation",
          match: { purchaseId: "id" },
          path: [MERGED_PURCHASE],
        },
        {
          table: "SourceOrderObservation",
          match: { id: "id" },
          path: [REIMPORTED_PURCHASE, MERGED_PURCHASE],
        },
        // Member admission reads a party's kind and shortcode through accounts
        // and allocation JSON keyed by shortcode, which no path can invert; the
        // household has a handful of parties, so such a change sweeps.
        {
          table: "LedgerParty",
          match: { id: "id" },
          columns: ["kind", "shortcode", "deletedAt"],
          targetWhere: { deletedAt: null },
        },
        {
          table: "LedgerParty",
          match: { id: "id" },
          path: [{ table: "Purchase", from: "purchaserOverrideId", to: "id" }],
        },
        { table: "Expense", match: { purchaseId: "id" } },
        { table: "Vendor", match: { id: "vendorId" } },
        {
          table: "ImportSourceProduct",
          match: { sourceOrderId: "id" },
          path: [{ table: "ImportSourceOrder", from: "id", to: "purchaseId" }],
        },
        {
          table: "NeedsYouQuestion",
          match: { primaryEntityId: "id" },
          columns: ["status", "primaryEntity", "primaryEntityId"],
          where: { primaryEntity: "purchase" },
        },
        {
          table: "NeedsYouQuestion",
          match: { secondaryEntityId: "id" },
          columns: ["status", "secondaryEntity", "secondaryEntityId"],
          where: { secondaryEntity: "purchase" },
        },
      ],
      exceptions: true,
      related: ["product", "expense"],
      checks: [
        {
          id: "purchase_vendor_account",
          satisfiedLabel: "Vendor account recorded",
          placement: { field: "vendorAccountId" },
          facet: "identity",
          tier: "polish",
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
          tier: "polish",
          label: "Missing order ID",
          message: "Vendor order or receipt ID is not recorded.",
        },
        {
          id: "stated_total",
          satisfiedLabel: "Stated total recorded",
          placement: { field: "statedTotal" },
          facet: "paperwork",
          tier: "polish",
          label: "Missing stated total",
          message: "Literal vendor-stated total is not recorded.",
        },
        {
          id: "empty_expenses",
          satisfiedLabel: "Expenses recorded",
          placement: { section: "expenses" },
          facet: "ledger",
          tier: "essential",
          label: "No expense lines",
          message: "Purchase has no live Expenses.",
        },
        {
          id: "purchase_spending_category_origin",
          satisfiedLabel: "Fallback provenance reviewed",
          placement: { field: "spendingCategoryOrigin" },
          facet: "identity",
          tier: "polish",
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
          tier: "essential",
          satisfiedLabel: "Itemized",
          placement: { section: "expenses" },
          facet: "ledger",
          label: "Itemization",
          message:
            "The order is not yet broken into item lines with their Products.",
        },
        {
          id: "purchase_primary_evidence",
          satisfiedLabel: "Order document recorded",
          placement: { section: "reconciliation" },
          facet: "paperwork",
          label: "Order document",
          message:
            "No email, receipt, or imported order document is linked for this purchase.",
        },
        {
          id: "purchase_needs_you",
          satisfiedLabel: "No open questions",
          placement: { section: "reconciliation" },
          facet: "integrity",
          kind: "defect",
          exceptions: "forbidden",
          label: "Open question",
          message:
            "An open question for a household member needs a decision on this purchase.",
        },
        {
          id: "unpriced_expense",
          satisfiedLabel: "Expense prices complete",
          placement: { section: "expenses" },
          facet: "ledger",
          tier: "essential",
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
          id: "cancellation_integrity",
          exceptions: "forbidden",
          satisfiedLabel: "Cancellation verified",
          placement: { section: "financial-settlement" },
          facet: "settlement",
          kind: "defect",
          label: "Incomplete cancellation",
          message:
            "Check the original lines and their linked reversals. A zero balance alone cannot verify a cancellation.",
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
          sourceClass: "catalog-reference",
        },
        {
          relationPath: ["vendor"],
          sourceClass: "brand-mark",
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
      reports: true,
      repository: "~/domains/purchase/server/repo/purchase.repository",
    },
  },
  analytics: {
    measures: [
      {
        id: "count",
        label: "Purchases & orders",
        shortLabel: "Purchases",
        domain: "shipments",
        description:
          "Recorded purchases/orders over time, optionally grouped by vendor.",
        dateField: "date",
        value: "count",
        defaultChart: "bar",
        countNoun: ["purchase", "purchases"],
        dimensions: [
          { groupBy: "vendor", field: "vendorId", filterId: "vendorId" },
        ],
        filters: [{ key: "vendor", filterId: "vendorId" }],
        supportsCompare: true,
      },
      {
        id: "points",
        label: "Points & miles used",
        shortLabel: "Points used",
        domain: "finance",
        description:
          "Points and miles spent on purchases over time, optionally grouped by program or vendor. Cancelled orders are left out because their points come back.",
        dateField: "date",
        value: { sum: "pointsUsed", unit: "points" },
        defaultChart: "stacked_bar",
        countNoun: ["purchase", "purchases"],
        dimensions: [
          {
            groupBy: "accountId",
            field: "pointsAccountId",
            filterId: "pointsAccountId",
          },
          { groupBy: "vendor", field: "vendorId", filterId: "vendorId" },
        ],
        filters: [
          { key: "accountId", filterId: "pointsAccountId" },
          { key: "vendor", filterId: "vendorId" },
        ],
        population: [
          { filterId: "pointsAccountId", values: [FILTER_ANY] },
          { filterId: "lifecycleDisposition", values: ["active", "refunded"] },
        ],
        supportsCompare: true,
      },
    ],
  },
});

export default defineEntity(
  definition,
  (r) => [
    r
      .field("purchaserOverrideId")
      .named("purchaser-override", "Purchaser override", {
        inverseOmit:
          "LedgerParty.purchases lists the effective purchaser, which every override already decides.",
      }),
    // Accepted import sources, reviewed links and live suggestions (ADR 0011).
    r
      .derived("email", "many", "purchaseId", [
        "ImportSourceOrder",
        "Decision",
        "OrderMailEvent",
      ])
      .named("emails", "Emails", {
        sources: [
          r
            .query("purchaseEmails", "many")
            .source("accepted", "Accepted Email evidence"),
        ],
      }),
    r
      .field("spendingCategoryId")
      .named("spendingCategory", "Spending category"),
    r.field("vendorAccountId").named("vendor-account", "Vendor account"),
    r.images(),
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
            module: "~/domains/purchase/server/repo/purchase-products",
            export: "purchaseProductsRelationAdapter",
          },
          audiences: ["browser", "mcp"],
        },
      }),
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
            module: "~/domains/purchase/server/repo/purchase-payment-accounts",
            export: "purchasePaymentAccountsRelationAdapter",
          },
          audiences: ["browser", "mcp"],
        },
      }),
    r
      .path("project", "many", [
        { edge: "Expense.purchaseId", direction: "incoming" },
        { edge: "Expense.projectId", direction: "outgoing" },
      ])
      .named("projects", "Projects", {
        view: { columnGroup: "Booking" },
      }),
  ],
  readSchemas,
);

export { readSchemas };
