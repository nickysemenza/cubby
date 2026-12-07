import { systemActor } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, like } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { decision } from "~/server/db/kernel-schema";
import { mergeProducts } from "~/server/domains/product/repo/merge";
import { findPhotoPurchaseDuplicatePairs } from "~/server/domains/product/repo/product-identity-convergence";

/**
 * Bounded catch-up pass that auto-merges high-confidence already-split
 * photo-first <-> purchase-second Product pairs (respecting member `distinct`
 * identity decisions and `mergeProducts` safety blockers).
 */
export async function convergePhotoPurchaseDuplicatesPage(
  db: Database,
  options: { maxMerges?: number } = {},
): Promise<{ merged: number; skipped: number; remaining: number }> {
  const maxMerges = Math.max(1, Math.min(options.maxMerges ?? 20, 50));
  const { autoMerge } = await findPhotoPurchaseDuplicatePairs(db, {
    limit: 15_000,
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
