import { colorSource, type ColorSource } from "@cubby/schemas/color";
import type { VendorId } from "@cubby/schemas/identifiers";
import {
  productColorFamily,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  baseTimestamps,
  pkUuid,
  softDeletedAt,
} from "~/server/db/schema-primitives";
import { vendor } from "~/server/generated/entity-table-definitions.gen";

import { sqlEnumList } from "../sql-enum";

/**
 * One color name (`CLR-…`): a brand's own color, or the word all brands share
 * when `brandId` is null. Products resolve through it at read time, so a
 * correction here never rewrites a product.
 */
export const color = pgTable(
  "Color",
  {
    id: pkUuid(),
    shortcode: text("shortcode").notNull(),
    brandId: uuid("brandId")
      .$type<VendorId>()
      .references(() => vendor.id, { name: "Color_brandId_Vendor_id_fk" }),
    name: text("name").notNull(),
    /** `colorNameKey(name)`: how product color text finds this row. */
    nameKey: text("nameKey").notNull(),
    family: text("family").$type<ProductColorFamily>().notNull(),
    secondaryFamily: text("secondaryFamily").$type<ProductColorFamily>(),
    hex: text("hex"),
    secondaryHex: text("secondaryHex"),
    source: text("source").$type<ColorSource>().notNull(),
    ...baseTimestamps(),
    ...softDeletedAt(),
  },
  (table) => [
    uniqueIndex("Color_shortcode_uidx").on(table.shortcode),
    uniqueIndex("Color_live_brand_name_uidx")
      .on(table.brandId, table.nameKey)
      .where(sql`${table.deletedAt} IS NULL AND ${table.brandId} IS NOT NULL`),
    uniqueIndex("Color_live_word_uidx")
      .on(table.nameKey)
      .where(sql`${table.deletedAt} IS NULL AND ${table.brandId} IS NULL`),
    index("Color_brandId_idx").on(table.brandId),
    check("Color_nameKey_check", sql`${table.nameKey} <> ''`),
    check(
      "Color_family_check",
      sql`${table.family} IN (${sqlEnumList(productColorFamily)})`,
    ),
    check(
      "Color_secondaryFamily_check",
      sql`${table.secondaryFamily} IS NULL OR ${table.secondaryFamily} IN (${sqlEnumList(productColorFamily)})`,
    ),
    check(
      "Color_source_check",
      sql`${table.source} IN (${sqlEnumList(colorSource)})`,
    ),
    check(
      "Color_hex_check",
      sql`(${table.hex} IS NULL OR ${table.hex} ~ '^#[0-9A-F]{6}$') AND (${table.secondaryHex} IS NULL OR (${table.hex} IS NOT NULL AND ${table.secondaryHex} ~ '^#[0-9A-F]{6}$'))`,
    ),
  ],
);

export type ColorRow = typeof color.$inferSelect;
