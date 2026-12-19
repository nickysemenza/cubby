import { type EntityId, parseEntityId } from "@cubby/schemas/identifiers";
import { sourceOccurrenceIdentityKind } from "@cubby/schemas/source-occurrence-fields";
import {
  recordSourceTransactionRecordsInput,
  type SourceTransactionRecordInput,
  type TransactionImportInput,
} from "@cubby/schemas/source-transaction-record";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import { eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db/database";
import {
  DERIVED_BROAD_ENTITY_ID,
  tableDirtyCompute,
} from "~/server/db/derived-write-schema";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  qualitySnapshot,
  sourceTransactionRecord,
  transactionImport,
  transactionImportRecord,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { insertEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  DERIVED_SOURCE_LOCK_PREFIX,
  withoutDerivedCapture,
} from "~/server/generic/derived/repo/write-capture";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { recordSourceTransactionRecords } from "./source-transaction-record";
import {
  type TransactionImportRecordUpsertRow,
  upsertTransactionImportRecords,
} from "./transaction-import-record-writer";

const COMPUTE = tableDirtyCompute("TransactionImportRecord");
const LOCK_KEY = `${DERIVED_SOURCE_LOCK_PREFIX}TransactionImportRecord`;

const statementRow = (
  id: string,
  statementDate = "2026-05-04",
): SourceTransactionRecordInput => ({
  accountDescriptor: "Synthetic card",
  statementDate,
  providerAmount: -12.5,
  merchant: "Synthetic merchant",
  rawDescription: "SYNTHETIC PURCHASE",
  sourceCategory: "Home",
  providerStatus: "posted",
  providerNotes: null,
  providerTransactionId: id,
  providerAccountId: "synthetic-account",
  providerData: { id, account_id: "synthetic-account" },
});

const coverage = (from: string, to: string) => ({
  account: "synthetic-account",
  from,
  to,
  visibility: "all" as const,
});

const importBatch = (
  fingerprint: string,
  rows: SourceTransactionRecordInput[],
  overrides: Partial<TransactionImportInput> & { complete?: boolean } = {},
) => {
  const { complete, ...importOverrides } = overrides;
  return recordSourceTransactionRecordsInput.parse({
    import: {
      source: "monarch",
      label: `Synthetic ${fingerprint}`,
      fingerprint,
      dateKind: "transaction",
      rowCountDeclared: rows.length,
      notes: null,
      ...importOverrides,
    },
    rows: rows.map((entry, index) => ({ rowPosition: index + 1, ...entry })),
    ...(complete ? { complete } : {}),
  });
};

type DirtyTargetRow = {
  entityId: string;
  op: string;
  columns: string[] | null;
  previous: Record<string, string[]> | null;
  dirtyAt: Date;
  version: number;
};

async function readMembershipDirtyTargets(
  db: Database,
): Promise<DirtyTargetRow[]> {
  const { rows } = await getDb(db).execute<{
    entityId: string;
    op: string;
    columns: string[] | null;
    previous: Record<string, string[]> | null;
    dirtyAt: Date;
    version: string | number;
  }>(sql`
    SELECT "entityId", op, columns, previous, "dirtyAt", version
    FROM "DerivedDirtyTarget"
    WHERE compute = ${COMPUTE}
    ORDER BY "entityId"
  `);
  return rows.map((r) => ({
    ...r,
    version: Number(r.version),
  }));
}

async function clearMembershipDirtyTargets(db: Database): Promise<void> {
  await getDb(db).execute(
    sql`DELETE FROM "DerivedDirtyTarget" WHERE compute = ${COMPUTE}`,
  );
}

async function rawTriggerOnlyUpsert(
  db: Database,
  memberships: readonly TransactionImportRecordUpsertRow[],
): Promise<{ statementRowId: string; importId: string }[]> {
  if (memberships.length === 0) return [];
  const payload = memberships.map((row) => ({
    importId: row.importId,
    statementRowId: row.statementRowId,
    rowPosition: row.rowPosition ?? null,
    requestFingerprint: row.requestFingerprint ?? null,
  }));
  const res = await getDb(db).execute<{
    statementRowId: string;
    importId: string;
  }>(sql`
    INSERT INTO "TransactionImportRecord" (
      "importId",
      "statementRowId",
      "rowPosition",
      "requestFingerprint"
    )
    SELECT
      v."importId",
      v."statementRowId",
      v."rowPosition",
      v."requestFingerprint"
    FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
      AS v(
        "importId" uuid,
        "statementRowId" uuid,
        "rowPosition" integer,
        "requestFingerprint" text
      )
    ON CONFLICT ("importId", "statementRowId") DO UPDATE SET
      "rowPosition" = COALESCE("TransactionImportRecord"."rowPosition", EXCLUDED."rowPosition")
    WHERE "TransactionImportRecord"."rowPosition" IS NULL
      AND EXCLUDED."rowPosition" IS NOT NULL
    RETURNING "statementRowId", "importId"
  `);
  return res.rows;
}

async function runThresholdCounterexamples(
  db: Database,
  executeUpsert: (
    rows: readonly TransactionImportRecordUpsertRow[],
  ) => Promise<unknown[]>,
  importIds: readonly EntityId<"transactionImport">[],
  observationIds: readonly EntityId<"sourceTransactionRecord">[],
): Promise<{
  broadEntityIds: string[];
  mixedCount: number;
  mixedHasBroad: boolean;
  overlappingImportIds: string[];
}> {
  const [import1, import2] = importIds as [
    EntityId<"transactionImport">,
    EntityId<"transactionImport">,
  ];

  // Counterexample 1: 1,001 inserted (importId, statementRowId) pairs covering
  // only 1,000 distinct observations must escalate to DERIVED_BROAD_ENTITY_ID.
  await getDb(db).delete(transactionImportRecord);
  await clearMembershipDirtyTargets(db);
  const pairs1001Across1000Obs: TransactionImportRecordUpsertRow[] = [
    ...observationIds.slice(0, 1000).map((statementRowId, index) => ({
      importId: import1,
      statementRowId,
      rowPosition: index + 1,
    })),
    {
      importId: import2,
      statementRowId: observationIds[0]!,
      rowPosition: 1,
    },
  ];
  const broadResult = await executeUpsert(pairs1001Across1000Obs);
  expect(broadResult).toHaveLength(1001);
  const broadDirty = await readMembershipDirtyTargets(db);
  expect(broadDirty).toEqual([
    expect.objectContaining({
      entityId: DERIVED_BROAD_ENTITY_ID,
      op: "insert",
      columns: null,
      previous: null,
    }),
  ]);

  // Counterexample 2: 1,000 inserted pairs + 1 position-fill update on another
  // observation (1,001 distinct observations total) must stay narrow (1,001
  // per-observation targets, NOT DERIVED_BROAD_ENTITY_ID) because insert and
  // update thresholds are evaluated independently.
  await getDb(db).delete(transactionImportRecord);
  await executeUpsert([
    {
      importId: import1,
      statementRowId: observationIds[1000]!,
      rowPosition: null,
    },
  ]);
  await clearMembershipDirtyTargets(db);

  const mixed1000Ins1Upd: TransactionImportRecordUpsertRow[] = [
    ...observationIds.slice(0, 1000).map((statementRowId, index) => ({
      importId: import1,
      statementRowId,
      rowPosition: index + 1,
    })),
    {
      importId: import1,
      statementRowId: observationIds[1000]!,
      rowPosition: 1001,
    },
  ];
  const mixedResult = await executeUpsert(mixed1000Ins1Upd);
  expect(mixedResult).toHaveLength(1001);
  const mixedDirty = await readMembershipDirtyTargets(db);
  expect(mixedDirty).toHaveLength(1001);
  expect(mixedDirty.some((r) => r.entityId === DERIVED_BROAD_ENTITY_ID)).toBe(
    false,
  );
  expect(mixedDirty.map((r) => r.entityId)).toEqual(observationIds.toSorted());
  expect(
    mixedDirty.every(
      (r) =>
        r.op === "insert" &&
        r.columns === null &&
        r.previous?.importId?.length === 1 &&
        r.previous.importId[0] === import1,
    ),
  ).toBe(true);

  // Overlapping insert + position-fill update on the same statementRowId in one
  // statement must coalesce both importIds cleanly into one dirty target row.
  await getDb(db).delete(transactionImportRecord);
  await executeUpsert([
    {
      importId: import1,
      statementRowId: observationIds[0]!,
      rowPosition: null,
    },
  ]);
  await clearMembershipDirtyTargets(db);
  const overlapping = await executeUpsert([
    {
      importId: import1,
      statementRowId: observationIds[0]!,
      rowPosition: 1,
    },
    {
      importId: import2,
      statementRowId: observationIds[0]!,
      rowPosition: 1,
    },
  ]);
  expect(overlapping).toHaveLength(2);
  const overlappingDirty = await readMembershipDirtyTargets(db);
  expect(overlappingDirty).toHaveLength(1);
  expect(overlappingDirty[0]).toMatchObject({
    entityId: observationIds[0]!,
    op: "insert",
    columns: null,
  });
  const overlappingImportIds =
    overlappingDirty[0]!.previous?.importId?.toSorted() ?? [];
  expect(overlappingImportIds).toEqual([import1, import2].toSorted());

  return {
    broadEntityIds: broadDirty.map((r) => r.entityId),
    mixedCount: mixedDirty.length,
    mixedHasBroad: mixedDirty.some(
      (r) => r.entityId === DERIVED_BROAD_ENTITY_ID,
    ),
    overlappingImportIds,
  };
}

async function listMembershipTriggersAndFunctions(db: Database) {
  const triggers = await getDb(db).execute<{ tgname: string }>(sql`
    SELECT t.tgname
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relname = 'TransactionImportRecord'
      AND NOT t.tgisinternal
      AND t.tgname LIKE 'TransactionImportRecord_derived_capture_%'
    ORDER BY t.tgname
  `);
  const functions = await getDb(db).execute<{ proname: string }>(sql`
    SELECT p.proname
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname LIKE 'derived_membership_%'
    ORDER BY p.proname
  `);
  return {
    triggers: triggers.rows.map((r) => r.tgname),
    functions: functions.rows.map((r) => r.proname),
  };
}

async function dropTransactionImportMembershipTriggers(
  db: Database,
): Promise<void> {
  await getDb(db).execute(
    sql.raw(`
      DROP TRIGGER IF EXISTS "TransactionImportRecord_derived_capture_insert" ON "TransactionImportRecord";
      DROP TRIGGER IF EXISTS "TransactionImportRecord_derived_capture_update" ON "TransactionImportRecord";
      DROP TRIGGER IF EXISTS "TransactionImportRecord_derived_capture_delete" ON "TransactionImportRecord";
      DROP FUNCTION IF EXISTS derived_membership_insert();
      DROP FUNCTION IF EXISTS derived_membership_update();
      DROP FUNCTION IF EXISTS derived_membership_delete();
    `),
  );
}

async function seedImportsAndObservations(
  db: Database,
  actor: Parameters<typeof recordSourceTransactionRecords>[2],
  count: { imports: number; observations: number },
): Promise<{
  importIds: EntityId<"transactionImport">[];
  observationIds: EntityId<"sourceTransactionRecord">[];
}> {
  const importIds: EntityId<"transactionImport">[] = [];
  for (let i = 0; i < count.imports; i += 1) {
    const receipt = await recordSourceTransactionRecords(
      db,
      importBatch(`seed-import-${i}-${crypto.randomUUID()}`, [
        statementRow(`seed-row-${i}-${crypto.randomUUID()}`),
      ]),
      actor,
    );
    if (!receipt.batchId) throw new Error("Expected seeded import batchId");
    importIds.push(receipt.batchId);
  }
  const existingRows = await getDb(db)
    .select({ id: sourceTransactionRecord.id })
    .from(sourceTransactionRecord);
  const observationIds: EntityId<"sourceTransactionRecord">[] =
    existingRows.map((r) => r.id);

  const missing = count.observations - observationIds.length;
  if (missing > 0) {
    const baseImportId = importIds[0]!;
    const usedCodes = new Set<string>();
    const identities: {
      id: EntityId<"sourceTransactionRecord">;
      kind: "sourceTransactionRecord";
      shortcode: string;
    }[] = [];
    for (let i = 0; i < missing; i += 1) {
      let shortcode = generateShortcode("sourceTransactionRecord");
      while (usedCodes.has(shortcode)) {
        shortcode = generateShortcode("sourceTransactionRecord");
      }
      usedCodes.add(shortcode);
      identities.push({
        id: parseEntityId("sourceTransactionRecord", crypto.randomUUID()),
        kind: "sourceTransactionRecord",
        shortcode,
      });
    }
    await insertEntityIdentities(db, identities);
    const bulkPayload = identities.map((identity, idx) => ({
      id: identity.id,
      shortcode: identity.shortcode,
      factFingerprint: `synthetic-bulk-fp-${idx}-${identity.id}`,
      providerIdentity: `synthetic-bulk-provider-${idx}-${identity.id}`,
    }));
    await getDb(db).execute(sql`
      INSERT INTO "SourceTransactionRecord" (
        "id",
        "shortcode",
        "eventId",
        "identityKind",
        "identityScope",
        "providerIdentity",
        "factFingerprint",
        "batchId",
        "source",
        "accountDescriptor",
        "statementDate",
        "amountMinor",
        "providerAmountMinor",
        "rawDescription"
      )
      SELECT
        v."id",
        v."shortcode",
        v."id",
        ${sqlEnumConstant(sourceOccurrenceIdentityKind, "provider")},
        'provider:monarch',
        v."providerIdentity",
        v."factFingerprint",
        ${baseImportId}::uuid,
        'monarch',
        'Synthetic bulk account',
        DATE '2026-05-04',
        100,
        -100,
        'SYNTHETIC BULK ROW'
      FROM jsonb_to_recordset(${JSON.stringify(bulkPayload)}::jsonb)
        AS v(
          "id" uuid,
          "shortcode" text,
          "factFingerprint" text,
          "providerIdentity" text
        )
    `);
    for (const identity of identities) {
      observationIds.push(identity.id);
    }
  }

  // Clear existing memberships & dirty targets so tests isolate upsertTransactionImportRecords.
  await getDb(db).delete(transactionImportRecord);
  await clearMembershipDirtyTargets(db);

  return {
    importIds,
    observationIds: observationIds.slice(0, count.observations),
  };
}

describe("TransactionImportRecord writer — C2f-1 online handoff (triggers still active)", () => {
  const ctx = withTestDb();

  it("maintains exact idempotent DerivedDirtyTarget parity alongside active SQL triggers", async () => {
    const catalog = await listMembershipTriggersAndFunctions(ctx.db);
    expect(catalog.triggers).toEqual([
      "TransactionImportRecord_derived_capture_delete",
      "TransactionImportRecord_derived_capture_insert",
      "TransactionImportRecord_derived_capture_update",
    ]);
    expect(catalog.functions).toEqual([
      "derived_membership_delete",
      "derived_membership_insert",
      "derived_membership_update",
    ]);

    const { importIds, observationIds } = await seedImportsAndObservations(
      ctx.db,
      ctx.actor,
      { imports: 2, observations: 2 },
    );
    const [import1, import2] = importIds as [
      EntityId<"transactionImport">,
      EntityId<"transactionImport">,
    ];
    const [obs1, obs2] = observationIds as [
      EntityId<"sourceTransactionRecord">,
      EntityId<"sourceTransactionRecord">,
    ];

    // 1. Insert fires BOTH app CTE and AFTER INSERT trigger; PK coalescing
    //    must yield a single row per statementRowId with deduplicated importId.
    const inserted = await upsertTransactionImportRecords(ctx.db, [
      {
        importId: import1,
        statementRowId: obs1,
        rowPosition: null,
        requestFingerprint: "fp-c2f1-a",
      },
      {
        importId: import1,
        statementRowId: obs2,
        rowPosition: 2,
        requestFingerprint: "fp-c2f1-a",
      },
    ]);
    expect(inserted).toHaveLength(2);

    const afterInsert = await readMembershipDirtyTargets(ctx.db);
    expect(afterInsert).toHaveLength(2);
    const obs1Row = afterInsert.find((r) => r.entityId === obs1);
    const obs2Row = afterInsert.find((r) => r.entityId === obs2);
    expect(obs1Row).toMatchObject({
      entityId: obs1,
      op: "insert",
      columns: null,
      previous: { importId: [import1] },
    });
    expect(obs2Row).toMatchObject({
      entityId: obs2,
      op: "insert",
      columns: null,
      previous: { importId: [import1] },
    });

    // Backdate dirtyAt to verify LEAST("dirtyAt") preserves the earliest timestamp
    // across subsequent app CTE + trigger double-writes.
    await getDb(ctx.db).execute(sql`
      UPDATE "DerivedDirtyTarget"
      SET "dirtyAt" = "dirtyAt" - interval '15 seconds'
      WHERE compute = ${COMPUTE} AND "entityId" = ${obs1}::uuid
    `);
    const [backdatedObs1] = (await readMembershipDirtyTargets(ctx.db)).filter(
      (r) => r.entityId === obs1,
    );
    if (!backdatedObs1) throw new Error("Expected backdated dirty target");

    // 2. Fill-in rowPosition (NULL -> 1) fires BOTH app CTE and AFTER UPDATE trigger.
    const updated = await upsertTransactionImportRecords(ctx.db, [
      {
        importId: import1,
        statementRowId: obs1,
        rowPosition: 1,
        requestFingerprint: "fp-c2f1-b",
      },
    ]);
    expect(updated).toEqual([{ statementRowId: obs1, importId: import1 }]);

    const afterUpdate = await readMembershipDirtyTargets(ctx.db);
    expect(afterUpdate).toHaveLength(2);
    const obs1AfterUpdate = afterUpdate.find((r) => r.entityId === obs1);
    expect(obs1AfterUpdate).toMatchObject({
      entityId: obs1,
      op: "insert",
      columns: null,
      previous: { importId: [import1] },
      dirtyAt: backdatedObs1.dirtyAt,
    });
    expect(obs1AfterUpdate!.version).toBeGreaterThan(backdatedObs1.version);

    // 3. True conflict no-op (rowPosition already non-null) must NOT dirty or advance version.
    const noop = await upsertTransactionImportRecords(ctx.db, [
      {
        importId: import1,
        statementRowId: obs1,
        rowPosition: 99,
        requestFingerprint: "fp-c2f1-c",
      },
    ]);
    expect(noop).toEqual([]);
    const obs1AfterNoop = (await readMembershipDirtyTargets(ctx.db)).find(
      (r) => r.entityId === obs1,
    );
    expect(obs1AfterNoop?.version).toBe(obs1AfterUpdate!.version);

    // 4. Adding a second import for obs1 merges previous.importId without duplicates
    //    and preserves the earliest dirtyAt.
    await upsertTransactionImportRecords(ctx.db, [
      {
        importId: import2,
        statementRowId: obs1,
        rowPosition: 1,
        requestFingerprint: "fp-c2f1-d",
      },
    ]);
    const obs1AfterSecondImport = (
      await readMembershipDirtyTargets(ctx.db)
    ).find((r) => r.entityId === obs1);
    expect(obs1AfterSecondImport?.previous?.importId?.toSorted()).toEqual(
      [import1, import2].toSorted(),
    );
    expect(obs1AfterSecondImport?.dirtyAt).toEqual(backdatedObs1.dirtyAt);
  });

  it("matches broad threshold counterexamples identically in triggers-only and both-active rollout states", async () => {
    const { importIds, observationIds } = await seedImportsAndObservations(
      ctx.db,
      ctx.actor,
      { imports: 2, observations: 1001 },
    );

    // State 1: triggers only (legacy direct SQL upsert with active SQL triggers)
    const triggersOnly = await runThresholdCounterexamples(
      ctx.db,
      (rows) => rawTriggerOnlyUpsert(ctx.db, rows),
      importIds,
      observationIds,
    );

    // State 2: both active (C2f-1 online handoff: app-owned CTE + active SQL triggers)
    const bothActive = await runThresholdCounterexamples(
      ctx.db,
      (rows) => upsertTransactionImportRecords(ctx.db, rows),
      importIds,
      observationIds,
    );

    expect(bothActive).toEqual(triggersOnly);
  });
});

describe("TransactionImportRecord writer — C2f-2 simulation (triggers & functions dropped)", () => {
  const ctx = withTestDb();
  let queue: ReturnType<typeof captureBackgroundQueue>;

  beforeEach(async () => {
    queue = captureBackgroundQueue();
    await dropTransactionImportMembershipTriggers(ctx.db);
    const remaining = await listMembershipTriggersAndFunctions(ctx.db);
    if (remaining.triggers.length > 0 || remaining.functions.length > 0) {
      throw new Error(
        `Expected membership triggers/functions to be dropped: ${JSON.stringify(remaining)}`,
      );
    }
  });

  afterEach(() => {
    queue.restore();
  });

  it("handles insert, conflict no-op (zero dirty target), and rowPosition fill-in update", async () => {
    const { importIds, observationIds } = await seedImportsAndObservations(
      ctx.db,
      ctx.actor,
      { imports: 1, observations: 1 },
    );
    const import1 = importIds[0]!;
    const obs1 = observationIds[0]!;

    // Initial insert with rowPosition: null
    const first = await upsertTransactionImportRecords(ctx.db, [
      {
        importId: import1,
        statementRowId: obs1,
        rowPosition: null,
        requestFingerprint: "fp-1",
      },
    ]);
    expect(first).toEqual([{ statementRowId: obs1, importId: import1 }]);
    expect(await readMembershipDirtyTargets(ctx.db)).toEqual([
      expect.objectContaining({
        entityId: obs1,
        op: "insert",
        columns: null,
        previous: { importId: [import1] },
      }),
    ]);

    // Conflict no-op (rowPosition still null) -> returns [] and writes 0 dirty targets
    await clearMembershipDirtyTargets(ctx.db);
    const noopNull = await upsertTransactionImportRecords(ctx.db, [
      {
        importId: import1,
        statementRowId: obs1,
        rowPosition: null,
        requestFingerprint: "fp-2",
      },
    ]);
    expect(noopNull).toEqual([]);
    expect(await readMembershipDirtyTargets(ctx.db)).toEqual([]);

    // Fill-in update (NULL -> 7) -> updates rowPosition and captures dirty target
    const fillIn = await upsertTransactionImportRecords(ctx.db, [
      {
        importId: import1,
        statementRowId: obs1,
        rowPosition: 7,
        requestFingerprint: "fp-3",
      },
    ]);
    expect(fillIn).toEqual([{ statementRowId: obs1, importId: import1 }]);
    const [stored] = await getDb(ctx.db)
      .select()
      .from(transactionImportRecord)
      .where(eq(transactionImportRecord.statementRowId, obs1));
    expect(stored?.rowPosition).toBe(7);
    expect(await readMembershipDirtyTargets(ctx.db)).toEqual([
      expect.objectContaining({
        entityId: obs1,
        op: "insert",
        columns: null,
        previous: { importId: [import1] },
      }),
    ]);

    // Second conflict no-op (existing rowPosition non-null) -> preserves 7 and writes 0 dirty targets
    await clearMembershipDirtyTargets(ctx.db);
    const noopNonNull = await upsertTransactionImportRecords(ctx.db, [
      {
        importId: import1,
        statementRowId: obs1,
        rowPosition: 12,
        requestFingerprint: "fp-4",
      },
    ]);
    expect(noopNonNull).toEqual([]);
    const [storedAfter] = await getDb(ctx.db)
      .select()
      .from(transactionImportRecord)
      .where(eq(transactionImportRecord.statementRowId, obs1));
    expect(storedAfter?.rowPosition).toBe(7);
    expect(await readMembershipDirtyTargets(ctx.db)).toEqual([]);
  });

  it("merges multiple imports into previous.importId and preserves earliest dirtyAt via LEAST", async () => {
    const { importIds, observationIds } = await seedImportsAndObservations(
      ctx.db,
      ctx.actor,
      { imports: 3, observations: 1 },
    );
    const [import1, import2, import3] = importIds as [
      EntityId<"transactionImport">,
      EntityId<"transactionImport">,
      EntityId<"transactionImport">,
    ];
    const obs1 = observationIds[0]!;

    await upsertTransactionImportRecords(ctx.db, [
      { importId: import1, statementRowId: obs1, rowPosition: 1 },
    ]);
    await getDb(ctx.db).execute(sql`
      UPDATE "DerivedDirtyTarget"
      SET "dirtyAt" = "dirtyAt" - interval '30 seconds'
      WHERE compute = ${COMPUTE} AND "entityId" = ${obs1}::uuid
    `);
    const [initial] = await readMembershipDirtyTargets(ctx.db);
    if (!initial) throw new Error("Expected initial dirty target");

    // Upsert two more imports for the same observation in one batch
    await upsertTransactionImportRecords(ctx.db, [
      { importId: import2, statementRowId: obs1, rowPosition: 1 },
      { importId: import3, statementRowId: obs1, rowPosition: 2 },
    ]);

    const merged = await readMembershipDirtyTargets(ctx.db);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      entityId: obs1,
      op: "insert",
      columns: null,
      dirtyAt: initial.dirtyAt,
    });
    expect(merged[0]!.previous?.importId?.toSorted()).toEqual(
      [import1, import2, import3].toSorted(),
    );
  });

  it("matches broad threshold counterexamples in writer-only state (including same-tx update xmax parity)", async () => {
    const { importIds, observationIds } = await seedImportsAndObservations(
      ctx.db,
      ctx.actor,
      { imports: 2, observations: 1001 },
    );
    const [import1] = importIds as [EntityId<"transactionImport">];

    // State 3: writer only (C2f-2 after trigger & function drop)
    const writerOnly = await runThresholdCounterexamples(
      ctx.db,
      (rows) => upsertTransactionImportRecords(ctx.db, rows),
      importIds,
      observationIds,
    );
    expect(writerOnly).toEqual({
      broadEntityIds: [DERIVED_BROAD_ENTITY_ID],
      mixedCount: 1001,
      mixedHasBroad: false,
      overlappingImportIds: importIds.toSorted(),
    });

    // Also verify (xmax = 0) distinguishes a position-fill update on a row
    // inserted earlier in the SAME uncommitted transaction (1,000 inserts + 1
    // same-tx update must still stay 1,001 narrow targets, not broad).
    await getDb(ctx.db).delete(transactionImportRecord);
    await clearMembershipDirtyTargets(ctx.db);
    await withTransaction(ctx.db, async (tx) => {
      await upsertTransactionImportRecords(tx, [
        {
          importId: import1,
          statementRowId: observationIds[1000]!,
          rowPosition: null,
        },
      ]);
      await tx.execute(
        sql`DELETE FROM "DerivedDirtyTarget" WHERE compute = ${COMPUTE}`,
      );
      const mixedSameTx = await upsertTransactionImportRecords(tx, [
        ...observationIds.slice(0, 1000).map((statementRowId, index) => ({
          importId: import1,
          statementRowId,
          rowPosition: index + 1,
        })),
        {
          importId: import1,
          statementRowId: observationIds[1000]!,
          rowPosition: 1001,
        },
      ]);
      expect(mixedSameTx).toHaveLength(1001);
    });
    const sameTxDirty = await readMembershipDirtyTargets(ctx.db);
    expect(sameTxDirty).toHaveLength(1001);
    expect(
      sameTxDirty.some((r) => r.entityId === DERIVED_BROAD_ENTITY_ID),
    ).toBe(false);
  });

  it("suppresses DerivedDirtyTarget writes and advisory fence when cubby.derived_capture = 'off'", async () => {
    const { importIds, observationIds } = await seedImportsAndObservations(
      ctx.db,
      ctx.actor,
      { imports: 1, observations: 1 },
    );
    const import1 = importIds[0]!;
    const obs1 = observationIds[0]!;

    const pool = new Pool({ connectionString: ctx.databaseUrl });
    const conn2 = await pool.connect();
    try {
      await withTransaction(ctx.db, async (tx) => {
        const written = await withoutDerivedCapture(tx, () =>
          upsertTransactionImportRecords(tx, [
            { importId: import1, statementRowId: obs1, rowPosition: 1 },
          ]),
        );
        expect(written).toEqual([{ statementRowId: obs1, importId: import1 }]);

        // While tx is still open, conn2 must be able to acquire the exclusive
        // commit fence lock immediately because capture='off' skipped the shared lock.
        await conn2.query("BEGIN");
        const lockRes = await conn2.query<{ acquired: boolean }>(
          `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired`,
          [LOCK_KEY],
        );
        expect(lockRes.rows[0]?.acquired).toBe(true);
        await conn2.query("ROLLBACK");
      });
    } finally {
      await conn2.query("ROLLBACK").catch(() => undefined);
      conn2.release();
      await pool.end();
    }

    const stored = await getDb(ctx.db)
      .select()
      .from(transactionImportRecord)
      .where(eq(transactionImportRecord.statementRowId, obs1));
    expect(stored).toHaveLength(1);
    expect(await readMembershipDirtyTargets(ctx.db)).toEqual([]);
  });

  it("enforces the E1 shared commit fence in both directions and skips locking on true no-ops", async () => {
    const { importIds, observationIds } = await seedImportsAndObservations(
      ctx.db,
      ctx.actor,
      { imports: 2, observations: 1 },
    );
    const [import1, import2] = importIds as [
      EntityId<"transactionImport">,
      EntityId<"transactionImport">,
    ];
    const obs1 = observationIds[0]!;

    const pool = new Pool({ connectionString: ctx.databaseUrl });
    const conn2 = await pool.connect();
    const observer = await pool.connect();
    try {
      // Direction 1: uncommitted upsertTransactionImportRecords holds the shared
      // lock, so a concurrent publisher's non-blocking pg_try_advisory_xact_lock fails.
      await withTransaction(ctx.db, async (tx) => {
        await upsertTransactionImportRecords(tx, [
          { importId: import1, statementRowId: obs1, rowPosition: 1 },
        ]);
        await conn2.query("BEGIN");
        const tryDuringTx = await conn2.query<{ acquired: boolean }>(
          `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired`,
          [LOCK_KEY],
        );
        expect(tryDuringTx.rows[0]?.acquired).toBe(false);
        await conn2.query("ROLLBACK");
      });

      // After commit, conn2 acquires the exclusive lock cleanly.
      await conn2.query("BEGIN");
      const tryAfterCommit = await conn2.query<{ acquired: boolean }>(
        `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired`,
        [LOCK_KEY],
      );
      expect(tryAfterCommit.rows[0]?.acquired).toBe(true);

      // True conflict no-op does NOT block even while conn2 holds the exclusive lock.
      const noopWhileLocked = await upsertTransactionImportRecords(ctx.db, [
        { importId: import1, statementRowId: obs1, rowPosition: 99 },
      ]);
      expect(noopWhileLocked).toEqual([]);

      // Direction 2: real write on conn1 blocks on the shared advisory lock while
      // conn2 holds the exclusive lock, then proceeds once conn2 releases it.
      let settled = false;
      const blockedWrite = upsertTransactionImportRecords(ctx.db, [
        { importId: import2, statementRowId: obs1, rowPosition: 1 },
      ]).then((rows) => {
        settled = true;
        return rows;
      });

      // Deterministically wait until Postgres reports conn1 waiting on the advisory lock.
      const deadline = Date.now() + 5_000;
      let sawWaiter = false;
      while (Date.now() < deadline) {
        const waitRes = await observer.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting
           FROM pg_locks
           WHERE locktype = 'advisory'
             AND NOT granted
             AND objsubid = 1
             AND ((classid::bigint << 32) | objid::bigint) = hashtext($1)::bigint`,
          [LOCK_KEY],
        );
        if ((waitRes.rows[0]?.waiting ?? 0) > 0) {
          sawWaiter = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(sawWaiter).toBe(true);
      expect(settled).toBe(false);

      await conn2.query("ROLLBACK");
      const completed = await blockedWrite;
      expect(settled).toBe(true);
      expect(completed).toEqual([{ statementRowId: obs1, importId: import2 }]);
    } finally {
      await conn2.query("ROLLBACK").catch(() => undefined);
      conn2.release();
      observer.release();
      await pool.end();
    }
  });

  it("delivers full incremental drainFixtureDerivedWrites parity and COMMIT wake with triggers dropped", async () => {
    const may = coverage("2026-05-01", "2026-05-31");
    const publishedChecks = async (id: string) =>
      (
        await getDb(ctx.db)
          .select()
          .from(qualitySnapshot)
          .where(eq(qualitySnapshot.entityId, id))
      )[0]?.checks;

    // 1. Record an incomplete May attempt via the real intake pipeline
    //    (which routes membership writes through upsertTransactionImportRecords).
    await recordSourceTransactionRecords(
      ctx.db,
      importBatch("c2f2-may-attempt", [statementRow("c2f2-synth-a")], {
        coverage: may,
      }),
      ctx.actor,
    );
    const [priorImport] = await getDb(ctx.db)
      .select()
      .from(transactionImport)
      .where(eq(transactionImport.fingerprint, "c2f2-may-attempt"));
    const [obs] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    if (!priorImport || !obs) {
      throw new Error("Expected prior import and observation");
    }

    await drainFixtureDerivedWrites(ctx.db);
    await publishQualityFixtures(ctx.db, "sourceTransactionRecord");
    await publishQualityFixtures(ctx.db, "transactionImport");
    expect(await publishedChecks(obs.id)).toMatchObject({
      source_record_import: "pass",
    });
    expect(await publishedChecks(priorImport.id)).toMatchObject({
      transaction_import_coverage: "gap",
    });

    // 2. Record the completing May retry with triggers DROPPED:
    //    - db-pg-tracing writesCapturedTable wakes derived_drain on COMMIT
    //    - app CTE captures table:TransactionImportRecord dirty target
    //    - incremental drainFixtureDerivedWrites settles transactionImport coverage -> pass
    queue.messages.length = 0;
    const retryReceipt = await recordSourceTransactionRecords(
      ctx.db,
      importBatch("c2f2-may-retry", [statementRow("c2f2-synth-a")], {
        coverage: may,
        complete: true,
      }),
      ctx.actor,
    );
    expect(
      queue.messages.some(
        (msg) => "kind" in msg && msg.kind === "derived_drain",
      ),
    ).toBe(true);

    const dirtyBeforeDrain = await readMembershipDirtyTargets(ctx.db);
    expect(dirtyBeforeDrain).toContainEqual(
      expect.objectContaining({
        entityId: obs.id,
        op: "insert",
        columns: null,
        previous: { importId: [retryReceipt.batchId] },
      }),
    );

    await drainFixtureDerivedWrites(ctx.db);
    expect(await readMembershipDirtyTargets(ctx.db)).toEqual([]);
    expect(await publishedChecks(priorImport.id)).toMatchObject({
      transaction_import_coverage: "pass",
    });
    expect(await publishedChecks(obs.id)).toMatchObject({
      source_record_import: "pass",
    });
  });

  it("incrementally refreshes published projections from a pure membership-only transaction with triggers dropped", async () => {
    const may = coverage("2026-05-01", "2026-05-31");
    const publishedChecks = async (id: string) =>
      (
        await getDb(ctx.db)
          .select()
          .from(qualitySnapshot)
          .where(eq(qualitySnapshot.entityId, id))
      )[0]?.checks;

    // Seed an incomplete original import and a completed retry import sharing
    // one observation, then strip their memberships and drain/publish a clean
    // gap baseline so NO TransactionImport or SourceTransactionRecord writes
    // remain dirty.
    await recordSourceTransactionRecords(
      ctx.db,
      importBatch("c2f2-pure-may-attempt", [statementRow("c2f2-pure-a")], {
        coverage: may,
      }),
      ctx.actor,
    );
    await recordSourceTransactionRecords(
      ctx.db,
      importBatch("c2f2-pure-may-retry", [statementRow("c2f2-pure-a")], {
        coverage: may,
        complete: true,
      }),
      ctx.actor,
    );
    const [priorImport] = await getDb(ctx.db)
      .select()
      .from(transactionImport)
      .where(eq(transactionImport.fingerprint, "c2f2-pure-may-attempt"));
    const [retryImport] = await getDb(ctx.db)
      .select()
      .from(transactionImport)
      .where(eq(transactionImport.fingerprint, "c2f2-pure-may-retry"));
    const [obs] = await getDb(ctx.db).select().from(sourceTransactionRecord);
    if (!priorImport || !retryImport || !obs) {
      throw new Error("Expected seeded imports and observation");
    }

    await getDb(ctx.db).delete(transactionImportRecord);
    await drainFixtureDerivedWrites(ctx.db);
    await publishQualityFixtures(ctx.db, "sourceTransactionRecord");
    await publishQualityFixtures(ctx.db, "transactionImport");

    const dirtyBefore = await getDb(ctx.db).execute<{
      compute: string;
      entityId: string;
    }>(sql`SELECT compute, "entityId" FROM "DerivedDirtyTarget"`);
    expect(dirtyBefore.rows).toEqual([]);
    expect(await publishedChecks(obs.id)).toMatchObject({
      source_record_import: "gap",
    });
    expect(await publishedChecks(priorImport.id)).toMatchObject({
      transaction_import_coverage: "gap",
    });

    // Pure membership-only transaction: zero writes to TransactionImport or
    // SourceTransactionRecord, with all 3 membership triggers dropped.
    queue.messages.length = 0;
    await withTransaction(ctx.db, async (tx) => {
      await upsertTransactionImportRecords(tx, [
        { importId: priorImport.id, statementRowId: obs.id, rowPosition: 1 },
        { importId: retryImport.id, statementRowId: obs.id, rowPosition: 1 },
      ]);
    });

    expect(
      queue.messages.some(
        (msg) => "kind" in msg && msg.kind === "derived_drain",
      ),
    ).toBe(true);

    // Only table:TransactionImportRecord is dirty across the entire queue.
    const allDirty = await getDb(ctx.db).execute<{
      compute: string;
      entityId: string;
      previous: Record<string, string[]> | null;
    }>(sql`SELECT compute, "entityId", previous FROM "DerivedDirtyTarget"`);
    expect(allDirty.rows).toHaveLength(1);
    expect(allDirty.rows[0]).toMatchObject({
      compute: COMPUTE,
      entityId: obs.id,
    });
    expect(allDirty.rows[0]!.previous?.importId?.toSorted()).toEqual(
      [priorImport.id, retryImport.id].toSorted(),
    );

    // Incremental drain refreshes BOTH projections solely from the app-owned
    // TransactionImportRecord dirty target.
    await drainFixtureDerivedWrites(ctx.db);
    expect(await readMembershipDirtyTargets(ctx.db)).toEqual([]);
    expect(await publishedChecks(obs.id)).toMatchObject({
      source_record_import: "pass",
    });
    expect(await publishedChecks(priorImport.id)).toMatchObject({
      transaction_import_coverage: "pass",
    });
  });
});
