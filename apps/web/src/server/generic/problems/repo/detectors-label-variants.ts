/** Canonical-name collision candidates for explicit Vendor duplicate review. */
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ProblemItem } from "@cubby/schemas/problems-raw-read";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { sql } from "drizzle-orm";

import {
  SHARED_PLATFORM_DOMAINS,
  SHARED_SENDER_DOMAINS,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { purchase, vendor } from "~/server/db/retained-tables";
import {
  readDistinctVendorPairs,
  vendorPair,
} from "~/server/domains/vendor/repo/vendor-name-match";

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
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    for (const key of new Set(
      [row.value, ...row.aliases].map(statementMerchantKey),
    )) {
      if (key)
        groups.set(`name:${key}`, [...(groups.get(`name:${key}`) ?? []), row]);
    }
    const site = vendorWebsiteDomain(row.website);
    if (
      !site ||
      SHARED_PLATFORM_DOMAINS.has(site) ||
      SHARED_SENDER_DOMAINS.has(site)
    )
      continue;
    groups.set(`site:${site}`, [...(groups.get(`site:${site}`) ?? []), row]);
  }
  const closed = await readDistinctVendorPairs(db);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const neighbors = new Map(
    rows.map((row) => [row.id, new Set<typeof row.id>()]),
  );
  for (const group of groups.values())
    for (const row of group)
      for (const other of group)
        if (
          row.id !== other.id &&
          !closed.has(vendorPair(row.id, other.id).join("|"))
        )
          neighbors.get(row.id)?.add(other.id);

  const remaining = new Set(
    rows
      .sort(
        (a, b) =>
          b.count - a.count ||
          a.value.localeCompare(b.value) ||
          a.sampleId.localeCompare(b.sampleId),
      )
      .map((row) => row.id),
  );
  const result: ProblemItem<"duplicateVendors">[] = [];
  const describe = (row: (typeof rows)[number]) => ({
    value: row.value,
    count: row.count,
    sampleId: parseShortcodeFor("vendor", row.sampleId),
  });
  for (const root of remaining) {
    remaining.delete(root);
    const component = [root];
    for (const id of component) {
      for (const candidate of neighbors.get(id) ?? []) {
        if (
          remaining.has(candidate) &&
          component.every(
            (member) => !closed.has(vendorPair(member, candidate).join("|")),
          )
        ) {
          component.push(candidate);
          remaining.delete(candidate);
        }
      }
    }
    const [canonical, primary, ...additional] = component.flatMap((id) => {
      const row = byId.get(id);
      return row ? [describe(row)] : [];
    });
    if (!canonical || !primary) continue;
    result.push({
      ...primary,
      canonical: canonical.value,
      canonicalCount: canonical.count,
      canonicalSampleId: canonical.sampleId,
      ...(additional.length && { additional }),
    });
  }
  return result;
};
