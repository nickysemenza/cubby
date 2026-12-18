import type { TestProject } from "vite-plus/test/node";
import { prepareTemplate } from "./test-database-lease";
import { setupFixtureRun, teardownFixtureRun } from "./test-fixture-template";

/**
 * Vitest `globalSetup` for the database projects: prepare the template every
 * integration file leases from, and name the run that owns fixture templates.
 * It runs in the main process before `test.env` applies, apart from
 * `test-setup.ts`, so that process skips the schema and factory graph.
 */
export async function setup(project: TestProject) {
  await prepareTemplate("vitest");
  const run = setupFixtureRun(project);
  return () => teardownFixtureRun(run);
}
