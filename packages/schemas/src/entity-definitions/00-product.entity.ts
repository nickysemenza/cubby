import { defineEdge } from "./edges";
import { galleryImagesField } from "./image-fields";
import { historicalDateRangePresets } from "../date-range";
import { aliasList, readOnly, timestampField } from "./field-policy";
import { PRODUCT_OWNERSHIP_INPUTS } from "./ownership-inputs";
import { storedProductOwnership } from "@cubby/schemas/inventory-ownership";
import { PRODUCT_PRICING_INPUTS } from "./product-pricing-inputs";
import {
  attachedImageInputs,
  imageDescriptionInputs,
} from "./image-description-inputs";
import {
  productPrimaryPlacement,
  productReadSchemas,
  productReadFacts,
} from "../product-read-fields";
import { productChildren } from "../child-tables/product.js";
import { defineEntity, defineEntityModel } from "./definition.js";
import {
  CURRENT_MEMBER_FILTER,
  OWNER_FILTER_HOUSEHOLD,
  OWNER_FILTER_UNKNOWN,
} from "@cubby/shared";
import { plainDate } from "@cubby/schemas/base-entity";
import { valueCollectionPatch } from "@cubby/schemas/entity-collection";
import {
  externalIdInputs,
  externalIdOut,
  externalIdUpdate,
  gtin,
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
import { money } from "@cubby/schemas/money";
import { resolvedListSchema } from "@cubby/schemas/field-resolution";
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
import { fdcId, foodSummary } from "@cubby/usda";
import { FILTER_ANY, FILTER_NONE } from "../filter-sentinel-fields.js";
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
import { productKindSchema } from "../product-fields";
import { labelField, displayItemsField } from "./label-field";
import { selectControlOptions } from "./select-control-options";
export const { definition, readSchemas } = defineEntityModel(
  {
    key: "product",
    edges: [
      defineEdge({
        key: "Cookbook.productId",
        from: "cookbook",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.Cookbook.productId",
          from: "product",
          to: "cookbook",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "Cookbook.productId",
          constrained: true,
        },
        ownership: {
          kind: "entity",
          entity: "cookbook",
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
          label: "cookbooks",
          description:
            "A Cookbook whose physical copy this Product is — the book on the shelf behind the imported EPUB. Deleting the Product leaves the cookbook and its recipes intact; only the shelf link goes.",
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
                code: "block-live-cookbook-copy",
                effect: "block",
                description:
                  "A product that is a cookbook's physical copy can't be deleted — unlink the cookbook first. Blocking rather than clearing the link because the policy vocabulary has no set-null effect, and a soft-delete here would take the cookbook and every recipe it imported with it.",
                reason: "PRODUCT_HAS_COOKBOOKS",
                label: "cookbooks",
              },
              handler: {
                module: "~/server/domains/product/repo/crud",
                export: "refuseProductDeletion",
                argument: "Cookbook.productId",
              },
              order: 0,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-to-survivor",
                effect: "repoint",
                description:
                  "A Cookbook whose physical copy was merged away re-points onto the survivor, the same plain repoint as a Location. Nothing dedupes: a survivor claimed by two cookbooks is odd but not destructive, and refusing the merge over it would be worse than letting the operator unlink one.",
              },
              handler: null,
              order: 0,
            },
          },
        },
      }),
      defineEdge({
        key: "Location.productId",
        from: "location",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.Location.productId",
          from: "product",
          to: "location",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "Location.productId",
          constrained: true,
        },
        ownership: {
          kind: "entity",
          entity: "location",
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
          label: "locations",
          description:
            "A Location that IS an instance of this Product — the bin, tote or rack itself, not stock held in it. Deleting the Product would leave a `furniture` location (whose type only means an instance of a Product) with no identity at all.",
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
                code: "block-live-location-identity",
                effect: "block",
                description:
                  "A product that a location IS can't be deleted — a linked location carries no `type` of its own, so orphaning it would leave it with no identity at all.",
                reason: "PRODUCT_HAS_LOCATIONS",
                label: "locations",
              },
              handler: {
                module: "~/server/domains/product/repo/crud",
                export: "refuseProductDeletion",
                argument: "Location.productId",
              },
              order: 1,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-to-survivor",
                effect: "repoint",
                description:
                  "Locations that ARE a merged product re-point onto the survivor. A plain repoint, not a fold: many locations legitimately share one SKU (twelve bins can all be the same tote), so there is no slot to collide on.",
              },
              handler: null,
              order: 1,
            },
          },
        },
      }),
      defineEdge({
        key: "InventoryEntry.productId",
        from: "inventory",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.InventoryEntry.productId",
          from: "product",
          to: "inventory",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "InventoryEntry.productId",
          constrained: true,
        },
        ownership: {
          kind: "entity",
          entity: "inventory",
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
          role: "acquisition",
          label: "inventory entries",
          description:
            "A shelf or bin count of this product currently on hand — proof it was actually acquired, not just cataloged.",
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
                code: "block-live-inventory",
                effect: "block",
                description:
                  "A product still on a shelf can't be deleted — empty the inventory first.",
                reason: "PRODUCT_HAS_INVENTORY",
                label: "inventory entries",
              },
              handler: {
                module: "~/server/domains/product/repo/crud",
                export: "refuseProductDeletion",
                argument: "InventoryEntry.productId",
              },
              order: 2,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-or-sum-same-location",
                effect: "move-dedupe",
                description:
                  "A merged product's stock moves onto the survivor; entries in a location the survivor already stocks are summed into the survivor's entry and the absorbed one is soft-deleted.",
              },
              handler: {
                module: "~/server/domains/product/repo/merge",
                export: "productMergeEdgeHandlers",
                member: "foldInventory",
              },
              order: 2,
            },
          },
        },
      }),
      defineEdge({
        key: "Task.subjectProductId",
        from: "task",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.Task.subjectProductId",
          from: "product",
          to: "task",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "Task.subjectProductId",
          constrained: true,
        },
        ownership: {
          kind: "entity",
          entity: "task",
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
          label: "tasks referencing them",
          description:
            "Durable work history performed on this product (e.g. a repair or maintenance task); deleting the subject would leave that history nameless.",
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
                code: "block-live-task-subject",
                effect: "block",
                description:
                  "A product that is the subject of work history can't be deleted — the task would be left nameless.",
                reason: "PRODUCT_HAS_TASKS",
                label: "tasks referencing them",
              },
              handler: {
                module: "~/server/domains/product/repo/crud",
                export: "refuseProductDeletion",
                argument: "Task.subjectProductId",
              },
              order: 3,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-to-survivor",
                effect: "repoint",
                description:
                  "Work history whose subject was a merged product re-points onto the survivor.",
              },
              handler: null,
              order: 3,
            },
          },
        },
      }),
      defineEdge({
        key: "Expense.productId",
        from: "expense",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.Expense.productId",
          from: "product",
          to: "expense",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "Expense.productId",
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
          role: "acquisition",
          label: "expenses",
          description:
            "A spend-ledger line recording money spent acquiring this product — the source of its net cost and owned/sold window; an orphaned product would silently corrupt that derivation with no restore path.",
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
                code: "block-live-expense",
                effect: "block",
                description:
                  "A product with ledger spend can't be deleted — net cost and the owned/sold window derive from those rows.",
                reason: "PRODUCT_HAS_EXPENSES",
                label: "expenses",
              },
              handler: {
                module: "~/server/domains/product/repo/crud",
                export: "refuseProductDeletion",
                argument: "Expense.productId",
              },
              order: 4,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-live-fk-with-audit",
                effect: "repoint",
                description:
                  "A merged product's ledger lines are re-pointed onto the survivor, logged to the audit trail — net cost and the owned/sold window derive from them.",
              },
              handler: {
                module: "~/server/domains/product/repo/merge",
                export: "productMergeEdgeHandlers",
                member: "moveExpenses",
              },
              order: 4,
            },
          },
        },
      }),
      defineEdge({
        key: "Planting.sourceProductId",
        from: "planting",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.Planting.sourceProductId",
          from: "product",
          to: "planting",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "Planting.sourceProductId",
          constrained: true,
        },
        ownership: {
          kind: "entity",
          entity: "planting",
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
          label: "source products",
          description:
            "A planting can retain the seed packet, seedling, or plant it came from.",
          liveness: {
            kind: "allow-target-deleted",
            reason:
              "Planting provenance retains its recorded source Product through a merge tombstone.",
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
                code: "block-garden-source",
                effect: "block",
                description:
                  "A planting retains its source product for growing history.",
                reason: "CONSTRAINT_VIOLATION",
                label: "garden plantings",
              },
              handler: {
                module: "~/server/domains/product/repo/crud",
                export: "refuseProductDeletion",
                argument: "Planting.sourceProductId",
              },
              order: 5,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "preserve-garden-source",
                effect: "preserve",
                description:
                  "Planting provenance retains the merged product tombstone rather than rewriting its recorded source.",
              },
              handler: null,
              order: 5,
            },
          },
        },
      }),
      defineEdge({
        key: "Device.productId",
        from: "device",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.Device.productId",
          from: "product",
          to: "device",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "Device.productId",
          constrained: true,
        },
        ownership: {
          kind: "entity",
          entity: "device",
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
          label: "devices",
          description: "A device whose physical hardware is this Product.",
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
                code: "clear-hardware",
                effect: "detach",
                description:
                  "Deleting a product clears any device's hardware link rather than blocking the delete — a device survives as one with no linked hardware.",
              },
              handler: null,
              order: 6,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-to-survivor",
                effect: "repoint",
                description:
                  "A device whose hardware was merged away re-points onto the survivor, the same plain repoint as a Location or Cookbook.",
              },
              handler: null,
              order: 6,
            },
          },
        },
      }),
      defineEdge({
        key: "ImportSourceProduct.productId",
        from: "row:ImportSourceProduct",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.ImportSourceProduct.productId",
          from: "product",
          to: "row:ImportSourceProduct",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "ImportSourceProduct.productId",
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
          label: "original order lines",
          description:
            "Retained original-line bindings and immutable capture identities retain the canonical Product without implying an inventory movement or financial amount.",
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
                code: "block-original-order-evidence",
                effect: "block",
                description:
                  "A Product identified by a retained original order line cannot be deleted; a supported Product merge preserves that evidence.",
                reason: "CONSTRAINT_VIOLATION",
                label: "original order lines",
              },
              handler: {
                module: "~/server/domains/product/repo/crud",
                export: "refuseProductDeletion",
                argument: "ImportSourceProduct.productId",
              },
              order: 7,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-original-order-evidence",
                effect: "repoint",
                description:
                  "Original order-line bindings follow the surviving Product while their retained extraction and checksum remain unchanged.",
              },
              handler: null,
              order: 7,
            },
          },
        },
      }),
      defineEdge({
        key: "MealFoodEntry.productId",
        from: "row:MealFoodEntry",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.MealFoodEntry.productId",
          from: "product",
          to: "row:MealFoodEntry",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "MealFoodEntry.productId",
          constrained: true,
        },
        ownership: {
          kind: "column",
          column: "MealFoodEntry.mealId",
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
          label: "meal food entries",
          description:
            "A recorded product amount whose nutrition is recalculated from the current product source while its entered quantity remains fixed.",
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
                code: "block-live-meal-food-entry",
                effect: "block",
                description:
                  "A product used by a live meal food entry can't be deleted because the recorded grams depend on that product's nutrition source.",
                reason: "CONSTRAINT_VIOLATION",
                label: "meal food entries",
              },
              handler: {
                module: "~/server/domains/product/repo/crud",
                export: "refuseProductDeletion",
                argument: "MealFoodEntry.productId",
              },
              order: 8,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-meal-food-entries",
                effect: "repoint",
                description:
                  "Recorded meal food entries move onto the surviving product while their gram amounts remain fixed.",
              },
              handler: null,
              order: 8,
            },
          },
        },
      }),
      defineEdge({
        key: "ProductUnitMapping.productId",
        from: "row:ProductUnitMapping",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.ProductUnitMapping.productId",
          from: "product",
          to: "row:ProductUnitMapping",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "ProductUnitMapping.productId",
          constrained: true,
        },
        ownership: {
          kind: "column",
          column: "ProductUnitMapping.productId",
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
          label: "unit mappings",
          description:
            "A hand-entered conversion (volume ↔ weight ↔ price) for this product; authored data, not evidence of purchase.",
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
                  "Hand-entered unit conversions are soft-deleted with the product.",
              },
              handler: null,
              order: 9,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-or-discard-conflicting-conversion",
                effect: "move-dedupe",
                description:
                  "A merged product's hand-entered unit conversions move onto the survivor; one stating a unit pair the survivor already states is dropped — silently when the ratio agrees, and named in the audit trail when it disagrees.",
              },
              handler: {
                module: "~/server/domains/product/repo/merge",
                export: "productMergeEdgeHandlers",
                member: "foldUnitMappings",
              },
              order: 9,
            },
          },
        },
      }),
      defineEdge({
        key: "product/EntityAttachment.entityId",
        from: "row:EntityAttachment",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.EntityAttachment.entityId",
          from: "product",
          to: "row:EntityAttachment",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "EntityAttachment.entityId",
          constrained: true,
          partition: {
            column: "EntityAttachment.entityKind",
            value: "product",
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
          label: "product photos",
          description:
            "A photo or manual attachment for this product; says nothing about ownership.",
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
                  "Image associations are soft-deleted with the product, and each file is\n      deleted too unless something else still references it.",
              },
              handler: null,
              order: 10,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "move-dedupe-shared-image",
                effect: "move-dedupe",
                description:
                  "A merged product's image associations move onto the survivor, skipping any image already attached to it.",
              },
              handler: {
                module: "~/server/domains/product/repo/merge",
                export: "productMergeEdgeHandlers",
                member: "moveImages",
              },
              order: 10,
            },
          },
        },
      }),
      defineEdge({
        key: "ProductConversionCoverage.productId",
        from: "row:ProductConversionCoverage",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.ProductConversionCoverage.productId",
          from: "product",
          to: "row:ProductConversionCoverage",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "ProductConversionCoverage.productId",
          constrained: true,
        },
        ownership: {
          kind: "column",
          column: "ProductConversionCoverage.productId",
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
          label: "conversion coverage projections",
          description:
            "A rebuildable conversion-graph projection owned by this product.",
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
                code: "hard-delete-conversion-projection",
                effect: "hard-delete",
                description:
                  "The rebuildable conversion coverage projection is deleted with the product.",
              },
              handler: null,
              order: 11,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "discard-rebuildable-projection",
                effect: "hard-delete",
                description:
                  "Absorbed products' conversion projections are discarded; the survivor is marked stale and rebuilt from the merged graph.",
              },
              handler: {
                module: "~/server/domains/product/repo/merge",
                export: "productMergeEdgeHandlers",
                member: "discardConversionCoverage",
              },
              order: 11,
            },
          },
        },
      }),
      defineEdge({
        key: "PhotoGroupProposal.productId",
        from: "row:PhotoGroupProposal",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.PhotoGroupProposal.productId",
          from: "product",
          to: "row:PhotoGroupProposal",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "PhotoGroupProposal.productId",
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
          role: "reference",
          label: "photo group proposals",
          description:
            "A reviewed photo group that chose, or committed to, this Product.",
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
                code: "clear-proposal-product",
                effect: "detach",
                description:
                  "Deleting a product clears a photo group proposal's product choice; a proposed group must then pick another Product before approval.",
              },
              handler: null,
              order: 12,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-to-survivor",
                effect: "repoint",
                description:
                  "A photo group proposal that chose (or committed to) a merged-away product follows the survivor.",
              },
              handler: null,
              order: 12,
            },
          },
        },
      }),
      defineEdge({
        key: "product/EntityExternalId.entityId",
        from: "row:EntityExternalId",
        to: "product",
        cardinality: "one",
        inverse: {
          key: "product.incoming.EntityExternalId.entityId",
          from: "product",
          to: "row:EntityExternalId",
          cardinality: "many",
        },
        storage: {
          kind: "foreign-key",
          column: "EntityExternalId.entityId",
          constrained: true,
          partition: {
            column: "EntityExternalId.entityKind",
            value: "product",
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
                  "External ids (e.g. ASINs) are soft-deleted with the product.",
              },
              handler: null,
              order: 13,
            },
            merge: {
              kind: "disposition",
              disposition: {
                code: "repoint-product-identifiers",
                effect: "move-dedupe",
                description:
                  "Identifiers move onto the survivor. A conflicting source/kind primary survives as a secondary and is named in the response and audit trail.",
              },
              handler: {
                module: "~/server/domains/product/repo/merge",
                export: "productMergeEdgeHandlers",
                member: "moveExternalIds",
              },
              order: 13,
            },
          },
        },
      }),
    ],

    names: { singular: "Product", plural: "Products" },
    route: {
      listColumns: {
        module: "~/features/product/list-columns",
        export: "productListOverride",
      },
      listReadProjection: {
        module: "~/features/product/list-read",
        export: "productListReadProjection",
      },
      basePath: "products",
    },
    table: "Product",
    children: productChildren,
    identifiers: { brand: "ProductId", shortcode: "PRD-" },
    presentation: {
      searchFacts: ["model", "price"],
      titleField: "name",
      // Pantry/Inventory wayfinding, not a Product status colour; USDA data
      // follows the product catalog onto the same line.
      domain: "pantry",
      description: "Specific household products and their identity.",
      emptyState: {
        title: "Nothing on the shelves yet",
        description:
          "Add the things you own to track what you have and what it's worth. Scan a barcode or add one by hand.",
        actionLabel: "Add Product",
      },
      icons: { phosphor: "Barcode", sfSymbol: "shippingbox", emoji: "📦" },
      detail: {
        quickActions: ["addToInventory"],
        summary: [
          {
            kind: "report",
            id: "stock",
            title: "On hand & locations",
            slot: "product.stock-summary",
          },
          {
            kind: "fields",
            id: "brand",
            title: "Brand",
            fields: ["brandId"],
          },
          {
            kind: "report",
            id: "uses",
            title: "Used in",
            slot: "product.use-summary",
          },
          {
            kind: "report",
            id: "bought-from",
            title: "Bought from",
            slot: "product.sellers",
          },
          {
            kind: "report",
            id: "purchase-pricing",
            title: "Purchases & charges",
            slot: "product.pricing-summary",
          },
          {
            kind: "chart",
            id: "monthly-spend",
            title: "Spend over 12 months",
            viewKey: "relation:expenses",
          },
          {
            kind: "records",
            id: "purchase-projects",
            title: "Purchase projects",
            viewKey: "purchase-projects",
          },
          {
            kind: "report",
            id: "evidence",
            title: "Supporting records",
            slot: "product.evidence-summary",
          },
        ],

        activityRelations: [
          { relation: "plantings", dateField: "sowedOn" },
          { relation: "purchases", dateField: "date" },
          { relation: "expenses", dateField: "date" },
          { relation: "tasks", dateField: "dueDate" },
          { relation: "meals", dateField: "date" },
          { relation: "images", dateField: "capturedAt" },
        ],
        overviewSections: [
          "identity",
          "names-and-tags",
          "stock-and-price",
          "identifiers",
          "garden-source",
          "coverage",
          "ownership",
          "notes",
          "labels",
          "owners",
          "stocked-at",
          "movements",
          "purchases",
          "expenses",
        ],
        relationFilterOverrides: {
          // Seller history is distinct from the new branded-product filter.
          vendors: { descriptor: "productId" },
          "project-uses": { descriptor: "usedToolId" },
          "purchased-projects": { descriptor: "purchasedProductId" },
          components: { descriptor: "kitId" },
          "containing-kits": { descriptor: "componentId" },
        },
        omitRelations: {
          eaters:
            "Who ate it is per-portion meal data; the Meals table on this page shows each meal and its eaters.",
        },
        // The generic "No products yet." reads oddly under a self-relation
        // whose target happens to also be Product — say what's missing
        // instead of what type it is.
        hero: {
          breadcrumb: "primaryPlacement",
          extraActions: ["addToInventory", "recordSale", "discard"],
        },
        sections: [
          {
            kind: "relation",
            id: "stocked-at",
            title: "Stocked at",
            relation: "inventory",
            contextFields: ["stockStatus"],
            filter: { descriptor: "productId" },
            columns: [
              "amount",
              "placement",
              "ownerLedgerPartyId",
              "verifiedAt",
            ],
          },
          {
            kind: "fields",
            id: "identity",
            title: "Identity",
            fields: ["name", "model", "brandId", "commodity", "categoryId"],
          },
          {
            kind: "fields",
            id: "notes",
            title: "Notes",
            fields: ["notes"],
            group: "standalone",
          },
          {
            kind: "fields",
            id: "stock-and-price",
            title: "Stock & price",
            fields: [
              "cost",
              "price",
              "stockTracked",
              "kind",
              "acquisitionOrigin",
            ],
          },
          { kind: "fields", id: "owners", title: "Owner", fields: ["owners"] },
          { kind: "slot", id: "ownership", title: "Ownership & evidence" },
          {
            kind: "timeline",
            id: "movements",
            title: "Movements",
            group: "standalone",
          },
          {
            kind: "relation",
            id: "tasks",
            title: "Tasks",
            relation: "tasks",
            filter: { descriptor: "subjectProductId" },
            columns: ["name", "status", "dueDate", "trade"],
            sort: { field: "dueDate", direction: "desc" },
          },
          {
            kind: "relation",
            id: "plantings",
            title: "Plantings",
            relation: "plantings",
            filter: { descriptor: "sourceProductId" },
          },
          { kind: "slot", id: "labels", title: "Labels" },
          { kind: "slot", id: "nutrition", title: "Nutrition summary" },
          {
            kind: "fields",
            id: "nutrition-links",
            title: "Nutrition sources",
            fields: ["fdc_id", "ingredientId"],
          },
          { kind: "slot", id: "unit-mappings", title: "Unit mappings" },
          {
            kind: "fields",
            id: "garden-source",
            title: "Nutrition",
            fields: ["growsPlantId"],
          },
          { kind: "slot", id: "cookbooks", title: "Cookbooks" },
          {
            kind: "slot",
            id: "recipe-appearances",
            title: "Appears in recipes",
          },
          {
            kind: "fields",
            id: "names-and-tags",
            title: "Names & tags",
            fields: ["tags"],
          },
          {
            kind: "fields",
            id: "identifiers",
            title: "Identifiers",
            fields: ["externalIds"],
          },
          {
            kind: "fields",
            id: "coverage",
            title: "Coverage and summaries",
            fields: ["primaryPlacement", "id", "primaryGtin", "unitPrice"],
          },
          { kind: "slot", id: "runs", title: "Enrichment history" },
        ],
      },
      list: {
        rail: [
          { field: "onHandUnits" },
          { field: "expenseTotal", sub: "purchaseDate", total: "sum" },
        ],
        quickActions: ["addToInventory"],
        titleSubtitle: true,
        savedViews: [
          // `@me` is the viewing member (ADR 0018).
          {
            id: "bought-for-me",
            label: "Bought for me, not stocked",
            description:
              "Products your purchases hand to you that no inventory entry places yet",
            filters: [
              { id: "ownerLedgerPartyId", value: [CURRENT_MEMBER_FILTER] },
              { id: "location", value: [FILTER_NONE] },
            ],
            sort: [{ id: "createdAt", desc: true }],
            layout: { columnVisibility: { location: true } },
            view: "shelf",
          },
          {
            id: "wardrobe-photos",
            label: "Wardrobe without photos",
            description: "Your clothes and accessories that still need a photo",
            filters: [
              { id: "ownerLedgerPartyId", value: [CURRENT_MEMBER_FILTER] },
              { id: "categoryFeature", value: ["apparel"] },
              { id: "image", value: "none" },
            ],
            layout: {
              columnVisibility: { categoryFeature: true, image: true },
            },
          },
          {
            id: "wardrobe-cutouts",
            label: "Wardrobe without cutouts",
            description:
              "Your clothes and accessories whose photos need a cutout",
            filters: [
              { id: "ownerLedgerPartyId", value: [CURRENT_MEMBER_FILTER] },
              { id: "categoryFeature", value: ["apparel"] },
              { id: "dataGaps", value: ["product_cutout"] },
            ],
            layout: {
              columnVisibility: {
                categoryFeature: true,
                image: true,
                dataGaps: true,
              },
            },
          },
          {
            id: "research-queue",
            label: "Research queue",
            description:
              "Products whose identity, image or category research could improve, most missing first",
            // The Research queue (terminology): a Burn-down session works these with
            // its own browser and writes Sources. "Searched, not available" is a
            // DataException on the gap, so it leaves until the waiver is cleared.
            filters: [
              {
                id: "dataGaps",
                value: [
                  "product_brand",
                  "product_external_id",
                  "product_category",
                  "product_image",
                ],
              },
            ],
            sort: [{ id: "dataQuality", desc: false }],
            layout: { columnVisibility: { dataGaps: true } },
            pin: { surface: "home", order: 7 },
          },
          {
            id: "shelf-disagrees",
            label: "Shelf disagrees",
            description: "Stocked products whose count differs from the ledger",
            // Server-scoped to products that are BOTH stocked and in the ledger —
            // see `quantityVarianceState` in the product repo. Neither half is
            // optional: without "stocked" this is dominated by things correctly sold
            // off, and without "in the ledger" by stocked products that have no
            // product-linked Expense at all (a provenance gap, not a counting one).
            //
            // A broad shelf-reconciliation worklist: it never converges to zero,
            // which is why it lives here rather than as a Problems section. The
            // narrower acquisition-history gap — more recorded units gone than
            // arrived — is surfaced separately as `negativeExpectedQuantity`.
            filters: [{ id: "quantityVariance", value: ["mismatched"] }],
            // Both hidden by default on a table this wide, so the view has to reveal
            // them — otherwise it selects rows on a signal nothing on screen explains.
            // `servingAsLocations` joins them because a product can now be short
            // while sitting in no inventory row at all: eight 7-gal totes bought,
            // three in service as bins, five nowhere. Without the column the row
            // reads as a bare -5 with an empty Location cell.
            layout: {
              columnVisibility: {
                ledgerExpectedQuantity: true,
                quantityVariance: true,
                servingAsLocations: true,
              },
            },
          },
          {
            id: "unknown-quantities",
            label: "Missing quantities",
            description: "Products whose expense lines don't establish a count",
            // The data-entry backlog behind the `+N?` cue: a receipt that proves the
            // cost but not the count leaves the expected quantity understated, and
            // nothing infers one (a nullable quantity is never read as 1).
            filters: [{ id: "ledgerExpectedQuantity", value: "unknown" }],
            layout: {
              columnVisibility: { ledgerExpectedQuantity: true },
            },
          },
          {
            id: "unlocated",
            label: "Not on a shelf",
            description:
              "Bought, never sold, and held nowhere — not on a shelf, not a bin, not inside a kit",
            // The other half of `shelf-disagrees`, and the half that view cannot
            // reach: `quantityVarianceState` is scoped to products that are BOTH
            // stocked and in the ledger, and `onHandUnitsSql` returns NULL for a
            // zero-entry shelf — so a product the ledger says you own with nothing
            // on a shelf matches neither "mismatched" nor "matched". It needs no new
            // server predicate beyond `stockTracked`, only these filters combined.
            //
            // Converges by decision: `stockTracked: none` matches the
            // EFFECTIVE value, so a product leaves this view once it or its
            // category is decided either way (ADR 0013). A category default is a
            // member's explicit decision, not a durability guess. Without that
            // filter every consumable ever bought stayed "owned" here forever,
            // because inventory never auto-decrements (a tenet). Still sorted by
            // price so the money surfaces first; `unlocated-durables` below is
            // the shortcut, not the answer.
            //
            // `servingAsLocations: none` is what keeps this DISJOINT from
            // `shelf-disagrees`. Presence has THREE forms — stock on a shelf, the bin
            // itself, and stock held by a kit's parts — and this view means none of
            // them. Without the second the HDX totes appeared here under "stocked
            // nowhere" while three of them were bins in daily use, and the same rows
            // showed in both views telling different stories.
            //
            // `components: none` is the third, and the same argument one step out. A
            // kit that has been split into a composition record keeps the Expense and
            // holds no stock of its own — the shelf claim moved to its parts — so a
            // decomposed kit is not "stocked nowhere", it is stocked as its
            // components. The parts are also the ACTIONABLE rows: an unstocked
            // component carries its own projected `expectedQuantity` (the kit's units
            // reach it through `productComponent`) and matches this view by itself, so
            // admitting the parent too reports one gap twice and less precisely.
            // Verified on production: all 25 kit parents leave, and every genuinely
            // unaccounted component stays.
            filters: [
              { id: "ledgerExpectedQuantity", value: "positive" },
              { id: "location", value: [FILTER_NONE] },
              { id: "servingAsLocations", value: "none" },
              { id: "stockTracked", value: "none" },
              { id: "components", value: "none" },
            ],
            sort: [{ id: "price", desc: true }],
            // A one-pass triage of exactly these rows: discard, stock, or park.
            flow: { kind: "shelf-triage", label: "Triage these" },
            // Every half of the signal: a filled Expected beside an empty Location,
            // not a bin, not a kit, still undecided on stock tracking.
            // `quantityVariance` is deliberately NOT revealed — on-hand units are
            // NULL for this entire cohort, so it renders `—` on every row, and a dash
            // reads as "unknown" when the actual fact is "none".
            layout: {
              columnVisibility: {
                ledgerExpectedQuantity: true,
                location: true,
                servingAsLocations: true,
                stockTracked: true,
                components: true,
              },
            },
          },
          {
            id: "unlocated-durables",
            label: "Durables not on a shelf",
            description:
              "Tools and storage the ledger says you own, stocked nowhere",
            // A fast path into `unlocated`, not an authority over it: same question,
            // narrowed to the categories whose members are objects you could go find.
            //
            // ⚠️ It has real false negatives, because `category` is a weak proxy for
            // durability. The disappearance that motivated both views — Milwaukee
            // PACKOUT wall plates, hooks and racks — is categorized `supplies` and
            // `hardware`, so none of it would appear here. Widening to those two
            // categories is not the fix: they also carry the screws and shop
            // consumables this view exists to exclude, and doing so lands you back at
            // ~1,600 rows. When a count here looks reassuring, check `unlocated`.
            filters: [
              { id: "ledgerExpectedQuantity", value: "positive" },
              { id: "location", value: [FILTER_NONE] },
              { id: "servingAsLocations", value: "none" },
              { id: "stockTracked", value: "none" },
              { id: "components", value: "none" },
              {
                id: "categoryFeature",
                value: ["tools", "tool-accessories", "storage"],
              },
            ],
            sort: [{ id: "price", desc: true }],
            layout: {
              columnVisibility: {
                ledgerExpectedQuantity: true,
                location: true,
                servingAsLocations: true,
                stockTracked: true,
                components: true,
                categoryId: true,
                categoryFeature: true,
              },
            },
          },
          {
            id: "consumed-on-projects",
            label: "Consumed on projects",
            description:
              "Bought for a project, stocked nowhere — likely built in",
            // A fast path into `unlocated`, not an authority over it — the same
            // relationship `unlocated-durables` has, aimed at the opposite half of
            // the backlog. Where that view narrows to things you could go find, this
            // one gathers the material that went INTO the house: the drainage
            // composite buried behind the foundation, the walnut plywood milled into
            // cabinets, the gas line in the ground.
            //
            // Project attachment is the signal, and it is EVIDENCE rather than proof.
            // The cohort is genuinely mixed — a whole Amazon order attributed to a
            // project drags its dog treats and socks along, and a Lutron dimmer sits
            // beside the wire nuts — so this view deliberately does not decide
            // anything. It sorts the backlog so the decision is cheap, and the row
            // still leaves only when `stockTracked` is answered or an InventoryEntry
            // appears. Blanket-sweeping what lands here is the mistake it exists to
            // make visible, not to automate.
            //
            // Costs no new server predicate: `FILTER_ANY` on the related-projects
            // column expands to `projectPresenceFilter: "has"`, which
            // `relatedWhereConditions` already implements generically.
            filters: [
              { id: "ledgerExpectedQuantity", value: "positive" },
              { id: "location", value: [FILTER_NONE] },
              { id: "servingAsLocations", value: "none" },
              { id: "stockTracked", value: "none" },
              { id: "components", value: "none" },
              { id: "related:product.projects", value: [FILTER_ANY] },
            ],
            sort: [{ id: "price", desc: true }],
            layout: {
              // `related:product.projects` is `defaultVisible: false` in the related
              // registry, and a filtered column that cannot be seen reads as an
              // unexplained row count.
              columnVisibility: {
                ledgerExpectedQuantity: true,
                location: true,
                servingAsLocations: true,
                stockTracked: true,
                components: true,
                "related:product.projects": true,
              },
            },
          },
          {
            id: "kits",
            label: "Kits",
            description: "Products made of other products",
            // A category, not a defect — so no `problem` key. Nothing here converges
            // to zero and nothing here is wrong; buying a combo kit is the normal
            // way these arrive.
            //
            // Earns a view because no other facet finds them: kit categories are
            // scattered across `hardware`, `tools`, `storage`, and `household`, since
            // a kit takes the category of what it contains.
            filters: [{ id: "components", value: "has" }],
            layout: {
              // `components` is the filtered column and must be revealed. `expected`
              // and `price` come along because a kit's own numbers are the ones that
              // project down to its parts — the kit keeps one Expense, and that row
              // is what gives every component its cost basis and its units.
              columnVisibility: {
                components: true,
                ledgerExpectedQuantity: true,
                price: true,
              },
            },
          },
          {
            id: "unpriced-stocked",
            label: "Stocked but unpriced",
            description: "On a shelf, with no price to value it by",
            // `product_price` gaps exactly this pairing (placement 'stock', not a
            // `misc:` bucket): an unstocked Product is checked for a price only when
            // it already has one — see checks/product.ts. Unpriced stock
            // is invisible to the location valuation rollup: a null price yields a
            // null entry valuation and the rollup omits it.
            //
            // NARROWER than the old `location: FILTER_ANY` leg: that admitted any
            // placement (including `installed`), while the check's `hasStock` is
            // `placement = 'stock'` only. An installed, unpriced fixture no longer
            // appears here.
            filters: [{ id: "dataGaps", value: ["product_price"] }],
            problem: {
              key: "productsMissingPrice",
              title: "Stocked products with no price",
              description:
                "On a shelf but carrying no price, so they are silently missing from every location's value.",
              emptyMessage: "Every stocked product has a price.",
            },
            layout: {
              columnVisibility: { dataGaps: true, price: true, location: true },
            },
          },
          {
            id: "unpriced-buckets",
            label: "Unpriced buckets",
            description: "`misc:` piles on a shelf, which have no unit price",
            // Split from the view above rather than folded into it: a bucket is a
            // heterogeneous pile and is *expected* to be unpriced, so counting it as
            // a gap leaves that section permanently red. The per-location summary
            // makes the same split (`miscNoPrice`, not `missingPricing`).
            filters: [
              { id: "location", value: [FILTER_ANY] },
              { id: "price", value: "none-bucket" },
            ],
            problem: {
              key: "unvaluedBucketProducts",
              title: "Unvalued misc buckets",
              description:
                "Bucket rows on a shelf with no price. Pricing one is optional — it just makes its location's total less of an underestimate.",
              emptyMessage: "Every misc bucket carries a price.",
            },
            layout: {
              columnVisibility: { price: true, location: true },
            },
          },
          {
            id: "unmapped",
            label: "No way to cost it",
            description: "No price, no USDA key, and no unit mapping",
            // Every path to a cost or a conversion is absent at once: no price to
            // scale, no USDA key to look a food up by, no manual edge to convert
            // through. Any ONE of them would make the product usable, which is why
            // the three are AND-ed rather than reported separately.
            filters: [
              { id: "price", value: "none-real" },
              { id: "food", value: "none" },
              { id: "unitMappingQuality", value: "none" },
              { id: "categoryFeature", value: ["food", FILTER_NONE] },
            ],
            problem: {
              key: "productsWithoutMappings",
              title: "Products with no conversion path",
              description:
                "No price, no USDA key, and no unit mapping — nothing can cost or convert these, so any recipe using them is under-covered.",
              emptyMessage:
                "Every food product has at least one conversion path.",
            },
            layout: {
              columnVisibility: {
                price: true,
                food: true,
                unitMappingQuality: true,
                categoryId: true,
                categoryFeature: true,
              },
            },
          },
          {
            id: "over-exited",
            label: "Exit exceeds history",
            description:
              "Recorded exits exceed the available acquisition history",
            // This view is the `expectedQuantityMax: -1` worklist, and the detector
            // that separately re-derived the same predicate with a grouped HAVING is
            // gone.
            //
            // Deliberately LOOSER than "sold but still stocked", which keys on
            // disposal Purchases. Not an inconsistency — a different question. "Was
            // this sold off entirely?" treats a refund as innocent noise, which on
            // live data it usually is; "do the units balance?" treats a return of 8
            // outlet boxes as 8 real units going back to the store, and most negative
            // lines in this ledger are exactly that, sitting inside a Purchase that
            // nets positive. Requiring a disposal Purchase here missed most of the
            // exited units.
            //
            // The card reads `quantityLedger` off the list row, which carries the
            // unknown-quantity counts field-for-field. They change what the row
            // MEANS: unquantified acquisition lines are data-entry debt (the missing
            // count almost certainly explains the gap), while a fully quantified
            // ledger is a genuine contradiction. Reporting the bare number would
            // flatten those into the same red row.
            filters: [{ id: "ledgerExpectedQuantity", value: "negative" }],
            problem: {
              key: "negativeExpectedQuantity",
              title: "Exits exceed recorded acquisitions",
              description:
                "Recorded exits exceed recorded arrivals. Older acquisitions may predate the ledger, so review the available history before correcting a quantity.",
              emptyMessage:
                "No product has more recorded exits than acquisitions.",
            },
            layout: {
              columnVisibility: { ledgerExpectedQuantity: true },
            },
          },
        ],
        evidenceMetrics: [
          {
            key: "expenseTotal",
            label: "Product expense total",
            description:
              "All live direct Product Expense costs, including plans, reimbursements, acquisitions and exits. Each Expense contributes once in this scope. Unknown costs remain visible in coverage; the known subtotal is not a complete amount.",
            format: "currency",
            unit: "Expenses",
            summary: false,
            rows: "spendingEvidence",
            identity: "identity",
            value: "value",
          },
          {
            key: "sellerSpending",
            label: "Seller spending",
            description:
              "Signed actual vendor-role Expense costs backed by acquisition evidence for this Product and Purchase, including refunds. Direct line costs exclude separately allocated tax and shipping. Each Expense contributes once per total.",
            format: "currency",
            unit: "Expenses",
            rows: "spendingEvidence",
            identity: "identity",
            value: "value",
            where: "sellerSpending",
            bindings: {
              sellers: "seller",
              "related:product.vendors": "counterparty",
            },
          },
          {
            key: "unattributedSpending",
            label: "Unattributed spending",
            description:
              "Actual vendor-role Expense costs with no known acquisition seller: no Purchase, an unavailable counterparty, or insufficient acquisition evidence. This can include disposals. Amount sign alone does not establish a buyer or seller. Products with known sellers can also have unattributed amounts.",
            format: "currency",
            unit: "Expenses",
            rows: "spendingEvidence",
            identity: "identity",
            value: "value",
            where: "unattributed",
            bindings: {
              sellers: "seller",
              "related:product.vendors": "counterparty",
            },
          },
          {
            key: "plannedExpenses",
            summary: false,
            label: "Planned expenses",
            description:
              "Planned Expense costs, separate from actual spending. These contribute to Product expense total but never to Seller spending.",
            format: "currency",
            unit: "Expenses",
            rows: "spendingEvidence",
            identity: "identity",
            value: "value",
            where: "planned",
            bindings: {
              sellers: "seller",
              "related:product.vendors": "counterparty",
            },
          },
          {
            key: "reimbursementExpenses",
            summary: false,
            label: "Reimbursements",
            description:
              "Signed actual reimbursement-role Expense costs. These contribute to Product expense total and remain separate from vendor spending.",
            format: "currency",
            unit: "Expenses",
            rows: "spendingEvidence",
            identity: "identity",
            value: "value",
            where: "reimbursement",
            bindings: {
              sellers: "seller",
              "related:product.vendors": "counterparty",
            },
          },
        ],
        totals: [
          {
            id: "price",
            label: "Item prices",
            keys: ["price"],
            format: "currency",
            requiresResults: ["price"],
          },
          {
            id: "expenseTotal",
            label: "Product expense total",
            keys: ["expenseTotal"],
            format: "currency",
            group: true,
          },
        ],
        shelfSubtitleOverride: ["price", "categoryId"],
        extraActions: ["addToInventory", "discard", "printLabels"],
        timeline: { fields: ["purchaseDate"] },
      },
      // Restructures the generated Apple editor too (`GenericEntityEditModel`
      // reads these `EditSection`s the same way) — intended, not a web-only
      // change. Photos & manuals has no `fields` entry: the shell's image
      // block and product's `media` presentation hook render it outside this
      // grouping (`entity-edit-dialog-content.tsx`, `editor-presentations.tsx`).
      edit: {
        sections: [
          {
            id: "identity",
            title: "Identity",
            fields: [
              "name",
              "model",
              "brandId",
              "commodity",
              "categoryId",
              "notes",
            ],
          },
          {
            id: "names-and-tags",
            title: "Names & tags",
            fields: ["aliases", "tags"],
          },
          {
            id: "stock-and-price",
            title: "Stock & price",
            fields: [
              "expectedQuantity",
              "price",
              "stockTracked",
              "kind",
              "acquisitionOrigin",
            ],
          },
          {
            id: "identifiers",
            title: "Identifiers",
            fields: ["barcode", "externalIds"],
          },
          {
            id: "nutrition",
            title: "Nutrition",
            collapsed: true,
            fields: [
              "fdc_id",
              "labelNutrition",
              "ingredientId",
              "usdaUnavailable",
              "growsPlantId",
            ],
          },
          {
            id: "unit-conversions",
            title: "Unit conversions",
            fields: ["unitMappings"],
          },
        ],
      },
    },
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
          kind: "enum",
          control: {
            kind: "select",
            options: [
              {
                value: "unknown",
                label: "Unclassified",
                color: "neutral-status",
                glyph: {
                  phosphor: "Question",
                  sfSymbol: "questionmark.circle",
                },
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
            optionGlyph: { phosphor: "Package", sfSymbol: "shippingbox" },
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
          validation: {
            read: fdcId.nullable(),
            create: fdcId.nullable().optional(),
            update: fdcId.nullable().optional(),
          },
        },
        {
          key: "brandId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "vendor" },
          explanation: {
            ruleId: "product.brand",
            description:
              "The marketed brand. Generic / Unbranded is an explicit brand; null means unknown. This does not identify the physical factory or imply a commodity.",
            sourceDependencies: [{ path: "brandId", label: "Stored brand" }],
          },
          control: {
            kind: "specialized",
            renderer: "entity-select",
            width: "half",
            suggest: { basis: ["name", "model", "notes"] },
          },
          display: {
            columnGroup: "Catalog",
            labelPath: "brandName",
            width: "md",
            mobile: { slot: "subtitle", priority: 20 },
            listHidden: true,
          },
          validation: {
            read: vendorShortcode.nullable(),
            create: vendorShortcode.nullable().default(null),
            update: vendorShortcode.nullable().optional(),
          },
        },
        {
          display: { columnGroup: "Catalog" },
          key: "brandName",
          kind: "text",
          nullable: true,
          validation: readOnly(z.string().nullable()),
        },
        {
          key: "model",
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
          validation: {
            read: z.string().nullable(),
            create: z.string().nullable().optional(),
            update: z.string().nullable().optional(),
          },
        },
        {
          audit: false,
          key: "notes",
          kind: "text",
          nullable: true,
          control: { kind: "textarea" },
          display: { columnGroup: "Catalog", width: "xl", listHidden: true },
          validation: {
            read: z.string().nullable(),
            create: z.string().nullable().optional(),
            update: z.string().nullable().optional(),
          },
        },
        {
          display: { detail: false, list: false },
          key: "expectedQuantity",
          kind: "number",
          nullable: true,
          control: { kind: "number", width: "half" },
          // The list now shows the ledger's computed expectedQuantity
          // (`ledgerExpectedQuantity`, aliased to this same "expectedQuantity"
          // column id) instead of this raw stored override — this field stays
          // create/update-only.
          validation: {
            read: z.number().nullable(),
            create: z.number().nullable().optional(),
            update: z.number().nullable().optional(),
          },
        },
        {
          key: "categoryId",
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
          control: {
            kind: "specialized",
            renderer: "entity-select",
            suggest: {
              basis: [
                "name",
                "brandId",
                "model",
                "notes",
                "classificationEvidence",
              ],
            },
          },
          display: {
            columnGroup: "Catalog",
            width: "md",
            renderer: { detail: "product-category" },
            mobile: { slot: "subtitle", priority: 30 },
          },
          validation: {
            read: productCategoryShortcode.nullable(),
            create: productCategoryShortcode.nullable().optional(),
            update: productCategoryShortcode.nullable().optional(),
          },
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
          display: { detail: false, list: false },
          key: "classificationEvidence",
          kind: "text",
          validation: readOnly(z.string()),
        },
        {
          display: { detail: false, list: false },
          key: "itemImageCount",
          kind: "number",
          validation: readOnly(z.number().int().nonnegative()),
        },
        {
          display: { detail: false, list: false },
          key: "labelImageCount",
          kind: "number",
          validation: readOnly(z.number().int().nonnegative()),
        },
        {
          output: false,
          key: "ingredientId",
          kind: "identifier",
          nullable: true,
          reference: { entity: "ingredient" },
          control: {
            kind: "specialized",
            renderer: "entity-select",
            suggest: {
              basis: ["name", "brandId", "categoryId", "notes"],
            },
          },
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
          kind: "identifier",
          nullable: true,
          reference: { entity: "plant" },
          control: {
            kind: "specialized",
            renderer: "entity-select",
            suggest: {
              basis: ["name", "brandId", "categoryId", "notes"],
            },
          },
          display: { list: false },
          validation: {
            read: plantShortcode.nullable(),
            create: plantShortcode.nullable().optional(),
            update: plantShortcode.nullable().optional(),
          },
        },
        {
          key: "price",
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
          kind: "json",
          nullable: true,
          // No `display` — same as `unitMappings`, this keeps the generic
          // detail/form renderer from touching it; a bespoke section owns the
          // UI. Unlike `unitMappings` this has a real `readKey`/`read` schema
          // (it's a physical Product column, not a synthesized child-table
          // projection), so it still reaches `productTopLevelFields` (the
          // output roster) for costing/API consumers.
          control: { kind: "specialized", renderer: "label-nutrition" },
          validation: {
            read: productLabelNutrition.nullable(),
            create: productLabelNutrition.nullable().optional(),
            update: productLabelNutrition.nullable().optional(),
          },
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
          kind: "boolean",
          nullable: true,
          control: { kind: "checkbox" },
          // Hidden by default via the page's `initialColumnVisibility` — this
          // was already declared `list: true` before this migration, but the
          // page never wired `createEntityDisplayColumns` up to render it.
          display: { columnGroup: "Food", detail: false, listHidden: true },
          validation: {
            read: z.boolean().nullable(),
            create: z.boolean().nullable().optional(),
            update: z.boolean().nullable().optional(),
          },
        },
        {
          audit: false,
          key: "stockTracked",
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
          validation: {
            read: z.boolean().nullable(),
            create: z.boolean().nullable().optional(),
            update: z.boolean().nullable().optional(),
          },
        },
        {
          audit: false,
          // Optional and independent of `stockTracked`: unset means undecided,
          // with no completeness check. It only informs project suggestions and
          // worklist filters; it never rewrites existing Expenses.
          key: "kind",
          kind: "enum",
          nullable: true,
          control: {
            kind: "select",
            options: selectControlOptions.productKind,
          },
          display: { columnGroup: "Catalog", listHidden: true },
          validation: {
            read: productKindSchema.nullable(),
            create: productKindSchema.nullable().optional(),
            update: productKindSchema.nullable().optional(),
          },
        },
        {
          // An explicit member decision, never inferred from a placeholder
          // manufacturer such as "generic": that text also marks branded
          // Products whose maker was simply not filled in. Interchangeable
          // across sellers, not merely unbranded — an unbranded good with a real
          // listing stays checked. Drives `expected` on the brand, identifier and
          // Amazon ASIN checks (`checks/product.ts`).
          key: "commodity",
          kind: "boolean",
          description:
            "Interchangeable goods bought from any seller with no single listing that identifies them (loose produce, bulk meat, herb bunches). Not expected to carry a brand, identifier, or Amazon ASIN.",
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
        {
          key: "id",
          kind: "identifier",
          display: { list: false, renderer: { detail: "product-id" } },
          validation: readOnly(productShortcode),
        },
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
          validation: readOnly(gtin.nullable()),
        },
        {
          display: { detail: false, list: false },
          key: "labelImages",
          kind: "json",
          validation: readOnly(z.array(productAttachmentImageOut)),
        },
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
            width: "sm",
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
        // `productlist.tsx` supplies, per docs/entities.md's "declaration
        // wins" rule.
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
      storage: [
        {
          key: "acquisitionOrigin",
          specialized: "enum:acquisitionOrigin",
          defaultValue: "unknown",
        },
        {
          key: "id",
          specialized: "primary-key:ProductId",
        },
        { key: "shortcode", specialized: "shortcode" },
        "name",
        {
          key: "aliases",
          defaultValue: "'{}'::text[]",
          specialized: "text-array",
        },
        "brandId",
        "fdc_id",
        "model",
        "expectedQuantity",
        "notes",
        { key: "createdAt" },
        { key: "updatedAt", specialized: "updated-at" },
        "deletedAt",
        "ingredientId",
        "growsPlantId",
        "categoryId",
        {
          key: "tags",
          defaultValue: "'{}'::text[]",
          specialized: "text-array",
        },
        { key: "price", specialized: "real" },
        "usdaUnavailable",
        "stockTracked",
        { key: "kind", specialized: "enum:productKind" },
        { key: "commodity", defaultValue: false },
        {
          key: "labelNutrition",
          specialized: "json:labelNutrition",
          type: {
            module: "@cubby/schemas/nutrition",
            export: "ProductLabelNutrition",
          },
        },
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
        components: { via: "components" },
        containingKits: { via: "containing-kits" },
        // Filter-only values. Kit accounting, ownership reconciliation and
        // unknown quantity lines are live ledger SQL.
        upcPresence: { type: "boolean" },
        usdaKey: { type: "boolean" },
        image: { type: "boolean" },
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
          capture: [
            "name",
            "aliases",
            "tags",
            "brandId",
            "model",
            "categoryId",
            "ingredientId",
            "growsPlantId",
            "barcode",
            "fdc_id",
            "expectedQuantity",
            "price",
            "stockTracked",
            "kind",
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
          ],
          full: [
            "acquisitionOrigin",
            "name",
            "aliases",
            "tags",
            "brandId",
            "model",
            "categoryId",
            "ingredientId",
            "growsPlantId",
            "barcode",
            "fdc_id",
            "expectedQuantity",
            "price",
            "stockTracked",
            "kind",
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
          ],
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
        {
          on: ["name", "brandId"],
          unique: true,
          where: "{deletedAt} IS NULL",
        },
        { on: ["createdAt"] },
        // No GIN on `aliases` (here, Ingredient, or Location): every alias filter
        // is `unnest(aliases) ILIKE`, which an array GIN cannot serve — those
        // index @>/&&/= ANY. EXPLAIN confirms a seq scan with a per-row SubPlan
        // either way, so the index was pure write cost.
        { trigram: "name" },
        { on: ["name", "brandId"] },
      ],
      // Values come from the `kind` select options. Widening the value array
      // widens this CHECK: ship the migration before the code that writes it.
      checks: [{ column: "kind", nullClause: true }],
      relations: {
        brand: "brandId",
        category: "categoryId",
        ingredient: {
          field: "ingredientId",
          relationName: "ProductIngredient",
        },
        growsPlant: "growsPlantId",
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
    filters: {
      audit: true,
      schema: {
        module: "@cubby/schemas/product",
        export: "productFilterFields",
      },
      descriptors: [
        {
          columnId: "acquisitionOrigin",
          kind: "multiselect",
          deriveSchema: true,
          placeholder: "Filter by acquisition origin...",
        },
        {
          columnId: "commodity",
          kind: "boolean",
          deriveSchema: true,
          placeholder: "Filter by commodity...",
          options: [
            { value: "true", label: "Commodity" },
            { value: "false", label: "Not a commodity" },
          ],
        },
        {
          columnId: "usdaUnavailable",
          kind: "boolean",
          deriveSchema: true,
          placeholder: "Filter by USDA availability...",
          options: [
            { value: "true", label: "USDA unavailable" },
            { value: "false", label: "USDA available" },
          ],
        },
        // The exact effective decision (own, else category). The "stockTracked"
        // presence filter keeps its decided/undecided meaning.
        {
          columnId: "stockTrackedDecision",
          label: "Stock tracking decision",
          kind: "boolean",
          deriveSchema: true,
          stored: { columns: ["stockTracked"] },
          placeholder: "Filter by stock tracking decision...",
          schemaDescription:
            "Filter to products whose effective stock-tracking decision (the Product's own, else its category's) is tracked (true) or not tracked (false). Undecided products match neither.",
          options: [
            { value: "true", label: "Tracked" },
            { value: "false", label: "Not tracked" },
          ],
        },
        // The Locations that are this Product (Location.productId), not where
        // its stock sits.
        {
          columnId: "servingAsLocationId",
          subtreeParam: "servingAsLocationIdIncludeDescendants",
          label: "Serving as location",
          derived: "servingAsLocations",
          kind: "idMulti",
          deriveSchema: true,
          brandRef: { entity: "location" },
          placeholder: "Filter by location it serves as...",
        },
        {
          columnId: "name",
          field: "nameFilter",
          kind: "text",
          placeholder: "Filter by name...",
          deriveSchema: true,
          anyOf: ["name"],
          schemaDescription: "Filter by product name",
        },
        {
          columnId: "brandId",
          field: "brandId",
          kind: "idMulti",
          optionsKey: "vendor",
          brandRef: { entity: "vendor" },
          placeholder: "Filter by brand...",
          deriveSchema: true,
        },
        {
          columnId: "sellers",
          field: "sellerId",
          urlKey: "seller",
          kind: "idMulti",
          label: "Sellers",
          placeholder: "Filter sellers...",
          schemaDescription:
            "Products with a proven acquisition seller. Filters select whole Products and retain their other seller memberships.",
          deriveSchema: true,
          optionsKey: "vendor",
          brandRef: { entity: "vendor" },
        },
        {
          columnId: "brandSearch",
          field: "brandFilter",
          kind: "text",
          placeholder: "Search brand...",
          deriveSchema: true,
          schemaDescription: "Filter by marketed brand name",
          anyOf: ["brandName"],
        },
        {
          columnId: "primaryGtin",
          derived: "anyGtin",
          field: "upcFilter",
          kind: "text",
          terms: "productCode",
          placeholder: "Filter by UPC...",
          deriveSchema: true,
          schemaDescription:
            "Filter by UPC/barcode — matches ANY of the product's barcodes",
        },
        {
          columnId: "model",
          field: "modelFilter",
          kind: "text",
          placeholder: "Filter by model...",
          deriveSchema: true,
          anyOf: ["model"],
          schemaDescription:
            "Filter by model number — a tool's real identity when the name is generic.",
        },
        {
          columnId: "modelPresence",
          field: "modelPresenceFilter",
          kind: "presence",
          placeholder: "Filter model presence...",
          deriveSchema: true,
          stored: { columns: ["model"] },
          options: [
            { value: "has", label: "Has model", meta: true },
            { value: "none", label: "(none)", meta: true },
          ],
        },
        {
          columnId: "upcPresence",
          field: "upcPresenceFilter",
          kind: "presence",
          placeholder: "Filter UPC presence...",
          options: [
            { value: "has", label: "Has UPC", meta: true },
            { value: "none", label: "(none)", meta: true },
          ],
        },
        // Effective ownership, never stored on a Product: stocked entries'
        // effective owners, or an Unlocated product's inherited owner.
        {
          columnId: "ownerLedgerPartyId",
          derived: "effectiveOwner",
          urlKey: "owner",
          kind: "idMulti",
          label: "Owner",
          placeholder: "Filter by owner...",
          brandRef: { entity: "ledgerParty" },
          currentMember: true,
          deriveSchema: true,
          sentinels: [
            { value: OWNER_FILTER_HOUSEHOLD, label: "Household" },
            { value: OWNER_FILTER_UNKNOWN, label: "Unknown" },
          ],
          nullable: { field: "ownerPresenceFilter", label: "owner" },
          schemaDescription:
            "Products whose Owner includes any value: a live inventory entry's effective owner (Ledger Party code, @me, @household or @unknown), or for a product with no inventory the owner its single acquisition would hand down.",
        },
        {
          columnId: "categoryFeature",
          field: "categoryFeatureFilter",
          kind: "multiselect",
          label: "Category family",
          placeholder: "Filter category family...",
          optionsKey: "productCategoryFamilies",
        },
        {
          columnId: "categoryId",
          deriveSchema: true,
          urlKey: "category",
          field: "categoryFilter",
          kind: "idMulti",
          placeholder: "Filter classification...",
          brandRef: { entity: "productCategory" },
          optionsKey: "productCategories",
        },
        {
          columnId: "location",
          derived: "stockLocation",
          deriveSchema: true,
          schemaDescription:
            "Filter to products with live stock in the selected Locations",
          field: "locationIdFilter",
          kind: "idMulti",
          placeholder: "Filter locations...",
          optionsKey: "productLocations",
          brandRef: {
            entity: "location",
            optionsKind: "locationWithInventory",
          },
        },
        {
          columnId: "servingAsLocations",
          field: "servingAsLocationPresenceFilter",
          kind: "presence",
          placeholder: "Filter in service...",
          options: [
            { value: "has", label: "Has in service as a location", meta: true },
            { value: "none", label: "(none)", meta: true },
          ],
        },
        {
          columnId: "ingredient",
          deriveSchema: true,
          field: "ingredientIdFilter",
          kind: "idMulti",
          placeholder: "Filter ingredient...",
          optionsKey: "productIngredients",
          brandRef: {
            entity: "ingredient",
            optionsKind: "ingredientWithProduct",
          },
        },
        {
          columnId: "growsPlant",
          deriveSchema: true,
          field: "growsPlantIdFilter",
          kind: "idMulti",
          placeholder: "Filter by plant grown...",
          brandRef: { entity: "plant" },
        },
        {
          columnId: "expenseCount",
          derived: true,
          urlKey: "expenses",
          kind: "range",
          // The hand-written request schema takes whole counts only.
          range: { kind: "number", int: true, nonnegative: true },
          wire: {
            kind: "range",
            from: "expenseCountMin",
            to: "expenseCountMax",
          },
          placeholder: "Filter expenses...",
          options: [
            { value: "has", label: "Has expenses", meta: true },
            { value: "none", label: "(none)", meta: true },
            { value: "1", label: "1+ expenses" },
            { value: "2", label: "2+ expenses" },
            { value: "5", label: "5+ expenses" },
          ],
          expandRef: {
            module: "~/entity/filter-behavior",
            export: "resolveExpenseCount",
          },
        },
        {
          columnId: "expenseTotal",
          derived: true,
          kind: "range",
          placeholder: "Filter net basis...",
          options: [
            {
              value: "positive",
              label: "Positive basis",
              expand: { expenseTotalMin: 0.01 },
            },
            {
              value: "zero",
              label: "Zero basis",
              expand: { expenseTotalMin: 0, expenseTotalMax: 0 },
            },
            {
              value: "negative",
              label: "Credit / negative",
              expand: { expenseTotalMax: -0.01 },
            },
            {
              value: "gte100",
              label: "$100 and up",
              expand: { expenseTotalMin: 100 },
            },
            {
              value: "gte500",
              label: "$500 and up",
              expand: { expenseTotalMin: 500 },
            },
          ],
        },
        {
          columnId: "ledgerExpectedQuantity",
          derived: "ledgerExpectedQuantity",
          field: "expectedQuantity",
          urlKey: "expectedQuantity",
          wire: {
            kind: "range",
            from: "expectedQuantityMin",
            to: "expectedQuantityMax",
          },
          kind: "range",
          placeholder: "Filter expected quantity...",
          deriveSchema: true,
          options: [
            {
              value: "negative",
              label: "Negative (sold more than bought)",
              expand: { expectedQuantityMax: -1 },
            },
            {
              value: "zero",
              label: "Zero (none expected)",
              expand: { expectedQuantityMin: 0, expectedQuantityMax: 0 },
            },
            {
              value: "positive",
              label: "One or more expected",
              expand: { expectedQuantityMin: 1 },
            },
            {
              value: "gte5",
              label: "5 or more expected",
              expand: { expectedQuantityMin: 5 },
            },
            {
              value: "unknown",
              label: "Has lines with no quantity",
              expand: { unknownQuantityLinesFilter: "has" },
            },
          ],
        },
        {
          columnId: "quantityVariance",
          field: "quantityVarianceFilter",
          derived: "quantityVarianceState",
          kind: "multiselect",
          placeholder: "Filter shelf vs. ledger...",
          deriveSchema: true,
          schemaDescription:
            "mismatched: stocked products whose on-hand units differ from the expected quantity. matched: stocked products where they agree.",
          options: [
            { value: "mismatched", label: "Shelf disagrees with ledger" },
            { value: "matched", label: "Shelf matches ledger" },
          ],
        },
        {
          columnId: "notes",
          field: "notesFilter",
          kind: "text",
          placeholder: "Search notes...",
          deriveSchema: true,
          anyOf: ["notes"],
        },
        {
          columnId: "notesPresence",
          field: "notesPresenceFilter",
          kind: "presence",
          placeholder: "Filter notes presence...",
          deriveSchema: true,
          stored: { columns: ["notes"] },
          options: [
            { value: "has", label: "Has notes", meta: true },
            { value: "none", label: "(none)", meta: true },
          ],
        },
        {
          columnId: "externalIds",
          derived: "externalIdSource",
          field: "externalIdSource",
          kind: "multiselect",
          placeholder: "Filter by external ID source...",
          optionsKey: "externalIdSources",
        },
        {
          columnId: "purchaseDate",
          derived: true,
          wire: {
            kind: "range",
            from: "purchaseDateFrom",
            to: "purchaseDateTo",
            presence: "purchaseDatePresenceFilter",
          },
          kind: "range",
          placeholder: "Filter by purchase date...",
          options: [
            { value: "has", label: "Has purchase date", meta: true },
            { value: "none", label: "(none)", meta: true },
            ...historicalDateRangePresets,
          ],
          expandRef: {
            module: "~/entity/filter-behavior",
            export: "resolveProductPurchaseDateFilter",
          },
        },
        {
          columnId: "price",
          kind: "range",
          wire: { kind: "param", name: "pricePresenceFilter" },
          placeholder: "Filter price...",
          options: [
            {
              value: "has",
              label: "Has price",
              meta: true,
              expand: { pricePresenceFilter: "has" },
            },
            {
              value: "none",
              label: "(none)",
              meta: true,
              expand: { pricePresenceFilter: "none" },
            },
            {
              value: "none-real",
              label: "No price (excluding buckets)",
              expand: { pricePresenceFilter: "none", miscBucketFilter: "none" },
            },
            {
              value: "none-bucket",
              label: "No price (buckets only)",
              expand: { pricePresenceFilter: "none", miscBucketFilter: "has" },
            },
          ],
        },
        // The keys the price, expected quantity, and task presets expand to.
        {
          columnId: "priced",
          field: "pricePresenceFilter",
          kind: "presence",
          placeholder: "Filter price presence...",
        },
        {
          columnId: "miscBucket",
          field: "miscBucketFilter",
          kind: "presence",
          placeholder: "Filter misc buckets...",
        },
        {
          columnId: "unknownQuantityLines",
          field: "unknownQuantityLinesFilter",
          kind: "presence",
          placeholder: "Filter lines with no quantity...",
        },
        {
          columnId: "taskStatus",
          field: "taskStatusFilter",
          kind: "multiselect",
          placeholder: "Filter task status...",
        },
        {
          columnId: "food",
          derived: "usdaKey",
          field: "usdaPresenceFilter",
          kind: "presence",
          placeholder: "Filter USDA...",
          options: [
            { value: "has", label: "Has USDA key", meta: true },
            { value: "none", label: "(none)", meta: true },
          ],
        },
        {
          columnId: "image",
          field: "imagePresenceFilter",
          kind: "presence",
          placeholder: "Filter images...",
          options: [
            { value: "has", label: "Has image", meta: true },
            { value: "none", label: "(none)", meta: true },
          ],
        },
        {
          columnId: "inventoryMultiplicity",
          field: "inventoryMultiplicity",
          kind: "boolean",
          placeholder: "Filter inventory multiplicity...",
          options: [
            {
              value: "true",
              label: "Duplicate within placement",
            },
          ],
        },
        {
          columnId: "kitAccounting",
          field: "kitAccounting",
          kind: "boolean",
          placeholder: "Filter kit accounting...",
          options: [{ value: "true", label: "Counted twice" }],
        },
        {
          columnId: "ownershipReconciliation",
          field: "ownershipReconciliation",
          kind: "boolean",
          placeholder: "Filter ownership reconciliation...",
          options: [
            {
              value: "true",
              label: "Disposed but still on hand",
            },
          ],
        },
        {
          columnId: "conversionCoverage",
          field: "conversionCoverage",
          kind: "boolean",
          placeholder: "Filter conversion coverage...",
          options: [{ value: "true", label: "Partial coverage" }],
        },
        {
          columnId: "conversionTopology",
          field: "conversionTopology",
          kind: "boolean",
          placeholder: "Filter conversion topology...",
          options: [{ value: "true", label: "Islanded mappings" }],
        },
        {
          columnId: "unitMappingQuality",
          field: "unitMappingPresenceFilter",
          kind: "presence",
          placeholder: "Filter mappings...",
          options: [
            { value: "has", label: "Has mappings", meta: true },
            { value: "none", label: "(none)", meta: true },
          ],
        },
        {
          columnId: "stockTracked",
          derived: "stockTrackedDecided",
          field: "stockTrackedPresenceFilter",
          kind: "presence",
          placeholder: "Filter stock tracking...",
          deriveSchema: true,
          schemaDescription:
            "Filter to products whose effective stock-tracking decision (the Product's own, else its category's) is undecided (none) or has been made either way (has).",
          options: [
            { value: "none", label: "Undecided" },
            { value: "has", label: "Reviewed" },
          ],
        },
        {
          columnId: "kind",
          urlKey: "kinds",
          kind: "multiselect",
          placeholder: "Filter by kind...",
          deriveSchema: true,
          schemaRef: {
            module: "@cubby/schemas/product-fields",
            export: "productKindSchema",
          },
          // Worklist only: `none` finds Products with no kind yet. It is not a
          // data-quality check.
          options: [
            { value: "consumable", label: "Consumable" },
            { value: "durable", label: "Durable" },
          ],
        },
        {
          columnId: "components",
          field: "componentPresenceFilter",
          kind: "presence",
          placeholder: "Filter kits...",
          options: [
            { value: "has", label: "Is a kit" },
            { value: "none", label: "Not a kit" },
          ],
        },
        {
          columnId: "tags",
          field: "tagFilters",
          kind: "multiselect",
          placeholder: "Filter by tag...",
          optionsKey: "tags",
          deriveSchema: true,
          schemaDescription: "Match products carrying any of these tags",
          stored: { array: true },
        },
        {
          columnId: "related:product.vendors",
          field: "vendorId",
          urlKey: "related-vendor",
          kind: "idMulti",
          placeholder: "Filter by vendor...",
          optionSource: { kind: "relation", relationKey: "product.vendors" },
          brandRef: { entity: "vendor" },
          nullable: { field: "vendorPresenceFilter", label: "vendor" },
        },
        {
          columnId: "related:product.projects",
          field: "projectId",
          urlKey: "related-project",
          kind: "idMulti",
          placeholder: "Filter by project...",
          optionsKey: "project",
          brandRef: { entity: "project" },
          nullable: { field: "projectPresenceFilter", label: "project" },
        },
        {
          columnId: "related:product.usedOnProjects",
          field: "usedOnProjectSearch",
          urlKey: "related-usedOnProject",
          kind: "text",
          placeholder: "Search related used on projects...",
        },
        {
          // Components of a kit: products on the kit's `productComponent` links.
          columnId: "kitId",
          derived: "containingKits",
          kind: "idMulti",
          placeholder: "Filter by kit...",
          brandRef: { entity: "product" },
        },
        {
          // Kits containing a component: parents on its `productComponent` links.
          columnId: "componentId",
          derived: "components",
          kind: "idMulti",
          placeholder: "Filter by component...",
          brandRef: { entity: "product" },
        },
        {
          columnId: "usedOnProjectId",
          kind: "idMulti",
          placeholder: "Filter by related used on projects id...",
          brandRef: { entity: "project" },
        },
        {
          columnId: "usedOnProjectPresenceFilter",
          kind: "presence",
          placeholder: "Filter related used on projects presence...",
        },
        {
          columnId: "related:product.purchases",
          field: "purchaseId",
          urlKey: "related-purchase",
          kind: "idMulti",
          placeholder: "Filter by purchase...",
          optionSource: { kind: "relation", relationKey: "product.purchases" },
          brandRef: { entity: "purchase" },
          nullable: { field: "purchasePresenceFilter", label: "purchase" },
        },
        {
          columnId: "related:product.expenses",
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
          columnId: "related:product.inventory",
          field: "relatedInventorySearch",
          urlKey: "related-relatedInventory",
          kind: "text",
          placeholder: "Search related inventory...",
        },
        {
          columnId: "relatedInventoryId",
          kind: "idMulti",
          placeholder: "Filter by related inventory id...",
          brandRef: { entity: "inventory" },
        },
        {
          columnId: "relatedInventoryPresenceFilter",
          kind: "presence",
          placeholder: "Filter related inventory presence...",
        },
        {
          columnId: "related:product.tasks",
          derived: "taskDue",
          kind: "range",
          wire: {
            kind: "range",
            from: "taskDueFrom",
            to: "taskDueTo",
            presence: "taskPresenceFilter",
          },
          placeholder: "Filter tasks...",
          options: [
            { value: "has", label: "Has task", meta: true },
            { value: "none", label: "(none)", meta: true },
            { value: "open", label: "Has open task" },
            {
              value: "not_started",
              label: "Not started",
              color: "var(--chart-neutral)",
            },
            { value: "later", label: "Later", color: "var(--chart-2)" },
            {
              value: "in_progress",
              label: "In progress",
              color: "var(--chart-1)",
            },
            {
              value: "blocked",
              label: "Blocked",
              color: "var(--chart-negative)",
            },
            { value: "done", label: "Done", color: "var(--chart-positive)" },
            { value: "overdue", label: "Overdue" },
            { value: "week", label: "Due this week" },
            { value: "30d", label: "Due in 30 days" },
          ],
          expandRef: {
            module: "~/entity/filter-behavior",
            export: "resolveProductTaskFilter",
          },
        },
        {
          columnId: "taskId",
          kind: "idMulti",
          placeholder: "Filter by related tasks id...",
          brandRef: { entity: "task" },
        },
        {
          columnId: "related:product.meals",
          field: "mealSearch",
          urlKey: "related-meal",
          kind: "text",
          placeholder: "Search related meals...",
        },
        {
          columnId: "mealId",
          kind: "idMulti",
          placeholder: "Filter by related meals id...",
          brandRef: { entity: "meal" },
        },
        {
          columnId: "mealPresenceFilter",
          kind: "presence",
          placeholder: "Filter related meals presence...",
        },
        {
          columnId: "related:product.eaters",
          field: "eaterSearch",
          urlKey: "related-eater",
          kind: "text",
          placeholder: "Search related eaters...",
        },
        {
          columnId: "eaterId",
          kind: "idMulti",
          placeholder: "Filter by related eaters id...",
          brandRef: { entity: "ledgerParty" },
          currentMember: true,
        },
        {
          columnId: "eaterPresenceFilter",
          kind: "presence",
          placeholder: "Filter related eaters presence...",
        },
      ],
    },

    // Related rows the search document reads (ADR 0021).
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
      ],
    },
    capabilities: {
      suggestions: ["product_pair"],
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
            columns: ["vendorId", "deletedAt"],
            path: [{ table: "Expense", from: "purchaseId", to: "productId" }],
          },
          {
            table: "Purchase",
            match: { id: "id" },
            columns: ["vendorId", "deletedAt"],
            path: [
              {
                table: "EntityLink",
                from: "fromEntityId",
                to: "toEntityId",
                where: { kind: "purchaseProduct" },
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
            label: "Identifier",
            message: "No model or external identifier is recorded.",
          },
          {
            id: "product_category",
            satisfiedLabel: "Category recorded",
            placement: { field: "categoryId" },
            facet: "identity",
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
            label: "No cutout",
            message: "No product photo has a transparent cutout.",
          },
          {
            id: "amazon_asin",
            satisfiedLabel: "Amazon ASIN recorded",
            placement: { field: "externalIds" },
            facet: "provenance",
            label: "Amazon ASIN",
            message: "Amazon-linked product has no Amazon ASIN.",
          },
          {
            id: "product_unpurchased",
            satisfiedLabel: "Acquisition evidence recorded",
            placement: { section: "purchases" },
            facet: "provenance",
            label: "Not purchased",
            message: "Stocked product has no Purchase or acquiring Expense.",
          },
        ],
      },
      images: {
        storage: "gallery",
        excludedDisplayPurpose: "label",
        preserveGalleryProjection: true,
        displaySources: [{ relationPath: ["brand"] }],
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
        reports: {
          module: "~/server/domains/product/repo/report-bindings",
          export: "reportBindings",
        },
        fieldEnvelope: {
          module: "~/server/domains/product/repo/field-envelope",
          export: "projectProductFieldEnvelopes",
          dependencies: {
            cost: ["price"],
            unitPrice: ["price"],
            unitPriceLabel: ["price"],
            unitPriceDetailLabel: ["price"],
          },
        },
        repository: {
          module: "~/server/domains/product/repo/repository",
          export: "productRepository",
        },
        timeline: {
          module: "~/server/domains/product/repo/movement-timeline",
          export: "productTimeline",
        },
        search: "document",
      },
    },
  },
  productReadSchemas,
);

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
        r.field("brandId").named("brand", "Brand"),
        "vendor.branded-products",
      ),
      r.declare(
        r.field("categoryId").named("category", "Classification"),
        "productCategory.products",
      ),
      r.declare(
        r.field("ingredientId").named("ingredient", "Ingredient"),
        "ingredient.products",
      ),
      r.declare(
        r.field("growsPlantId").named("grows-plant", "Grows plant"),
        "plant.products",
      ),
      r.declare(
        r
          .path("planting", "many", [
            { edge: "Planting.sourceProductId", direction: "incoming" },
          ])
          .named("plantings", "Plantings"),
        "planting.source-product",
      ),
      r.declare(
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
        "project.usedTools",
      ),
      r.declare(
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
        "vendor.products",
      ),
      r.declare(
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
        "project.purchasedProducts",
      ),
      r.declare(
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
                module: "~/server/domains/purchase/repo/purchase-products",
                export: "productPurchasesRelationAdapter",
              },
            },
            sources: [
              r
                .link("purchaseProduct", "incoming")
                .source("explicit", "Explicit purchase link"),
            ],
          }),
        "purchase.products",
      ),
      r.declare(
        r
          .path("expense", "many", [
            { edge: "Expense.productId", direction: "incoming" },
          ])
          .named("expenses", "Expenses", {
            view: { columnGroup: "Purchasing", order: "newest" },
          }),
        "expense.product",
      ),
      r.declare(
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
        "inventory.product",
      ),
      r.declare(
        r
          .path("task", "many", [
            { edge: "Task.subjectProductId", direction: "incoming" },
          ])
          .named("tasks", "Tasks", {
            view: { columnGroup: "Work", order: "task" },
          }),
        "task.subject",
      ),
      r.declare(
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
        "meal.foodProducts",
      ),
      r.declare(
        r
          .path("ledgerParty", "many", [
            { edge: "MealFoodEntry.productId", direction: "incoming" },
            { edge: "MealFoodEntry.ledgerPartyId", direction: "outgoing" },
          ])
          .named("eaters", "Eaten by", {
            view: { columnGroup: "Food", filterPrefix: "eater" },
          }),
        "ledgerParty.product.eaters",
      ),
      r.declare(
        r
          .path("location", "many", [
            { edge: "Location.productId", direction: "incoming" },
          ])
          .named("locations", "Serving as locations"),
        "location.product",
      ),
      r.declare(r.images(), "image.product.images"),
      r.declare(
        r
          .link("productComponent", "outgoing")
          .named("components", "Components", {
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
                module: "~/server/domains/product/repo/product-components",
                export: "productComponentsRelationAdapter",
              },
              audiences: ["browser", "mcp"],
            },
          }),
        "product.containing-kits",
      ),
      r.declare(
        r
          .link("productComponent", "incoming")
          .named("containing-kits", "Containing kits", {
            empty: "Not used as a component in any kit yet.",
            sourceKey: "explicit",
          }),
        "product.components",
      ),
      r.declare(
        r
          .external("usda-food", "usda", [
            "EntityExternalId.externalId",
            "Product.fdc_id",
          ])
          .named("usda-food", "USDA food"),
        "usda-food.product.usda-food",
      ),
    ],
  }),
  readSchemas,
);
