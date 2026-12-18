import { en, Faker } from "@faker-js/faker";

import {
  DEV_FAKER_SEED,
  FAKER_SEED_ANNOTATION,
  deterministicToken,
  hashSeed,
} from "./seed.ts";

export { DEV_FAKER_SEED, FAKER_SEED_ANNOTATION, deterministicToken, hashSeed };

/**
 * Seeded Faker for test and dev data.
 *
 * Faker fills fields nothing asserts on (a product's brandName, a vendor's
 * website). It never produces a name a locator or assertion depends on — those
 * stay `${label} ${deterministicToken(...)}` — and never produces shortcodes or
 * UPCs, which come from `@cubby/schemas` generators or known-valid literals.
 *
 * Dev tooling only: `@faker-js/faker` is a devDependency and must never reach
 * the Worker bundle (`tooling/factories/worker-bundle-guard.unit.test.ts`).
 */

/**
 * An isolated Faker instance. Never the shared global: another test (or the
 * schema `mock()` generator) drawing from it would shift this one's sequence.
 * Derive the seed with {@link hashSeed} to key it on a name.
 */
export function fakerFromSeed(seed: number): Faker {
  const faker = new Faker({ locale: [en] });
  faker.seed(seed);
  return faker;
}
