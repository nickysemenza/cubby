import { systemActor } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, like } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { decision } from "~/server/db/tables/field-provenance";
import { mergeProducts } from "~/server/domains/product/repo/merge";
import {
  findPhotoPurchaseDuplicatePairs,
  loadEmbeddedSameBrandPhotoPurchaseCandidates,
} from "~/server/domains/product/repo/product-identity-convergence";
import { photoVectorId } from "~/server/generic/embedding/repo/semantic/hash";
import {
  productionVectorStore,
  type VectorStorePort,
} from "~/server/generic/embedding/service/semantic/vector-store";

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

async function computePhotoPurchaseVisualSimilarities(
  db: Database,
  vectorStore: Pick<VectorStorePort, "configured" | "getByIds">,
): Promise<ReadonlyMap<string, number> | undefined> {
  if (!vectorStore.configured()) return undefined;
  const candidates = await loadEmbeddedSameBrandPhotoPurchaseCandidates(db);
  if (candidates.length === 0) return undefined;

  const uniqueImageIds = [
    ...new Set(
      candidates.flatMap((pair) => [
        ...pair.photoImageIds,
        ...pair.purchaseImageIds,
      ]),
    ),
  ];
  if (uniqueImageIds.length === 0) return undefined;

  let vectors: { id: string; values: number[] }[];
  try {
    vectors = await vectorStore.getByIds(
      uniqueImageIds.map((imageId) => photoVectorId(imageId)),
    );
  } catch {
    // Best-effort: fall back to text/structured convergence if Vectorize is unavailable.
    return undefined;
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
  return similarities;
}

/**
 * Bounded catch-up pass that auto-merges high-confidence already-split
 * photo-first <-> purchase-second Product pairs (respecting member `distinct`
 * identity decisions and `mergeProducts` safety blockers).
 */
export async function convergePhotoPurchaseDuplicatesPage(
  db: Database,
  options: {
    maxMerges?: number;
    vectorStore?: Pick<VectorStorePort, "configured" | "getByIds">;
  } = {},
): Promise<{ merged: number; skipped: number; remaining: number }> {
  const maxMerges = Math.max(1, Math.min(options.maxMerges ?? 20, 50));
  const visualSimilarities = await computePhotoPurchaseVisualSimilarities(
    db,
    options.vectorStore ?? productionVectorStore,
  );
  const { autoMerge } = await findPhotoPurchaseDuplicatePairs(db, {
    limit: 15_000,
    visualSimilarities,
  });
  if (autoMerge.length === 0) return { merged: 0, skipped: 0, remaining: 0 };

  const distinctRows = await getDb(db)
    .select({
      subject: decision.subject,
      field: decision.slot,
      kind: decision.kind,
    })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "identity"),
        eq(decision.kind, "distinct"),
        like(decision.subject, "product:%"),
      ),
    );
  const distinctPairs = new Set<string>();
  for (const row of distinctRows) {
    if (!row.field.startsWith("product:")) continue;
    const a = row.subject.slice("product:".length);
    const b = row.field.slice("product:".length);
    distinctPairs.add(a < b ? `${a}|${b}` : `${b}|${a}`);
  }

  const eligible = autoMerge.filter((pair) => {
    const a = pair.photoProduct.id;
    const b = pair.purchaseProduct.id;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    return !distinctPairs.has(key);
  });

  let merged = 0;
  let skipped = 0;
  const actor = systemActor();
  for (const pair of eligible.slice(0, maxMerges)) {
    const keep = pair.purchaseProduct;
    const lose = pair.photoProduct;
    try {
      await mergeProducts(
        db,
        {
          keepId: parseShortcodeFor("product", keep.shortcode),
          mergeIds: [parseShortcodeFor("product", lose.shortcode)],
        },
        actor,
      );
      merged += 1;
    } catch {
      // SILENT: mergeProducts enforces variant/ISBN/kit blockers; skip non-mergeable pair and continue catch-up.
      skipped += 1;
    }
  }
  return {
    merged,
    skipped,
    remaining: Math.max(0, eligible.length - maxMerges),
  };
}
