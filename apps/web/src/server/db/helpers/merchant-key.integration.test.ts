import merchantKeyVectors from "@cubby/schemas/golden-vectors/merchant-key.json";
import {
  compactStatementMerchantKey,
  statementMerchantKey,
} from "@cubby/schemas/statement-answers";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "./core";
import {
  compactStatementMerchantKeySql,
  statementMerchantKeySql,
} from "./merchant-key";

describe("merchant key SQL parity", () => {
  const ctx = withTestDb();

  it.each(merchantKeyVectors.vectors)(
    "matches TypeScript for $input",
    async ({ input, merchantKey, compactKey }) => {
      const { rows } = await getDb(ctx.db).execute<{
        merchantKey: string;
        compactKey: string;
      }>(
        sql`SELECT ${statementMerchantKeySql(sql`${input}::text`)} AS "merchantKey",
          ${compactStatementMerchantKeySql(sql`${input}::text`)} AS "compactKey"`,
      );
      expect({
        tsMerchantKey: statementMerchantKey(input),
        sqlMerchantKey: rows[0]?.merchantKey,
        tsCompactKey: compactStatementMerchantKey(input),
        sqlCompactKey: rows[0]?.compactKey,
      }).toEqual({
        tsMerchantKey: merchantKey,
        sqlMerchantKey: merchantKey,
        tsCompactKey: compactKey,
        sqlCompactKey: compactKey,
      });
    },
  );
});
