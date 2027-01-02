import type { ActorContext } from "@cubby/schemas/context";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  eq,
  type InferInsertModel,
  type InferSelectModel,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { writeRecorderTriggerDdl } from "tooling/db-ddl/write-recorder-ddl";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { mergeFinancialTransactionsCore } from "~/domains/financial-transaction/server/repo/merge-financial-transactions";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mergeTwinFinancialTransactions } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import {
  collectForeignPurchaseFxSnaps,
  withInTransactionForeignPurchaseFx,
} from "~/domains/fx/server/repo/fx-snap";
import { saveInventoryShelfCare } from "~/domains/inventory/server/repo/inventory-shelf-care";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import { mergeVendors } from "~/domains/vendor/server/repo/vendor";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { MoneyLockUpgradeError, withMoneyScope } from "~/server/db/money-lock";
import {
  decision,
  entityExternalId,
  expense,
  externalSource,
  financialAccount,
  financialTransaction,
  inventoryEntry,
  ledgerParty,
  location as locationTable,
  product,
  productCatalogEntry,
  shopOrder,
  sourceOrderObservation,
  sourceTransactionRecord,
  task,
  transactionImport,
  vendor,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  currentWriteReceiptId,
  inspectWriteReceiptUndo,
  undoWriteReceipt,
  withWriteReceipt,
  WriteReceiptUndoConflictError,
} from "~/server/db/write-recorder";
import { writeRecorderTableRoster } from "~/server/db/write-recorder-tables";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  runLatestUndoableMerge,
  runUndoMerge,
} from "~/server/generic/merge/operations/merge-undo.server";

function seedEntity<T extends PgTable>(
  db: Parameters<typeof withTransaction>[0],
  table: T,
  entity: Parameters<typeof insertPayloadWithIdentity>[2],
  payload: Omit<InferInsertModel<T>, "id" | "shortcode"> & {
    id?: InferInsertModel<T> extends { id?: infer I } ? I : never;
  },
): Promise<InferSelectModel<T>> {
  return withTransaction(db, (tx) =>
    insertPayloadWithIdentity(
      tx,
      table,
      entity,
      payload as Parameters<typeof insertPayloadWithIdentity<T>>[3],
    ),
  );
}

describe("write recorder: review round 1 blocker & hardening regressions", () => {
  const ctx = withTestDb();

  it("refuses recording on missing trigger, refuses sealing without donor writes, and refuses unknown recorderVersion", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Trigger Guard Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Trigger Guard Lose",
    });

    // 1. Drop one trigger -> manifest verification must refuse merge before recording.
    const vendorSpec = writeRecorderTableRoster().get("Vendor")!;
    await getDb(ctx.db).execute(
      sql.raw(`DROP TRIGGER "Vendor_write_record" ON "Vendor";`),
    );
    try {
      await expect(
        mergeVendors(
          ctx.db,
          { keepId: keep.output.id, mergeIds: [lose.output.id] },
          ctx.actor,
        ),
      ).rejects.toThrow(/triggers do not match manifest/iu);
    } finally {
      await getDb(ctx.db).execute(sql.raw(writeRecorderTriggerDdl(vendorSpec)));
    }

    // 2. Declared donor with zero recorded writes -> refuse sealing and roll back.
    await expect(
      withTransaction(ctx.db, async (tx) => {
        await withWriteReceipt(
          tx,
          {
            entityKind: "vendor",
            survivorId: keep.entityId,
            donorIds: [lose.entityId],
            actor: ctx.actor,
          },
          async () => {
            // Deliberately do not touch donor
          },
        );
      }),
    ).rejects.toThrow(/missing recorded .* write for 1 declared donor/iu);

    // 3. Unknown recorderVersion -> refuse inspection and undo.
    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const latest = await runLatestUndoableMerge(ctx.db, { id: keep.output.id });
    expect(latest.status).toBe("undoable");
    const receiptId = latest.status === "undoable" ? latest.receiptId : "";

    await getDb(ctx.db).execute(sql`
      UPDATE "WriteReceipt"
      SET "recorderVersion" = 99
      WHERE id = ${receiptId}::uuid
    `);
    const inspected = await inspectWriteReceiptUndo(ctx.db, receiptId);
    expect(inspected.status).toBe("blocked");
    if (inspected.status !== "blocked") throw new Error("Expected blocked");
    expect(inspected.conflicts[0]?.reason).toBe("unsupported_version");
    await expect(
      undoWriteReceipt(ctx.db, receiptId, ctx.actor),
    ).rejects.toThrow(WriteReceiptUndoConflictError);
  });

  it("preserves >2^53 integers in JSONB and distinguishes SQL NULL from JSON null across vendor rekey + undo", async () => {
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic BigInt Rekey Keeper",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic BigInt Rekey Loser",
    });

    const oldOrderKey = `order:vendor:${loser.entityId}:ORD-BIG-53`;
    const bigSubject = `purchaseEvent:${oldOrderKey}`;
    const jsonNullSubject = `purchaseEvent:order:vendor:${loser.entityId}:ORD-JNULL`;
    const sqlNullSubject = `purchaseEvent:order:vendor:${loser.entityId}:ORD-SNULL`;

    // Seed SourceOrderObservation so rekeyMergedVendorOrders discovers all 3 keys.
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        orderKey: oldOrderKey,
        orderScopeKey: oldOrderKey,
        sourceKind: "email",
        sourceExternalKey: `synthetic:big-${loser.entityId}`,
        vendorId: loser.entityId,
        checksum: "a".repeat(64),
        extraction: {
          status: "ready",
        } as typeof sourceOrderObservation.$inferInsert.extraction,
        productBindings: [],
        contentFingerprint: "b".repeat(64),
        factKeys: [
          oldOrderKey,
          `order:vendor:${loser.entityId}:ORD-JNULL`,
          `order:vendor:${loser.entityId}:ORD-SNULL`,
        ],
      });

    // Insert 3 Decisions directly in SQL so >2^53 integers & JSON null never pass through JS.
    const bigPayloadRaw = JSON.stringify({
      ref: bigSubject,
      nested: [oldOrderKey],
    }).replace(
      '"nested":',
      '"bigInt":9007199254740993,"hugeInt":9007199254740995,"deep":[9007199254740997],"nested":',
    );

    const chAssign = sqlEnumConstant(
      decisionChannel,
      decisionChannel.enum.assignment,
    );
    const kindSet = sqlEnumConstant(decisionKind, decisionKind.enum.set);
    const kindNone = sqlEnumConstant(decisionKind, decisionKind.enum.none);
    const actorMember = sqlEnumConstant(
      decisionActorKind,
      decisionActorKind.enum.member,
    );
    const { rows: inserted } = await getDb(ctx.db).execute<{
      id: string;
      slot: string;
    }>(sql`
      INSERT INTO "Decision" (channel, subject, slot, field, kind, value, "actorKind", "actorId")
      VALUES
        (${chAssign}, ${bigSubject}, 'bigIntPayload', 'bigIntPayload', ${kindSet}, ${bigPayloadRaw}::jsonb, ${actorMember}, 'user-big'),
        (${chAssign}, ${jsonNullSubject}, 'jsonNullSlot', 'jsonNullSlot', ${kindSet}, 'null'::jsonb, ${actorMember}, 'user-jnull'),
        (${chAssign}, ${sqlNullSubject}, 'sqlNullSlot', 'sqlNullSlot', ${kindNone}, NULL::jsonb, ${actorMember}, 'user-snull')
      RETURNING id::text AS id, slot
    `);
    const idBySlot = new Map(inserted.map((r) => [r.slot, r.id]));

    await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [loser.output.id] },
      ctx.actor,
    );

    const latest = await runLatestUndoableMerge(ctx.db, {
      id: keeper.output.id,
    });
    expect(latest.status).toBe("undoable");
    const receiptId = latest.status === "undoable" ? latest.receiptId : "";

    const undone = await runUndoMerge(
      ctx.db,
      { id: keeper.output.id, receiptId },
      ctx.actor,
    );
    expect(undone.status).toBe("undone");

    // Verify natively inside PostgreSQL: exact 64-bit JSONB numbers + SQL NULL vs JSON null!
    const { rows: bigCheck } = await getDb(ctx.db).execute<{
      subject: string;
      bigIntText: string;
      hugeIntText: string;
      deepText: string;
      refText: string;
    }>(sql`
      SELECT
        subject,
        value ->> 'bigInt' AS "bigIntText",
        value ->> 'hugeInt' AS "hugeIntText",
        value -> 'deep' ->> 0 AS "deepText",
        value ->> 'ref' AS "refText"
      FROM "Decision"
      WHERE id = ${idBySlot.get("bigIntPayload")!}::uuid
    `);
    expect(bigCheck[0]).toEqual({
      subject: bigSubject,
      bigIntText: "9007199254740993",
      hugeIntText: "9007199254740995",
      deepText: "9007199254740997",
      refText: bigSubject,
    });

    const { rows: nullCheck } = await getDb(ctx.db).execute<{
      slot: string;
      isSqlNull: boolean;
      isJsonNull: boolean;
      subject: string;
    }>(sql`
      SELECT
        slot,
        (value IS NULL) AS "isSqlNull",
        (value IS NOT NULL AND value = 'null'::jsonb) AS "isJsonNull",
        subject
      FROM "Decision"
      WHERE id IN (
        ${idBySlot.get("jsonNullSlot")!}::uuid,
        ${idBySlot.get("sqlNullSlot")!}::uuid
      )
      ORDER BY slot
    `);
    expect(nullCheck).toEqual([
      {
        slot: "jsonNullSlot",
        isSqlNull: false,
        isJsonNull: true,
        subject: jsonNullSubject,
      },
      {
        slot: "sqlNullSlot",
        isSqlNull: true,
        isJsonNull: false,
        subject: sqlNullSubject,
      },
    ]);
  });

  it("refuses product merge undo when both combined inventory units are later tagged, while store merge undo allows later edits inside moved Purchases", async () => {
    const loc = await seedEntity(ctx.db, locationTable, "location", {
      name: "Synthetic Tag Shelf",
      type: "room",
    });
    const keepProd = await seedEntity(ctx.db, product, "product", {
      name: "Synthetic Tag Prod Keep",
    });
    const loseProd = await seedEntity(ctx.db, product, "product", {
      name: "Synthetic Tag Prod Lose",
    });
    const party = await seedEntity(ctx.db, ledgerParty, "ledgerParty", {
      name: "Synthetic Owner",
      kind: "member",
    });

    const entryA = await seedEntity(ctx.db, inventoryEntry, "inventory", {
      productId: keepProd.id,
      locationId: loc.id,
      placement: "stock",
      amountValue: 1,
      amountUnit: "each",
      ownershipMode: "explicit",
      ownerLedgerPartyId: party.id,
    });
    await seedEntity(ctx.db, inventoryEntry, "inventory", {
      productId: loseProd.id,
      locationId: loc.id,
      placement: "stock",
      amountValue: 1,
      amountUnit: "each",
      ownershipMode: "explicit",
      ownerLedgerPartyId: party.id,
    });

    // Merge combines 1 + 1 -> 2 units on entryA.
    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", keepProd.shortcode),
        mergeIds: [parseShortcodeFor("product", loseProd.shortcode)],
      },
      ctx.actor,
    );

    const reminder = await seedEntity(ctx.db, task, "task", {
      name: "Synthetic Wash Both",
      trade: "other",
      status: "not_started",
      dueDate: "2026-09-01",
    });
    // Tag BOTH units on entryA and link a reminder task.
    await saveInventoryShelfCare(ctx.db, entryA.id, {
      groups: [{ tags: ["To wash"], quantity: 2 }],
      notes: "Both units tagged",
      reminders: [
        {
          tag: "To wash",
          id: parseShortcodeFor("task", reminder.shortcode),
          dueDate: "2026-09-01",
          done: false,
        },
      ],
    });

    const latest = await runLatestUndoableMerge(ctx.db, {
      id: keepProd.shortcode,
    });
    expect(latest.status).toBe("blocked");
    if (latest.status !== "blocked") throw new Error("Expected blocked");
    expect(
      latest.changedRecords.some(
        (r) =>
          r.tableName === "InventoryStockCare" ||
          r.tableName === "InventoryTagTask",
      ),
    ).toBe(true);

    const refused = await runUndoMerge(
      ctx.db,
      { id: keepProd.shortcode, receiptId: latest.receiptId },
      ctx.actor,
    );
    expect(refused.status).toBe("refused");

    // Verify entryA still has 2 units (never rewound to 1 with 2 tagged units).
    const [afterEntry] = await getDb(ctx.db)
      .select({ amountValue: inventoryEntry.amountValue })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, entryA.id));
    expect(afterEntry?.amountValue).toBe(2);

    // Counter-proof: a store merge touching a Purchase must STILL allow undo
    // when an unrelated Expense inside that Purchase is later edited.
    const storeKeep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Child-Free Keep",
    });
    const storeLose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Child-Free Lose",
    });
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: storeLose.output.id,
      date: "2026-08-20",
      orderId: "SYN-CHILDFREE-1",
    });
    const line = await createRepoEntity(ctx, "expense", {
      purchaseId: pur.output.id,
      name: "Synthetic Inner Line",
      cost: 1200,
      date: "2026-08-20",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });

    await mergeVendors(
      ctx.db,
      { keepId: storeKeep.output.id, mergeIds: [storeLose.output.id] },
      ctx.actor,
    );
    await getDb(ctx.db)
      .update(expense)
      .set({ notes: "Edited inside moved Purchase" })
      .where(eq(expense.id, line.entityId));

    const storeLatest = await runLatestUndoableMerge(ctx.db, {
      id: storeKeep.output.id,
    });
    expect(storeLatest.status).toBe("undoable");
    if (storeLatest.status !== "undoable") throw new Error("Expected undoable");
    const storeUndone = await runUndoMerge(
      ctx.db,
      { id: storeKeep.output.id, receiptId: storeLatest.receiptId },
      ctx.actor,
    );
    expect(storeUndone.status).toBe("undone");
  });

  it("catches Expense.bookingTransactionCode pointing to a merged FinancialTransaction by shortcode", async () => {
    const account = await seedEntity(
      ctx.db,
      financialAccount,
      "financialAccount",
      {
        name: "Synthetic Booking Code Acct",
        identity: { kind: "credit_card", network: "visa" },
        cardNumbers: [],
      },
    );
    const keeperTx = await seedEntity(
      ctx.db,
      financialTransaction,
      "financialTransaction",
      {
        accountId: account.id,
        postedDate: "2026-08-18",
        transactionDate: "2026-08-18",
        amount: 2500n,
        status: "posted",
        kind: "purchase",
        merchant: "Synthetic Code Store",
      },
    );
    const loserTx = await seedEntity(
      ctx.db,
      financialTransaction,
      "financialTransaction",
      {
        accountId: account.id,
        transactionDate: "2026-08-18",
        amount: 2500n,
        status: "pending",
        kind: "purchase",
        merchant: "Synthetic Code Store",
      },
    );

    await mergeTwinFinancialTransactions(
      ctx.db,
      keeperTx.id,
      loserTx.id,
      ctx.actor,
    );

    const store = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Booking Store",
    });
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: store.output.id,
      date: "2026-08-18",
    });
    const [newExp] = await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: pur.entityId,
        name: "Synthetic Post-Merge Booking Line",
        cost: 2500n,
        date: "2026-08-18",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
        bookingTransactionCode: keeperTx.shortcode,
      },
    ]);

    const latest = await runLatestUndoableMerge(ctx.db, {
      id: keeperTx.shortcode,
    });
    expect(latest.status).toBe("blocked");
    if (latest.status !== "blocked") throw new Error("Expected blocked");
    expect(
      latest.changedRecords.some(
        (r) =>
          r.tableName === "Expense" && r.record.includes(newExp!.shortcode),
      ),
    ).toBe(true);
  });

  it("defers sealing to outer before-commit, catches outer-tx recorded column edits, and binds FX collector to its receipt", async () => {
    const account = await seedEntity(
      ctx.db,
      financialAccount,
      "financialAccount",
      {
        name: "Synthetic Deferred Seal Acct",
        identity: { kind: "credit_card", network: "visa" },
        cardNumbers: [],
      },
    );
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Synthetic Monarch" })
      .onConflictDoNothing();
    const batch = await seedEntity(
      ctx.db,
      transactionImport,
      "transactionImport",
      {
        source: "monarch",
        label: "Synthetic Deferred Seal Import",
        fingerprint: "syn-deferred-seal-fp-1",
        dateKind: "transaction",
      },
    );

    // 5a: Outer tx updates a non-recorded SourceTransactionRecord AFTER fold stops recording ->
    // before-commit seal captures final digest, so undo succeeds immediately after commit.
    const keeperA = await seedEntity(
      ctx.db,
      financialTransaction,
      "financialTransaction",
      {
        accountId: account.id,
        postedDate: "2026-08-21",
        transactionDate: "2026-08-21",
        amount: 1900n,
        status: "posted",
        kind: "purchase",
        merchant: "Synthetic Outer Ref",
      },
    );
    const loserA = await seedEntity(
      ctx.db,
      financialTransaction,
      "financialTransaction",
      {
        accountId: account.id,
        transactionDate: "2026-08-21",
        amount: 1900n,
        status: "pending",
        kind: "purchase",
        merchant: "Synthetic Outer Ref",
      },
    );
    const occId = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
    const occA = await seedEntity(
      ctx.db,
      sourceTransactionRecord,
      "sourceTransactionRecord",
      {
        id: occId,
        eventId: occId,
        identityKind: "provider",
        identityScope: "monarch:checking",
        providerIdentity: "syn-prov-outer-a",
        providerTransactionId: "syn-prov-outer-a",
        factFingerprint: "syn-outer-fp-a",
        batchId: batch.id,
        source: "monarch",
        accountDescriptor: "Checking",
        statementDate: "2026-08-21",
        amount: 1900n,
        providerAmount: 1900n,
        rawDescription: "SYN OUTER REF",
      },
    );

    await withTransaction(ctx.db, async (tx) => {
      const txDb = databaseForTransaction(tx);
      await mergeTwinFinancialTransactions(
        txDb,
        keeperA.id,
        loserA.id,
        ctx.actor,
      );
      // After fold stopped recording, outer tx links occurrence to survivor (like statement-decisions.ts:922).
      await tx
        .update(sourceTransactionRecord)
        .set({ acceptedTransactionId: keeperA.id })
        .where(eq(sourceTransactionRecord.id, occA.id));
    });

    const latestA = await runLatestUndoableMerge(ctx.db, {
      id: keeperA.shortcode,
    });
    expect(latestA.status).toBe("undoable");
    if (latestA.status !== "undoable") throw new Error("Expected undoable");
    const undoneA = await runUndoMerge(
      ctx.db,
      { id: keeperA.shortcode, receiptId: latestA.receiptId },
      ctx.actor,
    );
    expect(undoneA.status).toBe("undone");

    // 5b: Outer tx mutates a RECORDED column AFTER fold stops recording -> undo refuses naming that column.
    const keeperB = await seedEntity(
      ctx.db,
      financialTransaction,
      "financialTransaction",
      {
        accountId: account.id,
        transactionDate: "2026-08-22",
        amount: 2100n,
        status: "pending",
        kind: "purchase",
        merchant: "Synthetic Outer Mut",
      },
    );
    const loserB = await seedEntity(
      ctx.db,
      financialTransaction,
      "financialTransaction",
      {
        accountId: account.id,
        postedDate: "2026-08-22",
        transactionDate: "2026-08-22",
        amount: 2100n,
        status: "posted",
        kind: "purchase",
        merchant: "Synthetic Outer Mut",
      },
    );

    await withTransaction(ctx.db, async (tx) => {
      const txDb = databaseForTransaction(tx);
      // Merging posted loser into pending keeper promotes keeper.status -> 'posted' (recorded!).
      await mergeTwinFinancialTransactions(
        txDb,
        keeperB.id,
        loserB.id,
        ctx.actor,
      );
      // Outer tx then overwrites keeper.status -> 'void' after recording stopped.
      await tx
        .update(financialTransaction)
        .set({ status: "void" })
        .where(eq(financialTransaction.id, keeperB.id));
    });

    const latestB = await runLatestUndoableMerge(ctx.db, {
      id: keeperB.shortcode,
    });
    expect(latestB.status).toBe("blocked");
    if (latestB.status !== "blocked") throw new Error("Expected blocked");
    expect(
      latestB.changedRecords.some(
        (r) =>
          r.tableName === "FinancialTransaction" &&
          r.changedColumns?.includes("status"),
      ),
    ).toBe(true);

    // 5c: Enclosing FX collector must NOT capture a receipt's inner FX writes.
    const keepV = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic FxOwner Keep",
    });
    const loseV = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic FxOwner Lose",
    });
    const { purchaseIds: outerCaptured } = await collectForeignPurchaseFxSnaps(
      async () => {
        await withTransaction(ctx.db, async (tx) => {
          const txDb = databaseForTransaction(tx);
          await withWriteReceipt(
            tx,
            {
              entityKind: "vendor",
              survivorId: keepV.entityId,
              donorIds: [loseV.entityId],
              actor: ctx.actor,
            },
            async () => {
              await withInTransactionForeignPurchaseFx(
                txDb,
                ctx.actor,
                async () => {
                  await tx
                    .update(vendor)
                    .set({ notes: "touched inside receipt" })
                    .where(eq(vendor.id, loseV.entityId));
                  await tx.execute(
                    sql`UPDATE "Entity" SET "mergedIntoId" = ${keepV.entityId}::uuid, "deletedAt" = now() WHERE id = ${loseV.entityId}::uuid`,
                  );
                },
              );
            },
          );
        });
      },
    );
    expect(outerCaptured).toEqual([]);
  });

  it("enforces bound transaction, ancestry isolation, no overlapping sibling sections, and money lock on raw undo", async () => {
    // 1. Pooled Database rejected by withWriteReceipt.
    await expect(withWriteReceipt(ctx.db, async () => "nope")).rejects.toThrow(
      /requires an open transaction/iu,
    );

    const v = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Frame Isolation Store",
    });

    // 2. Independent pooled transaction does NOT join outer receipt.
    let innerSeenReceipt: string | null = "unset";
    await withTransaction(ctx.db, async (outerTx) => {
      await withWriteReceipt(outerTx, async (outerId) => {
        expect(currentWriteReceiptId(outerTx)).toBe(outerId);
        await withTransaction(ctx.db, async (independentTx) => {
          innerSeenReceipt = currentWriteReceiptId(independentTx);
          await independentTx
            .update(vendor)
            .set({ notes: "independent tx edit" })
            .where(eq(vendor.id, v.entityId));
        });
      });
    });
    expect(innerSeenReceipt).toBeNull();

    // 3. Overlapping sibling sections on the same transaction are rejected.
    await expect(
      withTransaction(ctx.db, async (tx) => {
        await withWriteReceipt(tx, async () => {
          await Promise.all([
            withWriteReceipt(tx, { section: "fold-a" }, async () => {
              await new Promise((resolve) => setTimeout(resolve, 25));
            }),
            withWriteReceipt(tx, { section: "fold-b" }, async () => {
              await new Promise((resolve) => setTimeout(resolve, 25));
            }),
          ]);
        });
      }),
    ).rejects.toThrow(/overlapping write receipt sections/iu);

    // 4. Raw undoWriteReceipt inside shared withMoneyScope refuses upgrade (proves exclusive money lock).
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Raw Undo Lock Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Raw Undo Lock Lose",
    });
    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const latest = await runLatestUndoableMerge(ctx.db, { id: keep.output.id });
    expect(latest.status).toBe("undoable");
    const receiptId = latest.status === "undoable" ? latest.receiptId : "";

    await expect(
      withMoneyScope(ctx.db, [`vendor:${keep.entityId}`], async (scopedDb) => {
        await undoWriteReceipt(scopedDb, receiptId, ctx.actor);
      }),
    ).rejects.toThrow(MoneyLockUpgradeError);
  });

  it("allows undo after routine freshness refresh (ShopOrder.lastSyncedAt + updatedAt) without rewinding refreshed timestamps", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Freshness Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Freshness Lose",
    });
    const party = await seedEntity(ctx.db, ledgerParty, "ledgerParty", {
      name: "Synthetic Freshness Member",
      kind: "member",
    });
    const order = await seedEntity(ctx.db, shopOrder, "shopOrder", {
      ledgerPartyId: party.id,
      vendorId: lose.entityId,
      shopOrderId: "syn-shop-fresh-1",
      source: "shopify",
      displayName: "Synthetic Order #1",
      rawPayload: {},
      lastSyncedAt: new Date("2026-08-01T00:00:00Z"),
    });

    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );

    // Background sync bumps ONLY freshness column `lastSyncedAt` + `updatedAt`.
    const refreshedSyncedAt = new Date("2026-08-25T12:00:00Z");
    const refreshedUpdatedAt = new Date("2026-08-25T12:00:05Z");
    await getDb(ctx.db)
      .update(shopOrder)
      .set({
        lastSyncedAt: refreshedSyncedAt,
        updatedAt: refreshedUpdatedAt,
      })
      .where(eq(shopOrder.id, order.id));

    const latest = await runLatestUndoableMerge(ctx.db, { id: keep.output.id });
    expect(latest.status).toBe("undoable");
    if (latest.status !== "undoable") throw new Error("Expected undoable");

    const undone = await runUndoMerge(
      ctx.db,
      { id: keep.output.id, receiptId: latest.receiptId },
      ctx.actor,
    );
    expect(undone.status).toBe("undone");

    // Verify vendorId was restored to loser, while refreshed `lastSyncedAt` & `updatedAt` were NOT rewound!
    const [restoredOrder] = await getDb(ctx.db)
      .select({
        vendorId: shopOrder.vendorId,
        lastSyncedAt: shopOrder.lastSyncedAt,
        updatedAt: shopOrder.updatedAt,
      })
      .from(shopOrder)
      .where(eq(shopOrder.id, order.id));
    expect(restoredOrder?.vendorId).toBe(lose.entityId);
    expect(restoredOrder?.lastSyncedAt.toISOString()).toBe(
      refreshedSyncedAt.toISOString(),
    );
    expect(restoredOrder?.updatedAt.toISOString()).toBe(
      refreshedUpdatedAt.toISOString(),
    );
  });

  it("preserves original Decision actor & authority on compensation while auditing undo actor separately", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Decision Actor Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Decision Actor Lose",
    });

    const subject = `vendor:${keep.entityId}`;
    // Prior member-authored decision on slot `notes`.
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        subject,
        slot: "notes",
        field: "notes",
        kind: "set",
        value: "Member original choice",
        actorKind: "member",
        actorId: "orig-member-42",
        at: new Date("2026-08-01T10:00:00Z"),
      });

    // Receipt overwrites slot `notes` as system, and touches donor.
    let receiptId = "";
    await withTransaction(ctx.db, async (tx) => {
      const res = await withWriteReceipt(
        tx,
        {
          entityKind: "vendor",
          survivorId: keep.entityId,
          donorIds: [lose.entityId],
          actor: ctx.actor,
        },
        async () => {
          await tx
            .update(vendor)
            .set({ notes: "merged" })
            .where(eq(vendor.id, lose.entityId));
          await tx.execute(
            sql`UPDATE "Entity" SET "mergedIntoId" = ${keep.entityId}::uuid, "deletedAt" = now() WHERE id = ${lose.entityId}::uuid`,
          );
          await tx.insert(decision).values({
            channel: "assignment",
            subject,
            slot: "notes",
            field: "notes",
            kind: "set",
            value: "System overwrite during merge",
            actorKind: "system",
            actorId: null,
            at: new Date("2026-08-02T10:00:00Z"),
          });
        },
      );
      receiptId = res.receiptId;
    });

    const undoAgentActor: ActorContext = {
      ...ctx.actor,
      channel: "mcp",
      agentId: "agent-undo-99",
    };
    const undone = await runUndoMerge(
      ctx.db,
      { id: keep.output.id, receiptId },
      undoAgentActor,
    );
    expect(undone.status).toBe("undone");

    // Effective DecisionCurrentState must keep the ORIGINAL member's actorKind & actorId!
    const { rows: dcsRows } = await getDb(ctx.db).execute<{
      value: unknown;
      actorKind: string;
      actorId: string | null;
    }>(sql`
      SELECT value, "actorKind", "actorId"
      FROM "DecisionCurrentState"
      WHERE subject = ${subject}
        AND channel = ${sqlEnumConstant(decisionChannel, decisionChannel.enum.assignment)}
        AND slot = 'notes'
    `);
    expect(dcsRows[0]).toEqual({
      value: "Member original choice",
      actorKind: "member",
      actorId: "orig-member-42",
    });

    // Undo actor is audited separately on AuditLog.
    const { rows: auditRows } = await getDb(ctx.db).execute<{
      channel: string;
      userId: string;
    }>(sql`
      SELECT channel, "userId"
      FROM "AuditLog"
      WHERE "entityId" = ${keep.entityId}::uuid
        AND changes ? 'mergeUndoneReceiptId'
      ORDER BY "createdAt" DESC
      LIMIT 1
    `);
    expect(auditRows[0]?.channel).toBe("mcp");
    expect(auditRows[0]?.userId).toBe(ctx.actor.userId);
  });

  it("locks dependent rows before hashing on undo across two concurrent connections", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Two-Conn Lock Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Two-Conn Lock Lose",
    });
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: keep.output.id,
      date: "2026-08-23",
      notes: "before-concurrent-edit",
    });

    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const latest = await runLatestUndoableMerge(ctx.db, { id: keep.output.id });
    expect(latest.status).toBe("undoable");
    const receiptId = latest.status === "undoable" ? latest.receiptId : "";

    let releaseConn1!: () => void;
    const conn1Release = new Promise<void>((resolve) => {
      releaseConn1 = resolve;
    });
    const conn1Locked = Promise.withResolvers<void>();
    // Connection 1 updates the referencing Purchase and holds its row lock uncommitted.
    const conn1Done = withTransaction(ctx.db, async (tx1) => {
      await tx1.execute(sql`
        UPDATE "Purchase"
        SET notes = 'concurrent-conn1-edit'
        WHERE id = ${pur.entityId}::uuid
      `);
      conn1Locked.resolve();
      await conn1Release;
    });
    conn1Done.catch((error: unknown) => {
      conn1Locked.reject(error);
    });

    await conn1Locked.promise;

    try {
      // Connection 2 starts undo; it must block on `FOR UPDATE OF t` in computeReferenceDigest
      // until Connection 1 commits, then observe the committed edit and refuse!
      let undoSettled = false;
      const undoPromise = runUndoMerge(
        ctx.db,
        { id: keep.output.id, receiptId },
        ctx.actor,
      ).finally(() => {
        undoSettled = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(undoSettled).toBe(false);

      releaseConn1();
      const [undoRes] = await Promise.all([undoPromise, conn1Done]);
      expect(undoRes.status).toBe("refused");
    } finally {
      releaseConn1();
      await conn1Done;
    }
  });

  it("marks ProductCatalogEntry stale on both survivor and restored donor after product undo", async () => {
    const keepProd = await seedEntity(ctx.db, product, "product", {
      name: "Synthetic Placement Keep",
    });
    const loseProd = await seedEntity(ctx.db, product, "product", {
      name: "Synthetic Placement Lose",
    });

    await getDb(ctx.db).insert(productCatalogEntry).values({
      productId: keepProd.id,
      factsHash: "fresh-facts-hash",
      cellsHash: "fresh-cells-hash",
      facts: {},
      cells: {},
    });

    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", keepProd.shortcode),
        mergeIds: [parseShortcodeFor("product", loseProd.shortcode)],
      },
      ctx.actor,
    );

    // Simulate placement job re-populating fresh hashes after merge.
    await getDb(ctx.db)
      .update(productCatalogEntry)
      .set({ factsHash: "post-merge-facts", cellsHash: "post-merge-cells" })
      .where(eq(productCatalogEntry.productId, keepProd.id));

    const latest = await runLatestUndoableMerge(ctx.db, {
      id: keepProd.shortcode,
    });
    expect(latest.status).toBe("undoable");
    if (latest.status !== "undoable") throw new Error("Expected undoable");

    const undone = await runUndoMerge(
      ctx.db,
      { id: keepProd.shortcode, receiptId: latest.receiptId },
      ctx.actor,
    );
    expect(undone.status).toBe("undone");

    const [entry] = await getDb(ctx.db)
      .select({
        factsHash: productCatalogEntry.factsHash,
        cellsHash: productCatalogEntry.cellsHash,
      })
      .from(productCatalogEntry)
      .where(eq(productCatalogEntry.productId, keepProd.id));
    expect(entry?.factsHash).toBe("");
    expect(entry?.cellsHash).toBe("");
  });

  it("turns unique constraint violation during restore into a structured refusal with zero row values in the error", async () => {
    const secretVal = "SYN-SECRET-NO-LEAK-987654321";
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Constraint Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Constraint Lose",
    });
    const otherProd = await seedEntity(ctx.db, product, "product", {
      name: "Synthetic Constraint Intruder",
    });

    // Seed an EntityExternalId on `otherProd` (not a digest target of keep/lose),
    // hard-delete it inside the receipt, then insert a new row on `otherProd`
    // occupying the same `(entityKind, source, externalId)` unique index so
    // re-inserting during undo hits PG 23505 cleanly.
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "syn-ext", label: "Synthetic Ext" })
      .onConflictDoNothing();
    const [victimExt] = await getDb(ctx.db)
      .insert(entityExternalId)
      .values({
        entityKind: "product",
        entityId: otherProd.id,
        source: "syn-ext",
        kind: "retailer_sku",
        externalId: secretVal,
        isPrimary: true,
      })
      .returning();

    let receiptId = "";
    await withTransaction(ctx.db, async (tx) => {
      const res = await withWriteReceipt(
        tx,
        {
          entityKind: "vendor",
          survivorId: keep.entityId,
          donorIds: [lose.entityId],
          actor: ctx.actor,
        },
        async () => {
          await tx
            .update(vendor)
            .set({ notes: "touch donor" })
            .where(eq(vendor.id, lose.entityId));
          await tx.execute(
            sql`UPDATE "Entity" SET "mergedIntoId" = ${keep.entityId}::uuid, "deletedAt" = now() WHERE id = ${lose.entityId}::uuid`,
          );
          await tx
            .delete(entityExternalId)
            .where(eq(entityExternalId.id, victimExt!.id));
        },
      );
      receiptId = res.receiptId;
    });

    await getDb(ctx.db).insert(entityExternalId).values({
      entityKind: "product",
      entityId: otherProd.id,
      source: "syn-ext",
      kind: "retailer_sku",
      externalId: secretVal,
      isPrimary: true,
    });

    let caught: unknown;
    try {
      await undoWriteReceipt(ctx.db, receiptId, ctx.actor);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WriteReceiptUndoConflictError);
    const conflictErr = caught as WriteReceiptUndoConflictError;
    expect(conflictErr.conflicts[0]?.reason).toBe("constraint_violation");
    expect(conflictErr.message).not.toContain(secretVal);
    expect(JSON.stringify(conflictErr.conflicts)).not.toContain(secretVal);
  });

  it("extracts nested PG constraint errors deeper than one cause level during restore", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Deep Cause Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Deep Cause Lose",
    });
    let receiptId = "";
    await withTransaction(ctx.db, async (tx) => {
      const res = await withWriteReceipt(
        tx,
        {
          entityKind: "vendor",
          survivorId: keep.entityId,
          donorIds: [lose.entityId],
          actor: ctx.actor,
        },
        async () => {
          await tx
            .update(vendor)
            .set({ notes: "touch-deep-cause" })
            .where(eq(vendor.id, lose.entityId));
          await tx.execute(
            sql`UPDATE "Entity" SET "mergedIntoId" = ${keep.entityId}::uuid, "deletedAt" = now() WHERE id = ${lose.entityId}::uuid`,
          );
        },
      );
      receiptId = res.receiptId;
    });

    await expect(
      withTransaction(ctx.db, async (tx) => {
        const proto = Object.getPrototypeOf(tx) as {
          execute: (this: typeof tx, query: unknown) => unknown;
        };
        const originalExecute = proto.execute;
        let injected = false;
        proto.execute = function (this: typeof tx, query: unknown) {
          const text = JSON.stringify(query);
          if (!injected && text.includes("pop_before")) {
            injected = true;
            const pgError = Object.assign(
              new Error("duplicate key value violates unique constraint"),
              {
                code: "23505",
                table: "Vendor",
                constraint: "Vendor_synthetic_deep_key",
              },
            );
            const middle = new Error("Drizzle query wrapper", {
              cause: pgError,
            });
            throw new Error("Outer wrapper", { cause: middle });
          }
          return originalExecute.call(this, query);
        };
        try {
          await undoWriteReceipt(tx, receiptId, ctx.actor);
        } finally {
          proto.execute = originalExecute;
        }
      }),
    ).rejects.toMatchObject({
      name: "WriteReceiptUndoConflictError",
      conflicts: [
        expect.objectContaining({
          reason: "constraint_violation",
          tableName: "Vendor",
          label: "Vendor (Vendor_synthetic_deep_key)",
          detail: "unique_constraint_conflict",
        }),
      ],
    });
  });

  // Ensure mergeFinancialTransactionsCore import stays exercised with non-ID booking codes too.
  it("refuses mergeFinancialTransactionsCore undo when a new Expense targets survivor by bookingTransactionCode", async () => {
    const account = await seedEntity(
      ctx.db,
      financialAccount,
      "financialAccount",
      {
        name: "Synthetic Core Booking Acct",
        identity: { kind: "credit_card", network: "visa" },
        cardNumbers: [],
      },
    );
    const keeper = await seedEntity(
      ctx.db,
      financialTransaction,
      "financialTransaction",
      {
        accountId: account.id,
        postedDate: "2026-08-24",
        transactionDate: "2026-08-24",
        amount: 4200n,
        status: "posted",
        kind: "purchase",
        merchant: "Synthetic Core Booking",
      },
    );
    const loser = await seedEntity(
      ctx.db,
      financialTransaction,
      "financialTransaction",
      {
        accountId: account.id,
        postedDate: "2026-08-24",
        transactionDate: "2026-08-24",
        amount: 4200n,
        status: "posted",
        kind: "purchase",
        merchant: "Synthetic Core Booking",
      },
    );

    await mergeFinancialTransactionsCore(
      ctx.db,
      {
        keepId: parseShortcodeFor("financialTransaction", keeper.shortcode),
        mergeIds: [parseShortcodeFor("financialTransaction", loser.shortcode)],
      },
      ctx.actor,
    );

    const store = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Core Booking Store",
    });
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: store.output.id,
      date: "2026-08-24",
    });
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: pur.entityId,
        name: "Synthetic Later Booking Expense",
        cost: 4200n,
        date: "2026-08-24",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
        bookingTransactionCode: keeper.shortcode,
      },
    ]);

    const latest = await runLatestUndoableMerge(ctx.db, {
      id: keeper.shortcode,
    });
    expect(latest.status).toBe("blocked");
  });
});
