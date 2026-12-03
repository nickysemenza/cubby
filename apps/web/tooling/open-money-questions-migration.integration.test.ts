import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("admits both outstanding charge question shapes and preserves accepted and already queued work", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261203035837_vendor_order_identity",
    });
    await client.query(`
      INSERT INTO "Entity" (id, kind, shortcode)
      SELECT gen_random_uuid(), kind, code FROM (VALUES
        ('financialAccount','FAC-TEST2'), ('purchase','PUR-TEST2'), ('vendor','VEN-TEST2'),
        ('financialTransaction','FTX-TEST2'), ('financialTransaction','FTX-TEST3'),
        ('financialTransaction','FTX-TEST4'), ('financialTransaction','FTX-TEST5')
      ) fixture(kind, code);
      INSERT INTO "FinancialAccount" (id, shortcode, name, identity)
      SELECT id, shortcode, 'Synthetic account', '{"kind":"other"}'
      FROM "Entity" WHERE shortcode = 'FAC-TEST2';
      INSERT INTO "Entity" (id, kind, shortcode)
      SELECT gen_random_uuid(), 'financialTransaction', 'FTX-T' || lpad(i::text, 4, '0')
      FROM generate_series(1, 144) i;
      INSERT INTO "Vendor" (id, shortcode, name)
      SELECT id, shortcode, 'Synthetic vendor' FROM "Entity" WHERE shortcode = 'VEN-TEST2';
      INSERT INTO "Purchase" (id, shortcode, "vendorId", date)
      SELECT e.id, e.shortcode, v.id, '2026-06-09'
      FROM "Entity" e CROSS JOIN "Vendor" v WHERE e.shortcode = 'PUR-TEST2' AND v.shortcode = 'VEN-TEST2';
      INSERT INTO "FinancialTransaction" (id, shortcode, "accountId", kind, status, "amountMinor", "postedDate")
      SELECT e.id, e.shortcode, a.id, 'purchase', 'posted', 4100, '2026-06-09'
      FROM "Entity" e CROSS JOIN "FinancialAccount" a
      WHERE e.kind = 'financialTransaction' AND e.shortcode LIKE 'FTX-T%' AND a.shortcode = 'FAC-TEST2';
      INSERT INTO "FinancialTransactionAllocation" ("transactionId", "purchaseId", "amountMinor")
      SELECT c.id, p.id, c."amountMinor" FROM "FinancialTransaction" c CROSS JOIN "Purchase" p
      WHERE c.shortcode = 'FTX-TEST4' AND p.shortcode = 'PUR-TEST2';

      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "firstGap", gaps)
      SELECT 'purchaseEvent', t.id::text, 25, 'synthetic', 'needs_you', question.input,
        jsonb_build_array(jsonb_build_object(
          'actor', 'you', 'kind', 'decision', 'input', question.input,
          'actions', jsonb_build_array(jsonb_build_object('channel', 'identity', 'kind', 'same'))
        ))
      FROM "FinancialTransaction" t CROSS JOIN LATERAL (SELECT CASE WHEN t.shortcode = 'FTX-TEST3'
        THEN 'whether this charge and the candidate Purchase are the same or distinct'
        ELSE 'whether this charge matches one of 2 candidate Purchases' END AS input) question;
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "firstGap", gaps)
      SELECT 'purchaseEvent', 'payment:synthetic', 25, 'synthetic', 'needs_you',
        'which bank charge pays this order: the retained card digits are missing from the charge account',
        jsonb_build_array(jsonb_build_object(
          'actor', 'you', 'kind', 'decision',
          'input', 'which bank charge pays this order: the retained card digits are missing from the charge account',
          'actions', jsonb_build_array(
            jsonb_build_object('channel', 'identity', 'kind', 'same', 'field', 'financialTransaction:' || id::text),
            jsonb_build_object('channel', 'identity', 'kind', 'distinct', 'field', 'financialTransaction:' || id::text))
        ))
      FROM "FinancialTransaction" WHERE shortcode = 'FTX-TEST4';
      INSERT INTO "EvidenceBinding" ("factKind", "factId", basis, "eventKey", "scopeKind", "scopeKey")
      VALUES ('retainedPayment', 'synthetic-payment', 'proven', 'synthetic-charge', 'purchaseEvent', 'payment:synthetic');

      INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, attempts)
      SELECT 'purchaseEvent', id::text, 'money', 'existing synthetic work', 2
      FROM "FinancialTransaction" WHERE shortcode = 'FTX-TEST5';
    `);

    const states = () =>
      client
        .query(
          `SELECT * FROM "ScopeState" WHERE "scopeKey" <> 'payment:synthetic' ORDER BY "scopeKey"`,
        )
        .then(({ rows }) => rows);
    const allocations = () =>
      client
        .query('SELECT * FROM "FinancialTransactionAllocation"')
        .then(({ rows }) => rows);
    const accepted = await allocations();
    const [synthetic] = (
      await client.query<{ id: string }>(
        `SELECT id FROM "FinancialTransaction" WHERE shortcode = 'FTX-T0001'`,
      )
    ).rows;
    if (!synthetic) throw new Error("Missing synthetic migration scope");
    const hold = await client.query(
      `DELETE FROM "ScopeState" WHERE "scopeKey" = $1 RETURNING to_jsonb("ScopeState") AS state`,
      [synthetic.id],
    );
    await expect(
      migrateDatabase(db, {
        through: "20261203043921_reenqueue_open_money_questions",
      }),
    ).rejects.toMatchObject({
      cause: {
        code: "P0001",
        message: expect.stringMatching(
          /Expected 147 outstanding money scopes.*found 146/,
        ),
      },
    });
    await client.query(
      `INSERT INTO "ScopeState" SELECT * FROM jsonb_populate_record(NULL::"ScopeState", $1::jsonb)`,
      [hold.rows[0]!.state],
    );
    const before = await states();
    await migrateDatabase(db, {
      through: "20261203043921_reenqueue_open_money_questions",
    });
    expect(await states()).toEqual(before);
    expect(await allocations()).toEqual(accepted);
    expect(
      (
        await client.query(`
      SELECT s.stage, s.version, s.gaps->0->>'workClass' AS "workClass", s.gaps->0->'actions' @> '[{"channel":"identity","kind":"distinct"}]' AS actionable,
        s.gaps->0->'relatedSubjects' = jsonb_build_array('financialTransaction:' || t.id::text) AS visible
      FROM "ScopeState" s CROSS JOIN "FinancialTransaction" t
      WHERE s."scopeKey" = 'payment:synthetic' AND t.shortcode = 'FTX-TEST4'
    `)
      ).rows,
    ).toEqual([
      {
        stage: "waiting",
        version: 25,
        workClass: "agent_work",
        actionable: true,
        visible: true,
      },
    ]);

    expect(
      (
        await client.query(`
      SELECT t.shortcode, d.reason, d.attempts,
        d."claimToken" IS NOT NULL AND d."claimDeadline" = d."availableAt" AND d."availableAt" > now() AS delayed
      FROM "ScopeDirty" d JOIN "FinancialTransaction" t ON t.id::text = d."scopeKey"
      WHERE d."scopeKind" = 'purchaseEvent' AND t.shortcode LIKE 'FTX-TEST%' ORDER BY t.shortcode
    `)
      ).rows,
    ).toEqual([
      {
        shortcode: "FTX-TEST2",
        reason: "stored-answer-follow-up",
        attempts: 0,
        delayed: true,
      },
      {
        shortcode: "FTX-TEST3",
        reason: "stored-answer-follow-up",
        attempts: 0,
        delayed: true,
      },
      {
        shortcode: "FTX-TEST5",
        reason: "existing synthetic work",
        attempts: 2,
        delayed: false,
      },
    ]);
  });
});
