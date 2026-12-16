import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { test } from "vite-plus/test";
import { startPostgres } from "./postgres.ts";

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
