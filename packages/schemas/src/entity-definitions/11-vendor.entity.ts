import { defineEdge } from "./edges";
import { historicalDateRangePresets } from "../date-range";
import { aliasList, idField, readOnly, timestampField } from "./field-policy";
import { imageDescriptionInputs } from "./image-description-inputs";
import { vendorSpendingProfile } from "../spending-classification.js";
import {
  purchasedCategorySummary,
  rawPurchasedCategorySummary,
} from "../product-category-fields";
import { spendingCategoryShortcode } from "../identifier-fields.js";
import { defineEntity, defineEntityModel } from "./definition.js";
import { labelField } from "./label-field.js";
import { vendorShortcode } from "../identifier-fields.js";
import { imageOut } from "./field-primitives.js";
import { money } from "@cubby/schemas/money";
import { plainDate } from "@cubby/schemas/base-entity";
import { z } from "zod";
import { mailSearchState } from "../mail-search-fields.js";
import {
  vendorAgentHints,
  vendorDomainList,
  vendorEmailSenderList,
  vendorEmailSenderAssignments,
  vendorOrderEvidence,
} from "../vendor-import-fields.js";
/** @public The shortcode registry generator parses this module's `definition` and `readSchemas`. */
export const { definition, readSchemas } = defineEntityModel({
  key: "vendor",
  edges: [
    defineEdge({
      key: "Product.brandId",
      from: "product",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.Product.brandId",
        from: "vendor",
        to: "product",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "Product.brandId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "product",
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
        label: "branded products",
        description:
          "The marketed brand identity, independently of purchased-from sellers and commodity status.",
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
              code: "block-branded-products",
              effect: "block",
              description:
                "Products retain their Brand until explicitly reassigned.",
            },
            handler: null,
            order: 2,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-product-brands",
              effect: "repoint",
              description: "Products name the surviving Brand identity.",
            },
            handler: null,
            order: 2,
          },
        },
      },
    }),
    defineEdge({
      key: "Purchase.vendorId",
      from: "purchase",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.Purchase.vendorId",
        from: "vendor",
        to: "purchase",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "Purchase.vendorId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "purchase",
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
        label: "purchases",
        description:
          "A vendor order/receipt event recorded against this vendor (identified by orderId when one is issued), not the spend ledger or a card charge — the Vendor ──< Purchase ──< Expense chain.",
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
              code: "block-live-purchase",
              effect: "block",
              description:
                "A vendor with purchases still pointing at it can't be deleted — those purchases are load-bearing history.",
            },
            handler: null,
            order: 8,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-or-fold-by-order",
              effect: "move-dedupe",
              description:
                "A merged vendor's purchases re-point onto the surviving vendor; purchases that collide on the same order id are folded into one instead.",
            },
            handler: {
              module: "~/server/domains/vendor/repo/vendor",
              export: "vendorMergeEdgeHandlers",
              member: "foldPurchases",
            },
            order: 8,
          },
        },
      },
    }),
    defineEdge({
      key: "FinancialAccount.providerVendorId",
      from: "financialAccount",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.FinancialAccount.providerVendorId",
        from: "vendor",
        to: "financialAccount",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "FinancialAccount.providerVendorId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "financialAccount",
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
        label: "stored-value accounts",
        description:
          "A gift card or store-credit balance this vendor owes a member or the household.",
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
              code: "block-financial-accounts",
              effect: "block",
              description:
                "A financial account retains its provider organization.",
            },
            handler: null,
            order: 4,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "block-financial-accounts",
              effect: "block",
              description:
                "Financial accounts must be reassigned explicitly before merging their provider vendors.",
            },
            handler: null,
            order: 4,
          },
        },
      },
    }),
    defineEdge({
      key: "VendorAccount.vendorId",
      from: "vendorAccount",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.VendorAccount.vendorId",
        from: "vendor",
        to: "vendorAccount",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "VendorAccount.vendorId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "vendorAccount",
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
        label: "vendor accounts",
        description: "A member-owned login for this vendor.",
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
              code: "block-vendor-accounts",
              effect: "block",
              description: "Vendor accounts retain their configured vendor.",
            },
            handler: null,
            order: 6,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "fold-member-accounts",
              effect: "move-dedupe",
              description:
                "A merged vendor's member account moves to the survivor; when the survivor already has one for that member, its purchases, runs and source claims re-point there, the later sync cursor is kept, and the duplicate account is retired.",
            },
            handler: {
              module: "~/server/domains/vendor/repo/vendor",
              export: "vendorMergeEdgeHandlers",
              member: "foldAccounts",
            },
            order: 6,
          },
        },
      },
    }),
    defineEdge({
      key: "Run.vendorId",
      from: "run",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.Run.vendorId",
        from: "vendor",
        to: "run",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "Run.vendorId",
        constrained: true,
      },
      ownership: {
        kind: "entity",
        entity: "run",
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
        label: "import runs",
        description:
          "A durable import run tied directly to its vendor when no vendor account supplies that scope.",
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
              code: "block-runs",
              effect: "block",
              description: "Import history retains the vendor it processed.",
            },
            handler: null,
            order: 5,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-runs",
              effect: "repoint",
              description:
                "A merged vendor's import runs name the surviving vendor.",
            },
            handler: null,
            order: 5,
          },
        },
      },
    }),
    defineEdge({
      key: "Shipment.carrierId",
      from: "shipment",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.Shipment.carrierId",
        from: "vendor",
        to: "shipment",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "Shipment.carrierId",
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
        label: "carried shipments",
        description: "The carrier's existing Vendor identity.",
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
              code: "block-carried-shipments",
              effect: "block",
              description:
                "Shipments retain their carrier identity until explicitly reassigned.",
            },
            handler: null,
            order: 0,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-shipment-carrier",
              effect: "repoint",
              description: "Shipments name the surviving carrier Vendor.",
            },
            handler: null,
            order: 0,
          },
        },
      },
    }),
    defineEdge({
      key: "PhotoGroupProposal.productCreateBrandId",
      from: "row:PhotoGroupProposal",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.PhotoGroupProposal.productCreateBrandId",
        from: "vendor",
        to: "row:PhotoGroupProposal",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "PhotoGroupProposal.productCreateBrandId",
        constrained: true,
      },
      ownership: {
        kind: "column",
        column: "PhotoGroupProposal.runId",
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
        label: "photo Brand proposals",
        description:
          "The Brand selected for a proposed Product creation or Brand update.",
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
              code: "block-photo-brand-proposals",
              effect: "block",
              description:
                "Pending photo proposals retain their selected Brand.",
            },
            handler: null,
            order: 1,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-photo-brand-proposals",
              effect: "repoint",
              description:
                "Pending photo proposals follow the surviving Brand.",
            },
            handler: null,
            order: 1,
          },
        },
      },
    }),
    defineEdge({
      key: "SourceOrderObservation.vendorId",
      from: "row:SourceOrderObservation",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.SourceOrderObservation.vendorId",
        from: "vendor",
        to: "row:SourceOrderObservation",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "SourceOrderObservation.vendorId",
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
        label: "observed Vendors",
        description:
          "The original Vendor named by an immutable source extraction.",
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
            order: 3,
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
            order: 3,
          },
        },
      },
    }),
    defineEdge({
      key: "vendor/EntityAttachment.entityId",
      from: "row:EntityAttachment",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.EntityAttachment.entityId",
        from: "vendor",
        to: "row:EntityAttachment",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "EntityAttachment.entityId",
        constrained: true,
        partition: {
          column: "EntityAttachment.entityKind",
          value: "vendor",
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
        label: "vendor logos",
        description:
          "An optional brand mark for this vendor; absence falls back to the vendor monogram.",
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
              code: "cascade-delete-attachment",
              effect: "soft-delete",
              description:
                "The logo association is soft-deleted with the vendor; the image is reaped when nothing else uses it.",
            },
            handler: null,
            order: 9,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "carry-logo",
              effect: "repoint",
              description:
                "A loser's logo becomes the survivor's when the survivor has none; any other loser logo is detached and reaped unless shared.",
            },
            handler: {
              module: "~/server/domains/vendor/repo/vendor",
              export: "vendorMergeEdgeHandlers",
              member: "carryLogo",
            },
            order: 9,
          },
        },
      },
    }),
    defineEdge({
      key: "ExternalSource.vendorId",
      from: "row:ExternalSource",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.ExternalSource.vendorId",
        from: "vendor",
        to: "row:ExternalSource",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "ExternalSource.vendorId",
        constrained: true,
      },
      ownership: {
        kind: "excluded",
        reason: "Registry metadata naming the vendor a source slug is.",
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
        label: "identifier sources",
        description:
          "A registered identifier source (a catalog, an export) that is this vendor; it names the vendor, it does not depend on it.",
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
              code: "clear-source-vendor",
              effect: "detach",
              description:
                "Identifier sources that named this vendor stay registered and simply stop naming it; an unowned source issues no Product identifiers.",
            },
            handler: {
              module: "~/server/domains/product/repo/product-identifier-source",
              export: "detachVendorIdentifierSources",
            },
            before: {
              module: "~/server/domains/shipment/repo/carrier-references",
              export: "assertShipmentCarrierDeletionAllowed",
            },
            order: 11,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-source-vendor",
              effect: "repoint",
              description:
                "Identifier sources that named a merged vendor name the survivor; merging two Vendors that each issue Product identifiers is refused until one issuer is reconciled.",
            },
            handler: {
              module: "~/server/domains/vendor/repo/vendor",
              export: "vendorMergeEdgeHandlers",
              member: "moveIdentifierSources",
            },
            order: 11,
          },
        },
      },
    }),
    defineEdge({
      key: "ImportPreparedOrder.vendorId",
      from: "row:ImportPreparedOrder",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.ImportPreparedOrder.vendorId",
        from: "vendor",
        to: "row:ImportPreparedOrder",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "ImportPreparedOrder.vendorId",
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
        label: "prepared import orders",
        description:
          "The Vendor a purchase import named while preparing an order.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Preparation is an immutable capture; commit refuses a deleted or merged Vendor and the order must be prepared again.",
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
              code: "preserve-prepared-vendor",
              effect: "preserve",
              description:
                "An import preparation keeps the Vendor it named; its commit refuses a deleted Vendor.",
            },
            handler: null,
            order: 10,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "preserve-prepared-vendor",
              effect: "preserve",
              description:
                "An import preparation keeps the Vendor it named; its commit refuses a merged-away Vendor, which is prepared again.",
            },
            handler: null,
            order: 10,
          },
        },
      },
    }),
    defineEdge({
      key: "OrderMail.vendorId",
      from: "row:OrderMail",
      to: "vendor",
      cardinality: "one",
      inverse: {
        key: "vendor.incoming.OrderMail.vendorId",
        from: "vendor",
        to: "row:OrderMail",
        cardinality: "many",
      },
      storage: {
        kind: "foreign-key",
        column: "OrderMail.vendorId",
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
        label: "order mail",
        description: "Normalized mailbox evidence classified to this vendor.",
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
              code: "block-order-mail",
              effect: "block",
              description:
                "Normalized order mail retains its classified vendor.",
            },
            handler: null,
            order: 7,
          },
          merge: {
            kind: "disposition",
            disposition: {
              code: "repoint-order-mail",
              effect: "repoint",
              description:
                "A merged vendor's classified order mail names the survivor.",
            },
            handler: null,
            order: 7,
          },
        },
      },
    }),
  ],

  names: { singular: "Vendor", plural: "Vendors" },
  route: { basePath: "vendors" },
  table: "Vendor",
  identifiers: { brand: "VendorId", shortcode: "VEN-" },
  presentation: {
    searchFacts: ["purchaseCount", "spend"],
    edit: {
      sections: [
        {
          id: "details",
          title: "Details",
          fields: [
            "aliases",
            "orderUrlTemplate",
            "orderEvidence",
            "orderEmailSenders",
            "browserDomains",
            "agentHints",
            "returnWindowDays",
          ],
        },
      ],
    },
    titleField: "name",
    domain: "purchases",
    description:
      "Brands, sellers and service providers, including shipment carriers.",
    emptyState: {
      title: "No vendors yet",
      description:
        "Track the places money goes \u2014 retailers, contractors, suppliers \u2014 so every purchase and expense can point at one.",
      actionLabel: "Add Vendor",
    },
    icons: { phosphor: "Storefront", sfSymbol: "storefront", emoji: "🏪" },
    detail: {
      hero: { extraActions: ["fetchLogo", "refreshLogo"] },
      summary: [
        {
          kind: "records",
          id: "purchases",
          title: "Purchases",
          viewKey: "relation:purchases",
        },
        {
          kind: "report",
          id: "purchased-products",
          title: "Frequently bought Products",
          slot: "vendor.frequent-products",
        },
        {
          kind: "records",
          id: "branded-products",
          title: "Branded Products",
          viewKey: "relation:branded-products",
        },
        {
          kind: "chart",
          id: "monthly-spend",
          title: "Spend over 12 months",
          viewKey: "relation:expenses",
        },
        {
          kind: "fields",
          id: "needs-review",
          title: "Needs review",
          fields: ["unknownCategoryLineCount"],
        },
        {
          kind: "report",
          id: "relevant-mail",
          title: "Relevant mail",
          slot: "vendor.email-summary",
        },
        {
          kind: "records",
          id: "household-accounts",
          title: "Household accounts",
          viewKey: "relation:vendor-accounts",
        },
      ],

      activityRelations: [
        { relation: "expenses", dateField: "date" },
        { relation: "purchases", dateField: "date" },
      ],

      sections: [
        {
          kind: "fields",
          id: "overview",
          title: "Record",
          // Spending profile and default category move history, so the
          // spending-classification slot owns their preview and apply.
          fields: ["itemizationExpectation", "name", "website", "notes"],
        },
        {
          kind: "fields",
          id: "details",
          title: "Details",
          fields: [
            "aliases",
            "statementLabels",
            "orderUrlTemplate",
            "orderEvidence",
            "orderEmailSenders",
            "browserDomains",
            "identifierIssuer",
            "agentHints",
            "returnWindowDays",
          ],
        },
        {
          kind: "fields",
          id: "coverage",
          title: "Coverage and summaries",
          fields: [
            "purchasedCategories",
            "principalLineCount",
            "unknownCategoryLineCount",
            "role",
            "brandCategoryCount",
            "purchasedBrandProductCount",
            "brandSpend",
            "expenseCount",
            "firstPurchaseDate",
            "documentedPurchaseCount",
            "missingItemizationCount",
            "brandedProductCount",
            "purchaseCount",
            "spend",
            "latestPurchaseDate",
            "mailSearch",
            "createdAt",
            "updatedAt",
          ],
        },
        {
          kind: "relation",
          id: "branded-products",
          title: "Branded products",
          relation: "branded-products",
          filter: { descriptor: "brandId" },
          columns: ["name", "brandId", "categoryId"],
        },
        {
          kind: "slot",
          id: "spending-classification",
          title: "Spending classification",
        },
        {
          kind: "slot",
          id: "mail-search",
          title: "Mail search",
        },
        {
          kind: "relation",
          id: "emails",
          title: "Emails",
          relation: "emails",
          filter: { descriptor: "vendorId" },
          columns: ["receivedAt", "sender", "linkState", "purchaseLinks"],
          // Linked, then suggestions to act on, then dismissals, newest first.
          sort: { field: "linkState", direction: "asc" },
        },
        {
          kind: "relation",
          id: "purchased-products",
          title: "Purchased products",
          relation: "products",
          filter: { descriptor: "related:product.vendors" },
          columns: ["name", "brandId", "categoryId", "expenseTotal"],
        },
      ],
    },
    list: {
      rail: [
        { field: "spend", sub: "latestPurchaseDate", total: "sum" },
        { field: "purchaseCount" },
      ],
      extraActions: ["fetchLogo", "refreshLogo"],
      titleSubtitle: true,
      shelfSubtitleOverride: ["defaultSpendingCategoryId"],
      savedViews: [
        {
          id: "research-queue",
          label: "Research queue",
          description: "Vendors missing a website or displayable logo",
          filters: [
            { id: "dataGaps", value: ["vendor_website", "vendor_logo"] },
          ],
          sort: [{ id: "dataQuality", desc: false }],
        },
        {
          id: "needs-classification",
          label: "Needs classification",
          description: "Records missing an effective spending category",
          filters: [{ id: "needsClassification", value: "true" }],
        },
      ],
      totals: [
        { id: "spend", label: "Spend", keys: ["spend"], format: "currency" },
        {
          id: "purchaseCount",
          label: "Purchases",
          keys: ["purchaseCount"],
          format: "integer",
        },
      ],
    },
  },
  model: {
    fields: [
      {
        output: false,
        key: "systemKey",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "purchasedCategories",
        kind: "identifier",
        reference: { entity: "productCategory", multiple: true },
        display: { list: false, referencePreviewLimit: 2 },
        validation: {
          read: z.array(rawPurchasedCategorySummary).optional(),
          publicRead: z.array(purchasedCategorySummary).optional(),
          create: null,
          update: null,
        },
      },
      {
        key: "principalLineCount",
        provenance: { kind: "derived", sources: [{ entity: "expense" }] },
        kind: "number",
        display: { list: false },
        validation: readOnly(z.number().int().optional()),
      },
      {
        key: "unknownCategoryLineCount",
        provenance: {
          kind: "derived",
          sources: [{ entity: "expense" }, { entity: "product" }],
        },
        kind: "number",
        display: { list: false },
        validation: readOnly(z.number().int().optional()),
      },
      {
        display: { detail: false, list: false },
        key: "defaultSpendingCategoryName",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable().optional()),
      },
      {
        display: { detail: false, list: false },
        key: "defaultSpendingCategoryEmoji",
        kind: "text",
        nullable: true,
        validation: readOnly(z.string().nullable().optional()),
      },

      {
        key: "spendingProfile",
        description:
          'Preview with spendingClassification.preview (action "vendor"), then apply with spendingClassification.apply and the preview fingerprint. On the web, use Spending classification.',
        kind: "enum",
        control: {
          kind: "select",
          suggest: {
            basis: ["name", "website", "notes"],
            financeReview: { context: "vendor" },
            fillOnly: true,
            undecided: "unspecified",
            rules: [
              `Suggest this vendor's spending profile using saved independent purchase and ProductCategory evidence. Food products alone do not distinguish groceries from restaurant meals. Mixed goods support mixed_retail. single_category means every purchase from this vendor belongs to one spending category (a software subscription, hosting, an API or utility provider); it requires independent purchase evidence whose principal lines all fall in one category and no mixed goods, and a vendor name alone never establishes it. Ambiguous or truncated evidence supports unspecified. The current profile is a review target, never proof. Preserve existing decisions.`,
            ],
          },
          options: [
            {
              value: "unspecified",
              label: "Unspecified",
              description: "Insufficient evidence",
              color: "neutral-status",
              glyph: {
                phosphor: "Question",
                sfSymbol: "questionmark.circle",
              },
            },
            {
              value: "mixed_retail",
              label: "Mixed retailer",
              description: "Mixed retailer selling multiple kinds of goods",
            },
            {
              value: "food_retail",
              label: "Groceries",
              description: "Groceries and food retail",
            },
            {
              value: "restaurant",
              label: "Restaurant",
              description: "Prepared restaurant meals",
            },
            {
              value: "coffee_shop",
              label: "Coffee shop",
              description: "Coffee shop",
            },
            {
              value: "single_category",
              label: "Single category",
              description:
                "Everything bought here is one spending category; the vendor default applies to every item",
            },
          ],
        },
        display: {
          detail: false,
          columnGroup: "Purchasing",
          columnLabel: "Profile",
          optionRole: "category",
          optionColor: "domain-purchases",
          optionGlyph: { phosphor: "Storefront", sfSymbol: "storefront" },
        },
        validation: {
          read: vendorSpendingProfile.default("unspecified"),
          create: vendorSpendingProfile.default("unspecified"),
        },
      },
      {
        key: "defaultSpendingCategoryId",
        description:
          'Preview with spendingClassification.preview (action "vendor"), then apply with spendingClassification.apply and the preview fingerprint. On the web, use Spending classification.',
        kind: "identifier",
        nullable: true,
        reference: { entity: "spendingCategory" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
          suggest: {
            fillOnly: true,
            basis: ["name", "website", "notes", "spendingProfile"],
            financeReview: { context: "vendor" },
          },
        },
        display: {
          detail: false,
          columnGroup: "Purchasing",
          columnLabel: "Category",
        },
        validation: {
          read: spendingCategoryShortcode.nullable().default(null),
          create: spendingCategoryShortcode.nullable().default(null),
        },
      },
      {
        key: "itemizationExpectation",
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          suggest: {
            fillOnly: true,
            basis: ["name", "website", "notes"],
            rules: [
              `Suggest whether the household expects these purchases to be itemized: recorded as the order's own item lines, each goods line naming its Product. Online orders with retrievable order history (Amazon, Home Depot) are expected (required). Restaurant meals, groceries, in-store shops whose receipts are usually not kept, one-amount services, subscriptions and friend reimbursements are not_expected. No policy ever requires a receipt document. Use the actual purchase/source description when available; broad or mixed vendor/category evidence without a clear purpose remains unknown. Never overwrite explicit decisions or effective values derived from order evidence.`,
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
          columnGroup: "Purchasing",
          columnLabel: "Item lines",
          optionRole: "status",
          optionColor: "neutral-status",
        },
        resolution: {
          reset: { itemizationExpectation: null },
          resetSource: "vendorEvidence",
          redundancy: "eligible",
          // Receipt-only or unrecorded evidence implies no policy, so the
          // Purchase ladder falls through to the spending category.
          labels: { unresolved: "Unclassified" },
        },
        explanation: {
          ruleId: "vendor.effective-itemization-expectation",
          description:
            "An explicit Vendor itemization policy wins; otherwise its order evidence supplies it: an online account expects item lines, no order evidence expects none, and receipt-only or unrecorded evidence stays unclassified.",
          projections: {
            list: "itemizationExpectation",
            detail: "itemizationExpectation",
            summary: "itemizationExpectation",
          },
          sourceDependencies: [
            { path: "orderEvidence", label: "Order evidence" },
            {
              path: "fields.itemizationExpectation.current.assignment.value",
              label: "Stored override",
            },
            {
              path: "fields.itemizationExpectation.current.controls.reset.preview.result.decision.outcome.value",
              label: "Inherited value",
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
        key: "name",
        kind: "text",
        control: { kind: "text", placeholder: "Who are you paying?" },
        display: { standard: "name" },
        validation: {
          read: z.string().min(1),
          create: z.string().trim().min(1),
          update: z.string().trim().min(1).optional(),
        },
      },
      {
        key: "website",
        kind: "text",
        nullable: true,
        control: { kind: "text", renderer: "url", placeholder: "https://…" },
        display: {
          format: "external-link",
          width: "md",
          mobile: { slot: "meta", priority: 30, interactive: true },
        },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      {
        key: "orderUrlTemplate",
        kind: "text",
        nullable: true,
        control: { kind: "text", renderer: "url" },
        display: { list: false },
        validation: {
          read: z
            .string()
            .describe(
              "URL pattern for this vendor's order-details page, with the literal token {orderId} standing in for a purchase's order id — e.g. \"https://www.amazon.com/gp/your-account/order-details?orderID={orderId}\". Null for vendors with no order lookup. The per-purchase link is derived from this at read time, never stored on the purchase.",
            )
            .nullable(),
          create: z
            .string()
            .describe(
              "URL pattern for this vendor's order-details page, with the literal token {orderId} standing in for a purchase's order id — e.g. \"https://www.amazon.com/gp/your-account/order-details?orderID={orderId}\". Null for vendors with no order lookup. The per-purchase link is derived from this at read time, never stored on the purchase.",
            )
            .nullable()
            .default(null),
          update: z
            .string()
            .describe(
              "URL pattern for this vendor's order-details page, with the literal token {orderId} standing in for a purchase's order id — e.g. \"https://www.amazon.com/gp/your-account/order-details?orderID={orderId}\". Null for vendors with no order lookup. The per-purchase link is derived from this at read time, never stored on the purchase.",
            )
            .nullable()
            .optional(),
        },
      },
      {
        key: "notes",
        kind: "text",
        nullable: true,
        control: { kind: "textarea" },
        display: { width: "xl" },
        validation: {
          read: z.string().nullable(),
          create: z.string().nullable().default(null),
          update: z.string().nullable().optional(),
        },
      },
      {
        key: "orderEvidence",
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          options: [
            {
              value: "online_account",
              label: "Online account",
              glyph: { phosphor: "Globe", sfSymbol: "globe" },
            },
            {
              value: "receipt_only",
              label: "Receipt only",
              glyph: { phosphor: "Receipt", sfSymbol: "receipt" },
            },
            {
              value: "not_expected",
              label: "Not expected",
              color: "neutral-status",
              glyph: { phosphor: "MinusCircle", sfSymbol: "minus.circle" },
            },
          ],
        },
        display: {
          columnGroup: "Purchasing",
          columnLabel: "Evidence",
          optionRole: "category",
          optionColor: "domain-purchases",
        },
        validation: {
          read: vendorOrderEvidence.nullable(),
          create: vendorOrderEvidence.nullable().default(null),
          update: vendorOrderEvidence.nullable().optional(),
        },
      },
      {
        key: "statementLabels",
        kind: "text-array",
        provenance: {
          kind: "derived",
          sources: [
            { entity: "financialTransaction", relation: "transactions" },
          ],
        },
        collection: { key: "value" },
        description:
          "Normalized statement labels from confirmed purchase allocations across all household members. Labels shared by several Vendors remain ambiguous for matching.",
        control: null,
        display: { columnGroup: "Purchasing" },
        validation: readOnly(z.array(z.string())),
      },
      {
        key: "identifierIssuer",
        kind: "text",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [
            { label: "Issuer flag on the Vendor's identifier sources" },
          ],
        },
        description:
          "The identifier source that issues this Vendor's Product identifiers; null when none is flagged. Product externalIds for this Vendor go under this source: a new identifier under another source the Vendor owns is refused.",
        display: { list: false },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "aliases",
        kind: "text-array",
        collection: { key: "value" },
        description:
          "Other names this Vendor trades under. Import finds the Vendor by its name or any alias; Sender proof and Vendor merges add them.",
        control: { kind: "specialized", renderer: "tag-list" },
        display: { list: false },
        validation: {
          read: z.array(z.string()),
          create: aliasList.default([]),
          update: aliasList.optional(),
        },
      },
      {
        key: "orderEmailSenders",
        kind: "text-array",
        description:
          "Verified exact addresses that identify this seller and define its mailbox searches. Shared domains do not establish identity; known generic addresses belong to mailbox discovery. Conflicting accepted receipt evidence suspends the mapping.",
        collection: { key: "value" },
        control: {
          kind: "specialized",
          renderer: "tag-list",
        },
        display: { list: false },
        validation: {
          read: vendorEmailSenderList,
          create: vendorEmailSenderAssignments.default([]),
          update: vendorEmailSenderAssignments.optional(),
        },
      },
      {
        key: "browserDomains",
        kind: "text-array",
        collection: { key: "value" },
        control: {
          kind: "specialized",
          renderer: "tag-list",
        },
        display: { list: false },
        validation: {
          read: vendorDomainList,
          create: vendorDomainList.default([]),
          update: vendorDomainList.optional(),
        },
      },
      {
        key: "agentHints",
        kind: "json",
        control: {
          kind: "specialized",
          renderer: "structured-field",
        },
        display: { list: false, detailLabelPath: "agentHintsLabel" },
        validation: {
          read: vendorAgentHints,
          create: vendorAgentHints.default({
            ordersListUrl: null,
            pagination: null,
            orderLinkPattern: null,
            notes: [],
          }),
          update: vendorAgentHints.optional(),
        },
      },
      {
        key: "returnWindowDays",
        kind: "number",
        nullable: true,
        control: {
          kind: "number",
          placeholder: "Days",
        },
        display: { list: false },
        validation: {
          read: z.number().int().nonnegative().nullable(),
          create: z.number().int().nonnegative().nullable().default(null),
          update: z.number().int().nonnegative().nullable().optional(),
        },
      },
      idField(vendorShortcode),
      {
        key: "role",
        kind: "enum",
        display: {
          columnLabel: "Role",
          width: "sm",
          optionRole: "category",
          optionColor: "neutral-status",
          valueOptions: [
            {
              value: "seller",
              label: "Seller",
              color: "category-1",
              glyph: { phosphor: "Storefront", sfSymbol: "storefront" },
            },
            {
              value: "brand",
              label: "Brand",
              color: "category-2",
              glyph: { phosphor: "Tag", sfSymbol: "tag" },
            },
            {
              value: "both",
              label: "Both",
              color: "category-3",
              glyph: {
                phosphor: "Intersect",
                sfSymbol: "circle.lefthalf.filled",
              },
            },
            {
              value: "unused",
              label: "Unused",
              color: "neutral-status",
              glyph: { phosphor: "MinusCircle", sfSymbol: "minus.circle" },
            },
          ],
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "purchase" }, { entity: "product" }],
        },
        explanation: {
          ruleId: "vendor.role",
          description:
            "Seller when referenced by a live Purchase, Brand when referenced as a live Product's brand, Both for both uses, and Unused for neither. Accounts and pending proposals do not assign a role.",
          readPath: "role",
        },
        validation: readOnly(z.enum(["seller", "brand", "both", "unused"])),
      },
      {
        key: "brandCategoryCount",
        kind: "number",
        display: {
          columnGroup: "Brand / catalog",
          columnLabel: "Categories",
          width: "sm",
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "product" }, { entity: "productCategory" }],
        },
        explanation: {
          ruleId: "vendor.brandCategoryCount",
          description:
            "Number of distinct live product categories used by live products carrying this vendor as their marketed brand. Uncategorized products are excluded.",
          readPath: "brandCategoryCount",
        },
        validation: readOnly(z.number().int().nonnegative()),
      },
      {
        key: "purchasedBrandProductCount",
        kind: "number",
        display: {
          columnGroup: "Brand / catalog",
          columnLabel: "Purchased",
          width: "sm",
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "expense" }, { entity: "product" }],
        },
        explanation: {
          ruleId: "vendor.purchasedBrandProductCount",
          description:
            "Number of distinct live branded products linked to live expense lines through live purchases, across all sellers. Refund-linked products remain part of purchase history.",
          readPath: "purchasedBrandProductCount",
        },
        validation: readOnly(z.number().int().nonnegative()),
      },
      {
        key: "brandSpend",
        kind: "number",
        display: {
          columnGroup: "Brand / catalog",
          columnLabel: "Brand spend",
          width: "sm",
          format: "signedCurrency",
          columnBar: true,
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "expense" }, { entity: "product" }],
        },
        explanation: {
          ruleId: "vendor.brandSpend",
          description:
            "Sum of live Expense.cost linked to live products carrying this brand through live purchases, across all sellers, including refunds. Expenses without a linked product cannot be attributed to a brand. This can overlap seller spend and is not additive with it.",
          readPath: "brandSpend",
        },
        validation: readOnly(money),
      },
      {
        key: "expenseCount",
        kind: "number",
        display: {
          columnGroup: "Purchasing",
          columnLabel: "Expense lines",
          width: "sm",
        },
        provenance: { kind: "derived", sources: [{ entity: "expense" }] },
        explanation: {
          ruleId: "vendor.expenseCount",
          description:
            "Number of live expense lines belonging to this seller through live purchases, including refunds.",
          readPath: "expenseCount",
        },
        validation: readOnly(z.number().int().nonnegative()),
      },
      {
        key: "firstPurchaseDate",
        kind: "date",
        nullable: true,
        display: {
          columnGroup: "Purchasing",
          columnLabel: "First purchase",
          width: "sm",
          format: "plainDate",
        },
        provenance: { kind: "derived", sources: [{ entity: "purchase" }] },
        explanation: {
          ruleId: "vendor.firstPurchaseDate",
          description:
            "Earliest date among live purchases from this seller. No purchases means no date.",
          readPath: "firstPurchaseDate",
        },
        validation: readOnly(plainDate.nullable()),
      },
      {
        key: "documentedPurchaseCount",
        kind: "number",
        display: {
          columnGroup: "Purchasing",
          columnLabel: "Documented",
          width: "sm",
        },
        provenance: { kind: "derived", sources: [{ entity: "purchase" }] },
        explanation: {
          ruleId: "vendor.documentedPurchaseCount",
          description:
            "Number of live purchases from this seller with a retained primary receipt or invoice. Documents are optional: absent documents are not a coverage gap.",
          readPath: "documentedPurchaseCount",
        },
        validation: readOnly(z.number().int().nonnegative()),
      },
      {
        key: "missingItemizationCount",
        kind: "number",
        display: {
          columnGroup: "Purchasing",
          columnLabel: "Missing items",
          width: "sm",
        },
        provenance: { kind: "derived", sources: [{ entity: "purchase" }] },
        explanation: {
          ruleId: "vendor.missingItemizationCount",
          description:
            "Number of live purchases from this seller whose existing itemization coverage is missing: itemization is required but not present. Unclassified and not-expected policies are excluded; zero does not imply all purchases were assessed.",
          readPath: "missingItemizationCount",
        },
        validation: readOnly(z.number().int().nonnegative()),
      },
      {
        key: "brandedProductCount",
        kind: "number",
        display: {
          columnGroup: "Brand / catalog",
          columnLabel: "Products",
          width: "sm",
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "product", relation: "branded-products" }],
        },
        explanation: {
          ruleId: "vendor.branded-product-count",
          description:
            "Number of live products carrying this vendor as their marketed brand, independently of where those products were purchased.",
          readPath: "brandedProductCount",
        },
        validation: readOnly(z.number().int().nonnegative()),
      },
      {
        key: "purchaseCount",
        kind: "number",
        display: {
          columnGroup: "Purchasing",
          width: "sm",
          mobile: { slot: "meta", priority: 20 },
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "purchase", relation: "purchases" }],
        },
        explanation: {
          ruleId: "vendor.purchase-count",
          description:
            "Purchase count is the number of live purchases linked to this vendor.",
          readPath: "purchaseCount",
        },
        validation: readOnly(z.number().int().min(0)),
      },
      {
        key: "spend",
        kind: "number",
        // Vendor spend genuinely goes negative (a refund-only vendor, or the
        // family wedding contributions) — `signedCurrency` reads a credit as
        // a credit rather than spend. The footer stays exact: `vendorList`
        // returns a `sums.spend` over the whole filtered set.
        display: {
          columnGroup: "Purchasing",
          columnLabel: "Seller spend",
          columnBar: true,
          format: "signedCurrency",
          width: "sm",
          mobile: { slot: "trailing", priority: 5 },
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "expense", relation: "expenses" }],
        },
        explanation: {
          ruleId: "vendor.spend",
          description:
            "Vendor spend is the sum of cost across live expenses whose purchase belongs to this vendor, including refunds.",
          readPath: "spend",
          sourceDependencies: [
            { path: "purchaseCount", label: "Live purchase count" },
          ],
        },
        validation: readOnly(money),
      },
      {
        key: "latestPurchaseDate",
        kind: "date",
        nullable: true,
        display: {
          columnGroup: "Purchasing",
          columnLabel: "Last purchase",
          format: "plainDate",
          mobile: { slot: "meta", priority: 35 },
        },
        provenance: {
          kind: "derived",
          sources: [{ entity: "purchase", relation: "purchases" }],
        },
        explanation: {
          ruleId: "vendor.latest-purchase-date",
          description:
            "Latest purchase date is the most recent date among this vendor's live purchases.",
          readPath: "latestPurchaseDate",
          sourceDependencies: [
            { path: "purchaseCount", label: "Live purchase count" },
          ],
        },
        validation: readOnly(plainDate.nullable()),
      },
      {
        key: "mailSearch",
        kind: "enum",
        nullable: true,
        display: {
          columnGroup: "Purchasing",
          columnLabel: "Mail search",
          width: "sm",
          valueOptions: [
            {
              value: "not_started",
              label: "Not started",
              color: "neutral-status",
            },
            {
              value: "in_progress",
              label: "In progress",
              color: "warning",
            },
            {
              value: "done",
              label: "Done",
              color: "positive",
            },
          ],
          optionRole: "status",
          optionColor: "neutral-status",
        },
        provenance: {
          kind: "derived",
          sources: [{ label: "Mail discovery search coverage" }],
        },
        explanation: {
          ruleId: "vendor.mail-search",
          description:
            "Mail search aggregates this vendor's sender and website searches across every connected mailbox: done when each current search has finished in every mailbox, in progress once any has a finished page, not started otherwise, and blank for a vendor with no verified sender or website.",
          readPath: "mailSearch",
        },
        validation: readOnly(mailSearchState.nullable()),
      },
      {
        display: { detail: false, list: false },
        key: "logo",
        kind: "json",
        nullable: true,
        validation: readOnly(imageOut.nullable()),
      },
      timestampField("createdAt"),
      timestampField("updatedAt"),
      { output: false, key: "shortcode", kind: "text" },
      { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
      { output: false, key: "orderEmailSenderPolicies", kind: "json" },
      // Server-composed text for the structured detail field above (`display.detailLabelPath`).
      labelField("agentHintsLabel", "Vendor agent hints"),
    ],
    storage: [
      "systemKey",
      {
        key: "spendingProfile",
        specialized: "enum:spendingProfile",
        defaultValue: "unspecified",
      },
      "defaultSpendingCategoryId",
      {
        key: "itemizationExpectation",
        specialized: "enum:itemizationExpectation",
      },
      {
        key: "id",
        specialized: "primary-key:VendorId",
      },
      { key: "shortcode", specialized: "shortcode" },
      "name",
      {
        key: "aliases",
        defaultValue: "'{}'::text[]",
        specialized: "text-array",
      },
      "website",
      "orderUrlTemplate",
      "orderEvidence",
      {
        key: "orderEmailSenders",
        defaultValue: "'{}'::text[]",
        specialized: "text-array",
      },
      { key: "orderEmailSenderPolicies", defaultValue: "'{}'::jsonb" },
      {
        key: "browserDomains",
        defaultValue: "'{}'::text[]",
        specialized: "text-array",
      },
      {
        key: "agentHints",
        defaultValue:
          '\'{"ordersListUrl":null,"pagination":null,"orderLinkPattern":null,"notes":[]}\'::jsonb',
        specialized: "json:agentHints",
      },
      "returnWindowDays",
      "notes",
      { key: "createdAt" },
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
    ],

    derived: {
      role: { type: "enum", options: ["seller", "brand", "both", "unused"] },
      spend: { rollup: "sum", via: "expenses.cost" },
      purchaseCount: { rollup: "count", via: "purchases" },
      brandedProductCount: { rollup: "count", via: "branded-products" },
      brandCategoryCount: { type: "number" },
      purchasedBrandProductCount: { type: "number" },
      brandSpend: { type: "number" },
      expenseCount: { rollup: "count", via: "expenses" },
      firstPurchaseDate: { rollup: "min", via: "purchases.date" },
      documentedPurchaseCount: { type: "number" },
      missingItemizationCount: { type: "number" },
      latestPurchaseDate: { type: "date" },
      // Mail discovery's searches for this vendor, from MailboxCursor coverage.
      mailSearch: { type: "enum", options: mailSearchState.options },
      // No default spending category yet.
      needsClassification: { type: "boolean" },
      // A displayable logo image.
      hasLogo: { type: "boolean" },
    },
    sort: {
      fields: [
        "spend",
        "name",
        "role",
        "purchaseCount",
        "brandedProductCount",
        "brandCategoryCount",
        "purchasedBrandProductCount",
        "brandSpend",
        "expenseCount",
        "firstPurchaseDate",
        "documentedPurchaseCount",
        "missingItemizationCount",
        "latestPurchaseDate",
        "mailSearch",
        "orderEvidence",
        "createdAt",
        "updatedAt",
      ],
      // Open on biggest spenders first: "where did the money go" is the
      // question this roster exists to answer. Used to be a browser-registry
      // `list.defaultSort` override on top of a generated "name" default;
      // the product decision now lives on the declaration itself.
    },
    intents: {
      fields: {
        capture: ["name", "website", "notes"],
        // The spending-classification panel owns spendingProfile and
        // defaultSpendingCategoryId: a change on a Vendor with spending must
        // be previewed and applied there.
        full: [
          "itemizationExpectation",
          "name",
          "aliases",
          "website",
          "orderUrlTemplate",
          "orderEvidence",
          "orderEmailSenders",
          "browserDomains",
          "agentHints",
          "returnWindowDays",
          "notes",
        ],
        identity: ["name", "aliases"],
      },
      create: ["capture", "full"],
      update: ["full", "identity"],
    },
  },
  fields: {
    embedded: [
      {
        path: ["logo"],
        entity: "image",
        projections: [
          "output",
          "list",
          "detail",
          "mcpOutput",
          "mcpList",
          "mcpDetail",
        ],
      },
      {
        path: ["purchasedCategories"],
        entity: "productCategory",
        projections: [
          "output",
          "list",
          "detail",
          "mcpOutput",
          "mcpList",
          "mcpDetail",
        ],
      },
    ],
  },
  storage: {
    indexes: [
      { on: ["name"], where: "{deletedAt} IS NULL" },
      {
        name: "Vendor_name_live_key",
        on: [{ sql: "lower(btrim({name}))" }],
        unique: true,
        where: "{deletedAt} IS NULL",
      },
      // Name resolution's exact `lower(name)` arm: a serializable lookup
      // locks index pages for its keys instead of the whole relation.
      {
        name: "Vendor_lower_name_live_idx",
        on: [{ sql: "lower({name})" }],
        where: "{deletedAt} IS NULL",
      },
      { on: ["systemKey"], unique: true },
      {
        // A sender lookup under SERIALIZABLE reads index pages, not every Vendor.
        name: "Vendor_orderEmailSenders_gin_idx",
        on: ["orderEmailSenders"],
        using: "gin",
        where: "{deletedAt} IS NULL",
      },
      {
        name: "Vendor_orderEmailSenderPolicies_gin_idx",
        on: ["orderEmailSenderPolicies"],
        using: "gin",
        where: "{deletedAt} IS NULL",
      },
    ],
    checks: [
      { column: "spendingProfile" },
      { column: "orderEvidence", nullClause: true },
      {
        name: "Vendor_returnWindowDays_check",
        sql: "{returnWindowDays} IS NULL OR {returnWindowDays} >= 0",
      },
    ],
    relations: {
      purchases: { many: "purchase" },
      attachments: { many: "entityAttachment" },
    },
  },
  filters: {
    audit: true,
    schema: { module: "@cubby/schemas/vendor", export: "vendorFilterFields" },
    descriptors: [
      {
        columnId: "spendingProfile",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter by spending profile...",
      },
      {
        columnId: "itemizationExpectation",
        kind: "multiselect",
        deriveSchema: true,
        placeholder: "Filter by itemization expectation...",
      },
      {
        columnId: "ids",
        kind: "idMulti",
        label: "Vendors",
        placeholder: "Choose exact vendors...",
        optionsKey: "vendor",
        brandRef: { entity: "vendor" },
        deriveSchema: true,
      },
      {
        columnId: "role",
        kind: "multiselect",
        derived: true,
        placeholder: "Filter role...",
        deriveSchema: true,
        options: [
          { value: "seller", label: "Seller" },
          { value: "brand", label: "Brand" },
          { value: "both", label: "Both" },
          { value: "unused", label: "Unused" },
        ],
      },
      {
        columnId: "needsClassification",
        field: "needsClassification",
        urlKey: "needsClassification",
        kind: "boolean",
        placeholder: "Needs classification",
        deriveSchema: true,
      },
      {
        columnId: "name",
        field: "search",
        urlKey: "q",
        kind: "text",
        placeholder: "Search vendors...",
        deriveSchema: true,
        anyOf: ["name", "notes", "website"],
      },
      {
        columnId: "purchaseCount",
        kind: "range",
        derived: true,
        placeholder: "Filter purchase count...",
        deriveSchema: true,
        range: { int: true, nonnegative: true },
        options: [
          { value: "has", label: "Has purchases", meta: true },
          { value: "none", label: "(none)", meta: true },
          { value: "1", label: "1+ purchases" },
          { value: "2", label: "2+ purchases" },
          { value: "5", label: "5+ purchases" },
        ],
        expandRef: {
          module: "~/entity/filter-behavior",
          export: "resolveVendorPurchases",
        },
      },
      {
        columnId: "spend",
        kind: "range",
        derived: true,
        placeholder: "Filter spend...",
        deriveSchema: true,
        options: [
          {
            value: "positive",
            label: "Positive basis",
            expand: { spendMin: 0.01 },
          },
          {
            value: "zero",
            label: "Zero basis",
            expand: { spendMin: 0, spendMax: 0 },
          },
          {
            value: "negative",
            label: "Credit / negative",
            expand: { spendMax: -0.01 },
          },
          {
            value: "gte100",
            label: "$100 and up",
            expand: { spendMin: 100 },
          },
          {
            value: "gte500",
            label: "$500 and up",
            expand: { spendMin: 500 },
          },
        ],
      },
      {
        columnId: "latestPurchaseDate",
        kind: "range",
        derived: true,
        wire: {
          kind: "range",
          from: "latestPurchaseDateFrom",
          to: "latestPurchaseDateTo",
          presence: "latestPurchaseDatePresenceFilter",
        },
        placeholder: "Filter latest purchase...",
        deriveSchema: true,
        options: [
          { value: "has", label: "Has purchase", meta: true },
          { value: "none", label: "(none)", meta: true },
          ...historicalDateRangePresets,
        ],
        expandRef: {
          module: "~/entity/filter-behavior",
          export: "resolveLatestPurchaseDate",
        },
      },
      {
        columnId: "firstPurchaseDate",
        label: "First purchase",
        kind: "range",
        deriveSchema: true,
        derived: true,
        wire: {
          kind: "range",
          from: "firstPurchaseDateFrom",
          to: "firstPurchaseDateTo",
          presence: "firstPurchaseDatePresenceFilter",
        },
        placeholder: "Filter by first purchase...",
        options: [
          { value: "has", label: "Has purchase", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
      },
      {
        columnId: "mailSearch",
        kind: "multiselect",
        placeholder: "Filter mail search...",
        deriveSchema: true,
        options: [
          { value: "not_started", label: "Not started" },
          { value: "in_progress", label: "In progress" },
          { value: "done", label: "Done" },
        ],
      },
      {
        columnId: "orderEvidence",
        kind: "multiselect",
        placeholder: "Filter evidence...",
        deriveSchema: true,
        options: [
          { value: "online_account", label: "Online account" },
          { value: "receipt_only", label: "Receipt only" },
          { value: "not_expected", label: "Not expected" },
        ],
      },
      {
        columnId: "logo",
        field: "logoPresenceFilter",
        kind: "presence",
        derived: "hasLogo",
        placeholder: "Filter logos...",
        options: [
          { value: "has", label: "Has logo", meta: true },
          { value: "none", label: "(none)", meta: true },
        ],
      },
      {
        columnId: "related:vendor.expenses",
        field: "expenseSearch",
        urlKey: "related-expense",
        kind: "text",
        placeholder: "Search related recent expenses...",
      },
      {
        columnId: "expenseId",
        kind: "idMulti",
        placeholder: "Filter by related recent expenses id...",
        brandRef: { entity: "expense" },
      },
      {
        columnId: "expensePresenceFilter",
        kind: "presence",
        placeholder: "Filter related recent expenses presence...",
      },
      {
        columnId: "related:vendor.purchases",
        field: "purchaseSearch",
        urlKey: "related-purchase",
        kind: "text",
        placeholder: "Search related purchases...",
      },
      {
        columnId: "purchaseId",
        kind: "idMulti",
        placeholder: "Filter by related purchases id...",
        brandRef: { entity: "purchase" },
      },
      {
        columnId: "purchasePresenceFilter",
        kind: "presence",
        placeholder: "Filter related purchases presence...",
      },
      {
        columnId: "related:vendor.products",
        field: "productSearch",
        urlKey: "related-product",
        kind: "text",
        placeholder: "Search related products...",
      },
      {
        columnId: "related:vendor.brandedProducts",
        field: "brandedProductSearch",
        urlKey: "related-branded-product",
        kind: "text",
        placeholder: "Search branded products...",
      },
      {
        columnId: "brandedProductId",
        kind: "idMulti",
        placeholder: "Filter by branded product...",
        brandRef: { entity: "product" },
      },
      {
        columnId: "brandedProductPresenceFilter",
        kind: "presence",
        placeholder: "Filter branded products presence...",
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
        columnId: "related:vendor.projects",
        field: "projectSearch",
        urlKey: "related-project",
        kind: "text",
        placeholder: "Search related projects...",
      },
      {
        columnId: "projectId",
        kind: "idMulti",
        placeholder: "Filter by related projects id...",
        brandRef: { entity: "project" },
      },
      {
        columnId: "projectPresenceFilter",
        kind: "presence",
        placeholder: "Filter related projects presence...",
      },
      {
        columnId: "related:vendor.transactions",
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
    ],
  },

  search: { mode: "semantic", inputs: [...imageDescriptionInputs("vendor")] },
  capabilities: {
    suggestions: [],
    images: {
      storage: "logo",
      ingress: [
        { kind: "self", routeId: "vendor-logo" },
        {
          kind: "createSelf",
          routeId: "vendor-new",
          enabled: false,
          disabledReason:
            "Vendors need a name before a logo; create one in Vendors first",
        },
      ],
      routing: {
        category: "home",
        candidateFields: ["name", "website"],
        temporalFields: [],
        lifecycleFilters: [],
        signals: {
          ocrFields: ["name", "website"],
          classifierLabels: ["storefront", "sign"],
        },
        abstention: { minimumScore: 0.76, minimumMargin: 0.14 },
      },
    },
    delete: { mode: "soft", bulk: true },
    resolve: { match: ["name", "aliases"], createMissing: false },
    merge: true,
    // Web merges through `vendor.merge`, not the generic kernel dialog.
    mergeFlow: "specialized",
    dataQuality: {
      inputs: [
        {
          table: "Purchase",
          match: { vendorId: "id" },
          columns: ["deletedAt"],
        },
      ],

      checks: [
        {
          id: "vendor_order_evidence",
          satisfiedLabel: "Order evidence classified",
          placement: { field: "orderEvidence" },
          facet: "identity",
          label: "Order evidence",
          message: "No order evidence is recorded for this vendor.",
        },
        {
          id: "vendor_order_evidence_conflict",
          satisfiedLabel: "Order evidence consistent",
          placement: { field: "orderEvidence" },
          facet: "identity",
          kind: "defect",
          exceptions: "forbidden",
          label: "Order evidence conflict",
          message:
            "Itemization is expected, but this vendor leaves no order evidence.",
        },
        {
          id: "vendor_logo",
          satisfiedLabel: "Logo recorded",
          placement: { section: "images" },
          facet: "provenance",
          label: "Logo",
          message: "No logo is recorded for this vendor.",
          coverage: "vendors",
        },
        {
          id: "vendor_website",
          satisfiedLabel: "Website recorded",
          placement: { field: "website" },
          facet: "identity",
          label: "Website",
          message: "No website is recorded for this vendor.",
        },
      ],
      // A vendor with no findable logo or website records why, so sweeps
      // stop re-researching the same dead end.
      exceptions: true,
    },
  },
  extensions: {
    relatednessSignals: [
      { kind: "semantic", label: "Similar meaning", weight: 1, limit: 8 },
    ],
    ports: {
      reports: {
        module: "~/server/domains/vendor/repo/report-bindings",
        export: "reportBindings",
      },
      repository: {
        module: "~/server/domains/vendor/repo/vendor.repository",
        export: "vendorRepository",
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
          .path("product", "many", [
            { edge: "Product.brandId", direction: "incoming" },
          ])
          .named("branded-products", "Branded products", {
            view: {
              key: "brandedProducts",
              columnGroup: "Brand / catalog",
              filterPrefix: "brandedProduct",
              defaultVisible: true,
            },
          }),
        "product.brand",
      ),
      // Its Purchases' Emails plus its sender-proof mail (ADR 0011).
      r.declare(
        r
          .derived("email", "many", "vendorId", [
            "ImportSourceOrder",
            "EmailPurchaseDecision",
            "OrderMailEvent",
          ])
          .named("emails", "Emails", {
            sources: [
              r
                .query("vendorEmails", "many")
                .source("accepted", "Accepted or sender-proof Emails"),
            ],
          }),
        "email.vendor.emails",
      ),
      r.declare(
        r
          .field("defaultSpendingCategoryId")
          .named("defaultSpendingCategory", "Default spending category"),
        "spendingCategory.vendors",
      ),
      r.declare(
        r
          .path("image", "one", [
            { edge: "EntityAttachment.entityId", direction: "incoming" },
            { edge: "EntityAttachment.imageId", direction: "outgoing" },
          ])
          .named("logo", "Logo image"),
        "image.vendor.logo",
      ),
      r.declare(
        r
          .path("expense", "many", [
            { edge: "Purchase.vendorId", direction: "incoming" },
            { edge: "Expense.purchaseId", direction: "incoming" },
          ])
          .named("expenses", "Recent expenses", {
            view: {
              columnGroup: "Purchasing",
              order: "newest",
              defaultVisible: true,
            },
          }),
        "expense.vendor.expenses",
      ),
      r.declare(
        r
          .path("purchase", "many", [
            { edge: "Purchase.vendorId", direction: "incoming" },
          ])
          .named("purchases", "Purchases", {
            view: { columnGroup: "Purchasing", order: "newest" },
          }),
        "purchase.vendor",
      ),
      r.declare(
        r
          .path("product", "many", [
            { edge: "Purchase.vendorId", direction: "incoming" },
            { edge: "Expense.purchaseId", direction: "incoming" },
            { edge: "Expense.productId", direction: "outgoing" },
          ])
          .named("products", "Products", {
            view: { columnGroup: "Purchasing", inverseKey: "product.vendors" },
          }),
        "product.vendors",
      ),
      r.declare(
        r
          .path("project", "many", [
            { edge: "Purchase.vendorId", direction: "incoming" },
            { edge: "Expense.purchaseId", direction: "incoming" },
            { edge: "Expense.projectId", direction: "outgoing" },
          ])
          .named("projects", "Projects", {
            view: { columnGroup: "Purchasing", inverseKey: "project.vendors" },
          }),
        "project.vendors",
      ),
      r.declare(
        r
          .path("financialTransaction", "many", [
            { edge: "Purchase.vendorId", direction: "incoming" },
            {
              edge: "FinancialTransactionAllocation.purchaseId",
              direction: "incoming",
            },
            {
              edge: "FinancialTransactionAllocation.transactionId",
              direction: "outgoing",
            },
          ])
          .named("transactions", "Financial transactions", {
            view: { columnGroup: "Purchasing", order: "newest" },
          }),
        "financialTransaction.vendor",
      ),
    ],
  }),
  readSchemas,
);
