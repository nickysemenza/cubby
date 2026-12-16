import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { migrateDatabase } from "../db/db-migrate";
import {
  databaseIdentifier,
  databaseUrl,
  dropDatabase,
  prepareDatabaseTemplate,
  withPostgresClient,
} from "../db/schema-template";
import { testServiceConfig } from "./test-service-config";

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
  await prepareDatabaseTemplate(url, name, (target) =>
    withPostgresClient(target, (client) =>
      migrateDatabase(drizzle({ client, paramsInErrors: true })),
    ),
  );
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
