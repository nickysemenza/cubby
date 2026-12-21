/** Canonical-name collision candidates for explicit Vendor duplicate review. */
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ProblemItem } from "@cubby/schemas/problems-raw-read";
import {
  compactStatementMerchantKey,
  MIN_COMPACT_MERCHANT_KEY_LENGTH,
  statementMerchantKey,
} from "@cubby/schemas/statement-answers";
import { eq, sql } from "drizzle-orm";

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
  const client = getDb(db);
  const purchaseCounts = client.$with("purchase_counts").as(
    client
      .select({
        vendorId: purchase.vendorId,
        cnt: sql<number>`count(*)::int`.as("cnt"),
      })
      .from(purchase)
      .where(notDeleted(purchase))
      .groupBy(purchase.vendorId),
  );
  const rows = await client
    .with(purchaseCounts)
    .select({
      id: vendor.id,
      value: vendor.name,
      sampleId: vendor.shortcode,
      website: vendor.website,
      aliases: vendor.aliases,
      count: sql<number>`coalesce(${purchaseCounts.cnt}, 0)::int`,
    })
    .from(vendor)
    .leftJoin(purchaseCounts, eq(purchaseCounts.vendorId, vendor.id))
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
    if (row.aliases.length === 0) {
      const key = statementMerchantKey(row.value);
      if (key) add(`name:${key}`, index);
      const compact = compactStatementMerchantKey(row.value);
      if (compact.length >= MIN_COMPACT_MERCHANT_KEY_LENGTH) {
        add(`compact:${compact}`, index);
      }
    } else {
      const names = new Set<string>();
      const compacts = new Set<string>();
      const addLabel = (label: string) => {
        const key = statementMerchantKey(label);
        if (key && !names.has(key)) {
          names.add(key);
          add(`name:${key}`, index);
        }
        const compact = compactStatementMerchantKey(label);
        if (
          compact.length >= MIN_COMPACT_MERCHANT_KEY_LENGTH &&
          !compacts.has(compact)
        ) {
          compacts.add(compact);
          add(`compact:${compact}`, index);
        }
      };
      addLabel(row.value);
      for (const alias of row.aliases) addLabel(alias);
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
