import { z } from "zod";

import { plainDate } from "./base-entity";
import { garmentType } from "./garment";
import {
  imageShortcode,
  inventoryShortcode,
  ledgerPartyShortcode,
  locationShortcode,
  productCategoryShortcode,
  productShortcode,
  taskShortcode,
  vendorShortcode,
} from "./identifier-fields";
import { inventoryTag, inventoryTagGroup } from "./inventory-tags";
import { moneyNullable } from "./money";
import { productColorFact } from "./color";
import { productColorFamily, productSwatchHex } from "./product-color";
import { SIZE_LABEL_MAX } from "./size";
import { withNativeMeta } from "./values/native-schema-meta";

const scope = z
  .enum(["me", "household", "all", "mineAndShared"])
  .meta({ id: "InventoryShelfScope" });

const count = z.number().int().nonnegative();
const quantity = z.number().nonnegative();
const version = z.string().min(1).max(512);
const requestId = z.uuid();
const colorFamily = productColorFamily.meta({
  id: "InventoryShelfColorFamily",
});
const type = garmentType.meta({ id: "InventoryShelfGarmentType" });

const facetFilter = <T extends z.ZodType>(schema: T) =>
  withNativeMeta(z.union([schema, z.literal("@unknown")]), {
    swiftType: "String",
  });

// The literal @unknown selects an unclassified value. An omitted filter selects all.
export const inventoryShelfInput = z.object({
  savedViewId: z.string().trim().min(1).optional(),
  scope: scope.optional(),
  inventoryId: inventoryShortcode.optional(),
  text: z.string().trim().max(240).optional(),
  maker: facetFilter(vendorShortcode).optional(),
  color: facetFilter(colorFamily).optional(),
  includeNearbyColors: z.boolean().optional(),
  type: facetFilter(type).optional(),
  size: z
    .string()
    .trim()
    .min(1)
    .max(SIZE_LABEL_MAX + 16)
    .optional(),
  tag: inventoryTag.optional(),
  category: productCategoryShortcode.optional(),
  offset: count.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type InventoryShelfInput = z.infer<typeof inventoryShelfInput>;

const inventoryShelfReminder = z
  .object({
    tag: inventoryTag,
    id: taskShortcode,
    dueDate: plainDate.nullable(),
    done: z.boolean(),
  })
  .meta({ id: "InventoryShelfReminder" });
export type InventoryShelfReminder = z.infer<typeof inventoryShelfReminder>;

export const inventoryShelfCare = z
  .object({
    groups: z.array(inventoryTagGroup),
    notes: z.string().nullable(),
    reminders: z.array(inventoryShelfReminder),
  })
  .meta({ id: "InventoryShelfCare" });
export type InventoryShelfCare = z.infer<typeof inventoryShelfCare>;

const owner = z
  .object({ id: ledgerPartyShortcode, name: z.string() })
  .meta({ id: "InventoryShelfOwner" });
const maker = z
  .object({ id: vendorShortcode, name: z.string() })
  .meta({ id: "InventoryShelfMaker" });

const sharedImpact = z
  .object({ otherOwners: z.array(owner), otherOwnerQuantity: quantity })
  .meta({ id: "InventoryShelfSharedImpact" });

const item = z
  .object({
    id: inventoryShortcode,
    canEdit: z.boolean(),
    isPieceStock: z.boolean(),
    isApparel: z.boolean(),
    productId: productShortcode,
    version,
    title: z.string(),
    category: z
      .object({ id: productCategoryShortcode, name: z.string() })
      .nullable(),
    type: type.nullable(),
    maker: maker.nullable(),
    size: z.string().nullable(),
    colorway: z.string().nullable(),
    colorFamily: colorFamily.nullable(),
    secondaryColorFamily: colorFamily.nullable(),
    color: productColorFact,
    cover: z.object({ id: imageShortcode, url: z.url() }).nullable(),
    location: z.object({ id: locationShortcode, name: z.string() }),
    owner: owner.nullable(),
    ownershipEvidenceFingerprint: z.string().optional(),
    sharedImpact,
    quantity,
    unit: z.string(),
    valuation: moneyNullable,
    productPrice: moneyNullable,
    tagPresets: z.array(inventoryTag),
    hiddenTagPresets: z.array(inventoryTag),
    productTags: z.array(z.string()),
    artists: z.array(z.string()),
    care: inventoryShelfCare,
  })
  .meta({ id: "InventoryShelfItem" });
export type InventoryShelfItem = z.infer<typeof item>;

const facetChoice = z
  .object({
    value: z.string(),
    label: z.string(),
    count,
    quantity,
    /** The shade to draw beside a color; null for any other choice. */
    hex: productSwatchHex.nullable(),
  })
  .meta({ id: "InventoryShelfFacetChoice" });

export const inventoryShelfOut = z.object({
  items: z.array(item),
  nextOffset: count.nullable(),
  count,
  quantity,
  scope,
  facets: z.object({
    makers: z.array(facetChoice),
    colors: z.array(facetChoice),
    types: z.array(facetChoice),
    sizes: z.array(facetChoice),
    tags: z.array(facetChoice),
    categories: z.array(facetChoice),
  }),
  choices: z.object({
    types: z.array(type),
    colors: z.array(colorFamily),
    sizeScales: z.array(z.string()),
  }),
});
export type InventoryShelfOut = z.infer<typeof inventoryShelfOut>;

const correction = z
  .object({
    kind: z.literal("correction"),
    title: z.string().trim().min(1).max(240).optional(),
    type: type.nullable().optional(),
    colorFamily: colorFamily.nullable().optional(),
    secondaryColorFamily: colorFamily.nullable().optional(),
    size: z.string().trim().min(1).max(SIZE_LABEL_MAX).nullable().optional(),
    makerId: vendorShortcode.nullable().optional(),
    confirmShared: z.boolean().optional(),
    separateQuantity: z.number().int().positive().optional(),
    clear: z
      .array(
        z.enum([
          "type",
          "colorFamily",
          "secondaryColorFamily",
          "size",
          "makerId",
        ]),
      )
      .optional(),
  })
  .meta({ id: "InventoryShelfCorrection" });

const change = z.discriminatedUnion("kind", [
  correction,
  z
    .object({
      kind: z.literal("tags"),
      groups: z.array(inventoryTagGroup),
    })
    .meta({ id: "InventoryShelfTagsChange" }),
  z
    .object({
      kind: z.literal("notes"),
      notes: z.string().trim().max(4000).nullable(),
    })
    .meta({ id: "InventoryShelfNotesChange" }),
  z
    .object({
      kind: z.literal("reminder"),
      tag: inventoryTag,
      dueDate: plainDate.nullable(),
    })
    .meta({ id: "InventoryShelfReminderChange" }),
  z
    .object({
      kind: z.literal("discard"),
      quantity: z.number().int().positive(),
      confirmed: z.literal(true),
    })
    .meta({ id: "InventoryShelfDiscardChange" }),
]);

export const editInventoryShelfInput = z.object({
  inventoryId: inventoryShortcode,
  version,
  requestId,
  change,
});
export type EditInventoryShelfInput = z.infer<typeof editInventoryShelfInput>;

export const editInventoryShelfOut = z.object({
  inventoryId: inventoryShortcode,
  version,
  undoToken: z.string().min(1),
});
export type EditInventoryShelfOut = z.infer<typeof editInventoryShelfOut>;

export const undoInventoryShelfInput = z.object({
  undoToken: z.string().min(1),
  requestId,
});
export type UndoInventoryShelfInput = z.infer<typeof undoInventoryShelfInput>;

export const undoInventoryShelfOut = editInventoryShelfOut.omit({
  undoToken: true,
});
export type UndoInventoryShelfOut = z.infer<typeof undoInventoryShelfOut>;
