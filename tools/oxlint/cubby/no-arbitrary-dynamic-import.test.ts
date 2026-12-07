import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

function lintFile(file: string) {
  const result = spawnSync(
    process.execPath,
    [
      join(root, "node_modules/oxlint/bin/oxlint"),
      "--config",
      join(root, ".oxlintrc.json"),
      "--format",
      "json",
      file,
    ],
    { cwd: root, encoding: "utf8" },
  );
  const output: { diagnostics: { code: string; message: string }[] } =
    JSON.parse(result.stdout);
  return {
    status: result.status,
    stderr: result.stderr,
    diagnostics: output.diagnostics.filter(
      (entry) => entry.code === "cubby(no-arbitrary-dynamic-import)",
    ),
  };
}

test("flags arbitrary dynamic imports in server domain modules (.ts and .tsx)", () => {
  const directory = mkdtempSync(
    join(root, "apps/web/src/server/domains/product/repo/.lint-fixture-"),
  );
  const tsFile = join(directory, "dynamic.ts");
  const tsxFile = join(directory, "dynamic-view.tsx");
  writeFileSync(
    tsFile,
    `
    export async function load() {
      const mod = await import("~/server/lib/time");
      return mod;
    }
  `,
  );
  writeFileSync(
    tsxFile,
    `
    export async function loadView() {
      return import("~/server/lib/time");
    }
  `,
  );
  try {
    const tsResult = lintFile(tsFile);
    assert.equal(tsResult.status, 1, tsResult.stderr);
    assert.equal(tsResult.diagnostics.length, 1);
    assert.match(tsResult.diagnostics[0]?.message ?? "", /Use a static import/);

    const tsxResult = lintFile(tsxFile);
    assert.equal(tsxResult.status, 1, tsxResult.stderr);
    assert.equal(tsxResult.diagnostics.length, 1);
    assert.match(
      tsxResult.diagnostics[0]?.message ?? "",
      /Use a static import/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("flags dynamic imports in non-entry worker helpers", () => {
  const directory = mkdtempSync(
    join(root, "apps/web/src/server/worker/.lint-fixture-"),
  );
  const file = join(directory, "helper.ts");
  writeFileSync(
    file,
    `
    export async function handle() {
      return import("~/server/lib/time");
    }
  `,
  );
  try {
    const result = lintFile(file);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.diagnostics.length, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("allows dynamic imports in sanctioned http route entry seams", () => {
  const directory = mkdtempSync(
    join(root, "apps/web/src/server/http/routes/.lint-fixture-"),
  );
  const file = join(directory, "route.ts");
  writeFileSync(
    file,
    `
    export async function handle() {
      return import("~/server/lib/time");
    }
  `,
  );
  try {
    const result = lintFile(file);
    assert.equal(result.diagnostics.length, 0, result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("flags lazy import.meta.glob outside sanctioned server loaders", () => {
  const directory = mkdtempSync(
    join(root, "apps/web/src/server/domains/product/repo/.lint-fixture-"),
  );
  const file = join(directory, "glob.ts");
  writeFileSync(
    file,
    `
    export const lazyMods = import.meta.glob("./*.ts");
    export const eagerMods = import.meta.glob("./*.ts", { eager: true });
  `,
  );
  try {
    const result = lintFile(file);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.diagnostics.length, 1);
    assert.match(
      result.diagnostics[0]?.message ?? "",
      /lazy import\.meta\.glob/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
