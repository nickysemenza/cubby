import { describe, expect, it } from "vite-plus/test";

import { buildInventoryEmbeddingText, buildProductEmbeddingText } from "./text";

describe("apparel search text", () => {
  it("carries structured apparel facts without notes", () => {
    const productText = buildProductEmbeddingText({
      name: "Synthetic top",
      size: "M",
      sizeSystem: "Alpha",
      color: "Midnight",
      fit: "relaxed",
      materialComposition: "100% linen",
      careInstructions: "Do not hand wash",
      notes: "",
    });
    const expected = [
      "product: Synthetic top",
      "size: M",
      "size system: Alpha",
      "color: Midnight",
      "fit: relaxed",
      "material: 100% linen",
      "care: Do not hand wash",
    ].join("\n");

    expect(productText).toBe(expected);
    expect(buildInventoryEmbeddingText({ productText })).toBe(expected);
  });

  it("adds nothing for missing or blank facts", () => {
    expect(
      buildProductEmbeddingText({
        name: "Synthetic top",
        size: null,
        sizeSystem: undefined,
        color: "  ",
        fit: "",
        materialComposition: null,
        careInstructions: null,
        notes: null,
      }),
    ).toBe("product: Synthetic top");
  });
});
