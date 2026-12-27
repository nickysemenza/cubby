/** Product groups as a finished answer for every client (ADR 0040). */
import {
  productCategoryShortcode,
  productId,
  productShortcode,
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

/** The live Products of one group. One live member is no group. */
export async function readProductGroup(
  db: Database,
  id: ProductId,
): Promise<ProductGroupOut> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.name, p.size, p.color, coalesce(entry.facts, '{}'::jsonb) AS facts
    FROM "Product" own
    LEFT JOIN "Vendor" brand ON brand.id = own."brandId" AND ${namesMakerSql("brand")}
    LEFT JOIN "ProductCatalogEntry" held ON held."productId" = own.id
    JOIN "Product" p ON p.id = own.id OR (
      brand.id IS NOT NULL AND p."brandId" = own."brandId" AND ${notDeleted("p")} AND p.id IN (
        SELECT peer."productId" FROM "ProductCatalogEntry" peer
        WHERE peer."groupKey" = held."groupKey"))
    LEFT JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
    WHERE own.id = ${id}::uuid AND ${notDeleted("own")}
    ORDER BY p.name, p.id`);
  const parsedMembers = z.array(memberRow).parse(rows);
  const own = parsedMembers.find((member) => member.id === id);
  if (!own) throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
  if (parsedMembers.length < 2)
    return {
      productId: own.shortcode,
      title: "Versions",
      differingFacts: [],
      members: [],
    };
  const members = sortProductGroupMembers(parsedMembers);
  const differingKeys = differingGroupFactKeys(
    members.map((member) => member.facts),
  );
  const title = productGroupTitle(differingKeys);
  const differingFacts = differingKeys.map((key) => ({
    key,
    label: PRODUCT_GROUP_FACT_LABELS[key],
  }));

  const details = await loadMemberDetails(
    db,
    members.map((member) => member.id),
  );
  return {
    productId: own.shortcode,
    title,
    differingFacts,
    members: details(members),
  };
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
