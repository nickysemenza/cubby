import { readFile } from "node:fs/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("adopts live shipment baselines and publishes only their ownership changes", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      through: "20261129031331_field_identity_peers",
    });
    const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
    for (const [index, id] of ids.entries()) {
      const code = `SHIP-SYN${index}`;
      await client.query(
        "INSERT INTO \"Entity\" (id, kind, shortcode) VALUES ($1, 'shipment', $2)",
        [id, code],
      );
      await client.query(
        'INSERT INTO "Shipment" (id, shortcode, name, notes) VALUES ($1, $2, $3, $4)',
        [id, code, `Synthetic parcel ${index}`, "Retained synthetic notes"],
      );
    }
    await client.query(
      'UPDATE "Shipment" SET "deletedAt" = now() WHERE id = $1',
      [ids[2]],
    );
    await client.query(
      'UPDATE "Entity" SET "deletedAt" = now() WHERE id = $1',
      [ids[3]],
    );
    await client.query(
      'UPDATE "Entity" SET "mergedIntoId" = $1, "deletedAt" = now() WHERE id = $2',
      [ids[0], ids[4]],
    );
    for (const index of [1, 5]) {
      await client.query(
        `INSERT INTO "RecordKey" ("scopeKind", "scopeKey", entity, "naturalKey", "entityId", minted, "rejectedAt") VALUES ('shipment', $1::text, 'shipment', 'retained', $1::uuid, true, CASE WHEN $2 THEN now() END)`,
        [ids[index], index === 5],
      );
    }
    const before = await client.query(
      'SELECT to_jsonb(s) AS shipment, to_jsonb(e) AS entity FROM "Shipment" s JOIN "Entity" e ON e.id = s.id WHERE s.id = ANY($1) ORDER BY s.id',
      [ids],
    );
    const retained = await client.query(
      'SELECT * FROM "RecordKey" WHERE "entityId" = ANY($1) ORDER BY "entityId"',
      [ids],
    );
    const owner = `owner:shipment:${ids[0]}`;
    const owned = `owned:shipment:${ids[0]}`;
    await client.query('INSERT INTO "KeyRev" (key, rev) VALUES ($1, 7)', [
      owner,
    ]);
    await client.query(
      `INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key) VALUES ('fields', 'synthetic-consumer', $1), ('fields', 'synthetic-consumer', $2), ('shipment', 'synthetic-new-consumer', $1), ('unregistered', 'synthetic-ignored', $1)`,
      [owner, owned],
    );
    const token = crypto.randomUUID();
    await client.query(
      `INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, seq, reason, routine, attempts, "availableAt", "claimToken", "claimDeadline", "lastError", "waitCause") VALUES ('fields', 'synthetic-consumer', 'catalog', 4, 'synthetic', false, 3, now() + interval '1 hour', $1, now() + interval '1 hour', 'retained diagnostic', 'provider_capacity')`,
      [token],
    );
    await migrateDatabase(db, {
      through: "20261129194027_shipment_recordkey_adoption",
    });
    const keys = await client.query(
      'SELECT "scopeKind", "scopeKey", entity, "naturalKey", "entityId", minted FROM "RecordKey" WHERE "entityId" = $1',
      [ids[0]],
    );
    expect(keys.rows).toEqual([
      {
        scopeKind: "shipment",
        scopeKey: ids[0],
        entity: "shipment",
        naturalKey: `legacy:${ids[0]}`,
        entityId: ids[0],
        minted: false,
      },
    ]);
    expect(
      (
        await client.query(
          'SELECT * FROM "RecordKey" WHERE "entityId" = ANY($1) AND "entityId" <> $2 ORDER BY "entityId"',
          [ids, ids[0]],
        )
      ).rows,
    ).toEqual(retained.rows);
    expect(
      (
        await client.query(
          'SELECT to_jsonb(s) AS shipment, to_jsonb(e) AS entity FROM "Shipment" s JOIN "Entity" e ON e.id = s.id WHERE s.id = ANY($1) ORDER BY s.id',
          [ids],
        )
      ).rows,
    ).toEqual(before.rows);
    const revisions = await client.query(
      'SELECT key, rev FROM "KeyRev" WHERE key = ANY($1) ORDER BY key',
      [[owner, owned]],
    );
    expect(revisions.rows).toEqual([
      { key: owned, rev: "1" },
      { key: owner, rev: "8" },
    ]);
    const dirty = await client.query(
      'SELECT "scopeKind", "scopeKey", seq, routine, attempts, "claimToken", "lastError", "waitCause", "availableAt" <= now() AS due FROM "ScopeDirty" ORDER BY "scopeKind", "scopeKey"',
    );
    expect(dirty.rows).toEqual([
      {
        scopeKind: "fields",
        scopeKey: "synthetic-consumer",
        seq: "5",
        routine: false,
        attempts: 0,
        claimToken: token,
        lastError: "retained diagnostic",
        waitCause: null,
        due: true,
      },
      {
        scopeKind: "shipment",
        scopeKey: "synthetic-new-consumer",
        seq: "1",
        routine: true,
        attempts: 0,
        claimToken: null,
        lastError: null,
        waitCause: null,
        due: true,
      },
    ]);
    const migration = await readFile(
      new URL(
        "../drizzle/20261129194027_shipment_recordkey_adoption/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await client.query("BEGIN");
    await client.query(migration);
    await client.query("COMMIT");
    expect(
      (
        await client.query(
          'SELECT key, rev FROM "KeyRev" WHERE key = ANY($1) ORDER BY key',
          [[owner, owned]],
        )
      ).rows,
    ).toEqual(revisions.rows);
    expect(
      (
        await client.query(
          'SELECT "scopeKind", "scopeKey", seq, routine, attempts, "claimToken", "lastError", "waitCause", "availableAt" <= now() AS due FROM "ScopeDirty" ORDER BY "scopeKind", "scopeKey"',
        )
      ).rows,
    ).toEqual(dirty.rows);
  });
});
