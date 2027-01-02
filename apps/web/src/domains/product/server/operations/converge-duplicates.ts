import { systemActor } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";

import {
  existingNeedsYouDedupeKeys,
  upsertNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/needs-you";
import {
  distinctRecordedModels,
  mergeProducts,
  previewMergeProducts,
} from "~/domains/product/server/repo/merge";
import { sharesProductGroup } from "~/domains/product/server/repo/product-groups";
import {
  findPhotoPurchaseDuplicatePairs,
  loadEmbeddedSameBrandPhotoPurchaseCandidates,
  type CatalogDuplicateWindow,
  type FindPhotoPurchaseDuplicatePairsResult,
  type VisualDuplicateCursor,
} from "~/domains/product/server/repo/product-identity-convergence";
import {
  evaluateProvenIdentityMatch,
  findProvenProducts,
  loadVerifiedIdentifiers,
} from "~/domains/product/server/repo/proven-identity";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { AppError, createAppError } from "~/server/errors/app-error";
import {
  currentPairDecision,
  researchDuplicateKey,
} from "~/server/generic/data-quality/repo/exceptions";
import { PHOTO_PURCHASE_DUPLICATE_CLUSTER } from "~/server/generic/data-quality/repo/sql";
import { photoVectorId } from "~/server/generic/embedding/repo/semantic/hash";
import {
  productionVectorStore,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";
import { createLogger } from "~/server/observability/log";

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

const log = createLogger("product.duplicateConvergence");
const VISUAL_PAGE_SIZE = 2000;

async function computePhotoPurchaseVisualSimilarities(
  db: Database,
  vectorStore: Pick<VectorStorePort, "configured" | "getByIds">,
  after: VisualDuplicateCursor | null | undefined,
): Promise<{
  visualSimilarities?: ReadonlyMap<string, number>;
  nextVisualAfter: VisualDuplicateCursor | null;
  visualDegraded: boolean;
}> {
  if (after === null || !vectorStore.configured())
    return { nextVisualAfter: null, visualDegraded: false };
  const available = await loadEmbeddedSameBrandPhotoPurchaseCandidates(
    db,
    after,
    VISUAL_PAGE_SIZE + 1,
  );
  const candidates = available.slice(0, VISUAL_PAGE_SIZE);
  const last = candidates.at(-1);
  const nextVisualAfter =
    available.length > VISUAL_PAGE_SIZE && last
      ? {
          photoProductId: last.photoProductId,
          purchaseProductId: last.purchaseProductId,
        }
      : null;
  if (!last) return { nextVisualAfter, visualDegraded: false };

  const uniqueImageIds = [
    ...new Set(
      candidates.flatMap((pair) => [
        ...pair.photoImageIds,
        ...pair.purchaseImageIds,
      ]),
    ),
  ];

  let vectors: { id: string; values: number[] }[];
  try {
    vectors = await vectorStore.getByIds(
      uniqueImageIds.map((imageId) => photoVectorId(imageId)),
    );
  } catch (error) {
    log.warn("Visual duplicate comparison unavailable", {
      error,
      candidateCount: candidates.length,
      vectorCount: uniqueImageIds.length,
    });
    return { nextVisualAfter, visualDegraded: true };
  }

  const byVectorId = new Map(vectors.map((v) => [v.id, v.values] as const));
  const similarities = new Map<string, number>();
  for (const pair of candidates) {
    let best: number | null = null;
    for (const photoImgId of pair.photoImageIds) {
      const photoVec = byVectorId.get(photoVectorId(photoImgId));
      if (!photoVec) continue;
      for (const purchaseImgId of pair.purchaseImageIds) {
        const purchaseVec = byVectorId.get(photoVectorId(purchaseImgId));
        if (!purchaseVec) continue;
        const sim = cosineSimilarity(photoVec, purchaseVec);
        if (best === null || sim > best) best = sim;
      }
    }
    if (best !== null) {
      const a = pair.photoProductId;
      const b = pair.purchaseProductId;
      similarities.set(a < b ? `${a}:${b}` : `${b}:${a}`, best);
    }
  }
  return {
    visualSimilarities: similarities,
    nextVisualAfter,
    visualDegraded: false,
  };
}

type DuplicatePair = FindPhotoPurchaseDuplicatePairsResult["autoMerge"][number];
type DuplicatePairProduct = DuplicatePair["photoProduct"];

type DuplicateSweepCursor = {
  catalogWindow?: CatalogDuplicateWindow | null;
  visualAfter?: VisualDuplicateCursor | null;
  pairAfter: string | null;
};

function readSweepCursor(
  after: string | null | undefined,
): DuplicateSweepCursor {
  if (!after?.startsWith("2~")) {
    const legacy = /^(auto|review):.*product:([^|]+)\|product:(.+)$/u.exec(
      after ?? "",
    );
    return {
      pairAfter: legacy ? `${legacy[1]}:${legacy[2]}:${legacy[3]}` : null,
    };
  }
  const [, left, right, photo, purchase, pairAfter] = after.split("~");
  return {
    catalogWindow:
      left === "-"
        ? null
        : {
            leftAfter: left ? parseEntityId("product", left) : null,
            rightAfter: right ? parseEntityId("product", right) : null,
          },
    visualAfter:
      photo === "-"
        ? null
        : photo && purchase
          ? {
              photoProductId: parseEntityId("product", photo),
              purchaseProductId: parseEntityId("product", purchase),
            }
          : undefined,
    pairAfter: pairAfter || null,
  };
}

function sweepCursor({
  catalogWindow,
  visualAfter,
  pairAfter,
}: DuplicateSweepCursor): string {
  return [
    "2",
    catalogWindow === null ? "-" : catalogWindow?.leftAfter,
    catalogWindow?.rightAfter,
    visualAfter === null ? "-" : visualAfter?.photoProductId,
    visualAfter?.purchaseProductId,
    pairAfter,
  ].join("~");
}

const MAX_SKIP_REASONS = 20;
const DEDUPE_LOOKUP_CHUNK = 500;
/** One group holds different sizes or colors, so only a person merges them. */
const SAME_GROUP_REASON = "in one product group as different versions";

/**
 * Which Product of a photo <-> purchase duplicate pair survives a merge. The
 * photo Product wins only when it carries curated identity (a Brand, or a
 * category with a model) the brandless purchase Product lacks; otherwise the
 * purchase Product, which carries the money evidence, keeps the identity.
 */
export function chooseDuplicateKeeper<
  T extends Pick<DuplicatePairProduct, "brandId" | "categoryId" | "model">,
>(photoProduct: T, purchaseProduct: T): { keep: T; lose: T } {
  const photoCurated =
    Boolean(photoProduct.brandId) ||
    (Boolean(photoProduct.categoryId) && Boolean(photoProduct.model));
  return photoCurated && purchaseProduct.brandId === null
    ? { keep: photoProduct, lose: purchaseProduct }
    : { keep: purchaseProduct, lose: photoProduct };
}

/** Only high-confidence inferred matches and multi-rival proven ties open a review card. */
export const isReviewQuestionPair = (pair: {
  evaluation: { proofTier: string };
}): boolean =>
  pair.evaluation.proofTier === "proven" ||
  pair.evaluation.proofTier === "inferred";

/** The research-duplicate key one unordered Product pair is tracked by. */
export const productPairDedupeKey = (a: string, b: string) =>
  researchDuplicateKey(`product:${a}`, `product:${b}`);

type ConvergePhotoPurchaseDuplicatesOptions = {
  /** Exclusive pair cursor from the preceding page of this sweep. */
  after?: string | null;
  /** Count what would happen without merging or opening questions. */
  dryRun?: boolean;
  /** Actual merges this page performs (blocked pairs never count). */
  maxMerges?: number;
  /** Never-asked review questions this page opens. */
  maxQuestions?: number;
  vectorStore?: Pick<VectorStorePort, "configured" | "getByIds">;
};

type ConvergePhotoPurchaseDuplicatesResult = {
  scanned: number;
  merged: number;
  questionsOpened: number;
  /** Proven pairs a merge blocker refused. */
  skippedBlocked: number;
  /** Pairs a member already marked distinct. */
  skippedDistinct: number;
  /** Distinct blocker reasons, without entity identifiers. */
  skipReasons: string[];
  /** Pairs this page did not reach. */
  remaining: number;
  nextAfter: string | null;
  /** True when a configured visual vector store failed and this page fell back to text-only matching. */
  visualDegraded?: boolean;
};

async function unaskedDedupeKeys(
  db: Database,
  keys: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(keys)];
  const asked = new Set<string>();
  for (let i = 0; i < unique.length; i += DEDUPE_LOOKUP_CHUNK) {
    for (const key of await existingNeedsYouDedupeKeys(
      db,
      unique.slice(i, i + DEDUPE_LOOKUP_CHUNK),
    ))
      asked.add(key);
  }
  return new Set(unique.filter((key) => !asked.has(key)));
}

const mergeRefusalReasons = new Set([
  "CONSTRAINT_VIOLATION",
  "PRODUCT_CATEGORY_INELIGIBLE",
  "PRODUCT_MERGE_COMPONENT_CYCLE",
  "PRODUCT_MERGE_COMPONENT_QUANTITY_MISMATCH",
  "PRODUCT_MERGE_DISTINCT_ISBNS",
  "PRODUCT_MERGE_INVENTORY_UNIT_MISMATCH",
  "PRODUCT_NOT_FOUND",
]);

function mergeRefusalMessage(error: unknown): string {
  if (error instanceof AppError && mergeRefusalReasons.has(error.reason))
    return error.message;
  throw error;
}

function describePair(pair: DuplicatePair): string {
  const label = (item: DuplicatePairProduct) =>
    item.brandName ? `${item.brandName} ${item.name}` : item.name;
  return `A photographed item (${label(pair.photoProduct)}) may be the same Product as an ordered one (${label(pair.purchaseProduct)}). Are they the same?`;
}

/**
 * Bounded catch-up pass over already-split photo <-> purchase Product pairs.
 *
 * Only `proven` 1:1 pairs (shared verified GTIN, exact variant identifier, or
 * Brand + model + color + size) merge, richer identity surviving. A member's
 * `distinct` Decision always wins, and a pair `mergeProducts` would refuse is
 * skipped before it is attempted, so a blocked head-of-list pair never starves
 * the mergeable pairs behind it. Inferred and multi-rival pairs open one quiet
 * `NeedsYouQuestion` each, at most `maxQuestions` per page, and never twice.
 */
export async function convergePhotoPurchaseDuplicatesPage(
  db: Database,
  options: ConvergePhotoPurchaseDuplicatesOptions = {},
): Promise<ConvergePhotoPurchaseDuplicatesResult> {
  const dryRun = options.dryRun ?? false;
  const maxMerges = Math.max(1, Math.min(options.maxMerges ?? 20, 200));
  const maxQuestions = Math.max(0, Math.min(options.maxQuestions ?? 20, 200));
  const cursor = readSweepCursor(options.after);
  const { visualSimilarities, nextVisualAfter, visualDegraded } =
    await computePhotoPurchaseVisualSimilarities(
      db,
      options.vectorStore ?? productionVectorStore,
      cursor.visualAfter,
    );
  const {
    autoMerge,
    reviewQueue,
    nextCatalogWindow = null,
  } = await findPhotoPurchaseDuplicatePairs(db, {
    catalogWindow: cursor.catalogWindow,
    visualSimilarities,
  });

  const result: ConvergePhotoPurchaseDuplicatesResult = {
    scanned: 0,
    merged: 0,
    questionsOpened: 0,
    skippedBlocked: 0,
    skippedDistinct: 0,
    skipReasons: [],
    remaining: 0,
    nextAfter: null,
    ...(visualDegraded ? { visualDegraded: true } : {}),
  };
  const reasons = new Set<string>();
  const noteReason = (reason: string) => {
    if (reasons.size < MAX_SKIP_REASONS) reasons.add(reason);
  };
  // A Product merged (or about to be) this page is settled for this page.
  const touched = new Set<string>();
  const actor = systemActor();

  // Bound heavy `previewMergeProducts` calls per page so a sweep stays well
  // within Worker subrequest/wall-clock limits even across blocked pairs.
  const maxPreviews = Math.max(maxMerges + maxQuestions, 40);
  let previews = 0;
  const preparePair = async (pair: DuplicatePair) => {
    const { keep, lose } = chooseDuplicateKeeper(
      pair.photoProduct,
      pair.purchaseProduct,
    );
    const distinctModels = distinctRecordedModels([keep.model, lose.model]);
    if (distinctModels.length > 0) {
      result.skippedBlocked += 1;
      noteReason(`different recorded models (${distinctModels.join(", ")})`);
      return null;
    }
    const answer = await currentPairDecision(db, "product", keep.id, lose.id);
    if (answer?.kind === "distinct") {
      result.skippedDistinct += 1;
      return null;
    }
    return { keep, lose, answer };
  };
  const keyOf = (pair: DuplicatePair) =>
    productPairDedupeKey(pair.photoProduct.id, pair.purchaseProduct.id);
  const scanPairs = (
    phase: "auto" | "review",
    pairs: readonly DuplicatePair[],
  ) =>
    pairs
      .map((pair) => ({
        pair,
        key: `${phase}:${[pair.photoProduct.id, pair.purchaseProduct.id].sort().join(":")}`,
      }))
      .filter(({ key }) => cursor.pairAfter === null || key > cursor.pairAfter)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const mergeCandidates = scanPairs("auto", autoMerge);
  let lastScanned = cursor.pairAfter;

  let index = 0;
  for (
    ;
    index < mergeCandidates.length &&
    result.merged < maxMerges &&
    previews < maxPreviews;
    index += 1
  ) {
    const { pair, key } = mergeCandidates[index]!;
    lastScanned = key;
    if (
      touched.has(pair.photoProduct.id) ||
      touched.has(pair.purchaseProduct.id)
    )
      continue;
    result.scanned += 1;
    const prepared = await preparePair(pair);
    if (!prepared) continue;
    const { keep, lose } = prepared;
    if (await sharesProductGroup(db, keep.id, lose.id)) {
      result.skippedBlocked += 1;
      noteReason(SAME_GROUP_REASON);
      continue;
    }
    previews += 1;
    let blockers: string[];
    try {
      const preview = await previewMergeProducts(db, {
        keepId: keep.id,
        mergeIds: [lose.id],
      });
      blockers = preview.blockers.map((item) => item.label);
    } catch (error) {
      blockers = [mergeRefusalMessage(error)];
    }
    if (blockers.length > 0) {
      result.skippedBlocked += 1;
      blockers.forEach(noteReason);
      continue;
    }
    if (!dryRun) {
      try {
        await mergeProducts(
          db,
          {
            keepId: parseShortcodeFor("product", keep.shortcode),
            mergeIds: [parseShortcodeFor("product", lose.shortcode)],
          },
          actor,
          {
            // Re-verify veto, proven match, and full-catalog 1:1 uniqueness
            // under the money lock so concurrent edits or catalog rows beyond
            // the discovery window cannot cause an unsafe automatic merge.
            verifyUnderLock: async (txDb, { keeper, losers }) => {
              const loser = losers[0];
              if (!loser) return;
              const liveDecision = await currentPairDecision(
                txDb,
                "product",
                keeper.id,
                loser.id,
              );
              if (liveDecision?.kind === "distinct") {
                throw createAppError(
                  "CONSTRAINT_VIOLATION",
                  "pair was marked distinct by a member",
                );
              }
              if (await sharesProductGroup(txDb, keeper.id, loser.id))
                throw createAppError("CONSTRAINT_VIOLATION", SAME_GROUP_REASON);
              const ids = await loadVerifiedIdentifiers(getDb(txDb), [
                keeper.id,
                loser.id,
              ]);
              const keepFields = { ...keeper, ...ids.get(keeper.id) };
              const loseFields = { ...loser, ...ids.get(loser.id) };
              const check = evaluateProvenIdentityMatch(keepFields, loseFields);
              if (!check.proven) {
                throw createAppError(
                  "CONSTRAINT_VIOLATION",
                  "pair is no longer deterministically proven",
                );
              }
              const fromLoser = await findProvenProducts(txDb, {
                ...loseFields,
                excludeProductIds: [loser.id],
              });
              const fromKeeper = await findProvenProducts(txDb, {
                ...keepFields,
                excludeProductIds: [keeper.id],
              });
              if (
                fromLoser.status !== "unique" ||
                fromLoser.winner?.productId !== keeper.id ||
                fromKeeper.status !== "unique" ||
                fromKeeper.winner?.productId !== loser.id
              ) {
                throw createAppError(
                  "CONSTRAINT_VIOLATION",
                  "pair is no longer uniquely 1:1 across the catalog",
                );
              }
            },
          },
        );
      } catch (error) {
        // A concurrent edit can still refuse a merge the preview admitted.
        result.skippedBlocked += 1;
        noteReason(mergeRefusalMessage(error));
        continue;
      }
    }
    touched.add(keep.id);
    touched.add(lose.id);
    result.merged += 1;
  }
  result.remaining += mergeCandidates.length - index;
  let candidates: ReturnType<typeof scanPairs> = [];
  if (maxQuestions > 0) {
    const reviewEligible = scanPairs(
      "review",
      reviewQueue.filter(isReviewQuestionPair),
    );
    const unasked = await unaskedDedupeKeys(
      db,
      reviewEligible.map(({ pair }) => keyOf(pair)),
    );
    candidates = reviewEligible.filter(({ pair }) => unasked.has(keyOf(pair)));
  }
  if (result.remaining > 0) {
    result.nextAfter = sweepCursor({ ...cursor, pairAfter: lastScanned });
    result.remaining += candidates.length;
    result.skipReasons = [...reasons];
    return result;
  }
  const opened = new Set<string>();
  let reviewIndex = 0;
  for (
    ;
    reviewIndex < candidates.length &&
    result.questionsOpened < maxQuestions &&
    previews < maxPreviews;
    reviewIndex += 1
  ) {
    const { pair, key } = candidates[reviewIndex]!;
    lastScanned = key;
    const dedupeKey = keyOf(pair);
    if (
      opened.has(dedupeKey) ||
      touched.has(pair.photoProduct.id) ||
      touched.has(pair.purchaseProduct.id)
    )
      continue;
    result.scanned += 1;
    const prepared = await preparePair(pair);
    if (!prepared) continue;
    const { keep, lose, answer } = prepared;
    if (answer?.kind === "same") continue;
    // A card whose "Same" answer could never merge only adds noise.
    previews += 1;
    let blockers: string[];
    try {
      const preview = await previewMergeProducts(db, {
        keepId: keep.id,
        mergeIds: [lose.id],
      });
      blockers = preview.blockers.map((item) => item.label);
    } catch (error) {
      blockers = [mergeRefusalMessage(error)];
    }
    if (blockers.length > 0) {
      result.skippedBlocked += 1;
      blockers.forEach(noteReason);
      continue;
    }
    opened.add(dedupeKey);
    if (!dryRun)
      await upsertNeedsYouQuestion(db, {
        dedupeKey,
        kind: "duplicate_or_conflict",
        urgency: "missing_fact",
        clusterKey: PHOTO_PURCHASE_DUPLICATE_CLUSTER,
        primaryEntity: "product",
        primaryEntityId: keep.id,
        primaryShortcode: keep.shortcode,
        secondaryEntity: "product",
        secondaryEntityId: lose.id,
        secondaryShortcode: lose.shortcode,
        prompt: describePair(pair),
        actions: [
          {
            id: "same",
            label: "Same, merge them",
            kind: "merge_same",
            payload: {
              secondaryEntity: "product",
              secondaryId: lose.id,
              secondaryShortcode: lose.shortcode,
            },
          },
          {
            id: "distinct",
            label: "Different products",
            kind: "keep_distinct",
            payload: {},
          },
        ],
        metadata: {
          duplicate: "photo_purchase_product",
          score: pair.score,
          reasons: pair.reasons.slice(0, 5),
        },
      });
    result.questionsOpened += 1;
  }
  result.remaining += candidates.length - reviewIndex;
  if (result.remaining > 0 && maxQuestions > 0) {
    result.nextAfter = sweepCursor({ ...cursor, pairAfter: lastScanned });
  } else if (nextCatalogWindow || nextVisualAfter) {
    result.nextAfter = sweepCursor({
      catalogWindow: nextCatalogWindow,
      visualAfter: nextVisualAfter,
      pairAfter: null,
    });
  }
  result.skipReasons = [...reasons];
  return result;
}
