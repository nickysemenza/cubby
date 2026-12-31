import merchantKeyVectors from "@cubby/schemas/golden-vectors/merchant-key.json";
import {
  compactStatementMerchantKey,
  statementMerchantKey,
} from "@cubby/schemas/statement-answers";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { statementMerchantKeySql } from "./merchant-key";

describe("statementMerchantKey golden vectors", () => {
  it.each(merchantKeyVectors.vectors)(
    "normalizes $input",
    ({ input, merchantKey, compactKey }) => {
      expect(statementMerchantKey(input)).toBe(merchantKey);
      expect(compactStatementMerchantKey(input)).toBe(compactKey);
    },
  );

  it("emits the exact FinancialTransaction_merchant_key_idx expression", () => {
    const rendered = new PgDialect().sqlToQuery(
      statementMerchantKeySql(sql`ft.merchant`),
    ).sql;
    expect(rendered).toBe(
      "btrim(regexp_replace(lower(ft.merchant), '\\s+', ' ', 'g'))",
    );
  });
});
