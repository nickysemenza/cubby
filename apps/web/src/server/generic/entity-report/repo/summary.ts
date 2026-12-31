import { entityRefKey } from "@cubby/schemas/entity";
import type { ReportBlock } from "@cubby/schemas/entity-report";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ProductId } from "@cubby/schemas/identifiers";
import {
  isServiceProductFeature,
  productCategoryFeature,
} from "@cubby/schemas/product-category-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { productRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.product.gen";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  loadEntityReportDomainHooks,
  loadEntityScaffold,
} from "~/server/entity-kernel/plugins";
import { resolvePublicEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const sellerRow = z.object({
  id: z.string(),
  name: z.string(),
  count: z.coerce.number(),
  sellerCount: z.coerce.number(),
  lastPurchase: z.string().nullable(),
  purchaseId: z.string(),
  orderId: z.string().nullable(),
  sellerCodes: z.array(z.string()),
});

/** Reports can be the only read on native. Resolve the same covers used by web pills. */
async function withCovers<Row extends { id: string }>(
  db: Database,
  entityKind: "location" | "vendor" | "purchase",
  rows: Row[],
) {
  if (!rows.length) return [];
  const covers = await resolvePublicEntityDisplayImages(
    db,
    rows.map(({ id }) => ({ entityKind, entityId: id })),
  );
  return rows.map((row) => ({
    ...row,
    imageUrl: covers.get(entityRefKey(entityKind, row.id))?.url,
  }));
}

/** Count purchases once even when several actual lines name the same Product. */
export async function productSellersReport(
  db: Database,
  productId: ProductId,
): Promise<ReportBlock[]> {
  const { productSellerPurchasesSql } = await loadEntityReportDomainHooks();
  const result = await unwrapDb(db).execute(
    sql`
    SELECT v."shortcode" AS id, v."name", count(DISTINCT p."id")::int AS count, count(*) OVER ()::int AS "sellerCount",
      array_agg(v."shortcode") OVER (ORDER BY v."shortcode" ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS "sellerCodes",
      max(p."date")::text AS "lastPurchase",
      (array_agg(p."shortcode" ORDER BY p."date" DESC NULLS LAST, p."id"))[1] AS "purchaseId",
      (array_agg(p."orderId" ORDER BY p."date" DESC NULLS LAST, p."id"))[1] AS "orderId"
    FROM (${productSellerPurchasesSql}) acquisition
    JOIN "Purchase" p ON p."id" = acquisition."purchaseId"
    JOIN "Vendor" v ON v."id" = acquisition.seller
    WHERE acquisition.owner = ${productId}
    GROUP BY v."id", v."shortcode", v."name"
    ORDER BY count(DISTINCT p."id") DESC, max(p."date") DESC NULLS LAST, v."shortcode" ASC
    LIMIT 3
  `,
    "objects",
  );
  const sellers = z.array(sellerRow).parse(result);
  const [firstSeller] = sellers;
  if (!firstSeller) return [];
  const [rows, orders] = await Promise.all([
    withCovers(db, "vendor", sellers),
    withCovers(
      db,
      "purchase",
      sellers.map((seller) => ({
        id: seller.purchaseId,
        title: seller.orderId
          ? `Order ${seller.orderId}`
          : `Purchase from ${seller.name}`,
      })),
    ),
  ]);
  return [
    {
      kind: "records",
      rows: rows.map((row) => ({
        entity: "vendor",
        id: row.id,
        imageUrl: row.imageUrl,
        title: row.name,
        trailing: countLabel(row.count, "purchase"),
        time: row.lastPurchase
          ? { kind: "date", value: row.lastPurchase }
          : undefined,
        lines: [
          {
            text: row.lastPurchase
              ? "Last purchase"
              : "Purchase date not recorded",
          },
        ],
      })),
      totalCount: firstSeller.sellerCount,
      listLink: {
        entity: "vendor",
        filters: { ids: firstSeller.sellerCodes.join(",") },
      },
      footer: `Top ${rows.length} of ${firstSeller.sellerCount} sellers by distinct acquisition Purchases`,
      empty: "No acquisition sellers recorded.",
    },
    {
      kind: "records",
      title: "Latest purchase from each seller",
      rows: orders.map((order) => ({
        ...order,
        entity: "purchase",
        trailing: null,
      })),
      empty: "No purchases recorded.",
    },
  ];
}

const productStockRowSchema = z.object({
  onHandUnits: z.number().nullable(),
  onHandUnitsLabel: z.string().nullable(),
  categoryFeature: productCategoryFeature.nullable(),
});

async function readProductStockRow(db: Database, code: string) {
  const productScaffold = await loadEntityScaffold("product");
  const result = await productScaffold.read(db, {
    filters: { ids: [parseShortcodeFor("product", code)] },
    sorts: [],
    pagination: { pageIndex: 0, pageSize: 1 },
    readIntent: "page",
    projection: selectedListProjection(productRepositoryReadSchema, [
      "id",
      "onHandUnits",
      "onHandUnitsLabel",
      "categoryFeature",
    ]),
  });
  return productStockRowSchema.parse(result.data[0]);
}

const stockedLocationRow = z.object({
  id: z.string(),
  name: z.string(),
  within: z.string().nullable(),
  locationCount: z.coerce.number(),
});
export type StockedLocation = z.infer<typeof stockedLocationRow> & {
  imageUrl?: string;
};

/** The places holding live stock of a Product, fullest first, each with the path above it. */
async function readStockedLocations(
  db: Database,
  productId: ProductId,
): Promise<StockedLocation[]> {
  const result = await unwrapDb(db).execute(
    sql`
    WITH RECURSIVE stocked AS (
      SELECT l."id", l."shortcode", l."name", l."parentId",
        max(i."amountValue") AS held, count(*) OVER ()::int AS "locationCount"
      FROM "InventoryEntry" i
      JOIN "Location" l ON l."id" = i."locationId" AND ${notDeleted("l")}
      WHERE i."productId" = ${productId} AND ${notDeleted("i")}
      GROUP BY l."id"
      ORDER BY held DESC NULLS LAST, l."shortcode"
      LIMIT 3
    ), above AS (
      SELECT s."id" AS "rootId", p."id", p."parentId", p."name", 1 AS depth
      FROM stocked s JOIN "Location" p ON p."id" = s."parentId" AND ${notDeleted("p")}
      UNION ALL
      SELECT a."rootId", p."id", p."parentId", p."name", a.depth + 1
      FROM above a JOIN "Location" p ON p."id" = a."parentId" AND ${notDeleted("p")}
      WHERE a.depth < 20
    )
    SELECT s."shortcode" AS id, s."name", s."locationCount",
      (SELECT string_agg(a."name", ' › ' ORDER BY a.depth DESC) FROM above a WHERE a."rootId" = s."id") AS within
    FROM stocked s
    ORDER BY s.held DESC NULLS LAST, s."shortcode"
  `,
    "objects",
  );
  return withCovers(db, "location", z.array(stockedLocationRow).parse(result));
}

export function buildProductStockSummaryBlocks({
  code,
  onHandUnits,
  onHandUnitsLabel,
  locations,
}: {
  code: string;
  onHandUnits: number | null;
  onHandUnitsLabel: string | null;
  locations: readonly StockedLocation[];
}): ReportBlock[] {
  return [
    {
      kind: "stats",
      figures: [
        {
          label: "Estimated units on hand",
          icon: "inventory",
          value: onHandUnits,
          // Stock in other units, such as `1 oz`, has words but no count.
          ...(onHandUnits === null && onHandUnitsLabel !== null
            ? { format: "text", text: onHandUnitsLabel }
            : { format: "count" }),
        },
      ],
    },
    {
      kind: "records",
      title: "Stocked locations",
      rows: locations.map((location) => ({
        entity: "location",
        id: location.id,
        imageUrl: location.imageUrl,
        title: location.name,
        trailing: null,
        ...(location.within
          ? { lines: [{ text: location.within, tone: "muted" as const }] }
          : {}),
      })),
      totalCount: locations[0]?.locationCount ?? 0,
      listLink: { entity: "inventory", filters: { productId: code } },
      empty: "Not stocked anywhere yet.",
    },
    {
      kind: "note",
      text: "Inventory is approximate; unknown quantities remain unknown.",
    },
  ];
}

export async function productStockSummary(
  db: Database,
  code: string,
  resolvedId?: ProductId,
): Promise<ReportBlock[]> {
  const productId = resolvedId ?? (await resolveOrThrow(db, "product", code));
  const product = await readProductStockRow(db, code);
  if (isServiceProductFeature(product.categoryFeature))
    return [
      {
        kind: "note",
        text: "Stock is not applicable: this Product is a service, so charges do not represent physical inventory.",
      },
    ];
  return buildProductStockSummaryBlocks({
    code,
    onHandUnits: product.onHandUnits,
    onHandUnitsLabel: product.onHandUnitsLabel,
    locations: await readStockedLocations(db, productId),
  });
}
