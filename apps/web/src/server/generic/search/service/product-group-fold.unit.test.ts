import type { SearchHit, SearchResultGroup } from "@cubby/schemas/search";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { unfoldSearchGroupsForCommandMenu } from "~/domains/command-menu/ui/unfold-groups";

import {
  foldSearchResultGroups,
  type ProductGroupMembership,
} from "./product-group-fold";

const hit = (
  entityKind: SearchHit["entityKind"],
  seed: string,
  title: string,
): SearchHit => ({
  id: testShortcode(entityKind, seed),
  entityKind,
  title,
  subtitle: null,
  typeHint: null,
  imageUrl: null,
  facts: [],
  matchKind: "text",
  matchField: "title",
  matchReason: "Title text match",
  matchTerms: ["oil"],
});

const productGroup = (seed: string, title: string): SearchResultGroup => {
  const best = hit("product", seed, title);
  return {
    kind: "product",
    key: `product:${seed}`,
    primary: best,
    bestMatch: best,
    placementCount: 0,
    componentPlacementCount: 0,
    locationPaths: [],
    placements: [],
    componentPlacements: [],
    matchedActivity: [],
  };
};

const entityGroup = (
  entityKind: SearchHit["entityKind"],
  seed: string,
  title: string,
): SearchResultGroup => {
  const primary = hit(entityKind, seed, title);
  return {
    kind: "entity",
    key: `${entityKind}:${seed}`,
    primary,
    linkedProduct: null,
  };
};

describe("foldSearchResultGroups", () => {
  it("collapses later siblings under the best-ranked hit without moving the leader or non-products", () => {
    const recipe = entityGroup("recipe", "r1", "Olive Oil Cake");
    const oil32 = productGroup("p32", "Bramble Olive Oil 32 oz");
    const location = entityGroup("location", "l1", "Pantry Oil Shelf");
    const oil16 = productGroup("p16", "Bramble Olive Oil 16 oz");
    const oil64 = productGroup("p64", "Bramble Olive Oil 64 oz");
    const solo = productGroup("psolo", "Trellis Olive Oil");

    const memberships = new Map<string, ProductGroupMembership>([
      [
        oil32.primary.id,
        {
          brandId: "brand-1",
          groupKey: "g-oil",
          facts: { amount: { value: "32 oz", from: "name" } },
        },
      ],
      [
        oil16.primary.id,
        {
          brandId: "brand-1",
          groupKey: "g-oil",
          facts: { amount: { value: "16 oz", from: "name" } },
        },
      ],
      [
        oil64.primary.id,
        {
          brandId: "brand-1",
          groupKey: "g-oil",
          facts: { amount: { value: "64 oz", from: "name" } },
        },
      ],
      [
        solo.primary.id,
        {
          brandId: "brand-2",
          groupKey: "g-oil", // Different brand with same key must NOT collapse
          facts: { amount: { value: "16 oz", from: "name" } },
        },
      ],
    ]);

    const folded = foldSearchResultGroups(
      [recipe, oil32, location, oil16, oil64, solo],
      memberships,
    );

    expect(folded.map((g) => g.primary.title)).toEqual([
      "Olive Oil Cake",
      "Bramble Olive Oil 32 oz",
      "Pantry Oil Shelf",
      "Trellis Olive Oil",
    ]);
    expect(folded[1]?.foldedKind).toBe("sizes");
    expect(folded[1]?.foldedSiblings?.map((s) => s.primary.title)).toEqual([
      "Bramble Olive Oil 16 oz",
      "Bramble Olive Oil 64 oz",
    ]);
    expect(folded[1]?.foldedSiblings?.map((s) => s.factSummary)).toEqual([
      "16 oz",
      "64 oz",
    ]);
    expect(folded[3]?.foldedSiblings).toBeUndefined();
  });

  it("folds entity-kind product hits when search is scoped to products and labels versions when flavor differs", () => {
    const mint = entityGroup("product", "m1", "Bramble Tea Mint");
    const ginger = entityGroup("product", "m2", "Bramble Tea Ginger");
    const memberships = new Map<string, ProductGroupMembership>([
      [
        mint.primary.id,
        {
          brandId: "brand-1",
          groupKey: "g-tea",
          facts: { flavor: { value: "Mint", from: "name" } },
        },
      ],
      [
        ginger.primary.id,
        {
          brandId: "brand-1",
          groupKey: "g-tea",
          facts: { flavor: { value: "Ginger", from: "name" } },
        },
      ],
    ]);

    const folded = foldSearchResultGroups([mint, ginger], memberships);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.primary.title).toBe("Bramble Tea Mint");
    expect(folded[0]?.foldedKind).toBe("versions");
    expect(folded[0]?.foldedSiblings?.map((s) => s.primary.title)).toEqual([
      "Bramble Tea Ginger",
    ]);

    // Command menu unfolds siblings back into directly selectable items
    const unfolded = unfoldSearchGroupsForCommandMenu(folded);
    expect(unfolded.map((item) => item.primary.title)).toEqual([
      "Bramble Tea Mint",
      "Bramble Tea Ginger",
    ]);
    expect(unfolded.every((item) => item.foldedSiblings === undefined)).toBe(
      true,
    );
  });
});
