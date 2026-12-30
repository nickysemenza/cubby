import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { findGroupedSearchHits } from "~/server/generic/search/service/search-grouping.service";
import { findLexicalSearchCandidates } from "~/server/generic/search/service/search.service";
import {
  createProductIdentityFixture,
  listProductsFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
} from "./search-document";

type SyntheticCatalogItem = {
  key: string;
  name: string;
  aliases?: string[];
  body?: string;
  imageText?: string;
};

type JudgedQuery = {
  label: string;
  query: string | ((shortcodes: Record<string, string>) => string);
  /** Graded relevance (1 = peripheral/notes/caption, 2 = relevant, 3 = primary target). */
  judgments: Record<string, 1 | 2 | 3>;
};

const CATALOG: readonly SyntheticCatalogItem[] = [
  // Apple / typo / notes / caption cluster
  {
    key: "apple-soap",
    name: "Green Apple Soap",
    aliases: ["orchard hand wash"],
  },
  {
    key: "blue-apple-cider",
    name: "Blue Apple Cider",
  },
  {
    key: "apple-slicer",
    name: "Stainless Apple Slicer",
    aliases: ["fruit corer"],
  },
  {
    key: "apple-notes-distractor",
    name: "Plain Brass Hook",
    body: "Notes: apple apple apple apple aple aple stored near pantry shelf",
  },
  {
    key: "apple-caption-distractor",
    name: "Plain Ceramic Mug",
    imageText: "etched apple and aple emblem on bottom rim",
  },
  // Near-miss distractors for "aple" / "blue aple"
  {
    key: "maple-soap",
    name: "Green Maple Soap",
  },
  {
    key: "desk-stapler",
    name: "Heavy Desk Stapler",
  },
  {
    key: "sample-kit",
    name: "Travel Sample Kit",
  },
  {
    key: "blue-cable",
    name: "Blue Braided Cable",
  },
  // Shirt / multi-word cluster
  {
    key: "blue-cotton-shirt",
    name: "Blue Cotton Shirt",
    aliases: ["indigo oxford"],
  },
  {
    key: "blue-linen-shirt",
    name: "Blue Linen Shirt",
  },
  {
    key: "white-cotton-shirt",
    name: "White Cotton Shirt",
  },
  {
    key: "cotton-notes-item",
    name: "Cedar Clothes Hanger",
    body: "Notes: designed for blue cotton shirt care and collar shaping",
  },
  // Kitchen / alias / prefix / typo cluster
  {
    key: "calibrated-wrench",
    name: "Calibrated Wrench",
    aliases: ["torque spanner"],
  },
  {
    key: "wrench-notes-item",
    name: "Canvas Tool Roll",
    body: "Notes: holds calibratd wrench and socket adapters",
  },
  {
    key: "coffee-kettle",
    name: "Electric Gooseneck Kettle",
    aliases: ["pour over boiler"],
    body: "Notes: rapid boil temperature control",
  },
  {
    key: "coffee-dripper",
    name: "Ceramic Coffee Dripper",
    aliases: ["cone brewer"],
  },
  {
    key: "coffee-carafe",
    name: "Glass Coffee Carafe",
    aliases: ["french press"],
  },
  {
    key: "cast-iron-skillet",
    name: "Cast Iron Skillet",
    aliases: ["seasoned frying pan"],
    body: "Notes: compatible with induction stove and campfire grates",
  },
  {
    key: "dutch-oven",
    name: "Cast Iron Dutch Oven",
    aliases: ["sourdough vessel"],
    body: "Notes: compatible with induction stove up to 500F",
  },
  // Bath / bedroom / electronics typo & alias cluster
  {
    key: "lavender-shampoo",
    name: "Organic Lavender Shampoo",
  },
  {
    key: "shampoo-notes-item",
    name: "Silicone Travel Bottle",
    body: "Notes: refillable shampo and conditioner dispenser",
  },
  {
    key: "usbc-charger",
    name: "USB-C Fast Charger",
    aliases: ["power brick", "wall adapter"],
  },
  {
    key: "charger-notes-item",
    name: "Nylon Cord Pouch",
    body: "Notes: fits chager cables and spare plugs",
  },
  {
    key: "wool-blanket",
    name: "Merino Wool Blanket",
  },
  {
    key: "hardcover-notebook",
    name: "Dotted Hardcover Notebook",
    aliases: ["field journal"],
  },
  {
    key: "turquoise-vase",
    name: "Handblown Glass Vase",
    imageText: "cobalt rim with turquoise handle on sunny sill",
  },
  // Additional realistic distractors
  { key: "oak-tray", name: "Walnut Serving Tray" },
  { key: "brass-lamp", name: "Articulated Desk Lamp" },
  { key: "linen-apron", name: "Washed Linen Apron" },
  { key: "glass-jar", name: "Airtight Pantry Jar" },
  { key: "bamboo-rack", name: "Bamboo Dish Rack" },
];

/**
 * Judged by what a person would want first. Four entries keep a judgment that
 * search misses by decision: "aple", "chager" and "calibratd wrench" are also
 * spelled that way in notes, and a direct note match ranks before a typo;
 * "calibrat" is half typed, and notes match whole words only.
 */
const JUDGED_QUERIES: readonly JudgedQuery[] = [
  // Exact title
  {
    label: "exact: Green Apple Soap",
    query: "green apple soap",
    judgments: { "apple-soap": 3 },
  },
  {
    label: "exact: Cast Iron Skillet",
    query: "cast iron skillet",
    judgments: { "cast-iron-skillet": 3 },
  },
  {
    label: "exact: Merino Wool Blanket",
    query: "merino wool blanket",
    judgments: { "wool-blanket": 3 },
  },

  // Prefix
  {
    label: "prefix: green app",
    query: "green app",
    judgments: { "apple-soap": 3 },
  },
  {
    label: "prefix: calibrat",
    query: "calibrat",
    judgments: { "calibrated-wrench": 3, "wrench-notes-item": 1 },
  },
  {
    label: "prefix: usb-c fast",
    query: "usb-c fast",
    judgments: { "usbc-charger": 3 },
  },

  // Multi-word (title hits must outrank repeated notes hits)
  {
    label: "multiWord: blue cotton shirt",
    query: "blue cotton shirt",
    judgments: { "blue-cotton-shirt": 3, "cotton-notes-item": 1 },
  },
  {
    label: "multiWord: apple (title before heavily repeated notes/caption)",
    query: "apple",
    judgments: {
      "apple-soap": 3,
      "blue-apple-cider": 3,
      "apple-slicer": 3,
      "apple-notes-distractor": 1,
      "apple-caption-distractor": 1,
    },
  },
  {
    label: "multiWord: coffee carafe",
    query: "coffee carafe",
    judgments: { "coffee-carafe": 3 },
  },

  // Typo (word-level typo in multi-word titles, outranking notes/caption hits)
  {
    label:
      "typo: aple (title typos ahead of notes/caption, rejecting maple/stapler)",
    query: "aple",
    judgments: {
      "apple-soap": 3,
      "blue-apple-cider": 3,
      "apple-slicer": 3,
      "apple-notes-distractor": 1,
      "apple-caption-distractor": 1,
    },
  },
  {
    label: "typo: blue aple (multi-word typo rejecting blue cable)",
    query: "blue aple",
    judgments: { "blue-apple-cider": 3 },
  },
  {
    label: "typo: chager (ahead of notes)",
    query: "chager",
    judgments: { "usbc-charger": 3, "charger-notes-item": 1 },
  },
  {
    label: "typo: shampo (ahead of notes)",
    query: "shampo",
    judgments: { "lavender-shampoo": 3, "shampoo-notes-item": 1 },
  },
  {
    label: "typo: blnket",
    query: "blnket",
    judgments: { "wool-blanket": 3 },
  },
  {
    label: "typo: coffe",
    query: "coffe",
    judgments: { "coffee-dripper": 3, "coffee-carafe": 3 },
  },
  {
    label: "typo: calibratd wrench (ahead of notes)",
    query: "calibratd wrench",
    judgments: { "calibrated-wrench": 3, "wrench-notes-item": 1 },
  },
  {
    label: "typo: notebok",
    query: "notebok",
    judgments: { "hardcover-notebook": 3 },
  },

  // Alias
  {
    label: "alias: torque spanner",
    query: "torque spanner",
    judgments: { "calibrated-wrench": 3 },
  },
  {
    label: "alias: french press",
    query: "french press",
    judgments: { "coffee-carafe": 3 },
  },
  {
    label: "alias: power brick",
    query: "power brick",
    judgments: { "usbc-charger": 3 },
  },
  {
    label: "alias: sourdough vessel",
    query: "sourdough vessel",
    judgments: { "dutch-oven": 3 },
  },

  // Shortcode
  {
    label: "shortcode: exact product shortcode",
    query: (shortcodes) => shortcodes["coffee-kettle"]!,
    judgments: { "coffee-kettle": 3 },
  },

  // Notes-only & photo-caption-only
  {
    label: "notesOnly: induction stove",
    query: "induction stove",
    judgments: { "cast-iron-skillet": 2, "dutch-oven": 2 },
  },
  {
    label: "notesOnly: turquoise handle (photo caption)",
    query: "turquoise handle",
    judgments: { "turquoise-vase": 2 },
  },
];

function dcgAtK(relevances: readonly number[], k: number): number {
  let score = 0;
  for (let i = 0; i < Math.min(k, relevances.length); i++) {
    const rel = relevances[i] ?? 0;
    if (rel > 0) score += (2 ** rel - 1) / Math.log2(i + 2);
  }
  return score;
}

function ndcgAtK(
  rankedKeys: readonly string[],
  judgments: Readonly<Record<string, number>>,
  k: number,
): number {
  const idealRels = Object.values(judgments).sort((a, b) => b - a);
  const idcg = dcgAtK(idealRels, k);
  if (idcg === 0) return 1;
  const actualRels = rankedKeys.slice(0, k).map((key) => judgments[key] ?? 0);
  return dcgAtK(actualRels, k) / idcg;
}

function recallAtK(
  rankedKeys: readonly string[],
  judgments: Readonly<Record<string, number>>,
  k: number,
): number {
  const relevant = new Set(
    Object.entries(judgments)
      .filter(([, rel]) => rel > 0)
      .map(([key]) => key),
  );
  if (relevant.size === 0) return 1;
  const found = new Set(
    rankedKeys.slice(0, k).filter((key) => relevant.has(key)),
  );
  return found.size / relevant.size;
}

describe("lexical search judged quality", () => {
  const ctx = withTestDb();

  it("meets nDCG@5 and Recall@20 quality floors across flat, grouped, and list search", async () => {
    const keyByTitle = new Map<string, string>();
    const shortcodes: Record<string, string> = {};

    for (const item of CATALOG) {
      const created = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({
          name: item.name,
          aliases: item.aliases,
        }),
        ctx.actor,
      );
      keyByTitle.set(item.name, item.key);
      shortcodes[item.key] = created.id;

      const prepared = await prepareSearchDocuments(ctx.db, [
        { entityKind: "product", entityId: created.entityId },
      ]);
      await publishPreparedSearchDocuments(ctx.db, {
        ...prepared,
        entries: prepared.entries.map((entry) => ({
          ...entry,
          body: item.body ?? entry.body,
          imageText: item.imageText ?? entry.imageText,
        })),
      });
    }

    const keys = (titles: readonly string[]) =>
      titles.map((title) => keyByTitle.get(title) ?? `unknown:${title}`);
    const scores: Array<{
      surface: string;
      label: string;
      ndcg5: number;
      recall20: number;
    }> = [];
    for (const { label, judgments, ...judged } of JUDGED_QUERIES) {
      const query =
        typeof judged.query === "function"
          ? judged.query(shortcodes)
          : judged.query;
      const input = { query, entityKinds: ["product" as const], limit: 20 };
      const [flat, grouped, list] = await Promise.all([
        findLexicalSearchCandidates(ctx.db, input),
        findGroupedSearchHits(ctx.db, input),
        listProductsFixture(ctx.db, { searchQuery: query }),
      ]);
      for (const [surface, titles] of Object.entries({
        flat: flat.map((hit) => hit.title),
        grouped: grouped.groups.map((group) => group.primary.title),
        list: list.data.map((row) => row.name),
      }))
        scores.push({
          surface,
          label,
          ndcg5: ndcgAtK(keys(titles), judgments, 5),
          recall20: recallAtK(keys(titles), judgments, 20),
        });
    }

    const surfaces = ["flat", "grouped", "list"].map((surface) => {
      const rows = scores.filter((row) => row.surface === surface);
      const average = (metric: "ndcg5" | "recall20") =>
        rows.reduce((sum, row) => sum + row[metric], 0) / rows.length;
      return {
        surface,
        ndcg5: average("ndcg5"),
        recall20: average("recall20"),
      };
    });
    expect(
      surfaces.filter((score) => score.ndcg5 < 0.95 || score.recall20 < 0.97),
    ).toEqual([]);
    // A query outside the documented misses must stay perfect everywhere.
    expect([
      ...new Set(
        scores
          .filter((row) => row.ndcg5 < 1 || row.recall20 < 1)
          .map((row) => row.label.replace(/ \(.*/u, "")),
      ),
    ]).toEqual([
      "prefix: calibrat",
      "typo: aple",
      "typo: chager",
      "typo: calibratd wrench",
    ]);
  });
});
