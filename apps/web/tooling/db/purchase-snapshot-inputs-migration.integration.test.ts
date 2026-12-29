import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { withMigrationDatabase } from "../test/test-database-lease";
import { migrateDatabase } from "./db-migrate";

const PREDECESSOR = "20261229195200_single_sender";
const MIGRATION = "20261229195300_purchase_snapshot_inputs";
const SWEEP = "sweep:purchase.readSnapshot";
const BROAD = "00000000-0000-0000-0000-000000000000";

it("renews the purchase sweep fence and captures former source owners on upgrade", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    const migrateThrough = (through: string) =>
      migrateDatabase(db, {
        migrationsFolder: resolve(import.meta.dirname, "../../drizzle"),
        through,
      });
    await migrateThrough(PREDECESSOR);

    await client.query(`
      SELECT set_config('cubby.derived_capture', 'off', true);
      INSERT INTO "Entity" (id, kind, shortcode) VALUES
        (gen_random_uuid(), 'vendor', 'VEN-SYN1'),
        (gen_random_uuid(), 'purchase', 'PUR-SYN1'),
        (gen_random_uuid(), 'expense', 'EXP-SYN1'),
        (gen_random_uuid(), 'expense', 'EXP-SYN2');
      INSERT INTO "Vendor" (id, shortcode, name)
        SELECT id, shortcode, 'Synthetic vendor' FROM "Entity" WHERE shortcode = 'VEN-SYN1';
      INSERT INTO "Purchase" (id, shortcode, "vendorId")
        SELECT e.id, e.shortcode, v.id FROM "Entity" e CROSS JOIN "Vendor" v
        WHERE e.shortcode = 'PUR-SYN1' AND v.shortcode = 'VEN-SYN1';
      INSERT INTO "Expense" (id, shortcode, "purchaseId", name, "costType")
        SELECT e.id, e.shortcode, p.id, 'Synthetic expense', 'materials'
        FROM "Entity" e CROSS JOIN "Purchase" p
        WHERE e.shortcode IN ('EXP-SYN1', 'EXP-SYN2') AND p.shortcode = 'PUR-SYN1';
      INSERT INTO "ExternalSource" (slug, label) VALUES ('synthetic', 'Synthetic');
      INSERT INTO "LedgerSourceClaim" (
        "expenseId", source, "sourceKey", "sourceKeyVersion", "normalizedEvidence",
        "targetAmountMinor", "reconciliationDecision"
      )
        SELECT id, 'synthetic', 'synthetic-charge', 1, '{"amount":1}', 100, 'amounts_match'
        FROM "Expense" WHERE shortcode = 'EXP-SYN1';
      INSERT INTO "Decision" (subject, channel, slot, field, kind, "actorKind")
        VALUES ('purchaseEvent:synthetic-original', 'assignment', 'vendorAccountId',
          'vendorAccountId', 'release', 'system');
      INSERT INTO "PurchaseReadSnapshot" (
        "purchaseId", "itemizationExpectation", "reconciliationStatus", "hasEmail"
      )
        SELECT id, 'unknown', 'unknown', true FROM "Purchase" WHERE shortcode = 'PUR-SYN1';
      INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, columns, previous, "dirtyAt")
        SELECT 'table:Purchase', id, 'update', ARRAY['date'], '{"date":["2026-01-01"]}', '2026-01-02'
        FROM "Purchase" WHERE shortcode = 'PUR-SYN1';
    `);
    const readPurchaseWork = async () =>
      (
        await client.query(
          `SELECT compute, "entityId", version, op, columns, previous, "dirtyAt"::text
           FROM "DerivedDirtyTarget"
           WHERE compute = 'table:Purchase' OR compute = $1 ORDER BY compute`,
          [SWEEP],
        )
      ).rows;
    // Simulate a sweep already leased against the predecessor version.
    await client.query(
      `INSERT INTO "DerivedDirtyTarget" (compute, "entityId", op, "dirtyAt")
       VALUES ($1, $2, 'sweep', '2026-01-02')
       ON CONFLICT (compute, "entityId") DO UPDATE SET "dirtyAt" = EXCLUDED."dirtyAt"`,
      [SWEEP, BROAD],
    );
    const [leasedSweep, narrowWrite] = await readPurchaseWork();

    await migrateThrough(MIGRATION);
    const [queuedSweep, retainedWrite] = await readPurchaseWork();
    expect(retainedWrite).toEqual(narrowWrite);
    expect(queuedSweep).toEqual({
      ...leasedSweep,
      version: queuedSweep.version,
    });
    expect(BigInt(queuedSweep.version)).toBeGreaterThan(
      BigInt(leasedSweep.version),
    );
    expect(
      (
        await client.query(
          `DELETE FROM "DerivedDirtyTarget" WHERE compute = $1 AND version <= $2`,
          [SWEEP, leasedSweep.version],
        )
      ).rowCount,
    ).toBe(0);
    await migrateThrough(MIGRATION);
    expect(await readPurchaseWork()).toEqual([queuedSweep, retainedWrite]);

    const oldExpense = await client.query<{ id: string }>(
      `SELECT id FROM "Expense" WHERE shortcode = 'EXP-SYN1'`,
    );
    expect(oldExpense.rows).toHaveLength(1);
    await client.query(`
      UPDATE "LedgerSourceClaim" SET "expenseId" = (
        SELECT id FROM "Expense" WHERE shortcode = 'EXP-SYN2'
      ), "normalizedEvidence" = '{"amount":1,"occurredOn":"2026-01-03"}'
      WHERE "sourceKey" = 'synthetic-charge';
      DELETE FROM "Decision" WHERE subject = 'purchaseEvent:synthetic-original';
    `);
    const recorded = await client.query(`
      SELECT compute, op, columns, previous FROM "DerivedDirtyTarget"
      WHERE compute IN ('table:Decision', 'table:LedgerSourceClaim') ORDER BY compute
    `);
    expect(recorded.rows).toEqual([
      {
        compute: "table:Decision",
        op: "delete",
        columns: null,
        previous: { subject: ["purchaseEvent:synthetic-original"] },
      },
      {
        compute: "table:LedgerSourceClaim",
        op: "update",
        columns: expect.arrayContaining(["expenseId", "normalizedEvidence"]),
        previous: { expenseId: [oldExpense.rows[0]?.id] },
      },
    ]);
  });
});
