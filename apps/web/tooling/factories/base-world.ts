import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import type { drizzle } from "drizzle-orm/node-postgres";

import {
  vendor,
  location,
  productCategory,
  user,
} from "../../src/server/db/schema";
import { insertEntityIdentities } from "../../src/server/entity-kernel/repo/entity-identity-writer";
import { taxonomyRootFixtures } from "../test/product-category-fixtures";

/**
 * The rows every Cubby database starts with: the reserved system user that
 * routine Runs act as, the one real location-hierarchy root ("Home"), the
 * product-category taxonomy roots and the Automatic rule switches as
 * migration 0091 seeds them. Seeded here for Vitest
 * integration databases, browser E2E workers, the dev corpus, simulator
 * scenarios, and the Mac import lane, so none of them re-inserts its own copy.
 *
 * These rows carry fixed ids and shortcodes on purpose — specs and fixtures
 * address them by code (`taxonomyShortcode("food")`, `LOC-HM3E`), and a
 * kernel `create` would mint a random code. That is why this is a direct
 * insert rather than a kernel command: the exception is the fixed identity,
 * not the data. Other base-world entities go through `createEntity`.
 */

export const BASE_HOME_ID = testEntityId(
  "location",
  "00000000-0000-4000-8000-000000000001",
);
export const BASE_HOME_SHORTCODE = testShortcode("location", "LOC-HM3E");

/** The slice of a Drizzle client `seedBaseWorld` needs; any node-postgres client fits. */
type InsertClient = Pick<ReturnType<typeof drizzle>, "transaction">;

/** Insert the starting rows. Idempotent: a re-seed is a no-op. */
export async function seedBaseWorld(db: InsertClient): Promise<void> {
  await db.transaction(async (tx) => {
    const createdAt = new Date();
    // `systemActor()`'s user; production has it, and a background drain
    // creates routine Runs as it before any fixture runs.
    await tx
      .insert(user)
      .values({
        id: "cubby-system",
        name: "System",
        email: "system@example.test",
        emailVerified: true,
        createdAt,
        updatedAt: createdAt,
      })
      .onConflictDoNothing();
    // Fixed fixture identities are idempotent, and precede payload FK checks.
    await insertEntityIdentities(
      tx,
      [
        {
          id: testEntityId("vendor", "f71dd50e-78f5-7661-8b15-6bd30011fcb0"),
          kind: "vendor",
          shortcode: testShortcode("vendor", "VEN-GNRKC"),
          createdAt,
        },
        {
          id: BASE_HOME_ID,
          kind: "location",
          shortcode: BASE_HOME_SHORTCODE,
          createdAt,
        },
        ...taxonomyRootFixtures.map((row) => ({
          id: row.id,
          kind: "productCategory" as const,
          shortcode: row.shortcode,
          createdAt,
        })),
      ],
      { onConflictDoNothing: "id" },
    );
    await tx
      .insert(vendor)
      .values({
        id: testEntityId("vendor", "f71dd50e-78f5-7661-8b15-6bd30011fcb0"),
        shortcode: testShortcode("vendor", "VEN-GNRKC"),
        name: "Generic / Unbranded",
        systemKey: "generic-unbranded",
      })
      .onConflictDoNothing({ target: vendor.id });
    await tx
      .insert(location)
      .values({
        id: BASE_HOME_ID,
        shortcode: BASE_HOME_SHORTCODE,
        name: "Home",
        aliases: [],
        type: "house",
        parentId: null,
        createdAt,
      })
      .onConflictDoNothing();
    await tx
      .insert(productCategory)
      .values(taxonomyRootFixtures.map((row) => ({ ...row, createdAt })))
      .onConflictDoNothing();
  });
}
