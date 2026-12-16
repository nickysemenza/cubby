import { Client } from "pg";

export function databaseIdentifier(name: string): string {
  if (!/^[a-z0-9_]{1,63}$/u.test(name))
    throw new Error(`Invalid local database name: ${name}`);
  return `"${name}"`;
}

export function databaseUrl(adminUrl: string, name: string): string {
  databaseIdentifier(name);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.href;
}

export async function withPostgresClient<T>(
  url: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    return await run(client);
  } finally {
    await client.end();
  }
}

export async function dropDatabase(admin: Client, name: string): Promise<void> {
  await admin.query(
    `DROP DATABASE IF EXISTS ${databaseIdentifier(name)} WITH (FORCE)`,
  );
}

/**
 * Serialize initialization across workers. A sealed database is ready to
 * clone and cannot gain sessions. PostgreSQL releases the lock if a builder
 * dies, so its successor can rebuild an unfinished template.
 */
export async function prepareDatabaseTemplate(
  adminUrl: string,
  name: string,
  seed: (url: string) => Promise<void>,
  source = "template0",
): Promise<void> {
  const target = databaseIdentifier(name);
  const template = databaseIdentifier(source);
  await withPostgresClient(adminUrl, async (admin) => {
    await admin.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
      name,
    ]);
    const {
      rows: [existing],
    } = await admin.query<{ datallowconn: boolean }>(
      "SELECT datallowconn FROM pg_database WHERE datname = $1",
      [name],
    );
    if (existing?.datallowconn === false) return;
    if (existing) await dropDatabase(admin, name);
    await admin.query(`CREATE DATABASE ${target} TEMPLATE ${template}`);
    try {
      await seed(databaseUrl(adminUrl, name));
      await admin.query(`ALTER DATABASE ${target} ALLOW_CONNECTIONS false`);
    } catch (error) {
      try {
        await dropDatabase(admin, name);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Failed to prepare and drop ${name}`,
          { cause: cleanupError },
        );
      }
      throw error;
    }
  });
}
