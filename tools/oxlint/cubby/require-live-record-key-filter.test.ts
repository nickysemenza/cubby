import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

test("require-live-record-key-filter rejects unguarded RecordKey reads and allows mergedAt guards or opt-outs", () => {
  const directory = mkdtempSync(
    join(root, "apps/web/src/server/.lint-fixture-"),
  );
  const file = join(directory, "record-key-reads.ts");
  writeFileSync(
    file,
    [
      "declare const q: { select(): { from(t: unknown): { where(w: unknown): Promise<unknown[]> } }; execute(s: unknown): Promise<unknown> };",
      "declare const recordKey: { entity: unknown; entityId: unknown; mergedAt: unknown };",
      "declare function eq(a: unknown, b: unknown): unknown;",
      "declare function and(...args: unknown[]): unknown;",
      "declare function isNull(a: unknown): unknown;",
      "declare function activeRecordKeySql(alias?: string): unknown;",
      "declare function sql(strings: TemplateStringsArray, ...vals: unknown[]): unknown;",
      "export async function run(id: string) {",
      "  // Real past mistake shape from #4693: missing isNull(recordKey.mergedAt).",
      '  await q.select().from(recordKey).where(and(eq(recordKey.entity, "purchase"), eq(recordKey.entityId, id)));',
      "  // Raw SQL RecordKey read missing mergedAt filter.",
      '  await q.execute(sql`SELECT rk."scopeKey" FROM "RecordKey" rk WHERE rk."entityId" = ${id}`);',
      "  // Valid: Drizzle isNull(recordKey.mergedAt).",
      '  await q.select().from(recordKey).where(and(eq(recordKey.entity, "purchase"), eq(recordKey.entityId, id), isNull(recordKey.mergedAt)));',
      "  // Valid: Drizzle activeRecordKeySql().",
      '  await q.select().from(recordKey).where(and(eq(recordKey.entity, "purchase"), activeRecordKeySql()));',
      "  // Valid: Raw SQL with alias mergedAt guard.",
      '  await q.execute(sql`SELECT rk."scopeKey" FROM "RecordKey" rk WHERE rk."entityId" = ${id} AND rk."mergedAt" IS NULL`);',
      "  // Valid: DELETE FROM RecordKey is not a read.",
      '  await q.execute(sql`DELETE FROM "RecordKey" k WHERE k."entityId" = ${id}`);',
      "  // Valid: explicit historical opt-out.",
      "  // includes-merged-record-key -- synthetic historical audit",
      '  await q.execute(sql`SELECT rk."scopeKey" FROM "RecordKey" rk WHERE rk."entityId" = ${id}`);',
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
      (entry) => entry.code === "cubby(require-live-record-key-filter)",
    );
    assert.equal(failures.length, 2, JSON.stringify(failures));
    assert.equal(
      failures.every((entry) => entry.message.includes("activeRecordKeySql()")),
      true,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
