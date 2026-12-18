import { createHash } from "node:crypto";

/**
 * Pure seed and deterministic-token helpers without importing `@faker-js/faker`,
 * so Playwright test discovery can load `e2e-helpers.ts` without eagerly pulling
 * Faker's locale bundles into memory.
 */

/** The Playwright annotation type that records a test's Faker seed. */
export const FAKER_SEED_ANNOTATION = "faker-seed";

/** The dev corpus seed: the same synthetic household on every `pnpm dev seed`. */
export const DEV_FAKER_SEED = 1;

/** A stable 32-bit hash of the parts, so equal inputs always pick one seed. */
export function hashSeed(...parts: readonly (string | number)[]): number {
  const digest = createHash("sha256").update(parts.join("\u0000")).digest();
  return digest.readUInt32BE(0);
}

/**
 * A short lowercase base-36 token that is a pure function of its parts. Used
 * where a record name must be unique across tests yet reproducible: the same
 * test title produces the same name on every run, so a failure replays.
 */
export function deterministicToken(
  ...parts: readonly (string | number)[]
): string {
  return hashSeed(...parts)
    .toString(36)
    .padStart(7, "0")
    .slice(-6);
}
