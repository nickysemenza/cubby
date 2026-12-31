import type { SearchHit, SearchResultGroup } from "@cubby/schemas/search";
import { CATALOG_SYNC_ENTITY_KINDS } from "@cubby/schemas/sync";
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

function percentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.floor((p / 100) * sortedValues.length),
  );
  return sortedValues[idx]!;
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

  it("benchmarks 5,000-item catalog search (<5 ms p50 & p95) and single-item upsert (<1 ms)", () => {
    const adjectives = [
      "Organic",
      "Smoked",
      "Heirloom",
      "Stainless",
      "Ceramic",
      "Roasted",
      "Alpine",
      "Vintage",
      "Compact",
      "Artisan",
      "Cordless",
      "Sparkling",
      "Toasted",
      "Copper",
      "Fermented",
    ];
    const nouns = [
      "Skillet",
      "Tomato",
      "Olive",
      "Filter",
      "Espresso",
      "Basil",
      "Thermometer",
      "Towel",
      "Kettle",
      "Shovel",
      "Mustard",
      "Pasta",
      "Battery",
      "Planter",
      "Miso",
      "Broth",
      "Grinder",
      "Compost",
      "Blanket",
      "Sponge",
    ];
    const rooms = [
      "Pantry Shelf",
      "Garage Rack",
      "Greenhouse Bed",
      "Kitchen Drawer",
      "Basement Bin",
    ];

    const records: CatalogRecord[] = [];
    for (let i = 0; i < 5000; i += 1) {
      const entityKind =
        CATALOG_SYNC_ENTITY_KINDS[i % CATALOG_SYNC_ENTITY_KINDS.length]!;
      const adj = adjectives[i % adjectives.length]!;
      const noun = nouns[Math.floor(i / adjectives.length) % nouns.length]!;
      const room = rooms[i % rooms.length]!;
      const codePrefix = entityKind.slice(0, 3).toUpperCase();
      records.push({
        entityId: `bench-uuid-${i}`,
        entityKind,
        id: `${codePrefix}-${String(i).padStart(4, "0")}`,
        title: `${adj} ${noun} ${i}`,
        subtitle: `${room} · Series ${i % 97}`,
        typeHint: entityKind,
        aliases: i % 5 === 0 ? [`${noun} Classic ${i % 50}`] : [],
        keywords: i % 4 === 0 ? [`sku${i}`, `lot-${i % 250}`] : [],
        notesPreview: `Stored in ${room}. Notes for ${adj.toLowerCase()} ${noun.toLowerCase()} batch ${i % 100} with seasonal maintenance info.`,
        emoji: null,
        coverImageKey: null,
        facts: [`Batch ${i % 40}`, room],
        revision: String(i + 1),
      });
    }

    const index = new CatalogSearchIndex();
    const buildStart = performance.now();
    for (const record of records) {
      index.upsert(record);
    }
    const buildMs = performance.now() - buildStart;
    expect(index.size).toBe(5000);

    // Warm up JIT before measuring query latencies.
    const queries = [
      "organic skillet",
      "smok tom",
      "olive",
      "ceramic kettle",
      "pantry shelf",
      records[42]!.id,
      "sku1200",
      "basil classic",
      "cordless grinder",
      "greenhouse bed",
      "roasted espresso",
      "fermented miso",
      "stainless thermometer",
      "heirloom planter",
      "no-such-record-xyz",
      "copper",
      "toasted pasta",
      "vintage blanket",
      "alpine compost",
      "sparkling broth",
    ];
    for (const q of queries) {
      index.search(q, { limit: 12 });
    }

    const queryLatencies: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      for (const q of queries) {
        const t0 = performance.now();
        const res = index.search(q, { limit: 12 });
        queryLatencies.push(performance.now() - t0);
        if (q === "no-such-record-xyz") {
          // Intentionally exercises miss path.
        }
        expect(res.groups.length > 0, `query "${q}"`).toBe(
          q !== "no-such-record-xyz",
        );
      }
    }
    queryLatencies.sort((a, b) => a - b);
    const p50 = percentile(queryLatencies, 50);
    const p95 = percentile(queryLatencies, 95);

    // Measure incremental single-item update latency.
    const upsertLatencies: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const target = records[i * 100]!;
      const t0 = performance.now();
      index.upsert({
        ...target,
        title: `Updated ${target.title}`,
        revision: String(10_000 + i),
      });
      upsertLatencies.push(performance.now() - t0);
    }
    upsertLatencies.sort((a, b) => a - b);
    const upsertP50 = percentile(upsertLatencies, 50);
    const upsertP95 = percentile(upsertLatencies, 95);

    // Emit readable benchmark summary in test logs when run with --silent=false.
    console.info(
      `[catalog-bench 5k] build=${buildMs.toFixed(1)}ms query_p50=${p50.toFixed(3)}ms query_p95=${p95.toFixed(3)}ms upsert_p50=${upsertP50.toFixed(3)}ms upsert_p95=${upsertP95.toFixed(3)}ms`,
    );

    expect(p50).toBeLessThan(5);
    expect(p95).toBeLessThan(5);
    expect(upsertP50).toBeLessThan(1);
    expect(upsertP95).toBeLessThan(1);
  });
});
