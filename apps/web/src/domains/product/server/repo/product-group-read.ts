/** Product groups as a finished answer for every client (ADR 0040). */
import {
  catalogCellsSchema,
  catalogTableColumnSchema,
} from "@cubby/schemas/catalog-table";
import {
  productCategoryShortcode,
  productId,
  productShortcode,
  vendorId,
  vendorShortcode,
  type ProductId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  differingGroupFactKeys,
  formatGroupMemberDiff,
  PRODUCT_GROUP_FACT_LABELS,
  productGroupFacts,
  productGroupTitle,
  type ProductGroupOut,
  type ProductVersionsOut,
} from "@cubby/schemas/product-group";
import {
  productRatingProfileKey,
  ratingProfileFor,
} from "@cubby/schemas/product-rating-profiles";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { loadColorBook } from "~/domains/color/server/repo/color";
import { getProductCoverImageUrlsByProductIds } from "~/domains/product/server/repo/crud";
import { loadLatestProductPaidPrices } from "~/domains/product/server/repo/pricing";
import { loadProductQuantitySummaries } from "~/domains/product/server/repo/quantity-ledger";
import type { Database } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { namesMakerSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";

import {
  catalogColumnsWithAttributes,
  currentCatalogCellsSql,
  resolvedCatalogSpecs,
} from "./catalog-table-cells";
import {
  catalogColor,
  productShade,
  productShadeSql,
} from "./catalog-table-color";
import { isColorColumn } from "./catalog-table-finalize";
import { productGroupSlot } from "./catalog-tables-plan";
import {
  comparableUnitPrices,
  readProductGroupFacts,
  sortProductGroupMembers,
} from "./product-group-facts";
import { groupDisplayTitle } from "./product-group-title";
import { loadProductPurchased } from "./product-purchased";

const factRow = z.object({
  id: productId,
  shortcode: productShortcode,
  name: z.string(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  facts: productGroupFacts,
  categoryName: z.string().nullish(),
  catalogTableTitle: z.string().nullish(),
});
const memberRow = factRow.extend(productShade.shape);
type MemberRow = z.infer<typeof memberRow>;

/** Photo, color, own stock and last paid price for each Product; nothing is summed or averaged. */
async function loadMemberDetails(db: Database, ids: ProductId[]) {
  const [colors, covers, quantities, lastPaid, purchased] = await Promise.all([
    loadColorBook(db),
    getProductCoverImageUrlsByProductIds(db, ids),
    loadProductQuantitySummaries(db, ids),
    loadLatestProductPaidPrices(db, ids),
    loadProductPurchased(db, ids),
  ]);
  return (members: readonly (MemberRow & { specColor?: string })[]) => {
    const unitPrices = comparableUnitPrices(
      members.map((member) => ({
        ...member,
        price: lastPaid.get(member.shortcode)?.price ?? null,
      })),
    );
    return members.map(({ id, shortcode, name, facts, ...member }) => ({
      id: shortcode,
      name,
      imageUrl: covers.get(id) ?? null,
      facts,
      color: catalogColor(
        colors,
        member,
        member.color || facts.color?.value || member.specColor || null,
      ),
      onHandUnits: quantities.get(id)?.onHandUnits ?? null,
      onHandUnitsLabel: quantities.get(id)?.onHandUnitsLabel,
      lastPaid: lastPaid.get(shortcode) ?? null,
      purchased: purchased.get(id),
      unitPrice: unitPrices.get(id) ?? null,
    }));
  };
}

const ownGroupRow = factRow.pick({ id: true, shortcode: true }).extend({
  brandId: vendorId.nullable(),
  groupKey: z.uuid().nullable(),
});
type OwnGroupRow = z.infer<typeof ownGroupRow>;

const peerGroupRow = memberRow.extend({
  brandId: vendorId.nullable(),
  groupKey: z.uuid(),
});

/** Include live family members regardless of their catalog category or table. */
export async function loadProductGroupFamilies(
  db: Database,
  seeds: Iterable<{ brandId: VendorId | null; groupKey: string | null }>,
) {
  const wantedBuckets = new Set<string>();
  const groupKeysSet = new Set<string>();
  for (const row of seeds) {
    const slot = productGroupSlot(row.brandId, row.groupKey);
    if (slot && row.groupKey) {
      wantedBuckets.add(slot);
      groupKeysSet.add(row.groupKey);
    }
  }

  if (groupKeysSet.size === 0) return new Map<string, MemberRow[]>();

  const { rows: rawPeerRows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.name, p.size, p.color,
      p."brandId", peer."groupKey", ${productShadeSql},
      cat.name AS "categoryName", tbl.title AS "catalogTableTitle",
      coalesce(peer.facts, '{}'::jsonb) AS facts
    FROM "ProductCatalogEntry" peer
    JOIN "Product" p ON p.id = peer."productId" AND ${notDeleted("p")}
    LEFT JOIN "ProductCategory" cat ON cat.id = p."categoryId" AND ${notDeleted("cat")}
    LEFT JOIN "CatalogTable" tbl ON tbl.id = peer."tableId" AND tbl."categoryId" = cat.id
    WHERE peer."groupKey" = ANY(${uuidArrayParam([...groupKeysSet])})
    ORDER BY p.name, p.id`);

  const membersByBucket = new Map<string, MemberRow[]>();
  for (const { brandId, groupKey, ...row } of z
    .array(peerGroupRow)
    .parse(rawPeerRows)) {
    const bucket = productGroupSlot(brandId, groupKey);
    if (!bucket || !wantedBuckets.has(bucket)) continue;
    const list = membersByBucket.get(bucket);
    const member: MemberRow = { ...row, facts: readProductGroupFacts(row) };
    if (list) list.push(member);
    else membersByBucket.set(bucket, [member]);
  }

  return membersByBucket;
}

const emptyProductGroup = (
  shortcode: z.infer<typeof productShortcode>,
): ProductGroupOut => ({
  productId: shortcode,
  title: "Versions",
  differingFacts: [],
  members: [],
});

/**
 * The live Products of each requested Product's group in one set-based read,
 * preserving request order and duplicates. One live member is no group
 * (`members: []`).
 *
 * The brand maker check runs via a correlated key lookup (`Vendor.id`) only
 * for Products that actually carry a `groupKey` and `brandId`, avoiding a
 * full-table scan of `"Vendor"`.
 */
export async function readProductGroups(
  db: Database,
  ids: readonly ProductId[],
): Promise<ProductGroupOut[]> {
  if (ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];

  const { rows: rawOwnRows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT own.id, own.shortcode, own."brandId",
      CASE WHEN brand.id IS NOT NULL THEN held."groupKey" ELSE NULL END AS "groupKey"
    FROM "Product" own
    LEFT JOIN "ProductCatalogEntry" held ON held."productId" = own.id
    LEFT JOIN LATERAL (
      SELECT v.id
      FROM "Vendor" v
      WHERE v.id = own."brandId" AND ${namesMakerSql("v")}
      LIMIT 1
    ) brand ON held."groupKey" IS NOT NULL AND own."brandId" IS NOT NULL
    WHERE own.id = ANY(${uuidArrayParam(uniqueIds)}) AND ${notDeleted("own")}`);

  const ownById = new Map<ProductId, OwnGroupRow>();
  for (const row of z.array(ownGroupRow).parse(rawOwnRows)) {
    ownById.set(row.id, row);
  }
  for (const id of uniqueIds) {
    if (!ownById.has(id)) {
      throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
    }
  }

  const membersByBucket = await loadProductGroupFamilies(db, ownById.values());

  const sortedByBucket = new Map<string, MemberRow[]>();
  const detailMemberIds = new Set<ProductId>();
  for (const [bucket, bucketMembers] of membersByBucket) {
    if (bucketMembers.length < 2) continue;
    const sorted = sortProductGroupMembers(bucketMembers);
    sortedByBucket.set(bucket, sorted);
    for (const member of sorted) {
      detailMemberIds.add(member.id);
    }
  }

  if (sortedByBucket.size === 0) {
    return ids.map((id) => emptyProductGroup(ownById.get(id)!.shortcode));
  }

  const details = await loadMemberDetails(db, [...detailMemberIds]);
  const builtByBucket = new Map<
    string,
    Pick<ProductGroupOut, "title" | "differingFacts" | "members">
  >();
  for (const [bucket, members] of sortedByBucket) {
    const differingKeys = differingGroupFactKeys(
      members.map((member) => member.facts),
    );
    builtByBucket.set(bucket, {
      title: productGroupTitle(differingKeys),
      differingFacts: differingKeys.map((key) => ({
        key,
        label: PRODUCT_GROUP_FACT_LABELS[key],
      })),
      members: details(members),
    });
  }

  return ids.map((id) => {
    const own = ownById.get(id)!;
    const bucket = productGroupSlot(own.brandId, own.groupKey);
    const built = bucket ? builtByBucket.get(bucket) : undefined;
    // A correction can move the Product between the two reads above.
    if (!built?.members.some((member) => member.id === own.shortcode))
      return emptyProductGroup(own.shortcode);
    return {
      productId: own.shortcode,
      title: built.title,
      differingFacts: built.differingFacts,
      members: built.members,
    };
  });
}

/** The live Products of one group. One live member is no group. */
export async function readProductGroup(
  db: Database,
  id: ProductId,
): Promise<ProductGroupOut> {
  const [group] = await readProductGroups(db, [id]);
  if (!group) throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
  return group;
}

const versionRow = memberRow.extend({
  groupKey: z.uuid(),
  brandCode: vendorShortcode,
  brandName: z.string(),
  categoryCode: productCategoryShortcode.nullable(),
  categoryName: z.string().nullable(),
  cells: catalogCellsSchema,
  columns: z.array(catalogTableColumnSchema),
  ratingProfile: productRatingProfileKey.nullable(),
});
type VersionRow = z.infer<typeof versionRow>;

const compareText = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** The category most of the group is filed under. */
function sharedCategory(members: readonly VersionRow[]) {
  const counts = new Map<
    string,
    { id: z.infer<typeof productCategoryShortcode>; name: string; n: number }
  >();
  for (const { categoryCode, categoryName } of members) {
    if (categoryCode === null || categoryName === null) continue;
    const seen = counts.get(categoryCode);
    if (seen) seen.n += 1;
    else
      counts.set(categoryCode, { id: categoryCode, name: categoryName, n: 1 });
  }
  const [top] = [...counts.values()].sort(
    (a, b) => b.n - a.n || compareText(a.name, b.name),
  );
  return top ? { id: top.id, name: top.name } : null;
}

/** Every group with two or more live Products, in reading order. */
export async function readProductVersions(
  db: Database,
): Promise<ProductVersionsOut> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.name, p.size, p.color,
      coalesce(entry.facts, '{}'::jsonb) AS facts, entry."groupKey", ${productShadeSql},
      brand.shortcode AS "brandCode", brand.name AS "brandName",
      cat.shortcode AS "categoryCode", cat.name AS "categoryName", tbl.title AS "catalogTableTitle",
      ${currentCatalogCellsSql} AS cells, coalesce(tbl.columns, '[]'::jsonb) AS columns,
      ${effectiveFieldSql("productCategory", "ratingProfile", "cat")} AS "ratingProfile"
    FROM "Product" p
    JOIN "ProductCatalogEntry" entry
      ON entry."productId" = p.id AND entry."groupKey" IS NOT NULL
    JOIN "Vendor" brand ON brand.id = p."brandId" AND ${namesMakerSql("brand")}
    LEFT JOIN "ProductCategory" cat ON cat.id = p."categoryId" AND ${notDeleted("cat")}
    LEFT JOIN "CatalogTable" tbl ON tbl.id = entry."tableId" AND tbl."categoryId" = cat.id
    WHERE ${notDeleted("p")}
    ORDER BY p.name, p.id`);
  const byGroup = new Map<string, (VersionRow & { specColor?: string })[]>();
  const specsByShortcode = new Map<
    VersionRow["shortcode"],
    Record<string, string>
  >();
  for (const row of z.array(versionRow).parse(rows)) {
    const key = `${row.brandCode}:${row.groupKey}`;
    const specs = resolvedCatalogSpecs({
      ...row,
      columns: catalogColumnsWithAttributes(
        row.columns,
        [row],
        ratingProfileFor(row.ratingProfile),
      ),
    });
    if (specs) specsByShortcode.set(row.shortcode, specs);
    const specColor = Object.entries(specs ?? {}).find(([label]) =>
      isColorColumn({ label }),
    )?.[1];
    const member = {
      ...row,
      facts: readProductGroupFacts(row, specs),
      ...(specColor && { specColor }),
    };
    const list = byGroup.get(key);
    if (list) list.push(member);
    else byGroup.set(key, [member]);
  }
  const groups = [...byGroup.values()]
    .filter((members) => members.length > 1)
    .map((members) => sortProductGroupMembers(members));
  const details = await loadMemberDetails(
    db,
    groups.flat().map((member) => member.id),
  );
  return {
    groups: groups
      .map((members) => {
        const keys = differingGroupFactKeys(members.map(({ facts }) => facts));
        const [first] = members;
        return {
          id: first!.shortcode,
          title: groupDisplayTitle(members),
          brand: { id: first!.brandCode, name: first!.brandName },
          category: sharedCategory(members),
          versions: details(members).map((version) => ({
            ...version,
            specs: specsByShortcode.get(version.id),
            label: formatGroupMemberDiff(version.facts, keys),
            missing: keys
              .filter((key) => !version.facts[key]?.value.trim())
              .map((key) => PRODUCT_GROUP_FACT_LABELS[key]),
          })),
        };
      })
      .sort(
        (a, b) =>
          Number(a.category === null) - Number(b.category === null) ||
          compareText(a.category?.name ?? "", b.category?.name ?? "") ||
          compareText(a.title, b.title) ||
          compareText(a.id, b.id),
      ),
  };
}
