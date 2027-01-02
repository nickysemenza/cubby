import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { WardrobeOutfitPiece } from "@cubby/schemas/wardrobe";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyWardrobeSlot,
  matchWardrobeOutfits,
  outfitAlternativesFor,
  selectHostedOutfitCandidates,
} from "./wardrobe-outfit-matching";

function makePiece(
  overrides: Omit<Partial<WardrobeOutfitPiece>, "id" | "productId"> & {
    id: string;
    productId: string;
    title: string;
    type: string;
  },
): WardrobeOutfitPiece {
  return {
    id: parseShortcodeFor("inventory", overrides.id),
    productId: parseShortcodeFor("product", overrides.productId),
    title: overrides.title,
    type: overrides.type,
    slot: classifyWardrobeSlot(overrides.type),
    color: overrides.color ?? "black",
    secondaryColor: overrides.secondaryColor ?? null,
    photoUrl: null,
    availableQuantity: overrides.availableQuantity ?? 1,
  };
}

describe("wardrobe-outfit-matching", () => {
  const pieces: WardrobeOutfitPiece[] = [
    makePiece({
      id: "INV-2A3B",
      productId: "PRD-2A3B",
      title: "White linen shirt",
      type: "shirt",
      color: "white",
    }),
    makePiece({
      id: "INV-2A3C",
      productId: "PRD-2A3C",
      title: "Green cotton tee",
      type: "t-shirt",
      color: "green",
    }),
    makePiece({
      id: "INV-2A3D",
      productId: "PRD-2A3D",
      title: "Navy jeans",
      type: "jeans",
      color: "navy",
    }),
    makePiece({
      id: "INV-2A3E",
      productId: "PRD-2A3E",
      title: "Black heels",
      type: "heels",
      color: "black",
    }),
    makePiece({
      id: "INV-2A3F",
      productId: "PRD-2A3F",
      title: "White sneakers",
      type: "sneakers",
      color: "white",
    }),
  ];

  it("excludes negated terms including comma-continued lists and honors flat cues", () => {
    const commaResult = matchWardrobeOutfits({
      pieces,
      prompt: "without green, heels",
    });
    expect(commaResult.eligible.map((p) => p.title)).not.toContain(
      "Black heels",
    );
    expect(commaResult.eligible.map((p) => p.title)).not.toContain(
      "Green cotton tee",
    );

    const flatResult = matchWardrobeOutfits({
      pieces,
      prompt: "flat shoes only",
    });
    expect(flatResult.eligible.map((p) => p.title)).toContain("White sneakers");
    expect(flatResult.eligible.map((p) => p.title)).not.toContain(
      "Black heels",
    );
  });

  it("ranks outfits by color cue and returns alternatives and hosted candidates", () => {
    const { outfits, eligible, excludedByPromptCount } = matchWardrobeOutfits({
      pieces,
      prompt: "casual green, no heels",
    });
    expect(eligible.length).toBe(4);
    expect(excludedByPromptCount).toBe(1);
    expect(outfits).toHaveLength(2);
    expect(outfits[0]?.pieces.map((p) => p.title)).toContain(
      "Green cotton tee",
    );
    expect(outfits[0]?.pieces.map((p) => p.title)).not.toContain("Black heels");
    expect(outfits[0]?.explanation).toBe(
      "Green cotton tee matches the green color cue.",
    );
    expect(outfits[0]?.gaps).toEqual([]);

    const swaps = outfitAlternativesFor({
      replaceProductId: parseShortcodeFor("product", "PRD-2A3C"),
      outfitProductIds: outfits[0]!.pieces.map((p) => p.productId),
      pieces,
      prompt: "casual green, no heels",
    });
    expect(swaps.map((p) => p.title)).toEqual(["White linen shirt"]);

    const hosted = selectHostedOutfitCandidates({
      pieces,
      prompt: "no heels",
      anchorProductId: parseShortcodeFor("product", "PRD-2A3B"),
    });
    expect(hosted[0]?.productId).toBe(parseShortcodeFor("product", "PRD-2A3B"));
    expect(hosted.some((p) => p.title === "Black heels")).toBe(false);
  });
});
