import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { combineLegacySize } from "@cubby/schemas/size";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog, entityAttachment, image, product } from "~/server/db/schema";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";

import { originalProductReferencesSql } from "./original-product-references";
import { hasRepairProductDependencies } from "./repair-dependencies";

/** Products with their codes and listings, all locked, without the times that
 * linking another purchase to one touches. */
export async function productRows(
  tx: Database,
  shortcodes: string[],
  /** With the pack sizes read from a new Product's title. */
  withSizes = false,
) {
  const { rows } = await repositoryQueries(tx).execute<{
    id: string;
    row: MadeProducts[number]["rows"][number]["row"];
  }>(sql`
    WITH item AS (SELECT * FROM "Product"
      WHERE shortcode = ANY(${textArrayParam(shortcodes)})
      ORDER BY id FOR UPDATE
    ), code AS (SELECT * FROM "EntityExternalId"
      WHERE "entityId" IN (SELECT id FROM item) ORDER BY id FOR UPDATE
    ), seen AS (SELECT * FROM "BrowserProductEvidence"
      WHERE "productId" IN (SELECT id FROM item) ORDER BY id FOR UPDATE)
    SELECT id, to_jsonb(item) - '{createdAt,updatedAt}'::text[] AS row
    FROM item
    UNION ALL
    SELECT id, to_jsonb(code) - '{createdAt,updatedAt}'::text[] FROM code
    UNION ALL
    SELECT id, to_jsonb(seen) - 'observedAt' FROM seen
    UNION ALL
    SELECT id, to_jsonb(size) - '{createdAt,updatedAt}'::text[]
    FROM "ProductUnitMapping" size
    WHERE ${withSizes}::boolean AND ${notDeleted("size")}
      AND "productId" IN (SELECT id FROM item)
    ORDER BY id`);
  return rows;
}

export const madeProducts = z.array(
  z.object({
    id: z.string(),
    shortcode: z.string(),
    rows: z.array(
      z.object({ id: z.string(), row: z.record(z.string(), z.json()) }),
    ),
  }),
);
type MadeProducts = z.infer<typeof madeProducts>;

/**
 * Project a saved Product snapshot row forward past the retired `sizeSystem`
 * column so historical undo receipts created before that migration still match
 * unchanged migrated rows (and still detect genuine subsequent edits).
 */
export function normalizeProductSnapshotRow<
  T extends { id: string; row: Record<string, unknown> },
>(entry: T): T {
  if (!Object.hasOwn(entry.row, "sizeSystem")) return entry;
  const { sizeSystem, ...rest } = entry.row;
  const rawSystem = typeof sizeSystem === "string" ? sizeSystem : null;
  if (rawSystem?.trim()) {
    const rawSize = typeof rest.size === "string" ? rest.size : null;
    rest.size = combineLegacySize(rawSize, rawSystem);
  }
  return { ...entry, row: rest };
}

/** The Products that the writes behind these audit entries created, as they
 * left them. */
export async function readMadeProducts(
  tx: Database,
  auditIds: string[],
): Promise<MadeProducts> {
  if (!auditIds.length) return [];
  const made = await repositoryQueries(tx)
    .select({ id: product.id, shortcode: product.shortcode })
    .from(auditLog)
    .innerJoin(product, eq(product.id, auditLog.entityId))
    .where(
      and(
        inArray(auditLog.id, auditIds),
        eq(auditLog.entityKind, "product"),
        eq(auditLog.action, "create"),
        notDeleted(product),
      ),
    )
    .orderBy(product.id);
  return snapshotProducts(tx, made);
}

export async function snapshotCreatedProducts(
  db: Database,
  ids: readonly ProductId[],
): Promise<MadeProducts> {
  if (!ids.length) return [];
  const products = await repositoryQueries(db)
    .select({ id: product.id, shortcode: product.shortcode })
    .from(product)
    .where(and(inArray(product.id, ids), notDeleted(product)))
    .orderBy(product.id);
  return snapshotProducts(db, products);
}

async function snapshotProducts(
  db: Database,
  made: readonly { id: ProductId; shortcode: string }[],
) {
  const products: MadeProducts = [];
  for (const { id, shortcode } of made)
    products.push({
      id,
      shortcode,
      rows: await productRows(db, [shortcode], true),
    });
  return products;
}

/**
 * Remove the Products an itemization made, once its items and what its page
 * added are gone. One that was edited, is used elsewhere, or has a photo or
 * listing since stays.
 */
export async function removeMadeProducts(
  tx: Database,
  actor: ActorContext,
  products: MadeProducts,
) {
  const q = repositoryQueries(tx);
  for (const { shortcode, rows, ...made } of products) {
    const id = parseEntityId("product", made.id);
    const now = new Set(
      (await productRows(tx, [shortcode], true)).map(digestValue),
    );
    if (
      now.size !== rows.length ||
      !rows.every((row) =>
        now.has(digestValue(normalizeProductSnapshotRow(row))),
      )
    )
      continue;
    const [photo] = await q
      .select({ id: entityAttachment.id })
      .from(entityAttachment)
      .innerJoin(image, eq(image.id, entityAttachment.imageId))
      .where(
        and(
          eq(entityAttachment.entityId, id),
          notDeleted(entityAttachment),
          notDeleted(image),
        ),
      )
      .limit(1);
    const { rows: named } = await q.execute<{ named: number }>(sql`
      SELECT 1 AS named FROM ${originalProductReferencesSql} original
      WHERE original."productId" = ${id} LIMIT 1`);
    if (
      photo ||
      named.length ||
      (await hasRepairProductDependencies(
        tx,
        id,
        rows.map((row) => row.id),
      ))
    )
      continue;
    await deleteByPolicy(tx, { entity: "product", ids: [id], actor });
  }
}
