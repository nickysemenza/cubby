import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { statementMerchantKeySql } from "./merchant-key";

describe("statementMerchantKeySql", () => {
  it("emits the exact FinancialTransaction_merchant_key_idx expression", () => {
    const rendered = new PgDialect().sqlToQuery(
      statementMerchantKeySql(sql`ft.merchant`),
    ).sql;
    expect(rendered).toBe(
      "btrim(regexp_replace(lower(ft.merchant), '\\s+', ' ', 'g'))",
    );
  });
});
