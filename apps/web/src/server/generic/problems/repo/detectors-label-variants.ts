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
} from "~/server/domains/vendor/repo/vendor-name-write";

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
  const reported = new Set<string>();
  return [...groups.values()].flatMap(
    (group): ProblemItem<"duplicateVendors">[] => {
      const rows = group.sort(
        (a, b) =>
          b.count - a.count ||
          a.value.localeCompare(b.value) ||
          a.sampleId.localeCompare(b.sampleId),
      );
      const result: ProblemItem<"duplicateVendors">[] = [];
      const pair = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
        vendorPair(a.id, b.id).join("|");
      const describe = (row: (typeof rows)[number]) => ({
        value: row.value,
        count: row.count,
        sampleId: parseShortcodeFor("vendor", row.sampleId),
      });
      for (const [index, canonical] of rows.entries()) {
        const members = [canonical];
        for (const candidate of rows.slice(index + 1)) {
          if (
            members.every((member) => {
              const key = pair(member, candidate);
              return !closed.has(key) && !reported.has(key);
            })
          )
            members.push(candidate);
        }
        const [, primary, ...additional] = members;
        if (!primary) continue;
        for (const [memberIndex, member] of members.entries())
          for (const other of members.slice(memberIndex + 1))
            reported.add(pair(member, other));
        result.push({
          ...describe(primary),
          canonical: canonical.value,
          canonicalCount: canonical.count,
          canonicalSampleId: parseShortcodeFor("vendor", canonical.sampleId),
          ...(additional.length && { additional: additional.map(describe) }),
        });
      }
      return result;
    },
  );
};
