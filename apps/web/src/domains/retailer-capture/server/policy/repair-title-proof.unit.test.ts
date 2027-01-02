import { describe, expect, it } from "vite-plus/test";

import {
  extractTitleEvidenceTokens,
  isFullName,
  matchesProductTitles,
  statesMore,
  titleEvidenceTokenSet,
  tokenSetCorroboratesTitle,
} from "./repair-title-proof";

function corroborates(evidenceText: string, title: string): boolean {
  return tokenSetCorroboratesTitle(titleEvidenceTokenSet(evidenceText), title);
}

describe("extractTitleEvidenceTokens", () => {
  it("keeps decimals intact while splitting unrelated periods", () => {
    expect(corroborates("Bottle 5,1 L", "Bottle 1,5 L")).toBe(false);
    expect(corroborates("Bottle 1,5 L", "Bottle 1,5 L")).toBe(true);
    expect(extractTitleEvidenceTokens("Bottle 1.5 L")).toEqual([
      "bottle",
      "1.5",
      "l",
    ]);
    expect(extractTitleEvidenceTokens("Bottle 5.1 L")).toEqual([
      "bottle",
      "5.1",
      "l",
    ]);
    expect(extractTitleEvidenceTokens("Serum .5 oz (v1.5.2) 1.5x2.5")).toEqual([
      "serum",
      ".5",
      "oz",
      "v1.5.2",
      "1.5x2.5",
    ]);
    expect(extractTitleEvidenceTokens("No.5 12 fl. oz. 1..5 ...5")).toEqual([
      "no",
      "5",
      "12",
      "fl",
      "oz",
      "1",
      "5",
      "5",
    ]);
  });

  it("preserves Unicode letters, normalizes NFC/NFD, and folds internal apostrophes without merging measurements", () => {
    expect(
      extractTitleEvidenceTokens("Cafe\u0301 Cre\u0300me 抹茶 100g"),
    ).toEqual(["café", "crème", "抹茶", "100g"]);
    expect(extractTitleEvidenceTokens("Men's Merino Polo 5'6\"")).toEqual([
      "mens",
      "merino",
      "polo",
      "5",
      "6",
    ]);
  });
});

describe("tokenSetCorroboratesTitle", () => {
  it("distinguishes variants and quantities from punctuation", () => {
    expect(corroborates("Mug (Blue),5 oz", "Mug (Blue), 5 oz")).toBe(true);
    expect(corroborates("Mug 2/1 in", "Mug 1/2 in")).toBe(false);
    expect(corroborates("Grade B Syrup", "Grade A Syrup")).toBe(false);
    expect(corroborates("Bottle 12 oz", "12 oz")).toBe(false);
    expect(corroborates("Bottle 12oz", "12oz")).toBe(false);
    expect(corroborates("Bottle 2 Pack", "2 Pack")).toBe(false);
  });

  it("rejects long titles when a distinguishing color token differs", () => {
    const redPage =
      "Synthetic Heavyweight Brushed Cotton Travel Jacket - Red - SKU SYN-101";
    const navyTitle = "Synthetic Heavyweight Brushed Cotton Travel Jacket Navy";
    const redTitle = "Synthetic Heavyweight Brushed Cotton Travel Jacket Red";

    expect(corroborates(redPage, navyTitle)).toBe(false);
    expect(corroborates(redPage, redTitle)).toBe(true);
  });

  it("rejects titles when size tokens differ (single-letter, multi-letter, full word, and possessive safety)", () => {
    expect(
      corroborates(
        "Synthetic Merino Crew Sweater Size L",
        "Synthetic Merino Crew Sweater Size M",
      ),
    ).toBe(false);
    expect(
      corroborates(
        "Synthetic Merino Crew Sweater Size XXL",
        "Synthetic Merino Crew Sweater Size XL",
      ),
    ).toBe(false);
    expect(
      corroborates(
        "Synthetic Merino Crew Sweater Large",
        "Synthetic Merino Crew Sweater Medium",
      ),
    ).toBe(false);
    expect(
      corroborates(
        "Men's Synthetic Merino Crew Polo - Large",
        "Men's Synthetic Merino Crew Polo - S",
      ),
    ).toBe(false);
    expect(
      corroborates(
        "Men’s Synthetic Merino Crew Polo - S",
        "Men's Synthetic Merino Crew Polo - S",
      ),
    ).toBe(true);
  });

  it("keeps decimals intact to reject swapped or shifted decimal values", () => {
    expect(
      corroborates(
        "Synthetic Insulated Steel Carafe 5.1 L",
        "Synthetic Insulated Steel Carafe 1.5 L",
      ),
    ).toBe(false);
    expect(
      corroborates(
        "Synthetic Insulated Steel Carafe 1.5 L",
        "Synthetic Insulated Steel Carafe 1.5 L",
      ),
    ).toBe(true);
    expect(
      corroborates(
        "Synthetic Concentrated Oil 5.1oz",
        "Synthetic Concentrated Oil 1.5oz",
      ),
    ).toBe(false);
    expect(
      corroborates(
        "Synthetic Concentrated Oil 5 oz",
        "Synthetic Concentrated Oil .5 oz",
      ),
    ).toBe(false);
    expect(
      corroborates(
        "Synthetic Concentrated Oil .5 oz",
        "Synthetic Concentrated Oil .5 oz",
      ),
    ).toBe(true);
    expect(
      corroborates(
        "Synthetic Adapter Kit v2.5.1",
        "Synthetic Adapter Kit v1.5.2",
      ),
    ).toBe(false);
  });

  it("corroborates and distinguishes Unicode titles across scripts and combining marks", () => {
    expect(corroborates("宇治 抹茶 100g 袋", "抹茶 100g")).toBe(true);
    expect(corroborates("宇治 ほうじ茶 100g 袋", "抹茶 100g")).toBe(false);
    expect(corroborates("有機 抹茶 パウダー", "抹茶")).toBe(true);

    expect(
      corroborates(
        "Synthetic Cafe\u0301 Cre\u0300me Whole Bean 12 oz",
        "Synthetic Café Crème Whole Bean 12 oz",
      ),
    ).toBe(true);
    expect(
      corroborates(
        "Synthetic Crème Fraîche Ceramic Dish",
        "Synthetic Crème Brûlée Ceramic Dish",
      ),
    ).toBe(false);
    expect(
      corroborates(
        "Synthetic Cafe Noir Roast 12 oz",
        "Synthetic Café Noir Roast 12 oz",
      ),
    ).toBe(false);

    expect(corroborates("Συνθετική κρέμα 50 ml", "Κρέμα 50 ml")).toBe(true);
    expect(corroborates("Συνθετικό σαπούνι 50 ml", "Κρέμα 50 ml")).toBe(false);
  });

  it("requires numbers, units, and Unicode fractions to match", () => {
    expect(
      corroborates(
        "Synthetic Sparkle Water 16 oz",
        "Synthetic Sparkle Water 12 oz",
      ),
    ).toBe(false);
    expect(
      corroborates("Synthetic Flour Bag 5 kg", "Synthetic Flour Bag 5 lb"),
    ).toBe(false);
    expect(
      corroborates(
        "Synthetic Glass Pitcher ¼ Gallon",
        "Synthetic Glass Pitcher ½ Gallon",
      ),
    ).toBe(false);
    expect(
      corroborates(
        "Synthetic Glass Pitcher ½ Gallon",
        "Synthetic Glass Pitcher ½ Gallon",
      ),
    ).toBe(true);
  });

  it("allows benign punctuation, case, and stop words", () => {
    expect(
      corroborates(
        "SYNTHETIC LONG SLEEVE JACKET — NAVY / LARGE (12 FL OZ) & TRAVEL BAG",
        "Synthetic Long-Sleeve Jacket, Navy (Large) 12 fl. oz. and Travel Bag™",
      ),
    ).toBe(true);
    expect(
      corroborates(
        "Synthetic Ceramic Mug 2",
        "The Synthetic Ceramic Mug with Pack of 2 (Qty)",
      ),
    ).toBe(true);
  });

  it("rejects empty, generic-only, and unit-or-size-only titles", () => {
    const richEvidence =
      "Order Item Purchase Qty The Pack of a fl oz lb kg count size M L S XL XXL";
    for (const title of [
      "",
      "---",
      "Order Item",
      "The Pack",
      "Purchase Qty",
      "a of the and",
      "oz",
      "fl oz",
      "lb",
      "count",
      "size",
      "M",
      "Size M",
      "Size XL",
      "Order Item Size L",
      "Pack of fl oz",
    ]) {
      expect(
        corroborates(richEvidence, title),
        `expected reject for "${title}"`,
      ).toBe(false);
    }
  });
});

it("holds accessory, bundle and underspecified catalog names in either direction", () => {
  const mug = "Ceramic Mug Violet";
  const listing = titleEvidenceTokenSet(mug);
  for (const other of [
    "Lid for Ceramic Mug Violet",
    "Ceramic Mug Violet and Saucer",
    "Ceramic Mug",
  ]) {
    expect(matchesProductTitles(listing, [mug, other])).toBe(false);
    expect(matchesProductTitles(titleEvidenceTokenSet(other), [mug])).toBe(
      false,
    );
  }
  expect(matchesProductTitles(listing, [mug, "The Ceramic-Mug (Violet)"])).toBe(
    true,
  );
});

it.each([
  ["Color: Blue", true],
  ["Color: White", false],
  ["Color: White Size: 16 oz", false],
  ["Size: 16oz", false],
  ["Size: 16 fl oz (Pack of 1)", false],
  ["Size: 8 oz", true],
  ["Size: 16 oz (Pack of 6)", true],
  ["Model Number: BL-200", true],
  ["Scent: Lavender", true],
  ["Large", true],
  ["XL", true],
  ["2L", false],
  ["12-Pack: $6.99", false],
  ["Pack: $6.99", false],
  ["Price per pack: $4.99", false],
  ["Qty: 2", false],
  ["1.42 lb", false],
  ["$3.99/lb", false],
])("%s says more than a white 16 oz mug: %s", (line, more) => {
  expect(statesMore(line, "Pine mug White 16 oz")).toBe(more);
});

it("rejects unresolved template placeholders and bare subscription tiers in isFullName", () => {
  expect(isFullName("Cloud: @@planCapacity@@ Storage Plan Monthly")).toBe(
    false,
  );
  expect(isFullName("Individual (Automatic Renewal)")).toBe(false);
  expect(isFullName("Family (Automatic Renewal) (Monthly)")).toBe(false);
  expect(isFullName("Ceramic Mug Violet")).toBe(true);
});
