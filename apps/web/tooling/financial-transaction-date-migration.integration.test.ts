import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("preserves independently recorded dates and accepts a transaction-only posted date", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, { through: "20261201083902_brown_solo" });
    const register = async (
      kind: "financialAccount" | "financialTransaction",
      shortcode: string,
    ) =>
      (
        await client.query<{ id: string }>(
          'INSERT INTO "Entity" (id,kind,shortcode) VALUES (gen_random_uuid(),$1,$2) RETURNING id',
          [kind, shortcode],
        )
      ).rows[0]!.id;
    const account = await register("financialAccount", "FAC-SYDATE");
    await client.query(
      `INSERT INTO "FinancialAccount" (id,shortcode,name,identity)
       VALUES ($1,'FAC-SYDATE','Synthetic card','{"kind":"cash"}')`,
      [account],
    );
    const insert = async (
      shortcode: string,
      transactionDate: string | null,
      postedDate: string | null,
    ) =>
      client.query(
        `INSERT INTO "FinancialTransaction" (id,shortcode,"accountId",kind,status,"amountMinor","transactionDate","postedDate")
        VALUES ($1,$2,$3,'purchase','posted',1250,$4,$5)`,
        [
          await register("financialTransaction", shortcode),
          shortcode,
          account,
          transactionDate,
          postedDate,
        ],
      );
    await insert("FTX-SYDATED", "2026-01-01", "2026-01-03");
    const retained = () =>
      client.query(
        `SELECT * FROM "FinancialTransaction" WHERE shortcode='FTX-SYDATED'`,
      );
    const before = await retained();
    const emailDecisionCheck = () =>
      client.query<{ definition: string }>(
        `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
         WHERE conrelid = '"EmailPurchaseDecision"'::regclass
           AND conname = 'EmailPurchaseDecision_decision_check'`,
      );
    const emailDecisionBefore = await emailDecisionCheck();
    expect(emailDecisionBefore.rows[0]?.definition).toContain("'distinct'");
    await expect(insert("FTX-SYOLD", "2026-01-04", null)).rejects.toMatchObject(
      {
        constraint: "FinancialTransaction_posted_date_check",
      },
    );

    await migrateDatabase(db, {
      through: "20261201111054_financial_transaction_either_date",
    });

    expect((await retained()).rows).toEqual(before.rows);
    expect((await emailDecisionCheck()).rows).toEqual(emailDecisionBefore.rows);
    await expect(insert("FTX-SYTX", "2026-01-04", null)).resolves.toMatchObject(
      { rowCount: 1 },
    );
    await expect(insert("FTX-SYNONE", null, null)).rejects.toMatchObject({
      constraint: "FinancialTransaction_posted_date_check",
    });
  });
});
