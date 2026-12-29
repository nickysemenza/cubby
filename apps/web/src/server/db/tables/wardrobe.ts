import type {
  LedgerPartyId,
  ProductId,
  UserId,
} from "@cubby/schemas/identifiers";
import {
  productFitVerdict,
  type ProductFitVerdict,
} from "@cubby/schemas/wardrobe";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  ledgerParty,
  product,
} from "~/server/generated/entity-table-definitions.gen";

import { user } from "../auth.schema";

const wardrobeHistoryColumns = () => ({
  id: uuid().primaryKey().defaultRandom(),
  authorUserId: text()
    .$type<UserId>()
    .notNull()
    .references(() => user.id),
  memberId: uuid()
    .$type<LedgerPartyId>()
    .notNull()
    .references(() => ledgerParty.id),
  productId: uuid()
    .$type<ProductId>()
    .notNull()
    .references(() => product.id),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp({ withTimezone: true }),
});

export const productFit = pgTable(
  "ProductFit",
  {
    ...wardrobeHistoryColumns(),
    verdict: text().$type<ProductFitVerdict>().notNull(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    revision: uuid().notNull().defaultRandom(),
  },
  (table) => [
    uniqueIndex("ProductFit_live_member_product_key")
      .on(table.memberId, table.productId)
      .where(sql`${table.deletedAt} IS NULL`),
    index("ProductFit_member_idx").on(table.memberId),
    index("ProductFit_product_idx").on(table.productId),
    index("ProductFit_author_idx").on(table.authorUserId),
    check(
      "ProductFit_verdict_check",
      sql`${table.verdict} IN (${sql.join(
        productFitVerdict.options.map((verdict) => sql.raw(`'${verdict}'`)),
        sql`, `,
      )})`,
    ),
  ],
);

export const productUse = pgTable(
  "ProductUse",
  {
    ...wardrobeHistoryColumns(),
    localDate: date({ mode: "string" }).notNull(),
  },
  (table) => [
    uniqueIndex("ProductUse_live_member_product_date_key")
      .on(table.memberId, table.productId, table.localDate)
      .where(sql`${table.deletedAt} IS NULL`),
    index("ProductUse_member_idx").on(table.memberId),
    index("ProductUse_product_idx").on(table.productId),
    index("ProductUse_author_idx").on(table.authorUserId),
  ],
);
