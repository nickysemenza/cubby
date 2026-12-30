import {
  rawSearchInventoryPlacement,
  type SearchComponentPlacement,
  searchDestinationSchema,
  type SearchInventoryPlacement,
  searchInventoryPlacementSchema,
  type SearchProductFamilyOut,
} from "@cubby/schemas/search";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { loadEntityScaffold } from "~/server/entity-kernel/plugins";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import {
  executeSearchDocumentSql,
  searchIdRowsSql,
} from "~/server/generic/search/repo/search-document-read";
import { searchLocationPathCtes } from "~/server/generic/search/repo/search-location-path";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { liveAliasSql } from "~/server/lib/live-row";

import { readSearchHitRefs } from "./search-candidate";

const placementRowSchema = rawSearchInventoryPlacement.extend({
  productId: z.uuid(),
});

const componentEdgeSchema = z.object({
  parentProductId: z.uuid(),
  componentProductId: z.uuid(),
  componentQuantity: z.number().int().positive(),
});

async function loadProductPlacements(db: Database, productIds: string[]) {
  if (productIds.length === 0)
    return new Map<string, SearchInventoryPlacement[]>();
  const rows = await executeSearchDocumentSql(
    db,
    placementRowSchema,
    sql`
      WITH RECURSIVE requested AS (${searchIdRowsSql(productIds)}),
      live_placements AS (
        SELECT ie.id, ie.shortcode, ie."productId", ie."locationId",
          jsonb_build_object('value', ie."amountValue", 'unit', ie."amountUnit") AS amount,
          ie.placement
        FROM "InventoryEntry" ie
        JOIN requested r ON r.id = ie."productId"
        JOIN "Product" p ON p.id = ie."productId" AND ${liveAliasSql("p")}
        WHERE ${liveAliasSql("ie")}
      ),
      ${searchLocationPathCtes(sql`SELECT DISTINCT "locationId" FROM live_placements`)}
      SELECT lp."productId"::text AS "productId", lp.shortcode AS id,
        l.shortcode AS "locationId",
        COALESCE(path.path, l.name) AS "locationPath",
        lp.amount, lp.placement
      FROM live_placements lp
      JOIN "Location" l ON l.id = lp."locationId" AND ${liveAliasSql("l")}
      LEFT JOIN location_paths path ON path."locationId" = lp."locationId"
      ORDER BY "locationPath", lp.placement, lp.shortcode
    `,
  );
  // Search can be the isolate's first operation. Load canonical field facts
  // explicitly rather than depending on another route's scaffold registration.
  const inventoryScaffold = await loadEntityScaffold("inventory");
  const { fieldReads } = await inventoryScaffold.get(
    db,
    rows.map((row) => row.id),
    [],
    undefined,
    { includeFieldReads: true },
  );
  const canonical = await publicFieldEnvelopeRows({
    db,
    entity: "inventory",
    schema: searchInventoryPlacementSchema,
    rows,
    contexts: fieldReads,
  });
  const byProduct = new Map<string, SearchInventoryPlacement[]>();
  for (const [index, row] of rows.entries()) {
    const productId = row.productId;
    const placement = canonical[index];
    if (!placement)
      throw new Error("Search placement batch lost a selected row");
    const placements = byProduct.get(productId) ?? [];
    placements.push(placement);
    byProduct.set(productId, placements);
  }
  return byProduct;
}

async function loadComponentPlacements(
  db: Database,
  parentProductIds: string[],
) {
  if (parentProductIds.length === 0)
    return new Map<string, SearchComponentPlacement[]>();
  const edges = await executeSearchDocumentSql(
    db,
    componentEdgeSchema,
    sql`
      WITH requested AS (${searchIdRowsSql(parentProductIds)})
      SELECT pc."fromEntityId"::text AS "parentProductId",
        pc."toEntityId"::text AS "componentProductId",
        pc.quantity AS "componentQuantity"
      FROM "EntityLink" pc
      JOIN requested r ON r.id = pc."fromEntityId"
      JOIN "Product" parent
        ON parent.id = pc."fromEntityId" AND ${liveAliasSql("parent")}
      JOIN "Product" component
        ON component.id = pc."toEntityId" AND ${liveAliasSql("component")}
      WHERE ${liveAliasSql("pc")} AND pc."kind" = 'productComponent'
      ORDER BY pc."fromEntityId", component.name, pc."toEntityId"
    `,
  );
  const componentProductIds = [
    ...new Set(edges.map((edge) => edge.componentProductId)),
  ];
  const [componentHits, placementsByProduct] = await Promise.all([
    readSearchHitRefs(
      db,
      componentProductIds.map((entityId) => ({
        entityKind: "product" as const,
        entityId,
      })),
    ),
    loadProductPlacements(db, componentProductIds),
  ]);
  const componentById = new Map(
    componentHits.map((hit) => [
      hit.entityId,
      searchDestinationSchema.parse(hit),
    ]),
  );
  const byParent = new Map<string, SearchComponentPlacement[]>();
  for (const edge of edges) {
    const component = componentById.get(edge.componentProductId);
    if (!component) continue;
    const rows = byParent.get(edge.parentProductId) ?? [];
    for (const placement of placementsByProduct.get(edge.componentProductId) ??
      []) {
      rows.push({
        component,
        componentQuantity: edge.componentQuantity,
        placement,
      });
    }
    if (rows.length > 0) byParent.set(edge.parentProductId, rows);
  }
  return byParent;
}

/** Lazy-load full placement and kit-content rows for one Product family. */
export async function loadSearchProductFamily(
  db: Database,
  productCode: string,
): Promise<SearchProductFamilyOut> {
  const productEntityId = await resolveLiveShortcode(
    db,
    productCode,
    "product",
  );
  if (!productEntityId) {
    return { placements: [], componentPlacements: [] };
  }
  const [placementsByProduct, componentPlacementsByProduct] = await Promise.all(
    [
      loadProductPlacements(db, [productEntityId]),
      loadComponentPlacements(db, [productEntityId]),
    ],
  );
  return {
    placements: placementsByProduct.get(productEntityId) ?? [],
    componentPlacements:
      componentPlacementsByProduct.get(productEntityId) ?? [],
  };
}
