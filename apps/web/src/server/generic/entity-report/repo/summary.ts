import { entityRefKey } from "@cubby/schemas/entity";
import type {
  EntityReportOut,
  ReportBlock,
  ReportContextPart,
} from "@cubby/schemas/entity-report";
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
import { formatCount, formatUnits } from "~/lib/number-format";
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

export function buildProductSellersEntityReport({
  rows,
  orders,
  sellerCount,
  sellerCodes,
}: {
  rows: readonly {
    id: string;
    name: string;
    count: number;
    lastPurchase: string | null;
    imageUrl?: string;
  }[];
  orders: readonly {
    id: string;
    title: string;
    imageUrl?: string;
  }[];
  sellerCount: number;
  sellerCodes: readonly string[];
}): EntityReportOut {
  const [firstRow] = rows;
  if (!firstRow) return { blocks: [] };
  const firstOrder = orders[0];
  const contextParts: ReportContextPart[] = [
    {
      kind: "ref",
      entity: "vendor",
      id: firstRow.id,
      label: firstRow.name,
      ...(firstRow.imageUrl ? { imageUrl: firstRow.imageUrl } : {}),
    },
  ];
  if (firstOrder) {
    contextParts.push({
      kind: "ref",
      entity: "purchase",
      id: firstOrder.id,
      label: firstOrder.title,
      ...(firstOrder.imageUrl ? { imageUrl: firstOrder.imageUrl } : {}),
    });
  }
  if (firstRow.lastPurchase) {
    contextParts.push({
      kind: "time",
      prefix: "Last bought",
      time: { kind: "date", value: firstRow.lastPurchase },
    });
  }
  const context = [firstRow.name, firstOrder?.title]
    .filter(Boolean)
    .join(" · ");
  const figure = String(sellerCount);
  return {
    blocks: [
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
        totalCount: sellerCount,
        listLink: {
          entity: "vendor",
          filters: { ids: sellerCodes.join(",") },
        },
        footer: `Top ${rows.length} of ${sellerCount} sellers by distinct acquisition Purchases`,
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
    ],
    digest: `${countLabel(sellerCount, "seller")} · ${context}`,
    figure,
    context,
    contextParts,
  };
}

/** Count purchases once even when several actual lines name the same Product. */
export async function productSellersEntityReport(
  db: Database,
  productId: ProductId,
): Promise<EntityReportOut> {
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
  if (!firstSeller) return { blocks: [] };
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
  return buildProductSellersEntityReport({
    rows,
    orders,
    sellerCount: firstSeller.sellerCount,
    sellerCodes: firstSeller.sellerCodes,
  });
}

/** Count purchases once even when several actual lines name the same Product. */
export async function productSellersReport(
  db: Database,
  productId: ProductId,
): Promise<ReportBlock[]> {
  return (await productSellersEntityReport(db, productId)).blocks;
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
type StockedLocation = z.infer<typeof stockedLocationRow> & {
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

export function buildProductStockSummaryEntityReport({
  code,
  onHandUnits,
  onHandUnitsLabel,
  locations,
  isService = false,
}: {
  code: string;
  onHandUnits: number | null;
  onHandUnitsLabel: string | null;
  locations: readonly StockedLocation[];
  isService?: boolean;
}): EntityReportOut {
  if (isService) {
    return {
      blocks: [
        {
          kind: "note",
          text: "Stock is not applicable: this Product is a service, so charges do not represent physical inventory.",
        },
      ],
      digest: "Service",
      figure: "Service",
    };
  }
  const blocks = buildProductStockSummaryBlocks({
    code,
    onHandUnits,
    onHandUnitsLabel,
    locations,
  });
  const placeCount = locations[0]?.locationCount ?? locations.length;
  const firstPlace = locations[0];
  const figure =
    onHandUnits !== null
      ? formatUnits(onHandUnits)
      : onHandUnitsLabel !== null
        ? onHandUnitsLabel
        : placeCount > 0
          ? countLabel(placeCount, "place")
          : "0";
  let context: string | undefined;
  let contextParts: ReportContextPart[] | undefined;
  if (firstPlace) {
    const parts: string[] = [firstPlace.name];
    const structured: ReportContextPart[] = [
      {
        kind: "ref",
        entity: "location",
        id: firstPlace.id,
        label: firstPlace.name,
        ...(firstPlace.imageUrl ? { imageUrl: firstPlace.imageUrl } : {}),
      },
    ];
    if (firstPlace.within) {
      parts.push(`in ${firstPlace.within}`);
      structured.push({ kind: "text", text: `in ${firstPlace.within}` });
    }
    if (placeCount > 1) {
      const more = `+${formatCount(placeCount - 1)} more`;
      parts.push(more);
      structured.push({ kind: "text", text: more });
    }
    context = parts.join(" ");
    contextParts = structured;
  }
  return {
    blocks,
    digest: context ? `${figure} · ${context}` : figure,
    figure,
    ...(context !== undefined ? { context } : {}),
    ...(contextParts !== undefined ? { contextParts } : {}),
  };
}

export async function productStockSummaryEntityReport(
  db: Database,
  code: string,
  resolvedId?: ProductId,
): Promise<EntityReportOut> {
  const productId = resolvedId ?? (await resolveOrThrow(db, "product", code));
  const product = await readProductStockRow(db, code);
  if (isServiceProductFeature(product.categoryFeature))
    return buildProductStockSummaryEntityReport({
      code,
      onHandUnits: null,
      onHandUnitsLabel: null,
      locations: [],
      isService: true,
    });
  return buildProductStockSummaryEntityReport({
    code,
    onHandUnits: product.onHandUnits,
    onHandUnitsLabel: product.onHandUnitsLabel,
    locations: await readStockedLocations(db, productId),
  });
}

export async function productStockSummary(
  db: Database,
  code: string,
  resolvedId?: ProductId,
): Promise<ReportBlock[]> {
  return (await productStockSummaryEntityReport(db, code, resolvedId)).blocks;
}
