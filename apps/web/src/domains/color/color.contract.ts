import {
  colorRecord,
  colorShortcode,
  colorTreeInput,
  colorTreeOut,
  deleteColorInput,
  deleteColorOut,
  productColorInput,
  productColorOut,
  setColorInput,
  setProductColorInput,
} from "@cubby/schemas/color";
import { productShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

/** Every surface that draws a product's color reads through these names. */
const COLOR_INVALIDATES = ["product", "inventory"] as const;

const undoColorInput = z.strictObject({
  id: colorShortcode.describe("The color to put back, as its CLR-… code."),
});
const undoColorOut = z.object({
  id: colorShortcode,
  /** The restored color, or null when undoing removed it. */
  color: colorRecord.nullable(),
});

export const fillProductColorsInput = z.strictObject({
  productIds: z
    .array(productShortcode)
    .min(1)
    .max(50)
    .describe("Products to read, as PRD-… codes."),
  dryRun: z
    .boolean()
    .default(true)
    .describe("Propose without writing. Set false to apply."),
});
const plannedColor = colorRecord
  .pick({ name: true, family: true, hex: true, source: true })
  .extend({
    /** Null in a dry run for a color that does not exist yet. */
    id: colorShortcode.nullable(),
    action: z.enum(["create", "use"]),
    /** True for the word every brand shares, false for the brand's own. */
    shared: z.boolean(),
  });
export const fillProductColorsOut = z.object({
  dryRun: z.boolean(),
  products: z.array(
    z.object({
      productId: productShortcode,
      name: z.string(),
      /** The color text before this call. */
      color: z.string().nullable(),
      /** The color found in the product's name, when it had none. */
      proposedColor: z.string().nullable(),
      /** It keeps a family or shade of its own, so its brand's is not shown. */
      hasOwnColor: z.boolean(),
      colors: z.array(plannedColor),
      error: z.string().nullable(),
    }),
  ),
  /** How many of these products keep a family or shade of their own. */
  withOwnColor: z.number().int().nonnegative(),
  /** Undo with `deleteColor`. */
  createdColorIds: z.array(colorShortcode),
  /** Undo with a product update that clears `color`. */
  filledProductIds: z.array(productShortcode),
});

export const colorContract = defineContract(
  "color",
  {
    colorTree: query({
      description:
        "Colors from family to shared word to each brand's own color to the products using it, optionally for one family. Each color carries its resolved shade, product count and a few sample products.",
      input: colorTreeInput,
      output: colorTreeOut,
      cache: { tags: [["product"]] },
    }),
    productColor: query({
      native: true,
      description:
        "One product's color: the shade to draw, the brand color or shared word behind it, any shade of its own, and how many products share that brand and color name.",
      input: productColorInput,
      output: productColorOut,
      cache: { tags: [["product"]] },
    }),
    setColor: mutation({
      native: true,
      description:
        "Set the family and up to two hex shades of a brand's color name, or of the shared word when brandId is null, creating it if needed. Every product with that brand and color name shows it; no product is rewritten. A manufacturer, photo or ai source never replaces a member's value.",
      input: setColorInput,
      output: colorRecord,
      invalidates: COLOR_INVALIDATES,
    }),
    deleteColor: mutation({
      description:
        "Remove a brand's color or a shared word. Its products fall back to the next level.",
      input: deleteColorInput,
      output: deleteColorOut,
      destructive: true,
      invalidates: COLOR_INVALIDATES,
    }),
    undoColorChange: mutation({
      description:
        "Undo a color's last recorded change: a created color is removed, a changed or deleted one gets its earlier values back. Refuses when it changed since, or when another color has taken its name.",
      input: undoColorInput,
      output: undoColorOut,
      invalidates: COLOR_INVALIDATES,
    }),
    fillProductColors: mutation({
      description:
        "Read missing colors from product names (clothing, filament and paint) and describe color names that have no entry yet. Proposes by default; with dryRun false it writes them and returns what it created, so deleteColor and a product update can undo it.",
      input: fillProductColorsInput,
      output: fillProductColorsOut,
      invalidates: COLOR_INVALIDATES,
    }),
    setProductColor: mutation({
      native: true,
      description:
        "Give one product its own family and shade (faded, dyed or mislabeled), leaving the brand's color alone. Null returns it to the brand's color.",
      input: setProductColorInput,
      output: productColorOut,
      invalidates: COLOR_INVALIDATES,
    }),
  },
  { exposure: "capability", mcpToolGroup: "machinery" },
);
