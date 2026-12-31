import type { VendorId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateVendorDuplicateEvidence,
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
    name: "Northstar Supply",
    aliases: [],
    website: null,
    browserDomains: [],
    orderEmailSenders: [],
    systemKey: null,
    ...overrides,
  };
}

function evalVendorPair(
  left: VendorDuplicateRecord,
  right: VendorDuplicateRecord,
  extra: Partial<
    Pick<
      VendorDuplicateCandidate,
      | "markedDistinct"
      | "senderStoreCounts"
      | "domainStoreCounts"
      | "likelyPurchasePairCount"
    >
  > = {},
) {
  const evidence = evaluateVendorDuplicateEvidence({
    kind: "pair",
    leftId: left.id,
    rightId: right.id,
    left,
    right,
    markedDistinct: extra.markedDistinct ?? false,
    senderStoreCounts: extra.senderStoreCounts ?? {},
    domainStoreCounts: extra.domainStoreCounts ?? {},
    likelyPurchasePairCount: extra.likelyPurchasePairCount ?? 0,
  });
  return {
    evidence,
    codes: evidence.map((item) => item.code),
    rank: rankEvidence(evidence),
  };
}

describe("Store (Vendor) duplicate policy", () => {
  it("rates same normalized name (including legal suffixes and aliases) as strong", () => {
    const res = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Northstar Supply, Inc." }),
      makeVendor({ id: VENDOR_2, name: "northstar supply" }),
    );
    expect(res.rank).toBe("likely");
    expect(res.codes).toEqual(["store_same_normalized_name"]);

    const viaAlias = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Alpha Co", aliases: ["Harbor Goods"] }),
      makeVendor({ id: VENDOR_2, name: "Harbor Goods Market" }),
    );
    expect(viaAlias.rank).toBe("likely");
    expect(viaAlias.codes).toEqual(["store_same_normalized_name"]);
  });

  it("rates one name containing the other as weak", () => {
    const res = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Example Store" }),
      makeVendor({ id: VENDOR_2, name: "EXAMPLE STORE ONLINE" }),
    );
    expect(res.rank).toBe("possible");
    expect(res.codes).toEqual(["store_name_contains"]);
  });

  it("rates small spelling differences as weak and rejects short or distant names", () => {
    // Spacing/punctuation difference (compact match) -> weak.
    const compact = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Harbor Goods" }),
      makeVendor({ id: VENDOR_2, name: "HarborGoods" }),
    );
    expect(compact.rank).toBe("possible");
    expect(compact.codes).toEqual(["store_small_spelling_difference"]);

    // Single-character typo on >= 5 chars -> weak.
    const typo = evalVendorPair(
      makeVendor({ id: VENDOR_1, name: "Northstar Supply" }),
      makeVendor({ id: VENDOR_2, name: "Northstar Suply" }),
    );
    expect(typo.rank).toBe("possible");
    expect(typo.codes).toEqual(["store_small_spelling_difference"]);

    // Short 4-char near-match ("Cafe" vs "Cade") -> none.
    expect(
      evalVendorPair(
        makeVendor({ id: VENDOR_1, name: "Cafe" }),
        makeVendor({ id: VENDOR_2, name: "Cade" }),
      ).rank,
    ).toBe("none");

    // 2 edits on a 6-char name ("Target" vs "Market") -> none.
    expect(
      evalVendorPair(
        makeVendor({ id: VENDOR_1, name: "Target" }),
        makeVendor({ id: VENDOR_2, name: "Market" }),
      ).rank,
    ).toBe("none");
  });

  it("rates a shared email sender or site domain as strong only if no third store uses it", () => {
    const left = makeVendor({
      id: VENDOR_1,
      name: "Alpha Retail",
      orderEmailSenders: ["orders@alpha-brand.example"],
      website: "https://www.alpha-brand.example/store",
    });
    const right = makeVendor({
      id: VENDOR_2,
      name: "Beta Outlet",
      orderEmailSenders: ["orders@alpha-brand.example"],
      browserDomains: ["shop.alpha-brand.example"],
    });

    // Exclusive to these 2 stores -> strong.
    const exclusive = evalVendorPair(left, right, {
      senderStoreCounts: { "orders@alpha-brand.example": 2 },
      domainStoreCounts: { "alpha-brand.example": 2 },
    });
    expect(exclusive.rank).toBe("likely");
    expect(exclusive.codes).toEqual([
      "store_shared_email_sender",
      "store_shared_site_domain",
    ]);

    // Third store uses both -> nothing.
    const nonExclusive = evalVendorPair(left, right, {
      senderStoreCounts: { "orders@alpha-brand.example": 3 },
      domainStoreCounts: { "alpha-brand.example": 3 },
    });
    expect(nonExclusive.rank).toBe("none");
    expect(nonExclusive.codes).toEqual([]);

    // Shared commerce platform domain (shopify.com) never counts even at count 2.
    const platform = evalVendorPair(
      makeVendor({
        id: VENDOR_1,
        name: "Maker One",
        website: "https://one.myshopify.com",
      }),
      makeVendor({
        id: VENDOR_2,
        name: "Maker Two",
        website: "https://two.myshopify.com",
      }),
      { domainStoreCounts: { "myshopify.com": 2 } },
    );
    expect(platform.rank).toBe("none");
  });

  it("rates 1 likely cross-store Purchase pair as weak and 2+ as strong", () => {
    const left = makeVendor({ id: VENDOR_1, name: "Alpha Books" });
    const right = makeVendor({ id: VENDOR_2, name: "Beta Media" });

    expect(
      evalVendorPair(left, right, { likelyPurchasePairCount: 0 }).rank,
    ).toBe("none");
    expect(
      evalVendorPair(left, right, { likelyPurchasePairCount: 1 }),
    ).toMatchObject({
      rank: "possible",
      codes: ["store_likely_purchase_pair"],
    });
    expect(
      evalVendorPair(left, right, { likelyPurchasePairCount: 2 }),
    ).toMatchObject({
      rank: "likely",
      codes: ["store_likely_purchase_pairs"],
    });
  });

  it("vetoes pairs marked distinct or containing two system stores, but not one system store with an ordinary store", () => {
    const left = makeVendor({
      id: VENDOR_1,
      name: "Northstar Supply",
      systemKey: "system_a",
    });
    const right = makeVendor({
      id: VENDOR_2,
      name: "Northstar Supply LLC",
      systemKey: "system_b",
    });

    const twoSystem = evalVendorPair(left, right);
    expect(twoSystem.rank).toBe("none");
    expect(twoSystem.codes).toContain("two_system_stores");

    const oneSystem = evalVendorPair(left, { ...right, systemKey: null });
    expect(oneSystem.rank).toBe("likely");
    expect(oneSystem.codes).not.toContain("two_system_stores");

    const marked = evalVendorPair(
      { ...left, systemKey: null },
      { ...right, systemKey: null },
      { markedDistinct: true },
    );
    expect(marked.rank).toBe("none");
    expect(marked.codes).toContain("marked_distinct");
  });
});
