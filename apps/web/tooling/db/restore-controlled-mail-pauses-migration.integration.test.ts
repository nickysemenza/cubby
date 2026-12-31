import { resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { expect, it } from "vite-plus/test";

import { withMigrationDatabase } from "../test/test-database-lease";
import { migrateDatabase } from "./db-migrate";

const PREDECESSOR = "20261230221504_needs_you_vendor_sender";
const MIGRATION = "20261230224750_restore_controlled_mail_pauses";
const SETTINGS_ID = "00000000-0000-4000-8000-000000000078";
const migrationsFolder = resolve(import.meta.dirname, "../../drizzle");

const kept = {
  historyEnabledAt: "2026-12-01T00:00:00.000Z",
  householdReceiptLookupConnections: ["synthetic-connection"],
};

it("gives paused mailboxes back their automatic imports, once, and keeps every other setting", async () => {
  const statements = readMigrationFiles({ migrationsFolder }).find(
    (migration) => migration.name === MIGRATION,
  )?.sql;
  if (!statements) throw new Error("Migration missing");
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, { migrationsFolder, through: PREDECESSOR });
    const save = (metadata: object) =>
      client.query(
        `INSERT INTO "AppSettings" (id, metadata) VALUES ($1, $2::jsonb)
         ON CONFLICT (id) DO UPDATE SET metadata = excluded.metadata`,
        [SETTINGS_ID, JSON.stringify(metadata)],
      );
    const read = async () =>
      (
        await client.query<{ metadata: unknown; updatedAt: Date }>(
          `SELECT metadata, "updatedAt" FROM "AppSettings" WHERE id = $1`,
          [SETTINGS_ID],
        )
      ).rows[0];
    const apply = async () => {
      for (const statement of statements) await client.query(statement);
    };

    // No settings row yet: nothing to restore, nothing created.
    await apply();
    expect(await read()).toBeUndefined();

    // Mixed pauses, one already enabled again and one the member had off.
    await save({
      ...kept,
      enabledMailboxes: ["d-mailbox", "b-mailbox"],
      controlledPauses: [
        { mailboxId: "c-mailbox", enabledBefore: true },
        { mailboxId: "b-mailbox", enabledBefore: true },
        { mailboxId: "off-mailbox", enabledBefore: false },
      ],
    });
    await migrateDatabase(db, { migrationsFolder, through: MIGRATION });
    const restored = await read();
    expect(restored?.metadata).toEqual({
      ...kept,
      enabledMailboxes: ["b-mailbox", "c-mailbox", "d-mailbox"],
    });
    await apply();
    expect(await read()).toEqual(restored);

    for (const [stored, enabledMailboxes] of [
      [{ enabledMailboxes: ["a"], controlledPauses: [] }, ["a"]],
      [{ controlledPauses: [{ mailboxId: "a", enabledBefore: true }] }, ["a"]],
      // Switching a paused mailbox off recorded this, so it stays off.
      [
        {
          enabledMailboxes: [],
          controlledPauses: [{ mailboxId: "a", enabledBefore: false }],
        },
        [],
      ],
    ] as const) {
      await save({ ...kept, ...stored });
      await apply();
      expect((await read())?.metadata).toEqual({ ...kept, enabledMailboxes });
    }

    // Without the key the row is left exactly as the member saved it.
    await save({ ...kept, enabledMailboxes: ["z", "a"] });
    await apply();
    expect((await read())?.metadata).toEqual({
      ...kept,
      enabledMailboxes: ["z", "a"],
    });
  });
});
