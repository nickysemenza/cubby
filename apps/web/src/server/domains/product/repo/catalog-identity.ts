/**
 * Proven catalog identity for a Product: who may be filled, and the one
 * fenced write that fills an absent GTIN from an exact catalog variant.
 *
 * Eligibility is the existing `product_external_id` check: only a Product
 * whose published quality snapshot holds that check as a gap is considered,
 * so the research and commodity rules stay the single source of truth. A
 * Product a member has given or cleared identifiers on keeps that decision.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  externalIdKind,
  GTIN_KIND,
  GTIN_SOURCE,
  type ExternalIdKind,
} from "@cubby/schemas/external-id";
import { parseEntityId, type ProductId } from "@cubby/schemas/identifiers";
import { shopifyVariantId } from "@cubby/schemas/product";
import { sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import type { CatalogFacts } from "~/server/domains/product/repo/catalog-routing";
import { updateProduct } from "~/server/domains/product/repo/crud";
import {
  externalIdKey,
  findProductsByExternalIds,
} from "~/server/domains/product/repo/find-by-external-ids";
import { loadPrimaryGtins } from "~/server/domains/product/repo/gtin";
import { lockProductIdentifierParents } from "~/server/domains/product/repo/identifier-locks";
import { readOrderLineCoverBindings } from "~/server/domains/product/repo/order-line-cover";
import {
  loadProductIdentifiers,
  resolveProductPublicUrls,
} from "~/server/domains/product/repo/public-urls";

export type CatalogIdentityCandidate = {
  productId: ProductId;
  facts: CatalogFacts;
};

/**
 * The live Products among `productIds` whose published identity check is an
 * open gap and that no member has given or cleared identifiers on.
 */
export async function loadCatalogIdentityCandidates(
  db: Database,
  productIds: readonly ProductId[],
): Promise<CatalogIdentityCandidate[]> {
  if (productIds.length === 0) return [];
  const { rows } = await repositoryQueries(db).execute<{
    id: string;
    food: boolean;
  }>(sql`
    SELECT item.id, (item."fdc_id" IS NOT NULL OR item."ingredientId" IS NOT NULL) AS food
    FROM "Product" item
    JOIN "QualitySnapshot" snapshot ON snapshot."entityId" = item.id
      AND snapshot.kind = ${"product"}
      AND snapshot.checks->>${"product_external_id"} = ${"gap"}
    WHERE item.id = ANY(${uuidArrayParam(productIds)})
      AND ${notDeleted("item")}
      AND NOT EXISTS (SELECT FROM "AuditLog" edit
        WHERE edit."entityId" = item.id
          AND edit.changes ?| ARRAY[${"externalIds"}, ${"barcode"}]::text[]
          AND edit.channel <> ${"system"}
          AND edit.provenance IS NULL)
    ORDER BY item.id`);
  if (rows.length === 0) return [];
  const eligible = rows.map((row) => ({
    productId: parseEntityId("product", row.id),
    food: row.food,
  }));
  const recorded = new Map<ProductId, number>();
  for (const line of await readOrderLineCoverBindings(db, {
    productIds: eligible.map((row) => row.productId),
  }))
    if (line.identifiers.length > 0)
      recorded.set(line.productId, (recorded.get(line.productId) ?? 0) + 1);
  const candidates: CatalogIdentityCandidate[] = [];
  for (const { productId, food } of eligible) {
    const identifiers = await loadProductIdentifiers(db, productId);
    const kinds = identifiers.flatMap((row) => {
      const kind = externalIdKind.safeParse(row.kind);
      return kind.success ? [kind.data] : [];
    });
    candidates.push({
      productId,
      facts: {
        gtins: identifiers
          .filter((row) => row.kind === GTIN_KIND)
          .map((row) => row.externalId),
        shopifyVariantIds: identifiers
          .filter(
            (row) =>
              row.kind === "item_number" &&
              shopifyVariantId.safeParse(row.externalId).success,
          )
          .map((row) => row.externalId),
        publicUrls: await resolveProductPublicUrls(db, productId, identifiers),
        kinds: [...new Set<ExternalIdKind>(kinds)],
        recordedLineIdentifiers: recorded.get(productId) ?? 0,
        food,
      },
    });
  }
  return candidates;
}

export type CatalogGtinWrite =
  | { status: "filled"; gtin: string }
  | { status: "unchanged"; reason: "gtin_present" | "product_deleted" }
  | {
      status: "conflict";
      recorded: { productId: ProductId; gtin: string } | null;
      catalog: { gtin: string; sourceUrl: string | null };
    };

/**
 * Fill an absent GTIN from an exact catalog variant through the Product
 * writer, under the Product's identifier lock. Re-reads the Product first: a
 * GTIN that arrived meanwhile (a member edit or another source) is kept, and
 * one held by another Product is a contradiction for review, never a merge.
 * The identifier row records the catalog page as its URL; its creation time
 * and the audit actor record when and by which source it was filled.
 */
export async function fillCatalogGtin(
  db: Database,
  input: { productId: ProductId; gtin: string; sourceUrl: string | null },
  actor: ActorContext,
): Promise<CatalogGtinWrite> {
  return withTransaction(db, async (lockTx) => {
    await lockProductIdentifierParents(lockTx, [
      { entityId: input.productId, entityKind: "product" },
    ]);
    const tx = databaseForTransaction(lockTx);
    const { rows } = await repositoryQueries(tx).execute<{ id: string }>(
      sql`SELECT item.id FROM "Product" item WHERE item.id = ${input.productId} AND ${notDeleted("item")}`,
    );
    if (rows.length === 0)
      return { status: "unchanged", reason: "product_deleted" };
    const held = (await loadPrimaryGtins(tx, [input.productId])).get(
      input.productId,
    );
    if (held === input.gtin)
      return { status: "unchanged", reason: "gtin_present" };
    if (held)
      return {
        status: "conflict",
        recorded: { productId: input.productId, gtin: held },
        catalog: { gtin: input.gtin, sourceUrl: input.sourceUrl },
      };
    const pair = {
      source: GTIN_SOURCE,
      externalId: input.gtin,
      kind: externalIdKind.enum.gtin_14,
    };
    const owner = (await findProductsByExternalIds(tx, [pair]))
      .get(externalIdKey(pair))
      ?.find((hit) => hit.id !== input.productId);
    if (owner)
      return {
        status: "conflict",
        recorded: { productId: owner.id, gtin: input.gtin },
        catalog: { gtin: input.gtin, sourceUrl: input.sourceUrl },
      };
    await updateProduct(
      tx,
      input.productId,
      {
        externalIds: [
          {
            op: "add",
            key: pair,
            ...(input.sourceUrl ? { value: { url: input.sourceUrl } } : {}),
          },
        ],
      },
      actor,
    );
    return { status: "filled", gtin: input.gtin };
  });
}
