import { deferredImport } from "../support/deferred-import";
import type * as Runtime from "./core-runtime";

// Specs reach the fixture database and entity kernel through this boundary.
let runtime: typeof Runtime | undefined;
const loadRuntime = await deferredImport(
  async () => (runtime ??= await import("./core-runtime")),
);

/** An async export that loads the runtime on its first call. */
const deferred = <Name extends keyof typeof Runtime>(name: Name) =>
  (async (...args: never[]) =>
    ((await loadRuntime())[name] as (...args: never[]) => unknown)(
      ...args,
    )) as unknown as (typeof Runtime)[Name];

/** Opens the fixture database that `getFixtureDb()` returns. */
export const openFixtureDb = async () => (await loadRuntime()).getFixtureDb();

export function getFixtureDb(): ReturnType<typeof Runtime.getFixtureDb> {
  if (!runtime) throw new Error("Await openFixtureDb() before getFixtureDb()");
  return runtime.getFixtureDb();
}

export const closeFixtureDb = async () => runtime?.closeFixtureDb();
export const fixtureUserId = deferred("fixtureUserId");
export const createEvidenceHarnessContext = deferred(
  "createEvidenceHarnessContext",
);
export const createFixture = deferred("createFixture");
export const fixtureKernelContext = deferred("fixtureKernelContext");
export const createEntityFixture = deferred("createEntityFixture");
export const createEntityFixtures = deferred("createEntityFixtures");
export const createFixtureGraph = deferred("createFixtureGraph");
export const ensureMemberParty = deferred("ensureMemberParty");
