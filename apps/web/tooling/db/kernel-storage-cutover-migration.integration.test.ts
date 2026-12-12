import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const predecessor =
  "20261207031843_cooked_yield_derived_ingredients_and_staples";
const cutover = "20261207051749_kernel_storage_cutover";
const ENTRY = "00000000-0000-4000-8000-0000000000e1";

it("moves stored fact keys onto their rows and retires the dependency tables", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, { through: predecessor });

    await client.query(`
      INSERT INTO "ManualEntry" (id, entity, "userId", payload)
      VALUES ('${ENTRY}', 'purchase', 'synthetic-user', '{}'::jsonb);
      INSERT INTO "FactKey" (key, "factKind", "factId") VALUES
        ('row:ManualEntry:${ENTRY}', 'manualEntry', '${ENTRY}'),
        ('purchaseEvent:order:vendor:synthetic:SYN-1', 'manualEntry', '${ENTRY}');
      INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
        VALUES ('purchaseEvent', 'order:vendor:synthetic:SYN-1', 'row:ManualEntry:${ENTRY}');
      INSERT INTO "KeyRev" (key, rev) VALUES ('row:ManualEntry:${ENTRY}', 3);
    `);

    await migrateDatabase(db, { through: cutover });

    const { rows: entries } = await client.query<{ factKeys: string[] }>(
      `SELECT "factKeys" FROM "ManualEntry" WHERE id = $1`,
      [ENTRY],
    );
    expect(entries).toEqual([
      {
        factKeys: [
          "purchaseEvent:order:vendor:synthetic:SYN-1",
          `row:ManualEntry:${ENTRY}`,
        ],
      },
    ]);
    const { rows: retired } = await client.query<{ name: string | null }>(
      `SELECT to_regclass(name)::text AS name
       FROM unnest(ARRAY['public."FactKey"', 'public."KeyRev"', 'public."ScopeDep"']) AS name`,
    );
    expect(retired).toEqual([{ name: null }, { name: null }, { name: null }]);
    const { rows: columns } = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'SourceOrderObservation' AND column_name = 'factKeys'`,
    );
    expect(columns).toHaveLength(1);
  });
});
