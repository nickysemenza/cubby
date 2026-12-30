import { fkEdge } from "./edges";
import { galleryImagesField } from "./image-fields";
import {
  aliasList,
  defaultVal,
  entitySelect,
  hiddenField,
  optionalVal,
  readField,
  readOnly,
  timestampField,
} from "./field-policy";
import { PRODUCT_OWNERSHIP_INPUTS } from "./ownership-inputs";
import { storedProductOwnership } from "@cubby/schemas/inventory-ownership";
import { PRODUCT_PRICING_INPUTS } from "./product-pricing-inputs";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import {
  productArtistRefOut,
  productPrimaryPlacement,
  productReadSchemas,
  productReadFacts,
} from "../product-read-fields";
import { defineEntity, defineEntityModel } from "./definition.js";
import { productFilters } from "./00-product/filters.js";
import { productPresentation } from "./00-product/presentation.js";
import { plainDate } from "@cubby/schemas/base-entity";
import { valueCollectionPatch } from "@cubby/schemas/entity-collection";
import {
  externalIdInputs,
  externalIdOut,
  externalIdUpdate,
  storedGtin,
} from "@cubby/schemas/external-id";
import {
  imageShortcode,
  ingredientShortcode,
  plantShortcode,
  productShortcode,
  productCategoryShortcode,
  vendorShortcode,
} from "../identifier-fields.js";
import { productAttachmentImageOut } from "./field-primitives.js";
import { productImagePurpose } from "../image-summary.js";
import { productAttributes } from "../product-rating-profiles.js";
import { money } from "@cubby/schemas/money";
import { resolvedListSchema } from "@cubby/schemas/field-resolution";
import { garmentType } from "../garment";
import { productColorFamily, productSwatchHex } from "../product-color";
import { productLabelNutrition } from "@cubby/schemas/nutrition";
import {
  moneyNullable,
  positiveMoneyNullable,
  productPricingOut,
  productPricingEvidence,
  productCost,
  productQuantityVarianceState,
} from "@cubby/schemas/product-fields";
import { unitMappingInput } from "@cubby/schemas/unitmapping";
import { fdcId, foodSummary } from "@cubby/schemas/usda-food";
import { z } from "zod";
import {
  productCategorySummary,
  rawProductCategorySummary,
  productCategoryFeature,
} from "../product-category-fields";

/** A kit's value changes its components': propagate kit → component. */
const KIT_COMPONENT_LINK = {
  table: "EntityLink",
  source: "fromEntityId",
  dependent: "toEntityId",
  where: { kind: "productComponent" },
};
import { productKindSchema, productPackageFormSchema } from "../product-fields";
import { labelField, displayItemsField } from "./label-field";
import { selectControlOptions } from "./select-control-options";

// A blank optional fact is stored as unknown. Normalized here so column-patched
// bulk edits agree with single edits on what counts as a member's clear.
const clearableText = optionalVal(
  z
    .string()
    .nullable()
    .overwrite((value) => (value?.trim() ? value : null)),
);
const captureFields = [
  "name",
  "aliases",
  "tags",
  "brandId",
  "model",
  "sizeSystem",
  "size",
  // Families and shades are edited beside the color, through the color tools.
  "color",
  "garmentType",
  "fit",
  "materialComposition",
  "careInstructions",
  "season",
  "tareGrams",
  "usableCapacityMl",
  "categoryId",
  "ingredientId",
  "growsPlantId",
  "barcode",
  "fdc_id",
  "expectedQuantity",
  "price",
  "stockTracked",
  "kind",
  "packageForm",
  "commodity",
  "unitMappings",
  "labelNutrition",
  "externalIds",
  "usdaUnavailable",
  "notes",
  "pendingImageIds",
  "pendingImagePurposes",
  "removeImageIds",
  "imageOrder",
] as const;

const { definition, readSchemas } = defineEntityModel(
  {
    key: "product",
    edges: [
      fkEdge({
        column: "Cookbook.productId",
        from: "cookbook",
        to: "product",
        toEnd: {
          role: "reference",
          label: "cookbooks",
          description:
            "A Cookbook whose physical copy this Product is — the book on the shelf behind the imported EPUB. Deleting the Product leaves the cookbook and its recipes intact; only the shelf link goes.",
        },
        order: 0,
        onDelete: {
          code: "block-live-cookbook-copy",
          effect: "block",
          description:
            "A product that is a cookbook's physical copy can't be deleted — unlink the cookbook first. Blocking rather than clearing the link because the policy vocabulary has no set-null effect, and a soft-delete here would take the cookbook and every recipe it imported with it.",
          reason: "PRODUCT_HAS_COOKBOOKS",
          label: "cookbooks",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "Cookbook.productId",
          },
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "A Cookbook whose physical copy was merged away re-points onto the survivor, the same plain repoint as a Location. Nothing dedupes: a survivor claimed by two cookbooks is odd but not destructive, and refusing the merge over it would be worse than letting the operator unlink one.",
        },
      }),
      fkEdge({
        column: "Location.productId",
        from: "location",
        to: "product",
        toEnd: {
          role: "reference",
          label: "locations",
          description:
            "A Location that IS an instance of this Product — the bin, tote or rack itself, not stock held in it. Deleting the Product would leave a `furniture` location (whose type only means an instance of a Product) with no identity at all.",
        },
        order: 1,
        onDelete: {
          code: "block-live-location-identity",
          effect: "block",
          description:
            "A product that a location IS can't be deleted — a linked location carries no `type` of its own, so orphaning it would leave it with no identity at all.",
          reason: "PRODUCT_HAS_LOCATIONS",
          label: "locations",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "Location.productId",
          },
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "Locations that ARE a merged product re-point onto the survivor. A plain repoint, not a fold: many locations legitimately share one SKU (twelve bins can all be the same tote), so there is no slot to collide on.",
        },
      }),
      fkEdge({
        column: "InventoryEntry.productId",
        from: "inventory",
        to: "product",
        toEnd: {
          role: "acquisition",
          label: "inventory entries",
          description:
            "A shelf or bin count of this product currently on hand — proof it was actually acquired, not just cataloged.",
        },
        order: 2,
        onDelete: {
          code: "block-live-inventory",
          effect: "block",
          description:
            "A product still on a shelf can't be deleted — empty the inventory first.",
          reason: "PRODUCT_HAS_INVENTORY",
          label: "inventory entries",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "InventoryEntry.productId",
          },
        },
        onMerge: {
          code: "repoint-or-sum-same-location",
          effect: "move-dedupe",
          description:
            "A merged product's stock moves onto the survivor; entries in a location the survivor already stocks are summed into the survivor's entry and the absorbed one is soft-deleted.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "foldInventory",
          },
        },
      }),
      fkEdge({
        column: "Task.subjectProductId",
        from: "task",
        to: "product",
        toEnd: {
          role: "history",
          label: "tasks referencing them",
          description:
            "Durable work history performed on this product (e.g. a repair or maintenance task); deleting the subject would leave that history nameless.",
        },
        order: 3,
        onDelete: {
          code: "block-live-task-subject",
          effect: "block",
          description:
            "A product that is the subject of work history can't be deleted — the task would be left nameless.",
          reason: "PRODUCT_HAS_TASKS",
          label: "tasks referencing them",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "Task.subjectProductId",
          },
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "Work history whose subject was a merged product re-points onto the survivor.",
        },
      }),
      fkEdge({
        column: "Expense.productId",
        from: "expense",
        to: "product",
        toEnd: {
          role: "acquisition",
          label: "expenses",
          description:
            "A spend-ledger line recording money spent acquiring this product — the source of its net cost and owned/sold window; an orphaned product would silently corrupt that derivation with no restore path.",
        },
        order: 4,
        onDelete: {
          code: "block-live-expense",
          effect: "block",
          description:
            "A product with ledger spend can't be deleted — net cost and the owned/sold window derive from those rows.",
          reason: "PRODUCT_HAS_EXPENSES",
          label: "expenses",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "Expense.productId",
          },
        },
        onMerge: {
          code: "repoint-live-fk-with-audit",
          effect: "repoint",
          description:
            "A merged product's ledger lines are re-pointed onto the survivor, logged to the audit trail — net cost and the owned/sold window derive from them.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "moveExpenses",
          },
        },
      }),
      fkEdge({
        column: "Planting.sourceProductId",
        from: "planting",
        to: "product",
        toEnd: {
          role: "history",
          label: "source products",
          description:
            "A planting can retain the seed packet, seedling, or plant it came from.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Planting provenance retains its recorded source Product through a merge tombstone.",
          },
        },
        order: 5,
        onDelete: {
          code: "block-garden-source",
          effect: "block",
          description:
            "A planting retains its source product for growing history.",
          reason: "CONSTRAINT_VIOLATION",
          label: "garden plantings",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "Planting.sourceProductId",
          },
        },
        onMerge: {
          code: "preserve-garden-source",
          effect: "preserve",
          description:
            "Planting provenance retains the merged product tombstone rather than rewriting its recorded source.",
        },
      }),
      fkEdge({
        column: "Device.productId",
        from: "device",
        to: "product",
        toEnd: {
          role: "reference",
          label: "devices",
          description: "A device whose physical hardware is this Product.",
        },
        order: 6,
        onDelete: {
          code: "clear-hardware",
          effect: "detach",
          description:
            "Deleting a product clears any device's hardware link rather than blocking the delete — a device survives as one with no linked hardware.",
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "A device whose hardware was merged away re-points onto the survivor, the same plain repoint as a Location or Cookbook.",
        },
      }),
      fkEdge({
        column: "BrowserProductEvidence.productId",
        from: "row:BrowserProductEvidence",
        to: "product",
        ownership: {
          kind: "excluded",
          reason:
            "Browser Companion memory about entities, not a relationship between them.",
        },
        toEnd: {
          role: "metadata",
          label: "browser product evidence",
          description:
            "Merchant product pages a member's browser observed for this Product.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Product evidence is advisory and is read only for live Products.",
          },
        },
        order: 15,
        onDelete: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Product evidence is advisory and is read only for live Products.",
        },
        onMerge: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Product evidence keeps the Product it was observed for; the survivor gathers its own.",
        },
      }),
      fkEdge({
        column: "PublicManualPickup.productId",
        from: "row:PublicManualPickup",
        to: "product",
        ownership: {
          kind: "excluded",
          reason: "Run-owned public research claim and candidate evidence.",
        },
        toEnd: {
          role: "metadata",
          label: "Public manual candidates",
          description: "Public manual research scoped to this Product.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "Only a live Product can receive candidate evidence.",
          },
        },
        order: 17,
        onDelete: {
          code: "preserve-public-manual-pickup",
          effect: "preserve",
          description:
            "Keep research history while removing the Product from pickup.",
        },
        onMerge: {
          code: "preserve-public-manual-pickup",
          effect: "preserve",
          description:
            "Keep the candidate tied to the Product originally researched.",
        },
      }),
      fkEdge({
        column: "BrowserRepairProposal.productId",
        from: "row:BrowserRepairProposal",
        to: "product",
        ownership: {
          kind: "excluded",
          reason: "Run-owned purchase repair proposal record.",
        },
        toEnd: {
          role: "metadata",
          label: "browser repair proposals",
          description:
            "Pending and applied Chrome investigation repair proposals for this Product.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Proposals cascade on hard delete and refuse application if the Product was deleted.",
          },
        },
        order: 16,
        onDelete: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Soft-deleting a Product keeps historical proposals readable while refusing writes.",
        },
        onMerge: {
          code: "preserve-browser-companion",
          effect: "preserve",
          description:
            "Repair proposals remain tied to the original Product Run.",
        },
      }),
      fkEdge({
        column: "ImportSourceProduct.productId",
        from: "row:ImportSourceProduct",
        to: "product",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "history",
          label: "original order lines",
          description:
            "Retained original-line bindings and immutable capture identities retain the canonical Product without implying an inventory movement or financial amount.",
        },
        order: 7,
        onDelete: {
          code: "block-original-order-evidence",
          effect: "block",
          description:
            "A Product identified by a retained original order line cannot be deleted; a supported Product merge preserves that evidence.",
          reason: "CONSTRAINT_VIOLATION",
          label: "original order lines",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "ImportSourceProduct.productId",
          },
        },
        onMerge: {
          code: "repoint-original-order-evidence",
          effect: "repoint",
          description:
            "Original order-line bindings follow the surviving Product while their retained extraction and checksum remain unchanged.",
        },
      }),
      fkEdge({
        column: "MealFoodEntry.productId",
        from: "row:MealFoodEntry",
        to: "product",
        ownership: { kind: "column", column: "MealFoodEntry.mealId" },
        toEnd: {
          role: "reference",
          label: "meal food entries",
          description:
            "A recorded product amount whose nutrition is recalculated from the current product source while its entered quantity remains fixed.",
        },
        order: 8,
        onDelete: {
          code: "block-live-meal-food-entry",
          effect: "block",
          description:
            "A product used by a live meal food entry can't be deleted because the recorded grams depend on that product's nutrition source.",
          reason: "CONSTRAINT_VIOLATION",
          label: "meal food entries",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "MealFoodEntry.productId",
          },
        },
        onMerge: {
          code: "repoint-meal-food-entries",
          effect: "repoint",
          description:
            "Recorded meal food entries move onto the surviving product while their gram amounts remain fixed.",
        },
      }),
      fkEdge({
        column: "ProductUnitMapping.productId",
        from: "row:ProductUnitMapping",
        to: "product",
        ownership: { kind: "column", column: "ProductUnitMapping.productId" },
        toEnd: {
          role: "metadata",
          label: "unit mappings",
          description:
            "A hand-entered conversion (volume ↔ weight ↔ price) for this product; authored data, not evidence of purchase.",
        },
        order: 9,
        onDelete: {
          code: "soft-delete-metadata",
          effect: "soft-delete",
          description:
            "Hand-entered unit conversions are soft-deleted with the product.",
        },
        onMerge: {
          code: "repoint-or-discard-conflicting-conversion",
          effect: "move-dedupe",
          description:
            "A merged product's hand-entered unit conversions move onto the survivor; one stating a unit pair the survivor already states is dropped — silently when the ratio agrees, and named in the audit trail when it disagrees.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "foldUnitMappings",
          },
        },
      }),
      fkEdge({
        column: "EntityAttachment.entityId",
        from: "row:EntityAttachment",
        to: "product",
        partitioned: true,
        toEnd: {
          role: "media",
          label: "product photos",
          description:
            "A photo or manual attachment for this product; says nothing about ownership.",
        },
        order: 10,
        onDelete: {
          code: "soft-delete-association",
          effect: "soft-delete",
          description:
            "Image associations are soft-deleted with the product, and each file is\n      deleted too unless something else still references it.",
        },
        onMerge: {
          code: "move-dedupe-shared-image",
          effect: "move-dedupe",
          description:
            "A merged product's image associations move onto the survivor, skipping any image already attached to it.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "moveImages",
          },
        },
      }),
      fkEdge({
        column: "ProductConversionCoverage.productId",
        from: "row:ProductConversionCoverage",
        to: "product",
        ownership: {
          kind: "column",
          column: "ProductConversionCoverage.productId",
        },
        toEnd: {
          role: "metadata",
          label: "conversion coverage projections",
          description:
            "A rebuildable conversion-graph projection owned by this product.",
        },
        order: 11,
        onDelete: {
          code: "hard-delete-conversion-projection",
          effect: "hard-delete",
          description:
            "The rebuildable conversion coverage projection is deleted with the product.",
        },
        onMerge: {
          code: "discard-rebuildable-projection",
          effect: "hard-delete",
          description:
            "Absorbed products' conversion projections are discarded; the survivor is marked stale and rebuilt from the merged graph.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "discardConversionCoverage",
          },
        },
      }),
      fkEdge({
        column: "ProductCatalogEntry.productId",
        from: "row:ProductCatalogEntry",
        to: "product",
        ownership: {
          kind: "column",
          column: "ProductCatalogEntry.productId",
        },
        toEnd: {
          role: "metadata",
          label: "product group entries",
          description:
            "A rebuildable record of which group of sizes, colors or flavors this product belongs to.",
        },
        order: 18,
        onDelete: {
          code: "hard-delete-group-entry",
          effect: "hard-delete",
          description:
            "The rebuildable group entry is deleted with the product; its corrections stay in Decision.",
        },
        onMerge: {
          code: "discard-rebuildable-projection",
          effect: "hard-delete",
          description:
            "Absorbed products' group entries are discarded; the survivor is marked stale and placed again, honoring corrections made on either product.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "discardCatalogEntry",
          },
        },
      }),
      fkEdge({
        column: "PhotoGroupProposal.productId",
        from: "row:PhotoGroupProposal",
        to: "product",
        ownership: { kind: "column", column: "PhotoGroupProposal.runId" },
        toEnd: {
          role: "reference",
          label: "photo group proposals",
          description:
            "A reviewed photo group that chose, or committed to, this Product.",
        },
        order: 12,
        onDelete: {
          code: "clear-proposal-product",
          effect: "detach",
          description:
            "Deleting a product clears a photo group proposal's product choice; a proposed group must then pick another Product before approval.",
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "A photo group proposal that chose (or committed to) a merged-away product follows the survivor.",
        },
      }),
      fkEdge({
        column: "EntityExternalId.entityId",
        from: "row:EntityExternalId",
        to: "product",
        partitioned: true,
        toEnd: {
          role: "metadata",
          label: "external ids",
          description:
            "An identifier another system gives this record (an ASIN, a barcode, a settlement reference); says nothing about ownership or spend.",
        },
        order: 13,
        onDelete: {
          code: "soft-delete-metadata",
          effect: "soft-delete",
          description:
            "External ids (e.g. ASINs) are soft-deleted with the product.",
        },
        onMerge: {
          code: "repoint-product-identifiers",
          effect: "move-dedupe",
          description:
            "Identifiers move onto the survivor. A conflicting source/kind primary survives as a secondary and is named in the response and audit trail.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "moveExternalIds",
          },
        },
      }),
      fkEdge({
        column: "ShipmentItem.productId",
        from: "row:ShipmentItem",
        to: "product",
        ownership: { kind: "column", column: "ShipmentItem.shipmentId" },
        toEnd: {
          role: "reference",
          label: "shipment items",
          description: "Parcel-level item links referencing this product.",
        },
        order: 14,
        onDelete: {
          code: "preserve-shipment-item-product",
          effect: "preserve",
          description:
            "Soft-deleting a product retains historical parcel item memberships.",
        },
        onMerge: {
          code: "repoint-to-survivor",
          effect: "repoint",
          description:
            "Parcel item memberships referencing a merged product re-point to the survivor.",
        },
      }),
      fkEdge({
        column: "WishlistItem.productId",
        from: "wishlistItem",
        to: "product",
        toEnd: {
          role: "association",
          label: "wishlist items",
          description: "Per-party wishlist items referencing this Product.",
        },
        order: 15,
        onDelete: {
          code: "soft-delete-wishlist-item",
          effect: "soft-delete",
          description:
            "Deleting a product soft-deletes every wishlist item pointing to it.",
        },
        onMerge: {
          code: "move-dedupe-wishlist-item",
          effect: "move-dedupe",
          description:
            "Wishlist items move onto the surviving product, dropping duplicates for the same party.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "moveWishlistItems",
          },
        },
      }),
      fkEdge({
        column: "ProductExperience.productId",
        from: "row:ProductExperience",
        to: "product",
        ownership: { kind: "column", column: "ProductExperience.productId" },
        toEnd: {
          role: "history",
          label: "experiences",
          description:
            "Occasions when members tried this product, with their notes and scores.",
        },
        order: 16,
        onDelete: {
          code: "block-live-experiences",
          effect: "block",
          description:
            "A product members have tried can't be deleted because their notes, scores and comparisons depend on it.",
          reason: "CONSTRAINT_VIOLATION",
          label: "experiences",
          handler: {
            module: "~/domains/product/server/repo/crud",
            export: "refuseProductDeletion",
            argument: "ProductExperience.productId",
          },
        },
        onMerge: {
          code: "repoint-experiences",
          effect: "repoint",
          description:
            "Experiences, including removed ones, move onto the surviving product, and members' comparisons follow them.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "repointExperiences",
          },
        },
      }),
      fkEdge({
        column: "ProductExperience.previousProductId",
        from: "row:ProductExperience",
        to: "product",
        ownership: { kind: "column", column: "ProductExperience.productId" },
        toEnd: {
          role: "metadata",
          label: "corrected experiences",
          description:
            "Experiences first recorded on this product and later moved off it.",
          liveness: {
            kind: "allow-target-deleted",
            reason: "Correction history keeps the product it moved from.",
          },
        },
        order: 17,
        onDelete: {
          code: "preserve-correction-source",
          effect: "preserve",
          description: "Corrected experiences keep where they moved from.",
        },
        onMerge: {
          code: "repoint-correction-source",
          effect: "repoint",
          description: "The correction can be undone onto the survivor.",
          handler: {
            module: "~/domains/product/server/repo/merge",
            export: "productMergeEdgeHandlers",
            member: "repointCorrectionSources",
          },
        },
      }),
      fkEdge({
        column: "RankingComparison.productAId",
        from: "row:RankingComparison",
        to: "product",
        ownership: {
          kind: "excluded",
          reason: "Append-only pairwise ranking vote, not entity ownership.",
        },
        toEnd: {
          role: "metadata",
          label: "ranking comparisons (A)",
          description: "Pairwise comparisons cast on this product as target A.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "A vote keeps the product it was cast on; reads follow the voter's own experiences.",
          },
        },
        order: 18,
        onDelete: {
          code: "preserve-ranking-comparisons",
          effect: "preserve",
          description:
            "Votes stay in history and stop counting once nobody has tried a live product.",
        },
        onMerge: {
          code: "preserve-ranking-comparisons",
          effect: "preserve",
          description:
            "Votes count for the survivor through the experiences that move to it.",
        },
      }),
      fkEdge({
        column: "RankingComparison.productBId",
        from: "row:RankingComparison",
        to: "product",
        ownership: {
          kind: "excluded",
          reason: "Append-only pairwise ranking vote, not entity ownership.",
        },
        toEnd: {
          role: "metadata",
          label: "ranking comparisons (B)",
          description: "Pairwise comparisons cast on this product as target B.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "A vote keeps the product it was cast on; reads follow the voter's own experiences.",
          },
        },
        order: 19,
        onDelete: {
          code: "preserve-ranking-comparisons",
          effect: "preserve",
          description:
            "Votes stay in history and stop counting once nobody has tried a live product.",
        },
        onMerge: {
          code: "preserve-ranking-comparisons",
          effect: "preserve",
          description:
            "Votes count for the survivor through the experiences that move to it.",
        },
      }),
    ],

    names: { singular: "Product", plural: "Products" },
    route: {
      listColumns: {
        module: "~/domains/product/ui/list-columns",
        export: "productListOverride",
      },
      listReadProjection: {
        module: "~/domains/product/ui/list-read",
        export: "productListReadProjection",
      },
      basePath: "products",
    },
    table: "Product",
    identifiers: { brand: "ProductId", shortcode: "PRD-" },
    presentation: productPresentation,
    model: {
      research: {
        fillFields: [
          "brandId",
          "model",
          "categoryId",
          "ingredientId",
          "growsPlantId",
        ],
      },
      fields: [
        {
          key: "acquisitionOrigin",
          column: {
            specialized: "enum:acquisitionOrigin",
            defaultValue: "unknown",
          },
          kind: "enum",
          control: {
            kind: "select",
            options: [
              {
                value: "unknown",
                label: "Unclassified",
                color: "neutral-status",
                glyph: "unknown",
              },
              {
                value: "purchased",
                label: "Purchased",
                color: "domain-finance",
              },
              {
                value: "gift",
                label: "Gift",
                color: "domain-plan",
              },
              {
                value: "previously_owned",
                label: "Previously owned",
                color: "domain-house",
              },
            ],
          },
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Origin",
            // Near-constant (Unclassified or Purchased) on most rows; ordered
            // after price so the Purchasing band does not lead the table.
            listHidden: true,
            listOrder: 22,
            optionRole: "category",
            optionColor: "domain-pantry",
            optionGlyph: "item",
          },
          validation: {
            read: z
              .enum(["unknown", "purchased", "gift", "previously_owned"])
              .default("unknown"),
            create: z
              .enum(["unknown", "purchased", "gift", "previously_owned"])
              .default("unknown"),
            update: z
              .enum(["unknown", "purchased", "gift", "previously_owned"])
              .optional(),
          },
        },
        {
          key: "name",
          column: true,
          kind: "text",
          control: { kind: "text" },
          display: { standard: "name" },
          validation: {
            read: z
              .string()
              .describe("Product name")
              .meta({ mock: "commerce.productName" }),
            create: z
              .string()
              .trim()
              .min(1, "Product name is required")
              .describe("Product name")
              .meta({ mock: "commerce.productName" }),
            update: z
              .string()
              .trim()
              .min(1, "Product name is required")
              .describe("Product name")
              .meta({ mock: "commerce.productName" })
              .optional(),
          },
        },
        {
          output: false,
          key: "primaryPlacement",
          kind: "json",
          nullable: true,
          label: "Where",
          provenance: {
            kind: "derived",
            sources: [{ entity: "inventory" }, { entity: "location" }],
          },
          display: {
            width: "md",
            readPath: "primaryPlacement.path",
            detailLabelPath: "primaryPlacement.path",
            mobile: { slot: "trailing", priority: 6 },
          },
          validation: readOnly(productPrimaryPlacement.nullable()),
        },
        {
          display: { detail: false, list: false },
          key: "aliases",
          column: {
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
          },
          kind: "text-array",
          collection: { key: "value" },
          control: { kind: "specialized", renderer: "tag-list" },
          validation: {
            read: z.array(z.string()),
            create: aliasList.default([]),
            update: z.union([aliasList, valueCollectionPatch]).optional(),
          },
        },
        {
          key: "tags",
          column: {
            defaultValue: "'{}'::text[]",
            specialized: "text-array",
          },
          kind: "text-array",
          collection: { key: "value" },
          description:
            "Compatibility or ecosystem tokens only — battery platform, mount, thread, size standard. Never the manufacturer, a classification word, or a path node; those belong in manufacturer/categoryId. Leave empty when nothing fits.",
          control: {
            kind: "specialized",
            renderer: "product-tags",
            suggest: {
              basis: ["brandId", "categoryId", "aliases"],
              mode: "prune",
              rules: [
                `You are auditing one household product's compatibility tags. The subject above lists the product's manufacturer, classification, feature, and aliases, plus one candidate tag. Decide whether that candidate tag only restates one of those already-recorded facts (the manufacturer's name, a classification path segment, or a generic category word) or whether it names a genuine compatibility or ecosystem detail — a battery platform, mount, thread, or size standard — worth keeping.

Rules:
1. A tag matching (or a trivial plural/singular of) the manufacturer name, any classification path segment, or the category feature restates the record — prefer removal.
2. A tag naming a real compatibility shape (a battery platform like "M18", a mount, a thread size, a size standard) is genuine even if it superficially resembles a category word — prefer keeping it.
3. When genuinely unsure, prefer keeping the tag: a false "restates" costs a real compatibility signal, while a missed one is caught by a later pass.`,
              ],
            },
          },
          display: {
            columnGroup: "Catalog",
            listHidden: true,
            labelPath: "tags[]",
            renderer: { list: "tag-links", detail: "product-tags" },
          },
          validation: {
            read: z.array(z.string()),
            create: z
              .array(z.string())
              .default([])
              .describe(
                "Compatibility or ecosystem tokens only — battery platform, mount, thread, size standard. Never the manufacturer, a classification word, or a path node; those belong in manufacturer/categoryId. Leave empty when nothing fits.",
              ),
            update: z
              .union([z.array(z.string()), valueCollectionPatch])
              .optional()
              .describe(
                "Compatibility or ecosystem tokens only — battery platform, mount, thread, size standard. Never the manufacturer, a classification word, or a path node; those belong in manufacturer/categoryId. Leave empty when nothing fits.",
              ),
          },
        },
        {
          output: false,
          audit: false,
          key: "barcode",
          label: "Primary barcode",
          description:
            "Barcode or ISBN. Selects the primary barcode while preserving other identifiers; clear to remove only the current primary.",
          semanticRole: "externalIdentifier",
          kind: "text",
          nullable: true,
          control: {
            kind: "specialized",
            renderer: "upc-lookup",
            width: "half",
          },
          provenance: {
            kind: "relation",
            sources: [{ label: "Product identifiers" }],
          },
          // Barcode/ISBN normalization belongs to the shared WASM write boundary.
          validation: {
            read: null,
            create: z.string().trim().nullable().optional(),
            update: z.string().trim().nullable().optional(),
          },
        },
        {
          key: "fdc_id",
          column: true,
          kind: "number",
          nullable: true,
          control: { kind: "specialized", renderer: "usda-food" },
          display: {
            columnGroup: "Food",
            width: "sm",
            renderer: { detail: "product-fdc-id" },
            format: "external-link",
            listHidden: true,
          },
          validation: optionalVal(fdcId.nullable()),
        },
        {
          key: "brandId",
          column: true,
          kind: "identifier",
          nullable: true,
          reference: { entity: "vendor" },
          explanation: {
            ruleId: "product.brand",
            description:
              "The marketed brand. Generic / Unbranded is an explicit brand; null means unknown. This does not identify the physical factory or imply a commodity.",
            sourceDependencies: [{ path: "brandId", label: "Stored brand" }],
          },
          control: entitySelect({
            width: "half",
            // Product fields need independent, held-out calibration for the
            // specific field and variant before Cubby can apply them on its own.
            suggest: { basis: ["name", "model", "notes"], apply: "review" },
          }),
          display: {
            icon: "brand",
            columnGroup: "Catalog",
            labelPath: "brandName",
            width: "md",
            mobile: { slot: "subtitle", priority: 20 },
            listHidden: true,
          },
          validation: defaultVal(vendorShortcode.nullable(), null),
        },
        readField("brandName", "text", z.string().nullable(), {
          display: { columnGroup: "Catalog" },
          nullable: true,
        }),
        {
          key: "model",
          column: true,
          explanation: {
            ruleId: "product.model",
            description:
              "The current model and retained evidence identifying the selected variant.",
            sourceDependencies: [{ path: "model", label: "Stored model" }],
          },
          kind: "text",
          nullable: true,
          control: { kind: "text", width: "half" },
          display: { columnGroup: "Catalog", width: "md", listHidden: true },
          validation: clearableText,
        },
        {
          key: "sizeSystem",
          column: true,
          explanation: {
            ruleId: "product.size-system",
            description:
              "The sizing system used for this apparel or wearable product (e.g. US, EU, UK, Alpha).",
            sourceDependencies: [
              { path: "sizeSystem", label: "Stored size system" },
            ],
          },
          kind: "text",
          nullable: true,
          control: { kind: "text", width: "half" },
          display: { columnGroup: "Apparel", width: "sm", listHidden: true },
          validation: clearableText,
        },
        {
          key: "size",
          column: true,
          explanation: {
            ruleId: "product.size",
            description:
              "The garment or wearable size for this exact product variant.",
            sourceDependencies: [{ path: "size", label: "Stored size" }],
          },
          kind: "text",
          nullable: true,
          control: { kind: "text", width: "half" },
          display: { columnGroup: "Apparel", width: "sm", listHidden: true },
          validation: clearableText,
        },
        {
          key: "color",
          column: true,
          explanation: {
            ruleId: "product.color",
            description:
              "The color or colorway identifying this exact product variant.",
            sourceDependencies: [{ path: "color", label: "Stored color" }],
          },
          kind: "text",
          nullable: true,
          control: { kind: "text", width: "half" },
          display: {
            columnGroup: "Apparel",
            width: "sm",
            listHidden: true,
            renderer: { detail: "product-color" },
          },
          validation: clearableText,
        },
        {
          key: "attributes",
          column: {
            defaultOverride: "generated",
            defaultSql: "'{}'::jsonb",
            type: {
              module: "@cubby/schemas/product-rating-profiles",
              export: "ProductAttributes",
            },
          },
          kind: "json",
          description:
            "Confirmed facts for this product by attribute key, such as vintage or region. Its category's rating profile names the usual keys. Leave out a value nobody confirmed; an update replaces the whole record.",
          display: { list: false, detailLabelPath: "attributesLabel" },
          validation: {
            read: productAttributes.default({}),
            create: productAttributes.default({}),
            update: productAttributes.optional(),
          },
        },
        {
          key: "colorFamily",
          column: true,
          kind: "enum",
          nullable: true,
          control: {
            kind: "select",
            options: productColorFamily.options.map((value) => ({
              value,
              label: value,
              role: "category" as const,
              color: "domain-house" as const,
              glyph: "shapes" as const,
            })),
            suggest: {
              basis: ["categoryId", "color"],
              apply: "auto",
              fillOnly: true,
              allowNone: true,
              rules: [
                "Fill only with corroborated evidence of the garment's main color.",
              ],
            },
          },
          display: { columnGroup: "Apparel", listHidden: true },
          validation: optionalVal(productColorFamily.nullable()),
        },
        {
          key: "secondaryColorFamily",
          column: true,
          kind: "enum",
          nullable: true,
          control: {
            kind: "select",
            options: productColorFamily.options.map((value) => ({
              value,
              label: value,
              role: "category" as const,
              color: "domain-house" as const,
              glyph: "shapes" as const,
            })),
            suggest: {
              basis: ["categoryId", "colorFamily"],
              apply: "auto",
              fillOnly: true,
              allowNone: true,
              rules: [
                "Fill only for a distinct, substantial second garment color supported by independent photos.",
              ],
            },
          },
          display: { columnGroup: "Apparel", listHidden: true },
          validation: optionalVal(productColorFamily.nullable()),
        },
        {
          key: "garmentType",
          column: true,
          kind: "enum",
          nullable: true,
          control: {
            kind: "select",
            options: garmentType.options.map((value) => ({
              value,
              label: value,
              role: "category" as const,
              color: "domain-house" as const,
              glyph: "shapes" as const,
            })),
            suggest: {
              basis: ["categoryId", "name"],
              apply: "auto",
              fillOnly: true,
              allowNone: true,
              rules: [
                "Fill only for a positively identified apparel item with a supported specific type.",
              ],
            },
          },
          display: { columnGroup: "Apparel", listHidden: true },
          validation: optionalVal(garmentType.nullable()),
        },
        {
          key: "colorSwatchHex",
          column: true,
          label: "Own shade",
          kind: "text",
          nullable: true,
          display: { list: false },
          validation: readOnly(productSwatchHex.nullable()),
        },
        {
          key: "secondaryColorSwatchHex",
          column: true,
          label: "Own second shade",
          kind: "text",
          nullable: true,
          display: { list: false },
          validation: readOnly(productSwatchHex.nullable()),
        },
        {
          key: "fit",
          column: true,
          explanation: {
            ruleId: "product.fit",
            description:
              "The cut or fit profile (e.g. slim, regular, relaxed, athletic).",
            sourceDependencies: [{ path: "fit", label: "Stored fit" }],
          },
          kind: "text",
          nullable: true,
          control: { kind: "text", width: "half" },
          display: { columnGroup: "Apparel", width: "sm", listHidden: true },
          validation: clearableText,
        },
        {
          key: "materialComposition",
          column: true,
          explanation: {
            ruleId: "product.material-composition",
            description:
              "The fiber or material breakdown recorded from retailer specs or garment tags.",
            sourceDependencies: [
              {
                path: "materialComposition",
                label: "Stored material composition",
              },
            ],
          },
          kind: "text",
          nullable: true,
          control: { kind: "text" },
          display: { columnGroup: "Apparel", width: "lg", listHidden: true },
          validation: clearableText,
        },
        {
          key: "careInstructions",
          column: true,
          explanation: {
            ruleId: "product.care-instructions",
            description:
              "Washing, drying, or care directions recorded from garment labels or retailer specs.",
            sourceDependencies: [
              {
                path: "careInstructions",
                label: "Stored care instructions",
              },
            ],
          },
          kind: "text",
          nullable: true,
          control: { kind: "text" },
          display: { columnGroup: "Apparel", width: "lg", listHidden: true },
          validation: clearableText,
        },
        {
          key: "season",
          column: true,
          explanation: {
            ruleId: "product.season",
            description:
              "The intended wear season or collection (e.g. All-season, Winter, SS26).",
            sourceDependencies: [{ path: "season", label: "Stored season" }],
          },
          kind: "text",
          nullable: true,
          control: { kind: "text", width: "half" },
          display: { columnGroup: "Apparel", width: "sm", listHidden: true },
          validation: optionalVal(z.string().nullable()),
        },
        {
          key: "tareGrams",
          column: { specialized: "real" },
          label: "Empty weight (g)",
          kind: "number",
          nullable: true,
          control: { kind: "number", width: "half" },
          display: { columnGroup: "Kitchen", width: "sm", listHidden: true },
          validation: optionalVal(z.number().positive().nullable()),
          description:
            "Measured empty weight in grams for a container, lid, pot, or vessel used to tare scale readings.",
        },
        {
          key: "usableCapacityMl",
          column: { specialized: "real" },
          label: "Usable capacity (mL)",
          kind: "number",
          nullable: true,
          control: { kind: "number", width: "half" },
          display: { columnGroup: "Kitchen", width: "sm", listHidden: true },
          validation: optionalVal(z.number().positive().nullable()),
          description:
            "Working liquid or food capacity in milliliters for a pot, pan, container, or blender jar.",
        },
        {
          audit: false,
          key: "notes",
          column: true,
          kind: "text",
          nullable: true,
          control: { kind: "textarea" },
          display: { columnGroup: "Catalog", width: "xl", listHidden: true },
          validation: optionalVal(z.string().nullable()),
        },
        {
          display: { detail: false, list: false },
          key: "expectedQuantity",
          column: true,
          kind: "number",
          nullable: true,
          control: { kind: "number", width: "half" },
          // The list now shows the ledger's computed expectedQuantity
          // (`ledgerExpectedQuantity`, aliased to this same "expectedQuantity"
          // column id) instead of this raw stored override — this field stays
          // create/update-only.
          validation: optionalVal(z.number().nullable()),
        },
        {
          key: "categoryId",
          column: true,
          explanation: {
            ruleId: "product.category",
            description:
              "The current category and retained evidence supporting this classification.",
            sourceDependencies: [
              { path: "categoryId", label: "Stored category" },
            ],
          },
          kind: "identifier",
          nullable: true,
          reference: { entity: "productCategory" },
          control: entitySelect({
            suggest: {
              basis: [
                "name",
                "brandId",
                "model",
                "notes",
                "classificationEvidence",
              ],
              apply: "review",
            },
          }),
          display: {
            columnGroup: "Catalog",
            width: "md",
            renderer: { detail: "product-category" },
            mobile: { slot: "subtitle", priority: 30 },
          },
          validation: optionalVal(productCategoryShortcode.nullable()),
        },
        {
          display: { detail: false, list: false },
          key: "category",
          kind: "json",
          nullable: true,
          validation: {
            read: rawProductCategorySummary.nullable(),
            publicRead: productCategorySummary.nullable(),
            create: null,
            update: null,
          },
        },
        {
          key: "categoryFeature",
          kind: "text",
          nullable: true,
          validation: readOnly(productCategoryFeature.nullable()),
          label: "Category family",
          // Saved views expose this column; use the inherited family matched by its filter.
          display: {
            columnGroup: "Catalog",
            detail: false,
            listHidden: true,
            readPath: "categoryFeature",
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "productCategory", relation: "category" }],
          },
        },
        {
          output: false,
          key: "linkedArtists",
          kind: "json",
          label: "Artists",
          provenance: {
            kind: "relation",
            sources: [{ entity: "artist", relation: "artists" }],
          },
          display: {
            renderer: { detail: "product-artists" },
          },
          validation: readOnly(z.array(productArtistRefOut).optional()),
        },
        hiddenField("classificationEvidence", "text", z.string()),
        hiddenField("itemImageCount", "number", z.number().int().nonnegative()),
        hiddenField(
          "labelImageCount",
          "number",
          z.number().int().nonnegative(),
        ),
        {
          output: false,
          key: "ingredientId",
          column: true,
          kind: "identifier",
          nullable: true,
          reference: { entity: "ingredient" },
          control: entitySelect({
            suggest: {
              basis: ["name", "brandId", "categoryId", "notes"],
              apply: "review",
            },
          }),
          display: {
            list: false,
            readPath: "ingredient.id",
            renderer: { detail: "product-ingredient" },
          },
          validation: {
            read: null,
            create: ingredientShortcode.nullable().optional(),
            update: ingredientShortcode.nullable().optional(),
          },
        },
        {
          key: "growsPlantId",
          column: true,
          kind: "identifier",
          nullable: true,
          reference: { entity: "plant" },
          control: entitySelect({
            suggest: {
              basis: ["name", "brandId", "categoryId", "notes"],
              apply: "review",
            },
          }),
          display: { list: false },
          validation: optionalVal(plantShortcode.nullable()),
        },
        {
          key: "price",
          column: { specialized: "real" },
          kind: "number",
          nullable: true,
          // The detail distinguishes effective valuation from an entered price.
          label: "Valuation price",
          control: { kind: "number", renderer: "money", width: "half" },
          display: {
            columnGroup: "Purchasing",
            listHidden: true,
            format: "currency",
          },
          resolution: {
            reset: { price: null },
            resetSource: "productPrice",
            redundancy: "eligible",
          },
          explanation: {
            evidence: { kind: "price" },
            ruleId: "product.effective-valuation-price",
            description:
              "Valuation price uses an eligible manual item-price override or the Expense-derived item price. It is not applicable to services; their descriptive charge average is a separate Cost result.",
            projections: {
              list: "price",
              detail: "price",
              summary: "price",
            },
            sourceDependencies: [
              {
                path: "storedEvidence.manualPrice",
                label: "Manual valuation price",
              },
              {
                path: "storedEvidence.knownCost",
                label: "Weighted acquisition cost",
              },
              {
                path: "storedEvidence.knownUnitCount",
                label: "Weighted acquired units",
              },
              {
                path: "storedEvidence.unknownExpenseCount",
                label: "Expenses missing quantity",
              },
              {
                path: "storedEvidence.service",
                label: "Service pricing policy",
              },
            ],
          },
          validation: {
            read: moneyNullable.describe(
              "Manual per-item valuation/replacement-price override; null resumes the Expense-derived fallback.",
            ),
            create: positiveMoneyNullable.optional(),
            update: positiveMoneyNullable.optional(),
          },
        },
        {
          key: "cost",
          kind: "json",
          display: {
            columnGroup: "Purchasing",
            format: "currency",
            readPath: "cost.amount",
            renderer: { detail: "product-cost" },
            width: "sm",
            mobile: { slot: "trailing", priority: 10 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "expense", relation: "expenses" }],
          },
          validation: {
            read: productCost.nullish(),
            publicRead: productCost,
            create: null,
            update: null,
          },
          explanation: {
            ruleId: "product.descriptive-cost",
            description:
              "Physical Cost follows the selected valuation price. Service Cost is the published average of positive actual charges, with its matching count and latest dated charge; it is not a monthly rate.",
            sourceDependencies: [
              {
                path: "storedResult.chargeTotal",
                label: "Positive charge total",
              },
              {
                path: "storedResult.chargeCount",
                label: "Positive charge count",
              },
              {
                path: "storedResult.latestCharge",
                label: "Latest dated charge",
              },
            ],
          },
        },
        {
          output: false,
          audit: false,
          key: "unitMappings",
          collection: { key: ["a"] },
          kind: "json",
          control: { kind: "specialized", renderer: "unit-mappings" },
          provenance: {
            kind: "relation",
            sources: [{ label: "Unit mappings" }],
          },
          validation: {
            read: null,
            create: z.array(unitMappingInput).default([]),
            update: z.array(unitMappingInput).optional(),
          },
        },
        {
          display: { detail: false, list: false },
          key: "labelNutrition",
          column: {
            specialized: "json:labelNutrition",
            type: {
              module: "@cubby/schemas/nutrition",
              export: "ProductLabelNutrition",
            },
          },
          kind: "json",
          nullable: true,
          // No `display` — same as `unitMappings`, this keeps the generic
          // detail/form renderer from touching it; a bespoke section owns the
          // UI. Unlike `unitMappings` this has a real `readKey`/`read` schema
          // (it's a physical Product column, not a synthesized child-table
          // projection), so it still reaches `productTopLevelFields` (the
          // output roster) for costing/API consumers.
          control: { kind: "specialized", renderer: "label-nutrition" },
          validation: optionalVal(productLabelNutrition.nullable()),
        },
        {
          key: "externalIds",
          semanticRole: "externalIdentifier",
          collection: {
            key: ["source", "kind", "externalId"],
            primary: { key: "isPrimary", scope: ["source", "kind"] },
          },
          // Stays `text-array`: the field kind only gates the pruning
          // (`control.suggest.mode: "prune"`) and section-coverage machinery,
          // neither of which cares that the array holds objects rather than
          // strings here — the `external-ids` renderer owns the real
          // `ExternalIdInput[]` shape end to end.
          kind: "text-array",
          control: { kind: "specialized", renderer: "external-ids" },
          provenance: {
            kind: "relation",
            sources: [{ label: "Product identifiers" }],
          },
          explanation: {
            ruleId: "product.external-identifiers",
            description:
              "External IDs are the current live identifier records attached to this product, with their source and canonical display value preserved.",
            readPath: "externalIds",
            sourceDependencies: [
              { path: "externalIds", label: "Product identifier records" },
            ],
          },
          display: {
            columnGroup: "Catalog",
            renderer: { detail: "product-external-ids" },
            detailLabelPath: "externalIdsLabel",
            listHidden: true,
            width: "md",
            mobile: { slot: "meta", priority: 85 },
          },
          validation: {
            read: z.array(externalIdOut),
            create: externalIdInputs.default([]),
            update: externalIdUpdate.optional(),
          },
        },
        {
          audit: false,
          key: "usdaUnavailable",
          column: true,
          kind: "boolean",
          nullable: true,
          control: { kind: "checkbox" },
          // Hidden by default via the page's `initialColumnVisibility` — this
          // was already declared `list: true` before this migration, but the
          // page never wired `createEntityDisplayColumns` up to render it.
          display: { columnGroup: "Food", detail: false, listHidden: true },
          validation: optionalVal(z.boolean().nullable()),
        },
        {
          audit: false,
          key: "stockTracked",
          column: true,
          kind: "boolean",
          nullable: true,
          control: { kind: "checkbox" },
          display: { columnGroup: "Stock", listHidden: true },
          // "intentional": a Product's own decision that matches its category
          // is still a decision, so bulk "Let Cubby decide" never clears it.
          resolution: {
            reset: { stockTracked: null },
            redundancy: "intentional",
            // ADR 0013: the Product's own decision, else its category's.
            inherit: { from: [{ path: "category.stockTracked" }] },
          },
          explanation: {
            ruleId: "product.effective-stock-tracking",
            description:
              "A Product's own stock-tracking decision wins; otherwise its Product Category's effective decision applies. With neither, the Product is undecided.",
            resolver: "field",
            projections: {
              list: "stockTracked",
              detail: "stockTracked",
              summary: "stockTracked",
            },
            sourceDependencies: [
              {
                path: "fields.stockTracked.current.assignment.value",
                label: "Product decision",
              },
              {
                path: "fields.stockTracked.current.controls.reset.preview.result.decision.outcome.value",
                label: "Category decision",
              },
              {
                path: "fields.stockTracked.result.decision.provenance.source",
                label: "Source category",
              },
            ],
          },
          validation: optionalVal(z.boolean().nullable()),
        },
        {
          audit: false,
          // Optional and independent of `stockTracked`: unset means undecided,
          // with no completeness check. It only informs project suggestions and
          // worklist filters; it never rewrites existing Expenses.
          key: "kind",
          column: { specialized: "enum:productKind" },
          kind: "enum",
          nullable: true,
          control: {
            kind: "select",
            options: selectControlOptions.productKind,
          },
          display: { columnGroup: "Catalog", listHidden: true },
          validation: optionalVal(productKindSchema.nullable()),
        },
        {
          audit: false,
          // Optional retail container noun (can, bottle, bag, carton, etc.)
          // used by shopping & inventory presentation. Unset falls back to
          // read-time derivation from unit mappings and product title; never
          // penalized by data-quality checks.
          key: "packageForm",
          column: { specialized: "enum:productPackageForm" },
          kind: "enum",
          nullable: true,
          control: {
            kind: "select",
            options: selectControlOptions.productPackageForm,
          },
          display: { columnGroup: "Catalog", listHidden: true },
          validation: optionalVal(productPackageFormSchema.nullable()),
        },
        {
          // An explicit member decision, never inferred from a placeholder
          // manufacturer such as "generic": that text also marks branded
          // Products whose maker was simply not filled in. Interchangeable
          // across sellers, not merely unbranded — an unbranded good with a real
          // listing stays checked. Drives `expected` on the brand, identifier and
          // Amazon ASIN checks (`checks/product.ts`), OR'd with the category's
          // effective `commodity` decision.
          key: "commodity",
          column: { defaultValue: false },
          kind: "boolean",
          description:
            "For interchangeable goods like loose produce, a brand or product code isn’t expected. A commodity category also turns this on.",
          control: { kind: "checkbox" },
          display: {
            columnGroup: "Catalog",
            columnLabel: "Commodity",
            listHidden: true,
          },
          validation: {
            read: z.boolean(),
            create: z.boolean().optional().default(false),
            update: z.boolean().optional(),
          },
        },
        {
          output: false,
          audit: false,
          // No editor `control`: the generic dialog shell renders the shared
          // photo-capture field itself for any intent whose roster includes
          // this key (`entity-edit-dialog-content.tsx`) — same convention as
          // meal/location's `pendingImageIds`.
          key: "pendingImageIds",
          kind: "identifier",
          reference: { entity: "image", multiple: true },
          validation: {
            read: null,
            create: z.array(imageShortcode).optional(),
            update: z.array(imageShortcode).optional(),
          },
        },
        {
          output: false,
          audit: false,
          key: "pendingImagePurposes",
          semanticRole: "attachment",
          kind: "json",
          validation: {
            read: null,
            create: z.record(imageShortcode, productImagePurpose).optional(),
            update: z.record(imageShortcode, productImagePurpose).optional(),
          },
        },
        {
          output: false,
          audit: false,
          key: "removeImageIds",
          kind: "identifier",
          reference: { entity: "image", multiple: true },
          validation: {
            read: null,
            create: null,
            update: z.array(imageShortcode).optional(),
          },
        },
        {
          output: false,
          audit: false,
          key: "imageOrder",
          semanticRole: "attachment",
          kind: "text",
          control: { kind: "specialized", renderer: "image-order" },
          provenance: {
            kind: "relation",
            sources: [{ entity: "image", relation: "images" }],
          },
          validation: {
            read: null,
            create: null,
            update: z.array(imageShortcode).optional(),
          },
        },
        readField("id", "identifier", productShortcode, {
          display: { list: false, renderer: { detail: "product-id" } },
        }),
        {
          key: "primaryGtin",
          kind: "text",
          nullable: true,
          display: {
            columnGroup: "Catalog",
            width: "sm",
            renderer: { detail: "product-primary-gtin" },
          },
          provenance: {
            kind: "derived",
            sources: [{ label: "Product identifiers" }],
          },
          explanation: {
            ruleId: "product.primary-gtin",
            description:
              "The primary barcode is selected from this product's normalized external identifiers.",
            readPath: "primaryGtin",
            sourceDependencies: [
              { path: "externalIds", label: "Product identifiers" },
            ],
          },
          validation: readOnly(storedGtin.nullable()),
        },
        hiddenField("labelImages", "json", z.array(productAttachmentImageOut)),
        galleryImagesField(
          "product",
          "Product",
          z.array(productAttachmentImageOut),
        ),
        {
          display: { detail: false, list: false },
          key: "pricing",
          storedKey: "readFacts",
          storedPath: ["pricing"],
          kind: "json",
          validation: {
            read: productPricingOut,
            publicRead: productPricingEvidence,
            create: null,
            update: null,
          },
        },
        {
          output: false,
          key: "unitPrice",
          kind: "json",
          nullable: true,
          // Display-only: the list query exposes no server sort for this value.
          display: {
            columnGroup: "Purchasing",
            labelPath: "unitPriceLabel",
            detailLabelPath: "unitPriceDetailLabel",
            width: "lg",
          },
          provenance: {
            kind: "derived",
            sources: [{ label: "Product price and unit mappings" }],
          },
          explanation: {
            ruleId: "product.unit-price",
            description:
              "Comparable unit price converts one natural unit through the product's conversion graph and effective item price. Services have no comparable unit price: charges may cover different periods, usage, or seats. Average charge is shown under Cost instead.",
            resolver: "productValuation",
            projections: {
              list: "unitPrice",
              detail: "unitPriceDetailLabel",
              summary: "unitPrice",
            },
            sourceDependencies: [
              {
                path: "category.feature",
                label: "Product accounting category",
              },
              {
                path: "price",
                label: "Selected valuation price",
              },
              {
                path: "unitPriceMappings",
                label: "Complete unit conversion graph",
              },
            ],
          },
        },
        {
          output: false,
          key: "food",
          storedKey: "food",
          kind: "json",
          nullable: true,
          label: "USDA Food",
          display: {
            columnGroup: "Food",
            detail: false,
            // Empty for everything that is not a USDA-linked food.
            listHidden: true,
            labelPath: "food.foodInfo.description",
            renderer: { list: "usda-food-link" },
            value: { kind: "record", entity: "usda-food" },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "usda-food" }],
          },
          explanation: {
            ruleId: "product.usda-food",
            description:
              "USDA food is the published lookup result for this product's explicit FDC identifier or normalized primary barcode. Its captured lookup shows which source was used.",
            projections: { list: "food", summary: "food" },
            sourceDependencies: [
              {
                path: "storedEvidence.fdcId",
                label: "Explicit FDC identifier",
              },
              {
                path: "storedEvidence.primaryGtin",
                label: "Primary normalized barcode",
              },
              { path: "storedEvidence.lookup", label: "Published USDA lookup" },
            ],
          },
          validation: readOnly(foodSummary.nullable()),
        },
        {
          output: false,
          key: "modelPresence",
          kind: "boolean",
          display: {
            columnGroup: "Catalog",
            listHidden: true,
            readPath: "modelPresence",
            format: "presence",
            valueOptions: [
              {
                value: "yes",
                label: "Has model",
                color: "neutral-status",
              },
              {
                value: "no",
                label: "No model",
                color: "neutral-status",
              },
            ],
            optionRole: "status",
            optionColor: "neutral-status",
          },
          provenance: { kind: "derived", sources: [{ entity: "product" }] },
          explanation: {
            ruleId: "product.model-presence",
            description:
              "Model present reports whether this product has a non-empty model value.",
            projections: { list: "modelPresence", summary: "modelPresence" },
            sourceDependencies: [{ path: "model", label: "Product model" }],
          },
        },
        {
          output: false,
          key: "upcPresence",
          kind: "boolean",
          display: {
            columnGroup: "Catalog",
            listHidden: true,
            readPath: "upcPresence",
            format: "presence",
            valueOptions: [
              {
                value: "yes",
                label: "Has UPC",
                color: "neutral-status",
              },
              {
                value: "no",
                label: "No UPC",
                color: "neutral-status",
              },
            ],
            optionRole: "status",
            optionColor: "neutral-status",
          },
          provenance: {
            kind: "derived",
            sources: [{ label: "Product identifiers" }],
          },
          explanation: {
            ruleId: "product.upc-presence",
            description:
              "UPC present reports whether the product has a primary normalized barcode.",
            projections: { list: "upcPresence", summary: "upcPresence" },
            sourceDependencies: [
              { path: "externalIds", label: "Product identifiers" },
            ],
          },
        },
        {
          output: false,
          key: "notesPresence",
          kind: "boolean",
          display: {
            columnGroup: "Catalog",
            listHidden: true,
            readPath: "notesPresence",
            format: "presence",
            valueOptions: [
              {
                value: "yes",
                label: "Has notes",
                color: "neutral-status",
              },
              {
                value: "no",
                label: "No notes",
                color: "neutral-status",
              },
            ],
            optionRole: "status",
            optionColor: "neutral-status",
          },
          provenance: { kind: "derived", sources: [{ entity: "product" }] },
          explanation: {
            ruleId: "product.notes-presence",
            description:
              "Notes present reports whether this product has non-empty notes.",
            projections: { list: "notesPresence", summary: "notesPresence" },
            sourceDependencies: [{ path: "notes", label: "Product notes" }],
          },
        },
        {
          output: false,
          key: "owners",
          storedKey: "ownership",
          storedPath: ["owners"],
          kind: "json",
          label: "Owner",
          display: {
            columnGroup: "Stock",
            columnLabel: "Owner",
            // Owner follows Where, ahead of catalog and price columns.
            listOrder: 4,
            width: "md",
            format: "resolvedList",
            emptyLabel: "Owner unknown",
            mobile: { slot: "meta", priority: 41 },
          },
          provenance: {
            kind: "derived",
            sources: [
              { entity: "inventory", relation: "inventory" },
              { label: "Recorded acquisition evidence" },
            ],
          },
          explanation: {
            evidence: { kind: "owners" },
            ruleId: "product.effective-owners",
            description:
              "Each live inventory entry's effective owner, Household or Unknown; a product with no inventory shows the owner its single acquisition would hand down.",
            sourceDependencies: [
              { path: "storedResult", label: "Published ownership snapshot" },
            ],
            projections: {
              list: "owners",
              detail: "owners",
              summary: "owners",
            },
          },
          validation: readOnly(resolvedListSchema.nullable()),
        },
        // Read-only, list-only computed values carried on `ProductListItem`
        // (never a stored `Product` column) — each needs the override
        // `productlist.tsx` supplies, because the entity declaration wins.
        {
          output: false,
          key: "expenseTotal",
          label: "Product expense total",
          description:
            "Sum of this Product's live Expenses, including refunds, disposals and planned lines. A Product in several groups contributes its whole total to each matching group.",
          kind: "number",
          display: {
            columnGroup: "Purchasing",
            columnBar: true,
            preview: true,
            listHidden: true,
            width: "sm",
            format: "signedCurrency",
            mobile: { slot: "trailing", priority: 5 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "expense", relation: "expenses" }],
          },
          explanation: {
            ruleId: "product.net-expense-basis",
            description:
              "Net basis is the sum of cost across this product's live expenses, including negative refund lines.",
            projections: { list: "expenseTotal", summary: "expenseTotal" },
            sourceDependencies: [
              { path: "expenseCount", label: "Live expense count" },
            ],
          },
          validation: readOnly(money),
        },
        {
          output: false,
          key: "sellers",
          description:
            "Vendors this Product was acquired from. Refunds on those acquisitions stay included. Planned lines, reimbursements and ambiguous counterparties do not establish a seller.",
          kind: "identifier",
          nullable: true,
          reference: { entity: "vendor", multiple: true },
          display: { emptyLabel: "No seller" },
        },
        {
          output: false,
          key: "componentCount",
          kind: "number",
          display: {
            columnGroup: "Stock",
            detail: false,
            // Zero except for kits and sets.
            listHidden: true,
            width: "sm",
            mobile: { slot: "meta", priority: 44 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "product", relation: "components" }],
          },
          explanation: {
            ruleId: "product.component-count",
            description:
              "The component count is the number of live component relationships for this product.",
            projections: { list: "componentCount", summary: "componentCount" },
          },
          validation: readOnly(z.number().int().nonnegative()),
        },
        {
          output: false,
          key: "servingAsLocations",
          kind: "number",
          // Nested under `quantityLedger.locationCount` on the list row — no
          // flat readKey reaches it, so it reads by path.
          display: {
            columnGroup: "Stock",
            detail: false,
            columnLabel: "As location",
            // Zero except for products installed as a location.
            listHidden: true,
            width: "sm",
            readPath: "quantityLedger.locationCount",
            format: "count",
            mobile: { slot: "meta", priority: 43 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "location", relation: "locations" }],
          },
          explanation: {
            ruleId: "product.in-service-location-count",
            description:
              "In service counts live locations whose installed product is this product.",
            resolver: "productQuantity",
            projections: {
              list: "quantityLedger.locationCount",
              summary: "quantityLedger.locationCount",
            },
            sourceDependencies: [
              {
                path: "quantityLedger.locationCount",
                label: "Installed location count",
              },
            ],
          },
        },
        {
          output: false,
          key: "ledgerExpectedQuantity",
          kind: "number",
          // Nested under `quantityLedger.expectedQuantity` on the list row; the
          // server-composed label discloses the ledger's unquantified lines
          // beside the number.
          display: {
            columnGroup: "Stock",
            detail: false,
            listHidden: true,
            readPath: "quantityLedger.expectedQuantity",
            labelPath: "ledgerExpectedQuantityLabel",
            width: "sm",
            mobile: { slot: "meta", priority: 45 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "expense", relation: "expenses" }],
          },
          explanation: {
            ruleId: "product.expected-quantity",
            description:
              "Expected quantity is the signed sum of product quantities on live expenses; incomplete quantity evidence is retained in the ledger status.",
            resolver: "productQuantity",
            projections: {
              list: "ledgerExpectedQuantity",
              summary: "ledgerExpectedQuantity",
            },
            sourceDependencies: [
              { path: "quantityLedger", label: "Expense quantity ledger" },
            ],
          },
          validation: readOnly(z.number()),
        },
        {
          output: false,
          key: "stockStatus",
          kind: "text",
          label: "Inventory status",
          display: { columnGroup: "Stock", listHidden: true, width: "md" },
          provenance: {
            kind: "derived",
            sources: [{ entity: "inventory", relation: "inventory" }],
          },
          explanation: {
            ruleId: "product.stock-context",
            description:
              "Recorded inventory, installed locations, stock-tracking policy and quantity history explain presence and supported gaps. Missing history never establishes disposal or consumption.",
            resolver: "productQuantity",
            readPath: "stockStatus",
            sourceDependencies: [
              { path: "stockStatusItems", label: "Inventory evaluation" },
              {
                path: "quantityLedger",
                label: "Quantity history and installed locations",
              },
              { path: "inventoryEntry", label: "Recorded inventory" },
            ],
          },
          validation: readOnly(z.string().nullish()),
        },
        {
          output: false,
          ...displayItemsField("stockStatusItems", "Inventory evaluation"),
          display: { list: false, detail: false },
        },
        {
          ...labelField(
            "ledgerExpectedQuantityLabel",
            "Expense quantity ledger",
          ),
          output: false,
        },
        {
          ...labelField(
            "quantityVarianceLabel",
            "Counted inventory and ledger",
          ),
          output: false,
        },
        {
          ...labelField("unitPriceLabel", "Product price and unit mappings"),
          output: false,
        },
        {
          ...labelField(
            "unitPriceDetailLabel",
            "Product accounting and unit mappings",
          ),
          output: false,
        },
        {
          ...labelField("externalIdsLabel", "Product identifiers"),
          output: false,
        },
        {
          ...labelField("attributesLabel", "Product attributes"),
          output: false,
        },
        {
          output: false,
          key: "quantityVariance",
          kind: "number",
          nullable: true,
          // Shelf minus ledger; the label is absent when the product isn't
          // stocked or its entries carry more than one unit.
          display: {
            columnGroup: "Stock",
            detail: false,
            listHidden: true,
            labelPath: "quantityVarianceLabel",
            width: "sm",
            mobile: { slot: "meta", priority: 44 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "expense", relation: "expenses" }],
          },
          explanation: {
            ruleId: "product.quantity-variance",
            description:
              "Variance is counted inventory minus expected expense-ledger quantity when both quantities are known.",
            resolver: "productQuantity",
            readPath: "quantityVariance",
            sourceDependencies: [
              { path: "onHandUnits", label: "Counted inventory units" },
              {
                path: "quantityLedger.expectedQuantity",
                label: "Expected ledger quantity",
              },
            ],
          },
          validation: readOnly(z.number().nullable()),
        },
        {
          output: false,
          key: "purchaseDate",
          kind: "date",
          nullable: true,
          // Default label would be "Purchase Date"; the list column has
          // always headed this "Purchase date".
          display: {
            columnGroup: "Purchasing",
            columnLabel: "Purchased",
            format: "plainDate",
            mobile: { slot: "meta", priority: 55 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "expense", relation: "expenses" }],
          },
          explanation: {
            ruleId: "product.acquisition-date",
            description:
              "Purchase date is the earliest acquisition date among this product's live positive-quantity expenses.",
            projections: { list: "purchaseDate", summary: "purchaseDate" },
            sourceDependencies: [
              { path: "expenseCount", label: "Live expense count" },
            ],
          },
          validation: readOnly(plainDate.nullable()),
        },
        {
          output: false,
          key: "expenseCount",
          kind: "number",
          display: {
            columnGroup: "Purchasing",
            columnBar: true,
            width: "sm",
            mobile: { slot: "meta", priority: 50, interactive: true },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "expense", relation: "expenses" }],
          },
          explanation: {
            ruleId: "product.expense-count",
            description:
              "Expense count is the number of live expenses linked to this product.",
            projections: { list: "expenseCount", summary: "expenseCount" },
          },
          validation: readOnly(z.number().int()),
        },
        {
          output: false,
          // Never its own column before this migration — a plain, generic,
          // hidden-by-default addition (same shape as the task entity's
          // `dueEndDate`/`sortOrder`), not part of the read-only cluster above.
          key: "onHandUnits",
          kind: "number",
          nullable: true,
          display: {
            columnGroup: "Stock",
            preview: true,
            detail: false,
            listHidden: true,
            mobile: { slot: "trailing", priority: 0 },
          },
          provenance: {
            kind: "derived",
            sources: [{ entity: "inventory", relation: "inventory" }],
          },
          explanation: {
            ruleId: "product.on-hand-units",
            description:
              "On-hand units combine inventory recorded in each units with installed locations; incompatible inventory units make the result unavailable.",
            resolver: "productQuantity",
            readPath: "onHandUnits",
            sourceDependencies: [
              { path: "inventoryEntry", label: "Recorded inventory" },
              {
                path: "quantityLedger.locationCount",
                label: "Installed locations",
              },
            ],
          },
          validation: readOnly(z.number().nullable()),
        },
        timestampField("createdAt", { detail: false, list: false }),
        timestampField("updatedAt", { detail: false, list: false }),
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
      ],

      rows: {
        spendingEvidence: {
          label: "Product Expense evidence",
          repository: {
            identity: { reference: "expense" },
            value: "number",
            seller: { reference: "vendor" },
            counterparty: { reference: "vendor" },
            sellerSpending: "boolean",
            unattributed: "boolean",
            planned: "boolean",
            reimbursement: "boolean",
          },
        },
        // The Emails associated with each line's Purchase (#2264).
        emailPurchaseLines: {
          label: "Email Purchase lines",
          repository: { email: { reference: "email" } },
        },
        sellerMemberships: {
          label: "Seller memberships",
          repository: { seller: { reference: "vendor" } },
        },
        barcodes: {
          label: "Barcodes",
          path: [{ edge: "EntityExternalId.entityId", direction: "incoming" }],
          where: { source: "gtin" },
        },
        identifiers: {
          label: "External identifiers",
          path: [{ edge: "EntityExternalId.entityId", direction: "incoming" }],
        },
        // Tasks whose effective subject is the product.
        subjectTasks: { label: "Tasks", relation: "tasks" },
      },
      // Stored derived values that are not list fields (ADR 0021).
      stored: {
        readFacts: {
          compute: "product.readFacts",
          snapshotSource: {
            table: "ProductReadSnapshot",
            value: "readFacts",
            computedAt: "readFactsComputedAt",
            decidedBy: "readFactsDecision",
            storage: "json",
            sort: "readFactsSort",
          },
          publishes: "derivedValue",
          resultSchema: productReadFacts,
          // Price facts only: stock, placement and ownership evidence are live.
          inputs: [
            ...PRODUCT_PRICING_INPUTS,
            // Service behavior inherits through category ancestors.
            // Rare taxonomy edits conservatively refresh the complete Product set.
            {
              table: "ProductCategory",
              match: { id: "id" },
              columns: ["parentId", "feature", "deletedAt"],
              targetWhere: { deletedAt: null },
            },
          ],
        },
        food: {
          compute: "product.food",
          snapshotSource: {
            table: "ProductReadSnapshot",
            value: "food",
            computedAt: "foodComputedAt",
            decidedBy: "foodDecision",
            storage: "json",
            sort: "foodSort",
          },
          publishes: "derivedValue",
          resultSchema: foodSummary.nullable(),
          inputs: [
            {
              table: "Product",
              match: { id: "id" },
              columns: ["fdc_id", "deletedAt"],
            },
            {
              table: "EntityExternalId",
              match: { entityId: "id" },
              where: { entityKind: "product" },
            },
          ],
        },
        ownership: {
          compute: "product.ownership",
          snapshotSource: {
            table: "ProductReadSnapshot",
            value: "ownership",
            computedAt: "ownershipComputedAt",
            decidedBy: "ownershipDecision",
            storage: "json",
            sort: "ownershipSort",
          },
          clock: "householdDay",
          publishes: "derivedValue",
          resultSchema: storedProductOwnership,
          inputs: PRODUCT_OWNERSHIP_INPUTS,
        },
        conversionCoverage: {
          compute: "product.conversionCoverage",
          inputs: [
            {
              table: "Product",
              match: { id: "id" },
              columns: ["price", "categoryId", "deletedAt"],
              path: [
                {
                  table: "EntityLink",
                  from: "fromEntityId",
                  to: "toEntityId",
                  where: { kind: "productComponent" },
                },
              ],
            },

            {
              table: "Ingredient",
              match: { id: "ingredientId" },
              columns: ["naKinds"],
            },
            {
              table: "EntityExternalId",
              match: { entityId: "id" },
              where: { entityKind: "product" },
            },
            {
              table: "ProductCategory",
              match: { id: "categoryId" },
              columns: ["name", "parentId", "feature", "deletedAt"],
            },
            {
              table: "Expense",
              match: { productId: "id" },
              columns: [
                "cost",
                "productQuantity",
                "lineKind",
                "future",
                "date",
                "deletedAt",
              ],
            },
            {
              table: "EntityLink",
              match: { fromEntityId: "id" },
              where: { kind: "productComponent" },
            },
            {
              table: "EntityLink",
              match: { toEntityId: "id" },
              where: { kind: "productComponent" },
            },
            {
              table: "Expense",
              match: { productId: "id" },
              columns: [
                "cost",
                "productQuantity",
                "lineKind",
                "future",
                "date",
                "deletedAt",
              ],
              path: [
                {
                  table: "EntityLink",
                  from: "fromEntityId",
                  to: "toEntityId",
                  where: { kind: "productComponent" },
                },
              ],
            },

            { table: "Product", match: { id: "id" } },
            { table: "ProductUnitMapping", match: { productId: "id" } },
          ],
        },
        listFacts: {
          compute: "product.listFacts",
          publishes: "ownTable",
          rebuildPhase: "facts",
          inputs: [
            {
              table: "Product",
              match: { id: "id" },
              columns: [
                "expectedQuantity",
                "stockTracked",
                "categoryId",
                "deletedAt",
              ],
            },
            {
              table: "ProductCategory",
              match: { id: "id" },
              columns: ["parentId", "feature", "deletedAt"],
              targetWhere: { deletedAt: null },
            },
            {
              table: "Expense",
              match: { productId: "id" },
              columns: [
                "productId",
                "purchaseId",
                "cost",
                "productQuantity",
                "lineKind",
                "date",
                "future",
                "deletedAt",
              ],
            },
            {
              table: "Purchase",
              match: { id: "id" },
              columns: ["date", "lifecycleDisposition", "deletedAt"],
              path: [{ table: "Expense", from: "purchaseId", to: "productId" }],
            },
            {
              table: "EntityExternalId",
              match: { entityId: "id" },
              where: { entityKind: "product" },
              columns: [
                "source",
                "kind",
                "externalId",
                "isPrimary",
                "deletedAt",
              ],
            },
            {
              table: "InventoryEntry",
              match: { productId: "id" },
            },
            {
              table: "Location",
              match: { id: "id" },
              columns: ["name", "deletedAt"],
              path: [
                {
                  table: "InventoryEntry",
                  from: "locationId",
                  to: "productId",
                },
              ],
            },
            {
              table: "Location",
              match: { productId: "id" },
              columns: ["productId", "deletedAt"],
            },
            {
              table: "EntityLink",
              match: { fromEntityId: "id" },
              where: { kind: "productComponent" },
            },
            {
              table: "EntityLink",
              match: { toEntityId: "id" },
              where: { kind: "productComponent" },
            },
          ],
          dependsOn: [
            {
              entity: "product",
              key: "listFacts",
              through: KIT_COMPONENT_LINK,
            },
          ],
        },
      },
      derived: {
        brandId: { type: "text" },
        brandName: { via: "brand.name" },
        // The first live stock location by name, across all inventory.
        location: { type: "text" },
        ingredient: { via: "ingredient" },
        // Orders by the category's full path, as its section headers read.
        categoryId: { type: "text" },
        // The effective price: the stored price, else the derived one. Stored
        // (ADR 0021): the kit walk is too slow to sort a page by.
        price: {
          type: "number",
          stored: {
            compute: "product.price",
            snapshotSource: {
              table: "ProductReadSnapshot",
              value: "price",
              computedAt: "priceComputedAt",
              decidedBy: "priceDecision",
              storage: "number",
              sort: "priceSort",
            },
            inputs: PRODUCT_PRICING_INPUTS,
            dependsOn: [
              { entity: "product", key: "price", through: KIT_COMPONENT_LINK },
            ],
          },
        },
        cost: {
          type: "number",
          stored: {
            compute: "product.cost",
            snapshotSource: {
              table: "ProductCostView",
              value: "value",
              computedAt: "computedAt",
              decidedBy: "decidedBy",
              sort: "sortNumber",
              view: true,
            },
            inputs: PRODUCT_PRICING_INPUTS,
          },
        },
        // The primary live GTIN, else the oldest.
        primaryGtin: { type: "text" },
        expenseTotal: { type: "number" },
        sellers: { via: "sellerMemberships.seller" },
        expenseCount: { type: "number" },
        // Live ledger SQL, so a member's own Expense or Inventory write
        // re-sorts and re-filters at once.
        ledgerExpectedQuantity: { type: "number" },
        quantityVariance: { type: "number" },
        // Shelf against ledger, only where stock and comparable ledger history
        // both exist; no value otherwise.
        quantityVarianceState: {
          type: "enum",
          options: [...productQuantityVarianceState.options],
        },
        purchaseDate: { type: "date" },
        stockLocation: { via: "inventory.location" },
        growsPlant: { via: "grows-plant" },
        servingAsLocations: { via: "locations" },
        components: { via: "components", icon: "stack" },
        containingKits: { via: "containing-kits", icon: "item" },
        // Filter-only values. Kit accounting, ownership reconciliation and
        // unknown quantity lines are live ledger SQL.
        upcPresence: { type: "boolean" },
        usdaKey: { type: "boolean" },
        image: { type: "boolean" },
        excludeFullyExited: { type: "boolean" },
        inventoryMultiplicity: { type: "boolean" },
        kitAccounting: { type: "boolean" },
        ownershipReconciliation: { type: "boolean" },
        conversionCoverage: { type: "boolean" },
        conversionTopology: { type: "boolean" },
        unitMappingQuality: { type: "boolean" },
        stockTrackedDecided: { type: "boolean" },
        miscBucket: { type: "boolean" },
        unknownQuantityLines: { type: "boolean" },
        priced: {
          type: "boolean",
          requiresResult: "price",
        },
        // Any of the product's barcodes, not only the primary its column shows.
        anyGtin: { via: "barcodes.externalId" },
        effectiveOwner: {
          predicate: "idMulti",
          requiresResult: "ownership",
          reason:
            "The effective owner is resolved from inventory and acquisition evidence outside SQL",
        },
        // The category's effective feature, inherited from its ancestors.
        categoryFeature: { via: "category.feature" },
        externalIdSource: { via: "identifiers.source" },
        // Both match on the same task, whose effective subject is the product.
        taskStatus: { via: "subjectTasks.status" },
        taskDue: { via: "subjectTasks.dueDate" },
        emailId: { via: "emailPurchaseLines.email" },
      },
      sort: {
        fields: [
          "createdAt",
          "updatedAt",
          "name",
          "brandId",
          "model",
          "primaryGtin",
          "categoryId",
          "fdc_id",
          "price",
          "notes",
          "location",
          "ingredient",
          "expenseTotal",
          "expenseCount",
          "ledgerExpectedQuantity",
          "quantityVariance",
          "quantityVarianceState",
          "purchaseDate",
          "related:product.projects",
          "related:product.vendors",
          "related:product.purchases",
        ],
      },
      grouping: [
        "categoryId",
        "brandId",
        "tags",
        "quantityVarianceState",
        "sellers",
      ],
      intents: {
        fields: {
          // The list's "New" dialog and the picker's "Create product" open
          // `capture`; for product that is the whole editor (as the retired
          // create page was), so classification, ingredient links, and unit
          // conversions can be set at creation instead of a second edit.
          capture: [...captureFields],
          full: ["acquisitionOrigin", ...captureFields],
          // The compact "Show product details" panel on quick-inventory-add
          // (a bespoke multi-entity form, not the generic editor): everything
          // `full` covers except identity (name/manufacturer render outside
          // this panel) and the fields owned by the shell's own image block.
          quickDetails: [
            "model",
            "notes",
            "categoryId",
            "barcode",
            "fdc_id",
            "expectedQuantity",
            "ingredientId",
            "unitMappings",
          ],
          identity: ["name", "aliases", "brandId", "model", "categoryId"],
          price: ["price"],
          stock: ["stockTracked"],
        },
        create: ["capture", "full"],
        update: ["full", "identity", "price", "stock"],
      },
    },
    fields: {
      embedded: [
        {
          path: ["labelImages"],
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
          path: ["category"],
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
        {
          path: ["servingAsLocations"],
          entity: "location",
          projections: ["detail", "mcpDetail"],
        },
        {
          path: ["servingAsLocations", "ancestors"],
          entity: "location",
          projections: ["detail", "mcpDetail"],
        },
        {
          path: ["inventoryEntry"],
          entity: "inventory",
          projections: ["list", "detail", "mcpList", "mcpDetail"],
        },
      ],

      mcpOutput: {
        module: "@cubby/schemas/product-raw-read",
        export: "rawProductMcpOutput",
      },
      mcpList: {
        module: "@cubby/schemas/product-raw-read",
        export: "rawProductMcpList",
      },
      mcpDetail: {
        module: "@cubby/schemas/product-raw-read",
        export: "rawProductMcpDetail",
      },
    },
    storage: {
      indexes: [
        // A Brand reuses a name across sizes and stated attributes (two years of
        // one bottling), so those are part of which Product a name means.
        {
          name: "Product_name_brandId_key",
          on: [
            "name",
            "brandId",
            // Hashed: attributes can outgrow a B-tree entry.
            { sql: "md5(coalesce({size}, '') || {attributes}::text)" },
          ],
          unique: true,
          where: "{deletedAt} IS NULL",
        },
        { on: ["createdAt"] },
        // No GIN on `aliases` (here, Ingredient, or Location): every alias filter
        // is `unnest(aliases) ILIKE`, which an array GIN cannot serve — those
        // index @>/&&/= ANY. EXPLAIN confirms a seq scan with a per-row SubPlan
        // either way, so the index was pure write cost.
        { trigram: "name" },
        // Pre-filter candidate Products for productBrandAliases via GIN trigram
        // `<%` instead of scanning every live Product on Vendor alias edits.
        {
          name: "Product_brand_basis_trgm_idx",
          on: [
            {
              sql: "(lower(coalesce({name}, '') || ' ' || coalesce({model}, '') || ' ' || coalesce({notes}, ''))) gin_trgm_ops",
            },
          ],
          using: "gin",
          fastupdate: false,
          where: "{deletedAt} IS NULL",
        },
        { on: ["name", "brandId"] },
      ],
      // Values come from the `kind` select options. Widening the value array
      // widens this CHECK: ship the migration before the code that writes it.
      checks: [
        { column: "kind", nullClause: true },
        { column: "packageForm", nullClause: true },
      ],
      relations: {
        ingredient: {
          field: "ingredientId",
          relationName: "ProductIngredient",
        },
        unitMappings: { many: "productUnitMappings" },
        mealFoodEntries: { many: "mealFoodEntry" },
        conversionCoverage: { one: "productConversionCoverage" },
        externalIds: {
          many: "entityExternalId",
          relationName: "productExternalIds",
        },
        inventoryEntry: { many: "inventoryEntry" },
        images: { many: "entityAttachment" },
        expenses: { many: "expense" },
        // Locations that ARE an instance of this product (a bin, tote, rack).
        // Distinct from `inventoryEntry`, which is stock held AT a location.
        locations: { many: "location" },
        // Cookbooks whose physical copy this product is. `many` only because
        // Drizzle models the reverse of a nullable FK that way — in practice
        // it's 0 or 1.
        cookbooks: { many: "cookbook" },
      },
    },
    filters: productFilters,
    search: {
      mode: "semantic",
      inputs: [
        ...imageDescriptionInputs("product"),
        {
          table: "EntityExternalId",
          match: { entityId: "id" },
          where: { entityKind: "product" },
        },
        { table: "Vendor", match: { id: "brandId" } },
        { table: "ProductCategory", match: { id: "categoryId" } },
        // A stated serving weight sets the calories a search hit shows.
        { table: "ProductUnitMapping", match: { productId: "id" } },
      ],
    },
    capabilities: {
      timeline: "custom",
      // `dataQuality asc` is the enrichment worklist: most missing checks first.
      // Identity applies to every Product, catalog-only included, so a named
      // catalog entry is assessed instead of reading as not assessed.
      dataQuality: {
        // Rows the stored evaluator reads beyond its own row (ADR 0021).
        inputs: [
          {
            table: "Product",
            match: { id: "id" },
            columns: ["price", "categoryId", "deletedAt"],
            path: [
              {
                table: "EntityLink",
                from: "fromEntityId",
                to: "toEntityId",
                where: { kind: "productComponent" },
              },
            ],
          },

          {
            table: "Vendor",
            match: { id: "id" },
            columns: ["deletedAt", "id"],
            path: [{ table: "Product", from: "brandId", to: "id" }],
          },
          ...attachedImageInputs([
            { table: "Vendor", from: "id", to: "id" },
            { table: "Product", from: "brandId", to: "id" },
          ]),
          {
            table: "Cookbook",
            match: { productId: "id" },
            columns: ["deletedAt"],
          },
          {
            table: "Device",
            match: { productId: "id" },
            columns: ["deletedAt"],
          },
          { table: "ImportSourceProduct", match: { productId: "id" } },
          {
            table: "Location",
            match: { productId: "id" },
            columns: ["deletedAt"],
          },
          {
            table: "MealFoodEntry",
            match: { productId: "id" },
            columns: ["deletedAt"],
          },
          {
            table: "Planting",
            match: { sourceProductId: "id" },
            columns: ["deletedAt"],
          },
          {
            table: "Task",
            match: { subjectProductId: "id" },
            columns: ["deletedAt"],
          },
          {
            table: "WishlistItem",
            match: { productId: "id" },
            columns: ["deletedAt"],
          },
          {
            table: "ShipmentItem",
            match: { productId: "id" },
          },
          {
            table: "Shipment",
            match: { id: "id" },
            columns: ["deletedAt"],
            path: [
              { table: "ShipmentItem", from: "shipmentId", to: "productId" },
            ],
          },
          {
            table: "PhotoGroupProposal",
            match: { productId: "id" },
            columns: ["state"],
          },
          {
            table: "EntityLink",
            match: { toEntityId: "id" },
            where: { kind: "projectTool" },
          },
          {
            table: "Purchase",
            match: { id: "id" },
            columns: ["vendorId", "deletedAt", "lifecycleDisposition"],
            path: [{ table: "Expense", from: "purchaseId", to: "productId" }],
          },
          {
            table: "Purchase",
            match: { id: "id" },
            columns: ["vendorId", "deletedAt", "lifecycleDisposition"],
            path: [
              {
                table: "EntityLink",
                from: "fromEntityId",
                to: "toEntityId",
                where: { kind: "purchaseProduct" },
              },
            ],
          },
          // A kit Purchase's cancellation/restoration changes its nested components' effective pricing.
          {
            table: "Purchase",
            match: { id: "id" },
            columns: ["deletedAt", "lifecycleDisposition"],
            path: [
              { table: "Expense", from: "purchaseId", to: "productId" },
              {
                table: "EntityLink",
                from: "fromEntityId",
                to: "toEntityId",
                where: { kind: "productComponent" },
                recursive: { maxDepth: 4 },
              },
            ],
          },
          {
            table: "Vendor",
            match: { id: "id" },
            columns: ["name", "deletedAt"],
            path: [
              { table: "Purchase", from: "vendorId", to: "id" },
              { table: "Expense", from: "purchaseId", to: "productId" },
            ],
          },

          { table: "InventoryEntry", match: { productId: "id" } },
          { table: "Expense", match: { productId: "id" } },
          // A kit's acquisition lines price its components.
          {
            table: "Expense",
            match: { productId: "id" },
            path: [
              { table: "EntityLink", from: "fromEntityId", to: "toEntityId" },
            ],
          },
          {
            table: "EntityLink",
            match: { fromEntityId: "id" },
            where: { kind: "productComponent" },
          },
          {
            table: "EntityLink",
            match: { toEntityId: "id" },
            where: { kind: "productComponent" },
          },
          {
            table: "EntityExternalId",
            match: { entityId: "id" },
            where: { entityKind: "product" },
          },
          {
            table: "EntityLink",
            match: { toEntityId: "id" },
            where: { kind: "purchaseProduct" },
          },
          { table: "ProductCategory", match: { id: "categoryId" } },
          {
            table: "Ingredient",
            match: { id: "ingredientId" },
            columns: ["deletedAt"],
          },
          { table: "ProductUnitMapping", match: { productId: "id" } },
          // A cutout counts only for the current bytes of an attached photo.
          {
            table: "Image",
            match: { id: "id" },
            columns: ["sha256"],
            path: [
              {
                table: "EntityAttachment",
                from: "imageId",
                to: "entityId",
                where: { entityKind: "product" },
              },
            ],
          },
          {
            table: "ImageDerivative",
            match: { imageId: "id" },
            path: [
              {
                table: "EntityAttachment",
                from: "imageId",
                to: "entityId",
                where: { entityKind: "product" },
              },
            ],
          },
          {
            table: "NeedsYouQuestion",
            match: { primaryEntityId: "id" },
            columns: ["status", "primaryEntity", "primaryEntityId"],
            where: { primaryEntity: "product" },
          },
          {
            table: "NeedsYouQuestion",
            match: { secondaryEntityId: "id" },
            columns: ["status", "secondaryEntity", "secondaryEntityId"],
            where: { secondaryEntity: "product" },
          },
        ],
        exceptions: true,
        listOrder: 7,
        checks: [
          {
            id: "product_orphaned",
            satisfiedLabel: "Retaining evidence recorded",
            placement: { section: "ownership" },
            facet: "integrity",
            kind: "defect",
            scoring: "unscored",
            exceptions: "forbidden",
            label: "Unused product",
            message:
              "No live inventory, ingredient, composition, or other retaining evidence uses this Product.",
          },
          {
            id: "product_name",
            satisfiedLabel: "Name recorded",
            placement: { field: "name" },
            facet: "identity",
            kind: "defect",
            exceptions: "forbidden",
            label: "Name",
            message: "Product name is blank.",
          },
          {
            id: "product_brand",
            satisfiedLabel: "Brand recorded",
            placement: { field: "brandId" },
            facet: "identity",
            label: "Brand",
            message: "Brand is not recorded.",
          },
          {
            id: "product_external_id",
            satisfiedLabel: "Identifier recorded",
            placement: { field: "externalIds" },
            facet: "identity",
            tier: "polish",
            label: "Identifier",
            message: "No model or external identifier is recorded.",
          },
          {
            id: "product_category",
            satisfiedLabel: "Category recorded",
            placement: { field: "categoryId" },
            facet: "identity",
            tier: "essential",
            label: "Category",
            message: "No live product category is recorded.",
          },
          {
            id: "product_price",
            satisfiedLabel: "Valuation price available",
            placement: { field: "price" },
            facet: "ledger",
            label: "Price",
            message: "Stocked product has no price to value it by.",
          },
          {
            id: "product_image",
            satisfiedLabel: "Image attached",
            placement: { section: "images" },
            facet: "provenance",
            label: "No image (stocked)",
            message: "No product image is attached.",
          },
          {
            id: "product_cutout",
            satisfiedLabel: "Cutout available",
            placement: { section: "images" },
            facet: "provenance",
            tier: "polish",
            label: "No cutout",
            message: "No product photo has a transparent cutout.",
          },
          {
            id: "amazon_asin",
            satisfiedLabel: "Amazon ASIN recorded",
            placement: { field: "externalIds" },
            facet: "provenance",
            tier: "polish",
            label: "Amazon ASIN",
            message: "Amazon-linked product has no Amazon ASIN.",
          },
          {
            id: "product_unpurchased",
            satisfiedLabel: "Acquisition evidence recorded",
            placement: { section: "purchases" },
            facet: "provenance",
            tier: "polish",
            label: "Not purchased",
            message: "Stocked product has no Purchase or acquiring Expense.",
          },
          {
            id: "product_nutrition",
            satisfiedLabel: "Nutrition recorded",
            placement: { field: "fdc_id" },
            facet: "identity",
            label: "Nutrition",
            message:
              "Ingredient-linked product has no USDA food or label nutrition.",
          },
          {
            id: "product_package_size",
            satisfiedLabel: "Package size recorded",
            placement: { section: "unit-mappings" },
            facet: "ledger",
            label: "Package size",
            message:
              "Priced ingredient-linked product has no unit mapping to convert package price.",
          },
          {
            id: "product_whole_unit_mapping",
            satisfiedLabel: "Count mapping fits a single item",
            placement: { section: "unit-mappings" },
            facet: "integrity",
            kind: "defect",
            scoring: "unscored",
            label: "Package mapped as whole",
            message:
              'A packaged product maps "whole" to a package weight or volume. "whole" is a count unit shared by every product of the ingredient, so a recipe line like "2 bay leaves" weighs and prices as two jars. Map the package as "1 each" instead.',
          },
          {
            id: "product_manual_kcal_mapping",
            satisfiedLabel: "Energy comes from nutrition data",
            placement: { section: "unit-mappings" },
            facet: "integrity",
            kind: "defect",
            scoring: "unscored",
            label: "Manual calorie mapping",
            message:
              'A unit mapping converts to kcal directly. It bypasses USDA and label nutrition, and a typo such as "1 g = 0.0001 kcal" silently rewrites the energy of every recipe that uses this product. Remove it and record label nutrition or a USDA food.',
          },
          {
            id: "product_food_ingredient",
            satisfiedLabel: "Ingredient linked",
            placement: { field: "ingredientId" },
            facet: "identity",
            label: "Ingredient",
            message: "Food product has no linked ingredient.",
          },
          {
            id: "product_needs_you",
            satisfiedLabel: "No open questions",
            placement: { field: "name" },
            facet: "integrity",
            kind: "defect",
            exceptions: "forbidden",
            label: "Open question",
            message:
              "An open question for a household member needs a decision on this product.",
          },
        ],
      },
      images: {
        storage: "gallery",
        excludedDisplayPurpose: "label",
        preserveGalleryProjection: true,
        displaySources: [
          { relationPath: ["brand"], sourceClass: "brand-mark" },
        ],
        ingress: [
          { kind: "self", routeId: "product-self" },
          { kind: "createSelf", routeId: "product-new", enabled: true },
        ],
        routing: {
          category: "home",
          candidateFields: ["name", "brandName", "model"],
          temporalFields: [],
          lifecycleFilters: [],
          signals: {
            ocrFields: ["name", "brandName", "model"],
            classifierLabels: ["container"],
          },
          abstention: { minimumScore: 0.72, minimumMargin: 0.12 },
          // Empty path = the Product's own gallery photos (inventory photos attach to the
          // Product); label-purpose attachments are excluded by the matcher.
          visualEvidence: [
            { relationPath: [], priority: 1, ordering: "newest" },
          ],
        },
      },
      delete: { mode: "soft", bulk: true },
      merge: true,
      // Receipt lines name products loosely; a miss is the caller's decision
      // (create, merge, or pick a candidate), never an automatic row.
      resolve: {
        match: ["name", "aliases"],
        createMissing: false,
        candidates: 3,
      },
    },
    extensions: {
      relatednessSignals: [
        { kind: "semantic", label: "Similar meaning", weight: 1, limit: 8 },
        {
          kind: "scalarOverlap",
          label: "Shared tag",
          field: "tags",
          popularityCap: 24,
          scoring: "displayOnly",
        },
      ],
      ports: {
        reports: true,
        fieldEnvelope: {
          module: "~/domains/product/server/repo/field-envelope",
          export: "projectProductFieldEnvelopes",
          dependencies: {
            cost: ["price"],
            unitPrice: ["price"],
            unitPriceLabel: ["price"],
            unitPriceDetailLabel: ["price"],
          },
        },
        repository: "~/domains/product/server/repo/repository",
        timeline: {
          module: "~/domains/product/server/repo/movement-timeline",
          export: "productTimeline",
        },
      },
    },
  },
  productReadSchemas,
);

export default defineEntity(
  definition,
  (r) => [
    // The Emails behind the Purchases on this Product's lines (#2264).
    r
      .derived("email", "many", "productId", [
        "ImportSourceOrder",
        "Decision",
        "OrderMailEvent",
        "Expense",
      ])
      .named("emails", "Emails"),
    r.field("categoryId").named("category", "Classification"),
    r.field("growsPlantId").named("grows-plant", "Grows plant"),
    r.link("productArtist", "outgoing").named("artists", "Artists"),
    r
      .link("projectTool", "incoming")
      .named("project-uses", "Used on projects", {
        view: {
          key: "usedOnProjects",
          columnGroup: "Work",
          filterPrefix: "usedOnProject",
          inverseKey: "project.usedTools",
        },
      }),
    r
      .path("vendor", "many", [
        { edge: "Expense.productId", direction: "incoming" },
        { edge: "Expense.purchaseId", direction: "outgoing" },
        { edge: "Purchase.vendorId", direction: "outgoing" },
      ])
      .named("vendors", "Vendors", {
        view: {
          columnGroup: "Purchasing",
          inverseKey: "vendor.products",
        },
      }),
    r
      .path("project", "many", [
        { edge: "Expense.productId", direction: "incoming" },
        { edge: "Expense.projectId", direction: "outgoing" },
      ])
      .named("purchased-projects", "Projects", {
        view: {
          key: "projects",
          columnGroup: "Work",
          inverseKey: "project.purchasedProducts",
        },
      }),
    r
      .path("purchase", "many", [
        { edge: "Expense.productId", direction: "incoming" },
        { edge: "Expense.purchaseId", direction: "outgoing" },
      ])
      .named("purchases", "Purchases", {
        view: { columnGroup: "Purchasing", order: "newest" },
        sourceKey: "expense",
        list: {
          rowSchema: {
            module: "@cubby/schemas/purchase",
            export: "productPurchaseOut",
          },
          adapter: {
            module: "~/domains/purchase/server/repo/purchase-products",
            export: "productPurchasesRelationAdapter",
          },
        },
        sources: [
          r
            .link("purchaseProduct", "incoming")
            .source("explicit", "Explicit purchase link"),
        ],
      }),
    r
      .path("expense", "many", [
        { edge: "Expense.productId", direction: "incoming" },
      ])
      .named("expenses", "Expenses", {
        view: { columnGroup: "Purchasing", order: "newest" },
      }),
    r
      .path("inventory", "many", [
        { edge: "InventoryEntry.productId", direction: "incoming" },
      ])
      .named("inventory", "Inventory", {
        view: {
          columnGroup: "Stock",
          order: "newest",
          filterPrefix: "relatedInventory",
        },
      }),
    r
      .path("task", "many", [
        { edge: "Task.subjectProductId", direction: "incoming" },
      ])
      .named("tasks", "Tasks", {
        view: { columnGroup: "Work", order: "task" },
      }),
    r
      .path("meal", "many", [
        { edge: "MealFoodEntry.productId", direction: "incoming" },
        { edge: "MealFoodEntry.mealId", direction: "outgoing" },
      ])
      .named("meals", "Eaten at meals", {
        view: {
          columnGroup: "Food",
          order: "newest",
          inverseKey: "meal.foodProducts",
        },
      }),
    r
      .path("ledgerParty", "many", [
        { edge: "MealFoodEntry.productId", direction: "incoming" },
        { edge: "MealFoodEntry.ledgerPartyId", direction: "outgoing" },
      ])
      .named("eaters", "Eaten by", {
        view: { columnGroup: "Food", filterPrefix: "eater" },
      }),
    r
      .path("location", "many", [
        { edge: "Location.productId", direction: "incoming" },
      ])
      .named("locations", "Serving as locations"),
    r.images(),
    r.link("productComponent", "outgoing").named("components", "Components", {
      empty: "This isn't a kit yet — no components added.",
      sourceKey: "explicit",
      mutation: {
        source: "explicit",
        itemSchema: {
          module: "@cubby/schemas/common",
          export: "productComponentRelationItemSchema",
        },
        rowSchema: {
          module: "@cubby/schemas/product-components",
          export: "productComponentOut",
        },
        adapter: {
          module: "~/domains/product/server/repo/product-components",
          export: "productComponentsRelationAdapter",
        },
        audiences: ["browser", "mcp"],
      },
    }),
    r
      .link("productComponent", "incoming")
      .named("containing-kits", "Containing kits", {
        empty: "Not used as a component in any kit yet.",
        sourceKey: "explicit",
      }),
    r
      .external("usda-food", "usda", [
        "EntityExternalId.externalId",
        "Product.fdc_id",
      ])
      .named("usda-food", "USDA food"),
  ],
  readSchemas,
);

export { readSchemas };
