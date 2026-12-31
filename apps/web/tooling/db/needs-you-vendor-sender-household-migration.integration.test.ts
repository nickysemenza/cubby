import { resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it } from "vite-plus/test";

import { withMigrationDatabase } from "../test/test-database-lease";
import { migrateDatabase } from "./db-migrate";

const PREDECESSOR = "20261231004252_health_r2_archive_and_drop_search_vector";
const MIGRATION = "20261231011926_needs_you_vendor_sender_household";
const migrationsFolder = resolve(import.meta.dirname, "../../drizzle");

it("clears the member from open vendor sender questions only, once", async () => {
  const statements = readMigrationFiles({ migrationsFolder }).find(
    (migration) => migration.name === MIGRATION,
  )?.sql;
  if (!statements) throw new Error("Migration missing");
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, { migrationsFolder, through: PREDECESSOR });
    const member = crypto.randomUUID();
    for (const [key, kind, status, owner] of [
      ["open", "vendor_sender", "open", member],
      ["shared", "vendor_sender", "open", null],
      ["answered", "vendor_sender", "answered", member],
      ["other-kind", "ambiguous_purchaser", "open", member],
    ])
      await client.query(
        `INSERT INTO "NeedsYouQuestion"
           ("dedupeKey", kind, status, "clusterKey", prompt, "primaryEntity",
            "primaryEntityId", "primaryShortcode", "memberPartyId", actions)
         VALUES ($1, $2, $3, 'synthetic', 'Synthetic question?', 'email',
            gen_random_uuid(), 'EML-TST2', $4, '[]'::jsonb)`,
        [key, kind, status, owner],
      );
    const read = async () =>
      (
        await client.query<Record<string, unknown>>(
          `SELECT * FROM "NeedsYouQuestion" ORDER BY "dedupeKey"`,
        )
      ).rows;
    const before = await read();

    await migrateDatabase(db, { migrationsFolder, through: MIGRATION });
    const after = await read();
    expect(after).toEqual(
      before.map((row) =>
        row.dedupeKey === "open" ? { ...row, memberPartyId: null } : row,
      ),
    );

    for (const statement of statements) await client.query(statement);
    expect(await read()).toEqual(after);
  });
});
