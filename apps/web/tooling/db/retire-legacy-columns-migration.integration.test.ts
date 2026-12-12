import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Client } from "pg";
import { expect, it } from "vite-plus/test";

import { MIGRATIONS_FOLDER, migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const baseline = "20261204095830_0000_baseline";
const retirement = "20261204095943_retire_legacy_columns";
const retiredHash = createHash("sha256")
  .update("synthetic retired SQL")
  .digest("hex");

async function withRetiredFixture(
  blockedBy: "confirmedValue" | "legacyJobs" | null,
  verify: (fixture: {
    client: Client;
    advance: () => Promise<void>;
    expectedReceipts: { name: string; hash: string }[];
  }) => Promise<void>,
) {
  const migrationsFolder = mkdtempSync(join(tmpdir(), "cubby-retire-columns-"));
  try {
    for (const name of [baseline, retirement]) {
      mkdirSync(join(migrationsFolder, name));
      copyFileSync(
        join(MIGRATIONS_FOLDER, name, "migration.sql"),
        join(migrationsFolder, name, "migration.sql"),
      );
    }
    const [first, second] = readMigrationFiles({ migrationsFolder });
    if (!first || !second)
      throw new Error("Expected the baseline and its first migration");
    writeFileSync(
      join(migrationsFolder, "baseline.json"),
      JSON.stringify({
        baselineHash: first.hash,
        retiredCount: 1,
        retiredDigest: createHash("sha256")
          .update(`1000:${retiredHash}\n`)
          .digest("hex"),
      }),
    );

    await withMigrationDatabase(async (client) => {
      const db = drizzle({ client, paramsInErrors: true });
      await migrateDatabase(db, { migrationsFolder, through: baseline });
      // Install a synthetic retired receipt over a real predecessor schema.
      // Baseline DDL would fail on its existing tables if replayed.
      await client.query(
        "UPDATE drizzle.__drizzle_migrations SET name = 'synthetic_retired', created_at = 1000, hash = $1",
        [retiredHash],
      );
      await client.query(
        `INSERT INTO "Suggestion"
        ("publicationKey", family, entity, subject, judgment, decisions, "financeReviewFingerprint", "confirmedValue")
      VALUES ('synthetic:retained-choice', 'transfer_pair', 'ledgerTransfer', '{}', '{}',
        '[{"choice":"synthetic"}]', '1234567890abcdef', $1::jsonb)`,
        [blockedBy === "confirmedValue" ? '"synthetic"' : null],
      );
      await client.query(
        `INSERT INTO "Pass" (name, key, cursor, "doneAt")
      VALUES ('synthetic.pass', 'default', '{"page":2,"legacyJobs":[{"page":1}]}',
        CASE WHEN $1::boolean THEN NULL ELSE now() END)`,
        [blockedBy === "legacyJobs"],
      );

      await verify({
        client,
        advance: () =>
          migrateDatabase(db, { migrationsFolder, through: retirement }),
        expectedReceipts: [
          { name: baseline, hash: first.hash },
          { name: retirement, hash: second.hash },
        ],
      });
    });
  } finally {
    rmSync(migrationsFolder, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function readState(client: Client) {
  const { rows: receipts } = await client.query(
    "SELECT id, name, created_at, hash FROM drizzle.__drizzle_migrations ORDER BY id",
  );
  const { rows: suggestions } = await client.query(
    'SELECT to_jsonb(s) AS row FROM "Suggestion" s',
  );
  const { rows: passes } = await client.query(
    `SELECT to_jsonb(p) AS row FROM "Pass" p WHERE name = 'synthetic.pass'`,
  );
  return { receipts, suggestions, passes };
}

it("adopts the retired ledger and applies the first migration", async () => {
  await withRetiredFixture(
    null,
    async ({ client, advance, expectedReceipts }) => {
      const before = await readState(client);
      await advance();
      const after = await readState(client);
      expect(after.receipts).toMatchObject(expectedReceipts);
      const { rows: expectedSuggestions } = await client.query(
        `SELECT (jsonb_array_elements($1::jsonb)->'row')
        - ARRAY['financeReviewFingerprint','confirmedValue'] AS row`,
        [JSON.stringify(before.suggestions)],
      );
      expect(after.suggestions).toEqual(expectedSuggestions);
      expect(after.passes).toEqual([
        { row: { ...before.passes[0]?.row, cursor: { page: 2 } } },
      ]);
      const { rows: functions } = await client.query(`
      SELECT oid::regprocedure::text AS signature
      FROM pg_proc WHERE proname = 'cubby_move_order_scope_keys'
    `);
      expect(functions).toEqual([
        { signature: "cubby_move_order_scope_keys(jsonb)" },
      ]);
    },
  );
});

it.each([
  {
    blockedBy: "confirmedValue",
    refusal:
      "Cannot drop Suggestion.confirmedValue while confirmed values remain",
  },
  {
    blockedBy: "legacyJobs",
    refusal: "Cannot strip Pass.cursor.legacyJobs from non-terminal passes",
  },
] as const)(
  "keeps the old ledger and schema when $blockedBy blocks retirement",
  async ({ blockedBy, refusal }) => {
    await withRetiredFixture(blockedBy, async ({ client, advance }) => {
      const before = await readState(client);
      await expect(advance()).rejects.toMatchObject({
        cause: { message: refusal },
      });
      expect(await readState(client)).toEqual(before);
    });
  },
);
