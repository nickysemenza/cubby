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

import type { CatalogFacts } from "~/domains/product/server/repo/catalog-routing";
import { updateProduct } from "~/domains/product/server/repo/crud";
import {
  externalIdKey,
  findProductsByExternalIds,
} from "~/domains/product/server/repo/find-by-external-ids";
import { loadPrimaryGtins } from "~/domains/product/server/repo/gtin";
import { lockProductIdentifierParents } from "~/domains/product/server/repo/identifier-locks";
import { readOrderLineCoverBindings } from "~/domains/product/server/repo/order-line-cover";
import {
  loadProductIdentifiers,
  resolveProductPublicUrls,
} from "~/domains/product/server/repo/public-urls";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyScope } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

export type CatalogIdentityCandidate = {
  productId: ProductId;
  facts: CatalogFacts;
  identityGap: boolean;
};

/**
 * The live Products among `productIds` with a published identity, nutrition or brand gap.
 * Only an untouched identity gap can authorize a GTIN write.
 */
export async function loadCatalogIdentityCandidates(
  db: Database,
  productIds: readonly ProductId[],
): Promise<CatalogIdentityCandidate[]> {
  if (productIds.length === 0) return [];
  const { rows } = await repositoryQueries(db).execute<{
    id: string;
    food: boolean;
    identityGap: boolean;
  }>(sql`
    SELECT item.id, (item."fdc_id" IS NOT NULL OR item."ingredientId" IS NOT NULL OR snapshot.checks->>'product_nutrition'=${"gap"}) AS food,
      snapshot.checks->>'product_external_id'=${"gap"} AND NOT EXISTS (SELECT FROM "AuditLog" edit
        WHERE edit."entityId" = item.id
          AND edit.changes ?| ARRAY[${"externalIds"}, ${"barcode"}]::text[]
          AND edit.channel <> ${"system"}
          AND edit.provenance IS NULL) AS "identityGap"
    FROM "Product" item
    JOIN "QualitySnapshot" snapshot ON snapshot."entityId" = item.id
      AND snapshot."rulesVersion" = ${storedEntryFor("product").rulesVersion}
      AND snapshot.kind = ${"product"}
      AND (snapshot.checks->>'product_external_id'=${"gap"} OR snapshot.checks->>'product_nutrition'=${"gap"} OR snapshot.checks->>'product_brand'=${"gap"})
    WHERE item.id = ANY(${uuidArrayParam(productIds)})
      AND ${notDeleted("item")}
    ORDER BY item.id`);
  if (rows.length === 0) return [];
  const eligible = rows.map((row) => ({
    productId: parseEntityId("product", row.id),
    food: row.food,
    identityGap: row.identityGap,
  }));
  const recorded = new Map<ProductId, number>();
  const lines = await readOrderLineCoverBindings(db, {
    productIds: eligible.map((row) => row.productId),
  });
  for (const line of lines)
    if (line.identifiers.length > 0)
      recorded.set(line.productId, (recorded.get(line.productId) ?? 0) + 1);
  const candidates: CatalogIdentityCandidate[] = [];
  for (const { productId, food, identityGap } of eligible) {
    const identifiers = await loadProductIdentifiers(db, productId);
    const kinds = identifiers.flatMap((row) => {
      const kind = externalIdKind.safeParse(row.kind);
      return kind.success ? [kind.data] : [];
    });
    if (!identityGap && !identifiers.some((row) => row.kind === GTIN_KIND))
      continue;
    candidates.push({
      identityGap,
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
        publicUrls: await resolveProductPublicUrls(
          db,
          productId,
          identifiers,
          lines.flatMap((line) =>
            line.productId === productId && line.productUrl
              ? [line.productUrl]
              : [],
          ),
        ),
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
  | {
      status: "unchanged";
      reason: "gtin_present" | "product_deleted" | "binding_changed";
    }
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
  input: {
    expected: CatalogFacts;
    requestId?: string;
    productId: ProductId;
    gtin: string;
    sourceUrl: string | null;
  },
  actor: ActorContext,
): Promise<CatalogGtinWrite> {
  // Only this Product changes; a merge holds `cubby:money` exclusively.
  return withMoneyScope<CatalogGtinWrite>(
    db,
    [`product:${input.productId}`],
    async (tx) => {
      await repositoryTransaction(tx, (locked) =>
        lockProductIdentifierParents(locked, [
          { entityId: input.productId, entityKind: "product" },
        ]),
      );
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
      if (input.requestId) {
        const claim = await repositoryQueries(tx).execute<{ held: number }>(
          sql`SELECT 1 as held FROM "ProductCatalogLookup" WHERE "productId"=${input.productId} AND "requestId"=${input.requestId} FOR UPDATE`,
        );
        if (!claim.rows.length)
          return { status: "unchanged", reason: "binding_changed" };
      }
      const [current] = await loadCatalogIdentityCandidates(tx, [
        input.productId,
      ]);
      if (
        !current?.identityGap ||
        JSON.stringify(current.facts) !== JSON.stringify(input.expected)
      )
        return { status: "unchanged", reason: "binding_changed" };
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
    },
  );
}
