import type { ConnectedRecordsOutput } from "@cubby/schemas/connected-records";
import { emailOut } from "@cubby/schemas/entities/email";
import { entityRefKey } from "@cubby/schemas/entity";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { ReportBlock } from "@cubby/schemas/entity-report";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ProductId } from "@cubby/schemas/identifiers";
import {
  isServiceProductFeature,
  productCategoryFeature,
} from "@cubby/schemas/product-category-fields";
import { productPricingOut } from "@cubby/schemas/product-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { emailRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.email.gen";
import { productRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.product.gen";
import { sourceTransactionRecordRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.sourceTransactionRecord.gen";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
import {
  loadEntityReportDomainHooks,
  loadEntityScaffold,
} from "~/server/entity-kernel/plugins";
import { resolvePublicEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { getConnectedRecords } from "~/server/generic/entity-links/repo/connected-records";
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
  if (sellers.length === 0) return [];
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
      totalCount: rows[0]?.sellerCount ?? 0,
      listLink: rows[0]
        ? { entity: "vendor", filters: { ids: rows[0].sellerCodes.join(",") } }
        : undefined,
      footer: rows[0]
        ? `Top ${rows.length} of ${rows[0].sellerCount} sellers by distinct acquisition Purchases`
        : undefined,
      empty: "No acquisition sellers recorded.",
    },
    ...(orders.length
      ? [
          {
            kind: "records" as const,
            title: "Latest purchase from each seller",
            rows: orders.map((order) => ({
              ...order,
              entity: "purchase",
              trailing: null,
            })),
            empty: "No purchases recorded.",
          },
        ]
      : []),
  ];
}

function connectedBlock(
  title: string,
  records: ConnectedRecordsOutput,
  source: { entityKind: "product"; entityId: string },
  viewKey: string,
): ReportBlock {
  return {
    kind: "records",
    title,
    connection: { source, viewKey },
    rows: records.items.map(({ target, paths }) => ({
      paths,
      entity: target.entityKind,
      id: target.entityId,
      title: target.label,
      trailing: null,
    })),
    totalCount: records.totalCount,
    footer: `${records.totalCount} total`,
    empty: "No records.",
  };
}

const PRODUCT_STOCK_FIELDS = ["onHandUnits", "categoryFeature"] as const;
const PRODUCT_PRICING_FIELDS = [
  "purchaseDate",
  "unitPriceLabel",
  "pricing",
  "categoryFeature",
] as const;

const productSummaryRowSchema = z.object({
  onHandUnits: z.number().nullable().optional(),
  categoryFeature: productCategoryFeature.nullable().optional(),
  purchaseDate: z.string().nullable().optional(),
  unitPriceLabel: z.string().nullish(),
  pricing: productPricingOut.optional(),
});
export type ProductSummaryRow = z.infer<typeof productSummaryRowSchema>;

/** One selected Product row for the summary slots a request names, read once. */
export async function readProductSummaryRow(
  db: Database,
  code: string,
  slots: readonly string[],
): Promise<ProductSummaryRow> {
  const fields = new Set<string>(["id"]);
  if (slots.includes("product.stock-summary"))
    for (const field of PRODUCT_STOCK_FIELDS) fields.add(field);
  if (slots.includes("product.pricing-summary"))
    for (const field of PRODUCT_PRICING_FIELDS) fields.add(field);
  const productScaffold = await loadEntityScaffold("product");
  const result = await productScaffold.read(db, {
    filters: { ids: [parseShortcodeFor("product", code)] },
    sorts: [],
    pagination: { pageIndex: 0, pageSize: 1 },
    readIntent: "page",
    projection: selectedListProjection(productRepositoryReadSchema, [
      ...fields,
    ]),
  });
  return productSummaryRowSchema.parse(result.data[0]);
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
  locations,
}: {
  code: string;
  onHandUnits: number | null;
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
          format: "count",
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
  row?: ProductSummaryRow,
): Promise<ReportBlock[]> {
  const productId = resolvedId ?? (await resolveOrThrow(db, "product", code));
  const product = z
    .object({
      onHandUnits: z.number().nullable(),
      categoryFeature: productCategoryFeature.nullable(),
    })
    .parse(
      row ?? (await readProductSummaryRow(db, code, ["product.stock-summary"])),
    );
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
    locations: await readStockedLocations(db, productId),
  });
}

export async function productContextSummary(
  db: Database,
  code: string,
  kind: "uses" | "evidence",
  resolvedId?: ProductId,
): Promise<ReportBlock[]> {
  if (!resolvedId) await resolveOrThrow(db, "product", code);
  const views =
    kind === "uses"
      ? [
          { key: "recipes", title: "Recipes" },
          { key: "relation:tasks", title: "Subject Tasks" },
          { key: "relation:components", title: "Kit components" },
          { key: "relation:containing-kits", title: "Containing kits" },
        ]
      : [
          { key: "source-documents", title: "Purchase documents" },
          { key: "source-emails", title: "Related Emails" },
        ];
  const records = await Promise.all(
    views.map(async (view) => ({
      view,
      records: await getConnectedRecords(db, {
        source: { entityKind: "product", entityId: code },
        viewKey: view.key,
        limit: 3,
      }),
    })),
  );
  const blocks = records
    .filter(({ records }) => records.totalCount > 0)
    .map(({ view, records }) =>
      connectedBlock(
        view.title,
        records,
        { entityKind: "product", entityId: code },
        view.key,
      ),
    );
  if (blocks.length && kind === "evidence")
    blocks.push({
      kind: "note",
      text: "Related evidence does not verify every field.",
    });
  return blocks;
}

/**
 * Derived relations use their canonical scoped list readers, without inventing graph paths.
 * The owning domain names the Email list filter key and the Mail coverage query key that
 * scope to its record.
 */
export async function emailSummary(
  db: Database,
  code: string,
  scope: { entity: ShortcodeEntity; filter: string; coverageParam: string },
): Promise<ReportBlock[]> {
  const [, emailScaffold] = await Promise.all([
    resolveOrThrow(db, scope.entity, code),
    loadEntityScaffold("email"),
  ]);
  const result = await emailScaffold.read(db, {
    filters: { [scope.filter]: [parseShortcodeFor(scope.entity, code)] },
    sorts: [{ orderBy: "receivedAt", direction: "desc" }],
    pagination: { pageIndex: 0, pageSize: 3 },
    projection: selectedListProjection(emailRepositoryReadSchema, [
      "id",
      "subject",
      "receivedAt",
    ]),
  });
  const rows = z
    .array(emailOut.pick({ id: true, subject: true, receivedAt: true }))
    .parse(result.data);
  return [
    {
      kind: "records",
      rows: rows.map((row) => ({
        entity: "email",
        id: row.id,
        title: row.subject ?? "Email without a subject",
        trailing: null,
        at: row.receivedAt?.toISOString(),
      })),
      totalCount: result.count,
      listLink: {
        entity: "email",
        filters: { [scope.filter]: code },
      },
      footer: `${result.count} total`,
      links: [
        {
          label: "Mail coverage",
          href: `/system/sources?${scope.coverageParam}=${encodeURIComponent(code)}`,
        },
      ],
      empty: "No related Emails.",
    },
  ];
}

export async function transactionSourcesSummary(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const [, sourceTransactionRecordScaffold] = await Promise.all([
    resolveOrThrow(db, "financialTransaction", code),
    loadEntityScaffold("sourceTransactionRecord"),
  ]);
  const result = await sourceTransactionRecordScaffold.read(db, {
    filters: {
      transactionId: [parseShortcodeFor("financialTransaction", code)],
    },
    sorts: [],
    pagination: { pageIndex: 0, pageSize: 3 },
    projection: selectedListProjection(
      sourceTransactionRecordRepositoryReadSchema,
      ["id", "displayName", "source", "statementDate"],
    ),
  });
  const rows = z
    .array(
      z.object({
        id: z.string(),
        displayName: z.string(),
        source: z.string(),
        statementDate: z.string().nullable(),
      }),
    )
    .parse(result.data);
  return [
    {
      kind: "records",
      rows: rows.map((row) => ({
        entity: "sourceTransactionRecord",
        id: row.id,
        title: row.displayName,
        trailing: row.statementDate,
        lines: [{ text: row.source }],
      })),
      totalCount: result.count,
      listLink: {
        entity: "sourceTransactionRecord",
        filters: { transactionId: code },
      },
      footer: `${result.count} total`,
      empty: "No source observations.",
    },
  ];
}

export async function productPricingSummary(
  db: Database,
  code: string,
  resolvedId?: ProductId,
  selected?: ProductSummaryRow,
): Promise<ReportBlock[]> {
  const productId = resolvedId ?? (await resolveOrThrow(db, "product", code));
  // Exact ids are canonical shortcodes; Product declares no static list scope. Saved-view
  // defaults are UI filters and are not applied to this explicit repository request.
  const row = z
    .object({
      purchaseDate: z.string().nullable(),
      unitPriceLabel: z.string().nullish(),
      pricing: productPricingOut,
      categoryFeature: productCategoryFeature.nullable(),
    })
    .parse(
      selected ??
        (await readProductSummaryRow(db, code, ["product.pricing-summary"])),
    );
  if (isServiceProductFeature(row.categoryFeature)) {
    return serviceChargesSummary(db, productId, code);
  }
  return [
    {
      kind: "records",
      empty: "",
      rows: [
        {
          entity: null,
          id: null,
          title: "Latest actual purchase",
          time: row.purchaseDate
            ? { kind: "date", value: row.purchaseDate }
            : undefined,
          trailing: row.unitPriceLabel ?? "Unit price unknown",
          lines: [
            {
              text: row.purchaseDate
                ? "Current unit price; may differ from the last receipt."
                : "Purchase date not recorded.",
            },
          ],
        },
      ],
    },
    {
      kind: "note",
      text: `Price source: ${row.pricing.source}. ${row.pricing.knownExpenseCount} priced Expenses; ${row.pricing.unknownExpenseCount} unpriced.`,
    },
    ...(row.pricing.partial
      ? [
          {
            kind: "note" as const,
            text: "Price coverage is incomplete.",
            tone: "warning" as const,
          },
        ]
      : []),
  ];
}

/** Expense lines are bills/credits, never settlement transactions or acquired units. */
async function serviceChargesSummary(
  db: Database,
  productId: ProductId,
  code: string,
): Promise<ReportBlock[]> {
  const [totalsResult, historyResult, latestResult] = await Promise.all([
    unwrapDb(db).execute(
      sql`
      SELECT count(*) FILTER (WHERE e."costMinor" > 0)::int AS charges,
        count(*) FILTER (WHERE e."costMinor" < 0)::int AS credits,
        count(*) FILTER (WHERE e."costMinor" IS NULL)::int AS unpriced,
        count(*) FILTER (WHERE e."date" IS NULL)::int AS undated,
        count(*)::int AS count,
        (sum(e."costMinor") / 100.0)::double precision AS spent
        , (avg(e."costMinor") FILTER (WHERE e."costMinor" > 0) / 100)::double precision AS average
      FROM "Expense" e
      WHERE e."productId" = ${productId} AND ${notDeleted("e")} AND ${sql.raw(actualExpenseSql("e"))}
    `,
      "objects",
    ),
    unwrapDb(db).execute(
      sql`
      SELECT e."shortcode" AS id, e."date"::text AS date, (e."costMinor"::float8 / 100) AS cost
      FROM "Expense" e
      WHERE e."productId" = ${productId} AND ${notDeleted("e")} AND ${sql.raw(actualExpenseSql("e"))}
      ORDER BY e."date" DESC NULLS LAST, e."id" DESC
      LIMIT 12
    `,
      "objects",
    ),
    unwrapDb(db).execute(
      sql`
      SELECT e."shortcode" AS id, e."date"::text AS date, (e."costMinor"::float8 / 100) AS cost
      FROM "Expense" e
      WHERE e."productId" = ${productId} AND ${notDeleted("e")} AND ${sql.raw(actualExpenseSql("e"))}
        AND e."date" IS NOT NULL AND e."costMinor" > 0
      ORDER BY e."date" DESC, e."id" DESC
      LIMIT 1
    `,
      "objects",
    ),
  ]);
  const totals = z
    .object({
      charges: z.number(),
      credits: z.number(),
      unpriced: z.number(),
      undated: z.number(),
      count: z.number(),
      spent: z.number().nullable(),
      average: z.number().nullable(),
    })
    .parse(totalsResult[0]);
  const expenseRow = z.object({
    id: z.string(),
    date: z.string().nullable(),
    cost: z.number().nullable(),
  });
  const history = z.array(expenseRow).parse(historyResult);
  const latest = z.array(expenseRow).parse(latestResult)[0];
  return [
    {
      kind: "stats",
      figures: [
        {
          label: "Charges",
          value: totals.charges,
          format: "count",
          icon: "expense",
        },
        {
          label: "Credits",
          value: totals.credits,
          format: "count",
          icon: "refund",
        },
        {
          label: "Average charge",
          value: totals.average,
          format: "money",
          icon: "breakdown",
        },
        {
          label: "Total spent",
          icon: "money",
          value: totals.count === 0 ? 0 : totals.spent,
          format: "money",
        },
      ],
    },
    {
      kind: "records",
      rows: latest
        ? [
            {
              entity: "expense",
              id: latest.id,
              title: "Latest dated charge",
              time: latest.date
                ? { kind: "date", value: latest.date }
                : undefined,
              trailing:
                latest.cost === null
                  ? "Amount unknown"
                  : formatCurrency(latest.cost),
            },
          ]
        : [],
      empty: "No dated positive charge recorded.",
    },
    {
      kind: "records",
      title: "Spending history",
      rows: history.map((expense) => ({
        entity: "expense",
        id: expense.id,
        title:
          expense.cost === null
            ? "Unpriced Expense"
            : expense.cost < 0
              ? "Credit"
              : expense.cost > 0
                ? "Charge"
                : "Zero-cost Expense",
        time: expense.date ? { kind: "date", value: expense.date } : undefined,
        trailing:
          expense.cost === null
            ? "Amount unknown"
            : formatCurrency(expense.cost),
        lines: expense.date ? [] : [{ text: "Date not recorded" }],
      })),
      totalCount: totals.count,
      listLink: { entity: "expense", filters: { productId: code } },
      footer:
        totals.count > 12
          ? `Showing 12 of ${totals.count} Expenses, dated entries first`
          : undefined,
      empty: "No actual Expenses recorded.",
    },
    {
      kind: "note",
      text: `Average charge uses positive actual Expense lines, excluding credits and unknown amounts. Charges may cover different periods, usage, or seats; this is not a monthly rate. Unit price is unavailable because these charges have no comparable unit. Total spent includes credits. ${totals.unpriced} unpriced Expenses; ${totals.undated} without dates.`,
      ...(totals.unpriced > 0 ? { tone: "warning" as const } : {}),
    },
  ];
}
