import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

import { withMigrationDatabase } from "./test-database-lease";

it("retires open cohort execution while preserving receipts and member work", async () => {
  await withMigrationDatabase(async (client) => {
    await client.query(`
      CREATE TABLE "Run" (
        id int PRIMARY KEY, purpose text, status text, "endedAt" timestamp,
        "updatedAt" timestamp, "failureCode" text
      );
      CREATE TABLE "Pass" (
        id int PRIMARY KEY, name text, "runId" int, "doneAt" timestamp,
        "cancelledAt" timestamp, "claimToken" text, "claimDeadline" timestamp,
        "claimPartition" text, "updatedAt" timestamp
      );
      CREATE TABLE "RunOperation" (id int PRIMARY KEY, "runId" int, result jsonb);
      INSERT INTO "Run" (id, purpose, status, "endedAt") VALUES
        (1, 'agent_work', 'running', NULL),
        (2, 'agent_work', 'needs_review', '2030-01-01'),
        (3, 'mail_discovery', 'paused', NULL),
        (4, 'member_session', 'running', NULL);
      INSERT INTO "Pass" (id, name, "runId", "claimToken", "claimPartition") VALUES
        (1, 'agent-work.admission', NULL, 'claimed', 'synthetic'),
        (2, 'run.execute', 1, 'claimed', 'synthetic'),
        (3, 'run.execute', 3, NULL, NULL),
        (4, 'purchase.recorded-order-history', NULL, NULL, NULL);
      INSERT INTO "RunOperation" VALUES
        (1, 1, '{"wait":"synthetic evidence"}'),
        (2, 2, '{"outcome":"synthetic receipt"}'),
        (3, 4, '{"assignment":"synthetic assignment"}');
    `);
    const receipts = () =>
      client.query('SELECT * FROM "RunOperation" ORDER BY id');
    const before = await receipts();
    const migration = await readFile(
      new URL(
        "../drizzle/20261204013000_retire_agent_work/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await client.query("BEGIN");
    await client.query(migration);
    await client.query("COMMIT");

    expect((await receipts()).rows).toEqual(before.rows);
    const runs = await client.query(
      'SELECT status, "failureCode" FROM "Run" ORDER BY id',
    );
    expect(runs.rows).toEqual([
      { status: "failed", failureCode: "work_retired" },
      { status: "needs_review", failureCode: null },
      { status: "paused", failureCode: null },
      { status: "running", failureCode: null },
    ]);
    const passes = await client.query(
      'SELECT "cancelledAt" IS NOT NULL AS cancelled, "claimToken" FROM "Pass" ORDER BY id',
    );
    expect(passes.rows).toEqual([
      { cancelled: true, claimToken: null },
      { cancelled: true, claimToken: null },
      { cancelled: false, claimToken: null },
      { cancelled: false, claimToken: null },
    ]);
  });
});
