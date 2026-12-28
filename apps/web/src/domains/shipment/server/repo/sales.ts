import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import type {
  ShipmentSalesInput,
  ShipmentSalesOutput,
} from "@cubby/schemas/shipment-fields";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { sql } from "drizzle-orm";

import { recordPartySql } from "~/domains/ledger-party/server/repo/record-party";
import {
  classifyProductMovement,
  effectiveProductMovementDate,
} from "~/domains/product/server/repo/product-movement";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { type SaleStockMovement, saleMovementBasis } from "./sales-basis";
import {
  bookedSaleExpenseSql,
  hasBookedSaleReversalSql,
  salePrincipalLinesSql,
} from "./sales-evidence";

type Sale = ShipmentSalesOutput["sales"][number];
type BookedSale = Omit<Sale, "acquisitionLines" | "paidMinor" | "gainMinor"> & {
  ambiguousAdjustments: boolean;
};
type BookedMovement = Omit<SaleStockMovement, "date" | "matchingExit"> & {
  purchaseId: string | null;
  expenseDate: string | null;
  purchaseDate: string | null;
  costMinor: number | null;
  sale: boolean;
};
type LedgerRows = {
  members: ShipmentSalesOutput["members"];
  sales: BookedSale[];
  movements: BookedMovement[];
};

const disposition = purchaseLifecycleDisposition.enum;
const lineKind = expenseLineKindSchema.enum;
const pickupEvidence = "\\m(pick[ -]?up|picked[ -]up|local collection)\\M";

export async function readShipmentSales(
  db: Database,
  { seller }: ShipmentSalesInput,
): Promise<ShipmentSalesOutput> {
  const {
    rows: [booked],
  } = await repositoryQueries(db).execute<LedgerRows>(sql`
    WITH sale_items AS MATERIALIZED (${salePrincipalLinesSql()}),
    sales AS (
      SELECT s."purchaseId",
        min(e.date) AS first_item_date,
        sum(-e."costMinor") AS proceeds,
        jsonb_agg(jsonb_build_object(
          'expense', jsonb_build_object('id', e.shortcode, 'name', e.name),
          'quantity', -s.quantity
        ) ORDER BY e.name, e.shortcode) AS items,
        bool_or(concat_ws(' ', e.name, e.notes) ~* ${pickupEvidence}) AS pickup
      FROM sale_items s
      JOIN "Expense" e ON e.id = s.id
      GROUP BY s."purchaseId"
    ),
    members AS MATERIALIZED (
      SELECT shortcode, name FROM "LedgerParty" member
      WHERE member.kind = ${ledgerPartyKind.enum.member} AND ${notDeleted("member")}
    ),
    ledger AS (
      SELECT p.shortcode,
        coalesce(p.date, sales.first_item_date) AS date,
        jsonb_build_object(
          'purchase', jsonb_build_object('id', p.shortcode, 'name', coalesce(nullif(btrim(p."displayLabel"), ''), v.name)),
          'seller', CASE WHEN member.shortcode IS NOT NULL THEN
            jsonb_build_object('id', member.shortcode, 'name', member.name) END,
          'date', coalesce(p.date, sales.first_item_date),
          'items', sales.items,
          'soldForMinor', sales.proceeds,
          'feesMinor', coalesce(charges.fees, 0),
          'otherMinor', charges.total + sales.proceeds - coalesce(charges.fees, 0),
          'netMinor', -charges.total,
          'ambiguousAdjustments', coalesce(charges.ambiguous, false),
          'pickup', sales.pickup OR concat_ws(' ', p."displayLabel", p.notes) ~* ${pickupEvidence},
          'shipments', coalesce(parcels.refs, '[]'::jsonb)
        ) AS value
      FROM sales
      JOIN "Purchase" p ON p.id = sales."purchaseId"
      JOIN "Vendor" v ON v.id = p."vendorId"
      LEFT JOIN members member ON member.shortcode = ${recordPartySql("purchase", sql`p.id`)}
      CROSS JOIN LATERAL (
        SELECT sum(booked."costMinor") AS total,
          sum(booked."costMinor") FILTER (
            WHERE booked."lineKind" IN (${lineKind.fee}, ${lineKind.shipping})
          ) AS fees,
          bool_or(booked."costMinor" IS NULL OR (booked."costMinor" <> 0
            AND booked."lineKind" NOT IN (
              ${lineKind.fee}, ${lineKind.shipping}, ${lineKind.tax}, ${lineKind.discount}, ${lineKind.tip}
            )
            AND sale_items.id IS NULL)
          ) AS ambiguous
        FROM "Expense" booked
        LEFT JOIN sale_items ON sale_items.id = booked.id
        WHERE booked."purchaseId" = p.id AND ${bookedSaleExpenseSql("booked")}
      ) charges
      CROSS JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('id', parcel.shortcode, 'name', parcel.name)
          ORDER BY parcel."createdAt", parcel.shortcode) AS refs
        FROM "Shipment" parcel
        WHERE parcel."purchaseId" = p.id AND ${notDeleted("parcel")}
          AND parcel.purpose = ${shipmentPurpose.enum.outgoing}
      ) parcels
    ),
    movements AS (
      SELECT jsonb_build_object(
        'productId', movement."productId",
        'expense', jsonb_build_object('id', movement.shortcode, 'name', movement.name),
        'purchaseId', movement."purchaseId",
        'expenseDate', movement.date,
        'purchaseDate', order_record.date,
        'quantity', ${expensePackCount("movement")},
        'costMinor', movement."costMinor",
        'sale', sold_line.id IS NOT NULL,
        'acquisitionMinor', CASE
          WHEN ${expensePackCount("movement")} > 0 AND movement."costMinor" > 0
            AND order_record."lifecycleDisposition" = ${disposition.active}
            AND movement."lineBasis" = ${expenseLineBasisSchema.enum.item_line}
            AND movement."offsetsExpenseId" IS NULL
            AND NOT ${hasBookedSaleReversalSql(sql`movement.id`)} THEN movement."costMinor"
        END
      ) AS value
      FROM (SELECT DISTINCT "productId" FROM sale_items) sold
      JOIN "Product" product ON product.id = sold."productId" AND ${notDeleted("product")}
      JOIN "Expense" movement ON movement."productId" = sold."productId"
      LEFT JOIN "Purchase" order_record ON order_record.id = movement."purchaseId"
        AND ${notDeleted("order_record")}
      LEFT JOIN sale_items sold_line ON sold_line.id = movement.id
      WHERE ${bookedSaleExpenseSql("movement")} AND movement."lineKind" = ${lineKind.principal}
        AND (movement."purchaseId" IS NULL
          OR order_record."lifecycleDisposition" <> ${disposition.cancelled})
    )
    SELECT
      coalesce((SELECT jsonb_agg(jsonb_build_object('id', shortcode, 'name', name)
        ORDER BY lower(name), shortcode) FROM members), '[]'::jsonb) AS members,
      coalesce((SELECT jsonb_agg(value ORDER BY date DESC NULLS LAST, shortcode) FROM ledger), '[]'::jsonb) AS sales,
      coalesce((SELECT jsonb_agg(value) FROM movements), '[]'::jsonb) AS movements
  `);

  const { sales: orders, members, movements } = booked!;
  const basis = saleMovementBasis(
    movements.map((movement): SaleStockMovement => {
      const { kind, signedQuantity } = classifyProductMovement(
        movement.costMinor,
        movement.quantity,
      );
      return {
        productId: movement.productId,
        expense: movement.expense,
        date: effectiveProductMovementDate(
          movement.expenseDate,
          movement.purchaseDate,
        ),
        quantity: signedQuantity,
        acquisitionMinor: movement.acquisitionMinor,
        matchingExit:
          movement.purchaseId && (movement.sale || kind === "discarded")
            ? {
                purchaseId: movement.purchaseId,
                kind: movement.sale ? "sale" : "discard",
              }
            : undefined,
      };
    }),
  );
  const sales = orders
    .filter(
      (sale) =>
        seller === undefined || seller === (sale.seller?.id ?? "unknown"),
    )
    .map(({ ambiguousAdjustments, ...sale }): Sale => {
      const amount = sale.items.map(({ expense, quantity }) =>
        quantity === null ? undefined : basis.get(expense.id),
      );
      const priced = amount.every((item) => item !== undefined) ? amount : null;
      const paidMinor =
        priced?.reduce((total, item) => total + item.paidMinor, 0) ?? null;
      const acquisitionLines = [
        ...new Map(
          priced?.flatMap(({ lines }) =>
            lines.map((line) => [line.id, line] as const),
          ),
        ).values(),
      ];
      return {
        ...sale,
        acquisitionLines,
        paidMinor,
        gainMinor:
          paidMinor === null || ambiguousAdjustments
            ? null
            : sale.netMinor - paidMinor,
      };
    });

  const known = sales.filter((sale) => sale.gainMinor !== null);
  return {
    sales,
    members,
    summary: {
      count: sales.length,
      knownCount: known.length,
      netMinor: sales.reduce((total, sale) => total + sale.netMinor, 0),
      gainMinor:
        known.length > 0
          ? known.reduce((total, sale) => total + sale.gainMinor!, 0)
          : null,
    },
  };
}
