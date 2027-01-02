import type { VendorId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateVendorDuplicateEvidence,
  storeNameKey,
  type VendorDuplicateCandidate,
  type VendorDuplicateRecord,
} from "~/domains/vendor/server/policy/duplicates";
import { rankEvidence } from "~/server/generic/duplicates/core";

const VENDOR_1 = "00000000-0000-4000-8000-000000000001" as VendorId;
const VENDOR_2 = "00000000-0000-4000-8000-000000000002" as VendorId;

function makeVendor(
  overrides: Partial<VendorDuplicateRecord> = {},
): VendorDuplicateRecord {
  return {
    id: VENDOR_1,
    shortcode: "VEN-SYN1",
    name: "Fern Nursery",
    aliases: [],
    systemKey: null,
    hasLivePurchase: true,
    ...overrides,
  };
}

function evalVendorPair(
  left: VendorDuplicateRecord,
  right: VendorDuplicateRecord,
  extra: Partial<
    Pick<VendorDuplicateCandidate, "markedDistinct" | "likelyPurchasePairCount">
  > = {},
) {
  const evidence = evaluateVendorDuplicateEvidence({
    kind: "pair",
    leftId: left.id,
    rightId: right.id,
    left,
    right,
    markedDistinct: extra.markedDistinct ?? false,
    likelyPurchasePairCount: extra.likelyPurchasePairCount ?? 0,
  });
  return {
    evidence,
    codes: evidence.map((item) => item.code),
    rank: rankEvidence(evidence),
  };
}

describe("Store (Vendor) duplicate policy", () => {
  it("normalizes store names by stripping accents, leading 'the', legal suffixes, trailing .com, and punctuation without stripping meaningful words", () => {
    expect(storeNameKey("The Fern Nursery")).toBe(storeNameKey("Fern Nursery"));
    expect(storeNameKey("Café Lumo")).toBe(storeNameKey("Cafe Lumo"));
    expect(storeNameKey("lumobyfern.com")).toBe(storeNameKey("Lumo by Fern"));
    expect(storeNameKey("Northstar Supply, Inc.")).toBe(
      storeNameKey("Northstar Supply LLC"),
    );
    expect(storeNameKey("Werk GmbH")).toBe(storeNameKey("Werk AB"));
    expect(storeNameKey("Apex Co., Ltd.")).toBe(
      storeNameKey("Apex Corporation"),
    );
    // Meaningful words like "Market" are NOT stripped.
    expect(storeNameKey("Pearl")).not.toBe(storeNameKey("Pearl Market"));
    expect(storeNameKey("東 Cafe")).not.toBe(storeNameKey("西 Cafe"));
    expect(storeNameKey("東屋")).toBe("東屋");
  });

  it("rates 1+ likely Purchase pairs as strong only when store names or aliases are related", () => {
    // 1. Same first word of 4+ letters -> strong.
    const sameFirst = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Northstar Goods" }),
      makeVendor({ id: VENDOR_2, name: "Northstar Outlet" }),
      { likelyPurchasePairCount: 1 },
    );
    expect(sameFirst.rank).toBe("likely");
    expect(sameFirst.codes).toEqual(["store_likely_purchase_pair"]);
    expect(sameFirst.evidence[0]?.facts).toEqual({ count: 1 });

    // Short 3-letter shared first word ("Red") with unrelated second word -> none.
    const shortFirst = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Red Robin" }),
      makeVendor({ id: VENDOR_2, name: "Red Maple" }),
      { likelyPurchasePairCount: 2 },
    );
    expect(shortFirst.rank).toBe("none");

    // 2. Every word of the shorter name appears in the longer -> strong.
    const wordSubset = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Pearl" }),
      makeVendor({ id: VENDOR_2, name: "Pearl Market" }),
      { likelyPurchasePairCount: 2 },
    );
    expect(wordSubset.rank).toBe("likely");
    expect(wordSubset.codes).toEqual(["store_likely_purchase_pair"]);
    expect(wordSubset.evidence[0]?.facts).toEqual({ count: 2 });

    // 3. Small spelling difference (via name or alias) -> strong with a Purchase pair, none without.
    const typoWithPurchase = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Harbor Supply" }),
      makeVendor({ id: VENDOR_2, name: "Harbor Suply" }),
      { likelyPurchasePairCount: 1 },
    );
    expect(typoWithPurchase.rank).toBe("likely");
    expect(typoWithPurchase.codes).toEqual(["store_likely_purchase_pair"]);

    const typoWithoutPurchase = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Harbor Supply" }),
      makeVendor({ id: VENDOR_2, name: "Harbor Suply" }),
      { likelyPurchasePairCount: 0 },
    );
    expect(typoWithoutPurchase.rank).toBe("none");

    // 4. Related ONLY via alias -> weak (`possible`) with a Purchase pair.
    const aliasRelated = evalVendorPair(
      makeVendor({
        id: VENDOR_1,
        name: "Alpha Retail",
        aliases: ["Lumo Roasters"],
      }),
      makeVendor({ id: VENDOR_2, name: "Lumo Coffee" }),
      { likelyPurchasePairCount: 1 },
    );
    expect(aliasRelated.rank).toBe("possible");
    expect(aliasRelated.codes).toEqual(["store_likely_purchase_pair"]);
    expect(aliasRelated.evidence[0]?.weight).toBe("weak");

    const aliasToAlias = evalVendorPair(
      makeVendor({
        id: VENDOR_1,
        name: "Summit Goods",
        aliases: ["Bramble Bakery"],
      }),
      makeVendor({
        id: VENDOR_2,
        name: "Cedar Trading",
        aliases: ["Bramble Baking"],
      }),
      { likelyPurchasePairCount: 2 },
    );
    expect(aliasToAlias.rank).toBe("possible");
    expect(aliasToAlias.codes).toEqual(["store_likely_purchase_pair"]);
    expect(aliasToAlias.evidence[0]?.weight).toBe("weak");

    // A marketplace and its seller share only the wallet marker on their aliases.
    const walletOnly = evalVendorPair(
      makeVendor({
        id: VENDOR_1,
        name: "Synthetic Marketplace",
        aliases: ["aplpay synthetic shop"],
      }),
      makeVendor({
        id: VENDOR_2,
        name: "Lumo Candy",
        aliases: ["aplpay lumo candy"],
      }),
      { likelyPurchasePairCount: 1 },
    );
    expect(walletOnly.rank).toBe("none");

    // Same normalized own name stays strong (`likely`) regardless of aliases.
    const sameNormalizedWithAlias = evalVendorPair(
      makeVendor({
        id: VENDOR_1,
        name: "Harbor Tea",
        aliases: ["Old Harbor"],
      }),
      makeVendor({
        id: VENDOR_2,
        name: "The Harbor Tea LLC",
        aliases: ["Harbor Beverage"],
      }),
      { likelyPurchasePairCount: 1 },
    );
    expect(sameNormalizedWithAlias.rank).toBe("likely");
    expect(sameNormalizedWithAlias.codes).toContain(
      "store_same_normalized_name",
    );
    expect(
      sameNormalizedWithAlias.evidence.find(
        (item) => item.code === "store_likely_purchase_pair",
      )?.weight,
    ).toBe("strong");

    // 5. Unrelated names with a Purchase pair (e.g. marketplace vs seller) -> none.
    const unrelated = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Example Marketplace" }),
      makeVendor({ id: VENDOR_2, name: "Orchard Roasters" }),
      { likelyPurchasePairCount: 3 },
    );
    expect(unrelated.rank).toBe("none");
    expect(unrelated.codes).toEqual([]);
  });

  it("rejects store_name_extends for a 1-word or non-prefix shorter name", () => {
    // Shorter name has only 1 word -> none.
    expect(
      evalVendorPair(
        makeVendor({ id: VENDOR_1, name: "Fern" }),
        makeVendor({ id: VENDOR_2, name: "Fern Builders" }),
      ).rank,
    ).toBe("none");

    // Non-prefix containment (shorter does not start longer) -> none.
    expect(
      evalVendorPair(
        makeVendor({ id: VENDOR_1, name: "Builders Supply" }),
        makeVendor({ id: VENDOR_2, name: "Fern Builders Supply" }),
      ).rank,
    ).toBe("none");
  });

  it("rejects store_shared_alias for a shared key under 4 characters", () => {
    // Shared key shorter than 4 characters ("ace") -> none.
    expect(
      evalVendorPair(
        makeVendor({ id: VENDOR_1, name: "Alpha Holdings", aliases: ["Ace"] }),
        makeVendor({ id: VENDOR_2, name: "Ace" }),
      ).rank,
    ).toBe("none");
  });

  it("does not veto one system store paired with an ordinary store", () => {
    const left = makeVendor({
      id: VENDOR_1,
      name: "Fern Nursery",
      systemKey: "system_a",
    });
    const right = makeVendor({
      id: VENDOR_2,
      name: "Fern Nursery LLC",
      systemKey: "system_b",
    });

    const oneSystem = evalVendorPair(left, { ...right, systemKey: null });
    expect(oneSystem.rank).toBe("likely");
    expect(oneSystem.codes).not.toContain("two_system_stores");
  });
});
