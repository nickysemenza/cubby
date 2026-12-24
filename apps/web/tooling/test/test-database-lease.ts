import { randomBytes } from "node:crypto";
import { Client } from "pg";
import {
  databaseIdentifier,
  databaseUrl,
  dropDatabase,
  prepareDatabaseTemplate,
  withPostgresClient,
} from "../db/schema-template";
import { testServiceConfig, validateTestAdminUrl } from "./test-service-config";

async function runMigrations(targetUrl: string): Promise<void> {
  const [{ drizzle }, { migrateDatabase }] = await Promise.all([
    import("drizzle-orm/node-postgres"),
    import("../db/db-migrate"),
  ]);
  await withPostgresClient(targetUrl, (client) =>
    migrateDatabase(drizzle({ client, paramsInErrors: true })),
  );
}

type TemplateNamespace = "vitest" | "browser" | "migration";

export interface DatabaseLease {
  name: string;
  databaseUrl: string;
  close(): Promise<void>;
}

/** A runner's workers share one migrated schema for each suite. */
export async function prepareTemplate(
  namespace: Exclude<TemplateNamespace, "migration">,
): Promise<string> {
  const { url, prefix } = testServiceConfig();
  const name = `${prefix}${namespace}`;
  const preMigrated = process.env.CUBBY_TEST_PREMIGRATED_TEMPLATE;
  if (preMigrated) {
    await prepareDatabaseTemplate(
      url,
      name,
      async () => {},
      databaseIdentifier(preMigrated).slice(1, -1),
    );
    return name;
  }
  await prepareDatabaseTemplate(url, name, runMigrations);
  return name;
}

export async function leaseDatabase<T>(
  namespace: TemplateNamespace,
  setup: (lease: DatabaseLease) => Promise<T>,
): Promise<{ lease: DatabaseLease; prepared: T }> {
  const template =
    namespace === "migration" ? "template0" : await prepareTemplate(namespace);
  return leaseTemplateDatabase(template, setup);
}

export async function leaseTemplateDatabase<T>(
  template: string,
  setup: (lease: DatabaseLease) => Promise<T>,
): Promise<{ lease: DatabaseLease; prepared: T }> {
  const { url, prefix } = testServiceConfig();
  if (template !== "template0" && !template.startsWith(prefix))
    throw new Error("Test database template belongs to a different run");
  const name = `${prefix}db_${randomBytes(8).toString("hex")}`;
  await withPostgresClient(url, (admin) =>
    admin.query(
      `CREATE DATABASE ${databaseIdentifier(name)} TEMPLATE ${databaseIdentifier(template)}`,
    ),
  );

  let released: Promise<void> | undefined;
  const lease: DatabaseLease = {
    name,
    databaseUrl: databaseUrl(url, name),
    close: () =>
      (released ??= withPostgresClient(url, (admin) =>
        dropDatabase(admin, name),
      )),
  };
  try {
    return { lease, prepared: await setup(lease) };
  } catch (error) {
    try {
      await lease.close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Failed to set up and drop ${name}`,
        { cause: cleanupError },
      );
    }
    throw error;
  }
}

/** Migration rehearsals start empty and apply their own exact migration folder boundary. */
export async function withMigrationDatabase<T>(
  run: (client: Client, databaseUrl: string) => Promise<T>,
): Promise<T> {
  const { lease, prepared: connection } = await leaseDatabase(
    "migration",
    async ({ databaseUrl }) => {
      const connection = new Client({ connectionString: databaseUrl });
      try {
        await connection.connect();
        return connection;
      } catch (error) {
        await connection.end();
        throw error;
      }
    },
  );
  try {
    return await run(connection, lease.databaseUrl);
  } finally {
    try {
      await connection.end();
    } finally {
      await lease.close();
    }
  }
}

if (import.meta.main && process.argv[2] === "--seal-template") {
  const templateName = process.argv[3];
  const adminUrl = process.env.CUBBY_TEST_DATABASE_URL;
  if (!templateName || !adminUrl) {
    throw new Error(
      "Usage: CUBBY_TEST_DATABASE_URL=... test-database-lease.ts --seal-template <name>",
    );
  }
  await prepareDatabaseTemplate(
    validateTestAdminUrl(adminUrl),
    templateName,
    runMigrations,
  );
}
