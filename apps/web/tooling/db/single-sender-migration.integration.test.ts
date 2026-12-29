import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { senderAddress } from "~/lib/vendor/domains";
import { senderAddressSql } from "~/server/db/helpers/sender-address";

import { withMigrationDatabase } from "../test/test-database-lease";
import { migrateDatabase } from "./db-migrate";

const migration = "20261229195200_single_sender";
const address = "receipts@example.test";
const list = `A <first@example.test>, B <${address}>`;

it("rebuilds the predecessor index and excludes ambiguous headers from sender lookups", async () => {
  const root = resolve(import.meta.dirname, "../../drizzle");
  const migrations = mkdtempSync(join(tmpdir(), "cubby-single-sender-"));
  try {
    for (const folder of readdirSync(root)) {
      if (/^\d+_/u.test(folder) && folder < migration)
        cpSync(join(root, folder), join(migrations, folder), {
          recursive: true,
        });
    }

    await withMigrationDatabase(async (client) => {
      const db = drizzle({ client, paramsInErrors: true });
      await migrateDatabase(db, { migrationsFolder: migrations });
      await client.query(
        `
          INSERT INTO "Entity"(id, kind, shortcode)
          VALUES (gen_random_uuid(), 'ledgerParty', 'LPY-SYN1'),
                 (gen_random_uuid(), 'email', 'EML-SYN1'),
                 (gen_random_uuid(), 'email', 'EML-SYN2'),
                 (gen_random_uuid(), 'email', 'EML-SYN3');
          INSERT INTO "LedgerParty"(id, shortcode, name, kind)
          SELECT id, shortcode, 'Synthetic Member', 'member'
          FROM "Entity" WHERE shortcode = 'LPY-SYN1';
        `,
      );
      await client.query(
        `
          INSERT INTO "Email"(id, shortcode, sender, "ledgerPartyId", "mailboxId",
                              "messageId", checksum, status, "deletedAt")
          SELECT e.id, e.shortcode, CASE WHEN e.shortcode = 'EML-SYN2' THEN $1 ELSE $2 END,
                 p.id, 'synthetic', e.shortcode, 'synthetic', 'pending',
                 CASE WHEN e.shortcode = 'EML-SYN3' THEN now() END
          FROM "Entity" e CROSS JOIN "LedgerParty" p
          WHERE e.kind = 'email' AND p.shortcode = 'LPY-SYN1'
        `,
        [list, `Orders <${address}>`],
      );
      const readMail = () =>
        client.query(`SELECT * FROM "Email" ORDER BY shortcode`);
      const indexCatalog = () =>
        client.query<{ expression: string; predicate: string; valid: boolean }>(
          `
            SELECT pg_get_expr(indexprs, indrelid) AS expression,
                   pg_get_expr(indpred, indrelid) AS predicate, indisvalid AS valid
            FROM pg_index
            WHERE indexrelid = '"Email_sender_address_idx"'::regclass
              AND indrelid = '"Email"'::regclass
          `,
        );
      const before = await readMail();
      const predecessor = (await indexCatalog()).rows[0]!;
      expect(predecessor).toMatchObject({
        predicate: '("deletedAt" IS NULL)',
        valid: true,
      });
      const oldMatch = await client.query<{ address: string | null }>(
        `SELECT ${predecessor.expression} AS address FROM "Email" WHERE shortcode = 'EML-SYN2'`,
      );
      expect(oldMatch.rows).toEqual([{ address }]);

      cpSync(join(root, migration), join(migrations, migration), {
        recursive: true,
      });
      await migrateDatabase(db, { migrationsFolder: migrations });
      expect((await readMail()).rows).toEqual(before.rows);
      const replacement = (await indexCatalog()).rows[0]!;
      expect(replacement).toMatchObject({
        predicate: predecessor.predicate,
        valid: true,
      });
      expect(replacement.expression).not.toBe(predecessor.expression);

      const lookup = sql`
        SELECT shortcode FROM "Email"
        WHERE "deletedAt" IS NULL AND ${senderAddressSql(sql`sender`)} = ${address}
      `;
      await client.query("SET enable_seqscan = off");
      const plan = await db.execute<{ "QUERY PLAN": string }>(
        sql`EXPLAIN ${lookup}`,
      );
      expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
        "Email_sender_address_idx",
      );
      expect((await db.execute<{ shortcode: string }>(lookup)).rows).toEqual([
        { shortcode: "EML-SYN1" },
      ]);
    });
  } finally {
    rmSync(migrations, { recursive: true, force: true });
  }
});

it("reads the same single sender in JavaScript and PostgreSQL", async () => {
  const cases: [string | null, string | null][] = [
    [list, null],
    [`first@example.test, B <${address}>`, null],
    [`<first@example.test>,<${address}>`, null],
    [`first@example.test <${address}>`, null],
    [`A <first@example.test> <${address}>`, null],
    [`<first@example.test><${address}>`, null],
    [`A: B <${address}>`, null],
    [`A "<first@example.test> <${address}>`, null],
    [`A (individual <${address}>`, null],
    [`A <${address}>, first@example.test`, null],
    [`A <${address}> (Orders)`, null],
    [`A <${address}`, null],
    [null, null],
    [` \t${address.toUpperCase()}\r\n`, address],
    [`A & B, Shop <${address}>`, null],
    [`A & B. Shop <${address}>`, address],
    [`A (Orders, Inc.) <${address}>`, address],
    [`<first@example.test> <${address}>`, address],
    [`"B, A <first@example.test>" <${address}>`, address],
    [
      String.raw`"A \"quoted\", B \\ <first@example.test>" <${address}>`,
      address,
    ],
  ];
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    const inputs = sql.join(
      cases.map(([header]) => sql`${header}`),
      sql`, `,
    );
    const { rows } = await db.execute<{ address: string | null }>(sql`
      SELECT ${senderAddressSql(sql`header`)} AS address
      FROM unnest(ARRAY[${inputs}]::text[]) WITH ORDINALITY AS input(header, position)
      ORDER BY position
    `);
    expect(cases.map(([header]) => senderAddress(header))).toEqual(
      cases.map(([, expected]) => expected),
    );
    expect(rows.map((row) => row.address)).toEqual(
      cases.map(([, expected]) => expected),
    );
  });
});
