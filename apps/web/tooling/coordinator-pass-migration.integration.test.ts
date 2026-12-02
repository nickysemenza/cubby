import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("moves retained coordinator intent and Ask waiters to Run execution", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261202165317_retire_maintenance_mail_step",
    });
    await client.query(`
      INSERT INTO "Pass" (name,key,cursor,"claimToken","claimDeadline","claimPartition")
      VALUES ('purchase.dispatch','synthetic-coordinator','{"events":[{"eventId":"synthetic"}],"legacyJobs":["synthetic"]}',gen_random_uuid(),now()+interval '1 minute','household.agent-turns');
      WITH filed AS (
        INSERT INTO "Ask" ("inputHash",feature,producer,"promptVersion",input,state)
        VALUES ('synthetic-coordinator-ask','purchase.agent-turn','model','1','{}','sent') RETURNING id
      )
      INSERT INTO "AskScope" ("askId","scopeKind","scopeKey")
      SELECT id,'pass','purchase.dispatch:synthetic-coordinator' FROM filed;
    `);
    await migrateDatabase(db, {
      through: "20261202172541_consolidate_coordinator_run_pass",
    });
    expect(
      (
        await client.query(`SELECT name,cursor,"claimToken","claimDeadline","claimPartition",
        "availableAt" > now() + interval '9 minutes'
          AND "claimDeadline" > now() + interval '9 minutes' AS guarded
      FROM "Pass" WHERE key='synthetic-coordinator'`)
      ).rows,
    ).toEqual([
      {
        name: "run.execute",
        cursor: {
          coordinator: true,
          events: [{ eventId: "synthetic" }],
          legacyJobs: ["synthetic"],
        },
        claimToken: expect.any(String),
        claimDeadline: expect.anything(),
        claimPartition: "migration.coordinator-pass",
        guarded: true,
      },
    ]);
    expect(
      (
        await client.query(`SELECT s."scopeKey",a.state FROM "AskScope" s
      JOIN "Ask" a ON a.id=s."askId" WHERE a."inputHash"='synthetic-coordinator-ask'`)
      ).rows,
    ).toEqual([
      { scopeKey: "run.execute:synthetic-coordinator", state: "sent" },
    ]);
    await expect(
      client.query(`INSERT INTO "Pass" (name,key)
      VALUES ('purchase.dispatch','late-old-writer')`),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      client.query(`INSERT INTO "AskScope" ("askId","scopeKind","scopeKey")
      SELECT id,'pass','purchase.dispatch:late-old-writer' FROM "Ask"
      WHERE "inputHash"='synthetic-coordinator-ask'`),
    ).rejects.toMatchObject({ code: "23514" });
  });
});
