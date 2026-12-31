import { resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { withMigrationDatabase } from "../test/test-database-lease";
import { migrateDatabase } from "./db-migrate";

const PREDECESSOR = "20261231021301_sync_catalog_delta";
const MIGRATION = "20261231042730_retire_product_size_system";

it("folds Product.sizeSystem into Product.size, preserves unchanged rows, and rolls back on unique-key collision", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    const migrateThrough = (through: string) =>
      migrateDatabase(db, {
        migrationsFolder: resolve(import.meta.dirname, "../../drizzle"),
        through,
      });

    await migrateThrough(PREDECESSOR);

    await client.query(`
      SELECT set_config('cubby.derived_capture', 'off', true);
      INSERT INTO "Entity" (id, kind, shortcode) VALUES
        (gen_random_uuid(), 'vendor', 'VEN-SYN1'),
        (gen_random_uuid(), 'product', 'PRD-S001'),
        (gen_random_uuid(), 'product', 'PRD-S002'),
        (gen_random_uuid(), 'product', 'PRD-S003'),
        (gen_random_uuid(), 'product', 'PRD-S004'),
        (gen_random_uuid(), 'product', 'PRD-S005'),
        (gen_random_uuid(), 'product', 'PRD-S006'),
        (gen_random_uuid(), 'product', 'PRD-S007'),
        (gen_random_uuid(), 'product', 'PRD-S008'),
        (gen_random_uuid(), 'product', 'PRD-S009'),
        (gen_random_uuid(), 'product', 'PRD-S010'),
        (gen_random_uuid(), 'product', 'PRD-S011'),
        (gen_random_uuid(), 'product', 'PRD-C001'),
        (gen_random_uuid(), 'product', 'PRD-C002');
      INSERT INTO "Vendor" (id, shortcode, name)
      SELECT id, shortcode, 'Synthetic Maker'
      FROM "Entity" WHERE shortcode = 'VEN-SYN1';
    `);

    const { rows: vendorRows } = await client.query<{ id: string }>(
      `SELECT id FROM "Vendor" WHERE shortcode = 'VEN-SYN1'`,
    );
    const brandId = vendorRows[0]!.id;

    // Seed synthetic products covering every folding case plus a collision pair.
    await client.query(
      `
      INSERT INTO "Product" (id, shortcode, name, "brandId", size, "sizeSystem", "deletedAt")
      SELECT e.id, e.shortcode, f.name, f.brand_id, f.size, f.size_system, f.deleted_at
      FROM (VALUES
        ('PRD-S001', 'Synthetic Boot', $1::uuid, '38', 'IT', NULL::timestamp),
        ('PRD-S002', 'Synthetic Sneaker', $1::uuid, '6', 'UK', NULL::timestamp),
        ('PRD-S003', 'Synthetic Dress', $1::uuid, 'XS', 'US', NULL::timestamp),
        ('PRD-S004', 'Synthetic Tee', $1::uuid, 'M', 'Alpha', NULL::timestamp),
        ('PRD-S005', 'Synthetic Jeans', $1::uuid, '32x30', 'waist', NULL::timestamp),
        ('PRD-S006', 'Synthetic Clog', $1::uuid, 'EU 41', 'EU', NULL::timestamp),
        ('PRD-S007', 'Synthetic Trouser', $1::uuid, '38 IT', 'IT', NULL::timestamp),
        ('PRD-S008', 'Synthetic Runner', $1::uuid, '7.5', 'USA', NULL::timestamp),
        ('PRD-S009', 'Synthetic System Only', NULL::uuid, NULL::text, 'IT', NULL::timestamp),
        ('PRD-S010', 'Synthetic Deleted', $1::uuid, '39', 'IT', now()),
        ('PRD-S011', 'Synthetic Unchanged', $1::uuid, 'M', NULL::text, NULL::timestamp),
        ('PRD-C001', 'Synthetic Collide', $1::uuid, '38', 'IT', NULL::timestamp),
        ('PRD-C002', 'Synthetic Collide', $1::uuid, 'IT 38', NULL::text, NULL::timestamp)
      ) AS f(shortcode, name, brand_id, size, size_system, deleted_at)
      JOIN "Entity" e ON e.shortcode = f.shortcode
      `,
      [brandId],
    );

    const { rows: xminBeforeRows } = await client.query<{ xmin: string }>(
      `SELECT xmin::text FROM "Product" WHERE shortcode = 'PRD-S011'`,
    );
    const unchangedXminBefore = xminBeforeRows[0]!.xmin;

    // 1. Collision between PRD-C001 (IT + 38 -> IT 38) and PRD-C002 (IT 38) refuses and rolls back.
    await expect(migrateThrough(MIGRATION)).rejects.toMatchObject({
      cause: {
        message:
          "Refusing to retire Product.sizeSystem: 1 live Product_name_brandId_key collision(s) after folding",
      },
    });
    expect(
      (
        await client.query<{ exists: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'Product' AND column_name = 'sizeSystem'
          ) AS exists
        `)
      ).rows[0]?.exists,
    ).toBe(true);

    // 2. Resolve the collision and apply cleanly.
    await client.query(
      `UPDATE "Product" SET "deletedAt" = now() WHERE shortcode = 'PRD-C002'`,
    );
    await migrateThrough(MIGRATION);
    await migrateThrough(MIGRATION);

    expect(
      (
        await client.query<{ exists: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'Product' AND column_name = 'sizeSystem'
          ) AS exists
        `)
      ).rows[0]?.exists,
    ).toBe(false);

    const { rows } = await client.query<{
      shortcode: string;
      size: string | null;
      xmin: string;
    }>(`SELECT shortcode, size, xmin::text FROM "Product" ORDER BY shortcode`);
    const byCode = new Map(rows.map((r) => [r.shortcode, r]));

    expect(byCode.get("PRD-S001")?.size).toBe("IT 38");
    expect(byCode.get("PRD-S002")?.size).toBe("UK 6");
    expect(byCode.get("PRD-S003")?.size).toBe("US XS");
    expect(byCode.get("PRD-S004")?.size).toBe("M");
    expect(byCode.get("PRD-S005")?.size).toBe("32x30");
    expect(byCode.get("PRD-S006")?.size).toBe("EU 41");
    expect(byCode.get("PRD-S007")?.size).toBe("38 IT");
    expect(byCode.get("PRD-S008")?.size).toBe("US 7.5");
    expect(byCode.get("PRD-S009")?.size).toBe("IT");
    expect(byCode.get("PRD-S010")?.size).toBe("IT 39");
    expect(byCode.get("PRD-S011")?.size).toBe("M");
    expect(byCode.get("PRD-S011")?.xmin).toBe(unchangedXminBefore);
    expect(byCode.get("PRD-C001")?.size).toBe("IT 38");
  });
});
