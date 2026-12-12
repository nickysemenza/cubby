import { join } from "node:path";
import { expect, test } from "vite-plus/test";

import {
  checkMigrationContractions,
  findUnmarkedContractions,
  formatContractions,
} from "./migration-contraction";

const drizzleDir = join(import.meta.dirname, "../../drizzle");

test("migrations after the gate carry a marker on every contraction", () => {
  const found = checkMigrationContractions(drizzleDir);
  expect(found.length ? formatContractions(found) : "").toBe("");
});

test("the scanner recognizes contractions already in merged history", () => {
  const found = checkMigrationContractions(drizzleDir, "");
  expect(found).toContainEqual(
    expect.objectContaining({
      migration: "20261207210309_drop_dead_tables_and_diagnostic_cache",
      kind: "drop table",
      table: "Suggestion",
    }),
  );
  // The baseline drops only scratch tables it creates itself.
  expect(
    found.filter((item) => item.migration.endsWith("_0000_baseline")),
  ).toEqual([]);
});

test("flags drops, renames and schema moves of tables the migration did not create", () => {
  const sql = [
    `ALTER TABLE "Product" ADD COLUMN "gtin" text;--> statement-breakpoint`,
    `ALTER TABLE "Product" DROP COLUMN "upc";--> statement-breakpoint`,
    `ALTER TABLE "ImportRun" RENAME TO "Run";--> statement-breakpoint`,
    `ALTER TABLE public."Run" RENAME COLUMN "kind" TO "purpose";--> statement-breakpoint`,
    `ALTER TABLE "Run" RENAME CONSTRAINT "a" TO "b";--> statement-breakpoint`,
    `ALTER TABLE "StatementImport" SET SCHEMA archive;--> statement-breakpoint`,
    `ALTER TABLE "Product" ALTER COLUMN "name" DROP NOT NULL;--> statement-breakpoint`,
    `DROP TABLE IF EXISTS "StatementRow", legacy_rows CASCADE;`,
  ].join("\n");
  expect(
    findUnmarkedContractions("m", sql).map(({ kind, table }) => [kind, table]),
  ).toEqual([
    ["drop column", "Product"],
    ["rename table", "ImportRun"],
    ["rename column", "Run"],
    ["move schema", "StatementImport"],
    ["drop table", "StatementRow"],
    ["drop table", "legacy_rows"],
  ]);
});

test("accepts marked contractions and the migration's own scratch tables", () => {
  const sql = [
    `CREATE TEMP TABLE "_copy" (id uuid) ON COMMIT DROP;--> statement-breakpoint`,
    `CREATE TABLE scratch (id uuid);--> statement-breakpoint`,
    `DO $$ BEGIN EXECUTE 'DROP TABLE "Product"'; END $$;--> statement-breakpoint`,
    `INSERT INTO note (body) VALUES ('DROP TABLE "Product"; -- not SQL');--> statement-breakpoint`,
    `ALTER TABLE scratch DROP COLUMN id;--> statement-breakpoint`,
    `DROP TABLE "_copy", scratch;--> statement-breakpoint`,
    `-- cubby:contract last reader removed with this migration's Worker`,
    `DROP TABLE "Legacy";`,
  ].join("\n");
  expect(findUnmarkedContractions("m", sql)).toEqual([]);
});

test("a bare marker without a reason does not count", () => {
  expect(
    findUnmarkedContractions("m", `-- cubby:contract\nDROP TABLE "Legacy";`),
  ).toHaveLength(1);
});
