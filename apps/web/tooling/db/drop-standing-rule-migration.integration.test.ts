import { resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { withMigrationDatabase } from "../test/test-database-lease";
import { migrateDatabase } from "./db-migrate";

const PREDECESSOR = "20261230071715_drop_product_price";
const MIGRATION = "20261230162120_drop_standing_rule";

it("refuses to drop StandingRule while any live or soft-deleted row exists, and drops it once empty", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    const migrateThrough = (through: string) =>
      migrateDatabase(db, {
        migrationsFolder: resolve(import.meta.dirname, "../../drizzle"),
        through,
      });

    await migrateThrough(PREDECESSOR);

    // 1. A live row blocks the drop and rolls back cleanly.
    await client.query(`
      INSERT INTO "StandingRule" (id, shortcode, domain, label, match, outcome)
      VALUES (
        gen_random_uuid(),
        'RUL-SYN1',
        'finance',
        'Synthetic live row',
        '{"domain":"finance","field":"merchant","patternKind":"exact","pattern":"synthetic"}'::jsonb,
        '{"domain":"finance","kind":"purchase"}'::jsonb
      );
    `);

    await expect(migrateThrough(MIGRATION)).rejects.toMatchObject({
      cause: {
        message: "Refusing to drop StandingRule: 1 row(s) still present",
      },
    });
    expect(
      (
        await client.query(
          `SELECT name FROM drizzle.__drizzle_migrations WHERE name = $1`,
          [MIGRATION],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await client.query<{ regclass: string | null }>(
          `SELECT to_regclass('public."StandingRule"')::text AS regclass`,
        )
      ).rows[0]?.regclass,
    ).toBe('"StandingRule"');

    // 2. A soft-deleted row also blocks the drop because the table is not empty.
    await client.query(
      `UPDATE "StandingRule" SET "deletedAt" = now() WHERE shortcode = 'RUL-SYN1'`,
    );
    await expect(migrateThrough(MIGRATION)).rejects.toMatchObject({
      cause: {
        message: "Refusing to drop StandingRule: 1 row(s) still present",
      },
    });
    expect(
      (
        await client.query<{ regclass: string | null }>(
          `SELECT to_regclass('public."StandingRule"')::text AS regclass`,
        )
      ).rows[0]?.regclass,
    ).toBe('"StandingRule"');

    // 3. Once empty, the migration drops StandingRule and re-running is a no-op.
    await client.query(`DELETE FROM "StandingRule"`);
    await migrateThrough(MIGRATION);
    await migrateThrough(MIGRATION);

    expect(
      (
        await client.query<{ regclass: string | null }>(
          `SELECT to_regclass('public."StandingRule"')::text AS regclass`,
        )
      ).rows[0]?.regclass,
    ).toBeNull();
  });
});
