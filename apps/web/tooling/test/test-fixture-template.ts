import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { inject } from "vite-plus/test";
import type { TestProject } from "vite-plus/test/node";
import { prepareDatabaseTemplate } from "../db/schema-template";
import { prepareTemplate } from "./test-database-lease";
import { testServiceConfig } from "./test-service-config";

declare module "vitest" {
  export interface ProvidedContext {
    cubbyFixtureRun: string;
  }
}

/** Shared per-project directory for test OrderMail content across workers. */
export function fixtureMailContentDirectory(
  run = inject("cubbyFixtureRun"),
): string {
  const directory = process.env.CUBBY_TEST_DIRECTORY;
  if (!directory) throw new Error("Missing test runner directory");
  return join(directory, `mail-${run}`);
}

export function setupFixtureRun(project: TestProject): string {
  const run = randomUUID();
  project.provide("cubbyFixtureRun", run);
  return run;
}

export async function teardownFixtureRun(run: string): Promise<void> {
  await rm(fixtureMailContentDirectory(run), { recursive: true, force: true });
}

/** Seed a file-scoped fixture once, then each test clones its own copy. */
export async function prepareFixtureTemplate(
  key: string,
  seed: (databaseUrl: string) => Promise<void>,
): Promise<string> {
  const { url, prefix } = testServiceConfig();
  const hash = createHash("sha256")
    .update(inject("cubbyFixtureRun"))
    .update("\0")
    .update(key)
    .digest("hex")
    .slice(0, 24);
  const name = `${prefix}fx_${hash}`;
  await prepareDatabaseTemplate(
    url,
    name,
    seed,
    await prepareTemplate("vitest"),
  );
  return name;
}
