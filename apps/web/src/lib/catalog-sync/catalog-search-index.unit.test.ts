import type { SearchHit, SearchResultGroup } from "@cubby/schemas/search";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { CatalogSearchIndex } from "./catalog-search-index";
import type { CatalogRecord } from "./catalog-types";

function groupHit(group: SearchResultGroup | undefined): SearchHit | undefined {
  if (!group) return undefined;
  return group.kind === "entity" ? group.primary : group.bestMatch;
}

function makeRecord(
  overrides: Partial<CatalogRecord> &
    Pick<CatalogRecord, "entityId" | "id" | "title">,
): CatalogRecord {
  return {
    entityKind: "product",
    subtitle: null,
    typeHint: null,
    aliases: [],
    keywords: [],
    notesPreview: "",
    emoji: null,
    coverImageKey: null,
    facts: [],
    revision: "1",
    ...overrides,
  };
}

describe("CatalogSearchIndex", () => {
  it("ranks matches in Cubby's exact tier order: shortcode > exact title > alias/keyword > title starts-with > word-start > notes", () => {
    const index = new CatalogSearchIndex();
    const notesHit = makeRecord({
      entityId: "u-notes",
      id: testShortcode("product", "PRD-N001"),
      title: "Glass Storage Jar",
      subtitle: "Pantry container",
      notesPreview: "Best kept filled with olive oil blend",
    });
    const wordStartHit = makeRecord({
      entityId: "u-word",
      id: testShortcode("product", "PRD-W001"),
      title: "Extra Virgin Olive Oil",
    });
    const startsWithHit = makeRecord({
      entityId: "u-prefix",
      id: testShortcode("product", "PRD-P001"),
      title: "Olive Oil Spray",
    });
    const aliasHit = makeRecord({
      entityId: "u-alias",
      id: testShortcode("product", "PRD-A001"),
      title: "California EVOO Bottle",
      aliases: ["Olive Oil"],
    });
    const keywordHit = makeRecord({
      entityId: "u-kw",
      id: testShortcode("product", "PRD-K001"),
      title: "Cold Pressed Cooking Fat",
      keywords: ["olive oil"],
    });
    const exactTitleHit = makeRecord({
      entityId: "u-exact",
      id: testShortcode("product", "PRD-E001"),
      title: "Olive Oil",
    });

    for (const record of [
      notesHit,
      wordStartHit,
      startsWithHit,
      aliasHit,
      keywordHit,
      exactTitleHit,
    ]) {
      index.upsert(record);
    }

    const result = index.search("olive oil");
    const ids = result.groups.map((group) => group.primary.id);
    expect(ids).toEqual([
      exactTitleHit.id,
      aliasHit.id,
      keywordHit.id,
      startsWithHit.id,
      wordStartHit.id,
      notesHit.id,
    ]);
    expect(groupHit(result.groups[0])?.matchKind).toBe("exact");
    expect(groupHit(result.groups[0])?.matchField).toBe("title");
    expect(groupHit(result.groups[1])?.matchField).toBe("alias");
    expect(groupHit(result.groups[2])?.matchField).toBe("keyword");
    expect(groupHit(result.groups[3])?.matchKind).toBe("prefix");
    expect(groupHit(result.groups[4])?.matchKind).toBe("text");
    expect(groupHit(result.groups[5])?.matchField).toBe("body");
    expect(groupHit(result.groups[5])?.matchSnippet).toContain("olive oil");
    expect(result.countsByKind.product).toBe(6);

    // Exact shortcode lookup beats everything at tier 0.
    const byCode = index.search(notesHit.id.toLowerCase());
    expect(byCode.groups[0]?.primary.id).toBe(notesHit.id);
    expect(groupHit(byCode.groups[0])?.matchField).toBe("shortcode");
    expect(groupHit(byCode.groups[0])?.scores?.tier).toBe(0);
  });

  it("supports multi-token prefix AND matching and ignores interstitial stopwords", () => {
    const index = new CatalogSearchIndex();
    index.upsert(
      makeRecord({
        entityId: "u-1",
        id: testShortcode("product", "PRD-1001"),
        title: "Lodge Cast Iron Skillet",
      }),
    );
    index.upsert(
      makeRecord({
        entityId: "u-2",
        id: testShortcode("product", "PRD-1002"),
        title: "Lodge Cast Iron Dutch Oven",
      }),
    );
    index.upsert(
      makeRecord({
        entityId: "u-3",
        id: testShortcode("recipe", "RCP-1003"),
        entityKind: "recipe",
        title: "Jar of Wildflower Honey",
      }),
    );

    const skillet = index.search("cas sk");
    expect(skillet.groups.map((g) => g.primary.id)).toEqual([
      testShortcode("product", "PRD-1001"),
    ]);

    const honey = index.search("jar of honey");
    expect(honey.groups.map((g) => g.primary.id)).toEqual([
      testShortcode("recipe", "RCP-1003"),
    ]);
  });

  it("handles incremental upsert, shortcode change via same entityId, delete, and scope filtering", () => {
    const index = new CatalogSearchIndex();
    const oldCode = testShortcode("product", "PRD-OLD1");
    const newCode = testShortcode("product", "PRD-NEW1");
    const recipeCode = testShortcode("recipe", "RCP-2001");

    index.upsert(
      makeRecord({
        entityId: "same-uuid",
        id: oldCode,
        title: "Sourdough Starter",
        coverImageKey: "images/starter.jpg",
        emoji: "🍞",
        facts: ["Active", "Rye", "2024", "DroppedFourthFact"],
      }),
    );
    index.upsert(
      makeRecord({
        entityId: "recipe-uuid",
        entityKind: "recipe",
        id: recipeCode,
        title: "Sourdough Country Loaf",
      }),
    );

    // Update shortcode & title for the same internal entityId.
    index.upsert(
      makeRecord({
        entityId: "same-uuid",
        id: newCode,
        title: "Sourdough Levain",
        coverImageKey: "https://cdn.example.test/levain.jpg",
        emoji: "🥖",
        facts: ["Active", "Rye", "2024", "Extra"],
      }),
    );

    expect(index.size).toBe(2);
    expect(index.search(oldCode).groups).toHaveLength(0);
    const byNewCode = index.search(newCode);
    expect(byNewCode.groups).toHaveLength(1);
    expect(byNewCode.groups[0]?.primary.title).toBe("Sourdough Levain");
    expect(byNewCode.groups[0]?.primary.imageUrl).toBe(
      "https://cdn.example.test/levain.jpg",
    );
    expect(byNewCode.groups[0]?.primary.emoji).toBe("🥖");
    expect(byNewCode.groups[0]?.primary.facts).toEqual([
      "Active",
      "Rye",
      "2024",
    ]);

    // Scope filtering: catalog kind returns only that kind; non-catalog returns empty.
    const onlyRecipes = index.search("sourdough", { entityKind: "recipe" });
    expect(onlyRecipes.groups.map((g) => g.primary.id)).toEqual([recipeCode]);

    const nonCatalog = index.search("sourdough", { entityKind: "purchase" });
    expect(nonCatalog.groups).toEqual([]);

    // Incremental delete removes postings cleanly.
    expect(index.delete("same-uuid")).toBe(true);
    expect(index.size).toBe(1);
    expect(index.search("levain").groups).toHaveLength(0);
  });

  it("matches legacy 1-letter P- and L- QR shortcodes at tier 0 both unscoped and scoped", () => {
    const index = new CatalogSearchIndex();
    const productCode = testShortcode("product", "PRD-4K7M");
    const locationCode = testShortcode("location", "LOC-A3F2");
    index.upsert(
      makeRecord({
        entityId: "p-legacy",
        entityKind: "product",
        id: productCode,
        title: "Synthetic Pantry Jar",
      }),
    );
    index.upsert(
      makeRecord({
        entityId: "l-legacy",
        entityKind: "location",
        id: locationCode,
        title: "Synthetic Top Shelf",
      }),
    );

    const byLegacyProduct = index.search("p-4k7m", { entityKind: "product" });
    expect(byLegacyProduct.groups[0]?.primary.id).toBe(productCode);
    expect(groupHit(byLegacyProduct.groups[0])?.matchField).toBe("shortcode");
    expect(groupHit(byLegacyProduct.groups[0])?.scores?.tier).toBe(0);

    const byLegacyLocation = index.search("L-A3F2");
    expect(byLegacyLocation.groups[0]?.primary.id).toBe(locationCode);
    expect(groupHit(byLegacyLocation.groups[0])?.matchField).toBe("shortcode");
    expect(groupHit(byLegacyLocation.groups[0])?.scores?.tier).toBe(0);
  });
});
