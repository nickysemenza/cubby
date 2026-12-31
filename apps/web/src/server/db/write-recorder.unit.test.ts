import { entityRoster } from "@cubby/schemas/entity-roster";
import {
  dropWriteRecorderTriggersDdl,
  writeRecorderDesiredDdl,
  writeRecorderTriggerBatches,
} from "tooling/db-ddl/write-recorder-ddl";
import { describe, expect, it } from "vite-plus/test";

import {
  collapseWriteReceiptEntries,
  jsonbEqual,
  type WriteReceiptEntryRow,
} from "~/server/db/write-recorder";
import { buildDecisionUndoPlan } from "~/server/db/write-recorder-decisions";
import {
  allTriggeredWriteTables,
  assertAllSchemaTablesClassified,
  recordedWriteTables,
  WRITE_RECORDER_TABLE_CLASSIFICATION,
  writeRecorderIgnoredColumnsByTable,
} from "~/server/db/write-recorder-tables";

describe("write recorder classification, DDL, collapse, and capabilities", () => {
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

  it("emits changed-column trigger DDL, Decision insert/update trigger, and non-overlapping batches", () => {
    const recorded = recordedWriteTables();
    const triggered = allTriggeredWriteTables();
    const ddl = writeRecorderDesiredDdl();
    const drop = dropWriteRecorderTriggersDdl();

    expect(ddl).toContain(`CREATE OR REPLACE FUNCTION cubby_write_record()`);
    expect(ddl).toContain(`before_diff`);
    expect(ddl).toContain(`after_diff`);

    for (const { table } of recorded) {
      expect(ddl).toContain(
        `CREATE OR REPLACE TRIGGER "${table}_write_record" AFTER INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH ROW WHEN (current_setting('cubby.write_receipt', true) <> '')`,
      );
      expect(drop).toContain(
        `DROP TRIGGER IF EXISTS "${table}_write_record" ON "${table}";`,
      );
    }
    // Decision is append-only: records INSERT + physical rekey UPDATE, never DELETE.
    expect(ddl).toContain(
      `CREATE OR REPLACE TRIGGER "Decision_write_record" AFTER INSERT OR UPDATE ON "Decision" FOR EACH ROW WHEN (current_setting('cubby.write_receipt', true) <> '')`,
    );
    expect(ddl).not.toContain(`"AuditLog_write_record"`);
    expect(ddl).not.toContain(`"SearchDocument_write_record"`);

    // Split migration batches partition every triggered table exactly once.
    const batches = writeRecorderTriggerBatches();
    const batchedTables = batches.flatMap((b) => b.tables.map((t) => t.table));
    expect(batchedTables.sort()).toEqual(triggered.map((t) => t.table).sort());
    expect(new Set(batchedTables).size).toBe(triggered.length);
  });

  it("discovers declared recordSource derived columns to ignore on undo check", () => {
    const ignored = writeRecorderIgnoredColumnsByTable();
    expect(ignored.get("Recipe")?.has("totals")).toBe(true);
  });

  it("collapses changed-column UPDATE diffs, INSERT+UPDATE, UPDATE+DELETE, and no-ops", () => {
    const receiptId = "00000000-0000-4000-8000-000000000001";
    const entries: WriteReceiptEntryRow[] = [
      // Multi-update with changed columns only: first-wins before, last-wins after
      {
        receiptId,
        seq: 1,
        tableName: "Vendor",
        pk: { id: "v1" },
        op: "UPDATE",
        before: { aliases: [], website: null },
        after: { aliases: ["B"], website: "https://one.example" },
      },
      {
        receiptId,
        seq: 2,
        tableName: "Vendor",
        pk: { id: "v1" },
        op: "UPDATE",
        before: { aliases: ["B"], website: "https://one.example" },
        after: { aliases: ["B", "C"], website: null },
      },
      // Insert then update folds into final inserted row
      {
        receiptId,
        seq: 3,
        tableName: "Price",
        pk: { id: "p1" },
        op: "INSERT",
        before: null,
        after: { id: "p1", amount: 100, notes: "init" },
      },
      {
        receiptId,
        seq: 4,
        tableName: "Price",
        pk: { id: "p1" },
        op: "UPDATE",
        before: { notes: "init" },
        after: { notes: "final" },
      },
      // Update then delete overlays first-wins pre-merge columns onto deleted row
      {
        receiptId,
        seq: 5,
        tableName: "Expense",
        pk: { id: "e-del" },
        op: "UPDATE",
        before: { notes: "original" },
        after: { notes: "mutated" },
      },
      {
        receiptId,
        seq: 6,
        tableName: "Expense",
        pk: { id: "e-del" },
        op: "DELETE",
        before: { id: "e-del", notes: "mutated", cost: 500 },
        after: null,
      },
      // Insert then delete collapses to no-op
      {
        receiptId,
        seq: 7,
        tableName: "Expense",
        pk: { id: "e-temp" },
        op: "INSERT",
        before: null,
        after: { id: "e-temp", cost: 100 },
      },
      {
        receiptId,
        seq: 8,
        tableName: "Expense",
        pk: { id: "e-temp" },
        op: "DELETE",
        before: { id: "e-temp", cost: 100 },
        after: null,
      },
      // Append-only AuditLog is ignored by recorded row collapse
      {
        receiptId,
        seq: 9,
        tableName: "AuditLog",
        pk: { id: "a1" },
        op: "INSERT",
        before: null,
        after: { id: "a1" },
      },
    ];

    const collapsed = collapseWriteReceiptEntries(entries);
    expect(collapsed).toHaveLength(3);

    const vendorChange = collapsed.find((c) => c.tableName === "Vendor");
    // `website` returned to null so it is dropped; only `aliases` remains.
    expect(vendorChange).toMatchObject({
      netOp: "update",
      firstBefore: { aliases: [] },
      lastAfter: { aliases: ["B", "C"] },
    });

    const priceChange = collapsed.find((c) => c.tableName === "Price");
    expect(priceChange).toMatchObject({
      netOp: "insert",
      firstBefore: null,
      lastAfter: { id: "p1", amount: 100, notes: "final" },
    });

    const expenseChange = collapsed.find((c) => c.tableName === "Expense");
    expect(expenseChange).toMatchObject({
      netOp: "delete",
      firstBefore: { id: "e-del", notes: "original", cost: 500 },
      lastAfter: null,
    });
  });

  it("separates physical Decision updates from inserted Decision slots", () => {
    const plan = buildDecisionUndoPlan(
      [
        {
          seq: 1,
          pk: { id: "d-rekey" },
          op: "UPDATE",
          before: { subject: "order:old-v:100" },
          after: { subject: "order:new-v:100" },
        },
        {
          seq: 2,
          pk: { id: "d-ins" },
          op: "INSERT",
          before: null,
          after: {
            id: "d-ins",
            channel: "identity",
            subject: "vendor:a",
            slot: "vendor:b",
            kind: "same",
          },
        },
      ],
      jsonbEqual,
    );
    expect(plan.physicalUpdates).toHaveLength(1);
    expect(plan.physicalUpdates[0]).toMatchObject({
      id: "d-rekey",
      firstBefore: { subject: "order:old-v:100" },
      lastAfter: { subject: "order:new-v:100" },
    });
    expect(plan.insertedSlots).toHaveLength(1);
    expect(plan.insertedSlots[0]?.lastDecisionId).toBe("d-ins");
  });

  it("declares mergeUndo capability once in entityRoster", () => {
    expect(entityRoster.vendor.mergeUndo).toBe(true);
    expect(entityRoster.product.mergeUndo).toBe(true);
    expect(entityRoster.financialTransaction.mergeUndo).toBe(true);
    expect(entityRoster.ingredient.merge).toBe(true);
    expect(entityRoster.ingredient.mergeUndo).toBe(false);
  });
});
