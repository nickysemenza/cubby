import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { predecessorMigration } from "./migration-test-helpers";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("predecessorMigration", () => {
  it("resolves the immediately preceding numbered migration directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "cubby-mig-helper-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "20260101000000_first"));
    mkdirSync(join(dir, "20260102000000_second"));
    mkdirSync(join(dir, "20260103000000_third"));
    mkdirSync(join(dir, "notes"));
    writeFileSync(join(dir, "20260102500000_not_a_dir.json"), "{}");
    writeFileSync(join(dir, "baseline.json"), "{}");

    expect(predecessorMigration("20260102000000_second", dir)).toBe(
      "20260101000000_first",
    );
    expect(predecessorMigration("20260103000000_third", dir)).toBe(
      "20260102000000_second",
    );
    expect(() => predecessorMigration("20260101000000_first", dir)).toThrow(
      /Missing predecessor migration/,
    );
    expect(() => predecessorMigration("20260104000000_missing", dir)).toThrow(
      /Missing predecessor migration/,
    );
  });

  it("finds real predecessors in the committed drizzle folder", () => {
    expect(
      predecessorMigration("20261217045453_expense_cancellation_origin"),
    ).toBe("20261217042932_perf_pr3_non_money_projections");
  });
});
