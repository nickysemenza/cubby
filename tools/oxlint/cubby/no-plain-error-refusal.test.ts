import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const RULE = "cubby(no-plain-error-refusal)";

function lint(files: readonly string[]) {
  const result = spawnSync(
    process.execPath,
    [
      join(root, "node_modules/oxlint/bin/oxlint"),
      "--config",
      join(root, ".oxlintrc.json"),
      "--format",
      "json",
      ...files,
    ],
    { cwd: root, encoding: "utf8" },
  );
  const output: {
    diagnostics: { code: string; message: string; filename: string }[];
  } = JSON.parse(result.stdout);
  return output.diagnostics.filter((entry) => entry.code === RULE);
}

const source = [
  'import { createAppError } from "~/server/errors/app-error";',
  "class StaleEvidence extends Error {}",
  "export function refuse(kind: string, error: unknown) {",
  '  if (kind === "a") throw new Error("Synthetic plain refusal");',
  '  if (kind === "b") throw Error("Synthetic call refusal");',
  '  if (kind === "c") throw createAppError("RUN_CONTROL_REFUSED", "typed");',
  '  if (kind === "d") throw new StaleEvidence("subclass");',
  '  if (kind === "e") throw new TypeError("built-in subclass");',
  "  throw error;",
  "}",
].join("\n");

test("flags only plain Errors thrown from unbaselined server operations files", () => {
  const directory = mkdtempSync(
    join(root, "apps/web/src/server/.lint-fixture-"),
  );
  const operations = join(directory, "operations/refusal.ts");
  const repo = join(directory, "repo/refusal.ts");
  for (const file of [operations, repo]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  try {
    const failures = lint([operations, repo]);
    assert.deepEqual(
      failures.map((entry) => entry.filename.endsWith("operations/refusal.ts")),
      [true, true],
      JSON.stringify(failures),
    );
    assert.match(failures[0]?.message ?? "", /above its baseline of 0/);
    assert.match(failures[0]?.message ?? "", /createAppError/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the baseline names live operations files at their exact counts", () => {
  const baseline: Record<string, number> = JSON.parse(
    readFileSync(
      join(root, "tools/oxlint/cubby/no-plain-error-refusal-baseline.json"),
      "utf8",
    ),
  );
  const files = Object.keys(baseline);
  assert.ok(files.length > 0);
  for (const file of files) {
    assert.match(file, /^apps\/web\/src\/server\/.*\/operations\//);
    assert.ok(existsSync(join(root, file)), `${file} no longer exists`);
  }
  // Over- and under-baseline files both report, so a clean run is exact.
  assert.deepEqual(lint(files.map((file) => join(root, file))), []);
});
