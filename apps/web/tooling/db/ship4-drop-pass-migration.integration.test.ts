import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const preShip4 = "20261205222635_ingredient_parser_v2_columns";
const ship4 = "20261206002040_ship4_statement_history_drop_pass";

it("backfills statement history selections, adopts legacy Runs, converts AskScope waiters, and drops Pass", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, { through: preShip4 });

    const selectionId = "00000000-0000-4000-8000-000000000101";
    const selectionCursor = {
      member: "synthetic-member",
      selectedDocumentIds: ["00000000-0000-4000-8000-000000000201"],
      failureWorkPublished: false,
      phase: "classifying",
    };

    await client.query(`
      INSERT INTO "Entity" (id, kind, shortcode) VALUES
        (gen_random_uuid(), 'ledgerParty', 'LPY-ABCDE'),
        (gen_random_uuid(), 'run', 'RUN-ABCDE'),
        (gen_random_uuid(), 'run', 'RUN-FGHJK')
    `);

    const {
      rows: [party],
    } = await client.query<{ id: string }>(`
      INSERT INTO "LedgerParty" (id, shortcode, name, kind)
      SELECT id, shortcode, 'Synthetic member', 'member'
      FROM "Entity"
      WHERE shortcode = 'LPY-ABCDE'
      RETURNING id
    `);

    const {
      rows: [sweepRun],
    } = await client.query<{ id: string }>(`
      INSERT INTO "Run" (
        id, shortcode, purpose, status, trigger,
        "actorName", "actorEmail", "actorUserId", "commitSeq"
      )
      SELECT
        id, shortcode, 'sweep', 'running', 'manual',
        'Synthetic user', 'synthetic@example.invalid', 'cubby-system', NULL
      FROM "Entity"
      WHERE shortcode = 'RUN-ABCDE'
      RETURNING id
    `);

    const {
      rows: [offlineRun],
    } = await client.query<{ id: string }>(
      `
      INSERT INTO "Run" (
        id, shortcode, "ledgerPartyId", "actorLedgerPartyShortcode", purpose, status, trigger,
        "actorName", "actorEmail", "actorUserId", "commitSeq"
      )
      SELECT
        id, shortcode, $1::uuid, 'LPY-ABCDE', 'mail_discovery', 'paused_offline', 'scheduled',
        'Synthetic user', 'synthetic@example.invalid', 'cubby-system', NULL
      FROM "Entity"
      WHERE shortcode = 'RUN-FGHJK'
      RETURNING id
      `,
      [party!.id],
    );

    const {
      rows: [unsettledAsk],
    } = await client.query<{ id: string }>(`
      INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, state)
      VALUES ('synthetic-ship4-ask-hash', 'mailbox-triage', 'model', '1', '{}'::jsonb, 'queued')
      RETURNING id
    `);

    await client.query(
      `
      INSERT INTO "Pass" (name, key, cursor, "runId", "doneAt", "cancelledAt") VALUES
        ('statement.classify-history', $1, $2::jsonb, NULL, NULL, NULL),
        ('run.execute', $3, '{}'::jsonb, $4::uuid, NULL, NULL),
        ('run.execute', $5, '{}'::jsonb, $6::uuid, NULL, NULL)
      `,
      [
        selectionId,
        JSON.stringify(selectionCursor),
        sweepRun!.id,
        sweepRun!.id,
        offlineRun!.id,
        offlineRun!.id,
      ],
    );

    await client.query(
      `
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
      VALUES ($1::uuid, 'pass', $2, $3::uuid)
      `,
      [unsettledAsk!.id, `run.execute:${sweepRun!.id}`, sweepRun!.id],
    );

    await migrateDatabase(db, { through: ship4 });

    const { rows: selections } = await client.query(`
      SELECT selection, "memberUserId", "runId", cursor, "doneAt", "failureWorkPublished"
      FROM "StatementHistorySelection"
    `);
    expect(selections).toEqual([
      {
        selection: selectionId,
        memberUserId: "synthetic-member",
        runId: null,
        cursor: selectionCursor,
        doneAt: null,
        failureWorkPublished: false,
      },
    ]);

    const { rows: adoptedRuns } = await client.query<{
      id: string;
      commitSeq: number | null;
    }>(
      `SELECT id, "commitSeq" FROM "Run" WHERE id = ANY($1::uuid[]) ORDER BY shortcode`,
      [[sweepRun!.id, offlineRun!.id]],
    );
    expect(adoptedRuns).toEqual([
      { id: sweepRun!.id, commitSeq: 0 },
      { id: offlineRun!.id, commitSeq: 0 },
    ]);

    const { rows: runWaiters } = await client.query(
      `
      SELECT "askId", "scopeKind", "scopeKey", "runId", "cancelledAt"
      FROM "AskScope"
      WHERE "askId" = $1::uuid AND "scopeKind" = 'run'
      `,
      [unsettledAsk!.id],
    );
    expect(runWaiters).toEqual([
      {
        askId: unsettledAsk!.id,
        scopeKind: "run",
        scopeKey: sweepRun!.id,
        runId: sweepRun!.id,
        cancelledAt: null,
      },
    ]);

    const {
      rows: [passTable],
    } = await client.query<{ reg: string | null }>(
      `SELECT to_regclass('"Pass"') AS reg`,
    );
    expect(passTable?.reg).toBeNull();
  });
});

it.each([
  {
    caseName: "unknown unfinished Pass",
    expectedMessage:
      "Aborting Pass drop: 1 unknown unfinished Pass rows remain",
    seed: async (
      client: Parameters<Parameters<typeof withMigrationDatabase>[0]>[0],
    ) => {
      await client.query(`
        INSERT INTO "Pass" (name, key, cursor, "doneAt", "cancelledAt")
        VALUES ('unknown.legacy.pass', 'default', '{}'::jsonb, NULL, NULL)
      `);
    },
  },
  {
    caseName: "unadopted live run.execute Pass",
    expectedMessage:
      "Aborting Pass drop: 1 live run.execute Pass rows still point to Runs with commitSeq IS NULL",
    seed: async (
      client: Parameters<Parameters<typeof withMigrationDatabase>[0]>[0],
    ) => {
      await client.query(`
        INSERT INTO "Entity" (id, kind, shortcode)
        VALUES (gen_random_uuid(), 'run', 'RUN-UNADP')
      `);
      const {
        rows: [unadoptedRun],
      } = await client.query<{ id: string }>(`
        INSERT INTO "Run" (
          id, shortcode, purpose, status, trigger,
          "actorName", "actorEmail", "actorUserId", "commitSeq"
        )
        SELECT
          id, shortcode, 'file_import', 'running', 'manual',
          'Synthetic user', 'synthetic@example.invalid', 'cubby-system', NULL
        FROM "Entity"
        WHERE shortcode = 'RUN-UNADP'
        RETURNING id
      `);
      await client.query(
        `
        INSERT INTO "Pass" (name, key, cursor, "runId", "doneAt", "cancelledAt")
        VALUES ('run.execute', $1, '{}'::jsonb, $2::uuid, NULL, NULL)
        `,
        [unadoptedRun!.id, unadoptedRun!.id],
      );
    },
  },
])(
  "aborts cleanly and keeps Pass intact on $caseName",
  async ({ expectedMessage, seed }) => {
    await withMigrationDatabase(async (client) => {
      const db = drizzle({ client, paramsInErrors: true });
      await migrateDatabase(db, { through: preShip4 });
      await seed(client);

      await expect(
        migrateDatabase(db, { through: ship4 }),
      ).rejects.toMatchObject({
        cause: { message: expectedMessage },
      });

      const {
        rows: [tables],
      } = await client.query<{
        passReg: string | null;
        selectionReg: string | null;
      }>(
        `SELECT to_regclass('"Pass"') AS "passReg", to_regclass('"StatementHistorySelection"') AS "selectionReg"`,
      );
      expect(tables?.passReg).toBe('"Pass"');
      expect(tables?.selectionReg).toBeNull();
    });
  },
);
