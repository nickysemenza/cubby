import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("backfills Product identity memberships and reopens only unclaimed identity collisions", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      through: "20261128175854_routine_work_windows",
    });
    const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
    const codes = [
      "PRD-SYNAA",
      "PRD-SYNAB",
      "PRD-SYNAC",
      "PRD-SYNAD",
      "PRD-SYNAE",
    ];
    for (const [index, id] of ids.entries()) {
      await client.query(
        'INSERT INTO "Entity" (id, kind, shortcode) VALUES ($1, $2, $3)',
        [id, "product", codes[index]],
      );
      await client.query(
        'INSERT INTO "Product" (id, shortcode, name) VALUES ($1, $2, $3)',
        [id, codes[index], `Synthetic identity ${index}`],
      );
      const error =
        index === 1
          ? "Synthetic other unique violation"
          : 'Synthetic {"constraint":"Product_name_brandId_key"';
      const errorClass = index === 3 ? "paused" : "failed";
      await client.query(
        `INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "errorClass", error)
        VALUES ('fields', $1, 2, 'v2', 'stuck', $2, $3)`,
        [`product:${id}`, errorClass, error],
      );
      await client.query(
        `INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, attempts, "lastError", "availableAt", "claimToken", "claimDeadline")
        VALUES ('fields', $1, 'catalog', 3, 'synthetic identity', 5, $2, now() + interval '1 hour', $3, CASE WHEN $4::boolean THEN now() + interval '1 hour' END)`,
        [
          `product:${id}`,
          error,
          index === 2 ? crypto.randomUUID() : null,
          index === 2,
        ],
      );
    }
    await client.query(
      `INSERT INTO "Decision" (channel, subject, slot, field, kind, value, "actorKind")
      VALUES ('assignment', $1, 'brandId', NULL, 'set', '"synthetic held brand"'::jsonb, 'member')`,
      [`product:${ids[4]}`],
    );
    await migrateDatabase(db, {
      through: "20261129031331_field_identity_peers",
    });
    const memberships = await client.query(
      `SELECT "factId", key FROM "FactKey"
      WHERE "factKind" = 'index:Product' AND "factId" = ANY($1) ORDER BY key`,
      [ids],
    );
    expect(memberships.rows).toEqual(
      ids.map((id, index) => ({
        factId: id,
        key: `index:product.fieldIdentityName:Synthetic identity ${index}`,
      })),
    );
    const after = await client.query(
      `SELECT "scopeKey", attempts, seq, "lastError", "availableAt" <= now() AS due FROM "ScopeDirty"
      WHERE "scopeKey" = ANY($1) ORDER BY "scopeKey"`,
      [ids.map((id) => `product:${id}`)],
    );
    const reopened = after.rows.find(
      (row) => row.scopeKey === `product:${ids[0]}`,
    );
    expect(reopened).toMatchObject({
      attempts: 0,
      seq: "4",
      lastError: null,
      due: true,
    });
    expect(
      after.rows
        .filter((row) => row !== reopened)
        .every(
          (row) =>
            row.attempts === 5 &&
            row.seq === "3" &&
            row.lastError !== null &&
            !row.due,
        ),
    ).toBe(true);
    expect(
      (
        await client.query(
          'SELECT count(*)::int AS count FROM "Product" WHERE id = ANY($1)',
          [ids],
        )
      ).rows,
    ).toEqual([{ count: 5 }]);
  });
});
