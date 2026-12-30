import { describe, expect, it } from "vite-plus/test";
import {
  canonicalExternalIdUrl,
  externalIdInputs,
  externalIdSource,
  externalIdUpdate,
  storedExternalIdUrl,
} from "./external-id";

describe("external identifiers", () => {
  it("normalizes canonical source slugs", () => {
    expect(externalIdSource.parse(" Home-Depot ")).toBe("home-depot");
    expect(externalIdSource.safeParse("home_depot").success).toBe(false);
  });

  it("requires exactly one primary in each source/kind replacement slot", () => {
    expect(
      externalIdInputs.safeParse([
        { source: "amazon", kind: "asin", externalId: "B000000001" },
        { source: "amazon", kind: "asin", externalId: "B000000002" },
      ]).success,
    ).toBe(false);
    expect(
      externalIdInputs.safeParse([
        {
          source: "amazon",
          kind: "asin",
          externalId: "B000000002",
          isPrimary: false,
        },
        { source: "amazon", kind: "asin", externalId: "B000000001" },
      ]).success,
    ).toBe(true);
    expect(
      externalIdInputs.safeParse([
        { source: "home-depot", kind: "internet_number", externalId: "1" },
        { source: "home-depot", kind: "retailer_sku", externalId: "2" },
      ]).success,
    ).toBe(true);
  });

  it("never reads a malformed patch item as a full replacement set", () => {
    const asin = { source: "amazon", kind: "asin", externalId: "B000000001" };
    expect(
      externalIdUpdate.safeParse([{ op: "remove", ...asin }]).success,
    ).toBe(false);
    expect(externalIdUpdate.safeParse([{ op: "add", ...asin }]).success).toBe(
      false,
    );
    expect(externalIdUpdate.parse([{ op: "remove", key: asin }])).toEqual([
      { op: "remove", key: asin },
    ]);
    expect(externalIdUpdate.parse([asin])).toEqual([
      expect.objectContaining(asin),
    ]);
    // Independent additions do not compete for primary selection. Explicit
    // requests for two primaries in the same slot remain contradictory.
    const additions = [
      { op: "add", key: asin },
      { op: "add", key: { ...asin, externalId: "B000000002" } },
    ];
    expect(externalIdUpdate.parse(additions)).toEqual(additions);
    expect(
      externalIdUpdate.safeParse(
        additions.map((item) => ({
          ...item,
          value: { isPrimary: true },
        })),
      ).success,
    ).toBe(false);
  });

  it("derives Amazon product URLs from ASIN instead of storing them", () => {
    const asin = {
      source: "amazon",
      kind: "asin" as const,
      externalId: "B07NJSDBQ3",
      url: "https://www.amazon.com/some-stale-path",
    };
    expect(storedExternalIdUrl(asin)).toBeNull();
    expect(canonicalExternalIdUrl(asin)).toBe(
      "https://www.amazon.com/dp/B07NJSDBQ3",
    );
  });
});
