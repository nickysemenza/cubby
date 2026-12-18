/**
 * The run's deterministic shuffle seed. Vitest orders files with it, and tests
 * that sample a large case space draw their sample from it, so one seed
 * reproduces both. The root vite.config.ts keys the test task cache on the variable.
 */
export function testShuffleSeed(): number {
  const seed = Number.parseInt(
    process.env.CUBBY_TEST_SHUFFLE_SEED ?? "20260831",
    10,
  );
  if (!Number.isSafeInteger(seed)) {
    throw new Error("CUBBY_TEST_SHUFFLE_SEED must be an integer");
  }
  return seed;
}
