import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const predecessor = "20261206232135_kernel_answer_identity_and_index_alignment";
const receipts = "20261207001900_pass_effect_receipt";

it("moves pass effect receipts out of KeyRev and leaves key revisions alone", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, { through: predecessor });

    await client.query(`
      INSERT INTO "KeyRev" (key, rev) VALUES
        ('pass-effect:synthetic.pass:household:page-1', 1),
        ('pass-effect:synthetic.pass:household:page-2', 1),
        ('row:synthetic:00000000-0000-4000-8000-000000000001', 7)
    `);

    await migrateDatabase(db, { through: receipts });

    const { rows: moved } = await client.query<{ key: string }>(
      `SELECT key FROM "PassEffectReceipt" ORDER BY key`,
    );
    expect(moved.map((row) => row.key)).toEqual([
      "synthetic.pass:household:page-1",
      "synthetic.pass:household:page-2",
    ]);
    const { rows: remaining } = await client.query<{
      key: string;
      rev: number;
    }>(`SELECT key, rev::int AS rev FROM "KeyRev" ORDER BY key`);
    expect(remaining).toEqual([
      { key: "row:synthetic:00000000-0000-4000-8000-000000000001", rev: 7 },
    ]);
  });
});
