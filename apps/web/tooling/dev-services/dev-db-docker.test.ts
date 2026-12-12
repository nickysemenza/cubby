import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vite-plus/test";

// Failure modes: Docker's inspect shape bypasses the identity guard; an
// unrelated container sharing the fixed name is stopped.
test("Docker dev down stops the owned server and refuses a foreign one", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cubby-docker-db-"));
  const log = path.join(directory, "calls.jsonl");
  try {
    const config = {
      Name: "/cubby-dev-pg",
      State: { Status: "running", StartedAt: "2026-01-01T00:00:00Z" },
      Config: {
        Image: "docker.io/pgvector/pgvector:pg17",
        Env: [
          "POSTGRES_USER=postgres",
          "POSTGRES_PASSWORD=password",
          "POSTGRES_DB=cubby_dev",
        ],
      },
      Mounts: [],
      NetworkSettings: {
        Ports: { "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "55432" }] },
      },
    };
    await writeFile(
      path.join(directory, "docker"),
      `#!${process.execPath}\nimport fs from 'node:fs';\nconst args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');\nif(args[0]==='ps') console.log('synthetic-container');\nif(args[0]==='inspect') { const entry=${JSON.stringify(config)}; if(process.env.FOREIGN_DB) entry.Config.Image='docker.io/library/postgres:17'; console.log(JSON.stringify([entry])); }\n`,
      { mode: 0o755 },
    );
    const run = (foreign: boolean, address?: string, command = "down") =>
      spawnSync(
        process.execPath,
        [path.join(import.meta.dirname, "dev-db.ts"), command],
        {
          env: {
            ...process.env,
            CUBBY_DEV_SERVICES: "docker",
            PATH: `${directory}:${process.env.PATH}`,
            FOREIGN_DB: foreign ? "1" : "",
            ...(address ? { CUBBY_DEV_DB_ADDRESS: address } : {}),
          },
          encoding: "utf8",
          // A loaded host needs more than 10 s to start one child; the test
          // limit below covers every child at this bound.
          timeout: 25_000,
        },
      );
    for (const command of ["ready", "migrate", "reset"]) {
      const rejected = run(false, "192.168.1.50:5432", command);
      // A killed child also has a non-zero status; only a real exit counts.
      assert.equal(rejected.error, undefined);
      assert.notEqual(rejected.status, 0);
      assert.match(rejected.stderr, /Refusing inherited CUBBY_DEV_DB_ADDRESS/u);
      const rejectedCalls: string[][] = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.ok(rejectedCalls.every((args) => args[0] !== "exec"));
      await writeFile(log, "");
    }
    const owned = run(false);
    assert.equal(owned.status, 0, owned.stderr);
    const calls: string[][] = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(
      calls.some(
        (args) => args[0] === "stop" && args.at(-1) === "cubby-dev-pg",
      ),
    );
    assert.ok(
      calls.some((args) => args[0] === "rm" && args.at(-1) === "cubby-dev-pg"),
    );
    await writeFile(log, "");
    const foreign = run(true);
    assert.equal(foreign.error, undefined);
    assert.notEqual(foreign.status, 0);
    assert.match(foreign.stderr, /Refusing to operate/);
    const foreignCalls: string[][] = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(
      foreignCalls.every((args) => args[0] !== "stop" && args[0] !== "rm"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
  // Five children run in sequence, each bounded at 25 s.
}, 150_000);
