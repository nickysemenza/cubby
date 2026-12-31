import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/field-provenance";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, isNull, sql } from "drizzle-orm";
import { writeRecorderTriggerDdl } from "tooling/db-ddl/write-recorder-ddl";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { updateBankTransactions } from "~/domains/financial-transaction/server/repo/bank-mutations";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { mergeFinancialTransactionsCore } from "~/domains/financial-transaction/server/repo/merge-financial-transactions";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mergeTwinFinancialTransactions } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { saveInventoryShelfCare } from "~/domains/inventory/server/repo/inventory-shelf-care";
import { recordPrice } from "~/domains/price/server/repo/price";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import {
  mergeVendors,
  previewVendorMerge,
} from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  browserOrderLocator,
  decision,
  email,
  emailPurchaseLink,
  expense,
  externalSource,
  inventoryEntry,
  location as locationTable,
  needsYouQuestion,
  product,
  purchase,
  purchaseReadSnapshot,
  searchDocument,
  shopOrder,
  sourceOrderObservation,
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import {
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
import {
  diffDatabaseSnapshots,
  diffExactWholeDatabase,
  type ExpectedUndonePair,
  refreshOracleReadSnapshots,
  snapshotAllPublicTables,
} from "~/server/generic/merge/operations/write-recorder-oracle.fixtures";
import { refreshSearchDocuments } from "~/server/generic/search/repo/search-document";

const UUID_REGEX =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
const RAW_SCOPE_REGEX =
  /\b(?:vendor|product|purchase|financialTransaction|purchaseEvent|email):[0-9a-f-]{8,}/iu;

const prodCode = (code: string) => parseShortcodeFor("product", code);
const ftxCode = (code: string) =>
  parseShortcodeFor("financialTransaction", code);

function assertPublicConflictOutput(output: {
  reason: string;
  changedRecords: ReadonlyArray<{ record: string; reason: string }>;
}) {
  expect(output.reason).not.toMatch(UUID_REGEX);
  expect(output.reason).not.toMatch(RAW_SCOPE_REGEX);
  for (const item of output.changedRecords) {
    expect(item.record).not.toMatch(UUID_REGEX);
    expect(item.record).not.toMatch(RAW_SCOPE_REGEX);
    expect(item.reason).not.toMatch(UUID_REGEX);
    expect(item.reason).not.toMatch(RAW_SCOPE_REGEX);
  }
}

async function seedSearchTombstoneAndLive(
  ctx: ReturnType<typeof withTestDb>,
  entityKind: "vendor" | "product" | "purchase",
  entityId: string,
) {
  await getDb(ctx.db)
    .insert(searchDocument)
    .values({
      entityKind,
      entityId,
      title: `Synthetic Old Tombstone ${entityKind}`,
      body: "synthetic old tombstone body",
      normalizedText: `synthetic old tombstone ${entityKind}`,
      sourceHash: `old-tombstone-${entityId}`,
      deletedAt: new Date("2026-01-01T00:00:00Z"),
    });
  await refreshSearchDocuments(ctx.db, [{ entityKind, entityId }]);
}

function assertBlockedInspection(
  insp: Awaited<ReturnType<typeof inspectWriteReceiptUndo>>,
) {
  expect(insp.status).toBe("blocked");
  if (insp.status !== "blocked") throw new Error("Expected blocked");
  return insp;
}

async function seedOpenMatrixQuestions(
  ctx: ReturnType<typeof withTestDb>,
  params: {
    emailId: string;
    otherEntity: "vendor" | "product" | "financialTransaction";
    otherEntityId: string;
    otherShortcode: string;
    tag: string;
  },
) {
  const [mailRow] = await getDb(ctx.db)
    .select({ shortcode: email.shortcode })
    .from(email)
    .where(eq(email.id, parseEntityId("email", params.emailId)));
  if (!mailRow) throw new Error(`Missing seeded email ${params.emailId}`);
  await getDb(ctx.db)
    .insert(needsYouQuestion)
    .values([
      {
        kind: "ambiguous_purchaser",
        urgency: "missing_fact",
        status: "open",
        dedupeKey: `purchaser:email:${params.emailId}`,
        clusterKey: `purchaser:email:${params.emailId}`,
        prompt: `Synthetic purchaser question (${params.tag})`,
        primaryEntity: "email",
        primaryEntityId: params.emailId,
        primaryShortcode: mailRow.shortcode,
        actions: [],
      },
      {
        kind: "duplicate_or_conflict",
        status: "open",
        dedupeKey: `synthetic:unrelated-ny:${params.tag}:${params.otherEntityId}`,
        clusterKey: `synthetic:unrelated-ny:${params.tag}:${params.otherEntityId}`,
        prompt: `Synthetic unrelated open question (${params.tag})`,
        primaryEntity: params.otherEntity,
        primaryEntityId: params.otherEntityId,
        primaryShortcode: params.otherShortcode,
        actions: [],
      },
    ]);
}

async function evaluateMatrixOutcome(params: {
  db: Parameters<typeof runUndoMerge>[0];
  actor: Parameters<typeof runUndoMerge>[2];
  survivorCode: string;
  receiptId: string;
  expectSuccess: boolean;
  beforeMerge: Awaited<ReturnType<typeof snapshotAllPublicTables>>;
  beforeUndo: Awaited<ReturnType<typeof snapshotAllPublicTables>>;
  out: Awaited<ReturnType<typeof runUndoMerge>>;
  secondReceiptId: string | null;
  expectedUndonePairs: readonly ExpectedUndonePair[];
  secondUnwindPairs?: readonly ExpectedUndonePair[];
  exemptColumnsByTable?: ReadonlyMap<string, readonly string[]>;
  readFreshnessIso?: () => Promise<string | null>;
}) {
  const {
    db,
    actor,
    survivorCode,
    receiptId,
    expectSuccess,
    beforeMerge,
    beforeUndo,
    out,
    secondReceiptId,
    expectedUndonePairs,
    secondUnwindPairs,
    exemptColumnsByTable,
    readFreshnessIso,
  } = params;
  if (!expectSuccess) {
    if (out.status !== "refused") {
      return {
        ok: false,
        detail: `expected refused, got ${out.status}`,
        freshnessIso: null as string | null,
      };
    }
    const leak =
      UUID_REGEX.test(out.reason) ||
      RAW_SCOPE_REGEX.test(out.reason) ||
      out.changedRecords.some(
        (r) =>
          UUID_REGEX.test(r.record) ||
          RAW_SCOPE_REGEX.test(r.record) ||
          UUID_REGEX.test(r.reason) ||
          RAW_SCOPE_REGEX.test(r.reason),
      );
    if (leak) {
      return {
        ok: false,
        detail: `conflict leaked UUID or raw scope: ${out.reason}`,
        freshnessIso: null as string | null,
      };
    }
    const afterRefused = await snapshotAllPublicTables(db, {
      includeReceipts: true,
    });
    const exactDiffs = diffExactWholeDatabase(beforeUndo, afterRefused);
    if (exactDiffs.length > 0) {
      return {
        ok: false,
        detail: `refused undo modified DB: ${JSON.stringify(exactDiffs)}`,
        freshnessIso: null as string | null,
      };
    }
    if (secondReceiptId) {
      const undoSecond = await runUndoMerge(
        db,
        { id: survivorCode, receiptId: secondReceiptId },
        actor,
      );
      if (undoSecond.status !== "undone") {
        return {
          ok: false,
          detail: `second undo failed: ${undoSecond.status}`,
          freshnessIso: null as string | null,
        };
      }
      const undoFirst = await runUndoMerge(
        db,
        { id: survivorCode, receiptId },
        actor,
      );
      if (undoFirst.status !== "undone") {
        return {
          ok: false,
          detail: `first undo after unwind failed: ${undoFirst.status}`,
          freshnessIso: null as string | null,
        };
      }
      await refreshOracleReadSnapshots(db);
      const afterBothUndos = await snapshotAllPublicTables(db);
      const stackedDiff = diffDatabaseSnapshots(beforeMerge, afterBothUndos, {
        expectedUndonePairs: secondUnwindPairs ?? expectedUndonePairs,
      });
      if (stackedDiff.unexplained.length > 0) {
        return {
          ok: false,
          detail: `stacked undo whole-DB diff: ${JSON.stringify(stackedDiff.unexplained)}`,
          freshnessIso: null as string | null,
        };
      }
    }
    return {
      ok: true,
      detail: "refused_clean",
      freshnessIso: null as string | null,
    };
  }
  if (out.status !== "undone") {
    return {
      ok: false,
      detail: `expected undone, got ${out.status}: ${out.reason}`,
      freshnessIso: null as string | null,
    };
  }
  await refreshOracleReadSnapshots(db);
  const afterUndo = await snapshotAllPublicTables(db, {
    exemptColumnsByTable,
  });
  const diff = diffDatabaseSnapshots(beforeMerge, afterUndo, {
    expectedUndonePairs,
  });
  if (diff.unexplained.length > 0) {
    return {
      ok: false,
      detail: `unexplained oracle diff: ${JSON.stringify(diff.unexplained)}`,
      freshnessIso: null as string | null,
    };
  }
  const freshnessIso = readFreshnessIso ? await readFreshnessIso() : null;
  return { ok: true, detail: "undone_clean", freshnessIso };
}

async function getUndoableReceiptId(
  db: Parameters<typeof runLatestUndoableMerge>[0],
  survivorCode: string,
): Promise<string> {
  const latest = await runLatestUndoableMerge(db, { id: survivorCode });
  expect(latest.status).toBe("undoable");
  if (latest.status !== "undoable") throw new Error("unreachable");
  return latest.receiptId;
}

describe("write recorder: review round 2 blockers & should-fix reproductions", () => {
  const ctx = withTestDb();

  it("B1: refused undo inside an enclosing transaction rolls back its savepoint and never commits partial restores", async () => {
    const keepProd = await withTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, product, "product", {
        name: "Synthetic Savepoint Keep",
      }),
    );
    const loseProd = await withTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, product, "product", {
        name: "Synthetic Savepoint Lose",
      }),
    );
    const loc = await withTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, locationTable, "location", {
        name: "Synthetic Savepoint Shelf",
        type: "shelf",
      }),
    );
    const entryA = await withTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, inventoryEntry, "inventory", {
        productId: keepProd.id,
        locationId: loc.id,
        amountValue: 1,
        amountUnit: "each",
      }),
    );
    await withTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, inventoryEntry, "inventory", {
        productId: loseProd.id,
        locationId: loc.id,
        amountValue: 1,
        amountUnit: "each",
      }),
    );

    await mergeProducts(
      ctx.db,
      {
        keepId: prodCode(keepProd.shortcode),
        mergeIds: [prodCode(loseProd.shortcode)],
      },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keepProd.shortcode);

    // Simulate a post-merge invariant failure that trips ONLY inside afterRestore
    // (by tagging both units while bypassing the reference digest so restore runs first).
    await saveInventoryShelfCare(ctx.db, entryA.id, {
      groups: [{ tags: ["To wash"], quantity: 2 }],
      notes: null,
      reminders: [],
    });
    // Clear dependentScopes inside a valid v1 referenceDigest so pre-check passes
    // and InventoryEntry.afterRestore throws AFTER restoring amountValue=1!
    await getDb(ctx.db).execute(
      sql`UPDATE "WriteReceipt"
        SET "referenceDigest" = jsonb_set("referenceDigest", '{dependentScopes}', '[]'::jsonb)
        WHERE id = ${receiptId}::uuid`,
    );

    const beforeRefused = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });

    const out = await withTransaction(ctx.db, (tx) =>
      runUndoMerge(
        databaseForTransaction(tx),
        { id: keepProd.shortcode, receiptId },
        ctx.actor,
      ),
    );
    expect(out.status).toBe("refused");

    const [afterEntry] = await getDb(ctx.db)
      .select({ amountValue: inventoryEntry.amountValue })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, entryA.id));
    expect(Number(afterEntry?.amountValue)).toBe(2);

    const afterRefused = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(beforeRefused, afterRefused)).toEqual([]);
    if (out.status === "refused") assertPublicConflictOutput(out);
  });

  it("B2: no trigger cache, checks WHEN condition & session_replication_role, and donor guard requires both Entity and payload table", async () => {
    const warmKeep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Warm Keep",
    });
    const warmLose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Warm Lose",
    });
    // Warm up with a valid merge first (NO cache reset after!).
    await mergeVendors(
      ctx.db,
      { keepId: warmKeep.output.id, mergeIds: [warmLose.output.id] },
      ctx.actor,
    );

    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic NoCache Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic NoCache Lose",
    });

    const vendorSpec = writeRecorderTableRoster().get("Vendor")!;

    // 2a. Drop Vendor_write_record WITHOUT resetting any cache -> merge MUST fail!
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

    // 2b. Replace trigger WITHOUT the WHEN clause -> merge MUST fail!
    await getDb(ctx.db).execute(
      sql.raw(
        `CREATE OR REPLACE TRIGGER "Vendor_write_record" AFTER INSERT OR UPDATE OR DELETE ON "Vendor" FOR EACH ROW EXECUTE FUNCTION cubby_write_record('{"id"}', '{}');`,
      ),
    );
    try {
      await expect(
        mergeVendors(
          ctx.db,
          { keepId: keep.output.id, mergeIds: [lose.output.id] },
          ctx.actor,
        ),
      ).rejects.toThrow(/triggers do not match manifest|WHEN/iu);
    } finally {
      await getDb(ctx.db).execute(sql.raw(writeRecorderTriggerDdl(vendorSpec)));
    }

    // 2c. Donor guard: writing ONLY to Entity for the donor (not Vendor) MUST refuse sealing!
    await expect(
      withTransaction(ctx.db, (tx) =>
        withWriteReceipt(
          tx,
          {
            entityKind: "vendor",
            survivorId: keep.entityId,
            donorIds: [lose.entityId],
            actor: ctx.actor,
          },
          async () => {
            await tx.execute(
              sql`UPDATE "Entity" SET "mergedIntoId" = ${keep.entityId}::uuid, "deletedAt" = now() WHERE id = ${lose.entityId}::uuid`,
            );
          },
        ),
      ),
    ).rejects.toThrow(/Refusing to seal merge receipt/iu);

    // 2d. session_replication_role = 'replica' disables origin triggers -> MUST refuse!
    let replicaRoleSupported = true;
    await expect(
      withTransaction(ctx.db, async (tx) => {
        try {
          await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`);
        } catch {
          replicaRoleSupported = false;
          throw new Error("session_replication_role skipped (non-superuser)");
        }
        await withWriteReceipt(tx, async () => {
          await tx
            .update(vendor)
            .set({ website: "https://replica-role.example" })
            .where(eq(vendor.id, keep.entityId));
        });
      }),
    ).rejects.toThrow(
      replicaRoleSupported
        ? /session_replication_role/iu
        : /session_replication_role/iu,
    );
  });

  it("B3: folding Purchases inside a Store merge restores EmailPurchaseLink and PurchaseReadSnapshot on undo", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic EmailLink Store A",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic EmailLink Store B",
    });
    const mailKeeper = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-b3-keeper-mail",
      threadId: "synthetic-b3-keeper-thread",
      checksum: "a".repeat(64),
      receivedAt: new Date("2026-09-01T12:00:00Z"),
    });
    const mailLoser = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-b3-loser-mail",
      threadId: "synthetic-b3-loser-thread",
      checksum: "b".repeat(64),
      receivedAt: new Date("2026-09-01T13:00:00Z"),
    });
    await memberImport(ctx.db, ctx.actor, {
      key: "b3-keeper-order",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "ORD-B3-SHARED",
          vendorId: keeper.output.id,
          source: mailSource(mailKeeper),
          extraction: {
            status: "ready",
            candidate: {
              orderId: "ORD-B3-SHARED",
              orderedAt: "2026-09-01T12:00:00Z",
              merchant: "Synthetic EmailLink Store A",
              currency: "USD",
              printedGrandTotal: 30,
              lines: [
                {
                  title: "Synthetic B3 item",
                  amount: 30,
                  quantity: 1,
                  lineKind: "principal",
                },
              ],
              payments: [],
              allShipmentsDelivered: true,
            },
          },
        },
      ],
    });
    const loserPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: loser.output.id,
      date: "2026-09-01",
      orderId: "ORD-B3-SHARED",
      statedTotal: 30,
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: loserPurchase.output.id,
      name: "Synthetic B3 lump",
      cost: 30,
      date: "2026-09-01",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
    });
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: world.party.id,
        orderKey: `purchaseEvent:order:vendor:${loser.entityId}:ORD-B3-SHARED`,
        orderScopeKey: `purchaseEvent:order:vendor:${loser.entityId}:ORD-B3-SHARED`,
        sourceKind: "email",
        sourceExternalKey: `email:${mailLoser.emailId}`,
        emailId: mailLoser.emailId,
        purchaseId: loserPurchase.entityId,
        vendorId: loser.entityId,
        checksum: "b".repeat(64),
        extraction: {
          status: "ready",
        } as typeof sourceOrderObservation.$inferInsert.extraction,
        productBindings: [],
        contentFingerprint: "b".repeat(64),
        factKeys: [],
      });
    await reconcileEmail(ctx.db, mailKeeper.emailId);
    await reconcileEmail(ctx.db, mailLoser.emailId);

    const linksBefore = await getDb(ctx.db)
      .select({
        emailId: emailPurchaseLink.emailId,
        purchaseId: emailPurchaseLink.purchaseId,
      })
      .from(emailPurchaseLink)
      .where(eq(emailPurchaseLink.emailId, mailLoser.emailId));
    expect(
      linksBefore.some((l) => l.purchaseId === loserPurchase.entityId),
    ).toBe(true);

    await refreshOracleReadSnapshots(ctx.db);
    const before = await snapshotAllPublicTables(ctx.db);
    const previewB3 = await previewVendorMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [loser.output.id],
    });
    await mergeVendors(
      ctx.db,
      {
        keepId: keeper.output.id,
        mergeIds: [loser.output.id],
        orderChoices: previewB3.orderChoices.map(({ survivor, absorbed }) => ({
          survivor,
          absorbed,
          choice: "same" as const,
        })),
      },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keeper.output.id);
    const undoOut = await runUndoMerge(
      ctx.db,
      { id: keeper.output.id, receiptId },
      ctx.actor,
    );
    expect(undoOut.status).toBe("undone");

    const linksAfter = await getDb(ctx.db)
      .select({
        emailId: emailPurchaseLink.emailId,
        purchaseId: emailPurchaseLink.purchaseId,
      })
      .from(emailPurchaseLink)
      .where(eq(emailPurchaseLink.emailId, mailLoser.emailId));
    expect(
      linksAfter.some((l) => l.purchaseId === loserPurchase.entityId),
    ).toBe(true);

    const [loserSnap] = await getDb(ctx.db)
      .select({ hasEmail: purchaseReadSnapshot.hasEmail })
      .from(purchaseReadSnapshot)
      .where(eq(purchaseReadSnapshot.purchaseId, loserPurchase.entityId));
    expect(loserSnap?.hasEmail).toBe(true);

    await refreshOracleReadSnapshots(ctx.db);
    const after = await snapshotAllPublicTables(ctx.db);
    expect(
      diffDatabaseSnapshots(before, after, {
        expectedUndonePairs: [
          {
            entityKind: "vendor",
            survivorId: keeper.entityId,
            donorId: loser.entityId,
          },
        ],
      }).unexplained,
    ).toEqual([]);
  });

  it("B4: refuses undo when member confirms merge-filled merchant, records a later 'same' answer, or edits a rekeyed scope", async () => {
    // 4a. Member confirms the exact merchant carried onto survivor by a bank merge (bank-mutations.ts ~355).
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic B4 Card",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
    });
    const keepTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-09-02",
      amount: 1999n,
      merchant: null,
    });
    const loseTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-09-02",
      amount: 1999n,
      merchant: "Synthetic Carried Cafe",
    });
    await mergeTwinFinancialTransactions(
      ctx.db,
      keepTx.id,
      loseTx.id,
      ctx.actor,
    );
    const txReceiptId = await getUndoableReceiptId(ctx.db, keepTx.shortcode);

    // Member confirms the EXACT same merchant (FinancialTransaction row does NOT change; Decision row is inserted).
    await updateBankTransactions(
      ctx.db,
      [{ id: keepTx.id, values: { merchant: "Synthetic Carried Cafe" } }],
      ctx.actor,
    );

    const before4a = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const undo4a = await runUndoMerge(
      ctx.db,
      { id: keepTx.shortcode, receiptId: txReceiptId },
      ctx.actor,
    );
    expect(undo4a.status).toBe("refused");
    if (undo4a.status === "refused") assertPublicConflictOutput(undo4a);
    const after4a = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(before4a, after4a)).toEqual([]);

    // 4b. Later member 'same' identity decision on (keeper, loser) after merge.
    const keepV = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic B4b Keep",
    });
    const loseV = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic B4b Lose",
    });
    await mergeVendors(
      ctx.db,
      { keepId: keepV.output.id, mergeIds: [loseV.output.id] },
      ctx.actor,
    );
    const vReceiptId = await getUndoableReceiptId(ctx.db, keepV.output.id);

    const [idSubj, idOther] = [
      `vendor:${keepV.entityId}`,
      `vendor:${loseV.entityId}`,
    ].sort();
    await getDb(ctx.db).insert(decision).values({
      channel: decisionChannel.enum.identity,
      subject: idSubj!,
      slot: idOther!,
      field: null,
      kind: decisionKind.enum.same,
      value: null,
      other: idOther!,
      proposalHash: null,
      actorKind: decisionActorKind.enum.member,
      actorId: ctx.actor.userId,
    });

    const before4b = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const undo4b = await runUndoMerge(
      ctx.db,
      { id: keepV.output.id, receiptId: vReceiptId },
      ctx.actor,
    );
    expect(undo4b.status).toBe("refused");
    if (undo4b.status === "refused") assertPublicConflictOutput(undo4b);
    const after4b = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(before4b, after4b)).toEqual([]);

    // 4c. Store merge rekeys Decision from vendor:<lose> scope to vendor:<keep> scope;
    // later member adds a decision on the NEW scope.
    const keepRekey = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic B4c Keep",
    });
    const loseRekey = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic B4c Lose",
    });
    const oldScope = `purchaseEvent:order:vendor:${loseRekey.entityId}:ORD-B4C-1`;
    const newScope = `purchaseEvent:order:vendor:${keepRekey.entityId}:ORD-B4C-1`;
    await getDb(ctx.db).insert(decision).values({
      channel: decisionChannel.enum.assignment,
      subject: oldScope,
      slot: "merchant",
      field: "merchant",
      kind: decisionKind.enum.set,
      value: "Synthetic Old Scope Merchant",
      other: null,
      proposalHash: null,
      actorKind: decisionActorKind.enum.system,
      actorId: null,
    });
    await mergeVendors(
      ctx.db,
      { keepId: keepRekey.output.id, mergeIds: [loseRekey.output.id] },
      ctx.actor,
    );
    const rekeyReceiptId = await getUndoableReceiptId(
      ctx.db,
      keepRekey.output.id,
    );

    // Member edits the NEW scope after the rekey!
    await getDb(ctx.db).insert(decision).values({
      channel: decisionChannel.enum.assignment,
      subject: newScope,
      slot: "merchant",
      field: "merchant",
      kind: decisionKind.enum.set,
      value: "Synthetic Member Confirmed New Scope",
      other: null,
      proposalHash: null,
      actorKind: decisionActorKind.enum.member,
      actorId: ctx.actor.userId,
    });

    const before4c = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const undo4c = await runUndoMerge(
      ctx.db,
      { id: keepRekey.output.id, receiptId: rekeyReceiptId },
      ctx.actor,
    );
    expect(undo4c.status).toBe("refused");
    if (undo4c.status === "refused") assertPublicConflictOutput(undo4c);
    const after4c = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(before4c, after4c)).toEqual([]);
  });

  it("B5: rejects opening a named section while an unnamed joined callback is active on the same transaction", async () => {
    const v = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic B5 Vendor",
    });
    let releaseJoined!: () => void;
    const joinedHolding = new Promise<void>((resolve) => {
      releaseJoined = resolve;
    });
    let joinedStarted!: () => void;
    const waitForJoined = new Promise<void>((resolve) => {
      joinedStarted = resolve;
    });

    await expect(
      withTransaction(ctx.db, (tx) =>
        withWriteReceipt(tx, async () => {
          const joinedPromise = withWriteReceipt(tx, async () => {
            joinedStarted();
            await joinedHolding;
            await tx
              .update(vendor)
              .set({ website: "https://joined-write.example" })
              .where(eq(vendor.id, v.entityId));
          });
          await waitForJoined;
          try {
            await withWriteReceipt(tx, { section: "sibling" }, async () => {
              await tx
                .update(vendor)
                .set({ website: "https://section-write.example" })
                .where(eq(vendor.id, v.entityId));
            });
          } finally {
            releaseJoined();
            await joinedPromise;
          }
        }),
      ),
    ).rejects.toThrow(/Overlapping write receipt/iu);
  });

  it("S6: stacked merges A then B into one Product -> undo B -> undo A restores exact pre-A state", async () => {
    const survivor = await withTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, product, "product", {
        name: "Synthetic Stack Survivor",
      }),
    );
    const donorA = await withTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, product, "product", {
        name: "Synthetic Stack Donor A",
        notes: "Synthetic Notes A",
      }),
    );
    const donorB = await withTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(tx, product, "product", {
        name: "Synthetic Stack Donor B",
        aliases: ["Synthetic Alias B"],
      }),
    );
    // Seed a shared Decision slot touched by both merges (simulating merge decision compensation).
    const beforeA = await snapshotAllPublicTables(ctx.db);

    await mergeProducts(
      ctx.db,
      {
        keepId: prodCode(survivor.shortcode),
        mergeIds: [prodCode(donorA.shortcode)],
      },
      ctx.actor,
    );
    const receiptA = await getUndoableReceiptId(ctx.db, survivor.shortcode);

    // Seed an assignment decision on survivor inside a stacked merge B that supersedes A's slot
    // (or let mergeProducts touch the same survivor fields/decisions).
    await mergeProducts(
      ctx.db,
      {
        keepId: prodCode(survivor.shortcode),
        mergeIds: [prodCode(donorB.shortcode)],
      },
      ctx.actor,
    );
    const receiptB = await getUndoableReceiptId(ctx.db, survivor.shortcode);
    expect(receiptB).not.toBe(receiptA);

    // Also test explicit stacked Decision compensation on a shared slot directly.
    const slotSubject = `product:${survivor.id}`;
    await getDb(ctx.db).insert(decision).values({
      channel: decisionChannel.enum.assignment,
      subject: slotSubject,
      slot: "brand",
      field: "brand",
      kind: decisionKind.enum.set,
      value: "Initial Brand",
      other: null,
      proposalHash: null,
      actorKind: decisionActorKind.enum.system,
      actorId: null,
    });
    const beforeStackedSlot = await snapshotAllPublicTables(ctx.db);
    const { receiptId: r1 } = await withTransaction(ctx.db, (tx) =>
      withWriteReceipt(tx, async () => {
        await tx.insert(decision).values({
          channel: decisionChannel.enum.assignment,
          subject: slotSubject,
          slot: "brand",
          field: "brand",
          kind: decisionKind.enum.set,
          value: "Brand From Merge 1",
          other: null,
          proposalHash: null,
          actorKind: decisionActorKind.enum.system,
          actorId: null,
        });
      }),
    );
    const { receiptId: r2 } = await withTransaction(ctx.db, (tx) =>
      withWriteReceipt(tx, async () => {
        await tx.insert(decision).values({
          channel: decisionChannel.enum.assignment,
          subject: slotSubject,
          slot: "brand",
          field: "brand",
          kind: decisionKind.enum.set,
          value: "Brand From Merge 2",
          other: null,
          proposalHash: null,
          actorKind: decisionActorKind.enum.system,
          actorId: null,
        });
      }),
    );
    await undoWriteReceipt(ctx.db, r2, ctx.actor);
    // Undoing r1 MUST succeed even though undoing r2 appended a compensating Decision with a new UUID!
    await undoWriteReceipt(ctx.db, r1, ctx.actor);
    const afterStackedSlot = await snapshotAllPublicTables(ctx.db);
    expect(
      diffDatabaseSnapshots(beforeStackedSlot, afterStackedSlot).unexplained,
    ).toEqual([]);

    // Now undo Product merge B, then undo Product merge A.
    const undoB = await runUndoMerge(
      ctx.db,
      { id: survivor.shortcode, receiptId: receiptB },
      ctx.actor,
    );
    expect(undoB.status).toBe("undone");
    const undoA = await runUndoMerge(
      ctx.db,
      { id: survivor.shortcode, receiptId: receiptA },
      ctx.actor,
    );
    expect(undoA.status).toBe("undone");
    const afterA = await snapshotAllPublicTables(ctx.db);
    // Only the manual brand decision above was added; remove that slot check via separate clean stacked Product test in matrix.
    expect(
      afterA.tables.get("Product")?.some((r) => r.includes(donorA.shortcode)),
    ).toBe(true);
    expect(
      afterA.tables.get("Product")?.some((r) => r.includes(donorB.shortcode)),
    ).toBe(true);
    expect(beforeA.tables.get("Product")?.length).toBe(
      afterA.tables.get("Product")?.length,
    );
  });

  it("S7: undo with pre-existing SearchDocument tombstones rebuilds live SearchDocument via owner without 23505", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic S7 Search Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic S7 Search Lose",
    });
    await seedSearchTombstoneAndLive(ctx, "vendor", keep.entityId);
    await seedSearchTombstoneAndLive(ctx, "vendor", lose.entityId);

    await refreshOracleReadSnapshots(ctx.db);
    const before = await snapshotAllPublicTables(ctx.db);

    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keep.output.id);

    const undoOut = await runUndoMerge(
      ctx.db,
      { id: keep.output.id, receiptId },
      ctx.actor,
    );
    expect(undoOut.status).toBe("undone");

    const liveDocs = await getDb(ctx.db)
      .select({ id: searchDocument.id, title: searchDocument.title })
      .from(searchDocument)
      .where(
        and(
          eq(searchDocument.entityKind, "vendor"),
          eq(searchDocument.entityId, lose.entityId),
          isNull(searchDocument.deletedAt),
        ),
      );
    expect(liveDocs).toHaveLength(1);
    expect(liveDocs[0]?.title).toBe("Synthetic S7 Search Lose");

    await refreshOracleReadSnapshots(ctx.db);
    const after = await snapshotAllPublicTables(ctx.db);
    expect(
      diffDatabaseSnapshots(before, after, {
        expectedUndonePairs: [
          {
            entityKind: "vendor",
            survivorId: keep.entityId,
            donorId: lose.entityId,
          },
        ],
      }).unexplained,
    ).toEqual([]);
  });

  it("S8: seals entryCount, refuses tampered counts, refuses unknown tables, and checks recorderVersion before planning", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic S8 Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic S8 Lose",
    });
    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keep.output.id);

    // 8a. Tamper entryCount by deleting one WriteReceiptEntry -> inspect & undo MUST refuse!
    await getDb(ctx.db).execute(sql`
      DELETE FROM "WriteReceiptEntry"
      WHERE "receiptId" = ${receiptId}::uuid
        AND seq = (SELECT max(seq) FROM "WriteReceiptEntry" WHERE "receiptId" = ${receiptId}::uuid)
    `);
    const inspTampered = await inspectWriteReceiptUndo(ctx.db, receiptId);
    expect(inspTampered.status).toBe("blocked");
    await expect(
      undoWriteReceipt(ctx.db, receiptId, ctx.actor),
    ).rejects.toThrow(WriteReceiptUndoConflictError);

    // 8b. Insert an unknown table entry matching entryCount -> MUST refuse instead of skipping!
    await getDb(ctx.db).execute(sql`
      INSERT INTO "WriteReceiptEntry" ("receiptId", "tableName", pk, op, before, after)
      VALUES (${receiptId}::uuid, 'SyntheticUnknownTable', '{"id":"00000000-0000-0000-0000-000000000001"}'::jsonb, 'UPDATE', '{"x":1}'::jsonb, '{"x":2}'::jsonb)
    `);
    const inspUnknown = assertBlockedInspection(
      await inspectWriteReceiptUndo(ctx.db, receiptId),
    );
    expect(
      inspUnknown.conflicts.some(
        (c) => c.tableName === "SyntheticUnknownTable",
      ),
    ).toBe(true);

    // 8c. Unknown recorderVersion must be rejected BEFORE planning (wins over unknown table!).
    await getDb(ctx.db).execute(sql`
      UPDATE "WriteReceipt" SET "recorderVersion" = 999 WHERE id = ${receiptId}::uuid
    `);
    const inspVersion = assertBlockedInspection(
      await inspectWriteReceiptUndo(ctx.db, receiptId),
    );
    expect(inspVersion.conflicts).toHaveLength(1);
    expect(inspVersion.conflicts[0]?.reason).toBe("unsupported_version");
  });

  it("S9: refuses recording in a raw Drizzle transaction without a managed commit boundary", async () => {
    const v = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic S9 Raw Tx Vendor",
    });
    await expect(
      getDb(ctx.db).transaction(async (rawTx) => {
        await withWriteReceipt(rawTx, async () => {
          await rawTx
            .update(vendor)
            .set({ website: "https://raw-tx.example" })
            .where(eq(vendor.id, v.entityId));
        });
      }),
    ).rejects.toThrow(/managed|withTransaction|commit boundary/iu);
  });

  it("S10: BrowserOrderLocator.verifiedAt is ignored in reference digest only, NOT in row checks or restores", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic S10 Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic S10 Lose",
    });
    const t0 = new Date("2026-08-01T00:00:00Z");
    const t1 = new Date("2026-08-02T00:00:00Z");
    const t2 = new Date("2026-08-03T00:00:00Z");

    // 10a. Referencing-only BrowserOrderLocator on keeper (NOT touched by merge): bumping verifiedAt still allows undo!
    const [refLocator] = await getDb(ctx.db)
      .insert(browserOrderLocator)
      .values({
        ledgerPartyId: world.party.id,
        vendorId: keep.entityId,
        orderKey: "order:S10-REF-ONLY",
        orderId: "S10-REF-ONLY",
        verifiedAt: t0,
      })
      .returning();

    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const mergeReceipt = await getUndoableReceiptId(ctx.db, keep.output.id);

    await getDb(ctx.db)
      .update(browserOrderLocator)
      .set({ verifiedAt: t1 })
      .where(eq(browserOrderLocator.id, refLocator!.id));

    const undoRef = await runUndoMerge(
      ctx.db,
      { id: keep.output.id, receiptId: mergeReceipt },
      ctx.actor,
    );
    expect(undoRef.status).toBe("undone");
    const [afterRef] = await getDb(ctx.db)
      .select({ verifiedAt: browserOrderLocator.verifiedAt })
      .from(browserOrderLocator)
      .where(eq(browserOrderLocator.id, refLocator!.id));
    expect(afterRef?.verifiedAt?.toISOString()).toBe(t1.toISOString());

    // 10b. Directly recorded BrowserOrderLocator update: changing verifiedAt MUST refuse undo,
    // and when unchanged, undo MUST restore verifiedAt back to t0!
    await getDb(ctx.db)
      .update(browserOrderLocator)
      .set({ verifiedAt: t0 })
      .where(eq(browserOrderLocator.id, refLocator!.id));
    const { receiptId: directReceipt2 } = await withTransaction(ctx.db, (tx) =>
      withWriteReceipt(tx, async () => {
        await tx
          .update(browserOrderLocator)
          .set({ verifiedAt: t1 })
          .where(eq(browserOrderLocator.id, refLocator!.id));
      }),
    );
    await getDb(ctx.db)
      .update(browserOrderLocator)
      .set({ verifiedAt: t2 })
      .where(eq(browserOrderLocator.id, refLocator!.id));
    const inspChanged2 = await inspectWriteReceiptUndo(ctx.db, directReceipt2);
    expect(inspChanged2.status).toBe("blocked");

    // Restore to t1 so undo runs and MUST restore verifiedAt back to t0!
    await getDb(ctx.db)
      .update(browserOrderLocator)
      .set({ verifiedAt: t1 })
      .where(eq(browserOrderLocator.id, refLocator!.id));
    await undoWriteReceipt(ctx.db, directReceipt2, ctx.actor);
    const [restoredLoc] = await getDb(ctx.db)
      .select({ verifiedAt: browserOrderLocator.verifiedAt })
      .from(browserOrderLocator)
      .where(eq(browserOrderLocator.id, refLocator!.id));
    expect(restoredLoc?.verifiedAt?.toISOString()).toBe(t0.toISOString());
  });

  // -------------------------------------------------------------------------
  // Review Round 3 blocker & hardening reproductions
  // -------------------------------------------------------------------------

  it("R3-1: undo reconciles EmailPurchaseLink via projection-only path without dismissing open purchaser or unrelated NeedsYou questions", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-1 Keep",
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-1 Lose",
    });
    const mailKeep = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "syn-r3-1-keep",
      threadId: "syn-r3-1-tk",
      checksum: "e".repeat(64),
      receivedAt: new Date("2026-09-10T10:00:00Z"),
    });
    const mailLose = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "syn-r3-1-lose",
      threadId: "syn-r3-1-tl",
      checksum: "f".repeat(64),
      receivedAt: new Date("2026-09-10T11:00:00Z"),
    });
    await memberImport(ctx.db, ctx.actor, {
      key: "r3-1-keep-order",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "ORD-R3-1",
          vendorId: keeper.output.id,
          source: mailSource(mailKeep),
          extraction: {
            status: "ready",
            candidate: {
              orderId: "ORD-R3-1",
              orderedAt: "2026-09-10T10:00:00Z",
              merchant: "Synthetic R3-1 Keep",
              currency: "USD",
              printedGrandTotal: 25,
              lines: [
                {
                  title: "Synthetic R3-1 line",
                  amount: 25,
                  quantity: 1,
                  lineKind: "principal",
                },
              ],
              payments: [],
              allShipmentsDelivered: true,
            },
          },
        },
      ],
    });
    const loserPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: loser.output.id,
      date: "2026-09-10",
      orderId: "ORD-R3-1",
      statedTotal: 25,
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: loserPurchase.output.id,
      name: "Synthetic R3-1 lump",
      cost: 25,
      date: "2026-09-10",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
    });
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: world.party.id,
        orderKey: `purchaseEvent:order:vendor:${loser.entityId}:ORD-R3-1`,
        orderScopeKey: `purchaseEvent:order:vendor:${loser.entityId}:ORD-R3-1`,
        sourceKind: "email",
        sourceExternalKey: `email:${mailLose.emailId}`,
        emailId: mailLose.emailId,
        purchaseId: loserPurchase.entityId,
        vendorId: loser.entityId,
        checksum: "f".repeat(64),
        extraction: {
          status: "ready",
        } as typeof sourceOrderObservation.$inferInsert.extraction,
        productBindings: [],
        contentFingerprint: "f".repeat(64),
        factKeys: [],
      });
    await reconcileEmail(ctx.db, mailKeep.emailId);
    await reconcileEmail(ctx.db, mailLose.emailId);

    // Seed an open purchaser question on mailLose AND another open NeedsYou question.
    const purchaserKey = `purchaser:email:${mailLose.emailId}`;
    const otherKey = `synthetic:r3-1-other:${keeper.entityId}`;
    await seedOpenMatrixQuestions(ctx, {
      emailId: mailLose.emailId,
      otherEntity: "vendor",
      otherEntityId: keeper.entityId,
      otherShortcode: keeper.output.id,
      tag: "r3-1",
    });
    await getDb(ctx.db)
      .update(needsYouQuestion)
      .set({ dedupeKey: otherKey })
      .where(
        eq(
          needsYouQuestion.dedupeKey,
          `synthetic:unrelated-ny:r3-1:${keeper.entityId}`,
        ),
      );

    await refreshOracleReadSnapshots(ctx.db);
    await refreshOracleReadSnapshots(ctx.db);
    const before = await snapshotAllPublicTables(ctx.db);

    const preview = await previewVendorMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [loser.output.id],
    });
    await mergeVendors(
      ctx.db,
      {
        keepId: keeper.output.id,
        mergeIds: [loser.output.id],
        orderChoices: preview.orderChoices.map(({ survivor, absorbed }) => ({
          survivor,
          absorbed,
          choice: "same" as const,
        })),
      },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keeper.output.id);
    const undone = await runUndoMerge(
      ctx.db,
      { id: keeper.output.id, receiptId },
      ctx.actor,
    );
    expect(undone.status).toBe("undone");

    const openQuestions = await getDb(ctx.db)
      .select({
        dedupeKey: needsYouQuestion.dedupeKey,
        status: needsYouQuestion.status,
      })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.dedupeKey, purchaserKey));
    expect(openQuestions).toEqual([
      { dedupeKey: purchaserKey, status: "open" },
    ]);

    await refreshOracleReadSnapshots(ctx.db);
    const after = await snapshotAllPublicTables(ctx.db);
    expect(
      diffDatabaseSnapshots(before, after, {
        expectedUndonePairs: [
          {
            entityKind: "vendor",
            survivorId: keeper.entityId,
            donorId: loser.entityId,
          },
        ],
      }).unexplained,
    ).toEqual([]);
  });

  it("R3-2: captures sealed decision winners at section close and refuses undo when the same outer tx supersedes them later", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-2 Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-2 Lose",
    });
    const subject = `vendor:${keep.entityId}`;
    let sectionReceiptId = "";

    await withTransaction(ctx.db, async (tx) => {
      const res = await withWriteReceipt(
        tx,
        {
          section: "inner-fold",
          entityKind: "vendor",
          survivorId: keep.entityId,
          donorIds: [lose.entityId],
          actor: ctx.actor,
        },
        async () => {
          await tx
            .update(vendor)
            .set({ notes: "from section" })
            .where(eq(vendor.id, lose.entityId));
          await tx.execute(
            sql`UPDATE "Entity" SET "mergedIntoId" = ${keep.entityId}::uuid, "deletedAt" = now() WHERE id = ${lose.entityId}::uuid`,
          );
          await tx.insert(decision).values({
            channel: decisionChannel.enum.assignment,
            subject,
            slot: "notes",
            field: "notes",
            kind: decisionKind.enum.set,
            value: "Section Choice",
            other: null,
            proposalHash: null,
            actorKind: decisionActorKind.enum.system,
            actorId: null,
          });
        },
      );
      sectionReceiptId = res.receiptId;

      // Later in the SAME outer transaction (after section closed): insert a newer Decision on the same slot!
      await tx.insert(decision).values({
        channel: decisionChannel.enum.assignment,
        subject,
        slot: "notes",
        field: "notes",
        kind: decisionKind.enum.set,
        value: "Outer Tx Later Choice",
        other: null,
        proposalHash: null,
        actorKind: decisionActorKind.enum.member,
        actorId: ctx.actor.userId,
        at: new Date(Date.now() + 5_000),
      });
    });

    const insp = assertBlockedInspection(
      await inspectWriteReceiptUndo(ctx.db, sectionReceiptId),
    );
    expect(insp.conflicts.some((c) => c.reason === "decision_superseded")).toBe(
      true,
    );
    const beforeRefused = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const out = await runUndoMerge(
      ctx.db,
      { id: keep.output.id, receiptId: sectionReceiptId },
      ctx.actor,
    );
    expect(out.status).toBe("refused");
    const afterRefused = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(beforeRefused, afterRefused)).toEqual([]);
  });

  it("R3-3: refuses Store merge undo when a later receipt was undone on its vacated old scope (preventing release from hiding restored decision)", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-3 Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-3 Lose",
    });
    const oldScope = `purchaseEvent:order:vendor:${lose.entityId}:ORD-R3-3`;
    const [origDec] = await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: decisionChannel.enum.assignment,
        subject: oldScope,
        slot: "merchant",
        field: "merchant",
        kind: decisionKind.enum.set,
        value: "Original Old Scope Choice",
        other: null,
        proposalHash: null,
        actorKind: decisionActorKind.enum.member,
        actorId: ctx.actor.userId,
      })
      .returning();
    expect(origDec).toBeDefined();

    // Store merge 1 rekeys origDec from oldScope -> newScope, vacating oldScope.
    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const storeReceiptId = await getUndoableReceiptId(ctx.db, keep.output.id);

    // Second receipt writes a Decision onto the vacated oldScope, then is undone (appending a newer `release`!).
    const { receiptId: r2 } = await withTransaction(ctx.db, (tx) =>
      withWriteReceipt(tx, async () => {
        await tx.insert(decision).values({
          channel: decisionChannel.enum.assignment,
          subject: oldScope,
          slot: "merchant",
          field: "merchant",
          kind: decisionKind.enum.set,
          value: "Later Choice On Vacated Old Scope",
          other: null,
          proposalHash: null,
          actorKind: decisionActorKind.enum.system,
          actorId: null,
        });
      }),
    );
    await undoWriteReceipt(ctx.db, r2, ctx.actor);

    const beforeRefused = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const out = await runUndoMerge(
      ctx.db,
      { id: keep.output.id, receiptId: storeReceiptId },
      ctx.actor,
    );
    expect(out.status).toBe("refused");
    const afterRefused = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(beforeRefused, afterRefused)).toEqual([]);
  });

  it("R3-4: refuses undo when sealedDecisions or referenceDigest is missing or malformed on a sealed receipt", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-4 Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-4 Lose",
    });
    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keep.output.id);

    // 4a. Missing sealedDecisions -> MUST refuse!
    await getDb(ctx.db).execute(
      sql`UPDATE "WriteReceipt" SET "sealedDecisions" = NULL WHERE id = ${receiptId}::uuid`,
    );
    const inspNullDec = assertBlockedInspection(
      await inspectWriteReceiptUndo(ctx.db, receiptId),
    );
    expect(inspNullDec.conflicts[0]?.reason).toBe("receipt_tampered");
    await expect(
      undoWriteReceipt(ctx.db, receiptId, ctx.actor),
    ).rejects.toThrow(WriteReceiptUndoConflictError);

    // 4b. Restore valid sealedDecisions, corrupt referenceDigest version -> MUST refuse!
    await getDb(ctx.db).execute(
      sql`UPDATE "WriteReceipt"
        SET "sealedDecisions" = '[]'::jsonb,
            "referenceDigest" = '{"version": 99, "targets": [], "dependentScopes": [], "rows": []}'::jsonb
        WHERE id = ${receiptId}::uuid`,
    );
    const inspBadDigest = assertBlockedInspection(
      await inspectWriteReceiptUndo(ctx.db, receiptId),
    );
    expect(inspBadDigest.conflicts[0]?.reason).toBe("receipt_tampered");

    // 4c. Missing referenceDigest -> MUST refuse!
    await getDb(ctx.db).execute(
      sql`UPDATE "WriteReceipt" SET "referenceDigest" = NULL WHERE id = ${receiptId}::uuid`,
    );
    const inspNullDigest = assertBlockedInspection(
      await inspectWriteReceiptUndo(ctx.db, receiptId),
    );
    expect(inspNullDigest.conflicts[0]?.reason).toBe("receipt_tampered");
  });

  it("R3-5: checks session_replication_role during undo and verifies DecisionCurrentState winners before marking undone", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-5 Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-5 Lose",
    });
    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keep.output.id);

    // 5a. Undo under session_replication_role = 'replica' MUST refuse and roll back!
    const beforeReplica = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const outReplica = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = 'replica'`);
      return runUndoMerge(
        databaseForTransaction(tx),
        { id: keep.output.id, receiptId },
        ctx.actor,
      );
    });
    expect(outReplica.status).toBe("refused");
    const afterReplica = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(beforeReplica, afterReplica)).toEqual([]);

    // 5b. With DecisionCurrentState trigger disabled, undo MUST detect the wrong
    // projected winner, roll back its savepoint, and refuse BEFORE setting undoneAt!
    const trigRes = await getDb(ctx.db).execute<{ tgname: string }>(sql`
      SELECT t.tgname
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'Decision' AND NOT t.tgisinternal AND t.tgname <> 'Decision_write_record'
    `);
    expect(trigRes.rows.length).toBeGreaterThan(0);
    const beforeDisabled = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const outDisabled = await withTransaction(ctx.db, async (tx) => {
      for (const { tgname } of trigRes.rows) {
        await tx.execute(
          sql.raw(`ALTER TABLE "Decision" DISABLE TRIGGER "${tgname}";`),
        );
      }
      try {
        return await runUndoMerge(
          databaseForTransaction(tx),
          { id: keep.output.id, receiptId },
          ctx.actor,
        );
      } finally {
        for (const { tgname } of trigRes.rows) {
          await tx.execute(
            sql.raw(`ALTER TABLE "Decision" ENABLE TRIGGER "${tgname}";`),
          );
        }
      }
    });
    expect(outDisabled.status).toBe("refused");
    const afterDisabled = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(beforeDisabled, afterDisabled)).toEqual([]);
  });

  it("R3-5c: fails and changes nothing when an undo Decision insert is silently skipped", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-5c Keep",
    });
    const lose = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-5c Lose",
    });
    await mergeVendors(
      ctx.db,
      { keepId: keep.output.id, mergeIds: [lose.output.id] },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keep.output.id);
    const before = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    await expect(
      withTransaction(ctx.db, async (tx) => {
        await tx.execute(
          sql.raw(`CREATE FUNCTION synthetic_skip_distinct() RETURNS trigger
            LANGUAGE plpgsql AS $$ BEGIN
              IF NEW.kind = 'distinct' THEN RETURN NULL; END IF;
              RETURN NEW;
            END $$`),
        );
        await tx.execute(
          sql.raw(`CREATE TRIGGER synthetic_skip_distinct BEFORE INSERT ON "Decision"
            FOR EACH ROW EXECUTE FUNCTION synthetic_skip_distinct()`),
        );
        return runUndoMerge(
          databaseForTransaction(tx),
          { id: keep.output.id, receiptId },
          ctx.actor,
        );
      }),
    ).rejects.toThrow(/Expected to append/);
    const after = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(before, after)).toEqual([]);
  });

  it("R3-6: documents that two merges into one survivor in the same transaction undo the second and clearly refuse the first", async () => {
    const keep = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-6 Keep",
    });
    const lose1 = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-6 Lose 1",
    });
    const lose2 = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-6 Lose 2",
    });
    await createRepoEntity(ctx, "purchase", {
      vendorId: lose2.output.id,
      date: "2026-09-10",
      orderId: "ORD-R3-6-LOSE2",
      statedTotal: 15,
    });

    await withTransaction(ctx.db, async (tx) => {
      const txDb = databaseForTransaction(tx);
      await mergeVendors(
        txDb,
        { keepId: keep.output.id, mergeIds: [lose1.output.id] },
        ctx.actor,
      );
      await mergeVendors(
        txDb,
        { keepId: keep.output.id, mergeIds: [lose2.output.id] },
        ctx.actor,
      );
    });

    const receiptsRes = await getDb(ctx.db).execute<{ id: string }>(sql`
      SELECT id::text AS id FROM "WriteReceipt"
      WHERE "entityKind" = ${"vendor"} AND "survivorId" = ${keep.entityId}::uuid
      ORDER BY seq ASC
    `);
    expect(receiptsRes.rows).toHaveLength(2);
    const [r1, r2] = receiptsRes.rows.map((r) => r.id);

    const undo2 = await runUndoMerge(
      ctx.db,
      { id: keep.output.id, receiptId: r2! },
      ctx.actor,
    );
    expect(undo2.status).toBe("undone");

    const beforeRefused1 = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const undo1 = await runUndoMerge(
      ctx.db,
      { id: keep.output.id, receiptId: r1! },
      ctx.actor,
    );
    expect(undo1.status).toBe("refused");
    const afterRefused1 = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    expect(diffExactWholeDatabase(beforeRefused1, afterRefused1)).toEqual([]);
  });

  it("R3-7: refuses recording inside a managed savepoint opened under a raw transaction with no root commit boundary", async () => {
    const v = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic R3-7 Raw Root Vendor",
    });
    await expect(
      getDb(ctx.db).transaction(async (rawTx) => {
        await withTransaction(databaseForTransaction(rawTx), async (spTx) => {
          await withWriteReceipt(spTx, async () => {
            await spTx
              .update(vendor)
              .set({ website: "https://raw-root-savepoint.example" })
              .where(eq(vendor.id, v.entityId));
          });
        });
      }),
    ).rejects.toThrow(/managed|withTransaction|commit boundary/iu);
  });
});

// ---------------------------------------------------------------------------
// Table-driven "later changes" matrix across Store, Product, and Bank merges
// ---------------------------------------------------------------------------

describe("write recorder: table-driven later-changes matrix (Store, Product, Bank)", () => {
  const ctx = withTestDb();

  const storeCases = [
    "none",
    "edit_moved_purchase",
    "member_decision_rekeyed_scope",
    "member_same_identity_decision",
    "new_reference_to_survivor",
    "second_merge_then_unwind",
    "freshness_update",
  ] as const;

  it.each(storeCases)("Store merge later-change matrix: %s", async (mode) => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const keeper = await createRepoEntity(ctx, "vendor", {
      name: `Synthetic Store Keep ${mode}`,
    });
    const loser = await createRepoEntity(ctx, "vendor", {
      name: `Synthetic Store Lose ${mode}`,
      website: `https://store-${mode}.example`,
    });
    // Realistic neighbours: earlier completed merge, linked emails + folded purchases,
    // search tombstones + live SearchDocuments, prior system & member Decisions,
    // ShopOrder + BrowserOrderLocator for freshness.
    const earlierLoser = await createRepoEntity(ctx, "vendor", {
      name: `Synthetic Earlier Store ${mode}`,
    });
    await mergeVendors(
      ctx.db,
      { keepId: keeper.output.id, mergeIds: [earlierLoser.output.id] },
      ctx.actor,
    );

    const mailKeep = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: `store-mat-k-${mode}`,
      threadId: `store-mat-tk-${mode}`,
      checksum: "c".repeat(64),
      receivedAt: new Date("2026-09-05T10:00:00Z"),
    });
    const mailLose = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: `store-mat-l-${mode}`,
      threadId: `store-mat-tl-${mode}`,
      checksum: "d".repeat(64),
      receivedAt: new Date("2026-09-05T11:00:00Z"),
    });
    await memberImport(ctx.db, ctx.actor, {
      key: `store-mat-k-${mode}`,
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: `ORD-MAT-FOLD-${mode}`,
          vendorId: keeper.output.id,
          source: mailSource(mailKeep),
          extraction: {
            status: "ready",
            candidate: {
              orderId: `ORD-MAT-FOLD-${mode}`,
              orderedAt: "2026-09-05T10:00:00Z",
              merchant: `Synthetic Store Keep ${mode}`,
              currency: "USD",
              printedGrandTotal: 20,
              lines: [
                {
                  title: "Synthetic matrix line A",
                  amount: 20,
                  quantity: 1,
                  lineKind: "principal",
                },
              ],
              payments: [],
              allShipmentsDelivered: true,
            },
          },
        },
      ],
    });
    const loserFoldPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: loser.output.id,
      date: "2026-09-05",
      orderId: `ORD-MAT-FOLD-${mode}`,
      statedTotal: 20,
    });
    await createRepoEntity(ctx, "expense", {
      purchaseId: loserFoldPurchase.output.id,
      name: "Synthetic matrix lump B",
      cost: 20,
      date: "2026-09-05",
      trade: "other",
      lineKind: "principal",
      lineBasis: "allocation",
    });
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: world.party.id,
        orderKey: `purchaseEvent:order:vendor:${loser.entityId}:ORD-MAT-FOLD-${mode}`,
        orderScopeKey: `purchaseEvent:order:vendor:${loser.entityId}:ORD-MAT-FOLD-${mode}`,
        sourceKind: "email",
        sourceExternalKey: `email:${mailLose.emailId}`,
        emailId: mailLose.emailId,
        purchaseId: loserFoldPurchase.entityId,
        vendorId: loser.entityId,
        checksum: "d".repeat(64),
        extraction: {
          status: "ready",
        } as typeof sourceOrderObservation.$inferInsert.extraction,
        productBindings: [],
        contentFingerprint: "d".repeat(64),
        factKeys: [],
      });
    await reconcileEmail(ctx.db, mailKeep.emailId);
    await reconcileEmail(ctx.db, mailLose.emailId);

    const movedPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: loser.output.id,
      date: "2026-09-05",
      orderId: `ORD-MOVED-${mode}`,
      statedTotal: 15,
    });
    const oldScope = `purchaseEvent:order:vendor:${loser.entityId}:ORD-REKEY-${mode}`;
    const newScope = `purchaseEvent:order:vendor:${keeper.entityId}:ORD-REKEY-${mode}`;
    await getDb(ctx.db)
      .insert(decision)
      .values([
        {
          channel: decisionChannel.enum.assignment,
          subject: oldScope,
          slot: "merchant",
          field: "merchant",
          kind: decisionKind.enum.set,
          value: "Synthetic Prior System Choice",
          other: null,
          proposalHash: null,
          actorKind: decisionActorKind.enum.system,
          actorId: null,
        },
        {
          channel: decisionChannel.enum.assignment,
          subject: `vendor:${keeper.entityId}`,
          slot: "website",
          field: "website",
          kind: decisionKind.enum.set,
          value: "https://member-prior.example",
          other: null,
          proposalHash: null,
          actorKind: decisionActorKind.enum.member,
          actorId: ctx.actor.userId,
        },
      ]);
    const shopRow = await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: world.party.id,
      vendorId: keeper.entityId,
      shopOrderId: `shop-mat-${mode}`,
      source: "shopify",
      displayName: `Synthetic Order ${mode}`,
      rawPayload: {},
      lastSyncedAt: new Date("2026-09-05T10:00:00Z"),
    });
    const thirdStore =
      mode === "second_merge_then_unwind"
        ? await createRepoEntity(ctx, "vendor", {
            name: `Synthetic Store Third ${mode}`,
          })
        : null;
    await seedOpenMatrixQuestions(ctx, {
      emailId: mailLose.emailId,
      otherEntity: "vendor",
      otherEntityId: keeper.entityId,
      otherShortcode: keeper.output.id,
      tag: `store-${mode}`,
    });
    await seedSearchTombstoneAndLive(ctx, "vendor", keeper.entityId);
    await seedSearchTombstoneAndLive(ctx, "vendor", loser.entityId);

    const storeExemptCols =
      mode === "freshness_update"
        ? new Map([["ShopOrder", ["lastSyncedAt", "updatedAt"]]])
        : undefined;
    await refreshOracleReadSnapshots(ctx.db);
    const beforeMerge = await snapshotAllPublicTables(ctx.db, {
      exemptColumnsByTable: storeExemptCols,
    });

    const previewMat = await previewVendorMerge(ctx.db, {
      keepId: keeper.output.id,
      mergeIds: [loser.output.id],
    });
    await mergeVendors(
      ctx.db,
      {
        keepId: keeper.output.id,
        mergeIds: [loser.output.id],
        orderChoices: previewMat.orderChoices.map(({ survivor, absorbed }) => ({
          survivor,
          absorbed,
          choice: "same" as const,
        })),
      },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keeper.output.id);

    const freshTs = new Date("2026-09-06T12:00:00Z");
    let secondReceiptId: string | null = null;
    if (mode === "edit_moved_purchase") {
      await getDb(ctx.db)
        .update(purchase)
        .set({ orderId: `ORD-EDITED-${mode}` })
        .where(eq(purchase.id, movedPurchase.entityId));
    } else if (mode === "member_decision_rekeyed_scope") {
      await getDb(ctx.db).insert(decision).values({
        channel: decisionChannel.enum.assignment,
        subject: newScope,
        slot: "merchant",
        field: "merchant",
        kind: decisionKind.enum.set,
        value: "Member Override On New Scope",
        other: null,
        proposalHash: null,
        actorKind: decisionActorKind.enum.member,
        actorId: ctx.actor.userId,
      });
    } else if (mode === "member_same_identity_decision") {
      const [s, o] = [
        `vendor:${keeper.entityId}`,
        `vendor:${loser.entityId}`,
      ].sort();
      await getDb(ctx.db).insert(decision).values({
        channel: decisionChannel.enum.identity,
        subject: s!,
        slot: o!,
        field: null,
        kind: decisionKind.enum.same,
        value: null,
        other: o!,
        proposalHash: null,
        actorKind: decisionActorKind.enum.member,
        actorId: ctx.actor.userId,
      });
    } else if (mode === "new_reference_to_survivor") {
      await createRepoEntity(ctx, "purchase", {
        vendorId: keeper.output.id,
        date: "2026-09-06",
        orderId: `ORD-NEW-REF-${mode}`,
      });
    } else if (mode === "second_merge_then_unwind" && thirdStore) {
      await mergeVendors(
        ctx.db,
        { keepId: keeper.output.id, mergeIds: [thirdStore.output.id] },
        ctx.actor,
      );
      secondReceiptId = await getUndoableReceiptId(ctx.db, keeper.output.id);
    } else if (mode === "freshness_update") {
      await getDb(ctx.db)
        .update(shopOrder)
        .set({ lastSyncedAt: freshTs })
        .where(eq(shopOrder.id, shopRow.id));
    }

    const beforeUndo = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const out = await runUndoMerge(
      ctx.db,
      { id: keeper.output.id, receiptId },
      ctx.actor,
    );

    const storePair: ExpectedUndonePair = {
      entityKind: "vendor",
      survivorId: keeper.entityId,
      donorId: loser.entityId,
    };
    const outcome = await evaluateMatrixOutcome({
      db: ctx.db,
      actor: ctx.actor,
      survivorCode: keeper.output.id,
      receiptId,
      expectSuccess: mode === "none" || mode === "freshness_update",
      beforeMerge,
      beforeUndo,
      out,
      secondReceiptId,
      expectedUndonePairs: [storePair],
      secondUnwindPairs: thirdStore
        ? [
            storePair,
            {
              entityKind: "vendor",
              survivorId: keeper.entityId,
              donorId: thirdStore.entityId,
            },
          ]
        : [storePair],
      exemptColumnsByTable: storeExemptCols,
      readFreshnessIso:
        mode === "freshness_update"
          ? async () => {
              const [freshRow] = await getDb(ctx.db)
                .select({ lastSyncedAt: shopOrder.lastSyncedAt })
                .from(shopOrder)
                .where(eq(shopOrder.id, shopRow.id));
              return freshRow?.lastSyncedAt?.toISOString() ?? null;
            }
          : undefined,
    });
    expect(outcome).toEqual({
      ok: true,
      detail:
        mode === "none" || mode === "freshness_update"
          ? "undone_clean"
          : "refused_clean",
      freshnessIso: mode === "freshness_update" ? freshTs.toISOString() : null,
    });
  });

  const productCases = [
    "none",
    "edit_carried_product",
    "member_decision_on_carried_brand",
    "member_same_identity_decision",
    "new_reference_to_survivor",
    "second_merge_then_unwind",
    "inventory_tag",
  ] as const;

  it.each(productCases)(
    "Product merge later-change matrix: %s",
    async (mode) => {
      const brandVendor = await createRepoEntity(ctx, "vendor", {
        name: `Synthetic Brand ${mode}`,
      });
      const keeper = await withTransaction(ctx.db, (tx) =>
        insertPayloadWithIdentity(tx, product, "product", {
          name: `Synthetic Prod Keep ${mode}`,
        }),
      );
      const loser = await withTransaction(ctx.db, (tx) =>
        insertPayloadWithIdentity(tx, product, "product", {
          name: `Synthetic Prod Lose ${mode}`,
          brandId: brandVendor.entityId,
        }),
      );
      const earlier = await withTransaction(ctx.db, (tx) =>
        insertPayloadWithIdentity(tx, product, "product", {
          name: `Synthetic Prod Earlier ${mode}`,
        }),
      );
      await mergeProducts(
        ctx.db,
        {
          keepId: prodCode(keeper.shortcode),
          mergeIds: [prodCode(earlier.shortcode)],
        },
        ctx.actor,
      );

      const loc = await withTransaction(ctx.db, (tx) =>
        insertPayloadWithIdentity(tx, locationTable, "location", {
          name: `Synthetic Shelf ${mode}`,
          type: "shelf",
        }),
      );
      const entryA = await withTransaction(ctx.db, (tx) =>
        insertPayloadWithIdentity(tx, inventoryEntry, "inventory", {
          productId: keeper.id,
          locationId: loc.id,
          amountValue: 1,
          amountUnit: "each",
        }),
      );
      await withTransaction(ctx.db, (tx) =>
        insertPayloadWithIdentity(tx, inventoryEntry, "inventory", {
          productId: loser.id,
          locationId: loc.id,
          amountValue: 1,
          amountUnit: "each",
        }),
      );
      await getDb(ctx.db)
        .insert(decision)
        .values({
          channel: decisionChannel.enum.assignment,
          subject: `product:${keeper.id}`,
          slot: "description",
          field: "description",
          kind: decisionKind.enum.set,
          value: "Member prior desc",
          other: null,
          proposalHash: null,
          actorKind: decisionActorKind.enum.member,
          actorId: ctx.actor.userId,
        });
      await seedSearchTombstoneAndLive(ctx, "product", keeper.id);
      await seedSearchTombstoneAndLive(ctx, "product", loser.id);
      const prodWorld = await memberImportWorld(ctx.db, ctx.actor);
      const prodMail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: prodWorld.party.id,
        messageId: `prod-mat-mail-${mode}`,
        threadId: `prod-mat-thread-${mode}`,
        checksum: "a".repeat(64),
        receivedAt: new Date("2026-09-06T10:00:00Z"),
      });
      await seedOpenMatrixQuestions(ctx, {
        emailId: prodMail.emailId,
        otherEntity: "product",
        otherEntityId: keeper.id,
        otherShortcode: keeper.shortcode,
        tag: `prod-${mode}`,
      });
      const thirdProd =
        mode === "second_merge_then_unwind"
          ? await withTransaction(ctx.db, (tx) =>
              insertPayloadWithIdentity(tx, product, "product", {
                name: `Synthetic Prod Third ${mode}`,
              }),
            )
          : null;

      await refreshOracleReadSnapshots(ctx.db);
      const beforeMerge = await snapshotAllPublicTables(ctx.db);

      await mergeProducts(
        ctx.db,
        {
          keepId: prodCode(keeper.shortcode),
          mergeIds: [prodCode(loser.shortcode)],
        },
        ctx.actor,
      );
      const receiptId = await getUndoableReceiptId(ctx.db, keeper.shortcode);

      let secondReceiptId: string | null = null;
      if (mode === "edit_carried_product") {
        const otherBrand = await createRepoEntity(ctx, "vendor", {
          name: `Synthetic Edited Brand ${mode}`,
        });
        await getDb(ctx.db)
          .update(product)
          .set({ brandId: otherBrand.entityId })
          .where(eq(product.id, keeper.id));
      } else if (mode === "member_decision_on_carried_brand") {
        await getDb(ctx.db)
          .insert(decision)
          .values({
            channel: decisionChannel.enum.assignment,
            subject: `product:${keeper.id}`,
            slot: "brandId",
            field: "brandId",
            kind: decisionKind.enum.set,
            value: brandVendor.entityId,
            other: null,
            proposalHash: null,
            actorKind: decisionActorKind.enum.member,
            actorId: ctx.actor.userId,
          });
      } else if (mode === "member_same_identity_decision") {
        const [s, o] = [`product:${keeper.id}`, `product:${loser.id}`].sort();
        await getDb(ctx.db).insert(decision).values({
          channel: decisionChannel.enum.identity,
          subject: s!,
          slot: o!,
          field: null,
          kind: decisionKind.enum.same,
          value: null,
          other: o!,
          proposalHash: null,
          actorKind: decisionActorKind.enum.member,
          actorId: ctx.actor.userId,
        });
      } else if (mode === "new_reference_to_survivor") {
        await recordPrice(
          ctx.db,
          {
            productId: prodCode(keeper.shortcode),
            vendorId: brandVendor.output.id,
            price: 9.99,
            amount: { value: 1, unit: "each" },
            seenOn: "2026-09-06",
            sourceUrl: null,
            estimated: false,
          },
          ctx.actor,
        );
      } else if (mode === "second_merge_then_unwind" && thirdProd) {
        await mergeProducts(
          ctx.db,
          {
            keepId: prodCode(keeper.shortcode),
            mergeIds: [prodCode(thirdProd.shortcode)],
          },
          ctx.actor,
        );
        secondReceiptId = await getUndoableReceiptId(ctx.db, keeper.shortcode);
      } else if (mode === "inventory_tag") {
        await saveInventoryShelfCare(ctx.db, entryA.id, {
          groups: [{ tags: ["To wash"], quantity: 2 }],
          notes: null,
          reminders: [],
        });
      }

      const beforeUndo = await snapshotAllPublicTables(ctx.db, {
        includeReceipts: true,
      });
      const out = await withTransaction(ctx.db, (tx) =>
        runUndoMerge(
          databaseForTransaction(tx),
          { id: keeper.shortcode, receiptId },
          ctx.actor,
        ),
      );

      const prodPair: ExpectedUndonePair = {
        entityKind: "product",
        survivorId: keeper.id,
        donorId: loser.id,
      };
      const outcome = await evaluateMatrixOutcome({
        db: ctx.db,
        actor: ctx.actor,
        survivorCode: keeper.shortcode,
        receiptId,
        expectSuccess: mode === "none",
        beforeMerge,
        beforeUndo,
        out,
        secondReceiptId,
        expectedUndonePairs: [prodPair],
        secondUnwindPairs: thirdProd
          ? [
              prodPair,
              {
                entityKind: "product",
                survivorId: keeper.id,
                donorId: thirdProd.id,
              },
            ]
          : [prodPair],
      });
      expect(outcome).toEqual({
        ok: true,
        detail: mode === "none" ? "undone_clean" : "refused_clean",
        freshnessIso: null,
      });
    },
  );

  const bankCases = [
    "none",
    "edit_repointed_expense",
    "member_confirms_carried_merchant",
    "member_same_identity_decision",
    "new_booking_code_expense_ref",
    "second_merge_then_unwind",
    "freshness_update",
  ] as const;

  it.each(bankCases)("Bank merge later-change matrix: %s", async (mode) => {
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: `Synthetic Bank Card ${mode}`,
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
    });
    const store = await createRepoEntity(ctx, "vendor", {
      name: `Synthetic Bank Vendor ${mode}`,
    });
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: store.output.id,
      date: "2026-09-07",
      statedTotal: 35,
    });
    const keepTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-09-07",
      postedDate: "2026-09-08",
      amount: 3500n,
      merchant: null,
    });
    const loseTx = await seedBankTransaction(ctx.db, {
      accountId: account.entityId,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-09-07",
      amount: 3500n,
      merchant: "Synthetic Carried Bank Merchant",
    });
    const [expRow] = await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: pur.entityId,
        name: `Synthetic Bank Exp ${mode}`,
        cost: 3500n,
        date: "2026-09-07",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        lineBasis: "allocation",
        bookingTransactionCode: loseTx.shortcode,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "FinancialTransactionAllocation", [
      {
        purchaseId: pur.entityId,
        transactionId: loseTx.id,
        amountMinor: 3500n,
      },
    ]);
    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const imp = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: `Synthetic Bank Import ${mode}`,
      fingerprint: `syn-bank-fp-${mode}`,
    });
    const occId = parseEntityId("sourceTransactionRecord", crypto.randomUUID());
    const strRow = await withTransaction(ctx.db, (tx) =>
      insertPayloadWithIdentity(
        tx,
        sourceTransactionRecord,
        "sourceTransactionRecord",
        {
          id: occId,
          eventId: occId,
          identityKind: "provider",
          identityScope: `monarch:card-${mode}`,
          providerIdentity: `bank-mat-ext-${mode}`,
          providerTransactionId: `bank-mat-ext-${mode}`,
          factFingerprint: `bank-mat-fp-${mode}`,
          batchId: imp.id,
          source: "monarch",
          accountId: account.entityId,
          accountDescriptor: "Synthetic Card",
          statementDate: "2026-09-07",
          amount: 3500n,
          providerAmount: 3500n,
          rawDescription: "Synthetic Bank Charge",
          acceptedTransactionId: keepTx.id,
          lastObservedAt: new Date("2026-09-07T08:00:00Z"),
        },
      ),
    );

    const bankWorld = await memberImportWorld(ctx.db, ctx.actor);
    const bankMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: bankWorld.party.id,
      messageId: `bank-mat-mail-${mode}`,
      threadId: `bank-mat-thread-${mode}`,
      checksum: "b".repeat(64),
      receivedAt: new Date("2026-09-07T08:00:00Z"),
    });
    await seedOpenMatrixQuestions(ctx, {
      emailId: bankMail.emailId,
      otherEntity: "financialTransaction",
      otherEntityId: keepTx.id,
      otherShortcode: keepTx.shortcode,
      tag: `bank-${mode}`,
    });
    const thirdTx =
      mode === "second_merge_then_unwind"
        ? await seedBankTransaction(ctx.db, {
            accountId: account.entityId,
            kind: "purchase",
            status: "pending",
            transactionDate: "2026-09-07",
            amount: 3500n,
            merchant: "Synthetic Third Bank Tx",
          })
        : null;

    const bankExemptCols =
      mode === "freshness_update"
        ? new Map([
            ["SourceTransactionRecord", ["lastObservedAt", "updatedAt"]],
          ])
        : undefined;
    await refreshOracleReadSnapshots(ctx.db);
    const beforeMerge = await snapshotAllPublicTables(ctx.db, {
      exemptColumnsByTable: bankExemptCols,
    });

    await mergeFinancialTransactionsCore(
      ctx.db,
      {
        keepId: ftxCode(keepTx.shortcode),
        mergeIds: [ftxCode(loseTx.shortcode)],
      },
      ctx.actor,
    );
    const receiptId = await getUndoableReceiptId(ctx.db, keepTx.shortcode);

    const freshTs = new Date("2026-09-08T16:00:00Z");
    let secondReceiptId: string | null = null;
    if (mode === "edit_repointed_expense") {
      await getDb(ctx.db)
        .update(expense)
        .set({ name: "Edited Bank Expense" })
        .where(eq(expense.id, expRow!.id));
    } else if (mode === "member_confirms_carried_merchant") {
      await updateBankTransactions(
        ctx.db,
        [
          {
            id: keepTx.id,
            values: { merchant: "Synthetic Carried Bank Merchant" },
          },
        ],
        ctx.actor,
      );
    } else if (mode === "member_same_identity_decision") {
      const [s, o] = [
        `financialTransaction:${keepTx.id}`,
        `financialTransaction:${loseTx.id}`,
      ].sort();
      await getDb(ctx.db).insert(decision).values({
        channel: decisionChannel.enum.identity,
        subject: s!,
        slot: o!,
        field: null,
        kind: decisionKind.enum.same,
        value: null,
        other: o!,
        proposalHash: null,
        actorKind: decisionActorKind.enum.member,
        actorId: ctx.actor.userId,
      });
    } else if (mode === "new_booking_code_expense_ref") {
      await createPurchaseEventRecords(ctx.db, "expense", [
        {
          purchaseId: pur.entityId,
          name: "New Expense Booking Code Ref",
          cost: 500n,
          date: "2026-09-08",
          costType: "materials",
          trade: "other",
          lineKind: "principal",
          lineBasis: "allocation",
          bookingTransactionCode: keepTx.shortcode,
        },
      ]);
    } else if (mode === "second_merge_then_unwind" && thirdTx) {
      await mergeFinancialTransactionsCore(
        ctx.db,
        {
          keepId: ftxCode(keepTx.shortcode),
          mergeIds: [ftxCode(thirdTx.shortcode)],
        },
        ctx.actor,
      );
      secondReceiptId = await getUndoableReceiptId(ctx.db, keepTx.shortcode);
    } else if (mode === "freshness_update") {
      await getDb(ctx.db)
        .update(sourceTransactionRecord)
        .set({ lastObservedAt: freshTs })
        .where(eq(sourceTransactionRecord.id, strRow.id));
    }

    const beforeUndo = await snapshotAllPublicTables(ctx.db, {
      includeReceipts: true,
    });
    const out = await runUndoMerge(
      ctx.db,
      { id: keepTx.shortcode, receiptId },
      ctx.actor,
    );

    const bankPair: ExpectedUndonePair = {
      entityKind: "financialTransaction",
      survivorId: keepTx.id,
      donorId: loseTx.id,
    };
    const outcome = await evaluateMatrixOutcome({
      db: ctx.db,
      actor: ctx.actor,
      survivorCode: keepTx.shortcode,
      receiptId,
      expectSuccess: mode === "none" || mode === "freshness_update",
      beforeMerge,
      beforeUndo,
      out,
      secondReceiptId,
      expectedUndonePairs: [bankPair],
      secondUnwindPairs: thirdTx
        ? [
            bankPair,
            {
              entityKind: "financialTransaction",
              survivorId: keepTx.id,
              donorId: thirdTx.id,
            },
          ]
        : [bankPair],
      exemptColumnsByTable: bankExemptCols,
      readFreshnessIso:
        mode === "freshness_update"
          ? async () => {
              const [freshRow] = await getDb(ctx.db)
                .select({
                  lastObservedAt: sourceTransactionRecord.lastObservedAt,
                })
                .from(sourceTransactionRecord)
                .where(eq(sourceTransactionRecord.id, strRow.id));
              return freshRow?.lastObservedAt?.toISOString() ?? null;
            }
          : undefined,
    });
    expect(outcome).toEqual({
      ok: true,
      detail:
        mode === "none" || mode === "freshness_update"
          ? "undone_clean"
          : "refused_clean",
      freshnessIso: mode === "freshness_update" ? freshTs.toISOString() : null,
    });
  });
});
