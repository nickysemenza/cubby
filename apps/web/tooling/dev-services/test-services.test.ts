import {
  existsSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdtempSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  fixtureRunRecordDirectory,
  retireFixtureRunRecords,
} from "./fixture-run-records.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import assert from "node:assert/strict";
import { test } from "vite-plus/test";

import {
  removablePairContainers,
  liveRuns,
  writeRunRecord,
} from "./test-services.ts";

// Failure modes: every worktree's runs share one pair, so removing a pair a
// live run uses fails that run mid-suite, and matching too broadly deletes the
// dev database, a legacy warm pair, or an unrelated container.
const containers = [
  "cubby-test-aaaaaaaa-postgres",
  "cubby-test-aaaaaaaa-integresql",
  "cubby-test-bbbbbbbb-postgres",
  "cubby-test-bbbbbbbb-integresql",
  "cubby-test-cccccccc-postgres",
  "cubby-dev-pg",
  "cubby-test-pg",
  "cubby-test-integresql",
  "cubby-4242-aabbccdd-postgres",
  "buildkit",
];

test("startup removes only idle pairs of another configuration", () => {
  assert.deepEqual(
    removablePairContainers(
      containers,
      [{ configuration: "bbbbbbbb" }],
      "aaaaaaaa",
    ),
    ["cubby-test-cccccccc-postgres"],
  );
});

test("teardown keeps every pair a live run uses", () => {
  assert.deepEqual(
    removablePairContainers(containers, [{ configuration: "bbbbbbbb" }]),
    [
      "cubby-test-aaaaaaaa-postgres",
      "cubby-test-aaaaaaaa-integresql",
      "cubby-test-cccccccc-postgres",
    ],
  );
});

// Retired fixture records must not cross the active service incarnation or
// independently owned services.
test("retires fixture records by service incarnation and clears them on teardown", () => {
  const url = `http://synthetic-${process.pid}.example.test:5000`;
  const other = `http://synthetic-other-${process.pid}.example.test:5000`;
  const old = fixtureRunRecordDirectory(url, "synthetic-old-birth");
  const current = fixtureRunRecordDirectory(url, "synthetic-current-birth");
  const unrelated = fixtureRunRecordDirectory(other, "synthetic-other-birth");
  try {
    writeFileSync(`${old}/fixture.json`, "{}");
    retireFixtureRunRecords(url, "synthetic-current-birth");
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(current), true);
    assert.equal(existsSync(unrelated), true);
    retireFixtureRunRecords(url);
    assert.equal(existsSync(current), false);
  } finally {
    retireFixtureRunRecords(url);
    retireFixtureRunRecords(other);
  }
});

// A truncated/adoption record must never turn an in-use service into an idle
// one. Unknown owners block lifecycle work; only proven-dead owners are pruned.
test("run records fail closed and prune only proven-dead owners", () => {
  const directory = mkdtempSync(join(tmpdir(), "cubby-run-records-"));
  const file = join(directory, "synthetic.json");
  const owner = {
    pid: process.pid,
    configuration: "aaaaaaaa",
    root: "synthetic",
  };
  try {
    for (const content of ["{", "{}", JSON.stringify({ ...owner, pid: -1 })]) {
      writeFileSync(file, content);
      assert.throws(() => liveRuns(directory), /ownership unknown/u);
      assert.equal(readFileSync(file, "utf8"), content);
    }
    writeFileSync(file, JSON.stringify(owner));
    assert.deepEqual(liveRuns(directory), [owner]);
    writeFileSync(file, JSON.stringify({ ...owner, group: 2147483647 }));
    assert.equal(liveRuns(directory).length, 1);
    writeFileSync(file, JSON.stringify({ ...owner, pid: 2147483647 }));
    assert.deepEqual(liveRuns(directory), []);
    assert.equal(existsSync(file), false);
    writeFileSync(file, JSON.stringify(owner));
    writeFileSync(join(directory, "interrupted.tmp"), "{");
    writeRunRecord(file, { ...owner, group: process.pid });
    assert.deepEqual(liveRuns(directory), [{ ...owner, group: process.pid }]);
    assert.deepEqual(readdirSync(directory).sort(), [
      "interrupted.tmp",
      "synthetic.json",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

// A killed wrapper can leave its detached command alive; that group still
// protects the service until it too is proven absent.
test("a live command group retains a dead wrapper's run record", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cubby-run-group-"));
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  try {
    assert.ok(child.pid);
    const file = join(directory, "synthetic.json");
    writeRunRecord(file, {
      pid: 2147483647,
      group: child.pid,
      configuration: "aaaaaaaa",
      root: "synthetic",
    });
    assert.equal(liveRuns(directory).length, 1);
    const exited = once(child, "exit");
    process.kill(-child.pid, "SIGKILL");
    await exited;
    assert.deepEqual(liveRuns(directory), []);
    assert.equal(existsSync(file), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

// Adoption runs outside the startup lock. Concurrent readers must see a whole
// old or new record, even while the detached command's group is being added.
test("atomic adoption never exposes partial run records to concurrent readers", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cubby-run-adoption-"));
  const file = join(directory, "synthetic.json");
  const owner = {
    pid: process.pid,
    configuration: "aaaaaaaa",
    root: "synthetic",
  };
  writeRunRecord(file, owner);
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { writeRunRecord } from ${JSON.stringify(new URL("./test-services.ts", import.meta.url).href)};
    for (let i = 0; i < 2000; i++) writeRunRecord(${JSON.stringify(file)}, { ...${JSON.stringify(owner)}, group: i + 1 });
  `,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let error = "";
  child.stderr.on("data", (data) => {
    error += String(data);
  });
  const exited = once(child, "exit");
  try {
    while (child.exitCode === null && child.signalCode === null) {
      assert.equal(liveRuns(directory).length, 1);
      await setImmediate();
    }
    const [code] = await exited;
    assert.equal(code, 0, error);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).group, 2000);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
