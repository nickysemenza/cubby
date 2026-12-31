import { resolve } from "node:path";

import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { z } from "zod";

import { readProduct } from "~/domains/product/server/repo/crud";
import { loadProductPriceSum } from "~/domains/product/server/repo/pricing";
import type { DatabaseRuntime } from "~/server/db/database-runtime";
import { product, user } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { createTestRequestContext } from "~/server/testing/request-context";

import { seedBaseWorld } from "../factories/base-world";
import { fixtureDatabase } from "../test/mcp-request-database";
import { withMigrationDatabase } from "../test/test-database-lease";
import { migrateDatabase } from "./db-migrate";
import { createPostgresPool } from "./postgres-pool";

const PREDECESSOR = "20261230053859_price_free";
const MIGRATION = "20261230071715_drop_product_price";
const TEST_USER_ID = "migration-test-user";

it("archives deleted priced Products, refuses live priced Products, and keeps writes and derived price refreshes working", async () => {
  await withMigrationDatabase(async (client, databaseUrl) => {
    const db = drizzle({ client, paramsInErrors: true });
    const migrateThrough = (through: string) =>
      migrateDatabase(db, {
        migrationsFolder: resolve(import.meta.dirname, "../../drizzle"),
        through,
      });

    await migrateThrough(PREDECESSOR);

    // Seed synthetic predecessor rows:
    // - PRD-SYN1: soft-deleted with a non-null price (must be archived)
    // - PRD-SYN2: soft-deleted with NULL price (must not be archived)
    // - PRD-SYN3: live with NULL price (must not be archived)
    // - PRD-SYN4: live with a non-null price (must cause migration to refuse)
    await client.query(`
      SELECT set_config('cubby.derived_capture', 'off', true);
      INSERT INTO "Entity" (id, kind, shortcode) VALUES
        (gen_random_uuid(), 'product', 'PRD-SYN1'),
        (gen_random_uuid(), 'product', 'PRD-SYN2'),
        (gen_random_uuid(), 'product', 'PRD-SYN3'),
        (gen_random_uuid(), 'product', 'PRD-SYN4');
      INSERT INTO "Product" (id, shortcode, name, price, "deletedAt")
      SELECT e.id, e.shortcode, fixture.name, fixture.price, fixture.deleted_at
      FROM (VALUES
        ('PRD-SYN1', 'Synthetic Retired Priced Item', 19.99::real, now()),
        ('PRD-SYN2', 'Synthetic Retired Unpriced Item', NULL::real, now()),
        ('PRD-SYN3', 'Synthetic Live Unpriced Item', NULL::real, NULL::timestamp),
        ('PRD-SYN4', 'Synthetic Live Priced Item', 42.50::real, NULL::timestamp)
      ) AS fixture(shortcode, name, price, deleted_at)
      JOIN "Entity" e ON e.shortcode = fixture.shortcode;
    `);

    const deletedPriced = await client.query<{ id: string }>(
      `SELECT id FROM "Product" WHERE shortcode = 'PRD-SYN1'`,
    );
    expect(deletedPriced.rows).toHaveLength(1);

    // 1. Live priced Product makes the migration refuse and roll back completely.
    await expect(migrateThrough(MIGRATION)).rejects.toMatchObject({
      cause: {
        message:
          "Refusing to drop Product.price: 1 live Product row(s) still have a non-null price",
      },
    });
    expect(
      (
        await client.query(
          `SELECT name FROM drizzle.__drizzle_migrations WHERE name = $1`,
          [MIGRATION],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await client.query<{ regclass: string | null }>(
          `SELECT to_regclass('archive."ProductRetiredPrice"')::text AS regclass`,
        )
      ).rows[0]?.regclass,
    ).toBeNull();
    expect(
      (
        await client.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'Product' AND column_name = 'price'`,
        )
      ).rows,
    ).toHaveLength(1);

    // 2. Once no live Product holds a value, the migration archives the deleted priced row and drops the column.
    await client.query(
      `UPDATE "Product" SET price = NULL WHERE shortcode = 'PRD-SYN4'`,
    );
    await migrateThrough(MIGRATION);
    await migrateThrough(MIGRATION);

    expect(
      (
        await client.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'Product' AND column_name = 'price'`,
        )
      ).rows,
    ).toEqual([]);

    const archived = await client.query<{
      id: string;
      shortcode: string;
      price: number;
      archivedAt: Date;
    }>(
      `SELECT id, shortcode, price, "archivedAt" FROM archive."ProductRetiredPrice" ORDER BY shortcode`,
    );
    expect(archived.rows).toHaveLength(1);
    expect(archived.rows[0]?.id).toBe(deletedPriced.rows[0]!.id);
    expect(archived.rows[0]?.shortcode).toBe("PRD-SYN1");
    expect(archived.rows[0]?.price).toBeCloseTo(19.99, 2);
    expect(archived.rows[0]?.archivedAt).toBeInstanceOf(Date);

    // 3. Migrate to current HEAD before exercising current application code:
    // Product create & update, Price create, and Expense create work and refresh derived price.
    await migrateDatabase(db, {
      migrationsFolder: resolve(import.meta.dirname, "../../drizzle"),
    });
    const pool = createPostgresPool({ connectionString: databaseUrl });
    try {
      const poolDb = drizzle({ client: pool, paramsInErrors: true });
      await seedBaseWorld(poolDb);
      await poolDb
        .insert(user)
        .values({
          id: TEST_USER_ID,
          name: "Synthetic Migration Tester",
          email: "migration-test@example.test",
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .onConflictDoNothing();

      const runtime: DatabaseRuntime = {
        client: poolDb,
        withConnection: async (fn) => {
          const connection = await pool.connect();
          try {
            return await fn(
              drizzle({ client: connection, paramsInErrors: true }),
            );
          } finally {
            connection.release();
          }
        },
      };
      const appDb = fixtureDatabase(runtime, databaseUrl);
      const kernel = (command: unknown) =>
        executeEntity(
          entityKernelContextSchema.parse(
            createTestRequestContext(appDb, {
              auth: { userId: testUserId(TEST_USER_ID) },
            }),
          ),
          entityCommandSchema.parse(command),
        );

      const readSnapshotPrice = async (shortcode: string) =>
        (
          await client.query<{ price: number | null }>(
            `SELECT s.price FROM "ProductReadSnapshot" s
             JOIN "Product" p ON p.id = s."entityId"
             WHERE p.shortcode = $1`,
            [shortcode],
          )
        ).rows[0]?.price ?? null;

      const created = z.object({ item: z.object({ id: z.string() }) }).parse(
        await kernel({
          action: "create",
          entity: "product",
          data: { name: "Synthetic Post-Migration Widget" },
        }),
      );
      await drainFixtureDerivedWrites(appDb);
      const initial = await readProduct(appDb, created.item.id);
      expect(initial?.name).toBe("Synthetic Post-Migration Widget");
      expect(initial?.pricing).toMatchObject({
        effectivePrice: null,
        derivedPrice: null,
        source: "none",
      });
      expect(await readSnapshotPrice(created.item.id)).toBeNull();

      await kernel({
        action: "update",
        entity: "product",
        id: created.item.id,
        data: { name: "Synthetic Updated Post-Migration Widget" },
      });
      await drainFixtureDerivedWrites(appDb);
      const updated = await readProduct(appDb, created.item.id);
      expect(updated?.name).toBe("Synthetic Updated Post-Migration Widget");
      expect(updated?.pricing.effectivePrice).toBeNull();

      await kernel({
        action: "create",
        entity: "price",
        data: {
          productId: created.item.id,
          vendorId: null,
          seenOn: "2026-04-01",
          price: 25,
          amount: { value: 1, unit: "each" },
          estimated: false,
          sourceUrl: null,
        },
      });
      await drainFixtureDerivedWrites(appDb);
      const fromSavedPrice = await readProduct(appDb, created.item.id);
      expect(fromSavedPrice?.pricing).toMatchObject({
        effectivePrice: 25,
        derivedPrice: null,
        source: "derived",
      });
      expect(await readSnapshotPrice(created.item.id)).toBe(25);
      expect(
        await loadProductPriceSum(
          appDb,
          eq(product.shortcode, created.item.id),
        ),
      ).toBe(25);

      await kernel({
        action: "create",
        entity: "expense",
        data: {
          name: "Synthetic Post-Migration Purchase Line",
          productId: created.item.id,
          productQuantity: 2,
          cost: 30,
          costType: "materials",
          trade: "other",
          date: "2026-04-02",
        },
      });
      await drainFixtureDerivedWrites(appDb);
      const fromExpense = await readProduct(appDb, created.item.id);
      expect(fromExpense?.pricing).toMatchObject({
        effectivePrice: 15,
        derivedPrice: 15,
        source: "derived",
      });
      expect(await readSnapshotPrice(created.item.id)).toBe(15);
      expect(
        await loadProductPriceSum(
          appDb,
          eq(product.shortcode, created.item.id),
        ),
      ).toBe(15);
    } finally {
      await pool.end();
    }
  });
});
