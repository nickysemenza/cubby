/** Canonical-name collision candidates for explicit Vendor duplicate review. */
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ProblemItem } from "@cubby/schemas/problems-raw-read";
import {
  compactStatementMerchantKey,
  MIN_COMPACT_MERCHANT_KEY_LENGTH,
  statementMerchantKey,
} from "@cubby/schemas/statement-answers";
import { sql } from "drizzle-orm";

import { distinctWebsiteDomain } from "~/lib/vendor/domains";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { purchase, vendor } from "~/server/db/retained-tables";
import { loadVendorDuplicateProblemHooks } from "~/server/entity-kernel/plugins";

/** Review competing Vendor identity keys and seller-specific website domains. */
export const findDuplicateVendors = async (
  db: Database,
): Promise<ProblemItem<"duplicateVendors">[]> => {
  const charges = sql`(
      SELECT count(*) FROM ${purchase}
      WHERE ${purchase.vendorId} = ${vendor.id}
        AND ${purchase.deletedAt} IS NULL
    )`;
  const rows = await getDb(db)
    .select({
      id: vendor.id,
      value: vendor.name,
      sampleId: vendor.shortcode,
      website: vendor.website,
      aliases: vendor.aliases,
      count: sql<number>`${charges}::int`,
    })
    .from(vendor)
    .where(notDeleted(vendor));
  rows.sort(
    (a, b) =>
      b.count - a.count ||
      a.value.localeCompare(b.value) ||
      a.sampleId.localeCompare(b.sampleId),
  );
  const groups = new Map<string, number[]>();
  const add = (key: string, index: number) => {
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  };
  for (const [index, row] of rows.entries()) {
    const labels = [row.value, ...row.aliases];
    for (const key of new Set(labels.map(statementMerchantKey))) {
      if (key) add(`name:${key}`, index);
    }
    for (const compact of new Set(labels.map(compactStatementMerchantKey))) {
      if (compact.length >= MIN_COMPACT_MERCHANT_KEY_LENGTH) {
        add(`compact:${compact}`, index);
      }
    }
    const site = distinctWebsiteDomain(row.website);
    if (site) add(`site:${site}`, index);
  }
  const { readDistinctVendorPairs, vendorPair } =
    await loadVendorDuplicateProblemHooks();
  const closed = await readDistinctVendorPairs(db);
  // Store each pair once, directed from the higher-ranked Vendor to the lower.
  const neighbors = rows.map(() => new Set<number>());
  for (const group of groups.values()) {
    for (const [position, left] of group.entries()) {
      const linked = neighbors[left]!;
      for (let i = position + 1; i < group.length; i++) {
        const right = group[i]!;
        if (!closed.has(vendorPair(rows[left]!.id, rows[right]!.id).join("|")))
          linked.add(right);
      }
    }
  }

  const orderedNeighbors = neighbors.map((linked) =>
    [...linked].sort((a, b) => a - b),
  );
  const result: ProblemItem<"duplicateVendors">[] = [];
  const describe = (row: (typeof rows)[number]) => ({
    value: row.value,
    count: row.count,
    sampleId: parseShortcodeFor("vendor", row.sampleId),
  });
  // One review answers every pair in the group. Require direct evidence for
  // each pair and keep unmatched edges for their own reviews.
  for (const [root, row] of rows.entries()) {
    for (const primary of orderedNeighbors[root]!) {
      if (!neighbors[root]!.has(primary)) continue;
      const group = [root, primary];
      for (const candidate of orderedNeighbors[primary]!) {
        if (group.every((member) => neighbors[member]!.has(candidate)))
          group.push(candidate);
      }
      for (const [position, left] of group.entries()) {
        const linked = neighbors[left]!;
        for (let i = position + 1; i < group.length; i++)
          linked.delete(group[i]!);
      }
      const canonical = describe(row);
      const additional = group.slice(2).map((index) => describe(rows[index]!));
      result.push({
        ...describe(rows[primary]!),
        canonical: canonical.value,
        canonicalCount: canonical.count,
        canonicalSampleId: canonical.sampleId,
        ...(additional.length && { additional }),
      });
    }
  }
  return result;
};
