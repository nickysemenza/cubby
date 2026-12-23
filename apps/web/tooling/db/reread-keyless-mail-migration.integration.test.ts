import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

it("asks to read keyless related mail again and keeps its stored keys in use", async () => {
  const root = resolve(import.meta.dirname, "../../drizzle");
  const previous = mkdtempSync(join(tmpdir(), "cubby-keyless-"));
  try {
    for (const folder of readdirSync(root)) {
      if (/^\d+_/.test(folder) && folder < "20261223163638_reread_keyless_mail")
        cpSync(join(root, folder), join(previous, folder), { recursive: true });
    }
    await withMigrationDatabase(async (client) => {
      const db = drizzle({ client, paramsInErrors: true });
      await migrateDatabase(db, { migrationsFolder: previous });
      await client.query(`
 INSERT INTO "Entity"(id,kind,shortcode) VALUES (gen_random_uuid(),'ledgerParty','LPY-SYN1');
 INSERT INTO "LedgerParty"(id,shortcode,name,kind) SELECT id,shortcode,'Synthetic Member','member' FROM "Entity" WHERE shortcode='LPY-SYN1';
 INSERT INTO "Entity"(id,kind,shortcode) SELECT gen_random_uuid(),'email','EML-SYN'||n FROM generate_series(1,4) n;
 INSERT INTO "Email"(id,shortcode,"ledgerPartyId","mailboxId","messageId",checksum,status,classification,"orderKeys","trackingKeys","mailKeysChecksum","structuredSignals","contentClearedAt")
 SELECT e.id,e.shortcode,p.id,'synthetic',e.shortcode,'abc','unsettled',
 CASE WHEN e.shortcode='EML-SYN3' THEN 'unrelated' ELSE 'related' END,
 CASE WHEN e.shortcode='EML-SYN2' THEN '["SYN-40217"]' ELSE '[]' END::jsonb,'[{"number":"SYN12345678","carrier":null}]','abc',
 '{"version":1,"letterOnly":false,"trackingIndexVersion":2}',CASE WHEN e.shortcode='EML-SYN4' THEN now() END
 FROM "Entity" e CROSS JOIN "LedgerParty" p WHERE e.shortcode LIKE 'EML-SYN_' AND p.shortcode='LPY-SYN1';
 `);
      const read = async () =>
        (
          await client.query<Record<string, unknown>>(
            `SELECT to_jsonb(e) AS mail FROM "Email" e ORDER BY shortcode`,
          )
        ).rows.map((row) => row.mail);
      const captured = async () =>
        (
          await client.query(
            `SELECT "entityId", columns, version FROM "DerivedDirtyTarget" WHERE compute = 'table:Email' ORDER BY 1`,
          )
        ).rows;
      const before = await read();
      const writes = await captured();
      await migrateDatabase(db, { migrationsFolder: root });
      expect(await read()).toEqual([
        {
          ...(before[0] as object),
          structuredSignals: { version: 1, letterOnly: false },
        },
        ...before.slice(1),
      ]);
      expect(await captured()).toEqual(writes);
    });
  } finally {
    rmSync(previous, { recursive: true, force: true });
  }
});
