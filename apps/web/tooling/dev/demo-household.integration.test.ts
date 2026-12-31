import { readDemoHousehold } from "cubby/demo-household";
import { TEST_USER_ID, withTestDb } from "tooling/test/test-setup";
import { expect, test } from "vite-plus/test";

import { readMealPhotoShelfContext } from "~/domains/meal/server/repo/photo-shelf-context";
import { createPostgresPool } from "../db/postgres-pool";
import { seedLocalFixturePack } from "./scenarios";

const context = withTestDb();

test("the demo photo shelf finds confirmed restaurant places for unbooked charges", async () => {
  const story = await readDemoHousehold();
  const pool = createPostgresPool({ connectionString: context.databaseUrl });
  try {
    await seedLocalFixturePack(
      pool,
      TEST_USER_ID,
      "demo-household",
      "http://localhost",
    );
  } finally {
    await pool.end();
  }

  const { charges } = await readMealPhotoShelfContext(context.db, {
    from: "2026-02-01",
    to: "2026-02-28",
    includeHome: false,
  });
  expect(charges).toHaveLength(story.charges.length);
  for (const expected of story.charges) {
    const restaurant = story.restaurants.find(
      ({ id }) => id === expected.restaurant,
    );
    expect(charges).toContainEqual(
      expect.objectContaining({
        statementDate: expected.postedOn,
        amount: expected.amount,
        ambiguousGroupKey: null,
        matchedPlace: expect.objectContaining({
          name: restaurant?.name,
          latitude: restaurant?.latitude,
          longitude: restaurant?.longitude,
        }),
      }),
    );
  }
});
