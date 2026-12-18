import { request } from "@playwright/test";
import { z } from "zod";
import type { E2EWorkerRuntime } from "../support/e2e-worker-runtime";

/** The exploration project keeps this rich world outside regression shards. */
export async function seedHouseholdRuntime(runtime: E2EWorkerRuntime) {
  const [{ createPostgresPool }, { seedCorpus }] = await Promise.all([
    import("#web/tooling/db/postgres-pool.ts"),
    import("#web/tooling/scenarios/corpus.ts"),
  ]);
  const client = await request.newContext({
    baseURL: runtime.baseURL,
    storageState: runtime.storageState,
  });
  const pool = createPostgresPool({ connectionString: runtime.databaseUrl });
  try {
    const response = await client.get("/api/auth/get-session");
    if (!response.ok())
      throw new Error(
        `Household fixture authentication failed: ${response.status()} ${await response.text()}`,
      );
    const session = z
      .object({ user: z.object({ id: z.string().min(1) }) })
      .parse(await response.json());
    await seedCorpus(pool, session.user.id, {
      storageOrigin: runtime.objectStorageUrl,
      bucket: "e2e-bucket",
      keyPrefix: "e2e",
    });
  } finally {
    await client.dispose();
    await pool.end();
  }
}
