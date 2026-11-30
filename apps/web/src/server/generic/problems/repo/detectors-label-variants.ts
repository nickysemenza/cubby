/** Canonical-name collision candidates for explicit Vendor duplicate review. */
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ProblemItem } from "@cubby/schemas/problems-raw-read";
import { type Column, type SQL, sql } from "drizzle-orm";

import {
  SHARED_PLATFORM_DOMAINS,
  SHARED_SENDER_DOMAINS,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import { hasTextSql } from "~/server/db/computed/text-whitespace";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { purchase, vendor } from "~/server/db/retained-tables";
import { canonicalLabelKey } from "~/server/generic/list/repo/label-canonical";

type SpellingVariantRow = {
  value: string;
  count: number;
  sampleId: string;
  canonical: string;
  canonicalCount: number;
  canonicalSampleId: string;
};

/**
 * Groups of spellings that share a canonical key, as one row per NON-canonical
 * spelling.
 *
 * Canonical = the spelling used most, ties broken alphabetically so the pick is
 * deterministic. A tie means there is no majority (`Bob's Red Mill` 1 vs `Bob s
 * Red Mill` 1) and the winner is arbitrary — the row carries both counts so
 * that's visible rather than hidden, and choosing between them is the human's
 * job.
 *
 * "Used most" needs a per-caller `weight`, because what backs a spelling isn't
 * the same thing in both tables. A brandName spelling is backed by the
 * PRODUCTS carrying it, so `count(*)` over the group is the measure. A vendor
 * name is unique among live rows (`Vendor_name_key`), so counting rows there
 * would return 1 for every spelling — no majority ever, and the canonical pick
 * would silently degrade to alphabetical order, which is not just arbitrary but
 * COLLATION-dependent. A vendor spelling is backed by the charges pointing at
 * it, which is the signal that actually decided the one real case: `B&H Photo`
 * (4 charges) was the row to keep, `B&H` (1) the row to retire.
 *
 * `sampleId` is one record bearing the variant, so the Problems card can link
 * somewhere; `min(id)` makes it stable across runs rather than picking a
 * different row each scan. `canonicalSampleId` is the same thing for the winning
 * spelling — selected unconditionally because it is one more `first_value` over
 * the window that is already there, and only a caller whose rows are real
 * entities (`findDuplicateVendors`) uses it for explicit survivor selection.
 */
const findSpellingVariants = async (
  db: Database,
  table: typeof vendor,
  column: Column | SQL,
  {
    extraWhere = sql`TRUE`,
    weight = sql`count(*)`,
  }: { extraWhere?: SQL; weight?: SQL } = {},
): Promise<SpellingVariantRow[]> => {
  const res = await getDb(db).execute<SpellingVariantRow>(sql`
    WITH spellings AS (
      SELECT ${column} AS value,
             ${weight}::int AS count,
             (array_agg(shortcode ORDER BY id::text))[1] AS "sampleId",
             ${canonicalLabelKey(column)} AS key
      FROM ${table}
      WHERE ${notDeleted(table)}
        AND ${column} IS NOT NULL
        AND ${hasTextSql(column)}
        AND ${extraWhere}
      GROUP BY ${table.id}, ${column}
    ),
    -- Only keys spelled more than one way are interesting; everything else is
    -- the overwhelming majority of rows and never reaches the window below.
    drifted AS (
      SELECT key FROM spellings GROUP BY key HAVING count(*) > 1
    ),
    ranked AS (
      SELECT s.*,
             first_value(s.value) OVER w AS canonical,
             first_value(s.count) OVER w AS "canonicalCount",
             first_value(s."sampleId") OVER w AS "canonicalSampleId"
      FROM spellings s
      INNER JOIN drifted d ON d.key = s.key
      WINDOW w AS (PARTITION BY s.key ORDER BY s.count DESC, s.value ASC, s."sampleId" ASC)
    )
    SELECT value, count, "sampleId", canonical,
           "canonicalCount", "canonicalSampleId"
    FROM ranked
    WHERE "sampleId" <> "canonicalSampleId"
    ORDER BY "canonicalCount" DESC, count DESC, value ASC
  `);
  return res.rows;
};

/**
 * Vendors on the roster whose names normalize to the same thing — `Amazon` /
 * `amazon` / `Amazon.com`.
 *
 * This replaces the deleted `findVendorSpellingVariants`, which read the old
 * free-text `Expense.vendor` column, and it is a genuinely different thing.
 * That detector could only ever REPORT drift, because there was no entity to
 * merge; these are two real `Vendor` rows, so this worklist has a fix —
 * `mergeVendors` (repo/vendor.ts), which also folds any charges the two vendors
 * hold under the same order id.
 *
 * The gap it closes: `findOrCreateVendor` matches a name or Vendor alias
 * ignoring case but nothing looser, so every importer that meets a new
 * spelling mints a new row and nothing else notices; merging the pair keeps
 * the loser's name as an alias. As of the split's backfill there are
 * 0 such pairs across 114 vendors; this exists to keep it that way.
 *
 * `sampleId` is the VARIANT's own vendor id, so the card links to the row a merge
 * would retire — not to some expense that merely mentions it; `canonicalSampleId`
 * is the row it would be folded INTO, which is what `mergeVendors` needs as its
 * `keepId` (`canonical` is only a name).
 *
 * It catches SPELLING drift, not ABBREVIATION drift: `B&H` and `B&H Photo`
 * normalize to different keys (`bh` / `bhphoto`) and are not reported by
 * spelling. Vendors sharing a registrable website domain (never a shared
 * platform or mail domain) are reported too, which catches such a pair once
 * both record the seller's website: imports reuse a same-domain Vendor, so a
 * pair here slipped past them.
 *
 * `count` is LIVE CHARGES, not roster rows — see the `weight` note on
 * `findSpellingVariants` for why counting rows here can't produce a majority.
 * `sum(...)` rather than a bare scalar because the group-by still demands an
 * aggregate; each group is exactly one vendor row, so the sum IS that row's
 * charge count.
 */
export const findDuplicateVendors = async (
  db: Database,
): Promise<ProblemItem<"duplicateVendors">[]> => {
  const charges = sql`(
      SELECT count(*) FROM ${purchase}
      WHERE ${purchase.vendorId} = ${vendor.id}
        AND ${purchase.deletedAt} IS NULL
    )`;
  const spelling = await findSpellingVariants(db, vendor, vendor.name, {
    weight: sql`sum(${charges})`,
  });
  const sites = await getDb(db)
    .select({
      value: vendor.name,
      sampleId: vendor.shortcode,
      website: vendor.website,
      count: sql<number>`${charges}::int`,
    })
    .from(vendor)
    .where(sql`${notDeleted(vendor)} AND ${vendor.website} IS NOT NULL`);
  const bySite = new Map<string, typeof sites>();
  for (const row of sites) {
    const site = vendorWebsiteDomain(row.website);
    if (
      !site ||
      SHARED_PLATFORM_DOMAINS.has(site) ||
      SHARED_SENDER_DOMAINS.has(site)
    )
      continue;
    bySite.set(site, [...(bySite.get(site) ?? []), row]);
  }
  const reported = new Set(spelling.map((row) => row.sampleId));
  const sameSite = [...bySite.values()].flatMap((group) => {
    if (group.length < 2) return [];
    const [canonical, ...variants] = [...group].sort(
      (a, b) =>
        b.count - a.count ||
        a.value.localeCompare(b.value) ||
        a.sampleId.localeCompare(b.sampleId),
    );
    return variants
      .filter((row) => !reported.has(row.sampleId))
      .map((row) => ({
        value: row.value,
        count: row.count,
        sampleId: row.sampleId,
        canonical: canonical!.value,
        canonicalCount: canonical!.count,
        canonicalSampleId: canonical!.sampleId,
      }));
  });
  return [...spelling, ...sameSite].map((row) => ({
    ...row,
    sampleId: parseShortcodeFor("vendor", row.sampleId),
    canonicalSampleId: parseShortcodeFor("vendor", row.canonicalSampleId),
  }));
};
