import { deferredImport } from "../support/deferred-import";
import type * as Runtime from "./core-runtime";

// Specs reach the fixture database and entity kernel through this boundary.
let runtime: typeof Runtime | undefined;
const loadRuntime = await deferredImport(
  async () => (runtime ??= await import("./core-runtime")),
);

/** Opens the fixture database that `getFixtureDb()` returns. */
export const openFixtureDb = async () => (await loadRuntime()).getFixtureDb();

export function getFixtureDb(): ReturnType<typeof Runtime.getFixtureDb> {
  if (!runtime) throw new Error("Await openFixtureDb() before getFixtureDb()");
  return runtime.getFixtureDb();
}

export const closeFixtureDb = async () => runtime?.closeFixtureDb();
export const fixtureUserId: typeof Runtime.fixtureUserId = async (...args) =>
  (await loadRuntime()).fixtureUserId(...args);
export const createEvidenceHarnessContext: typeof Runtime.createEvidenceHarnessContext =
  async (...args) =>
    (await loadRuntime()).createEvidenceHarnessContext(...args);
export const createFixture: typeof Runtime.createFixture = async (...args) =>
  (await loadRuntime()).createFixture(...args);
export const fixtureKernelContext: typeof Runtime.fixtureKernelContext = async (
  ...args
) => (await loadRuntime()).fixtureKernelContext(...args);
export const createEntityFixture: typeof Runtime.createEntityFixture = async (
  ...args
) => (await loadRuntime()).createEntityFixture(...args);
export const createEntityFixtures: typeof Runtime.createEntityFixtures = async (
  ...args
) => (await loadRuntime()).createEntityFixtures(...args);
export const createFixtureGraph: typeof Runtime.createFixtureGraph = async (
  ...args
) => (await loadRuntime()).createFixtureGraph(...args);
export const ensureMemberParty: typeof Runtime.ensureMemberParty = async (
  ...args
) => (await loadRuntime()).ensureMemberParty(...args);
