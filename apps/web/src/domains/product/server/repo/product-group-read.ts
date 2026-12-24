/** One Product's group as a finished answer for every client (ADR 0040). */
import {
  productId,
  productShortcode,
  type ProductId,
} from "@cubby/schemas/identifiers";
import {
  differingGroupFactKeys,
  PRODUCT_GROUP_FACT_LABELS,
  productGroupFacts,
  productGroupTitle,
  type ProductGroupOut,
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

const memberRow = z.object({
  id: productId,
  shortcode: productShortcode,
  name: z.string(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  facts: productGroupFacts,
});

/**
 * The live Products of one group with their own stock and last paid price.
 * Nothing is summed or averaged, and one live member is no group.
 */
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

  const ids = members.map((member) => member.id);
  const [covers, quantities, lastPaid] = await Promise.all([
    getProductCoverImageUrlsByProductIds(db, ids),
    loadProductQuantitySummaries(db, ids),
    loadLatestProductPaidPrices(db, ids),
  ]);
  const unitPrices = comparableUnitPrices(
    members.map((member) => ({
      ...member,
      price: lastPaid.get(member.shortcode)?.price ?? null,
    })),
  );
  return {
    productId: own.shortcode,
    title,
    differingFacts,
    members: members.map(({ id, shortcode, name, facts }) => ({
      id: shortcode,
      name,
      imageUrl: covers.get(id) ?? null,
      facts,
      onHandUnits: quantities.get(id)?.onHandUnits ?? null,
      lastPaid: lastPaid.get(shortcode) ?? null,
      unitPrice: unitPrices.get(id) ?? null,
    })),
  };
}
