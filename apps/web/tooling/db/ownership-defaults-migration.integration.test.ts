import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const MIGRATION = "20261228052124_puzzling_christian_walker";

it("drops FinancialAccount.inventoryOwnerDefaultEnabled and defaults VendorAccount opt-out to true", async () => {
  const root = resolve(import.meta.dirname, "../../drizzle");
  const previous = mkdtempSync(join(tmpdir(), "cubby-ownership-defaults-"));
  try {
    for (const folder of readdirSync(root)) {
      if (/^\d+_/.test(folder) && folder < MIGRATION)
        cpSync(join(root, folder), join(previous, folder), { recursive: true });
    }
    await withMigrationDatabase(async (client) => {
      const db = drizzle({ client, paramsInErrors: true });
      await migrateDatabase(db, { migrationsFolder: previous });

      await client.query(`
        INSERT INTO "Entity"(id,kind,shortcode) VALUES
          (gen_random_uuid(),'ledgerParty','LPY-SYN2'),
          (gen_random_uuid(),'vendor','VEN-SYN2'),
          (gen_random_uuid(),'vendor','VEN-SYN3'),
          (gen_random_uuid(),'vendorAccount','VACCT-SYN2'),
          (gen_random_uuid(),'vendorAccount','VACCT-SYN3'),
          (gen_random_uuid(),'financialAccount','FAC-SYN2');
        INSERT INTO "LedgerParty"(id,shortcode,name,kind)
          SELECT id,shortcode,'Synthetic Member','member' FROM "Entity" WHERE shortcode='LPY-SYN2';
        INSERT INTO "Vendor"(id,shortcode,name)
          SELECT id,shortcode,CASE WHEN shortcode='VEN-SYN2' THEN 'Synthetic Clothier' ELSE 'Synthetic Hardware' END
          FROM "Entity" WHERE shortcode IN ('VEN-SYN2','VEN-SYN3');
        INSERT INTO "VendorAccount"(id,shortcode,"vendorId","ledgerPartyId","inventoryOwnerDefaultEnabled")
          SELECT va.id,va.shortcode,v.id,p.id,CASE WHEN va.shortcode='VACCT-SYN2' THEN false ELSE true END
          FROM "Entity" va
          JOIN "Entity" v ON v.shortcode = CASE WHEN va.shortcode='VACCT-SYN2' THEN 'VEN-SYN2' ELSE 'VEN-SYN3' END
          CROSS JOIN "Entity" p
          WHERE va.shortcode IN ('VACCT-SYN2','VACCT-SYN3') AND p.shortcode='LPY-SYN2';
        INSERT INTO "FinancialAccount"(id,shortcode,name,identity,"ledgerPartyId","inventoryOwnerDefaultEnabled")
          SELECT fa.id,fa.shortcode,'Synthetic Card','{"kind":"cash"}'::jsonb,p.id,false
          FROM "Entity" fa CROSS JOIN "Entity" p
          WHERE fa.shortcode='FAC-SYN2' AND p.shortcode='LPY-SYN2';
      `);

      await migrateDatabase(db, { migrationsFolder: root });

      const dropped = await client.query<{ column_name: string }>(`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'FinancialAccount'
          AND column_name = 'inventoryOwnerDefaultEnabled'
      `);
      expect(dropped.rows).toEqual([]);

      const accounts = await client.query<{
        shortcode: string;
        inventoryOwnerDefaultEnabled: boolean;
      }>(`
        SELECT shortcode, "inventoryOwnerDefaultEnabled"
        FROM "VendorAccount"
        ORDER BY shortcode
      `);
      expect(accounts.rows).toEqual([
        { shortcode: "VACCT-SYN2", inventoryOwnerDefaultEnabled: true },
        { shortcode: "VACCT-SYN3", inventoryOwnerDefaultEnabled: true },
      ]);

      // New inserts without specifying the flag default to true.
      await client.query(`
        INSERT INTO "Entity"(id,kind,shortcode) VALUES
          (gen_random_uuid(),'vendor','VEN-SYN4'),
          (gen_random_uuid(),'vendorAccount','VACCT-SYN4');
        INSERT INTO "Vendor"(id,shortcode,name)
          SELECT id,shortcode,'Synthetic New Store' FROM "Entity" WHERE shortcode='VEN-SYN4';
        INSERT INTO "VendorAccount"(id,shortcode,"vendorId","ledgerPartyId")
          SELECT va.id,va.shortcode,v.id,p.id
          FROM "Entity" va
          CROSS JOIN "Entity" v
          CROSS JOIN "Entity" p
          WHERE va.shortcode='VACCT-SYN4' AND v.shortcode='VEN-SYN4' AND p.shortcode='LPY-SYN2';
      `);
      const inserted = await client.query<{
        inventoryOwnerDefaultEnabled: boolean;
      }>(`
        SELECT "inventoryOwnerDefaultEnabled" FROM "VendorAccount" WHERE shortcode = 'VACCT-SYN4'
      `);
      expect(inserted.rows).toEqual([{ inventoryOwnerDefaultEnabled: true }]);
    });
  } finally {
    rmSync(previous, { recursive: true, force: true });
  }
});
