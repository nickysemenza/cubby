import type { DatabaseLease } from "#web/tooling/test/test-database-lease.ts";

/**
 * Check out one seeded browser-worker database after global setup has
 * prepared the `browser` template.
 */
export async function createE2EDatabase(): Promise<DatabaseLease> {
  console.log("[E2E Worker] Cloning PostgreSQL test database...");
  const [
    { createPostgresPool },
    { seedBaseWorld },
    { leaseDatabase },
    { drizzle: drizzleNodePostgres },
  ] = await Promise.all([
    import("#web/tooling/db/postgres-pool.ts"),
    import("#web/tooling/factories/base-world.ts"),
    import("#web/tooling/test/test-database-lease.ts"),
    import("drizzle-orm/node-postgres"),
  ]);
  const { lease } = await leaseDatabase("browser", async ({ databaseUrl }) => {
    const seedPool = createPostgresPool({ connectionString: databaseUrl });
    try {
      await seedBaseWorld(
        drizzleNodePostgres({ client: seedPool, paramsInErrors: true }),
      );
      // Every worker must start without corpus products, regardless of shard.
      const { rows } = await seedPool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM "Product"',
      );
      if (rows[0]?.count !== "0") {
        throw new Error("E2E database checkout contains corpus products");
      }
    } finally {
      await seedPool.end();
    }
  });
  console.log(`[E2E Worker] Using PostgreSQL database: ${lease.name}`);
  return lease;
}
