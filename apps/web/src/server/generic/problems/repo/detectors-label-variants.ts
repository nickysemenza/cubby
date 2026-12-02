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

type SpellingVariantRow = {
  value: string;
  count: number;
  sampleId: string;
  canonical: string;
  canonicalCount: number;
  canonicalSampleId: string;
};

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
  const reported = new Set<string>();
  const duplicates = [...groups.values()].flatMap(
    (group): SpellingVariantRow[] => {
      if (group.length < 2) return [];
      const [canonical, ...variants] = [...group].sort(
        (a, b) =>
          b.count - a.count ||
          a.value.localeCompare(b.value) ||
          a.sampleId.localeCompare(b.sampleId),
      );
      return variants
        .filter((row) => {
          if (reported.has(row.sampleId)) return false;
          reported.add(row.sampleId);
          return true;
        })
        .map((row) => ({
          value: row.value,
          count: row.count,
          sampleId: row.sampleId,
          canonical: canonical!.value,
          canonicalCount: canonical!.count,
          canonicalSampleId: canonical!.sampleId,
        }));
    },
  );
  return duplicates.map((row) => ({
    ...row,
    sampleId: parseShortcodeFor("vendor", row.sampleId),
    canonicalSampleId: parseShortcodeFor("vendor", row.canonicalSampleId),
  }));
};
