import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

test("no-unchecked-reconcile-now rejects raw update reconcileNow and discarded revive calls", () => {
  const directory = mkdtempSync(
    join(root, "apps/web/src/server/.lint-fixture-"),
  );
  const file = join(directory, "sample-mutations.ts");
  writeFileSync(
    file,
    [
      "declare function reconcileNow(db: unknown, scopes: unknown[], opts?: { revive?: unknown }): Promise<unknown[]>;",
      "declare function reconcileMemberMutation(db: unknown, scopes: unknown[], actor: unknown, opts: unknown): Promise<unknown[]>;",
      "export async function updateBankTransactions(db: unknown, actor: unknown) {",
      "  const outcomes = await reconcileNow(db, [], { revive: actor });",
      "  return outcomes;",
      "}",
      "export async function updateShipmentWhere(db: unknown, actor: unknown) {",
      "  await reconcileNow(db, [], { revive: actor });",
      "}",
      "export async function applyMutation(db: unknown, actor: unknown) {",
      "  await reconcileNow(db, [], { revive: actor });",
      "}",
      "export async function createRecord(db: unknown, actor: unknown) {",
      "  const outcomes = await reconcileNow(db, [], { revive: actor });",
      "  return outcomes;",
      "}",
      "export async function updatePurchaseEventRecords(db: unknown, actor: unknown) {",
      '  await reconcileMemberMutation(db, [], actor, { recordLabel: "purchase", scopeLabel: "purchase event" });',
      "}",
    ].join("\n"),
  );
  try {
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
    assert.equal(result.status, 1, result.stderr);
    const output: { diagnostics: { code: string; message: string }[] } =
      JSON.parse(result.stdout);
    const failures = output.diagnostics.filter(
      (entry) => entry.code === "cubby(no-unchecked-reconcile-now)",
    );
    assert.equal(failures.length, 3, JSON.stringify(failures));
    assert.equal(
      failures.filter((entry) =>
        entry.message.includes("reconcileMemberMutation()"),
      ).length,
      3,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
