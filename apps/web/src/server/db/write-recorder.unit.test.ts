import { entityRoster } from "@cubby/schemas/entity-roster";
import {
  dropWriteRecorderTriggersDdl,
  writeRecorderDesiredDdl,
} from "tooling/db-ddl/write-recorder-ddl";
import { describe, expect, it } from "vite-plus/test";

import {
  allTriggeredWriteTables,
  assertAllSchemaTablesClassified,
  WRITE_RECORDER_TABLE_CLASSIFICATION,
  writeRecorderTableRoster,
} from "~/server/db/write-recorder-tables";

describe("write recorder classification, single table roster, DDL, and capabilities", () => {
  it("classifies every Drizzle pgTable once with no stale names", () => {
    expect(() => assertAllSchemaTablesClassified()).not.toThrow();
    const counts = {
      recorded: 0,
      derived: 0,
      "append-only": 0,
      operational: 0,
    };
    for (const cls of Object.values(WRITE_RECORDER_TABLE_CLASSIFICATION)) {
      counts[cls] += 1;
    }
    expect(counts.recorded).toBeGreaterThan(100);
    expect(counts.derived).toBeGreaterThan(20);
    expect(counts["append-only"]).toBeGreaterThan(10);
    expect(counts.operational).toBeGreaterThan(20);
    expect(WRITE_RECORDER_TABLE_CLASSIFICATION.RunStep).toBe("recorded");
    expect(WRITE_RECORDER_TABLE_CLASSIFICATION.WriteReceipt).toBe(
      "operational",
    );
    expect(WRITE_RECORDER_TABLE_CLASSIFICATION.WriteReceiptEntry).toBe(
      "operational",
    );
  });

  it("emits changed-column + JSON-null trigger DDL for every triggered table", () => {
    const triggered = allTriggeredWriteTables();
    const ddl = writeRecorderDesiredDdl();
    const drop = dropWriteRecorderTriggersDdl();

    expect(ddl).toContain(`CREATE OR REPLACE FUNCTION cubby_write_record()`);
    expect(ddl).toContain(`IF OLD IS NOT DISTINCT FROM NEW THEN`);
    expect(ddl).toContain(`beforeJsonNulls`);
    expect(ddl).toContain(`afterJsonNulls`);

    for (const spec of triggered) {
      const events =
        spec.mode === "append-only"
          ? "AFTER INSERT OR UPDATE"
          : "AFTER INSERT OR UPDATE OR DELETE";
      expect(ddl).toContain(
        `CREATE OR REPLACE TRIGGER "${spec.table}_write_record" ${events} ON "${spec.table}" FOR EACH ROW WHEN (current_setting('cubby.write_receipt', true) <> '')`,
      );
      expect(drop).toContain(
        `DROP TRIGGER IF EXISTS "${spec.table}_write_record" ON "${spec.table}";`,
      );
    }

    // Decision trigger receives its JSONB `value` column in TG_ARGV[1].
    expect(ddl).toContain(
      `EXECUTE FUNCTION cubby_write_record('{"id"}', '{"value"}');`,
    );
    expect(ddl).not.toContain(`"AuditLog_write_record"`);
    expect(ddl).not.toContain(`"SearchDocument_write_record"`);
  });

  it("maintains one unified column policy (derived, freshness, updatedAt) and FK topological ranks", () => {
    const roster = writeRecorderTableRoster();

    // Declared recordSource derived columns are never restored and ignored on check.
    expect(roster.get("Recipe")?.neverRestoreColumns.has("totals")).toBe(true);
    expect(roster.get("Recipe")?.ignoredForCheck.has("totals")).toBe(true);

    // Declared freshness columns are never restored and ignored on check.
    expect(
      roster.get("ShopOrder")?.neverRestoreColumns.has("lastSyncedAt"),
    ).toBe(true);
    expect(
      roster
        .get("SourceTransactionRecord")
        ?.neverRestoreColumns.has("lastObservedAt"),
    ).toBe(true);
    expect(
      roster.get("BrowserOrderLocator")?.ignoredForDigest.has("verifiedAt"),
    ).toBe(true);
    expect(
      roster.get("BrowserOrderLocator")?.ignoredForCheck.has("verifiedAt"),
    ).toBe(false);
    expect(
      roster.get("BrowserOrderLocator")?.neverRestoreColumns.has("verifiedAt"),
    ).toBe(false);
    for (const col of [
      "attemptCount",
      "nextCheckAt",
      "lastCheckedAt",
      "lastDurationMs",
      "lastError",
    ]) {
      expect(
        roster.get("ShipmentTrackingLink")?.neverRestoreColumns.has(col),
      ).toBe(true);
    }

    // updatedAt is ignored for conflict check but NOT in neverRestoreColumns
    // (it is conditionally restored only when unchanged from sealed value).
    expect(roster.get("Vendor")?.ignoredForCheck.has("updatedAt")).toBe(true);
    expect(roster.get("Vendor")?.neverRestoreColumns.has("updatedAt")).toBe(
      false,
    );

    // Topological FK order: parents strictly precede children.
    const rank = (table: string) => roster.get(table)!.fkInsertRank;
    expect(rank("Entity")).toBeLessThan(rank("Vendor"));
    expect(rank("Entity")).toBeLessThan(rank("Product"));
    expect(rank("Vendor")).toBeLessThan(rank("Purchase"));
    expect(rank("Purchase")).toBeLessThan(rank("Expense"));
    expect(rank("Product")).toBeLessThan(rank("InventoryEntry"));
    expect(rank("InventoryEntry")).toBeLessThan(rank("InventoryStockCare"));
    expect(rank("InventoryEntry")).toBeLessThan(rank("InventoryTagTask"));
  });

  it("declares mergeUndo capability once in entityRoster", () => {
    expect(entityRoster.vendor.mergeUndo).toBe(true);
    expect(entityRoster.product.mergeUndo).toBe(true);
    expect(entityRoster.purchase.mergeUndo).toBe(true);
    expect(entityRoster.financialTransaction.mergeUndo).toBe(true);
    expect(entityRoster.ingredient.merge).toBe(true);
    expect(entityRoster.ingredient.mergeUndo).toBe(false);
  });
});
