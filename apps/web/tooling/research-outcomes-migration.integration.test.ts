import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("reopens catalog research waivers without changing their evidence date or other waivers", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261203083419_requeue_email_link_projection_failures",
    });
    await client.query(`
      INSERT INTO "Entity" (id, kind, shortcode)
      VALUES ('00000000-0000-4000-8000-000000000917', 'product', 'PRD-TEST917');
      INSERT INTO "Product" (id, shortcode, name)
      VALUES ('00000000-0000-4000-8000-000000000917', 'PRD-TEST917', 'Synthetic research input');
      INSERT INTO "DataException" ("entityId", "entityKind", "check", reason, note, "updatedAt")
      SELECT id, 'product', input."check", input.reason, 'Synthetic source result', timestamp '2026-12-01'
      FROM "Product" CROSS JOIN (
        VALUES ('product_brand', 'unavailable'), ('product_category', 'insufficient_detail'),
               ('product_price', 'unavailable'), ('product_external_id', 'not_issued')
      ) AS input("check", reason)
      WHERE shortcode = 'PRD-TEST917';
    `);
    await migrateDatabase(db, {
      through: "20261203093742_reopen_catalog_research_outcomes",
    });
    const result = await client.query(`
      SELECT "check", reason, "updatedAt"::date::text AS day, note
      FROM "DataException" WHERE "entityId" = '00000000-0000-4000-8000-000000000917'
      ORDER BY "check"
    `);
    expect(result.rows).toEqual(
      [
        ["product_brand", "research_no_public_source"],
        ["product_category", "research_not_identifiable"],
        ["product_external_id", "not_issued"],
        ["product_price", "unavailable"],
      ].map(([check, reason]) => ({
        check,
        reason,
        day: "2026-12-01",
        note: "Synthetic source result",
      })),
    );
  });
});
