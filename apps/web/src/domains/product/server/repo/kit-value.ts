import type { ReportBlock } from "@cubby/schemas/entity-report";
import type { ProductId } from "@cubby/schemas/identifiers";
import { round2 } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql } from "drizzle-orm";
import { sumBy } from "es-toolkit";
import { z } from "zod";

import {
  kitSharesText,
  projectionRows,
} from "~/domains/product/server/repo/kit-projection";
import { loadExactEffectivePrices } from "~/domains/product/server/repo/pricing";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";

const kitPart = z.object({
  id: z.string(),
  name: z.string(),
  quantity: z.number(),
  share: z.number().nullable(),
  unitPrice: z.number().nullable(),
  seenOn: z.string().nullable(),
  estimated: z.boolean().nullable(),
  seller: z.string().nullable(),
});
type KitPart = z.infer<typeof kitPart>;

const sourceText = (part: KitPart) =>
  part.unitPrice === null
    ? "No price recorded"
    : [part.estimated ? "Estimate" : part.seller, part.seenOn]
        .filter(Boolean)
        .join(" · ");

/** What a kit's parts cost bought separately, and how its cost is split across them. */
export async function kitValueReport(
  db: Database,
  kitId: ProductId,
): Promise<ReportBlock[]> {
  const parts = projectionRows(
    await unwrapDb(db).execute(sql`
      SELECT p.shortcode AS id, p.name, ks."quantity"::float8 AS quantity,
             ks."share"::float8 AS share, ks."unitPrice"::float8 AS "unitPrice",
             seen."seenOn"::text AS "seenOn", seen."estimated", v.name AS seller
        FROM "Product" kit
       CROSS JOIN LATERAL (${sql.raw(kitSharesText('kit."id"'))}) ks
        JOIN "Product" p ON p.id = ks."componentId"
        LEFT JOIN "Price" seen ON seen.id = ks."priceId"
        LEFT JOIN "Vendor" v ON v.id = seen."vendorId" AND ${notDeleted("v")}
       WHERE kit.id = ${kitId} AND ks."live"
       ORDER BY ks."share" DESC, p.name, p.id`),
    kitPart,
  );
  if (parts.length === 0) return [];
  const paid =
    (await loadExactEffectivePrices(db, [{ id: kitId, price: null }])).get(
      kitId,
    ) ?? null;

  const unpriced = parts.filter((part) => part.unitPrice === null).length;
  const estimates = parts.filter((part) => part.estimated).length;
  const separately =
    unpriced > 0
      ? null
      : round2(sumBy(parts, (part) => part.quantity * (part.unitPrice ?? 0)));
  const saved =
    paid === null || separately === null ? null : round2(separately - paid);
  const money = (value: number | null) =>
    value === null ? "—" : formatCurrency(value);

  return [
    {
      kind: "stats",
      figures: [
        { label: "Kit cost", value: paid, format: "money" },
        { label: "Bought separately", value: separately, format: "money" },
        {
          label: saved !== null && saved < 0 ? "Paid extra" : "Saved",
          value: saved === null ? null : Math.abs(saved),
          format: "money",
          ...(saved !== null &&
            saved !== 0 && {
              tone: saved > 0 ? ("positive" as const) : ("warning" as const),
            }),
        },
      ],
    },
    {
      kind: "table",
      columns: ["Part", "Count", "Separately", "In the kit", "Price from"],
      rows: parts.map((part) => ({
        id: part.id,
        ref: { entity: "product", id: part.id },
        cells: [
          part.name,
          String(part.quantity),
          money(
            part.unitPrice === null ? null : part.unitPrice * part.quantity,
          ),
          money(
            paid === null || part.share === null ? null : paid * part.share,
          ),
          sourceText(part),
        ],
      })),
    },
    {
      kind: "note",
      text:
        unpriced > 0
          ? `${countLabel(unpriced, "part")} without a price, so the kit's cost is split by count.`
          : `The kit's cost is split in proportion to these prices${
              estimates > 0
                ? `, ${countLabel(estimates, "estimate")} among them`
                : ""
            }.`,
    },
  ];
}
