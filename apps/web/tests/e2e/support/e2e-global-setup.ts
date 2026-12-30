import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { holdLock } from "#web/tooling/dev-services/harness-lock.ts";
import { prepareTemplate } from "#web/tooling/test/test-database-lease.ts";

/**
 * Prepare immutable inputs before Playwright starts isolated worker runtimes.
 * Playwright runs this before it selects tests, so the Worker build waits for
 * the first worker instead (`buildWorkerForRun`).
 */
async function globalSetup(): Promise<void> {
  console.log("[E2E Setup] Preparing shared PostgreSQL template...");
  const templateStart = performance.now();
  await prepareTemplate("browser");
  console.log(
    `[E2E Setup] Shared PostgreSQL template is ready ${Math.round(performance.now() - templateStart)}ms`,
  );
}

/**
 * `pnpm test:e2e` sets `CUBBY_E2E_BUILD=1`: the first worker of the run makes
 * the built Worker current through the build-cf task, so a run that selects no
 * tests builds nothing. Later and restarted workers reuse its outcome,
 * including a failure. CI and the browser tasks build through `dependsOn`
 * build-cf, and standalone `playwright test` serves the existing build.
 */
export async function buildWorkerForRun(): Promise<void> {
  const directory = process.env.CUBBY_TEST_DIRECTORY;
  if (process.env.CUBBY_E2E_BUILD !== "1" || !directory) return;
  const outcomeFile = join(directory, "worker-build-outcome");
  const release = await holdLock({
    path: join(directory, "worker-build"),
    label: "E2E Worker build",
  });
  try {
    const earlier = await readFile(outcomeFile, "utf8").catch(
      (error: unknown) => {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
          return undefined;
        throw error;
      },
    );
    if (earlier === "ok") return;
    if (earlier !== undefined)
      throw new Error(`Worker build failed earlier in this run: ${earlier}`);
    try {
      const { buildWebWorker } =
        await import("#web/tooling/workerd/build-cf.ts");
      await buildWebWorker();
    } catch (error) {
      await writeFile(outcomeFile, String(error));
      throw error;
    }
    await writeFile(outcomeFile, "ok");
  } finally {
    await release();
  }
}

export default globalSetup;
