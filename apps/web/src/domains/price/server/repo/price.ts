import { amountFromColumns, amountToColumns } from "@cubby/schemas/codec";
import type { ActorContext } from "@cubby/schemas/context";
import type {
  PriceCreateInput,
  PriceUpdateData,
} from "@cubby/schemas/entity-contracts/price";
import { priceRawOut as rawPriceOut } from "@cubby/schemas/entity-contracts/price";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { PriceShortcode } from "@cubby/schemas/identifiers";
import { wholeCentToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";

import {
  priceRepositoryReadSchema,
  priceSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.price.gen";
import { formatCurrency } from "~/lib/number-format";
import type { Database, DrizzleTransaction } from "~/server/db";
import { calendarDaySql } from "~/server/db/computed/calendar-day";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer, related } from "~/server/db/helpers/related";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { price, product, vendor } from "~/server/db/schema";
import {
  asActor,
  createEntityCrud,
  defineRepository,
  writerResult,
} from "~/server/entity-kernel/repo/repository";
import { listScaffold } from "~/server/generic/list/repo/list";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const pricedVendor = related(vendor, (v) => eq(v.id, outer(price.vendorId)), {
  includeDeleted: true,
});
const priceTitleSql = sql<string>`CASE
  WHEN ${pricedVendor.value<string>((v) => v.name)} IS NOT NULL
    THEN ${pricedVendor.value<string>((v) => v.name)} || ' · ' || ${calendarDaySql(outer(price.seenOn))}
  ELSE ${calendarDaySql(outer(price.seenOn))}
END`;

/** "$2.50 / each": what one unit of the priced amount costs. */
export const unitPriceText = (
  dollars: number,
  row: Pick<typeof price.$inferSelect, "amountValue" | "amountUnit">,
) => `${formatCurrency(dollars / row.amountValue)} / ${row.amountUnit}`;

const priceScaffold = listScaffold("price", price, {
  readSchema: priceRepositoryReadSchema,
  read: {
    columns: { displayName: priceTitleSql },
    bindings: (bind) => {
      const names = bind.batch(async ({ db, rows }) => {
        const client = unwrapDb(db);
        const productIds = uniq(rows.map((row) => row.productId));
        const vendorIds = uniq(
          rows.flatMap((row) => (row.vendorId ? [row.vendorId] : [])),
        );
        const [products, vendors] = await Promise.all([
          productIds.length
            ? client
                .select({ id: product.id, name: product.name })
                .from(product)
                .where(
                  and(inArray(product.id, productIds), notDeleted(product)),
                )
            : [],
          vendorIds.length
            ? client
                .select({ id: vendor.id, name: vendor.name })
                .from(vendor)
                .where(and(inArray(vendor.id, vendorIds), notDeleted(vendor)))
            : [],
        ]);
        return {
          products: new Map(products.map((row) => [row.id, row.name])),
          vendors: new Map(vendors.map((row) => [row.id, row.name])),
        };
      });
      return [
        bind(rawPriceOut.pick({ amount: true }), (row) => ({
          amount: amountFromColumns(row),
        })),
        names.fields(
          rawPriceOut.pick({
            productName: true,
            vendorName: true,
            unitPrice: true,
          }),
          (row, { products, vendors }) => ({
            productName: products.get(row.productId) ?? null,
            vendorName: row.vendorId
              ? (vendors.get(row.vendorId) ?? null)
              : null,
            // Generic entity reads already decode storage money.
            unitPrice: unitPriceText(
              rawPriceOut.shape.price.parse(row.price),
              row,
            ),
          }),
        ),
      ];
    },
  },
});

/** Undefined leaves the reference alone; null clears it. */
const sellerId = async (
  tx: DrizzleTransaction,
  code: PriceUpdateData["vendorId"],
) => code && (await resolveOrThrow(tx, "vendor", code));

const priceCrud = createEntityCrud({
  table: price,
  entity: "price",
  scaffold: priceScaffold,
  output: rawPriceOut,
  toUpdate: (data: Partial<typeof price.$inferInsert>) =>
    buildPartialUpdateValues(data),
  // Price history records the two stored amount columns separately.
  auditUpdateFields: entityFieldModels.price.audit.flatMap<
    keyof typeof price.$inferSelect
  >((key) => (key === "amount" ? ["amountValue", "amountUnit"] : [key])),
});

const createPrice = priceCrud.createWriter(
  async (tx, { amount, ...data }: PriceCreateInput) => ({
    ...data,
    price: wholeCentToMinor(data.price),
    ...amountToColumns(amount),
    productId: await resolveOrThrow(tx, "product", data.productId),
    vendorId: await sellerId(tx, data.vendorId),
  }),
  writerResult,
);

const updatePrice = priceCrud.updateWriter(
  async (
    tx,
    code: PriceShortcode,
    { amount, price: dollars, ...data }: PriceUpdateData,
  ) => ({
    id: await resolveOrThrow(tx, "price", code),
    data: {
      ...data,
      ...(dollars !== undefined && { price: wholeCentToMinor(dollars) }),
      ...(amount && amountToColumns(amount)),
      productId:
        data.productId && (await resolveOrThrow(tx, "product", data.productId)),
      vendorId: await sellerId(tx, data.vendorId),
    },
  }),
  writerResult,
);

/** Save a price another write learned, such as a clipped page or a barcode match. */
export const recordPrice = (
  db: Database,
  input: PriceCreateInput,
  actor: ActorContext,
) => createPrice.read([], db, input, actor);

export const priceRepository = defineRepository("price", {
  schemas: priceSchemaBindings,
  scaffold: priceScaffold,
  create: asActor(createPrice.read),
  update: asActor(updatePrice.read),
});
