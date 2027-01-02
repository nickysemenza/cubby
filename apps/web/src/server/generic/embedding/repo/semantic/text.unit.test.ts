import { describe, expect, it } from "vite-plus/test";

import { buildInventoryEmbeddingText, buildProductEmbeddingText } from "./text";

describe("apparel search text", () => {
  it("carries structured apparel facts and notes", () => {
    const productText = buildProductEmbeddingText({
      name: "Synthetic top",
      size: "M",
      color: "Midnight",
      fit: "relaxed",
      materialComposition: "100% linen",
      careInstructions: "Do not hand wash",
      notes: "Pack for summer trips",
    });
    const expected = [
      "product: Synthetic top",
      "size: M",
      "color: Midnight",
      "fit: relaxed",
      "material: 100% linen",
      "care: Do not hand wash",
      "notes: Pack for summer trips",
    ].join("\n");

    expect(productText).toBe(expected);
    expect(buildInventoryEmbeddingText({ productText })).toBe(expected);
  });

  it("adds nothing for missing or blank facts", () => {
    expect(
      buildProductEmbeddingText({
        name: "Synthetic top",
        size: null,
        color: "  ",
        fit: "",
        materialComposition: null,
        careInstructions: null,
        notes: null,
      }),
    ).toBe("product: Synthetic top");
  });
});
