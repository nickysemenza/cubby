import { asc } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { spendingCategory } from "~/server/db/schema";

/** One snapshot supplies prompt paths, selectable leaves and the review fingerprint. */
export async function spendingSuggestionOptions(
  db: Database | DrizzleTransaction,
) {
  const rows = await unwrapDb(db)
    .select({
      id: spendingCategory.id,
      shortcode: spendingCategory.shortcode,
      name: spendingCategory.name,
      parentId: spendingCategory.parentId,
      groupOnly: spendingCategory.groupOnly,
      emoji: spendingCategory.emoji,
    })
    .from(spendingCategory)
    .where(notDeleted(spendingCategory))
    .orderBy(asc(spendingCategory.name), asc(spendingCategory.shortcode));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return rows.map((row) => {
    const names = [row.name];
    const seen = new Set([row.id]);
    const parent = row.parentId ? byId.get(row.parentId) : undefined;
    let ancestor = parent;
    while (ancestor && !seen.has(ancestor.id)) {
      seen.add(ancestor.id);
      names.unshift(ancestor.name);
      ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
    }
    return {
      id: row.shortcode,
      name: row.name,
      parentId: parent?.shortcode ?? null,
      path: names.join(" > "),
      groupOnly: row.groupOnly,
      emoji: row.emoji,
    };
  });
}

export type SpendingCategoryCandidate = Awaited<
  ReturnType<typeof spendingSuggestionOptions>
>[number];
