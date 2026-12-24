import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { test } from "vite-plus/test";
import {
  PREMIGRATED_TEMPLATE_DB,
  startPostgres,
  startTemporaryPostgres,
} from "./postgres.ts";

test("local Postgres stops with its owner and reopens only that instance's files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cubby-pg-"));
  async function query(name: string, sql: string) {
    const directory = path.join(root, name);
    const db = await startPostgres(directory);
    try {
      const client = new Client({ connectionString: db.url });
      try {
        await client.connect();
        return await client.query(sql);
      } finally {
        await client.end();
      }
    } finally {
      await db.stop();
      assert.ok(!existsSync(path.join(directory, "data/postmaster.pid")));
    }
  }
  try {
    await query("one", "CREATE TABLE synthetic (id integer)");
    const check = "SELECT to_regclass('synthetic') AS name";
    assert.equal((await query("two", check)).rows[0].name, null);
    assert.equal((await query("one", check)).rows[0].name, "synthetic");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("temporary Postgres clones a cached template cluster with minimal WAL and autovacuum disabled", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cubby-pg-template-"));
  const cacheRoot = path.join(root, "cache");
  let seedCalls = 0;
  const seedTemplate = async (adminUrl: string) => {
    seedCalls += 1;
    const client = new Client({ connectionString: adminUrl });
    await client.connect();
    try {
      await client.query(`CREATE DATABASE "${PREMIGRATED_TEMPLATE_DB}"`);
      const targetUrl = new URL(adminUrl);
      targetUrl.pathname = `/${PREMIGRATED_TEMPLATE_DB}`;
      const target = new Client({ connectionString: targetUrl.href });
      await target.connect();
      try {
        await target.query(
          "CREATE TABLE synthetic_seed (id integer primary key)",
        );
      } finally {
        await target.end();
      }
      await client.query(
        `ALTER DATABASE "${PREMIGRATED_TEMPLATE_DB}" ALLOW_CONNECTIONS false`,
      );
    } finally {
      await client.end();
    }
  };

  try {
    const key = "f".repeat(64);
    for (const runName of ["first", "second"]) {
      const db = await startTemporaryPostgres(path.join(root, runName), {
        cacheRoot,
        env: {},
        key,
        seedTemplate,
      });
      try {
        assert.equal(db.preMigratedTemplate, PREMIGRATED_TEMPLATE_DB);
        const client = new Client({ connectionString: db.url });
        await client.connect();
        try {
          const gucs = await client.query<{ name: string; setting: string }>(
            "SELECT name, setting FROM pg_settings WHERE name IN ('wal_level', 'max_wal_senders', 'autovacuum', 'max_connections') ORDER BY name",
          );
          assert.deepEqual(gucs.rows, [
            { name: "autovacuum", setting: "off" },
            { name: "max_connections", setting: "300" },
            { name: "max_wal_senders", setting: "0" },
            { name: "wal_level", setting: "minimal" },
          ]);
          const cloneName = `cloned_${runName}`;
          await client.query(
            `CREATE DATABASE "${cloneName}" TEMPLATE "${PREMIGRATED_TEMPLATE_DB}"`,
          );
          const clonedUrl = new URL(db.url);
          clonedUrl.pathname = `/${cloneName}`;
          const cloned = new Client({ connectionString: clonedUrl.href });
          await cloned.connect();
          try {
            const exists = await cloned.query(
              "SELECT to_regclass('synthetic_seed') AS name",
            );
            assert.equal(exists.rows[0].name, "synthetic_seed");
          } finally {
            await cloned.end();
          }
        } finally {
          await client.end();
        }
      } finally {
        await db.stop();
      }
    }
    assert.equal(seedCalls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
