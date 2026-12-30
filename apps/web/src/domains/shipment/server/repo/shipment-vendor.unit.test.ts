import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import {
  shipmentSellerComputedSql,
  shipmentSellerIdSql,
} from "~/domains/shipment/server/repo/shipment-vendor";

const SOURCE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "shipment-vendor.ts",
);

describe("shipment-vendor data-driven attribution rules", () => {
  it("contains no hardcoded retailer, relay, or carrier identifiers", () => {
    const source = readFileSync(SOURCE_PATH, "utf8");
    expect(source).not.toMatch(
      /amazon|packagetrackr|fedex|46339|amzl|parcel:/i,
    );
  });

  it("compiles shipmentSellerComputedSql within bounded statement parameters", () => {
    const dialect = new PgDialect();
    const full = dialect.sqlToQuery(shipmentSellerComputedSql());
    expect(full.params).toHaveLength(0);
    expect(full.sql).not.toMatch(
      /amazon|packagetrackr|fedex|46339|amzl|parcel:/i,
    );

    const scoped = dialect.sqlToQuery(
      shipmentSellerComputedSql(["00000000-0000-0000-0000-000000000001"]),
    );
    expect(scoped.params).toHaveLength(1);

    const empty = dialect.sqlToQuery(shipmentSellerComputedSql([]));
    expect(empty.params).toHaveLength(0);
  });

  it("keeps shipmentSellerIdSql bounded with no household-wide jsonb_object_agg or DerivedDirtyTarget fallback", () => {
    const dialect = new PgDialect();
    const hotRead = dialect.sqlToQuery(shipmentSellerIdSql);
    expect(hotRead.params).toHaveLength(0);
    expect(hotRead.sql).not.toContain("jsonb_object_agg");
    expect(hotRead.sql).not.toContain("DerivedDirtyTarget");
    expect(hotRead.sql).toContain('"resolvedSellerVendorId"');
    expect(hotRead.sql).toContain('"Purchase"');
  });
});
