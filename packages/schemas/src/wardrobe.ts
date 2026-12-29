import { z } from "zod";

import { plainDate } from "./base-entity";
import { garmentColorFamily, garmentSwatchHex, garmentType } from "./garment";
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
import { withNativeMeta } from "./values/native-schema-meta";

const scope = z.enum(["me", "household", "all"]).meta({ id: "WardrobeScope" });
const action = z.enum(["tailoring", "discard"]).meta({ id: "WardrobeAction" });

const count = z.number().int().nonnegative();
const quantity = z.number().nonnegative();
const version = z.string().min(1).max(512);
const requestId = z.uuid();
const colorFamily = garmentColorFamily.meta({ id: "WardrobeColorFamily" });
const type = garmentType.meta({ id: "WardrobeGarmentType" });

const facetFilter = <T extends z.ZodType>(schema: T) =>
  withNativeMeta(z.union([schema, z.literal("@unknown")]), {
    swiftType: "String",
  });

// The literal @unknown selects an unclassified value. An omitted filter selects all.
export const wardrobeInput = z.object({
  scope: scope.optional(),
  inventoryId: inventoryShortcode.optional(),
  text: z.string().trim().max(240).optional(),
  maker: facetFilter(vendorShortcode).optional(),
  color: facetFilter(colorFamily).optional(),
  includeNearbyColors: z.boolean().optional(),
  type: facetFilter(type).optional(),
  action: action.optional(),
  offset: count.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type WardrobeInput = z.infer<typeof wardrobeInput>;

const reminder = z
  .object({ id: taskShortcode, dueDate: plainDate.nullable() })
  .meta({ id: "WardrobeReminder" });

export const wardrobeCare = z
  .object({
    tailoringCount: count,
    discardCount: count,
    bothCount: count,
    fitNotes: z.string().nullable(),
    reminder: reminder.nullable(),
  })
  .meta({ id: "WardrobeCare" });
export type WardrobeCare = z.infer<typeof wardrobeCare>;

const owner = z
  .object({ id: ledgerPartyShortcode, name: z.string() })
  .meta({ id: "WardrobeOwner" });
const maker = z
  .object({ id: vendorShortcode, name: z.string() })
  .meta({ id: "WardrobeMaker" });

const sharedImpact = z
  .object({ otherOwners: z.array(owner), otherOwnerQuantity: quantity })
  .meta({ id: "WardrobeSharedImpact" });

const item = z
  .object({
    id: inventoryShortcode,
    canEdit: z.boolean(),
    isPieceStock: z.boolean(),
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
    colorSwatchHex: garmentSwatchHex.nullable(),
    cover: z.object({ id: imageShortcode, url: z.url() }).nullable(),
    location: z.object({ id: locationShortcode, name: z.string() }),
    owner: owner.nullable(),
    sharedImpact,
    quantity,
    care: wardrobeCare,
  })
  .meta({ id: "WardrobeItem" });
export type WardrobeItem = z.infer<typeof item>;

const facetChoice = z
  .object({
    value: z.string(),
    label: z.string(),
    count,
    quantity,
  })
  .meta({ id: "WardrobeFacetChoice" });

export const wardrobeOut = z.object({
  items: z.array(item),
  nextOffset: count.nullable(),
  count,
  quantity,
  scope,
  facets: z.object({
    makers: z.array(facetChoice),
    colors: z.array(facetChoice),
    types: z.array(facetChoice),
    actions: z.array(facetChoice),
  }),
  choices: z.object({
    types: z.array(type),
    colors: z.array(colorFamily),
  }),
});
export type WardrobeOut = z.infer<typeof wardrobeOut>;

const correction = z
  .object({
    kind: z.literal("correction"),
    title: z.string().trim().min(1).max(240).optional(),
    type: type.nullable().optional(),
    colorFamily: colorFamily.nullable().optional(),
    secondaryColorFamily: colorFamily.nullable().optional(),
    size: z.string().trim().min(1).max(120).nullable().optional(),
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
  .meta({ id: "WardrobeCorrection" });

const change = z.discriminatedUnion("kind", [
  correction,
  z
    .object({
      kind: z.literal("actions"),
      tailoringCount: count,
      discardCount: count,
      bothCount: count,
    })
    .meta({ id: "WardrobeActionChange" }),
  z
    .object({
      kind: z.literal("fitNotes"),
      notes: z.string().trim().max(4000).nullable(),
    })
    .meta({ id: "WardrobeFitNotesChange" }),
  z
    .object({
      kind: z.literal("reminder"),
      dueDate: plainDate.nullable(),
    })
    .meta({ id: "WardrobeReminderChange" }),
  z
    .object({
      kind: z.literal("discard"),
      quantity: z.number().int().positive(),
      confirmed: z.literal(true),
    })
    .meta({ id: "WardrobeDiscardChange" }),
]);

export const editWardrobeInput = z.object({
  inventoryId: inventoryShortcode,
  version,
  requestId,
  change,
});
export type EditWardrobeInput = z.infer<typeof editWardrobeInput>;

export const editWardrobeOut = z.object({
  inventoryId: inventoryShortcode,
  version,
  undoToken: z.string().min(1),
});
export type EditWardrobeOut = z.infer<typeof editWardrobeOut>;

export const undoWardrobeInput = z.object({
  undoToken: z.string().min(1),
  requestId,
});
export type UndoWardrobeInput = z.infer<typeof undoWardrobeInput>;

export const undoWardrobeOut = editWardrobeOut.omit({ undoToken: true });
export type UndoWardrobeOut = z.infer<typeof undoWardrobeOut>;
