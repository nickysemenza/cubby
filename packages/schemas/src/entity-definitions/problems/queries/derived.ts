import { PROBLEM_CLASS } from "@cubby/schemas/problems";

import {
  defineProblem,
  type ProblemQuery,
} from "@cubby/schemas/entity-definitions/problems/problem-query";

/**
 * Diagnostics whose result grain is not an entity-list row.
 *
 * The diagnostic key is the adapter seam: SQL, graph traversal, and provider
 * work stay with their existing detector. This file declares only the public
 * assembly and continuation contract.
 */
export const derivedProblemQueries = [
  defineProblem({
    key: "duplicateProductIdentities",
    problemClass: PROBLEM_CLASS.duplicateProductIdentities,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "Each result is a brand and model group, not one product.",
    },
    freshness: { kind: "live" },
    title: "Duplicate product identities",
    description:
      "Live, non-miscellaneous Products with a known brand and a nonblank model that share both values.",
    emptyMessage: "No Products in this check share a brand and model.",
    source: {
      kind: "derived",
      diagnostic: "duplicate-product-identities",
      grain: "group",
      inputs: [{ entity: "product", filters: [] }],
      operations: [
        { label: "Group by brand and model" },
        { label: "Keep groups of 2+ products" },
      ],
    },
  }),
  defineProblem({
    key: "orphanedProducts",
    quality: { rowChecks: [{ entity: "product", check: "product_orphaned" }] },
    problemClass: PROBLEM_CLASS.orphanedProducts,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "The diagnostic evaluates the product relationship graph.",
    },
    freshness: { kind: "live" },
    title: "Orphaned products",
    description:
      "Products that aren't stocked anywhere, aren't on a purchase, and aren't used by a recipe or project — nothing in the house refers to them any more.",
    emptyMessage: "Every product is stocked, bought, or used by something.",
    source: {
      kind: "derived",
      diagnostic: "orphaned-products",
      grain: "edge",
      inputs: [{ entity: "product", filters: [] }],
      operations: [
        { label: "Load live product ownership edges" },
        { label: "Keep products with no retaining role" },
      ],
    },
  }),
  defineProblem({
    key: "unconnectedEntities",
    problemClass: PROBLEM_CLASS.unconnectedEntities,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason:
        "Each result is a record of a checked kind, not a single entity type's grid.",
    },
    freshness: { kind: "live" },
    title: "Unconnected records",
    description:
      "Locations, vendors, ingredients, cookbooks, plants, and images with no physical connection to anything else in the house.",
    emptyMessage: "Every checked record connects to something.",
    source: {
      kind: "derived",
      diagnostic: "unconnected-entities",
      grain: "polymorphic",
      operations: [
        { label: "Load the live one-hop physical edge source" },
        {
          label: "Keep checked-kind records with no incoming or outgoing edge",
        },
      ],
    },
  }),
  defineProblem({
    key: "toolsUsedOutsideOwnership",
    problemClass: PROBLEM_CLASS.toolsUsedOutsideOwnership,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "Each result compares a polymorphic use edge to ownership.",
    },
    freshness: { kind: "live" },
    title: "Tools used outside ownership",
    description:
      "Tool-use edges that fall outside their product's ownership history.",
    emptyMessage: "Every tool use is within ownership.",
    source: {
      kind: "derived",
      diagnostic: "tools-used-outside-ownership",
      grain: "edge",
      inputs: [
        { entity: "product", filters: [] },
        { entity: "project", filters: [] },
      ],
      operations: [
        { label: "Join tool-use edges to ownership windows" },
        { label: "Keep uses outside the owning interval" },
      ],
    },
  }),
  defineProblem({
    key: "weightSoldProducts",
    problemClass: PROBLEM_CLASS.weightSoldProducts,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "A result aggregates a product's whole priced expense history.",
    },
    freshness: { kind: "live" },
    title: "Products priced by weight with no weight mapping",
    description:
      "Bought by the pound but recorded as a count, so the per-each price is an average of items that each weighed something different. Recipes measured in grams read no price at all through these.",
    emptyMessage: "Every weight-sold product has a weight-to-money mapping.",
    source: {
      kind: "derived",
      diagnostic: "weight-sold-products",
      grain: "edge",
      inputs: [{ entity: "product", filters: [] }],
      operations: [
        { label: "Group priced principal expense lines by product" },
        { label: "Keep a 2x or wider spread in unit cost" },
        { label: "Keep those whose prices rarely repeat" },
        { label: "Exclude products that already have a unit mapping" },
      ],
    },
  }),

  defineProblem({
    key: "duplicateVendors",
    problemClass: PROBLEM_CLASS.duplicateVendors,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "Each result is a vendor-name cluster.",
    },
    freshness: { kind: "live" },
    title: "Duplicate vendors",
    description:
      "Two or more vendor records for what looks like one business, so its purchases and spend are split between them. Review public vendor identity; verify source/account ownership and overlapping money before merging.",
    emptyMessage: "Each vendor has one record.",
    source: {
      kind: "derived",
      diagnostic: "duplicate-vendors",
      grain: "group",
      inputs: [{ entity: "vendor", filters: [] }],
      operations: [
        { label: "Normalize vendor names" },
        { label: "Group equal values" },
        { label: "Keep groups of 2+ vendors" },
      ],
    },
  }),
  defineProblem({
    key: "referentialLivenessViolations",
    problemClass: PROBLEM_CLASS.referentialLivenessViolations,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "Each result is an incoming relationship edge.",
    },
    freshness: { kind: "live" },
    title: "Referential liveness violations",
    description:
      "A record still points at something that has been deleted. Whatever reads that link now sees nothing, silently.",
    emptyMessage: "Nothing points at a deleted record.",
    source: {
      kind: "derived",
      diagnostic: "referential-liveness-violations",
      grain: "edge",
      operations: [
        { label: "Enumerate every audited incoming edge" },
        { label: "Keep live sources with removed targets" },
      ],
    },
  }),
  defineProblem({
    key: "dependencyCycles",
    problemClass: PROBLEM_CLASS.dependencyCycles,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "Each result is a cycle in a dependency graph.",
    },
    freshness: { kind: "live" },
    title: "Dependency cycles",
    description:
      "Project or task blocked-by links, or product components, form a cycle, so no member can be first.",
    emptyMessage:
      "Project and task dependencies and product components are acyclic.",
    source: {
      kind: "derived",
      diagnostic: "dependency-cycles",
      grain: "group",
      operations: [
        { label: "Load every graph declared acyclic" },
        { label: "Find cyclic strongly-connected components" },
      ],
    },
  }),
  defineProblem({
    key: "duplicateSettledMoney",
    problemClass: PROBLEM_CLASS.duplicateSettledMoney,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason:
        "Each result is an over-allocated or double-booked bank settlement.",
    },
    freshness: { kind: "live" },
    title: "Duplicate settled money",
    description:
      "Bank transactions whose allocations exceed their amount or provider identities booked onto multiple live transactions.",
    emptyMessage: "No duplicate or over-allocated bank settlements found.",
    source: {
      kind: "derived",
      diagnostic: "duplicate-settled-money",
      grain: "group",
      operations: [
        { label: "Sum live allocations per bank transaction" },
        { label: "Group live bookings by provider identity" },
      ],
    },
  }),
  defineProblem({
    key: "duplicateIssuerOrderIds",
    problemClass: PROBLEM_CLASS.duplicateIssuerOrderIds,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason:
        "Each result is a group of Purchases sharing one issuer order ID.",
    },
    freshness: { kind: "live" },
    title: "Duplicate issuer order IDs",
    description:
      "Live Purchases under the same Vendor sharing a normalized order ID regardless of date or stated total.",
    emptyMessage: "No duplicate issuer-scoped order IDs found.",
    source: {
      kind: "derived",
      diagnostic: "duplicate-issuer-order-ids",
      grain: "group",
      operations: [
        { label: "Normalize non-empty Purchase order IDs per Vendor" },
        { label: "Exclude pairs with explicit distinct decisions" },
      ],
    },
  }),
  defineProblem({
    key: "unsettledOrdersWithBankDuplicates",
    problemClass: PROBLEM_CLASS.unsettledOrdersWithBankDuplicates,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason:
        "Each result groups candidate bank-booked lump Purchases (including multi-lump subsets and competing alternatives) for one unsettled or partially settled order Purchase.",
    },
    freshness: { kind: "live" },
    title: "Unsettled orders with nearby bank duplicates",
    description:
      "Unsettled or partially settled itemized order Purchases with grouped bank-booked lump candidates (signed USD deltas, multi-lump subsets, compact-name or cross-Vendor charges, and delayed postings).",
    emptyMessage:
      "No unsettled or partially settled order Purchases with nearby bank-booked duplicate candidates found.",
    source: {
      kind: "derived",
      diagnostic: "unsettled-orders-with-bank-duplicates",
      grain: "group",
      operations: [
        {
          label:
            "Find unsettled or partially settled itemized accepted-order Purchases with remaining capacity",
        },
        {
          label:
            "Group single- and multi-lump bank duplicate candidates (same-Vendor, compact-name, cross-Vendor, delayed)",
        },
        {
          label:
            "Exclude pairs with current explicit distinct decisions and flag subset overflow as ambiguity",
        },
      ],
    },
  }),
  defineProblem({
    key: "shipmentFulfillmentAnomalies",
    problemClass: PROBLEM_CLASS.shipmentFulfillmentAnomalies,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason:
        "Each result is a shipment, ShopOrder, or delivery-email link anomaly.",
    },
    freshness: { kind: "live" },
    title: "Shipment and order fulfillment anomalies",
    description:
      "Open shipments with linked delivery emails, phantom untracked shipments beside tracked packages, duplicate tracking numbers, and unlinked Shop orders matching a live Purchase.",
    emptyMessage: "No shipment or order fulfillment anomalies found.",
    source: {
      kind: "derived",
      diagnostic: "shipment-fulfillment-anomalies",
      grain: "group",
      operations: [
        { label: "Check open shipments on Purchases with delivered emails" },
        {
          label:
            "Check untracked shipments on Purchases that also hold tracked shipments",
        },
        { label: "Check duplicate tracking numbers across live Shipments" },
        {
          label:
            "Check unlinked ShopOrders sharing a Vendor and tracking or date/total with a live Purchase",
        },
      ],
    },
  }),
  defineProblem({
    key: "cancellationConservationViolations",
    problemClass: PROBLEM_CLASS.cancellationConservationViolations,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason:
        "Each result is a cancellation cent or quantity conservation mismatch.",
    },
    freshness: { kind: "live" },
    title: "Cancellation conservation violations",
    description:
      "Unlinked negative cancellation offsets leaving positive product spend, or cancelled Purchases with non-zero net cents or product quantity.",
    emptyMessage: "Cancelled orders conserve net cents and product quantities.",
    source: {
      kind: "derived",
      diagnostic: "cancellation-conservation-violations",
      grain: "group",
      operations: [
        { label: "Find unlinked cancellation offsets beside product lines" },
        {
          label: "Check cancelled Purchases for non-zero net cents or quantity",
        },
      ],
    },
  }),
  defineProblem({
    key: "conflictingOrderLineDecisions",
    problemClass: PROBLEM_CLASS.conflictingOrderLineDecisions,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason:
        "Results group assignment conflicts by Expense and missing share targets by Purchase.",
    },
    freshness: { kind: "live" },
    title: "Conflicting order line decisions",
    description:
      "Review simultaneous order line assignments and clears, and shares that reference missing Expenses.",
    emptyMessage: "No conflicting links or missing share targets found.",
    source: {
      kind: "derived",
      diagnostic: "conflicting-order-line-decisions",
      grain: "group",
      operations: [
        {
          label:
            "Check assignments against simultaneous clears and verify that reviewed share targets exist",
        },
      ],
    },
  }),
  defineProblem({
    key: "unappliedOrderCancellation",
    problemClass: PROBLEM_CLASS.unappliedOrderCancellation,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason:
        "Each result is an active Purchase sitting beside current whole-order cancellation evidence.",
    },
    freshness: { kind: "live" },
    title: "Unapplied order cancellations",
    description:
      "Active Purchases sitting next to current whole-order cancellation evidence that was held or not yet applied.",
    emptyMessage:
      "No active Purchases have unapplied whole-order cancellations.",
    source: {
      kind: "derived",
      diagnostic: "unapplied-order-cancellation",
      grain: "group",
      operations: [
        {
          label:
            "Find active Purchases linked to or matching current whole-order cancellation observations",
        },
        {
          label:
            "Find active Purchases linked to current cancellation Emails not dismissed or resolved",
        },
      ],
    },
  }),
  defineProblem({
    key: "cookbookSourceCoverageGaps",
    problemClass: PROBLEM_CLASS.cookbookSourceCoverageGaps,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason:
        "Each result summarizes one Cookbook's source-recipe ID coverage.",
    },
    freshness: { kind: "live" },
    title: "Cookbook source-recipe ID coverage",
    description:
      "Cookbooks whose linked recipes are missing persisted source recipe IDs, repeat a source ID, point at an orphaned ID, or leave extraction entries uncovered.",
    emptyMessage: "All modern Cookbooks have clean source-recipe ID coverage.",
    source: {
      kind: "derived",
      diagnostic: "cookbook-source-coverage-gaps",
      grain: "group",
      operations: [
        {
          label: "Compare persisted Recipe source IDs to stored cookbook tree",
        },
        { label: "Report missing, duplicate, orphaned, or uncovered IDs" },
      ],
    },
  }),
  defineProblem({
    key: "productsWithBetterUpcData",
    problemClass: PROBLEM_CLASS.productsWithBetterUpcData,
    executionLane: "upc",
    continuation: {
      kind: "none",
      reason:
        "External UPC matches are advisory proposals, not product rows, and the count snapshot skips this lane.",
    },
    freshness: { kind: "external", provider: "UPC provider cache" },
    title: "Products with better UPC data",
    description:
      "Cached external UPC proposals that improve a product's current identifiers. Loaded on the Problems page only; the navbar count never calls the provider.",
    emptyMessage: "No better UPC proposals are available.",
    source: {
      kind: "derived",
      diagnostic: "products-with-better-upc-data",
      grain: "proposal",
      inputs: [{ entity: "product", filters: [] }],
      operations: [
        { label: "Read cached UPC enrichment proposals" },
        { label: "Rank improvements over current identifiers" },
      ],
    },
  }),
  defineProblem({
    key: "productIdentifiersOutsideIssuer",
    problemClass: PROBLEM_CLASS.productIdentifiersOutsideIssuer,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "Each result is one Vendor source holding Product identifiers.",
    },
    freshness: { kind: "live" },
    title: "Product identifiers outside the issuer",
    description:
      "A Vendor's Product identifiers stored under a source that is not its issuer, so exact matching and import duplicate checks cannot see them.",
    emptyMessage: "Every Vendor's Product identifiers sit under its issuer.",
    source: {
      kind: "derived",
      diagnostic: "product-identifiers-outside-issuer",
      grain: "group",
      inputs: [{ entity: "vendor", filters: [] }],
      operations: [
        { label: "Join Product identifiers to owned sources" },
        { label: "Group identifiers outside each Vendor's issuer" },
      ],
    },
  }),
  defineProblem({
    key: "productsWithInvalidBarcodes",
    problemClass: PROBLEM_CLASS.productsWithInvalidBarcodes,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "Each result is one stored barcode on a Product.",
    },
    freshness: { kind: "live" },
    title: "Invalid stored barcodes",
    description:
      "Product barcodes recorded before the check-digit rule that fail it. Correct each from label or retailer evidence; never recompute the check digit.",
    emptyMessage: "Every stored Product barcode passes its check digit.",
    source: {
      kind: "derived",
      diagnostic: "products-with-invalid-barcodes",
      grain: "edge",
      inputs: [{ entity: "product", filters: [] }],
      operations: [
        { label: "Load live Product barcode identifiers" },
        { label: "Keep values failing the GS1 check digit" },
      ],
    },
  }),
  defineProblem({
    key: "invalidFinancialJson",
    problemClass: PROBLEM_CLASS.invalidFinancialJson,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "Results may be financial accounts or transactions.",
    },
    freshness: { kind: "live" },
    title: "Invalid financial JSON",
    description:
      "Stored bank identity or reference data that can no longer be read, so imports and settlement matching skip these records.",
    emptyMessage: "All financial provider data is valid.",
    source: {
      kind: "derived",
      diagnostic: "invalid-financial-json",
      grain: "polymorphic",
      operations: [
        { label: "Validate financial account and transaction JSON fields" },
        { label: "Keep invalid values with their structured reason" },
      ],
    },
  }),
  defineProblem({
    key: "incompleteTransactionImports",
    problemClass: PROBLEM_CLASS.incompleteTransactionImports,
    executionLane: "fast",
    continuation: {
      kind: "none",
      reason: "Each result is an import aggregate, not a transaction row.",
    },
    freshness: { kind: "live" },
    title: "Statement imports needing coverage review",
    description:
      "Imports with fewer rows attached than declared. Identical rows from overlapping exports may already belong to an earlier import; compare the source file before treating the difference as missing data.",
    emptyMessage:
      "Every statement import has its declared number of rows attached.",
    source: {
      kind: "derived",
      diagnostic: "incomplete-transaction-imports",
      grain: "aggregate",
      operations: [
        { label: "Count stored rows per statement import" },
        { label: "Keep imports below their declared row count" },
      ],
    },
  }),
] as const satisfies readonly ProblemQuery[];
