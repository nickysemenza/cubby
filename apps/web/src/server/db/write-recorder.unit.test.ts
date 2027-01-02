import { type ActorContext, buildActorContext } from "@cubby/schemas/context";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { userId } from "@cubby/schemas/identifiers";
import { sql, type SQL } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import {
  dropWriteRecorderTriggersDdl,
  writeRecorderDesiredDdl,
} from "tooling/db-ddl/write-recorder-ddl";
import { describe, expect, it } from "vite-plus/test";

import type { DrizzleTransaction } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
  browserOrderLocator,
  browserProductEvidence,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import {
  googleCalendarEvent,
  googleCalendarOccurrence,
  googleCalendarSource,
  googleCalendarSync,
  googleCalendarSyncReceipt,
} from "~/server/db/google-calendar-schema";
import { inspectWriteReceiptUndo } from "~/server/db/write-recorder";
import {
  applyDecisionUndo,
  checkDecisionUndoPlan,
  sqlJsonColumnDiffPredicate,
  sqlJsonRestoreValueExpr,
  verifyRestoredDecisions,
  writeRecorderActorFields,
} from "~/server/db/write-recorder-decisions";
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

describe("write recorder SQL and actor characterization", () => {
  const dialect = new PgDialect();
  const receiptId = "00000000-0000-4000-8000-000000000001";
  const decisionRowId = "00000000-0000-4000-8000-000000000002";
  const survivorId = "00000000-0000-4000-8000-000000000003";
  const donorId = "00000000-0000-4000-8000-000000000004";
  const actorUserId = userId.parse("user-1");

  const normalizeSql = (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    return {
      sql: compiled.sql.replace(/\s+/g, " ").trim(),
      params: compiled.params,
    };
  };

  it("emits JSONB SQL-NULL vs JSON-null diff predicates in checkDecisionUndoPlan and verifyRestoredDecisions", async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const fakeTx = {
      execute: async (query: SQL) => {
        const compiled = normalizeSql(query);
        captured.push(compiled);
        if (compiled.sql.includes(`AS "badCount"`)) {
          return { rows: [{ badCount: 0 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as DrizzleTransaction;

    const plan = {
      physicalUpdateIds: [decisionRowId],
      physicalGroups: [{ columns: ["value", "subject"], ids: [decisionRowId] }],
      physicalRows: [],
      sealedSlots: [],
      allInsertedIds: [],
      allLockSlots: [],
    };

    const checkConflicts = await checkDecisionUndoPlan(
      fakeTx,
      receiptId,
      1,
      plan,
      { forUpdate: false },
    );
    expect(checkConflicts).toEqual([]);
    const checkSql = captured[0]!.sql;
    expect(checkSql).toContain("WHEN col = 'value' THEN");
    expect(checkSql).toContain("'value' = ANY(c.after_jnulls)");
    expect(checkSql).toContain("THEN d.value IS DISTINCT FROM 'null'::jsonb");
    expect(checkSql).toContain(
      "WHEN (c.last_after -> 'value') = 'null'::jsonb THEN d.value IS NOT NULL",
    );
    expect(checkSql).toContain(
      "ELSE d.value IS DISTINCT FROM (c.last_after -> 'value')",
    );
    expect(checkSql).toContain(
      "ELSE (to_jsonb(d) -> col) IS DISTINCT FROM (c.last_after -> col)",
    );

    captured.length = 0;
    const verifyConflicts = await verifyRestoredDecisions(
      fakeTx,
      receiptId,
      plan,
      [],
      [],
    );
    expect(verifyConflicts).toEqual([]);
    const verifySql = captured[0]!.sql;
    expect(verifySql).toContain("WHEN col = 'value' THEN");
    expect(verifySql).toContain("'value' = ANY(c.before_jnulls)");
    expect(verifySql).toContain("THEN d.value IS DISTINCT FROM 'null'::jsonb");
    expect(verifySql).toContain(
      "WHEN (c.first_before -> 'value') = 'null'::jsonb THEN d.value IS NOT NULL",
    );
    expect(verifySql).toContain(
      "ELSE d.value IS DISTINCT FROM (c.first_before -> 'value')",
    );
  });

  it("emits JSONB SQL-NULL vs JSON-null restore CASE and maps actors in applyDecisionUndo", async () => {
    const cases: Array<{
      actor?: ActorContext;
      expectedKind: string;
      expectedId: string | null;
    }> = [
      { actor: undefined, expectedKind: "system", expectedId: null },
      {
        actor: buildActorContext(actorUserId, "system", {
          agentId: "agent-sys",
        }),
        expectedKind: "system",
        expectedId: "agent-sys",
      },
      {
        actor: buildActorContext(actorUserId, "mcp", { agentId: "agent-1" }),
        expectedKind: "agent",
        expectedId: "agent-1",
      },
      {
        actor: buildActorContext(actorUserId, "web"),
        expectedKind: "member",
        expectedId: actorUserId,
      },
    ];

    for (const testCase of cases) {
      const captured: Array<{ sql: string; params: unknown[] }> = [];
      const fakeTx = {
        execute: async (query: SQL) => {
          const compiled = normalizeSql(query);
          captured.push(compiled);
          if (compiled.sql.startsWith(`UPDATE "Decision"`)) {
            return { rows: [], rowCount: 1 };
          }
          if (compiled.sql.includes(`INSERT INTO "Decision"`)) {
            return {
              rows: [
                {
                  subject: `vendor:${donorId}`,
                  channel: "identity",
                  slot: `vendor:${survivorId}`,
                  appendedId: "00000000-0000-4000-8000-000000000009",
                },
              ],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as DrizzleTransaction;

      const result = await applyDecisionUndo(
        fakeTx,
        receiptId,
        {
          physicalUpdateIds: [decisionRowId],
          physicalGroups: [
            { columns: ["value", "subject"], ids: [decisionRowId] },
          ],
          physicalRows: [],
          sealedSlots: [],
          allInsertedIds: [],
          allLockSlots: [],
        },
        [{ entityKind: "vendor", survivorId, donorId }],
        testCase.actor,
      );

      expect(result.restoredPhysical).toBe(1);
      expect(result.appendedDecisions).toBe(1);

      const updateQuery = captured.find((q) =>
        q.sql.startsWith(`UPDATE "Decision"`),
      );
      expect(updateQuery?.sql).toContain(
        `"value" = CASE WHEN 'value' = ANY(src.before_jnulls) THEN 'null'::jsonb WHEN (src.first_before -> 'value') = 'null'::jsonb THEN NULL::jsonb ELSE (src.first_before -> 'value') END`,
      );
      expect(updateQuery?.sql).toContain(`"subject" = pop."subject"`);

      const insertQuery = captured.find((q) =>
        q.sql.includes(`INSERT INTO "Decision"`),
      );
      expect(insertQuery?.params).toContain(testCase.expectedKind);
      expect(insertQuery?.params).toContain(testCase.expectedId);
    }
  });

  it("emits soft-delete phase classification and JSONB null-aware diff SQL in inspectWriteReceiptUndo", async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = [];
    const fakeTx = {
      execute: async (query: SQL) => {
        const compiled = normalizeSql(query);
        captured.push(compiled);
        if (compiled.sql.includes(`FROM "WriteReceipt" WHERE id =`)) {
          return {
            rows: [
              {
                id: receiptId,
                seq: 1,
                recorderVersion: 1,
                createdAt: new Date("2026-01-01T00:00:00.000Z"),
                sealedAt: new Date("2026-01-01T00:00:01.000Z"),
                undoneAt: null,
                undoneByReceiptId: null,
                section: "merge",
                entityKind: "vendor",
                survivorId,
                donorIds: [donorId],
                entryCount: 1,
                referenceDigest: {
                  version: 1,
                  targets: [],
                  dependentScopes: [],
                  rows: [],
                },
                sealedDecisions: [],
              },
            ],
            rowCount: 1,
          };
        }
        if (
          compiled.sql.includes(
            `SELECT count(*)::int AS cnt FROM "WriteReceiptEntry"`,
          )
        ) {
          return { rows: [{ cnt: 1 }], rowCount: 1 };
        }
        if (
          compiled.sql.includes(
            `SELECT DISTINCT "tableName" FROM "WriteReceiptEntry"`,
          )
        ) {
          return { rows: [{ tableName: "Vendor" }], rowCount: 1 };
        }
        if (
          compiled.sql.includes(`cubby_write_receipt_collapse`) &&
          compiled.sql.includes(`AS phase`)
        ) {
          return {
            rows: [
              {
                netOp: "update",
                phase: "live_update",
                changedCols: ["agentHints"],
                rowCount: 1,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as DrizzleTransaction;

    const inspection = await inspectWriteReceiptUndo(fakeTx, receiptId);
    expect(inspection.status).toBe("undoable");

    const phaseQuery = captured.find((q) => q.sql.includes(`AS phase`));
    expect(phaseQuery?.sql).toContain(
      `WHEN (first_before ->> 'deletedAt') IS NOT NULL AND (last_after ->> 'deletedAt') IS NULL THEN 'vacate_soft_delete'`,
    );
    expect(phaseQuery?.sql).toContain(
      `WHEN (first_before ->> 'deletedAt') IS NULL AND (last_after ->> 'deletedAt') IS NOT NULL THEN 'revive_soft_delete'`,
    );

    const driftQuery = captured.find((q) =>
      q.sql.includes(`AS "mismatchedCols"`),
    );
    expect(driftQuery?.sql).toContain(
      `= ANY(c.after_jnulls)) THEN t."agentHints" IS DISTINCT FROM 'null'::jsonb`,
    );
    expect(driftQuery?.sql).toContain(
      `= 'null'::jsonb THEN t."agentHints" IS NOT NULL`,
    );
    expect(driftQuery?.sql).toContain(
      `ELSE t."agentHints" IS DISTINCT FROM (c.last_after ->`,
    );
  });

  it("maps actor fields and builds JSON/JSONB diff and restore SQL via shared helpers", () => {
    expect(writeRecorderActorFields(undefined)).toEqual({
      actorKind: null,
      actorId: null,
    });
    expect(writeRecorderActorFields(undefined, "system")).toEqual({
      actorKind: "system",
      actorId: null,
    });
    expect(
      writeRecorderActorFields(
        buildActorContext(actorUserId, "system", { agentId: "agent-sys" }),
      ),
    ).toEqual({ actorKind: "system", actorId: "agent-sys" });
    expect(
      writeRecorderActorFields(
        buildActorContext(actorUserId, "mcp", { agentId: "agent-1" }),
      ),
    ).toEqual({ actorKind: "agent", actorId: "agent-1" });
    expect(
      writeRecorderActorFields(buildActorContext(actorUserId, "web")),
    ).toEqual({ actorKind: "member", actorId: actorUserId });

    const jsonDiff = normalizeSql(
      sqlJsonColumnDiffPredicate({
        columnValue: sql`t."payload"::jsonb`,
        rawColumn: sql`t."payload"`,
        columnKey: sql`${"payload"}::text`,
        jsonCol: "c.first_before",
        jnullsCol: "c.before_jnulls",
      }),
    );
    expect(jsonDiff.sql).toBe(
      `(CASE WHEN ($1::text = ANY(c.before_jnulls)) THEN t."payload"::jsonb IS DISTINCT FROM 'null'::jsonb WHEN (c.first_before -> $2::text) = 'null'::jsonb THEN t."payload" IS NOT NULL ELSE t."payload"::jsonb IS DISTINCT FROM (c.first_before -> $3::text) END)`,
    );
    expect(jsonDiff.params).toEqual(["payload", "payload", "payload"]);

    const jsonRestore = normalizeSql(
      sqlJsonRestoreValueExpr({
        columnKey: sql`${"payload"}`,
        collapseAlias: "c",
        type: "json",
      }),
    );
    expect(jsonRestore.sql).toBe(
      `CASE WHEN $1 = ANY(c.before_jnulls) THEN 'null'::json WHEN (c.first_before -> $2) = 'null'::jsonb THEN NULL::json ELSE (c.first_before -> $3)::text::json END`,
    );
    expect(jsonRestore.params).toEqual(["payload", "payload", "payload"]);
  });

  it("preserves exact FK constraint names for browser-companion and google-calendar schemas", () => {
    const inspectFks = (
      tables: readonly Parameters<typeof getTableConfig>[0][],
    ) =>
      tables.flatMap((table) => {
        const cfg = getTableConfig(table);
        return cfg.foreignKeys.map((fk) => {
          const ref = fk.reference();
          return {
            table: cfg.name,
            name: fk.getName(),
            columns: ref.columns.map((c) => c.name),
            foreignTable: getTableConfig(ref.foreignTable).name,
            foreignColumns: ref.foreignColumns.map((c) => c.name),
            onDelete: fk.onDelete ?? null,
          };
        });
      });

    expect(
      inspectFks([
        browserCompanionGrant,
        browserMediaReservation,
        browserOrderLocator,
        browserProductEvidence,
        browserAgentCommand,
        browserRepairProposal,
      ]),
    ).toEqual([
      {
        table: "BrowserCompanionGrant",
        name: "BrowserCompanionGrant_userId_user_id_fk",
        columns: ["userId"],
        foreignTable: "user",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserCompanionGrant",
        name: "BrowserCompanionGrant_ledgerPartyId_LedgerParty_id_fk",
        columns: ["ledgerPartyId"],
        foreignTable: "LedgerParty",
        foreignColumns: ["id"],
        onDelete: "no action",
      },
      {
        table: "BrowserMediaReservation",
        name: "BrowserMediaReservation_userId_user_id_fk",
        columns: ["userId"],
        foreignTable: "user",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserMediaReservation",
        name: "BrowserMediaReservation_ledgerPartyId_LedgerParty_id_fk",
        columns: ["ledgerPartyId"],
        foreignTable: "LedgerParty",
        foreignColumns: ["id"],
        onDelete: "no action",
      },
      {
        table: "BrowserMediaReservation",
        name: "BrowserMediaReservation_grantId_BrowserCompanionGrant_id_fk",
        columns: ["grantId"],
        foreignTable: "BrowserCompanionGrant",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserOrderLocator",
        name: "BrowserOrderLocator_ledgerPartyId_LedgerParty_id_fk",
        columns: ["ledgerPartyId"],
        foreignTable: "LedgerParty",
        foreignColumns: ["id"],
        onDelete: "no action",
      },
      {
        table: "BrowserOrderLocator",
        name: "BrowserOrderLocator_vendorId_Vendor_id_fk",
        columns: ["vendorId"],
        foreignTable: "Vendor",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserOrderLocator",
        name: "BrowserOrderLocator_purchaseId_Purchase_id_fk",
        columns: ["purchaseId"],
        foreignTable: "Purchase",
        foreignColumns: ["id"],
        onDelete: "set null",
      },
      {
        table: "BrowserProductEvidence",
        name: "BrowserProductEvidence_ledgerPartyId_LedgerParty_id_fk",
        columns: ["ledgerPartyId"],
        foreignTable: "LedgerParty",
        foreignColumns: ["id"],
        onDelete: "no action",
      },
      {
        table: "BrowserProductEvidence",
        name: "BrowserProductEvidence_vendorId_Vendor_id_fk",
        columns: ["vendorId"],
        foreignTable: "Vendor",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserProductEvidence",
        name: "BrowserProductEvidence_productId_Product_id_fk",
        columns: ["productId"],
        foreignTable: "Product",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserAgentCommand",
        name: "BrowserAgentCommand_runId_Run_id_fk",
        columns: ["runId"],
        foreignTable: "Run",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserAgentCommand",
        name: "BrowserAgentCommand_ledgerPartyId_LedgerParty_id_fk",
        columns: ["ledgerPartyId"],
        foreignTable: "LedgerParty",
        foreignColumns: ["id"],
        onDelete: "no action",
      },
      {
        table: "BrowserAgentCommand",
        name: "BrowserAgentCommand_userId_user_id_fk",
        columns: ["userId"],
        foreignTable: "user",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserAgentCommand",
        name: "BrowserAgentCommand_targetGrantId_BrowserCompanionGrant_id_fk",
        columns: ["targetGrantId"],
        foreignTable: "BrowserCompanionGrant",
        foreignColumns: ["id"],
        onDelete: "set null",
      },
      {
        table: "BrowserAgentCommand",
        name: "BrowserAgentCommand_claimedByGrantId_BrowserCompanionGrant_id_f",
        columns: ["claimedByGrantId"],
        foreignTable: "BrowserCompanionGrant",
        foreignColumns: ["id"],
        onDelete: "set null",
      },
      {
        table: "BrowserRepairProposal",
        name: "BrowserRepairProposal_runId_Run_id_fk",
        columns: ["runId"],
        foreignTable: "Run",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserRepairProposal",
        name: "BrowserRepairProposal_purchaseId_Purchase_id_fk",
        columns: ["purchaseId"],
        foreignTable: "Purchase",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserRepairProposal",
        name: "BrowserRepairProposal_vendorAccountId_VendorAccount_id_fk",
        columns: ["vendorAccountId"],
        foreignTable: "VendorAccount",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserRepairProposal",
        name: "BrowserRepairProposal_productId_Product_id_fk",
        columns: ["productId"],
        foreignTable: "Product",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "BrowserRepairProposal",
        name: "BrowserRepairProposal_ledgerPartyId_LedgerParty_id_fk",
        columns: ["ledgerPartyId"],
        foreignTable: "LedgerParty",
        foreignColumns: ["id"],
        onDelete: "no action",
      },
      {
        table: "BrowserRepairProposal",
        name: "BrowserRepairProposal_userId_user_id_fk",
        columns: ["userId"],
        foreignTable: "user",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
    ]);

    expect(
      inspectFks([
        googleCalendarSource,
        googleCalendarSync,
        googleCalendarEvent,
        googleCalendarOccurrence,
        googleCalendarSyncReceipt,
      ]),
    ).toEqual([
      {
        table: "GoogleCalendarSource",
        name: "GoogleCalendarSource_accountId_account_id_fk",
        columns: ["accountId"],
        foreignTable: "account",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "GoogleCalendarSource",
        name: "GoogleCalendarSource_memberId_LedgerParty_id_fk",
        columns: ["memberId"],
        foreignTable: "LedgerParty",
        foreignColumns: ["id"],
        onDelete: "set null",
      },
      {
        table: "GoogleCalendarSync",
        name: "GoogleCalendarSync_sourceId_GoogleCalendarSource_id_fk",
        columns: ["sourceId"],
        foreignTable: "GoogleCalendarSource",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "GoogleCalendarEvent",
        name: "GoogleCalendarEvent_sourceId_GoogleCalendarSource_id_fk",
        columns: ["sourceId"],
        foreignTable: "GoogleCalendarSource",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "GoogleCalendarOccurrence",
        name: "GoogleCalendarOccurrence_sourceId_GoogleCalendarSource_id_fk",
        columns: ["sourceId"],
        foreignTable: "GoogleCalendarSource",
        foreignColumns: ["id"],
        onDelete: "cascade",
      },
      {
        table: "GoogleCalendarSyncReceipt",
        name: "GoogleCalendarSyncReceipt_accountId_account_id_fk",
        columns: ["accountId"],
        foreignTable: "account",
        foreignColumns: ["id"],
        onDelete: "set null",
      },
      {
        table: "GoogleCalendarSyncReceipt",
        name: "GoogleCalendarSyncReceipt_sourceId_GoogleCalendarSource_id_fk",
        columns: ["sourceId"],
        foreignTable: "GoogleCalendarSource",
        foreignColumns: ["id"],
        onDelete: "set null",
      },
    ]);
  });
});
