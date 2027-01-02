import {
  CATALOG_HOME_MAX_COVERS,
  productCatalogHomeOutSchema,
  productCatalogInputSchema,
  productCatalogOutSchema,
} from "@cubby/schemas/catalog-table";
import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import { productShortcode } from "@cubby/schemas/identifiers";
import {
  PRODUCT_BULK_CANDIDATES_MAX_ITEMS,
  PRODUCT_VERIFY_IMAGES_MAX_ITEMS,
  productPaidPrice,
  productPaidPriceInput,
  productBulkCandidatesInput,
  productBulkCandidatesOut,
  productExternalIdCollisionInput,
  productExternalIdCollisionsOut,
  productFetchPageMarkdownInput,
  productFetchPageMarkdownOut,
  productLookupUpcOut,
  shopifyVariantLookupInput,
  shopifyVariantLookupOut,
} from "@cubby/schemas/product";
import {
  productCreateWithInventoryInput,
  productCreateWithInventoryOut,
} from "@cubby/schemas/product-capture";
import {
  PRODUCT_GROUP_MAX_IDS,
  productGroupCorrectionInput,
  productGroupInput,
  productGroupOut,
  productGroupsOut,
  productVersionsOut,
} from "@cubby/schemas/product-group";
import {
  productBackfillUpcImagesEvent,
  productWorkflowSchemas,
} from "@cubby/schemas/product-workflow";
import {
  productMergePairInput,
  productMergePreview,
} from "@cubby/schemas/recommendations";
import { upc } from "@cubby/schemas/values/upc";
import { z } from "zod";

import {
  defineContract,
  mutation,
  query,
  subscription,
} from "~/contracts/define";
import {
  catalogPreview,
  catalogProgress,
  catalogRequest,
  nutritionRepair,
  repairSelection,
  repairPreview,
} from "~/contracts/nutrition-repair";

const productWithFoodOut = productFieldEnvelopeSchemas.detail;

export const productContract = defineContract(
  "product",
  {
    nutritionCatalogPreview: query({
      exposure: "capability",
      description:
        "Scan a batch of ingredient-linked products for nutrition and serving evidence without creating Work. Pass nextBatch as after until null. Keep batchSize and after unchanged to stage the reviewed batch.",
      input: catalogRequest,
      output: catalogPreview,
      cache: {
        tags: [
          ["product"],
          ["ingredient"],
          ["meal"],
          ["recipe"],
          ["inventory"],
        ],
      },
    }),
    stageNutritionCatalog: mutation({
      exposure: "capability",
      description:
        "Queue optional Work for one reviewed, unchanged catalog page. Never apply product changes.",
      input: catalogRequest.extend({ revision: z.string().length(64) }),
      output: catalogProgress.extend({
        staged: z.number(),
        labelQuestions: z.number(),
      }),
      invalidates: ["product", "problems"],
    }),
    stageNutritionRepair: mutation({
      exposure: "capability",
      description:
        "Stage sourced missing package weights, servings or measured label nutrients for one ingredient in Work. Never applies the changes. Include each exact product and its evidence.",
      input: nutritionRepair,
      output: z.object({ staged: z.boolean() }),
      invalidates: ["product", "problems"],
    }),
    nutritionRepairPreview: query({
      exposure: "internal",
      description:
        "Review exact product changes and possible meal impact before approval.",
      input: repairSelection,
      output: repairPreview,
      cache: { tags: [["product"], ["ingredient"], ["workQueue"], ["meal"]] },
    }),
    approveNutritionRepair: mutation({
      exposure: "internal",
      description:
        "Apply the selected products of a reviewed nutrition proposal.",
      input: repairSelection.extend({
        selected: z.array(productShortcode).min(1),
        revision: z.string().length(64),
      }),
      output: z.object({ applied: z.number() }),
      invalidates: ["product", "ingredient", "meal", "recipe", "problems"],
    }),
    createWithInventory: mutation({
      note: "entity.commands creates the Product and its Inventory; image.attach_file adds the photo",
      input: productCreateWithInventoryInput,
      output: productCreateWithInventoryOut,
      invalidates: ["product", "inventory"],
    }),
    search: query({
      note: "entity_read.search on products",
      ...productWorkflowSchemas.search,
    }),
    resolveNames: query({
      note: "entity_read.resolve with entity product, which never creates",
      ...productWorkflowSchemas.resolveNames,
      cache: { tags: [] },
    }),
    summaries: query({
      note: "entity_read.get per id, or entity_read.list with an ids filter on products",
      ...productWorkflowSchemas.summaries,
    }),
    quantitySummaries: query({
      ...productWorkflowSchemas.quantitySummaries,
    }),
    inventoryEntriesByIds: query({
      note: "entity_read.get per id, or entity_read.list with an ids filter on inventory",
      ...productWorkflowSchemas.inventoryEntriesByIds,
    }),
    quickCreate: mutation({
      note: "entity.create on a product",
      ...productWorkflowSchemas.quickCreate,
      invalidates: ["product"],
    }),
    applyUpcData: mutation({
      note: "entity.update with fields read from product_enrichment_read.lookup_upc",
      ...productWorkflowSchemas.applyUpcData,
      invalidates: ["productRecipe"],
    }),
    findOrCreateByUPC: mutation({
      exposure: "capability",
      description:
        "Find or create a product by UPC barcode: the local DB, then USDA, then the UPC lookup service. This WRITES — it mints a Product when nothing matches, named by whatever the lookup returned. To only ask what a barcode names, use product_enrichment_read.lookup_upc.",
      ...productWorkflowSchemas.findOrCreateByUPC,
      invalidates: ["productLookup"],
    }),
    findOrCreateByCode: mutation({
      native: true,
      exposure: "capability",
      note: "product_enrichment.find_or_create_by_upc covers UPCs only, not ISBNs",
      description:
        "Resolve an ISBN or another declared Product code and create a Product only when no matching identity exists. Read the match result before creating a Price or adding inventory.",
      ...productWorkflowSchemas.findOrCreateByCode,
      invalidates: ["productLookup"],
    }),
    categoryDistribution: query({
      ...productWorkflowSchemas.categoryDistribution,
    }),
    kitchenEquipment: query({
      native: true,
      note: "Durable kitchen containers and cookware carrying tareGrams or usableCapacityMl",
      input: z.undefined(),
      output: z.array(
        z.object({
          id: productShortcode,
          name: z.string(),
          tareGrams: z.number().positive().nullable(),
          usableCapacityMl: z.number().positive().nullable(),
        }),
      ),
      cache: { tags: [["product"]] },
    }),
    externalIdSourceOptions: query({
      ...productWorkflowSchemas.externalIdSourceOptions,
    }),
    getByShortcodes: query({
      note: "entity_read.get per id, or entity_read.list with an ids filter on products",
      ...productWorkflowSchemas.getByShortcodes,
    }),
    /** Which field wins, and what blocks, before a two-product merge commits. */
    mergePreview: query({
      exposure: "capability",
      note: "Keeper and incoming field winners and blockers; entity_graph_read.connections reports only edge dispositions",
      description:
        "Preview Product merge winners, conflicts, and blockers for the selected keeper and incoming Product. This is read-only; review it before entity.merge.",
      input: productMergePairInput,
      output: productMergePreview,
      cache: { tags: [] },
    }),
    projectUses: query({
      exposure: "capability",
      description:
        "Every exact project on which a reusable tool or software Product is explicitly recorded as used. Tool rows include purchase/use economics; software rows include non-additive spend charged during each project's effective window.",
      ...productWorkflowSchemas.projectUses,
      cache: {
        tags: [
          ["product", "projectUses"],
          ["project", "resource"],
        ],
      },
    }),
    components: query({
      note: "Agents read components through entity_graph_read.relation",
      ...productWorkflowSchemas.components,
      cache: {
        tags: [
          ["product", "components"],
          ["product", "component"],
        ],
      },
    }),
    paidPrices: query({
      native: { method: "productPaidPrices" },
      note: "Recent dated acquisitions for product price comparisons. Each point links to its expense.",
      input: productPaidPriceInput,
      output: z.array(productPaidPrice),
      cache: { tags: [["product"], ["purchase"], ["expense"]] },
    }),
    kitComponentRows: query({
      ...productWorkflowSchemas.kitComponentRows,
      cache: {
        tags: [
          ["product", "kitComponentRows"],
          ["product", "component"],
        ],
      },
    }),
    kitMembership: query({
      ...productWorkflowSchemas.kitMembership,
      cache: {
        tags: [
          ["product", "kitMembership"],
          ["product", "component"],
        ],
      },
    }),
    discard: mutation({
      exposure: "capability",
      description:
        "Record units leaving the household as a zero-cost Expense without a trade. Optionally remove those units from inventory in the same transaction. The Product record stays available for its history.",
      destructive: true,
      command: {
        label: "Discard units",
        confirmation: null,
        affectedEntities: ["product", "inventory", "expense"],
        resultFields: [{ label: "Stored quantity", path: "storedQuantity" }],
      },
      ...productWorkflowSchemas.discard,
      invalidates: ["expense"],
    }),
    /** The proposed amount and warnings for stocking one product, before the write. */
    addToInventoryPreview: query({
      native: { method: "addToInventoryPreview" },
      ...productWorkflowSchemas.addToInventoryPreview,
      cache: { tags: [["product"], ["inventory"]] },
    }),
    /** Which shelf a discard touches and what it will warn about, before it commits. */
    discardPreview: query({
      native: { method: "discardPreview" },
      ...productWorkflowSchemas.discardPreview,
      cache: { tags: [["product"], ["inventory"]] },
    }),
    // Agent-facing (MCP `product_enrichment`, `product_enrichment_read`).
    lookupShopifyVariant: query({
      exposure: "capability",
      description:
        "Look up Shopify variant metadata by exact identifier or public product URL, including identifiers recorded on a Cubby Product. Prices are in minor units. A featured variant is a representative selection.",
      openWorld: true,
      input: shopifyVariantLookupInput,
      output: shopifyVariantLookupOut,
      cache: { tags: [] },
    }),
    lookupUpc: query({
      exposure: "capability",
      description:
        "Resolve a UPC barcode to an identity WITHOUT creating anything: the Product already claiming the barcode, the USDA branded-food match, and the UPC lookup service's record, all at once. Use it whenever the question is what a barcode names — verifying a scan, confirming a product page describes the item you hold, or telling a bare tool from the kit it ships in. A barcode identifies the PACKAGE, so a kit and its bare-tool variant carry different UPCs; a brandName page reached by guessing a URL from a barcode is not evidence. Prefer this over product_enrichment.find_or_create_by_upc unless you intend to create a Product.",
      openWorld: true,
      input: z.object({ upc }),
      output: productLookupUpcOut,
      cache: { tags: [] },
    }),
    externalIdCollisions: query({
      exposure: "capability",
      description:
        "Who owns each exact (source, kind, externalId) Product identifier, in request order, including missing slots. An identifier has at most one live owner. Pass productId — the product you are about to write these onto — and `unique` splits into `owned_by_this` and `owned_by_other`; without it, `unique` only means the id has ONE live owner, which reads as a clean pass even when that owner is a different product. Each result's `issuer` is the issuer source of the Vendor that owns `source` (null when no Vendor owns it); a new identifier under a Vendor-owned source other than its flagged issuer is refused.",
      input: productExternalIdCollisionInput,
      output: productExternalIdCollisionsOut,
    }),
    bulkProductCandidates: query({
      exposure: "capability",
      description: `Set-based bulk distinct-Product candidate lookup for up to ${PRODUCT_BULK_CANDIDATES_MAX_ITEMS} receipt or photo lines at once. Deduplicates repeated titles/SKUs across the batch and returns exact external-ID hits (with per-target ownership when targetProductId is supplied and Vendor issuer info), exact name/alias hits, and top lexical candidates once per distinct identity.`,
      input: productBulkCandidatesInput,
      output: productBulkCandidatesOut,
      cache: { tags: [["product"]] },
    }),
    /** Fetch a public product page URL (or a Product's recorded public URLs) as readable Markdown, with Browser Run fallback. */
    fetchPageMarkdown: query({
      exposure: "capability",
      description:
        "Fetch a public product page URL (or resolve and fetch a Product's recorded public product URLs by `productId`, including external ID URLs, Amazon ASIN pages, and order-line links) and return readable Markdown WITHOUT modifying any record. Returns a typed `{ outcome: 'ok', ... }` or `{ outcome: 'unavailable', reason, nextAction, ... }` workflow outcome for expected retailer failures (missing public URL, HTTP 403/bot block, JS shell, timeout, 404) instead of throwing. Try this before escalating to signed-in Chrome work.",
      openWorld: true,
      input: productFetchPageMarkdownInput,
      output: productFetchPageMarkdownOut,
      cache: { tags: [] },
    }),
    group: query({
      native: { method: "productGroup" },
      exposure: "capability",
      description: `The Products that are the same maker's same item as this one in another package amount, count, size, color or flavor, this one included. Pass \`{ id }\` for one Product or \`{ ids }\` (up to ${PRODUCT_GROUP_MAX_IDS}) to load their groups as one set, returning \`{ results }\` in request order with an entry per id (\`members: []\` for ungrouped Products). Each member has its own photo, stated differences, on-hand units and last paid price; unitPrice is each Product's average unit price (matching its page header) converted to the group's comparison unit, present only when at least two members compare. Stock and prices are never combined across members. To read every group across the catalog in one call instead of checking Products one by one, call product_enrichment_read.versions (note: versions leaves out ungrouped Products).`,
      // Native clients read one Product's group at a time.
      operationWire: {
        input: z.object({ id: productShortcode }),
        output: productGroupOut,
      },
      input: productGroupInput,
      output: z.union([productGroupOut, productGroupsOut]),
      cache: { tags: [["product"], ["inventory"], ["expense"], ["price"]] },
    }),
    versions: query({
      exposure: "capability",
      description:
        "Every group of a maker's same item in different versions across all Products in one call: title, brand, category and each version's photo, distinguishing label, facts it does not state (missing), on-hand units, last paid price and comparable average unit price (matching each Product's page header). Leaves out ungrouped Products. Prefer this over repeated product_enrichment_read.group calls when inspecting groups across the catalog; use group (with `id` or `ids`) when checking specific Products including ungrouped ones.",
      input: z.undefined(),
      output: productVersionsOut,
      cache: {
        tags: [
          ["product"],
          ["productCategory"],
          ["inventory"],
          ["expense"],
          ["price"],
        ],
      },
    }),
    catalog: query({
      native: { method: "productCatalog" },
      exposure: "capability",
      description:
        "McMaster-style catalog tables for one ProductCategory with verified specs, last paid and comparable average unit prices, quantities and product groups. Pass groupingScope (category or subtree) to read only configured table column metadata in that scope.",
      input: productCatalogInputSchema,
      output: productCatalogOutSchema,
      cache: {
        tags: [
          ["product"],
          ["productCategory"],
          ["inventory"],
          ["expense"],
          ["price"],
        ],
      },
    }),
    catalogHome: query({
      native: { method: "productCatalogHome" },
      exposure: "capability",
      description: `Catalog home across the ProductCategory tree: each category with its subtree Product count, configured catalog table titles, and up to ${CATALOG_HOME_MAX_COVERS} cover photos.`,
      input: z.undefined(),
      output: productCatalogHomeOutSchema,
      cache: { tags: [["product"], ["productCategory"]] },
    }),
    correctGroup: mutation({
      native: { method: "correctProductGroup" },
      exposure: "capability",
      description:
        'Correct which group a Product belongs to. {kind:"with", productId} puts it in that Product\'s group, {kind:"not_with", productId} keeps the two apart, {kind:"none"} keeps it out of every group, and {kind:"clear"} drops its own corrections so Cubby decides again. A correction always wins over Cubby and survives merges, regrouping and undo. Both Products need the same brand. Returns the group afterwards.',
      input: productGroupCorrectionInput,
      output: productGroupOut,
      invalidates: ["product"],
    }),
    /** Fetch every attached file from R2 and record its integrity state. */
    verifyImages: mutation({
      exposure: "capability",
      description: `For up to ${PRODUCT_VERIFY_IMAGES_MAX_ITEMS} products (\`items: [{id:"PRD-2ABC"}]\`, not {ids}) in request order, fetch every attached Product file from R2, backfill legacy integrity metadata, and record available, missing, or metadata-mismatch state plus render state (renderStatus verified = every pixel row decoded with a visible pixel; unverified = headers only, for WebP/AVIF/HEIC or files past the decode budget; failed = truncated, corrupt, or fully transparent); each result is the refreshed detailed Product. Ordinary entity_read.get(product) makes no R2 requests.`,
      command: {
        label: "Verify images",
        confirmation: null,
        success: "Images verified",
        affectedEntities: ["product", "image"],
      },
      input: z.object({ id: productShortcode }),
      output: productWithFoodOut,
      invalidates: ["product"],
    }),
  },
  { exposure: "view", mcpToolGroup: "product_enrichment" },
);

export const productStreamsContract = defineContract("product", {
  backfillUPCImages: subscription({
    input: z.undefined(),
    event: productBackfillUpcImagesEvent,
  }),
});
