/** Product groups as a finished answer for every client (ADR 0040). */
import {
  productCategoryShortcode,
  productId,
  productShortcode,
  vendorId,
  vendorShortcode,
  type ProductId,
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
import { sql } from "drizzle-orm";
import { z } from "zod";

import { getProductCoverImageUrlsByProductIds } from "~/domains/product/server/repo/crud";
import { loadLatestProductPaidPrices } from "~/domains/product/server/repo/pricing";
import { loadProductQuantitySummaries } from "~/domains/product/server/repo/quantity-ledger";
import type { Database } from "~/server/db";
import { namesMakerSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";

import {
  comparableUnitPrices,
  sortProductGroupMembers,
} from "./product-group-facts";
import { groupDisplayTitle } from "./product-group-title";

const memberRow = z.object({
  id: productId,
  shortcode: productShortcode,
  name: z.string(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  facts: productGroupFacts,
});
type MemberRow = z.infer<typeof memberRow>;

/** Photo, own stock and last paid price for each Product; nothing is summed or averaged. */
async function loadMemberDetails(db: Database, ids: ProductId[]) {
  const [covers, quantities, lastPaid] = await Promise.all([
    getProductCoverImageUrlsByProductIds(db, ids),
    loadProductQuantitySummaries(db, ids),
    loadLatestProductPaidPrices(db, ids),
  ]);
  return (members: readonly MemberRow[]) => {
    const unitPrices = comparableUnitPrices(
      members.map((member) => ({
        ...member,
        price: lastPaid.get(member.shortcode)?.price ?? null,
      })),
    );
    return members.map(({ id, shortcode, name, facts }) => ({
      id: shortcode,
      name,
      imageUrl: covers.get(id) ?? null,
      facts,
      onHandUnits: quantities.get(id)?.onHandUnits ?? null,
      lastPaid: lastPaid.get(shortcode) ?? null,
      unitPrice: unitPrices.get(id) ?? null,
    }));
  };
}

const ownGroupRow = memberRow.extend({
  brandId: vendorId.nullable(),
  groupKey: z.uuid().nullable(),
});
type OwnGroupRow = z.infer<typeof ownGroupRow>;

const peerGroupRow = memberRow.extend({
  brandId: vendorId.nullable(),
  groupKey: z.uuid(),
});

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
    SELECT own.id, own.shortcode, own.name, own.size, own.color,
      own."brandId",
      coalesce(held.facts, '{}'::jsonb) AS facts,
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

  const wantedBuckets = new Set<string>();
  const groupKeysSet = new Set<string>();
  for (const row of ownById.values()) {
    if (row.brandId && row.groupKey) {
      wantedBuckets.add(`${row.brandId}:${row.groupKey}`);
      groupKeysSet.add(row.groupKey);
    }
  }

  if (groupKeysSet.size === 0) {
    return ids.map((id) => emptyProductGroup(ownById.get(id)!.shortcode));
  }

  const { rows: rawPeerRows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.name, p.size, p.color,
      p."brandId", peer."groupKey",
      coalesce(peer.facts, '{}'::jsonb) AS facts
    FROM "ProductCatalogEntry" peer
    JOIN "Product" p ON p.id = peer."productId" AND ${notDeleted("p")}
    WHERE peer."groupKey" = ANY(${uuidArrayParam([...groupKeysSet])})
    ORDER BY p.name, p.id`);

  const membersByBucket = new Map<string, MemberRow[]>();
  for (const row of z.array(peerGroupRow).parse(rawPeerRows)) {
    if (!row.brandId) continue;
    const bucket = `${row.brandId}:${row.groupKey}`;
    if (!wantedBuckets.has(bucket)) continue;
    const list = membersByBucket.get(bucket);
    const member: MemberRow = {
      id: row.id,
      shortcode: row.shortcode,
      name: row.name,
      size: row.size,
      color: row.color,
      facts: row.facts,
    };
    if (list) list.push(member);
    else membersByBucket.set(bucket, [member]);
  }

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
    const bucket =
      own.brandId && own.groupKey ? `${own.brandId}:${own.groupKey}` : null;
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
      coalesce(entry.facts, '{}'::jsonb) AS facts, entry."groupKey",
      brand.shortcode AS "brandCode", brand.name AS "brandName",
      cat.shortcode AS "categoryCode", cat.name AS "categoryName"
    FROM "Product" p
    JOIN "ProductCatalogEntry" entry
      ON entry."productId" = p.id AND entry."groupKey" IS NOT NULL
    JOIN "Vendor" brand ON brand.id = p."brandId" AND ${namesMakerSql("brand")}
    LEFT JOIN "ProductCategory" cat ON cat.id = p."categoryId" AND ${notDeleted("cat")}
    WHERE ${notDeleted("p")}
    ORDER BY p.name, p.id`);
  const byGroup = new Map<string, VersionRow[]>();
  for (const row of z.array(versionRow).parse(rows)) {
    const key = `${row.brandCode}:${row.groupKey}`;
    byGroup.set(key, [...(byGroup.get(key) ?? []), row]);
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
          versions: details(members).map(({ facts, ...version }) => ({
            ...version,
            label: formatGroupMemberDiff(facts, keys),
            missing: keys
              .filter((key) => !facts[key]?.value.trim())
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
