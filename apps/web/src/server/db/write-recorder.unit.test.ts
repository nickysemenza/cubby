import {
  dropWriteRecorderTriggersDdl,
  writeRecorderDdl,
} from "tooling/db-ddl/write-recorder-ddl";
import { describe, expect, it } from "vite-plus/test";

import {
  collapseWriteReceiptEntries,
  type WriteReceiptEntryRow,
} from "~/server/db/write-recorder";
import {
  assertAllSchemaTablesClassified,
  recordedWriteTables,
  WRITE_RECORDER_TABLE_CLASSIFICATION,
  writeRecorderIgnoredColumnsByTable,
} from "~/server/db/write-recorder-tables";

describe("write recorder classification and DDL", () => {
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
  });

  it("emits one conditional row trigger per recorded table and matching drop DDL", () => {
    const recorded = recordedWriteTables();
    const ddl = writeRecorderDdl();
    const drop = dropWriteRecorderTriggersDdl();
    expect(ddl).toContain(`CREATE TABLE IF NOT EXISTS "WriteReceipt"`);
    expect(ddl).toContain(`CREATE TABLE IF NOT EXISTS "WriteReceiptEntry"`);
    expect(ddl).toContain(`CREATE OR REPLACE FUNCTION cubby_write_record()`);
    for (const { table } of recorded) {
      expect(ddl).toContain(
        `CREATE OR REPLACE TRIGGER "${table}_write_record" AFTER INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH ROW WHEN (current_setting('cubby.write_receipt', true) <> '')`,
      );
      expect(drop).toContain(
        `DROP TRIGGER IF EXISTS "${table}_write_record" ON "${table}";`,
      );
    }
    expect(ddl).not.toContain(`"AuditLog_write_record"`);
    expect(ddl).not.toContain(`"Decision_write_record"`);
    expect(ddl).not.toContain(`"SearchDocument_write_record"`);
  });

  it("discovers declared recordSource derived columns to ignore on undo check", () => {
    const ignored = writeRecorderIgnoredColumnsByTable();
    expect(ignored.get("Recipe")?.has("totals")).toBe(true);
  });

  it("collapses multiple writes per row and drops append-only tables and no-ops", () => {
    const receiptId = "00000000-0000-4000-8000-000000000001";
    const entries: WriteReceiptEntryRow[] = [
      // Multi-update collapse on Vendor
      {
        receiptId,
        seq: 1,
        tableName: "Vendor",
        pk: { id: "v1" },
        op: "UPDATE",
        before: { id: "v1", name: "A", aliases: [] },
        after: { id: "v1", name: "A", aliases: ["B"] },
      },
      {
        receiptId,
        seq: 2,
        tableName: "Vendor",
        pk: { id: "v1" },
        op: "UPDATE",
        before: { id: "v1", name: "A", aliases: ["B"] },
        after: { id: "v1", name: "A", aliases: ["B", "C"] },
      },
      // Insert then delete -> collapses to no-op
      {
        receiptId,
        seq: 3,
        tableName: "Expense",
        pk: { id: "e-temp" },
        op: "INSERT",
        before: null,
        after: { id: "e-temp", cost: 100 },
      },
      {
        receiptId,
        seq: 4,
        tableName: "Expense",
        pk: { id: "e-temp" },
        op: "DELETE",
        before: { id: "e-temp", cost: 100 },
        after: null,
      },
      // Append-only entry must never be rewritten
      {
        receiptId,
        seq: 5,
        tableName: "AuditLog",
        pk: { id: "a1" },
        op: "INSERT",
        before: null,
        after: { id: "a1" },
      },
    ];
    const collapsed = collapseWriteReceiptEntries(entries);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]).toMatchObject({
      tableName: "Vendor",
      pk: { id: "v1" },
      firstSeq: 1,
      lastSeq: 2,
      firstBefore: { id: "v1", name: "A", aliases: [] },
      lastAfter: { id: "v1", name: "A", aliases: ["B", "C"] },
    });
  });
});
