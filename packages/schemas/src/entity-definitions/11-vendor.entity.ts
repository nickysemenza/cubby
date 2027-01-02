import { presenceOptions, relatedFilterTriplet } from "./filter-helpers";
import { fkEdge } from "./edges";
import { historicalDateRangePresets } from "../date-range";
import {
  aliasList,
  defaultVal,
  hiddenField,
  idField,
  readField,
  timestampField,
  trimmedNameVal,
} from "./field-policy";
import { imageDescriptionInputs } from "./image-description-inputs";
import { vendorSpendingProfile } from "../spending-classification.js";
import {
  purchasedCategorySummary,
  rawPurchasedCategorySummary,
} from "../product-category-fields";
import { spendingCategoryShortcode } from "../identifier-fields.js";
import {
  ITEMIZATION_SUGGEST_RULE,
  itemizationExpectationOptions,
  itemizationExpectationOverride,
} from "../purchase-evidence-policy";
import { defineEntity } from "./definition.js";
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
  vendorKind,
  vendorOrderEvidence,
} from "../vendor-import-fields.js";
const orderUrlTemplateSchema = z
  .string()
  .describe(
    "URL pattern for this vendor's order-details page, with the literal token {orderId} standing in for a purchase's order id — e.g. \"https://www.amazon.com/gp/your-account/order-details?orderID={orderId}\". Null for vendors with no order lookup. The per-purchase link is derived from this at read time, never stored on the purchase.",
  )
  .nullable();

export default defineEntity(
  {
    key: "vendor",
    edges: [
      fkEdge({
        column: "EntityExternalId.entityId",
        from: "row:EntityExternalId",
        partitioned: true,
        toEnd: {
          role: "metadata",
          label: "external ids",
          description: "Identifiers assigned by an external source.",
        },
        order: 13,
        onDelete: {
          code: "soft-delete-metadata",
          effect: "soft-delete",
          description:
            "Release external identifiers when the vendor is deleted.",
        },
        onMerge: {
          code: "repoint-external-identifiers",
          effect: "repoint",
          description: "Move external identifiers to the surviving vendor.",
        },
      }),
      fkEdge({
        column: "Product.brandId",
        from: "product",
        toEnd: {
          role: "reference",
          label: "branded products",
          description:
            "The marketed brand identity, independently of purchased-from sellers and commodity status.",
        },
        order: 2,
        onDelete: {
          code: "block-branded-products",
          effect: "block",
          description:
            "Products retain their Brand until explicitly reassigned.",
        },
        onMerge: {
          code: "repoint-product-brands",
          effect: "repoint",
          description: "Products name the surviving Brand identity.",
        },
      }),
      fkEdge({
        column: "Color.brandId",
        from: "row:Color",
        ownership: {
          kind: "excluded",
          reason:
            "A name's shade for this brand; products reach it through their own brand and color text.",
        },
        toEnd: {
          role: "metadata",
          label: "brand colors",
          description: "What this brand's color names look like.",
        },
        order: 17,
        onDelete: {
          code: "soft-delete-brand-colors",
          effect: "soft-delete",
          description: "A brand's colors are deleted with it.",
        },
        onMerge: {
          code: "fold-brand-colors",
          effect: "move-dedupe",
          description:
            "Colors move to the surviving brand; when both name one, the better-sourced shade stays.",
          handler: {
            module: "~/domains/vendor/server/repo/vendor",
            export: "vendorMergeEdgeHandlers",
            member: "foldColors",
          },
        },
      }),
      fkEdge({
        column: "Price.vendorId",
        from: "price",
        toEnd: {
          role: "reference",
          label: "prices",
          description: "Prices this seller asked for Products.",
        },
        order: 9,
        onDelete: {
          code: "block-prices",
          effect: "block",
          description: "Recorded prices keep the seller who asked them.",
        },
        onMerge: {
          code: "repoint-prices",
          effect: "repoint",
          description: "Recorded prices name the surviving seller.",
        },
      }),
      fkEdge({
        column: "Purchase.vendorId",
        from: "purchase",
        toEnd: {
          role: "transaction",
          label: "purchases",
          description:
            "A vendor order/receipt event recorded against this vendor (identified by orderId when one is issued), not the spend ledger or a card charge — the Vendor ──< Purchase ──< Expense chain.",
        },
        order: 8,
        onDelete: {
          code: "block-live-purchase",
          effect: "block",
          description:
            "A vendor with purchases still pointing at it can't be deleted — those purchases are load-bearing history.",
        },
        onMerge: {
          code: "repoint-or-fold-by-order",
          effect: "move-dedupe",
          description:
            "A merged vendor's purchases re-point onto the surviving vendor; purchases that collide on the same order id are folded into one instead.",
          handler: {
            module: "~/domains/vendor/server/repo/vendor",
            export: "vendorMergeEdgeHandlers",
            member: "foldPurchases",
          },
        },
      }),
      fkEdge({
        column: "FinancialAccount.providerVendorId",
        from: "financialAccount",
        toEnd: {
          role: "reference",
          label: "stored-value accounts",
          description:
            "A gift card or store-credit balance this vendor owes a member or the household.",
        },
        order: 4,
        onDelete: {
          code: "block-financial-accounts",
          effect: "block",
          description: "A financial account retains its provider organization.",
        },
        onMerge: {
          code: "block-financial-accounts",
          effect: "block",
          description:
            "Financial accounts must be reassigned explicitly before merging their provider vendors.",
        },
      }),
      fkEdge({
        column: "FinancialTransaction.merchantVendorId",
        from: "financialTransaction",
        toEnd: {
          role: "reference",
          label: "transactions without a purchase",
          description:
            "Charges whose statement label names this vendor though nothing was bought from it, such as cash from its ATM.",
        },
        order: 16,
        onDelete: {
          code: "block-merchant-transactions",
          effect: "block",
          description:
            "Transactions retain the vendor their statement label names until explicitly reassigned.",
        },
        onMerge: {
          code: "repoint-merchant-transactions",
          effect: "repoint",
          description: "Transactions name the surviving vendor.",
        },
      }),
      fkEdge({
        column: "VendorAccount.vendorId",
        from: "vendorAccount",
        toEnd: {
          role: "reference",
          label: "vendor accounts",
          description: "A member-owned login for this vendor.",
        },
        order: 6,
        onDelete: {
          code: "block-vendor-accounts",
          effect: "block",
          description: "Vendor accounts retain their configured vendor.",
        },
        onMerge: {
          code: "fold-member-accounts",
          effect: "move-dedupe",
          description:
            "A merged vendor's member account moves to the survivor; when the survivor already has one for that member, its purchases, runs and source claims re-point there, the later sync cursor is kept, and the duplicate account is retired.",
          handler: {
            module: "~/domains/vendor/server/repo/vendor",
            export: "vendorMergeEdgeHandlers",
            member: "foldAccounts",
          },
        },
      }),
      fkEdge({
        column: "Run.vendorId",
        from: "run",
        toEnd: {
          role: "history",
          label: "import runs",
          description:
            "A durable import run tied directly to its vendor when no vendor account supplies that scope.",
        },
        order: 5,
        onDelete: {
          code: "block-runs",
          effect: "block",
          description: "Import history retains the vendor it processed.",
        },
        onMerge: {
          code: "repoint-runs",
          effect: "repoint",
          description:
            "A merged vendor's import runs name the surviving vendor.",
        },
      }),
      fkEdge({
        column: "Shipment.carrierId",
        from: "shipment",
        toEnd: {
          role: "reference",
          label: "carried shipments",
          description: "The carrier's existing Vendor identity.",
        },
        order: 0,
        onDelete: {
          code: "block-carried-shipments",
          effect: "block",
          description:
            "Shipments retain their carrier identity until explicitly reassigned.",
        },
        onMerge: {
          code: "repoint-shipment-carrier",
          effect: "repoint",
          description: "Shipments name the surviving carrier Vendor.",
        },
      }),
      fkEdge({
        column: "PhotoGroupProposal.productCreateBrandId",
        from: "row:PhotoGroupProposal",
        ownership: { kind: "column", column: "PhotoGroupProposal.runId" },
        toEnd: {
          role: "metadata",
          label: "photo Brand proposals",
          description:
            "The Brand selected for a proposed Product creation or Brand update.",
        },
        order: 1,
        onDelete: {
          code: "block-photo-brand-proposals",
          effect: "block",
          description: "Pending photo proposals retain their selected Brand.",
        },
        onMerge: {
          code: "repoint-photo-brand-proposals",
          effect: "repoint",
          description: "Pending photo proposals follow the surviving Brand.",
        },
      }),
      fkEdge({
        column: "SourceOrderObservation.vendorId",
        from: "row:SourceOrderObservation",
        ownership: {
          kind: "excluded",
          reason: "Immutable source extraction history.",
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
        order: 3,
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
        column: "EntityAttachment.entityId",
        from: "row:EntityAttachment",
        partitioned: true,
        toEnd: {
          role: "media",
          label: "vendor logos",
          description:
            "An optional brand mark for this vendor; absence falls back to the vendor monogram.",
        },
        order: 10,
        onDelete: {
          code: "cascade-delete-attachment",
          effect: "soft-delete",
          description:
            "The logo association is soft-deleted with the vendor; the image is reaped when nothing else uses it.",
        },
        onMerge: {
          code: "carry-logo",
          effect: "repoint",
          description:
            "The survivor keeps every distinct Vendor image. A retired Vendor’s logo fills an empty logo slot or becomes an attachment.",
          handler: {
            module: "~/domains/vendor/server/repo/vendor",
            export: "vendorMergeEdgeHandlers",
            member: "carryLogo",
          },
        },
      }),
      fkEdge({
        column: "ExternalSource.vendorId",
        from: "row:ExternalSource",
        ownership: {
          kind: "excluded",
          reason: "Registry metadata naming the vendor a source slug is.",
        },
        toEnd: {
          role: "metadata",
          label: "identifier sources",
          description:
            "A registered identifier source (a catalog, an export) that is this vendor; it names the vendor, it does not depend on it.",
        },
        order: 12,
        onDelete: {
          code: "clear-source-vendor",
          effect: "detach",
          description:
            "Identifier sources that named this vendor stay registered and simply stop naming it; an unowned source issues no Product identifiers.",
          handler: {
            module: "~/domains/product/server/repo/product-identifier-source",
            export: "detachVendorIdentifierSources",
          },
          before: {
            module: "~/domains/shipment/server/repo/carrier-references",
            export: "assertShipmentCarrierDeletionAllowed",
          },
        },
        onMerge: {
          code: "repoint-source-vendor",
          effect: "repoint",
          description:
            "Identifier sources that named a merged vendor name the survivor; merging two Vendors that each issue Product identifiers is refused until one issuer is reconciled.",
          handler: {
            module: "~/domains/vendor/server/repo/vendor",
            export: "vendorMergeEdgeHandlers",
            member: "moveIdentifierSources",
          },
        },
      }),
      fkEdge({
        column: "ImportPreparedOrder.vendorId",
        from: "row:ImportPreparedOrder",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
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
        order: 11,
        onDelete: {
          code: "preserve-prepared-vendor",
          effect: "preserve",
          description:
            "An import preparation keeps the Vendor it named; its commit refuses a deleted Vendor.",
        },
        onMerge: {
          code: "preserve-prepared-vendor",
          effect: "preserve",
          description:
            "An import preparation keeps the Vendor it named; its commit refuses a merged-away Vendor, which is prepared again.",
        },
      }),
      fkEdge({
        column: "BrowserOrderLocator.vendorId",
        from: "row:BrowserOrderLocator",
        ownership: {
          kind: "excluded",
          reason:
            "Browser Companion memory about entities, not a relationship between them.",
        },
        toEnd: {
          role: "history",
          label: "browser order locators",
          description:
            "Verified order detail pages and receipt fingerprints at this Vendor.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Order memory keeps the Vendor it was verified at; a deleted Vendor resolves no store.",
          },
        },
        order: 14,
        onDelete: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Order memory keeps the Vendor it was verified at; a deleted Vendor resolves no store.",
        },
        onMerge: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Order memory keeps the Vendor it was verified at; the next clip at the survivor records it again.",
        },
      }),
      fkEdge({
        column: "BrowserProductEvidence.vendorId",
        from: "row:BrowserProductEvidence",
        ownership: {
          kind: "excluded",
          reason:
            "Browser Companion memory about entities, not a relationship between them.",
        },
        toEnd: {
          role: "history",
          label: "browser product evidence",
          description: "Product pages observed on this Vendor's own site.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Product evidence keeps the Vendor it was observed at; a deleted Vendor resolves no store.",
          },
        },
        order: 15,
        onDelete: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Product evidence keeps the Vendor it was observed at; a deleted Vendor resolves no store.",
        },
        onMerge: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Product evidence keeps the Vendor it was observed at; the next clip at the survivor records it again.",
        },
      }),
      fkEdge({
        column: "OrderMail.vendorId",
        from: "row:OrderMail",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "history",
          label: "order mail",
          description: "Normalized mailbox evidence classified to this vendor.",
        },
        order: 7,
        onDelete: {
          code: "block-order-mail",
          effect: "block",
          description: "Normalized order mail retains its classified vendor.",
        },
        onMerge: {
          code: "repoint-order-mail",
          effect: "repoint",
          description:
            "A merged vendor's classified order mail names the survivor.",
        },
      }),
    ],
    presentation: {
      searchFacts: ["purchaseCount", "spend"],
      edit: {
        sections: [
          {
            id: "spending-defaults",
            title: "Spending defaults",
            fields: [
              "spendingProfile",
              "defaultSpendingCategoryId",
              "itemizationExpectation",
            ],
          },
          {
            id: "details",
            title: "Details",
            fields: [
              "aliases",
              "kind",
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
      sections: [
        {
          kind: "relation",
          id: "purchases",
          title: "Purchases",
          relation: "purchases",
          filter: { descriptor: "vendorId" },
          weight: "answer",
        },
        {
          kind: "report",
          id: "frequent-products",
          title: "Bought most often",
          report: "vendor.frequent-products",
        },
        {
          kind: "relation",
          id: "prices",
          title: "Prices",
          relation: "prices",
          filter: { descriptor: "vendorId" },
          sort: { field: "seenOn", direction: "desc" },
        },
        {
          kind: "relation",
          id: "merchant-transactions",
          title: "Transactions without a purchase",
          relation: "merchant-transactions",
          filter: { descriptor: "merchantVendorId" },
        },
        {
          kind: "relation",
          id: "branded-products",
          title: "Branded products",
          relation: "branded-products",
          filter: { descriptor: "brandId" },
        },
        {
          kind: "relation",
          id: "emails",
          title: "Emails",
          relation: "emails",
          filter: { descriptor: "vendorId" },
          // Linked, then suggestions to act on, then dismissals, newest first.
          sort: { field: "linkState", direction: "asc" },
        },
        {
          kind: "custom",
          id: "mail-search",
          title: "Mail search",
          surfaces: ["page", "inspector"],
          weight: "evidence",
          draws: ["view:mail-search"],
          selfReporting: true,
        },
        // The iPhone app reads the same mailboxes without the import controls.
        {
          kind: "report",
          id: "mail-search-report",
          title: "Mail search",
          surfaces: ["native"],
          report: "vendor.mail-search",
          weight: "evidence",
        },
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            { title: "Spend", show: "field:spend" },
            {
              title: "Purchases",
              show: "field:purchaseCount",
              jump: "purchases",
            },
            { title: "Spend over 12 months", show: "chart:relation:expenses" },
          ],
        },
        {
          kind: "custom",
          id: "spending-classification",
          title: "Spending",
          weight: "reference",
          draws: ["field:spendingProfile", "field:defaultSpendingCategoryId"],
          explains: "defaultSpendingCategoryId",
        },
        {
          kind: "facts",
          id: "notes",
          title: "Notes",
          weight: "content",
          fields: ["notes"],
        },
        {
          kind: "facts",
          id: "about",
          title: "About",
          fields: [
            "kind",
            "website",
            "role",
            "itemizationExpectation",
            "returnWindowDays",
            "purchasedCategories",
            "firstPurchaseDate",
            "latestPurchaseDate",
            "aliases",
          ],
        },
        {
          kind: "facts",
          id: "ordering",
          title: "Orders and imports",
          fold: "folded",
          fields: [
            "orderEvidence",
            "orderEmailSenders",
            "browserDomains",
            "statementLabels",
            "orderUrlTemplate",
            "identifierIssuer",
            "agentHints",
          ],
        },
        {
          kind: "facts",
          id: "coverage",
          title: "Purchase records",
          fold: "folded",
          fields: [
            "expenseCount",
            "principalLineCount",
            "unknownCategoryLineCount",
            "missingItemizationCount",
            "documentedPurchaseCount",
            "mailSearch",
          ],
        },
        {
          kind: "facts",
          id: "brand",
          title: "As a brand",
          fold: "folded",
          fields: [
            "brandedProductCount",
            "purchasedBrandProductCount",
            "brandCategoryCount",
            "brandSpend",
          ],
        },
        // Everything else opens in its own tab.
        {
          kind: "relation",
          id: "purchased-products",
          title: "Purchased products",
          relation: "products",
          filter: { descriptor: "related:product.vendors" },
          tab: "always",
        },
        {
          kind: "relation",
          id: "expenses",
          title: "Expenses",
          relation: "expenses",
          filter: { descriptor: "purchaseId" },
          // `purchaseId` filters by vendor (`backReferenceColumn` is null); omit `purchaseId` on the Vendor page.
          columns: [
            "date",
            "cost",
            "productId",
            "spendingCategoryId",
            "projectId",
          ],
          tab: "always",
        },
        {
          kind: "relation",
          id: "transactions",
          title: "Financial transactions",
          relation: "transactions",
          filter: { descriptor: "vendorId" },
          tab: "always",
        },
        {
          kind: "relation",
          id: "vendor-accounts",
          title: "Vendor accounts",
          relation: "vendor-accounts",
          filter: { descriptor: "vendorId" },
          tab: "always",
        },
        {
          kind: "relation",
          id: "accounts",
          title: "Accounts",
          relation: "accounts",
          filter: { descriptor: "providerVendorId" },
          tab: "always",
        },
        {
          kind: "relation",
          id: "projects",
          title: "Projects",
          relation: "projects",
          filter: { descriptor: "vendorId" },
          tab: "always",
        },
        {
          kind: "relation",
          id: "shipments",
          title: "Shipments",
          relation: "shipments",
          filter: { descriptor: "carrierId" },
          tab: "always",
        },
        {
          kind: "relation",
          id: "shop-orders",
          title: "Shop orders",
          relation: "shop-orders",
          filter: { descriptor: "vendorId" },
          tab: "always",
        },
        {
          kind: "relation",
          id: "runs",
          title: "Runs",
          relation: "runs",
          filter: { descriptor: "vendorId" },
          tab: "always",
        },
      ],
      sameOutput: [
        ["field:purchasedCategories", "records:purchased-categories"],
        ["relation:transactions", "records:settlement-transactions"],
        ["report:vendor.mail-search", "view:mail-search"],
      ],
      detail: {
        hero: { extraActions: ["fetchLogo", "refreshLogo"] },
        activityRelations: [
          { relation: "expenses", dateField: "date" },
          { relation: "purchases", dateField: "date" },
        ],
      },
      list: {
        embeddedColumns: [
          "spend",
          "purchaseCount",
          "latestPurchaseDate",
          "spendingProfile",
        ],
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
        readField("systemKey", z.string().nullable(), {
          column: true,
          output: false,
        }),
        {
          key: "purchasedCategories",
          reference: { entity: "productCategory", multiple: true },
          display: { list: false, referencePreviewLimit: 2 },
          validation: {
            read: z.array(rawPurchasedCategorySummary).optional(),
            publicRead: z.array(purchasedCategorySummary).optional(),
            create: null,
            update: null,
          },
        },
        readField("principalLineCount", z.number().int().optional(), {
          label: "Item lines",
          provenance: { kind: "derived", sources: [{ entity: "expense" }] },
          display: { list: false },
        }),
        readField("unknownCategoryLineCount", z.number().int().optional(), {
          label: "Lines without a category",
          provenance: {
            kind: "derived",
            sources: [{ entity: "expense" }, { entity: "product" }],
          },
          display: { list: false },
        }),
        hiddenField(
          "defaultSpendingCategoryName",
          z.string().nullable().optional(),
        ),
        hiddenField(
          "defaultSpendingCategoryEmoji",
          z.string().nullable().optional(),
        ),

        {
          key: "spendingProfile",
          explanation: {
            ruleId: "vendor.spending-profile",
            description:
              "The saved profile determines when expenses can inherit a vendor category. Predictions require review.",
            sourceDependencies: [
              { path: "spendingProfile", label: "Merchant context" },
            ],
          },
          column: {
            specialized: "enum:spendingProfile",
            defaultValue: "unspecified",
          },
          description:
            'Preview with spendingClassification.preview (action "vendor"), then apply with spendingClassification.apply and the preview fingerprint. On the web, use Spending classification.',
          control: {
            suggest: {
              basis: ["name", "website", "notes"],
              apply: "review",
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
                glyph: "unknown",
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
            listOrder: 4,
            optionRole: "category",
            optionColor: "domain-purchases",
            optionGlyph: "vendor",
          },
          validation: {
            read: vendorSpendingProfile.default("unspecified"),
            create: vendorSpendingProfile.default("unspecified"),
          },
        },
        {
          key: "defaultSpendingCategoryId",
          explanation: {
            ruleId: "vendor.default-spending-category",
            description:
              "Expenses can inherit the saved category when the merchant context allows it. Predictions require review.",
            sourceDependencies: [
              { path: "defaultSpendingCategoryId", label: "Spending category" },
            ],
          },
          column: true,
          description:
            'Preview with spendingClassification.preview (action "vendor"), then apply with spendingClassification.apply and the preview fingerprint. On the web, use Spending classification.',
          reference: { entity: "spendingCategory" },
          control: {
            suggest: {
              fillOnly: true,
              basis: ["name", "website", "notes"],
              apply: "review",
              financeReview: { context: "vendor" },
            },
          },
          display: {
            detail: false,
            columnGroup: "Purchasing",
            columnLabel: "Category",
            listHidden: true,
          },
          validation: {
            read: spendingCategoryShortcode.nullable().default(null),
            create: spendingCategoryShortcode.nullable().default(null),
          },
        },
        {
          key: "itemizationExpectation",
          column: {
            specialized: "enum:itemizationExpectation",
          },
          control: {
            suggest: {
              apply: "review",
              fillOnly: true,
              basis: ["name", "website", "notes"],
              rules: [
                `${ITEMIZATION_SUGGEST_RULE} Never overwrite explicit decisions or effective values derived from order evidence.`,
              ],
            },
            options: [...itemizationExpectationOptions],
          },
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Item lines",
            listHidden: true,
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
          validation: itemizationExpectationOverride,
        },
        {
          key: "name",
          column: true,
          control: { placeholder: "Who are you paying?" },
          display: { standard: "name" },
          validation: trimmedNameVal(),
        },
        {
          key: "website",
          searchKeyword: true,
          column: true,
          control: { renderer: "url", placeholder: "https://…" },
          display: {
            format: "external-link",
            listHidden: true,
            width: "md",
            mobile: { slot: "meta", priority: 30, interactive: true },
          },
          validation: defaultVal(z.string().nullable(), null),
        },
        {
          key: "orderUrlTemplate",
          column: true,
          control: { renderer: "url" },
          display: { list: false },
          validation: {
            read: orderUrlTemplateSchema,
            create: orderUrlTemplateSchema.default(null),
            update: orderUrlTemplateSchema.optional(),
          },
        },
        {
          key: "notes",
          column: true,
          control: { kind: "textarea" },
          display: { listHidden: true, width: "xl" },
          validation: defaultVal(z.string().nullable(), null),
        },
        {
          key: "kind",
          column: { specialized: "enum:kind", defaultValue: "business" },
          description:
            'Whether this Vendor is a business or a person. "business" is a company or merchant; "individual" is a person paid commercially, such as a landlord or contractor, for whom business logos and websites do not apply.',
          control: {
            initial: { value: "business" },
            options: [
              {
                value: "business",
                quiet: true,
                label: "Business",
                description: "A company or merchant",
                glyph: "vendor",
              },
              {
                value: "individual",
                label: "Individual",
                description:
                  "A person paid commercially, such as a landlord or contractor",
                color: "neutral-status",
                glyph: "person",
              },
            ],
          },
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Kind",
            listHidden: true,
            width: "sm",
            optionRole: "category",
            optionColor: "neutral-status",
          },
          validation: defaultVal(vendorKind, "business"),
        },
        {
          key: "orderEvidence",
          column: true,
          control: {
            options: [
              {
                value: "online_account",
                label: "Online account",
                glyph: "web",
              },
              {
                value: "receipt_only",
                label: "Receipt only",
                glyph: "receipt",
              },
              {
                value: "not_expected",
                label: "Not expected",
                color: "neutral-status",
                glyph: "excluded",
              },
            ],
          },
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Evidence",
            listHidden: true,
            optionRole: "category",
            optionColor: "domain-purchases",
          },
          validation: defaultVal(vendorOrderEvidence.nullable(), null),
        },
        readField("statementLabels", z.array(z.string()), {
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
          display: { columnGroup: "Purchasing", listHidden: true },
        }),
        readField("identifierIssuer", z.string().nullable(), {
          provenance: "Issuer flag on the Vendor's identifier sources",
          description:
            "The identifier source that issues this Vendor's Product identifiers; null when none is flagged. Product externalIds for this Vendor go under this source: a new identifier under another source the Vendor owns is refused.",
          display: { list: false },
        }),
        {
          key: "aliases",
          column: {
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
          },
          collection: { key: "value" },
          description:
            "Other names this Vendor trades under. Import finds the Vendor by its name or any alias; Sender proof and Vendor merges add them.",
          control: true,
          display: { list: false },
          validation: {
            read: z.array(z.string()),
            create: aliasList.default([]),
            update: aliasList.optional(),
          },
        },
        {
          key: "orderEmailSenders",
          column: {
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
          },
          description:
            "Verified exact addresses that identify this seller and define its mailbox searches. Shared domains do not establish identity; known generic addresses belong to mailbox discovery. Conflicting accepted receipt evidence suspends the mapping.",
          collection: { key: "value" },
          control: true,
          display: { list: false },
          validation: {
            read: vendorEmailSenderList,
            create: vendorEmailSenderAssignments.default([]),
            update: vendorEmailSenderAssignments.optional(),
          },
        },
        {
          key: "browserDomains",
          column: {
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
          },
          collection: { key: "value" },
          control: true,
          display: { list: false },
          validation: defaultVal(vendorDomainList, []),
        },
        {
          key: "agentHints",
          column: {
            defaultValue:
              '\'{"ordersListUrl":null,"pagination":null,"orderLinkPattern":null,"notes":[]}\'::jsonb',
            specialized: "json:agentHints",
          },
          control: {
            kind: "specialized",
            renderer: "structured-field",
          },
          display: { list: false, detailLabelPath: "agentHintsLabel" },
          validation: defaultVal(vendorAgentHints, {
            ordersListUrl: null,
            pagination: null,
            orderLinkPattern: null,
            trackingUrlTemplate: null,
            notes: [],
          }),
        },
        {
          key: "returnWindowDays",
          column: true,
          control: {
            placeholder: "Days",
          },
          display: { list: false },
          validation: defaultVal(
            z.number().int().nonnegative().nullable(),
            null,
          ),
        },
        idField(vendorShortcode),
        readField("role", z.enum(["seller", "brand", "both", "unused"]), {
          display: {
            columnLabel: "Role",
            listOrder: 5,
            width: "sm",
            optionRole: "category",
            optionColor: "neutral-status",
            valueOptions: [
              {
                value: "seller",
                label: "Seller",
                color: "category-1",
                glyph: "vendor",
              },
              {
                value: "brand",
                label: "Brand",
                color: "category-2",
                glyph: "productCategory",
              },
              {
                value: "both",
                label: "Both",
                color: "category-3",
                glyph: "partial",
              },
              {
                value: "unused",
                label: "Unused",
                color: "neutral-status",
                glyph: "excluded",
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
        }),
        readField("brandCategoryCount", z.number().int().nonnegative(), {
          label: "Product categories",
          display: {
            columnGroup: "Brand / catalog",
            columnLabel: "Categories",
            listHidden: true,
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
        }),
        readField(
          "purchasedBrandProductCount",
          z.number().int().nonnegative(),
          {
            label: "Products bought",
            display: {
              columnGroup: "Brand / catalog",
              columnLabel: "Purchased",
              listHidden: true,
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
          },
        ),
        readField("brandSpend", money, {
          label: "Spend on this brand",
          display: {
            columnGroup: "Brand / catalog",
            columnLabel: "Brand spend",
            listHidden: true,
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
              "Sum of live Expense.cost linked to live products carrying this brand through live purchases, across all sellers, including refunds. Planned lines are left out. Expenses without a linked product cannot be attributed to a brand. This can overlap seller spend and is not additive with it.",
            readPath: "brandSpend",
          },
        }),
        readField("expenseCount", z.number().int().nonnegative(), {
          label: "Expense lines",
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Expense lines",
            listHidden: true,
            width: "sm",
          },
          provenance: { kind: "derived", sources: [{ entity: "expense" }] },
          explanation: {
            ruleId: "vendor.expenseCount",
            description:
              "Number of live expense lines belonging to this seller through live purchases, including refunds.",
            readPath: "expenseCount",
          },
        }),
        readField("firstPurchaseDate", plainDate.nullable(), {
          display: {
            columnGroup: "Purchasing",
            columnLabel: "First purchase",
            listHidden: true,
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
        }),
        readField("documentedPurchaseCount", z.number().int().nonnegative(), {
          label: "Purchases with a document",
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Documented",
            listHidden: true,
            width: "sm",
          },
          provenance: { kind: "derived", sources: [{ entity: "purchase" }] },
          explanation: {
            ruleId: "vendor.documentedPurchaseCount",
            description:
              "Number of live purchases from this seller with a retained primary receipt or invoice. Documents are optional: absent documents are not a coverage gap.",
            readPath: "documentedPurchaseCount",
          },
        }),
        readField("missingItemizationCount", z.number().int().nonnegative(), {
          label: "Purchases missing items",
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Missing items",
            listHidden: true,
            width: "sm",
          },
          provenance: { kind: "derived", sources: [{ entity: "purchase" }] },
          explanation: {
            ruleId: "vendor.missingItemizationCount",
            description:
              "Number of live purchases from this seller whose existing itemization coverage is missing: itemization is required but not present. Unclassified and not-expected policies are excluded; zero does not imply all purchases were assessed.",
            readPath: "missingItemizationCount",
          },
        }),
        readField("brandedProductCount", z.number().int().nonnegative(), {
          label: "Products of this brand",
          display: {
            columnGroup: "Brand / catalog",
            columnLabel: "Products",
            listHidden: true,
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
        }),
        readField("purchaseCount", z.number().int().min(0), {
          display: {
            columnGroup: "Purchasing",
            listOrder: 2,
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
        }),
        readField("spend", money, {
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Seller spend",
            columnBar: true,
            listOrder: 1,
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
              "Vendor spend is the sum of cost across live expenses whose purchase belongs to this vendor, including refunds. Planned lines are left out.",
            readPath: "spend",
            sourceDependencies: [
              { path: "purchaseCount", label: "Live purchase count" },
            ],
          },
        }),
        readField("latestPurchaseDate", plainDate.nullable(), {
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Last purchase",
            listOrder: 3,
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
        }),
        readField("mailSearch", mailSearchState.nullable(), {
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Mail search",
            listHidden: true,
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
          provenance: "Mail discovery search coverage",
          explanation: {
            ruleId: "vendor.mail-search",
            description:
              "Mail search aggregates this vendor's sender and website searches across every connected mailbox: done when each current search has finished in every mailbox, in progress once any has a finished page, not started otherwise, and blank for a vendor with no verified sender or website.",
            readPath: "mailSearch",
          },
        }),
        hiddenField("logo", imageOut.nullable()),
        timestampField("createdAt"),
        timestampField("updatedAt"),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
        {
          output: false,
          key: "orderEmailSenderPolicies",
          column: { defaultValue: "'{}'::jsonb" },
          kind: "json",
        },
        // Server-composed text for the structured detail field above (`display.detailLabelPath`).
        labelField("agentHintsLabel", "Vendor agent hints"),
      ],

      derived: {
        role: { type: "enum", options: ["seller", "brand", "both", "unused"] },
        // Incurred lines only, as a Purchase's own total counts them.
        spend: { rollup: "sum", via: "expenses.cost", unset: ["future"] },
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
      stored: {
        readSnapshot: {
          compute: "vendor.readSnapshot",
          publishes: "ownTable",
          rebuildPhase: "facts",
          inputs: [
            {
              table: "Vendor",
              match: { id: "id" },
              columns: [
                "website",
                "orderEmailSenders",
                "orderEmailSenderPolicies",
                "itemizationExpectation",
                "orderEvidence",
                "deletedAt",
              ],
            },
            {
              table: "Purchase",
              match: { vendorId: "id" },
              columns: [
                "vendorId",
                "date",
                "itemizationExpectation",
                "deletedAt",
              ],
            },
            {
              table: "Product",
              match: { brandId: "id" },
              columns: ["brandId", "categoryId", "deletedAt"],
            },
            {
              table: "Expense",
              match: { productId: "id" },
              columns: [
                "productId",
                "purchaseId",
                "costMinor",
                "future",
                "deletedAt",
              ],
              path: [{ table: "Product", from: "id", to: "brandId" }],
            },
            {
              table: "EntityAttachment",
              match: { entityId: "id" },
              where: { entityKind: "purchase" },
              columns: ["documentKind", "deletedAt"],
              path: [{ table: "Purchase", from: "id", to: "vendorId" }],
            },
            {
              table: "EntityLink",
              match: { fromEntityId: "id" },
              where: { kind: "purchaseProduct" },
              columns: ["deletedAt"],
              path: [{ table: "Purchase", from: "id", to: "vendorId" }],
            },
            {
              table: "SourceOrderObservation",
              match: { purchaseId: "id" },
              columns: ["purchaseId", "sourceKind"],
              path: [{ table: "Purchase", from: "id", to: "vendorId" }],
            },
            {
              table: "EmailPurchaseLink",
              match: { purchaseId: "id" },
              columns: ["purchaseId", "kind", "ownerEligible"],
              path: [{ table: "Purchase", from: "id", to: "vendorId" }],
            },
            {
              table: "ProductCategory",
              match: { id: "id" },
              columns: ["deletedAt"],
              path: [{ table: "Product", from: "categoryId", to: "brandId" }],
            },
          ],
        },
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
          "kind",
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
          capture: ["name", "kind", "website", "notes"],
          // The spending-classification panel owns spendingProfile and
          // defaultSpendingCategoryId: a change on a Vendor with spending must
          // be previewed and applied there.
          full: [
            "itemizationExpectation",
            "name",
            "kind",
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
        // Partial index for live Vendors with aliases so vendorMerchants scans
        // only aliased Vendors instead of every live Vendor.
        {
          name: "Vendor_aliases_live_idx",
          on: ["id"],
          where: "{deletedAt} IS NULL AND cardinality({aliases}) > 0",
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
        { column: "kind" },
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
      schema: { module: "@cubby/schemas/vendor", export: "vendorFilterFields" },
      descriptors: [
        {
          columnId: "spendingProfile",
          deriveSchema: true,
        },
        {
          columnId: "itemizationExpectation",
          deriveSchema: true,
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
          derived: true,
          placeholder: "Filter role...",
          deriveSchema: true,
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
          deriveSchema: true,
          derived: true,
          wire: {
            kind: "range",
            from: "firstPurchaseDateFrom",
            to: "firstPurchaseDateTo",
            presence: "firstPurchaseDatePresenceFilter",
          },
          options: presenceOptions("Has purchase"),
        },
        {
          columnId: "mailSearch",
          placeholder: "Filter mail search...",
          deriveSchema: true,
        },
        {
          columnId: "kind",
          deriveSchema: true,
          schemaRef: {
            module: "@cubby/schemas/vendor-import-fields",
            export: "vendorKind",
          },
          options: [
            { value: "business", label: "Business" },
            { value: "individual", label: "Individual" },
          ],
        },
        {
          columnId: "orderEvidence",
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
          options: presenceOptions("Has logo"),
        },
        ...relatedFilterTriplet({
          columnId: "related:vendor.expenses",
          field: "expenseSearch",
          urlKey: "related-expense",
          entity: "expense",
          label: "related recent expenses",
          idColumnId: "expenseId",
          presenceColumnId: "expensePresenceFilter",
        }),
        ...relatedFilterTriplet({
          columnId: "related:vendor.purchases",
          field: "purchaseSearch",
          urlKey: "related-purchase",
          entity: "purchase",
          label: "related purchases",
          idColumnId: "purchaseId",
          presenceColumnId: "purchasePresenceFilter",
        }),
        {
          columnId: "related:vendor.products",
          field: "productSearch",
          urlKey: "related-product",
          kind: "text",
          placeholder: "Search related products...",
        },
        ...relatedFilterTriplet({
          columnId: "related:vendor.brandedProducts",
          field: "brandedProductSearch",
          urlKey: "related-branded-product",
          entity: "product",
          label: "branded products",
          idColumnId: "brandedProductId",
          presenceColumnId: "brandedProductPresenceFilter",
          idPlaceholder: "Filter by branded product...",
        }),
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
        ...relatedFilterTriplet({
          columnId: "related:vendor.projects",
          field: "projectSearch",
          urlKey: "related-project",
          entity: "project",
          label: "related projects",
          idColumnId: "projectId",
          presenceColumnId: "projectPresenceFilter",
        }),
        ...relatedFilterTriplet({
          columnId: "related:vendor.transactions",
          field: "financialTransactionSearch",
          urlKey: "related-financialTransaction",
          entity: "financialTransaction",
          label: "related financial transactions",
          idColumnId: "financialTransactionId",
          presenceColumnId: "financialTransactionPresenceFilter",
        }),
      ],
    },

    search: {
      mode: "semantic",
      inputs: [
        ...imageDescriptionInputs("vendor"),
        // Hits show the seller's Purchase count and spend.
        {
          table: "Purchase",
          match: { vendorId: "id" },
          columns: ["vendorId", "deletedAt"],
        },
        {
          table: "Expense",
          match: { purchaseId: "id" },
          columns: ["purchaseId", "costMinor", "future", "deletedAt"],
          path: [{ table: "Purchase", from: "id", to: "vendorId" }],
        },
      ],
    },
    capabilities: {
      suggestions: [],
      images: {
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
      resolve: { match: ["name", "aliases"], createMissing: false },
      merge: true,
      // Web merges through `vendor.merge`, not the generic kernel dialog.
      mergeFlow: "specialized",
      mergeUndo: true,
      dataQuality: {
        displayImage: false,
        inputs: [
          {
            table: "Purchase",
            match: { vendorId: "id" },
            columns: ["deletedAt"],
          },
          {
            table: "Product",
            match: { brandId: "id" },
            columns: ["brandId", "deletedAt"],
          },
        ],

        checks: [
          {
            id: "vendor_order_evidence",
            satisfiedLabel: "Order evidence classified",
            placement: { field: "orderEvidence" },
            facet: "identity",
            tier: "essential",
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
            tier: "polish",
            label: "Logo",
            message: "No logo is recorded for this vendor.",
            coverage: "vendors",
          },
          {
            id: "vendor_website",
            satisfiedLabel: "Website recorded",
            placement: { field: "website" },
            facet: "identity",
            tier: "polish",
            label: "Website",
            message: "No website is recorded for this vendor.",
          },
          {
            id: "vendor_capture_routing",
            satisfiedLabel: "Capture routing configured",
            placement: { field: "browserDomains" },
            facet: "identity",
            tier: "polish",
            label: "Capture routing",
            message:
              "Online vendor has no browser domains or verified order email senders configured.",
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
        reports: true,
        repository: "~/domains/vendor/server/repo/vendor.repository",
      },
    },
  },
  (r) => [
    r
      .path("product", "many", [
        { edge: "Product.brandId", direction: "incoming" },
      ])
      .named("branded-products", "Branded products", {
        view: {
          key: "brandedProducts",
          columnGroup: "Brand / catalog",
          filterPrefix: "brandedProduct",
        },
      }),
    // Its Purchases' Emails plus its sender-proof mail (ADR 0011).
    r
      .derived("email", "many", "vendorId", [
        "ImportSourceOrder",
        "Decision",
        "OrderMailEvent",
      ])
      .named("emails", "Emails", {
        sources: [
          r
            .query("vendorEmails", "many")
            .source("accepted", "Accepted or sender-proof Emails"),
        ],
      }),
    r
      .path("image", "one", [
        { edge: "EntityAttachment.entityId", direction: "incoming" },
        { edge: "EntityAttachment.imageId", direction: "outgoing" },
      ])
      .named("logo", "Logo image"),
    r
      .path("expense", "many", [
        { edge: "Purchase.vendorId", direction: "incoming" },
        { edge: "Expense.purchaseId", direction: "incoming" },
      ])
      .named("expenses", "Recent expenses", {
        view: {
          columnGroup: "Purchasing",
          order: "newest",
        },
      }),
    r
      .path("purchase", "many", [
        { edge: "Purchase.vendorId", direction: "incoming" },
      ])
      .named("purchases", "Purchases", {
        view: { columnGroup: "Purchasing", order: "newest" },
      }),
    r
      .path("product", "many", [
        { edge: "Purchase.vendorId", direction: "incoming" },
        { edge: "Expense.purchaseId", direction: "incoming" },
        { edge: "Expense.productId", direction: "outgoing" },
      ])
      .named("products", "Products", {
        view: { columnGroup: "Purchasing", inverseKey: "product.vendors" },
      }),
    r
      .path("project", "many", [
        { edge: "Purchase.vendorId", direction: "incoming" },
        { edge: "Expense.purchaseId", direction: "incoming" },
        { edge: "Expense.projectId", direction: "outgoing" },
      ])
      .named("projects", "Projects", {
        view: { columnGroup: "Purchasing", inverseKey: "project.vendors" },
      }),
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
    r
      .path("financialTransaction", "many", [
        {
          edge: "FinancialTransaction.merchantVendorId",
          direction: "incoming",
        },
      ])
      .named("merchant-transactions", "Transactions without a purchase", {
        view: { columnGroup: "Purchasing", order: "newest" },
      }),
  ],
);
