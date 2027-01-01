import { z } from "zod";

import { productShortcode, vendorShortcode } from "./identifiers";
import { imageUrlSummary } from "./image-summary";
import {
  productColorDrawing,
  productColorFact,
  productColorFamily,
  productSwatchHex,
  type ProductColorDrawing,
  type ProductColorFact,
} from "./product-color";

export {
  productColorDrawing,
  productColorFact,
  type ProductColorDrawing,
  type ProductColorFact,
};

/**
 * A color name and the shade it stands for. With a brand it is that brand's
 * own color; without one it is the word every brand shares. Products keep only
 * their brand and color text and look the rest up here.
 */
export const colorShortcode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^CLR-[A-Z0-9]{4,8}$/, "Expected a color code (CLR-…)");

export const colorSource = z.enum(["manufacturer", "photo", "ai", "member"]);
export type ColorSource = z.infer<typeof colorSource>;

export const COLOR_NAME_MAX = 120;
const colorName = z.string().trim().min(1).max(COLOR_NAME_MAX);

export const colorFamilyShade = z
  .object({ family: productColorFamily, hex: productSwatchHex })
  .meta({ id: "ColorFamilyShade" });
export type ColorFamilyShade = z.infer<typeof colorFamilyShade>;

const shadeFields = {
  family: productColorFamily,
  /** The exact shade; null falls back to the shared word, then the family. */
  hex: productSwatchHex.nullable(),
};

/**
 * One product's own shade. Only a product carries a second family: a color is
 * always one shade, and "Black / Gold" looks up each half by name.
 */
const ownShadeFields = {
  ...shadeFields,
  secondaryFamily: productColorFamily.nullable(),
};

export const colorRecord = z
  .object({
    id: colorShortcode,
    name: colorName,
    brand: z.object({ id: vendorShortcode, name: z.string() }).nullable(),
    ...shadeFields,
    source: colorSource,
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: "ColorRecord" });
export type ColorRecord = z.infer<typeof colorRecord>;

const pillBrand = colorRecord.shape.brand
  .unwrap()
  .extend({ displayImage: imageUrlSummary.nullable() })
  .nullable();

export const colorTreeInput = z.strictObject({
  family: productColorFamily.optional(),
});

const treeProduct = z.object({
  id: productShortcode,
  name: z.string(),
  photoUrl: z.string().nullable(),
  /** True when this product keeps its own shade instead of the brand's. */
  own: z.boolean(),
  color: productColorFact,
});

export const colorTreeOut = z.object({
  families: z.array(
    colorFamilyShade.extend({ count: z.number().int().nonnegative() }),
  ),
  /** Shared words with at least one brand color or product under them. */
  words: z.array(colorRecord.extend({ shade: productColorFact })),
  /** Brand colors (and unbranded names in use), each with its products. */
  colors: z.array(
    z.object({
      /** Null when a brand uses the name but has no entry of its own yet. */
      record: colorRecord.nullable(),
      key: z.string(),
      name: z.string(),
      brand: pillBrand,
      /** The shared word it hangs from; null links straight to the family. */
      wordId: colorShortcode.nullable(),
      shade: productColorFact,
      productCount: z.number().int().nonnegative(),
      ownCount: z.number().int().nonnegative(),
      products: z.array(treeProduct),
    }),
  ),
});
export type ColorTreeOut = z.infer<typeof colorTreeOut>;

export const colorProductsInput = z.strictObject({
  key: z.string().min(1).max(300).describe("A color's key from colorTree."),
  cursor: z
    .string()
    .regex(/^\d{1,9}$/u)
    .optional()
    .describe("The previous page's nextCursor."),
});

export const colorProductsOut = z.object({
  /** One page, most recently bought first; never bought comes last. */
  products: z.array(
    z.object({
      id: productShortcode,
      name: z.string(),
      purchasedOn: z.iso.date().nullable(),
    }),
  ),
  totalCount: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});
export type ColorProductsOut = z.infer<typeof colorProductsOut>;

export const productColorInput = z.strictObject({
  productId: productShortcode,
});

/** The families somebody said a product does not have. */
const unsetFamilies = z.array(
  z
    .enum(["colorFamily", "secondaryColorFamily"])
    .meta({ id: "ProductColorUnsetFamily" }),
);

export const productColorOut = z.object({
  productId: productShortcode,
  brand: pillBrand,
  color: productColorFact,
  /** This product's own shade, or null when it uses its brand's color. */
  own: z
    .object({ ...ownShadeFields, family: productColorFamily.nullable() })
    .nullable(),
  unset: unsetFamilies,
  /** The brand's color, else the shared word it resolves to. */
  record: colorRecord.nullable(),
  /** Live products sharing this brand and color name, including this one. */
  productCount: z.number().int().nonnegative(),
  families: z.array(colorFamilyShade),
});
export type ProductColorOut = z.infer<typeof productColorOut>;

/** Set a color by brand and name; creates it when it does not exist. */
export const setColorInput = z.strictObject({
  name: colorName,
  brandId: vendorShortcode.nullable(),
  family: productColorFamily,
  hex: productSwatchHex.nullable().default(null),
  source: colorSource.default("member"),
});
export type SetColorInput = z.infer<typeof setColorInput>;

/** The saved color. Only a save that changed something can be undone. */
export const setColorOut = colorRecord
  .extend({ changed: z.boolean() })
  .meta({ id: "SavedColor" });

export const undoColorInput = z.strictObject({
  id: colorShortcode.describe("The color to put back, as its CLR-… code."),
  savedAt: z.iso
    .datetime()
    .optional()
    .describe("The updatedAt of the save to undo; a later change is kept."),
});
export const undoColorOut = z.object({
  id: colorShortcode,
  /** The restored color, or null when undoing removed it. */
  color: colorRecord.nullable(),
});

export const deleteColorInput = z.strictObject({
  id: colorShortcode.describe("The color to delete, as its CLR-… code."),
});
export const deleteColorOut = z.object({
  id: colorShortcode,
  deleted: z.boolean(),
});

/** Give one product its own shade; null returns it to the brand's color. */
export const setProductColorInput = z.strictObject({
  productId: productShortcode,
  own: z.strictObject(ownShadeFields).nullable(),
  unset: unsetFamilies
    .optional()
    .describe(
      "With a null own: families the product is known not to have, as productColor returned them. Undo sends these back.",
    ),
});
export type SetProductColorInput = z.infer<typeof setProductColorInput>;
