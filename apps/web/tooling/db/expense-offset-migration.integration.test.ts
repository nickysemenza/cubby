import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

it("links only complete unambiguous cancelled purchases from the preceding schema", async () => {
  const root = resolve(import.meta.dirname, "../../drizzle");
  const previous = mkdtempSync(join(tmpdir(), "cubby-offsets-"));
  try {
    for (const folder of readdirSync(root)) {
      if (
        /^\d+_/.test(folder) &&
        folder < "20261217041037_expense_cancellation_origin"
      )
        cpSync(join(root, folder), join(previous, folder), { recursive: true });
    }
    await withMigrationDatabase(async (client) => {
      const db = drizzle({ client, paramsInErrors: true });
      await migrateDatabase(db, { migrationsFolder: previous });
      await client.query(`
 SELECT set_config('cubby.derived_capture','off', true);
 INSERT INTO "Entity"(id,kind,shortcode) VALUES (gen_random_uuid(),'vendor','VEN-TEST');
 INSERT INTO "Vendor"(id,shortcode,name) SELECT id,shortcode,'Synthetic Store' FROM "Entity" WHERE shortcode='VEN-TEST';
 INSERT INTO "Entity"(id,kind,shortcode) SELECT gen_random_uuid(),'purchase','PUR-SYN'||n FROM generate_series(1,4) n;
 INSERT INTO "Purchase"(id,shortcode,"vendorId",date,"statedTotalMinor","lifecycleDisposition")
 SELECT e.id,e.shortcode,v.id,'2026-01-01',0,CASE WHEN e.shortcode='PUR-SYN2' THEN 'active' ELSE 'cancelled' END
 FROM "Entity" e CROSS JOIN "Vendor" v WHERE e.shortcode LIKE 'PUR-SYN_' AND v.shortcode='VEN-TEST';
 INSERT INTO "Entity"(id,kind,shortcode) SELECT gen_random_uuid(),'expense','EXP-S'||right(p.shortcode,1)||'X'||n
 FROM "Purchase" p CROSS JOIN generate_series(1,4) n WHERE p.shortcode LIKE 'PUR-SYN_' AND (n<=2 OR p.shortcode in ('PUR-SYN3','PUR-SYN4'));
 INSERT INTO "Expense"(id,shortcode,"purchaseId",name,"costMinor",date,"costType")
 SELECT e.id,e.shortcode,p.id,CASE WHEN e.shortcode='EXP-S4X4' THEN 'Other' WHEN right(e.shortcode,1) IN ('1','3') THEN 'Original' ELSE 'Original — cancelled' END,
 CASE WHEN right(e.shortcode,1) IN ('1','3') THEN 1500 ELSE -1500 END,'2026-01-01','materials'
 FROM "Entity" e JOIN "Purchase" p ON right(p.shortcode,1)=substring(e.shortcode,6,1) WHERE e.shortcode LIKE 'EXP-S_X_' AND p.shortcode LIKE 'PUR-SYN_';
 `);
      await migrateDatabase(db, { migrationsFolder: root });
      const result = await client.query(
        'SELECT r.shortcode, o.shortcode AS original FROM "Expense" r LEFT JOIN "Expense" o ON r."offsetsExpenseId"=o.id',
      );
      expect(result.rows).toHaveLength(12);
      expect(result.rows.filter((row) => row.original)).toEqual([
        { shortcode: "EXP-S1X2", original: "EXP-S1X1" },
      ]);
    });
  } finally {
    rmSync(previous, { recursive: true, force: true });
  }
});
