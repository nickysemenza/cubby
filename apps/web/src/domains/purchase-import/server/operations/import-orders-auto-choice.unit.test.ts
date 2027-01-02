import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import {
  automaticProductChoice,
  classifyAutoProductCandidates,
} from "./import-orders";

type RankedCandidates = Parameters<typeof automaticProductChoice>[1];
type RankedCandidate = RankedCandidates[number];

const makeLine = (
  overrides: Partial<ExtractedPurchaseLine> = {},
): ExtractedPurchaseLine =>
  fromPartial<ExtractedPurchaseLine>({
    lineKind: "principal",
    costType: "materials",
    title: "Synthetic Ceramic Travel Mug 12oz",
    amount: 24.99,
    sku: "SKU-SYN-100",
    productUrl: undefined,
    ...overrides,
  });

const makeCandidate = (
  overrides: Partial<RankedCandidate> = {},
): RankedCandidate => ({
  productId: "PRD-2222",
  name: "Synthetic Ceramic Travel Mug 12oz",
  brandName: "Synthetic Co",
  model: "MUG-12",
  exactIdentifierMatch: false,
  exactNameMatch: false,
  matchReason: undefined,
  convergenceTier: "distinct_variant",
  proofTier: "none",
  provenBasis: null,
  mailCommitAccepts: true,
  ...overrides,
});

describe("automaticProductChoice characterization", () => {
  it("binds a unique proven candidate even when weaker rivals exist", () => {
    const line = makeLine();
    const candidates: RankedCandidates = [
      makeCandidate({
        productId: "PRD-2222",
        proofTier: "proven",
        convergenceTier: "auto_merge",
        exactIdentifierMatch: true,
      }),
      makeCandidate({
        productId: "PRD-3333",
        proofTier: "inferred",
        convergenceTier: "review_queue",
        matchReason: "brand and title",
      }),
    ];

    expect(automaticProductChoice(line, candidates, [line])).toEqual({
      kind: "existing",
      productId: "PRD-2222",
    });
  });

  it("ignores distinct_variant candidates even if marked proven", () => {
    const line = makeLine();
    const candidates: RankedCandidates = [
      makeCandidate({
        productId: "PRD-2222",
        proofTier: "proven",
        convergenceTier: "distinct_variant",
      }),
    ];

    expect(automaticProductChoice(line, candidates, [line])).toEqual({
      kind: "new",
    });
  });

  it("returns null when multiple proven candidates match", () => {
    const line = makeLine();
    const candidates: RankedCandidates = [
      makeCandidate({
        productId: "PRD-2222",
        proofTier: "proven",
        convergenceTier: "auto_merge",
      }),
      makeCandidate({
        productId: "PRD-3333",
        proofTier: "proven",
        convergenceTier: "auto_merge",
      }),
    ];

    expect(automaticProductChoice(line, candidates, [line])).toBeNull();
  });

  it("mints new for a keyed non-ambiguous line with no candidates or only non-rival distinct variants", () => {
    const line = makeLine();

    expect(automaticProductChoice(line, [], [line])).toEqual({ kind: "new" });
    expect(
      automaticProductChoice(
        line,
        [
          makeCandidate({
            proofTier: "none",
            convergenceTier: "distinct_variant",
          }),
        ],
        [line],
      ),
    ).toEqual({ kind: "new" });
  });

  it.each([
    {
      label: "review_queue convergence tier",
      override: { convergenceTier: "review_queue" as const },
    },
    {
      label: "inferred proof tier",
      override: { proofTier: "inferred" as const },
    },
    {
      label: "exactIdentifierMatch",
      override: { exactIdentifierMatch: true },
    },
    {
      label: "exactNameMatch",
      override: { exactNameMatch: true },
    },
    {
      label: "matchReason",
      override: { matchReason: "similar model" },
    },
    {
      label: "undefined convergenceTier",
      override: { convergenceTier: undefined },
    },
  ])("blocks minting new when a rival has $label", ({ override }) => {
    const line = makeLine();
    expect(
      automaticProductChoice(line, [makeCandidate(override)], [line]),
    ).toBeNull();
  });

  it("blocks minting new when allowNew is false or title is ambiguous", () => {
    const line = makeLine();
    expect(automaticProductChoice(line, [], [line], false)).toBeNull();

    const ambiguous = makeLine({ title: "Annual Plan" });
    expect(automaticProductChoice(ambiguous, [], [ambiguous])).toBeNull();
  });

  it("binds proven goods without a SKU but never mints new without a SKU", () => {
    const line = makeLine({ sku: undefined });
    const proven: RankedCandidates = [
      makeCandidate({
        productId: "PRD-2222",
        proofTier: "proven",
        convergenceTier: "auto_merge",
      }),
    ];

    expect(automaticProductChoice(line, proven, [line])).toEqual({
      kind: "existing",
      productId: "PRD-2222",
    });
    expect(automaticProductChoice(line, [], [line])).toBeNull();
  });

  it("returns null when sibling principal lines collide on title or key", () => {
    const first = makeLine({ title: "Synthetic Lamp", sku: "SKU-SYN-1" });
    const sameTitleDifferentSku = makeLine({
      title: "Synthetic Lamp",
      sku: "SKU-SYN-2",
    });
    const differentTitleSameSku = makeLine({
      title: "Synthetic Shade",
      sku: "SKU-SYN-1",
    });

    expect(
      automaticProductChoice(first, [], [first, sameTitleDifferentSku]),
    ).toBeNull();
    expect(
      automaticProductChoice(first, [], [first, differentTitleSameSku]),
    ).toBeNull();
  });
});

describe("classifyAutoProductCandidates", () => {
  it("partitions unique proven, multiple proven, and rival signals consistently", () => {
    const unique = classifyAutoProductCandidates([
      makeCandidate({
        productId: "PRD-2222",
        proofTier: "proven",
        convergenceTier: "auto_merge",
      }),
      makeCandidate({
        productId: "PRD-3333",
        proofTier: "inferred",
        convergenceTier: "review_queue",
      }),
    ]);
    expect(unique.uniqueProven?.productId).toBe("PRD-2222");
    expect(unique.proven).toHaveLength(1);
    expect(unique.hasRival).toBe(true);

    const ambiguous = classifyAutoProductCandidates([
      makeCandidate({
        productId: "PRD-2222",
        proofTier: "proven",
        convergenceTier: "auto_merge",
      }),
      makeCandidate({
        productId: "PRD-3333",
        proofTier: "proven",
        convergenceTier: "auto_merge",
      }),
    ]);
    expect(ambiguous.uniqueProven).toBeNull();
    expect(ambiguous.proven).toHaveLength(2);
    expect(ambiguous.hasRival).toBe(false);

    const unrankedRival = classifyAutoProductCandidates([
      makeCandidate({
        productId: "PRD-2222",
        proofTier: "none",
        convergenceTier: undefined,
      }),
    ]);
    expect(unrankedRival.uniqueProven).toBeNull();
    expect(unrankedRival.hasRival).toBe(true);

    const cleanVariant = classifyAutoProductCandidates([
      makeCandidate({
        productId: "PRD-2222",
        proofTier: "none",
        convergenceTier: "distinct_variant",
      }),
    ]);
    expect(cleanVariant.uniqueProven).toBeNull();
    expect(cleanVariant.hasRival).toBe(false);
  });
});
