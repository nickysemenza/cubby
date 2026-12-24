import type { PurchaseId, VendorAccountId } from "@cubby/schemas/identifiers";
import {
  utilityStreamSchema,
  type UtilityBillLine,
  type UtilityStream,
} from "@cubby/schemas/utility";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  date,
  doublePrecision,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { baseTimestamps, pkUuid } from "~/server/db/schema-primitives";
import {
  purchase,
  vendorAccount,
} from "~/server/generated/entity-table-definitions.gen";

import { sqlEnumList } from "../sql-enum";

/** One meter's use on one household day; a missing day is a gap, never zero. */
export const utilityDay = pgTable(
  "UtilityDay",
  {
    stream: text("stream").$type<UtilityStream>().notNull(),
    date: date("date", { mode: "string" }).notNull(),
    value: doublePrecision("value").notNull(),
    ...baseTimestamps(),
  },
  (table) => [
    primaryKey({ columns: [table.stream, table.date] }),
    check(
      "UtilityDay_stream_check",
      sql`${table.stream} IN (${sqlEnumList(utilityStreamSchema)})`,
    ),
    check("UtilityDay_value_check", sql`${table.value} >= 0`),
  ],
);

/** What a utility billed; the money itself stays on the Purchase's Expenses. */
export const utilityBill = pgTable(
  "UtilityBill",
  {
    id: pkUuid(),
    vendorAccountId: uuid("vendorAccountId")
      .$type<VendorAccountId>()
      .notNull()
      .references(() => vendorAccount.id, {
        name: "UtilityBill_vendorAccount_fk",
      }),
    statementDate: date("statementDate", { mode: "string" }).notNull(),
    dueDate: date("dueDate", { mode: "string" }),
    amountMinor: bigint("amountMinor", { mode: "bigint" }).notNull(),
    purchaseId: uuid("purchaseId")
      .$type<PurchaseId>()
      .references(() => purchase.id, { name: "UtilityBill_purchase_fk" }),
    lines: jsonb("lines").$type<UtilityBillLine[]>().notNull(),
    ...baseTimestamps(),
  },
  (table) => [
    uniqueIndex("UtilityBill_account_statement_uidx").on(
      table.vendorAccountId,
      table.statementDate,
    ),
    index("UtilityBill_purchase_idx").on(table.purchaseId),
  ],
);
