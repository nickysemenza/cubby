import {
  colorRecord,
  colorTreeInput,
  colorTreeOut,
  deleteColorInput,
  deleteColorOut,
  productColorInput,
  productColorOut,
  setColorInput,
  setProductColorInput,
} from "@cubby/schemas/color";

import { defineContract, mutation, query } from "~/contracts/define";

/** Every surface that draws a product's color reads through these names. */
const COLOR_INVALIDATES = ["product", "inventory"] as const;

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
