/** Synthetic photo <-> purchase duplicate pairs: keeper choice and card identity. */
import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  chooseDuplicateKeeper,
  convergePhotoPurchaseDuplicatesPage,
  isReviewQuestionPair,
  productPairDedupeKey,
} from "~/domains/product/server/operations/converge-duplicates";
import * as merges from "~/domains/product/server/repo/merge";
import * as groups from "~/domains/product/server/repo/product-groups";
import * as convergence from "~/domains/product/server/repo/product-identity-convergence";
import type { Database } from "~/server/db";
import * as decisions from "~/server/generic/data-quality/repo/exceptions";

const BRAND = "00000000-0000-4000-8000-0000000000b1";
const CATEGORY = "00000000-0000-4000-8000-0000000000c1";

const side = (
  name: string,
  fields: { brandId?: string; categoryId?: string; model?: string } = {},
) => ({
  name,
  brandId: fields.brandId ?? null,
  categoryId: fields.categoryId ?? null,
  model: fields.model ?? null,
});

describe("chooseDuplicateKeeper", () => {
  it("keeps the purchase Product by default", () => {
    const photo = side("photo");
    const purchase = side("purchase");
    expect(chooseDuplicateKeeper(photo, purchase)).toEqual({
      keep: purchase,
      lose: photo,
    });
  });

  it("keeps a branded photo Product over a brandless purchase Product", () => {
    const photo = side("photo", { brandId: BRAND });
    const purchase = side("purchase");
    expect(chooseDuplicateKeeper(photo, purchase).keep).toBe(photo);
  });

  it("keeps a photo Product with category and model over a brandless purchase", () => {
    const photo = side("photo", { categoryId: CATEGORY, model: "RIDGE-AR" });
    expect(chooseDuplicateKeeper(photo, side("purchase")).keep).toBe(photo);
    // A category alone is not curated identity.
    const thin = side("photo", { categoryId: CATEGORY });
    expect(chooseDuplicateKeeper(thin, side("purchase")).keep.name).toBe(
      "purchase",
    );
  });

  it("keeps the purchase Product once it carries a Brand", () => {
    const photo = side("photo", { brandId: BRAND });
    const purchase = side("purchase", { brandId: BRAND });
    expect(chooseDuplicateKeeper(photo, purchase).keep).toBe(purchase);
  });
});

describe("productPairDedupeKey", () => {
  it("names one card per unordered pair, shared with research duplicates", () => {
    const a = "00000000-0000-4000-8000-00000000000a";
    const b = "00000000-0000-4000-8000-00000000000b";
    expect(productPairDedupeKey(a, b)).toBe(productPairDedupeKey(b, a));
    expect(productPairDedupeKey(a, b)).toContain(`product:${a}|product:${b}`);
  });
});

describe("isReviewQuestionPair", () => {
  it("accepts inferred and proven proof tiers from the review queue", () => {
    expect(isReviewQuestionPair({ evaluation: { proofTier: "proven" } })).toBe(
      true,
    );
    expect(
      isReviewQuestionPair({ evaluation: { proofTier: "inferred" } }),
    ).toBe(true);
    expect(
      isReviewQuestionPair({ evaluation: { proofTier: "candidate" } }),
    ).toBe(false);
    expect(isReviewQuestionPair({ evaluation: { proofTier: "none" } })).toBe(
      false,
    );
  });
});

it("resumes after a whole page of blocked merge previews and surfaces unexpected errors", async () => {
  const mocks = [
    vi.spyOn(convergence, "findPhotoPurchaseDuplicatePairs"),
    vi.spyOn(decisions, "currentPairDecision"),
    vi.spyOn(groups, "sharesProductGroup"),
    vi.spyOn(merges, "previewMergeProducts"),
  ] as const;
  const [findPairs, decision, sharesGroup, preview] = mocks;
  const products = Array.from({ length: 41 }, (_, index) => {
    const gtin = "036000291452";
    const createSide = (slot: number, photo: boolean) => ({
      id: parseEntityId(
        "product",
        `00000000-0000-4000-8000-${String(slot).padStart(12, "0")}`,
      ),
      shortcode: `PRD-${String(slot).padStart(4, "0")}`,
      ...side(`Synthetic pairing ${index}`),
      brandName: null,
      size: null,
      sizeSystem: null,
      color: null,
      fit: null,
      hasOwnPhoto: photo,
      hasPhotoImport: photo,
      hasPurchase: !photo,
      verifiedIdentifiers: { gtins: [gtin] },
    });
    const photoProduct = createSide(index * 2 + 1, true);
    const purchaseProduct = createSide(index * 2 + 2, false);
    const evaluation = convergence.evaluateProductIdentityConvergence(
      photoProduct,
      purchaseProduct,
    );
    return {
      photoProduct,
      purchaseProduct,
      evaluation,
      score: evaluation.score,
      reasons: [],
      tier: "auto_merge" as const,
    };
  });
  const db = {} as Database;
  const options = {
    dryRun: true,
    vectorStore: { configured: () => false, getByIds: vi.fn() },
  };
  try {
    findPairs.mockResolvedValue({
      autoMerge: products,
      reviewQueue: [],
      scannedProductCount: products.length * 2,
    });
    decision.mockResolvedValue(undefined);
    sharesGroup.mockResolvedValue(false);
    preview.mockImplementation(
      async (_, { keepId }) =>
        ({
          blockers:
            keepId === products.at(-1)!.purchaseProduct.id
              ? []
              : [{ label: "Synthetic merge blocker" }],
        }) as Awaited<ReturnType<typeof merges.previewMergeProducts>>,
    );
    const first = await convergePhotoPurchaseDuplicatesPage(db, options);
    expect(first).toMatchObject({
      merged: 0,
      skippedBlocked: 40,
      remaining: 1,
    });
    expect(first.nextAfter).not.toBeNull();
    const final = await convergePhotoPurchaseDuplicatesPage(db, {
      ...options,
      after: first.nextAfter,
    });
    expect(final).toMatchObject({ merged: 1, remaining: 0, nextAfter: null });

    preview.mockRejectedValue(new Error("Synthetic database failure"));
    await expect(
      convergePhotoPurchaseDuplicatesPage(db, options),
    ).rejects.toThrow("Synthetic database failure");
  } finally {
    for (const mock of mocks) mock.mockRestore();
  }
});

it("advances an independent visual cursor after a page with no duplicate pairs", async ({
  onTestFinished,
}) => {
  const findPairs = vi.spyOn(convergence, "findPhotoPurchaseDuplicatePairs");
  const loadVisual = vi.spyOn(
    convergence,
    "loadEmbeddedSameBrandPhotoPurchaseCandidates",
  );
  onTestFinished(() => {
    findPairs.mockRestore();
    loadVisual.mockRestore();
  });
  const photoProductId = parseEntityId(
    "product",
    "00000000-0000-4000-8000-000000000010",
  );
  const purchaseProductId = parseEntityId(
    "product",
    "00000000-0000-4000-8000-000000000020",
  );
  const pair = {
    photoProductId,
    purchaseProductId,
    photoImageIds: ["00000000-0000-4000-8000-000000000030"],
    purchaseImageIds: ["00000000-0000-4000-8000-000000000040"],
  };
  findPairs.mockResolvedValue({
    autoMerge: [],
    reviewQueue: [],
    scannedProductCount: 0,
    nextCatalogWindow: null,
  });
  loadVisual
    .mockResolvedValueOnce(Array.from({ length: 2001 }, () => pair))
    .mockResolvedValueOnce([]);
  const db = {} as Database;
  const options = {
    dryRun: true,
    vectorStore: {
      configured: () => true,
      getByIds: vi.fn().mockResolvedValue([]),
    },
  };

  const first = await convergePhotoPurchaseDuplicatesPage(db, options);
  expect(first.nextAfter).not.toBeNull();
  const second = await convergePhotoPurchaseDuplicatesPage(db, {
    ...options,
    after: first.nextAfter,
  });
  expect(loadVisual).toHaveBeenNthCalledWith(
    2,
    db,
    { photoProductId, purchaseProductId },
    2001,
  );
  expect(findPairs.mock.calls[1]?.[1]?.catalogWindow).toBeNull();
  expect(second.nextAfter).toBeNull();
  expect(first.visualDegraded).toBeUndefined();
  expect(second.visualDegraded).toBeUndefined();
});

it("preserves text fallback and reports visualDegraded when a configured vector store fails", async ({
  onTestFinished,
}) => {
  const findPairs = vi.spyOn(convergence, "findPhotoPurchaseDuplicatePairs");
  const loadVisual = vi.spyOn(
    convergence,
    "loadEmbeddedSameBrandPhotoPurchaseCandidates",
  );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => {
    findPairs.mockRestore();
    loadVisual.mockRestore();
    warn.mockRestore();
  });
  const photoProductId = parseEntityId(
    "product",
    "00000000-0000-4000-8000-000000000051",
  );
  const purchaseProductId = parseEntityId(
    "product",
    "00000000-0000-4000-8000-000000000052",
  );
  loadVisual.mockResolvedValue([
    {
      photoProductId,
      purchaseProductId,
      photoImageIds: ["00000000-0000-4000-8000-000000000053"],
      purchaseImageIds: ["00000000-0000-4000-8000-000000000054"],
    },
  ]);
  findPairs.mockResolvedValue({
    autoMerge: [],
    reviewQueue: [],
    scannedProductCount: 2,
    nextCatalogWindow: null,
  });

  const result = await convergePhotoPurchaseDuplicatesPage({} as Database, {
    dryRun: true,
    vectorStore: {
      configured: () => true,
      getByIds: vi
        .fn()
        .mockRejectedValue(new Error("Synthetic vector store outage")),
    },
  });

  expect(result.visualDegraded).toBe(true);
  expect(findPairs).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ visualSimilarities: undefined }),
  );
  expect(warn).toHaveBeenCalled();
});

it("does not report leftover review remaining with a null cursor when maxQuestions is 0", async ({
  onTestFinished,
}) => {
  const findPairs = vi.spyOn(convergence, "findPhotoPurchaseDuplicatePairs");
  onTestFinished(() => {
    findPairs.mockRestore();
  });
  const photoProduct = {
    id: parseEntityId("product", "00000000-0000-4000-8000-000000000091"),
    shortcode: "PRD-0091",
    ...side("Synthetic Kettle"),
    brandName: "Synthetic Gear",
    size: null,
    sizeSystem: null,
    color: null,
    fit: null,
    hasOwnPhoto: true,
    hasPhotoImport: true,
    hasPurchase: false,
    verifiedIdentifiers: { gtins: [] },
  };
  const purchaseProduct = {
    id: parseEntityId("product", "00000000-0000-4000-8000-000000000092"),
    shortcode: "PRD-0092",
    ...side("Synthetic Camp Kettle"),
    brandName: "Synthetic Gear",
    size: null,
    sizeSystem: null,
    color: null,
    fit: null,
    hasOwnPhoto: false,
    hasPhotoImport: false,
    hasPurchase: true,
    verifiedIdentifiers: { gtins: [] },
  };
  const reviewPair = {
    photoProduct,
    purchaseProduct,
    evaluation: {
      ...convergence.evaluateProductIdentityConvergence(
        photoProduct,
        purchaseProduct,
      ),
      proofTier: "inferred" as const,
    },
    score: 0.9,
    reasons: ["Synthetic match"],
    tier: "review_queue" as const,
  };
  findPairs
    .mockResolvedValueOnce({
      autoMerge: [],
      reviewQueue: [reviewPair],
      scannedProductCount: 2,
      nextCatalogWindow: null,
    })
    .mockResolvedValueOnce({
      autoMerge: [],
      reviewQueue: [reviewPair],
      scannedProductCount: 2,
      nextCatalogWindow: {
        leftAfter: photoProduct.id,
        rightAfter: purchaseProduct.id,
      },
    });
  const options = {
    dryRun: true,
    maxQuestions: 0,
    vectorStore: { configured: () => false, getByIds: vi.fn() },
  };

  // Final window: remaining must be 0 when nextAfter is null.
  const finalWindow = await convergePhotoPurchaseDuplicatesPage(
    {} as Database,
    options,
  );
  expect(finalWindow).toMatchObject({
    questionsOpened: 0,
    remaining: 0,
    nextAfter: null,
  });

  // Non-final window: advances to next window cleanly without stalling.
  const nextWindow = await convergePhotoPurchaseDuplicatesPage(
    {} as Database,
    options,
  );
  expect(nextWindow.questionsOpened).toBe(0);
  expect(nextWindow.remaining).toBe(0);
  expect(nextWindow.nextAfter).not.toBeNull();
});
