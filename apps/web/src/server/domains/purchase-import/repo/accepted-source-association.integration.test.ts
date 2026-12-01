import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ledgerSourceClaimInput } from "@cubby/schemas/ledger-transfer";
import { importWriterInput } from "@cubby/schemas/purchase-import";
import { importSourceKind } from "@cubby/schemas/purchase-import";
import { moneyToMinor, nullableMinorToMoney } from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import { eq, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { promoteHistoricalAcceptedOrders } from "tooling/historical-accepted-orders";
import { withTestDb } from "tooling/test-setup";
import { beforeAll, describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  email as emailTable,
  orderMail,
  expense,
  expenseAttribution,
  financialTransactionAllocation,
  importSourceClaim,
  importSourceOrder,
  importSourceProduct,
  importPreparedLine,
  importPreparedOrder,
  inventoryEntry,
  ledgerParty,
  ledgerSourceClaim,
  purchasePaymentEvidence,
  purchase,
  product,
  vendor as vendorTable,
  vendorAccount,
  run as runTable,
  sourceOrderObservation,
} from "~/server/db/schema";
import { updateExpense } from "~/server/domains/expense/repo/crud";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { insertPurchaseEventRows } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { mergeProducts } from "~/server/domains/product/repo/merge";
import { loadProductIdentifierClaims } from "~/server/domains/product/repo/product-identity-claims";
import {
  acceptedOrderLinesSql,
  acceptedOrders,
} from "~/server/domains/purchase-import/repo/accepted-order-read";
import {
  appendOrderEvidence,
  mailOwnerUserIdSql,
} from "~/server/domains/purchase-import/repo/order-evidence";
import { startImportRunFixture } from "~/server/domains/purchase-import/service/import-run.fixtures";
import { mergePurchases } from "~/server/domains/purchase/repo/purchase";
import { publishRunFinding } from "~/server/domains/run/repo/run-finding";
import { mergeVendors } from "~/server/domains/vendor/repo/vendor";
import { readRecordWorkQueue } from "~/server/domains/work/service/work-queue-read";
import {
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
  dollarExpenseColumns,
} from "~/server/testing/repo.fixtures";
import { runFinding } from "~/server/testing/run-finding.fixtures";

import {
  mailSource,
  memberImport,
  memberImportWorld,
  prepareMemberImport,
  retainedMailFixture,
} from "../operations/order-import.fixtures";
import { resolveRunFinding } from "./findings";
import { HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION } from "./mail-source-identity";
import {
  readHistoricalReconciliation,
  prepareSourceOrderReconciliation,
} from "./reconciliation";
import { commitAcceptedSourceOrderReconciliation } from "./reconciliation-accepted";
import {
  promoteHistoricalAcceptedObservation,
  recordSourceOrderObservation,
} from "./reconciliation-observations";
import { refreshHistoricalFinding } from "./reconciliation-publication";
import { isLiveSourceOrder } from "./source-claim-family";

const dollarExpense = (row: typeof expense.$inferSelect | undefined) =>
  row && { ...row, cost: nullableMinorToMoney(row.cost) };

// The accepted-source path must associate a photographed Product without a
// fabricated finding, a second spend line, or stock receiving.
describe("reviewed accepted source Product association", () => {
  const ctx = withTestDb();
  it("appends accepted order sources before a Purchase exists and replays without changing observations", async () => {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: world.vendor.id,
      ledgerPartyId: world.party.id,
    });
    const run = await startImportRunFixture(ctx.db, {
      vendorAccountId: account.id,
      ledgerPartyId: world.party.id,
    });
    const inputs = (
      [
        "mail_message",
        "vendor_export",
        "receipt_photo",
        "browser_order",
      ] as const
    ).map((kind) => ({
      orderKey: `${world.vendor.id}/SYNTHETIC-FIRST`,
      input: importWriterInput.parse({
        ledgerPartyId: world.party.id,
        vendorId: world.vendor.id,
        vendorAccountId: account.id,
        runId: run.id,
        source: {
          kind,
          externalKey: `synthetic:${kind}`,
          checksum: "b".repeat(64),
        },
        extraction: {
          status: "ready",
          candidate: {
            orderId: "SYNTHETIC-FIRST",
            orderedAt: "2026-09-01T12:00:00Z",
            merchant: "Synthetic service merchant",
            currency: "USD",
            printedGrandTotal: 12,
            lines: [
              { title: "Synthetic service", amount: 12, lineKind: "principal" },
            ],
            payments: [{ amount: 12, tender: "card" }],
          },
        },
        primaryDocumentImageId: null,
        screenshotImageId: null,
      }),
    }));
    const before = await appendOrderEvidence(ctx.db, inputs);
    expect(before).toHaveLength(4);
    expect(
      before.every(
        (row) => row.purchaseId === null && row.sourceClaimId === null,
      ),
    ).toBe(true);
    expect(await appendOrderEvidence(ctx.db, inputs)).toEqual(before);
    expect(await getDb(ctx.db).select().from(purchase)).toEqual([]);
    const owner = await repositoryQueries(ctx.db).execute<{
      userId: string | null;
    }>(
      sql`SELECT ${mailOwnerUserIdSql(sql`${world.party.id}::uuid`)} AS "userId"`,
    );
    expect(owner.rows).toEqual([{ userId: ctx.actor.userId }]);
  });
  // The imported order is the expensive part of every case, so each variant
  // is seeded once per run (in beforeAll, outside the tests' timeout) and every
  // case gets its own clone of it.
  const worldKey = (multi: boolean, unboundSecond: boolean) =>
    `world:${multi}:${unboundSecond}`;
  const seedWorld =
    (
      multi: boolean,
      unboundSecond: boolean,
      sourceKind:
        | "receipt_photo"
        | "browser_order"
        | "vendor_export" = "receipt_photo",
    ) =>
    async (db: Database, actor: ActorContext) => {
      const { party, vendor } = await memberImportWorld(db, actor, {
        vendor: { name: "Synthetic photo retailer" },
      });
      const retainedProduct = multi
        ? await createProductFixture(
            db,
            makeProductInput({ name: "Synthetic retained item" }),
            actor,
          )
        : null;
      await memberImport(db, actor, {
        key: "accepted-photo-item",
        orders: [
          {
            stableOrderId: "accepted-photo-item",
            resolutions:
              retainedProduct && !unboundSecond
                ? [
                    undefined,
                    { kind: "existing", productId: retainedProduct.id },
                  ]
                : undefined,
            vendorId: vendor.shortcode,
            source: {
              kind:
                sourceKind === "browser_order" ? "vendor_export" : sourceKind,
              externalKey: "synthetic:photo-association",
              checksum: "a".repeat(64),
            },
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYNTHETIC-PHOTO-ITEM",
                orderedAt: "2026-09-01T18:00:00Z",
                merchant: "Synthetic photo retailer",
                currency: "USD",
                printedGrandTotal: multi ? 65 : 40,
                lines: [
                  {
                    title: "Synthetic household item",
                    amount: 40,
                    quantity: 2,
                    lineKind: "principal",
                  },
                  ...(multi
                    ? [
                        {
                          title: "Synthetic retained item",
                          amount: 20,
                          quantity: 3,
                          lineKind: "principal" as const,
                        },
                        {
                          title: "Synthetic order tax",
                          amount: 5,
                          lineKind: "tax" as const,
                        },
                      ]
                    : []),
                ],
                payments: [
                  {
                    amount: multi ? 65 : 40,
                    chargedAt: "2026-09-01T18:00:00Z",
                  },
                ],
                allShipmentsDelivered: true,
              },
            },
          },
        ],
      });
      // Browser capture is retired as an input kind, but retained orders remain editable.
      if (sourceKind === "browser_order") {
        await getDb(db).update(importSourceClaim).set({ kind: sourceKind });
        await getDb(db).update(importPreparedOrder).set({ sourceKind });
      }
      const photographed = await createProductIdentityFixture(
        db,
        makeProductInput({ name: "Synthetic photographed household item" }),
        actor,
      );
      return {
        party: { id: party.id },
        vendor: { id: vendor.id, shortcode: vendor.shortcode },
        retainedProduct: retainedProduct && {
          id: retainedProduct.id,
          entityId: retainedProduct.entityId,
        },
        photographed: {
          id: photographed.id,
          entityId: photographed.entityId,
        },
      };
    };
  beforeAll(() =>
    Promise.all(
      [
        [false, false],
        [true, false],
        [true, true],
      ].map(([multi = false, unboundSecond = false]) =>
        ctx.prepareFixture(
          worldKey(multi, unboundSecond),
          seedWorld(multi, unboundSecond),
        ),
      ),
    ),
  );
  async function world(linked = false, multi = false, unboundSecond = false) {
    const { party, vendor, retainedProduct, photographed } = await ctx.fixture(
      worldKey(multi, unboundSecond),
      seedWorld(multi, unboundSecond),
    );
    const db = getDb(ctx.db);
    let association = await db.query.importSourceOrder.findFirst();
    const item = await db.query.expense
      .findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(expense.name, "Synthetic household item")),
        },
      })
      .then(dollarExpense);
    if (!association && item?.purchaseId) {
      const [original] = await db.select().from(sourceOrderObservation);
      if (!original?.ledgerPartyId || !original.runId)
        throw new Error("Synthetic retained source owner missing");
      // Historical journeys seed retained predecessor rows explicitly; current imports publish immutable observations.
      const [claim] = await db
        .insert(importSourceClaim)
        .values({
          ledgerPartyId: original.ledgerPartyId,
          kind: original.sourceKind,
          externalKey: original.sourceExternalKey,
          checksum: original.checksum,
          firstRunId: original.runId,
          lastRunId: original.runId,
        })
        .returning();
      if (!claim) throw new Error("Synthetic retained source claim missing");
      await db
        .update(sourceOrderObservation)
        .set({
          sourceClaimId: claim.id,
          purchaseId: item.purchaseId,
        })
        .where(eq(sourceOrderObservation.id, original.id));
      [association] = await db
        .insert(importSourceOrder)
        .values({
          sourceClaimId: claim.id,
          orderKey: original.orderKey,
          purchaseId: item.purchaseId,
          checksum: original.checksum,
          outputFingerprint: "2".repeat(64),
          acceptedObservationId: original.id,
          originalOrder: {
            checksum: original.checksum,
            extraction: original.extraction,
          },
        })
        .returning();
      if (!association)
        throw new Error("Synthetic retained association missing");
      const correspondence = await db.execute<{
        lineIndex: number;
        expenseId: string | null;
      }>(sql`
        SELECT "lineIndex","expenseId" FROM ${acceptedOrderLinesSql}
        WHERE "sourceOrderId"=${original.id}::uuid`);
      const expenses = await db
        .select()
        .from(expense)
        .where(eq(expense.purchaseId, item.purchaseId));
      for (const binding of correspondence.rows) {
        const selected = expenses.find((row) => row.id === binding.expenseId);
        if (!selected)
          throw new Error("Synthetic retained item correspondence missing");
        await db.insert(importSourceProduct).values({
          sourceOrderId: association.id,
          lineIndex: binding.lineIndex,
          expenseId: selected.id,
          productId: selected.productId,
        });
      }
      await db
        .update(purchasePaymentEvidence)
        .set({
          sourceClaimId: claim.id,
          purchaseId: item.purchaseId,
          orderObservationId: null,
        })
        .where(eq(purchasePaymentEvidence.orderObservationId, original.id));
    }
    if (!association || !isLiveSourceOrder(association) || !item)
      throw new Error("Synthetic accepted item missing");
    if (linked)
      await updatePurchaseEventWhere(
        ctx.db,
        "expense",
        { productId: photographed.entityId, productQuantity: 2 },
        eq(expense.id, item.id),
      );
    const retainedItem = multi
      ? await db.query.expense
          .findFirst({
            where: {
              RAW: (table: PgTable) =>
                relationalSql(
                  table,
                  eq(expense.name, "Synthetic retained item"),
                ),
            },
          })
          .then(dollarExpense)
      : null;
    const resolution = {
      kind: "attach_only" as const,
      lines: [
        {
          lineIndex: 0,
          expenseId: parseShortcodeFor("expense", item.shortcode),
          productId: photographed.id,
        },
      ],
    };
    const prepare = () =>
      prepareSourceOrderReconciliation(
        ctx.db,
        { sourceOrderId: association.id, resolution },
        ctx.actor,
      );
    const newProductResolution = {
      kind: "attach_only" as const,
      lines: [
        {
          lineIndex: 0,
          expenseId: parseShortcodeFor("expense", item.shortcode),
          productId: null,
          newProduct: { kind: "new" as const },
        },
      ],
    };
    // The caller names only the decision; commit re-reads and validates it.
    const commit = (
      decision: typeof resolution | typeof newProductResolution = resolution,
    ) =>
      commitAcceptedSourceOrderReconciliation(
        ctx.db,
        { sourceOrderId: association.id, resolution: decision },
        ctx.actor,
      );
    const snapshot = async () => ({
      expenses: await db.select(dollarExpenseColumns()).from(expense),
      attributions: await db.select().from(expenseAttribution),
      payments: await db.select().from(purchasePaymentEvidence),
      stock: await db.select().from(inventoryEntry),
      findings: await db.select().from(runFinding),
      observations: await db.select().from(sourceOrderObservation),
    });
    return {
      db,
      party,
      vendor,
      association,
      item,
      photographed,
      retainedItem,
      retainedProduct,
      resolution,
      newProductResolution,
      prepare,
      commit,
      snapshot,
    };
  }

  it("settles a legacy source-wide finding only after every principal line has a live Product", async () => {
    const w = await world(false, true, true);
    const [fact] = await w.db.select().from(sourceOrderObservation);
    if (
      !fact?.ledgerPartyId ||
      !w.item.purchaseId ||
      !w.retainedItem ||
      !w.retainedProduct
    )
      throw new Error("Synthetic retained source missing");
    const finding = await publishRunFinding(ctx.db, {
      runId: fact.runId,
      ledgerPartyId: fact.ledgerPartyId,
      entityKind: "purchase",
      entityId: w.item.purchaseId,
      kind: "product_unresolved",
      summary: "Synthetic source needs Product review",
      proposedFix: null,
      evidenceFingerprint: await sha256Hex(
        JSON.stringify({
          source: {
            kind: fact.sourceKind,
            externalKey: fact.sourceExternalKey,
            checksum: fact.checksum,
          },
          kind: "product_unresolved",
          purchaseId: w.item.purchaseId,
          proposedFix: null,
        }),
      ),
    });
    await w.commit();
    let [row] = await w.db
      .select()
      .from(runFinding)
      .where(eq(runFinding.id, finding.id));
    expect(row?.status).toBe("open");
    const second = {
      sourceOrderId: w.association.id,
      resolution: {
        kind: "attach_only" as const,
        lines: [
          {
            lineIndex: 1,
            expenseId: parseShortcodeFor("expense", w.retainedItem.shortcode),
            productId: w.retainedProduct.id,
          },
        ],
      },
    };
    await commitAcceptedSourceOrderReconciliation(ctx.db, second, ctx.actor);
    await commitAcceptedSourceOrderReconciliation(ctx.db, second, ctx.actor);
    [row] = await w.db
      .select()
      .from(runFinding)
      .where(eq(runFinding.id, finding.id));
    expect(row?.status).toBe("applied");
    const count = await w.db.execute<{ n: number }>(
      sql`SELECT jsonb_array_length(resolutions)::int AS n FROM "RunFinding" WHERE id=${finding.id}`,
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it("settles only the replacement finding for the reviewed Expense", async () => {
    const w = await world(false, true, true);
    const [fact] = await w.db.select().from(sourceOrderObservation);
    if (!fact?.ledgerPartyId || !w.item.purchaseId || !w.retainedItem)
      throw new Error("Synthetic retained source missing");
    const ledgerPartyId = fact.ledgerPartyId;
    const purchaseId = w.item.purchaseId;
    const publish = (expenseId: string) =>
      publishRunFinding(ctx.db, {
        runId: fact.runId,
        ledgerPartyId,
        entityKind: "purchase",
        entityId: purchaseId,
        kind: "product_unresolved",
        summary:
          "Product resolution is required for “Synthetic household item”: Product review is required.",
        proposedFix: null,
        evidenceFingerprint: `replacement:${expenseId}`,
      });
    const selected = await publish(w.item.id);
    const other = await publish(w.retainedItem.id);
    await w.commit();
    await w.commit();
    const rows = await w.db.select().from(runFinding);
    expect(rows.find((row) => row.id === selected.id)?.status).toBe("applied");
    expect(rows.find((row) => row.id === other.id)?.status).toBe("open");
    const count = await w.db.execute<{ n: number }>(
      sql`SELECT jsonb_array_length(resolutions)::int AS n FROM "RunFinding" WHERE id=${selected.id}`,
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it("settles a scoped missing Product effect without settling other questions", async () => {
    const w = await world(false, true, true);
    const [fact] = await w.db.select().from(sourceOrderObservation);
    if (!fact?.ledgerPartyId || !w.item.purchaseId || !w.retainedItem)
      throw new Error("Synthetic retained source missing");
    const publish = (
      entityKind: "purchase" | "expense",
      entityId: string,
      fingerprint: string,
    ) =>
      publishRunFinding(ctx.db, {
        runId: fact.runId,
        ledgerPartyId: fact.ledgerPartyId!,
        entityKind,
        entityId,
        kind: "product_unresolved",
        summary: "Synthetic Product question",
        proposedFix: null,
        evidenceFingerprint: fingerprint,
      });
    const selected = await publish(
      "expense",
      w.item.id,
      "audit:missing-product:selected",
    );
    const other = await publish(
      "expense",
      w.retainedItem.id,
      "audit:missing-product:other",
    );
    const quantity = await publish(
      "purchase",
      w.item.purchaseId,
      "audit-quantity",
    );
    await w.commit();
    await w.commit();
    const rows = await w.db.select().from(runFinding);
    expect(rows.find((row) => row.id === selected.id)?.status).toBe("applied");
    expect(rows.find((row) => row.id === other.id)?.status).toBe("open");
    expect(rows.find((row) => row.id === quantity.id)?.status).toBe("open");
    const count = await w.db.execute<{ n: number }>(
      sql`SELECT jsonb_array_length(resolutions)::int AS n FROM "RunFinding" WHERE id=${selected.id}`,
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it("settles the scoped effect when a member edits the Expense Product", async () => {
    const w = await world(false, true, true);
    const [fact] = await w.db.select().from(sourceOrderObservation);
    if (!fact?.ledgerPartyId || !w.item.purchaseId)
      throw new Error("Synthetic retained source missing");
    const finding = await publishRunFinding(ctx.db, {
      runId: fact.runId,
      ledgerPartyId: fact.ledgerPartyId,
      entityKind: "expense",
      entityId: w.item.id,
      kind: "product_unresolved",
      summary: "The item has no Product.",
      proposedFix: null,
      evidenceFingerprint: "audit:missing-product:edit",
    });
    await updateExpense(
      ctx.db,
      parseShortcodeFor("expense", w.item.shortcode),
      { productId: w.photographed.id },
      ctx.actor,
    );
    const [row] = await w.db
      .select()
      .from(runFinding)
      .where(eq(runFinding.id, finding.id));
    expect(row?.status).toBe("applied");
  });

  it.each(["existing", "new"] as const)(
    "reviews a retained %s Product while a payment baseline disagreement remains held",
    async (kind) => {
      const seeded = await world(false, false, false);
      const { and } = await import("drizzle-orm");
      const { recordKey, evidenceBinding, scopeState } =
        await import("~/server/db/kernel-schema");
      const { reconcileNow } = await import("~/server/kernel/api");
      const { orderEventKey } = await import("./order-evidence");
      const [source] = await seeded.db.select().from(sourceOrderObservation);
      if (!source || !seeded.item.purchaseId)
        throw new Error("Synthetic source missing");
      const owners = await seeded.db
        .select()
        .from(recordKey)
        .where(eq(recordKey.entityId, seeded.item.purchaseId));
      const owner = owners.find(
        (v) => v.entity === "purchase" && v.scopeKind === "purchaseEvent",
      );
      if (!owner) throw new Error("Synthetic owner missing");
      const legacy = "00000000-0000-4000-8000-000000000007";
      await seeded.db
        .update(recordKey)
        .set({ scopeKey: legacy })
        .where(
          and(
            eq(recordKey.scopeKind, "purchaseEvent"),
            eq(recordKey.scopeKey, owner.scopeKey),
          ),
        );
      await seeded.db
        .update(evidenceBinding)
        .set({ scopeKey: legacy, eventKey: legacy, basis: "baseline" })
        .where(
          and(
            eq(evidenceBinding.factKind, "orderObservation"),
            eq(evidenceBinding.factId, source.id),
          ),
        );
      const [payment] = await seeded.db.select().from(purchasePaymentEvidence);
      if (!payment) throw new Error("Synthetic payment missing");
      await seeded.db.insert(evidenceBinding).values({
        factKind: "retainedPayment",
        factId: payment.id,
        basis: "baseline",
        eventKey: "bank:00000000-0000-4000-8000-000000000008",
        scopeKind: "purchaseEvent",
        scopeKey: legacy,
      });
      const amountScope = "payment:amount:USD:4000";
      await reconcileNow(ctx.db, [
        { kind: "purchaseEvent", key: amountScope },
        { kind: "purchaseEvent", key: orderEventKey(source) },
      ]);
      const getHold = async () =>
        (
          await seeded.db
            .select()
            .from(scopeState)
            .where(
              and(
                eq(scopeState.scopeKind, "purchaseEvent"),
                eq(scopeState.scopeKey, amountScope),
              ),
            )
        )[0]?.gaps;
      const hold = await getHold();
      expect(hold).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            input:
              "the accepted baseline payment binding disagrees with the current movement",
          }),
        ]),
      );
      const before = await seeded.snapshot();
      const bindings = await seeded.db.select().from(evidenceBinding);
      const resolution =
        kind === "new" ? seeded.newProductResolution : seeded.resolution;
      expect(await seeded.commit(resolution)).toMatchObject({
        alreadyApplied: false,
      });
      expect(await seeded.commit(resolution)).toMatchObject({
        alreadyApplied: true,
      });
      const after = await seeded.snapshot();
      const productId = after.expenses.find(
        (row) => row.id === seeded.item.id,
      )?.productId;
      expect(productId).toBeTruthy();
      expect(kind === "new" || productId === seeded.photographed.entityId).toBe(
        true,
      );
      expect(after.attributions).toEqual(before.attributions);
      expect(after.payments).toEqual(before.payments);
      expect(after.stock).toEqual(before.stock);
      expect(after.observations).toEqual(before.observations);
      expect(await seeded.db.select().from(evidenceBinding)).toEqual(bindings);
      expect(await getHold()).toEqual(hold);
    },
    60_000,
  );
  it.each(["receipt_photo"] as const)(
    "repairs an unresolved %s Product with an ordinary Expense edit",
    async (sourceKind) => {
      const seeded = await seedWorld(
        false,
        false,
        sourceKind,
      )(ctx.db, ctx.actor);
      const db = getDb(ctx.db);
      const [item] = await db.select(dollarExpenseColumns()).from(expense);
      if (!item) throw new Error("Synthetic imported Expense missing");
      const before = {
        sources: await db.select().from(importSourceOrder),
        observations: await db.select().from(sourceOrderObservation),
        payments: await db.select().from(purchasePaymentEvidence),
        allocations: await db.select().from(financialTransactionAllocation),
        attributions: await db.select().from(expenseAttribution),
        inventory: await db.select().from(inventoryEntry),
      };
      const [fact] = await db.select().from(sourceOrderObservation);
      if (!fact) throw new Error("Synthetic accepted observation missing");
      const bindings = await db.execute<{
        lineIndex: number;
        productId: string | null;
        expenseId: string | null;
      }>(sql`
        SELECT "lineIndex","productId","expenseId" FROM ${acceptedOrderLinesSql}
        WHERE "sourceOrderId"=${fact.id}::uuid`);
      expect(bindings.rows).toEqual([
        { lineIndex: 0, productId: null, expenseId: item.id },
      ]);
      const preparedOrders = await db.select().from(importPreparedOrder);
      const preparedLines = await db.select().from(importPreparedLine);
      expect(preparedOrders).toHaveLength(1);
      expect(preparedLines).toHaveLength(1);
      await db.delete(importPreparedLine);
      await db.delete(importPreparedOrder);
      await expect(
        commitAcceptedSourceOrderReconciliation(
          ctx.db,
          {
            sourceOrderId: fact.id,
            resolution: {
              kind: "attach_only",
              lines: [
                {
                  lineIndex: 0,
                  expenseId: parseShortcodeFor("expense", item.shortcode),
                  productId: null,
                  newProduct: { kind: "new" },
                },
              ],
            },
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/preparation.*missing/i);
      await db.insert(importPreparedOrder).values(preparedOrders);
      await db.insert(importPreparedLine).values(preparedLines);
      const resolution = {
        kind: "attach_only" as const,
        lines: [
          {
            lineIndex: 0,
            expenseId: parseShortcodeFor("expense", item.shortcode),
            productId: seeded.photographed.id,
          },
        ],
      };
      const preview = await prepareSourceOrderReconciliation(
        ctx.db,
        { sourceOrderId: fact.id, resolution },
        ctx.actor,
      );
      expect(preview.spend).toEqual({
        before: item.cost,
        after: item.cost,
        delta: 0,
      });
      expect(
        await commitAcceptedSourceOrderReconciliation(
          ctx.db,
          { sourceOrderId: fact.id, resolution },
          ctx.actor,
        ),
      ).toMatchObject({ alreadyApplied: false });
      expect(
        await commitAcceptedSourceOrderReconciliation(
          ctx.db,
          { sourceOrderId: fact.id, resolution },
          ctx.actor,
        ),
      ).toMatchObject({ alreadyApplied: true });
      const reviewedObservations = await db
        .select()
        .from(sourceOrderObservation);
      expect(reviewedObservations).toHaveLength(before.observations.length + 1);
      expect(reviewedObservations.find((row) => row.id === fact.id)).toEqual(
        fact,
      );
      expect(
        reviewedObservations.filter((row) => row.id !== fact.id),
      ).toMatchObject([
        {
          checksum: fact.checksum,
          extraction: fact.extraction,
          productBindings: [
            { lineIndex: 0, productId: seeded.photographed.entityId },
          ],
        },
      ]);
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", item.shortcode),
        {
          productId: seeded.photographed.id,
          productQuantity: 2,
        },
        ctx.actor,
      );
      const [after] = await db.select(dollarExpenseColumns()).from(expense);
      expect(after).toMatchObject({
        productId: seeded.photographed.entityId,
        productQuantity: 2,
        cost: item.cost,
        date: item.date,
        purchaseId: item.purchaseId,
      });
      expect({
        sources: await db.select().from(importSourceOrder),
        observations: (await db.select().from(sourceOrderObservation)).filter(
          (row) => row.id === fact.id,
        ),
        payments: await db.select().from(purchasePaymentEvidence),
        allocations: await db.select().from(financialTransactionAllocation),
        attributions: await db.select().from(expenseAttribution),
        inventory: await db.select().from(inventoryEntry),
      }).toEqual(before);
      expect(await db.select().from(sourceOrderObservation)).toEqual(
        reviewedObservations,
      );
      expect(await loadProductIdentifierClaims(ctx.db)).toEqual([]);
    },
  );

  it.each([
    { differentPayments: true, legacy: false, mismatch: null },
    { differentPayments: false, legacy: false, mismatch: null },
    { differentPayments: false, legacy: true, mismatch: null },
    { differentPayments: false, legacy: true, mismatch: "canonical" },
    { differentPayments: false, legacy: true, mismatch: "legacy-canonical" },
    { differentPayments: false, legacy: true, mismatch: "keep" },
    { differentPayments: false, legacy: true, mismatch: "replace" },
    { differentPayments: false, legacy: true, mismatch: "body" },
    { differentPayments: false, legacy: true, mismatch: "ambiguous" },
    { differentPayments: true, legacy: false, mismatch: "checksum" },
  ])(
    "records a current retained-original review without inventing history $differentPayments/$legacy/$mismatch",
    async ({ differentPayments, legacy, mismatch }) => {
      const alreadyCanonical =
        mismatch === "canonical" || mismatch === "legacy-canonical";
      const w = await world(false, true, true);
      const original = await w.db.query.sourceOrderObservation.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(
              table,
              eq(
                sourceOrderObservation.id,
                w.association.acceptedObservationId!,
              ),
            ),
        },
      });
      const target = await w.db.query.purchase.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(purchase.id, w.association.purchaseId)),
        },
      });
      if (!original || !target) throw new Error("Synthetic original missing");
      if (original.extraction.status !== "ready")
        throw new Error("Synthetic original is not ready");
      const lineReview = mismatch === "keep" || mismatch === "replace";
      const reviewedExtraction = lineReview
        ? {
            ...original.extraction,
            candidate: {
              ...original.extraction.candidate,
              lines: original.extraction.candidate.lines.map((line, index) =>
                index === 0
                  ? { ...line, title: "Renamed synthetic printed item" }
                  : index === 1 && mismatch === "replace"
                    ? { ...line, lineKind: "fee" as const }
                    : line,
              ),
            },
          }
        : differentPayments
          ? {
              ...original.extraction,
              candidate: { ...original.extraction.candidate, payments: [] },
            }
          : original.extraction;
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: w.party.id,
        messageId: "synthetic-reviewed-original",
        checksum:
          legacy || mismatch === "checksum"
            ? "c".repeat(64)
            : original.checksum,
      });
      await w.db
        .update(importSourceClaim)
        .set({
          kind: "mail_message",
          externalKey: mailSource(mail).externalKey,
        })
        .where(eq(importSourceClaim.id, w.association.sourceClaimId));
      const unknown = {
        checksum: "f".repeat(64),
        extraction: original.extraction,
      };
      await w.db
        .update(importSourceOrder)
        .set({ acceptedObservationId: null, originalOrder: unknown })
        .where(eq(importSourceOrder.id, w.association.id));
      let legacyMail;
      if (legacy) {
        legacyMail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: w.party.id,
          messageId: mail.messageId,
          mailboxId: "legacy:synthetic-owner",
          checksum: original.checksum,
          content: mail.content,
          // Migration 0025 marks every retained legacy original this way;
          // the exact-copy review exists to repair exactly these families.
          classificationVersion: HISTORICAL_MAIL_SOURCE_IDENTITY_VERSION,
        });
        await w.db
          .update(importSourceClaim)
          .set({
            externalKey: `gmail:${mail.messageId}:order:${target.orderId}`,
          })
          .where(eq(importSourceClaim.id, w.association.sourceClaimId));
        if (alreadyCanonical)
          await linkCanonicalRoot(
            w,
            mismatch === "canonical"
              ? mailSource(mail).externalKey
              : `gmail:legacy:synthetic-owner:${mail.messageId}`,
          );
      } else if (!differentPayments) {
        await w.db
          .update(importSourceClaim)
          .set({ externalKey: "synthetic:historical-mail-alias" })
          .where(eq(importSourceClaim.id, w.association.sourceClaimId));
        await linkCanonicalRoot(w, mailSource(mail).externalKey);
      }
      if (mismatch === "checksum")
        await w.db
          .update(importSourceClaim)
          .set({ checksum: mail.rawChecksum })
          .where(eq(importSourceClaim.id, w.association.sourceClaimId));
      const preparation = await prepareMemberImport(ctx.db, ctx.actor, {
        key: "review-unknown-original",
        orders: [
          {
            stableOrderId: "review-unknown-original",
            vendorId: w.vendor.shortcode,
            targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
            source: mailSource(mail),
            extraction: reviewedExtraction,
          },
        ],
      });
      if (
        mismatch &&
        !lineReview &&
        !alreadyCanonical &&
        mismatch !== "checksum"
      ) {
        if (!legacyMail) throw new Error("Synthetic legacy original missing");
        if (mismatch === "body")
          await w.db
            .update(orderMail)
            .set({
              content: {
                ...legacyMail.content,
                bodyText: "A different original",
              },
            })
            .where(eq(orderMail.id, legacyMail.id));
        else
          await retainedMailFixture(ctx.db, {
            ledgerPartyId: w.party.id,
            messageId: mail.messageId,
            mailboxId: "legacy:another-owner",
            checksum: original.checksum,
            content: mail.content,
          });
      }
      if (mismatch && !lineReview && !alreadyCanonical) {
        await assertCurrentOriginalRefusal(
          w,
          preparation.prepared.runId,
          mismatch === "checksum"
            ? /unchanged canonical original/
            : /legacy retained originals must match/,
        );
        return;
      }
      const independent = lineReview
        ? await (async () => {
            const mail = await retainedMailFixture(ctx.db, {
              ledgerPartyId: w.party.id,
              messageId: "independent-synthetic-original",
              checksum: "a".repeat(64),
              bodyText: "Independent printed copy",
            });
            const [claim] = await w.db
              .insert(importSourceClaim)
              .values({
                ledgerPartyId: w.party.id,
                kind: "mail_message",
                externalKey: mailSource(mail).externalKey,
                checksum: mail.rawChecksum,
                firstRunId: original.runId!,
                lastRunId: original.runId!,
              })
              .returning();
            const [association] = await w.db
              .insert(importSourceOrder)
              .values({
                sourceClaimId: claim!.id,
                orderKey: w.association.orderKey,
                purchaseId: target.id,
                checksum: mail.rawChecksum,
                outputFingerprint: w.association.outputFingerprint,
                originalOrder: unknown,
              })
              .returning();
            return { mail, association: association! };
          })()
        : null;
      if (mismatch === "replace") {
        const project = await insertWithShortcode(ctx.db, "project", {
          name: "Synthetic adjustment project",
          status: "in_progress",
        });
        const category = await insertWithShortcode(ctx.db, "spendingCategory", {
          name: "Synthetic adjustment category",
        });
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          {
            projectId: project.id,
            spendingCategoryId: category.id,
          },
          eq(expense.lineKind, "principal"),
          ctx.actor,
        );
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { trade: "logistics" },
          eq(expense.lineKind, "tax"),
          ctx.actor,
        );
      }
      const historicalClaims = await w.db.select().from(importSourceClaim);
      const before = await w.snapshot();
      /* oxlint-disable vitest/no-conditional-expect -- Each named journey exercises its own explicit member decision. */
      if (lineReview) {
        const submit = () =>
          commitAcceptedSourceOrderReconciliation(
            ctx.db,
            {
              sourceOrderId: w.association.id,
              reviewedPreparation: {
                run: preparation.prepared.runId,
                stableOrderId: "review-unknown-original",
              },
              resolution: w.newProductResolution,
            },
            ctx.actor,
          );
        const result = await submit();
        if (!("findingId" in result) || !result.findingId)
          throw new Error("Expected a historical source finding");
        const id = result.findingId;
        const work = await readRecordWorkQueue(ctx.db, {
          id: target.shortcode,
          memberPartyId: w.party.id,
          memberOnly: true,
        });
        expect(
          work.items.find((row) => row.key === `finding:${id}`),
        ).toMatchObject({
          executor: "human",
          actions: [{ id: "review-order-lines" }],
        });
        const second = await prepareMemberImport(ctx.db, ctx.actor, {
          key: "same-historical-contradiction",
          orders: [
            {
              stableOrderId: "same-contradiction",
              vendorId: w.vendor.shortcode,
              targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
              source: mailSource(independent!.mail),
              extraction: reviewedExtraction,
            },
          ],
        });
        expect(
          await commitAcceptedSourceOrderReconciliation(
            ctx.db,
            {
              sourceOrderId: independent!.association.id,
              reviewedPreparation: {
                run: second.prepared.runId,
                stableOrderId: "same-contradiction",
              },
              resolution: w.newProductResolution,
            },
            ctx.actor,
          ),
        ).toEqual(result);
        expect(await submit()).toEqual(result);
        const details = await readHistoricalReconciliation(
          ctx.db,
          id,
          ctx.actor,
        );
        expect({ ...(await w.snapshot()), findings: before.findings }).toEqual(
          before,
        );
        if (mismatch === "keep") {
          await expect(
            resolveRunFinding(
              ctx.db,
              { id, action: "dismiss", reviewedFingerprint: "invalid" },
              ctx.actor,
            ),
          ).rejects.toThrow("Review the current order lines");
          const decision = {
            id,
            action: "dismiss" as const,
            reviewedFingerprint: details.fingerprint,
          };
          await resolveRunFinding(ctx.db, decision, ctx.actor);
          await resolveRunFinding(ctx.db, decision, ctx.actor);
          expect({
            ...(await w.snapshot()),
            findings: before.findings,
          }).toEqual(before);
          await updateExpense(
            ctx.db,
            parseShortcodeFor("expense", w.item.shortcode),
            { trade: "finishes" },
            ctx.actor,
          );
          const kept = await w.snapshot();
          expect(await submit()).toEqual({ ...result, alreadyApplied: true });
          expect(await w.snapshot()).toEqual(kept);
        } else {
          const resolution = {
            kind: "replace_lines" as const,
            expenseIds: details.expenses.map((row) => row.id),
            lines: details.lines.map((line, lineIndex) => {
              const selected = details.expenses.find(
                (row) => row.amount === line.amount,
              )!;
              return {
                lineIndex,
                expenseId: selected.id,
                productId: selected.productId,
              };
            }),
          };
          const preview = await prepareSourceOrderReconciliation(
            ctx.db,
            { id, resolution },
            ctx.actor,
          );
          expect({
            ...(await w.snapshot()),
            findings: before.findings,
          }).toEqual(before);
          expect(preview.classificationChanges).toEqual([
            expect.stringContaining("Project, spending category"),
          ]);
          const decision = {
            id,
            action: "apply" as const,
            reviewedReplacement: resolution,
            reviewedFingerprint: preview.reviewedFingerprint,
          };
          await w.db
            .update(orderMail)
            .set({
              content: {
                ...mail.content,
                bodyText: "Changed synthetic original",
              },
            })
            .where(eq(orderMail.id, mail.id));
          await expect(
            resolveRunFinding(ctx.db, decision, ctx.actor),
          ).rejects.toThrow(/retained originals must match/i);
          expect({
            ...(await w.snapshot()),
            findings: before.findings,
          }).toEqual(before);
          await refreshHistoricalFinding(ctx.db, id, ctx.actor);
          const alternate = await prepareSourceOrderReconciliation(
            ctx.db,
            { id, resolution },
            ctx.actor,
          );
          expect(alternate.source.externalKey).toBe(
            mailSource(independent!.mail).externalKey,
          );
          await updateExpense(
            ctx.db,
            parseShortcodeFor("expense", w.item.shortcode),
            { trade: "finishes" },
            ctx.actor,
          );
          await expect(
            resolveRunFinding(
              ctx.db,
              {
                ...decision,
                reviewedFingerprint: alternate.reviewedFingerprint,
              },
              ctx.actor,
            ),
          ).rejects.toThrow(/changed|stale|review/i);
          const current = await prepareSourceOrderReconciliation(
            ctx.db,
            { id, resolution },
            ctx.actor,
          );
          decision.reviewedFingerprint = current.reviewedFingerprint;
          await resolveRunFinding(ctx.db, decision, ctx.actor);
          const changed = await w.snapshot();
          expect(
            changed.expenses.find((row) => row.id === w.item.id)?.name,
          ).toBe("Renamed synthetic printed item");
          const principal = before.expenses.find(
            (row) => row.id === w.item.id,
          )!;
          expect(
            changed.expenses.find((row) => row.id === w.item.id),
          ).toMatchObject({
            projectId: principal.projectId,
            spendingCategoryId: principal.spendingCategoryId,
          });
          const tax = before.expenses.find((row) => row.lineKind === "tax")!;
          expect(
            changed.expenses.find((row) => row.id === tax.id),
          ).toMatchObject({
            projectId: tax.projectId,
            spendingCategoryId: tax.spendingCategoryId,
            trade: "logistics",
          });
          expect(changed.stock).toEqual(before.stock);
          await resolveRunFinding(ctx.db, decision, ctx.actor);
          expect(await w.snapshot()).toEqual(changed);
        }
        return;
      }
      /* oxlint-enable vitest/no-conditional-expect */
      await commitAcceptedSourceOrderReconciliation(
        ctx.db,
        {
          sourceOrderId: w.association.id,
          reviewedPreparation: {
            run: preparation.prepared.runId,
            stableOrderId: "review-unknown-original",
          },
          resolution: w.newProductResolution,
        },
        ctx.actor,
      );
      const after = await w.snapshot();
      const retainedClaims = await w.db.select().from(importSourceClaim);
      for (const claim of historicalClaims)
        expect(retainedClaims.find((row) => row.id === claim.id)).toMatchObject(
          {
            id: claim.id,
            ledgerPartyId: claim.ledgerPartyId,
            kind: claim.kind,
            externalKey: claim.externalKey,
            checksum:
              claim.externalKey === mailSource(mail).externalKey
                ? mail.rawChecksum
                : claim.checksum,
            firstRunId: claim.firstRunId,
            lastRunId: claim.lastRunId,
          },
        );
      expect(await w.db.select().from(importSourceOrder)).toHaveLength(1);

      expect(
        after.expenses.find((row) => row.id === w.item.id)?.productId,
      ).not.toBeNull();
      expect(after.expenses.find((row) => row.id === w.item.id)).toMatchObject({
        cost: 40,
        productQuantity: 2,
      });
      const receipts = await w.db.select().from(auditLog);
      expect(
        receipts.some((row) =>
          JSON.stringify(row.changes).includes('"reviewedOriginalPreparation"'),
        ),
      ).toBe(true);
      expect(after.attributions).toEqual(before.attributions);
      expect(after.payments).toEqual(before.payments);
      expect(after.stock).toEqual(before.stock);
      expect(after.observations.find((row) => row.id === original.id)).toEqual(
        original,
      );
      expect(
        (
          await w.db.query.importSourceOrder.findFirst({
            where: {
              RAW: (table: PgTable) =>
                relationalSql(
                  table,
                  eq(importSourceOrder.id, w.association.id),
                ),
            },
          })
        )?.originalOrder,
      ).toEqual(unknown);
      expect(
        await commitAcceptedSourceOrderReconciliation(
          ctx.db,
          {
            sourceOrderId: w.association.id,
            reviewedPreparation: {
              run: preparation.prepared.runId,
              stableOrderId: "review-unknown-original",
            },
            resolution: w.newProductResolution,
          },
          ctx.actor,
        ),
      ).toMatchObject({ alreadyApplied: true });
      expect(await w.snapshot()).toEqual(after);
      const alternate = await prepareMemberImport(ctx.db, ctx.actor, {
        key: "alternate-reviewed-original",
        orders: [
          {
            stableOrderId: "alternate-reviewed-original",
            vendorId: w.vendor.shortcode,
            targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
            source: mailSource(mail),
            extraction: reviewedExtraction,
          },
        ],
      });
      const alternateBefore = await refusalSnapshot(w);
      await expect(
        commitAcceptedSourceOrderReconciliation(
          ctx.db,
          {
            sourceOrderId: w.association.id,
            reviewedPreparation: {
              run: alternate.prepared.runId,
              stableOrderId: "alternate-reviewed-original",
            },
            resolution: w.newProductResolution,
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/known accepted original/);
      expect(await refusalSnapshot(w)).toEqual(alternateBefore);

      if (!w.retainedItem || !w.retainedProduct)
        throw new Error("Synthetic second item missing");
      await w.commit({
        kind: "attach_only",
        lines: [
          {
            lineIndex: 1,
            expenseId: parseShortcodeFor("expense", w.retainedItem.shortcode),
            productId: w.retainedProduct.id,
          },
        ],
      });
      const laterBinding = await refusalSnapshot(w);
      expect(
        await commitAcceptedSourceOrderReconciliation(
          ctx.db,
          {
            sourceOrderId: w.association.id,
            reviewedPreparation: {
              run: preparation.prepared.runId,
              stableOrderId: "review-unknown-original",
            },
            resolution: w.newProductResolution,
          },
          ctx.actor,
        ),
      ).toMatchObject({ alreadyApplied: true });
      expect(await refusalSnapshot(w)).toEqual(laterBinding);
      await w.db
        .update(orderMail)
        .set({ rawChecksum: "b".repeat(64) })
        .where(eq(orderMail.id, mail.id));
      const changedOriginal = await refusalSnapshot(w);
      await expect(
        commitAcceptedSourceOrderReconciliation(
          ctx.db,
          {
            sourceOrderId: w.association.id,
            reviewedPreparation: {
              run: preparation.prepared.runId,
              stableOrderId: "review-unknown-original",
            },
            resolution: w.newProductResolution,
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/retained Email unchanged/);
      expect(await refusalSnapshot(w)).toEqual(changedOriginal);
    },
  );
  it.each(["missing"] as const)(
    "binds from a fresh owned preparation with the original preparation %s",
    async (preparation) => {
      const w = await world();
      const original = await w.db.query.sourceOrderObservation.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(
              table,
              eq(
                sourceOrderObservation.id,
                w.association.acceptedObservationId!,
              ),
            ),
        },
      });
      if (!original) throw new Error("Synthetic accepted observation missing");
      if (preparation === "missing") {
        await w.db.delete(importPreparedLine);
        await w.db.delete(importPreparedOrder);
        await w.db
          .update(sourceOrderObservation)
          .set({ runId: null })
          .where(eq(sourceOrderObservation.id, original.id));
      }
      const retained = await w.db.query.sourceOrderObservation.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(sourceOrderObservation.id, original.id)),
        },
      });
      const target = await w.db.query.purchase.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(purchase.id, w.item.purchaseId!)),
        },
      });
      if (!target) throw new Error("Synthetic accepted Purchase missing");
      await prepareMemberImport(ctx.db, ctx.actor, {
        key: "fresh-original-review",
        orders: [
          {
            stableOrderId: "fresh-original-review",
            vendorId: w.vendor.shortcode,
            targetPurchaseId: parseShortcodeFor("purchase", target.shortcode),
            source: {
              kind: "receipt_photo",
              externalKey: "synthetic:photo-association",
              checksum: original.checksum,
            },
            extraction: original.extraction,
          },
        ],
      });
      const before = await w.snapshot();
      await w.commit(w.newProductResolution);
      const after = await w.snapshot();
      expect(after.expenses.find((row) => row.id === w.item.id)).toMatchObject({
        cost: 40,
        productQuantity: 2,
      });
      expect(
        after.expenses.find((row) => row.id === w.item.id)?.productId,
      ).not.toBeNull();
      expect(after.attributions).toEqual(before.attributions);
      expect(after.payments).toEqual(before.payments);
      expect(after.stock).toEqual(before.stock);
      expect(after.observations.find((row) => row.id === original.id)).toEqual(
        retained,
      );
    },
  );
  const assertCurrentOriginalRefusal = async (
    w: World,
    run: string,
    pattern: RegExp,
  ) => {
    const before = await refusalSnapshot(w);
    await expect(
      commitAcceptedSourceOrderReconciliation(
        ctx.db,
        {
          sourceOrderId: w.association.id,
          reviewedPreparation: {
            run: parseShortcodeFor("run", run),
            stableOrderId: "review-unknown-original",
          },
          resolution: w.newProductResolution,
        },
        ctx.actor,
      ),
    ).rejects.toThrow(pattern);
    expect(await refusalSnapshot(w)).toEqual(before);
  };
  type World = Awaited<ReturnType<typeof world>>;

  const refusalSnapshot = async (w: World) => ({
    ledger: await w.snapshot(),
    products: await w.db.select().from(product),
    orders: await w.db.select().from(importSourceOrder),
    claims: await w.db.select().from(importSourceClaim),
    ledgerClaims: await w.db.select().from(ledgerSourceClaim),
    bindings: await w.db.select().from(importSourceProduct),
    audits: await w.db.select().from(auditLog),
  });
  const driftAcceptedExpense = async (
    _w: World,
    item: World["item"],
    change: "title" | "role" | "basis" | "ledger claim",
  ) => {
    if (change === "ledger claim") {
      await updateExpense(
        ctx.db,
        parseShortcodeFor("expense", item.shortcode),
        {
          sourceClaims: [
            ledgerSourceClaimInput.parse({
              source: "synthetic-provider",
              providerId: "synthetic-drifted-accepted-line",
              normalizedEvidence: {
                amount: item.cost,
                occurredOn: "2026-09-01",
                description: "Synthetic accepted line claim",
                context: null,
                disambiguator: null,
              },
              reconciliation: { decision: "amounts_match" },
            }),
          ],
        },
        ctx.actor,
      );
      return;
    }
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      change === "title"
        ? { name: "Synthetic different item" }
        : change === "role"
          ? { economicRole: "reimbursement" }
          : {
              lineBasis: "allocation",
              productId: null,
              productQuantity: null,
            },
      eq(expense.id, item.id),
    );
  };
  /** Make the accepted source's claim a historical alias of a new canonical root. */
  const linkCanonicalRoot = async (
    w: World,
    externalKey: string,
    checksum?: string,
  ) => {
    const alias = await w.db.query.importSourceClaim.findFirst();
    if (!alias) throw new Error("Synthetic source alias missing");
    const [root] = await w.db
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: w.party.id,
        kind: alias.kind,
        externalKey,
        checksum: checksum ?? alias.checksum,
        firstRunId: alias.firstRunId,
        lastRunId: alias.lastRunId,
      })
      .returning();
    if (!root) throw new Error("Synthetic canonical source missing");
    await w.db
      .update(importSourceClaim)
      .set({ canonicalClaimId: root.id })
      .where(eq(importSourceClaim.id, alias.id));
    return { alias, root };
  };
  const unknownEvidence = /unknown|immutable|evidence|Vendor|owner|member/i;

  // Historical snapshots promote only from checksum-matching stored extraction
  // under a live member and a provable Vendor; an alias reaching two accepted
  // orders is ambiguous. Each refusal stamps nothing and changes no evidence.
  it.each<{
    change: string;
    /** Clear the accepted observation so promotion must reconstruct it. */
    unaccepted: boolean;
    refusal: RegExp;
    arrange: (w: World) => Promise<void>;
  }>([
    {
      change: "an unrelated Vendor reassignment",
      unaccepted: true,
      refusal: unknownEvidence,
      arrange: async (w) => {
        const unrelated = await insertWithShortcode(ctx.db, "vendor", {
          name: "Synthetic unrelated retailer",
        });
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { vendorId: unrelated.id },
          eq(purchase.id, w.association.purchaseId),
        );
      },
    },
    {
      change: "an invalid historical Vendor",
      unaccepted: true,
      refusal: unknownEvidence,
      arrange: async (w) => {
        await w.db
          .update(importSourceOrder)
          .set({ orderKey: "unknown-vendor/order/SYNTHETIC-ACCEPTED-1" })
          .where(eq(importSourceOrder.id, w.association.id));
      },
    },
    {
      change: "a missing historical extraction",
      unaccepted: true,
      refusal: /unknown|immutable|evidence/i,
      arrange: async (w) => {
        await w.db
          .update(importSourceOrder)
          .set({ originalOrder: null })
          .where(eq(importSourceOrder.id, w.association.id));
      },
    },
    {
      change: "a checksum-mismatched historical extraction",
      unaccepted: true,
      refusal: /unknown|immutable|evidence/i,
      arrange: async (w) => {
        await w.db
          .update(importSourceOrder)
          .set({
            originalOrder: {
              ...w.association.originalOrder!,
              checksum: "b".repeat(64),
            },
          })
          .where(eq(importSourceOrder.id, w.association.id));
      },
    },
    {
      change: "a deleted member owner",
      unaccepted: true,
      refusal: unknownEvidence,
      arrange: async (w) => {
        await w.db
          .update(ledgerParty)
          .set({ deletedAt: new Date() })
          .where(eq(ledgerParty.id, w.party.id));
      },
    },
    {
      change: "a guest owner",
      unaccepted: true,
      refusal: unknownEvidence,
      arrange: async (w) => {
        const guest = await insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic non-member source owner",
          kind: "guest",
        });
        await w.db
          .update(importSourceClaim)
          .set({ ledgerPartyId: guest.id })
          .where(eq(importSourceClaim.id, w.association.sourceClaimId));
      },
    },
    {
      change: "a deleted Vendor",
      unaccepted: true,
      refusal: unknownEvidence,
      arrange: async (w) => {
        await w.db
          .update(vendorTable)
          .set({ deletedAt: new Date() })
          .where(eq(vendorTable.id, w.vendor.id));
      },
    },
    {
      change: "an alias whose canonical root also holds the order",
      unaccepted: false,
      refusal: /duplicate|ambiguous|review|read-only/i,
      arrange: async (w) => {
        const { root } = await linkCanonicalRoot(
          w,
          "synthetic:ambiguous-canonical-photo",
        );
        await w.db.insert(importSourceOrder).values({
          sourceClaimId: root.id,
          orderKey: w.association.orderKey,
          purchaseId: w.association.purchaseId,
          checksum: w.association.checksum,
          outputFingerprint: w.association.outputFingerprint,
          originalOrder: w.association.originalOrder,
        });
      },
    },
  ])(
    "refuses historical accepted evidence with $change without stamping it",
    async ({ unaccepted, refusal, arrange }) => {
      const w = await world();
      if (unaccepted) {
        await w.db
          .update(importSourceOrder)
          .set({ acceptedObservationId: null })
          .where(eq(importSourceOrder.id, w.association.id));
        await w.db.delete(sourceOrderObservation);
      }
      await arrange(w);
      const snapshot = async () => ({
        ledger: await w.snapshot(),
        orders: await w.db.select().from(importSourceOrder),
        claims: await w.db.select().from(importSourceClaim),
        purchases: await w.db.select().from(purchase),
      });
      const before = await snapshot();
      const promoted = unaccepted
        ? await withTransaction(ctx.db, (tx) =>
            promoteHistoricalAcceptedObservation(tx, w.association.id),
          )
        : null;
      expect(promoted).toBeNull();
      await expect(w.prepare()).rejects.toThrow(refusal);
      await expect(w.commit()).rejects.toThrow(refusal);
      expect(await snapshot()).toEqual(before);
      expect(
        (
          await w.db.query.importSourceOrder.findFirst({
            where: {
              RAW: (table: PgTable) =>
                relationalSql(
                  table,
                  eq(importSourceOrder.id, w.association.id),
                ),
            },
          })
        )?.acceptedObservationId,
      ).toBe(unaccepted ? null : w.association.acceptedObservationId);
    },
  );

  it("historical Vendor promotion follows chained durable merges while retaining the original Vendor identity", async () => {
    const w = await world();
    await w.db
      .update(importSourceOrder)
      .set({ acceptedObservationId: null })
      .where(eq(importSourceOrder.id, w.association.id));
    await w.db.delete(sourceOrderObservation);
    let previous = w.vendor.shortcode;
    for (let step = 0; step < 2; step++) {
      const keeper = await insertWithShortcode(ctx.db, "vendor", {
        name: `Synthetic historical merged retailer ${step}`,
      });
      await mergeVendors(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [previous] },
        ctx.actor,
      );
      previous = keeper.shortcode;
    }
    const before = await w.snapshot();
    const promotedId = await withTransaction(ctx.db, (tx) =>
      promoteHistoricalAcceptedObservation(tx, w.association.id),
    );
    expect(promotedId).toBeTruthy();
    const observation = await w.db.query.sourceOrderObservation.findFirst();
    expect(observation).toMatchObject({
      vendorId: w.vendor.id,
      orderKey: w.association.orderKey,
      extraction: w.association.originalOrder?.extraction,
      checksum: w.association.checksum,
      runId: null,
    });
    await w.commit();
    const after = await w.snapshot();
    expect(after.expenses).toEqual(
      before.expenses.map((row) => ({
        ...row,
        productId: w.photographed.entityId,
        productQuantity: 2,
        updatedAt: expect.any(Date),
      })),
    );
    expect(after.attributions).toEqual(before.attributions);
    expect(after.payments).toEqual(before.payments);
    expect(after.stock).toEqual(before.stock);
    expect(after.findings).toEqual(before.findings);
    expect(
      (await w.db.query.importSourceOrder.findFirst())?.originalOrder,
    ).toEqual(w.association.originalOrder);
    expect(after.observations.find((row) => row.id === promotedId)).toEqual(
      observation,
    );
  });

  // Historical snapshots can be promoted only from checksum-matching stored
  // extraction; mutable ledger state cannot reconstruct missing source facts.
  it("promotes a verifiable historical accepted snapshot during photo association without a preview", async () => {
    const w = await world();
    await w.db
      .update(importSourceOrder)
      .set({ acceptedObservationId: null })
      .where(eq(importSourceOrder.id, w.association.id));
    await w.db.delete(sourceOrderObservation);
    const before = await w.snapshot();
    const result = await w.commit();
    expect(result.alreadyApplied).toBe(false);
    const promoted = await w.db.query.importSourceOrder.findFirst();
    expect(promoted?.acceptedObservationId).toBeTruthy();
    expect(promoted?.originalOrder).toEqual(w.association.originalOrder);
    expect(promoted?.checksum).toBe(w.association.checksum);
    const observations = await w.db.select().from(sourceOrderObservation);
    expect(
      observations.find((row) => row.productBindings[0]?.productId === null),
    ).toMatchObject({
      extraction: w.association.originalOrder?.extraction,
      checksum: w.association.checksum,
      runId: null,
      primaryDocumentImageId: null,
      screenshotImageId: null,
    });
    const after = await w.snapshot();
    expect(after.expenses).toHaveLength(1);
    expect(after.expenses[0]).toMatchObject({
      id: w.item.id,
      cost: 40,
      productId: w.photographed.entityId,
      productQuantity: 2,
    });
    expect(after.attributions).toEqual(before.attributions);
    expect(after.payments).toEqual(before.payments);
    expect(after.stock).toEqual(before.stock);
    expect(after.findings).toEqual(before.findings);
    expect((await w.commit()).alreadyApplied).toBe(true);
    expect(await w.snapshot()).toEqual(after);
  });

  // Merges retain immutable source identity while durable Entity redirects
  // prove which live association owns that original identity now.
  it.each(["purchase", "vendor"] as const)(
    "reviews accepted evidence after chained %s merges without changing its original identity",
    async (kind) => {
      const w = await world();
      const original = (await w.snapshot()).observations;
      const before = await w.snapshot();
      // A preview taken before the merges is inspection only, never a token.
      await w.prepare();
      let survivingPurchase = w.association.purchaseId;
      for (let step = 0; step < 2; step++) {
        if (kind === "purchase") {
          const keeper = await createPurchaseEventRecord(ctx.db, "purchase", {
            vendorId: w.vendor.id,
            date: "2026-09-01",
            orderId: null,
          });
          const current = await w.db.query.purchase.findFirst({
            where: {
              RAW: (table: PgTable) =>
                relationalSql(table, eq(purchase.id, survivingPurchase)),
            },
          });
          if (!current) throw new Error("Synthetic source Purchase missing");
          await mergePurchases(
            ctx.db,
            {
              keepId: keeper.shortcode,
              mergeIds: [parseShortcodeFor("purchase", current.shortcode)],
            },
            ctx.actor,
          );
          survivingPurchase = keeper.id;
        } else {
          const keeper = await insertWithShortcode(ctx.db, "vendor", {
            name: `Synthetic merged retailer ${step}`,
          });
          const current = await w.db.query.purchase.findFirst({
            where: {
              RAW: (table: PgTable) =>
                relationalSql(table, eq(purchase.id, survivingPurchase)),
            },
          });
          const previous = current
            ? await w.db.query.vendor.findFirst({
                where: {
                  RAW: (table: PgTable) =>
                    relationalSql(table, eq(vendorTable.id, current.vendorId)),
                },
              })
            : null;
          if (!previous) throw new Error("Synthetic source Vendor missing");
          await mergeVendors(
            ctx.db,
            {
              keepId: keeper.shortcode,
              mergeIds: [parseShortcodeFor("vendor", previous.shortcode)],
            },
            ctx.actor,
          );
        }
      }
      expect((await w.snapshot()).observations).toEqual(original);
      const afterMerge = await w.snapshot();
      const result = await w.commit();
      const after = await w.snapshot();
      expect(after.expenses).toHaveLength(1);
      expect(after.expenses[0]).toMatchObject({
        id: w.item.id,
        purchaseId: survivingPurchase,
        cost: 40,
        productId: w.photographed.entityId,
        productQuantity: 2,
      });
      expect(after.attributions).toEqual(before.attributions);
      expect(after.payments).toEqual(afterMerge.payments);
      expect(after.payments).toEqual(
        before.payments.map((row) => ({
          ...row,
          purchaseId: survivingPurchase,
          updatedAt: expect.any(Date),
        })),
      );
      expect(after.stock).toEqual(before.stock);
      expect(
        after.observations.filter((row) =>
          original.some((old) => old.id === row.id),
        ),
      ).toEqual(original);
      expect(result.alreadyApplied).toBe(false);
      expect((await w.commit()).alreadyApplied).toBe(true);
      expect(await w.snapshot()).toEqual(after);
    },
  );

  it("replays the accepted source through a merged Vendor without duplicate spend or receiving", async () => {
    const w = await world();
    const keeper = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic canonical retailer",
    });
    await mergeVendors(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [w.vendor.shortcode] },
      ctx.actor,
    );
    const before = await w.snapshot();
    const claim = await w.db.query.importSourceClaim.findFirst();
    if (!claim || !w.association.originalOrder)
      throw new Error("Synthetic accepted source missing");
    const result = await memberImport(ctx.db, ctx.actor, {
      key: "merged-retailer-replay",
      orders: [
        {
          stableOrderId: "merged-retailer-replay",
          vendorId: keeper.shortcode,
          source: {
            kind: importSourceKind.exclude(["browser_order"]).parse(claim.kind),
            externalKey: claim.externalKey,
            checksum: w.association.checksum,
          },
          extraction: w.association.originalOrder.extraction,
        },
      ],
    });
    expect(result.committed.items[0]?.outcome).toBe("replayed");
    expect(await w.snapshot()).toEqual(before);
    expect(await w.db.select().from(importSourceOrder)).toHaveLength(1);
  });

  // A duplicate Vendor holding a member's VendorAccount used to refuse the
  // merge (`block-vendor-accounts`), stranding its claims, Runs and mail.
  it("folds a merged Vendor's member account into the keeper's and replays its claimed source", async () => {
    const w = await world();
    const keeper = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic canonical retailer",
      orderEmailSenders: ["orders@canonical.example.test"],
    });
    await w.db
      .update(vendorTable)
      .set({
        orderEmailSenders: [
          "orders@canonical.example.test",
          "receipts@photo.example.test",
        ],
        browserDomains: ["photo.example.test"],
        aliases: ["Synthetic photo shop"],
      })
      .where(eq(vendorTable.id, w.vendor.id));
    const keeperAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: keeper.id,
      ledgerPartyId: w.party.id,
    });
    const newerCursor = {
      newestOrderAt: "2026-09-02T00:00:00.000Z",
      orderIdsOnNewestDate: ["SYNTHETIC-PHOTO-ITEM"],
      backfillBeforeOrderAt: null,
      earliestAvailableOrderAt: null,
    };
    const loserAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: w.vendor.id,
      ledgerPartyId: w.party.id,
      cursor: newerCursor,
    });
    const claim = await w.db.query.importSourceClaim.findFirst();
    if (!claim || !w.association.originalOrder)
      throw new Error("Synthetic accepted source missing");
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { vendorAccountId: loserAccount.id },
      eq(purchase.id, w.association.purchaseId),
    );
    await w.db
      .update(importSourceClaim)
      .set({ vendorAccountId: loserAccount.id })
      .where(eq(importSourceClaim.id, claim.id));
    await w.db
      .update(runTable)
      .set({ vendorId: w.vendor.id, vendorAccountId: loserAccount.id })
      .where(eq(runTable.id, parseEntityId("run", claim.firstRunId!)));
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: w.party.id,
      messageId: "synthetic-merged-vendor-mail",
      checksum: "d".repeat(64),
    });
    await w.db
      .update(orderMail)
      .set({ vendorId: w.vendor.id })
      .where(eq(orderMail.id, mail.id));

    const { mergeSummary } = await mergeVendors(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [w.vendor.shortcode] },
      ctx.actor,
    );
    expect(mergeSummary).toMatchObject({
      vendorAccountsFolded: 1,
      vendorAccountsMoved: 0,
    });

    const accounts = await w.db.query.vendorAccount.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(vendorAccount.ledgerPartyId, w.party.id)),
      },
    });
    expect(
      accounts.filter((row) => row.deletedAt === null).map((row) => row.id),
    ).toEqual([keeperAccount.id]);
    expect(accounts.find((row) => row.id === keeperAccount.id)?.cursor).toEqual(
      newerCursor,
    );
    const [movedPurchase] = await w.db
      .select({ vendorAccountId: purchase.vendorAccountId })
      .from(purchase)
      .where(eq(purchase.id, w.association.purchaseId));
    expect(movedPurchase?.vendorAccountId).toBe(keeperAccount.id);
    const [movedClaim] = await w.db
      .select({ vendorAccountId: importSourceClaim.vendorAccountId })
      .from(importSourceClaim)
      .where(eq(importSourceClaim.id, claim.id));
    expect(movedClaim?.vendorAccountId).toBe(keeperAccount.id);
    const [movedRun] = await w.db
      .select({
        vendorId: runTable.vendorId,
        vendorAccountId: runTable.vendorAccountId,
      })
      .from(runTable)
      .where(eq(runTable.id, parseEntityId("run", claim.firstRunId!)));
    expect(movedRun).toEqual({
      vendorId: keeper.id,
      vendorAccountId: keeperAccount.id,
    });
    const [movedMail] = await w.db
      .select({ vendorId: orderMail.vendorId })
      .from(orderMail)
      .where(eq(orderMail.id, mail.id));
    expect(movedMail?.vendorId).toBe(keeper.id);
    const [kept] = await w.db
      .select({
        aliases: vendorTable.aliases,
        orderEmailSenders: vendorTable.orderEmailSenders,
        browserDomains: vendorTable.browserDomains,
      })
      .from(vendorTable)
      .where(eq(vendorTable.id, keeper.id));
    expect(kept?.aliases).toEqual(
      expect.arrayContaining([
        "Synthetic photo retailer",
        "Synthetic photo shop",
      ]),
    );
    expect(kept?.orderEmailSenders).toEqual([
      "orders@canonical.example.test",
      "receipts@photo.example.test",
    ]);
    expect(kept?.browserDomains).toEqual(["photo.example.test"]);

    const before = await w.snapshot();
    const result = await memberImport(ctx.db, ctx.actor, {
      key: "merged-account-replay",
      orders: [
        {
          stableOrderId: "merged-account-replay",
          vendorId: keeper.shortcode,
          source: {
            kind: importSourceKind.exclude(["browser_order"]).parse(claim.kind),
            externalKey: claim.externalKey,
            checksum: w.association.checksum,
          },
          extraction: w.association.originalOrder.extraction,
        },
      ],
    });
    expect(result.committed.items[0]?.outcome).toBe("replayed");
    expect(await w.snapshot()).toEqual(before);
    expect(await w.db.select().from(importSourceOrder)).toHaveLength(1);
  });

  it("prepares a canonical family's historical alias without rewriting the observation or alias identity", async () => {
    const w = await world();
    const { alias, root } = await linkCanonicalRoot(
      w,
      "synthetic:canonical-photo-source",
    );
    const before = await w.snapshot();
    const aliasedClaim = await w.db.query.importSourceClaim.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(importSourceClaim.id, alias.id)),
      },
    });
    const review = await w.prepare();
    expect(review.source.externalKey).toBe(root.externalKey);
    expect(await w.snapshot()).toEqual(before);
    await w.commit();
    const after = await w.snapshot();
    expect(after.expenses).toHaveLength(1);
    expect(after.expenses[0]).toMatchObject({
      id: w.item.id,
      cost: 40,
      productId: w.photographed.entityId,
    });
    expect(after.attributions).toEqual(before.attributions);
    expect(after.payments).toEqual(before.payments);
    expect(after.stock).toEqual(before.stock);
    expect(
      after.observations.filter((row) => row.id === before.observations[0]?.id),
    ).toEqual(before.observations);
    expect(
      (await w.db.query.importSourceOrder.findFirst())?.sourceClaimId,
    ).toBe(alias.id);
    expect(
      await w.db.query.importSourceClaim.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(importSourceClaim.id, alias.id)),
        },
      }),
    ).toEqual(aliasedClaim);
    expect((await w.commit()).alreadyApplied).toBe(true);
  });
  it.each<string>(["cosmetic"])(
    "canonical %s replay preserves the historical alias and conserves money and stock",
    async (revision) => {
      const w = await world();
      const original = w.association.originalOrder;
      if (!original?.extraction.candidate)
        throw new Error("Synthetic historical source missing");
      const { alias, root } = await linkCanonicalRoot(
        w,
        "synthetic:canonical-replay-source",
        "c".repeat(64),
      );
      const historical = await w.db.query.importSourceClaim.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(importSourceClaim.id, alias.id)),
        },
      });
      const before = await w.snapshot();
      const checksum =
        revision === "exact" ? w.association.checksum : "b".repeat(64);
      const result = await memberImport(ctx.db, ctx.actor, {
        key: `canonical-${revision}-replay`,
        orders: [
          {
            stableOrderId: `canonical-${revision}-replay`,
            vendorId: w.vendor.shortcode,
            source: {
              kind: importSourceKind
                .exclude(["browser_order"])
                .parse(root.kind),
              externalKey: root.externalKey,
              checksum,
            },
            extraction:
              revision === "exact"
                ? original.extraction
                : {
                    ...original.extraction,
                    candidate: {
                      ...original.extraction.candidate,
                      merchant: "Synthetic refreshed merchant label",
                    },
                  },
          },
        ],
      });
      expect(result.committed.items[0]?.outcome).toBe(
        revision === "exact" ? "replayed" : "updated",
      );
      const replayRun = await w.db.query.run.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(
              table,
              eq(
                runTable.shortcode,
                parseShortcodeFor("run", result.prepared.runId),
              ),
            ),
        },
      });
      if (!replayRun) throw new Error("Synthetic replay Run missing");
      expect(
        await w.db.query.importSourceClaim.findFirst({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(table, eq(importSourceClaim.id, alias.id)),
          },
        }),
      ).toEqual(historical);
      expect(
        await w.db.query.importSourceClaim.findFirst({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(table, eq(importSourceClaim.id, root.id)),
          },
        }),
      ).toMatchObject({
        checksum,
        firstRunId: root.firstRunId,
        lastRunId: replayRun.id,
      });
      const after = await w.snapshot();
      expect(after.expenses).toEqual(before.expenses);
      expect(after.attributions).toEqual(before.attributions);
      expect(after.payments).toEqual(before.payments);
      expect(after.stock).toEqual(before.stock);
      expect(await w.db.select().from(importSourceOrder)).toEqual([
        expect.objectContaining({
          id: w.association.id,
          sourceClaimId: alias.id,
          purchaseId: w.association.purchaseId,
          checksum,
        }),
      ]);
    },
  );

  // One selected photo item still reviews the complete retained order roster.
  it("expands one selected item into a reviewed two-item and tax roster without changing untouched ledger state", async () => {
    const w = await world(false, true);
    if (!w.retainedItem || !w.retainedProduct)
      throw new Error("Synthetic retained line missing");
    const before = await w.snapshot();
    expect(before.observations[0]?.productBindings[1]).toEqual({
      lineIndex: 1,
      productId: w.retainedProduct.entityId,
      createProduct: false,
      stableLineId: expect.stringMatching(/^[a-f0-9]{64}:0$/u),
    });
    expect(w.retainedItem.productId).toBe(w.retainedProduct.entityId);
    const tax = before.expenses.find((row) => row.lineKind === "tax");
    if (!tax) throw new Error("Synthetic tax line missing");
    const review = await w.prepare();
    expect(review.resolution.lines).toEqual([
      {
        lineIndex: 0,
        expenseId: parseShortcodeFor("expense", w.item.shortcode),
        productId: w.photographed.id,
      },
      {
        lineIndex: 1,
        expenseId: parseShortcodeFor("expense", w.retainedItem.shortcode),
        productId: w.retainedProduct.id,
      },
      {
        lineIndex: 2,
        expenseId: parseShortcodeFor("expense", tax.shortcode),
        productId: null,
      },
    ]);
    expect(review.spend).toEqual({ before: 65, after: 65, delta: 0 });
    expect(await w.snapshot()).toEqual(before);
    // Commit expands the same one-line decision against current state.
    await w.commit();
    const after = await w.snapshot();
    expect(after.expenses).toHaveLength(3);
    expect(after.expenses.find((row) => row.id === w.item.id)).toMatchObject({
      cost: 40,
      productId: w.photographed.entityId,
      productQuantity: 2,
    });
    expect(after.expenses.filter((row) => row.id !== w.item.id)).toEqual(
      before.expenses.filter((row) => row.id !== w.item.id),
    );
    expect(after.attributions).toEqual(before.attributions);
    expect(after.payments).toEqual(before.payments);
    expect(after.stock).toEqual(before.stock);
    expect(after.findings).toEqual(before.findings);
    expect((await w.commit()).alreadyApplied).toBe(true);
    expect(await w.snapshot()).toEqual(after);
  });

  it.each(["ambiguous", "missing", "changed cost"] as const)(
    "refuses %s untouched accepted line mappings before a partial association",
    async (kind) => {
      const w = await world(false, true);
      if (!w.retainedItem) throw new Error("Synthetic retained line missing");
      if (kind === "changed cost")
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { cost: 2100n },
          eq(expense.id, w.retainedItem.id),
        );
      else if (kind === "missing")
        await w.db
          .update(expense)
          .set({ deletedAt: new Date() })
          .where(eq(expense.id, w.retainedItem.id));
      else
        await createPurchaseEventRecord(ctx.db, "expense", {
          name: "Synthetic retained item",
          cost: 2000n,
          date: w.retainedItem.date,
          purchaseId: w.association.purchaseId,
          lineKind: "principal",
          economicRole: "vendor",
          costType: "materials",
          productId: w.retainedProduct?.entityId,
          productQuantity: 3,
        });
      const before = await w.snapshot();
      await expect(w.prepare()).rejects.toThrow(
        /ambiguous|explicit|binding|unknown/i,
      );
      await expect(w.commit()).rejects.toThrow(
        /ambiguous|explicit|binding|unknown/i,
      );
      expect(await w.snapshot()).toEqual(before);
    },
  );

  it("reviews then links the same Expense and replays without money or stock effects", async () => {
    const w = await world();
    const before = await w.snapshot();
    const review = await w.prepare();
    expect(review.spend).toEqual({ before: 40, after: 40, delta: 0 });
    expect(await w.snapshot()).toEqual(before);
    const result = await w.commit();
    expect(result.alreadyApplied).toBe(false);
    const after = await w.snapshot();
    expect(after.expenses).toHaveLength(1);
    expect(after.expenses[0]).toMatchObject({
      id: w.item.id,
      cost: 40,
      productId: w.photographed.entityId,
      productQuantity: 2,
    });
    expect(after.attributions).toEqual(before.attributions);
    expect(after.payments).toEqual(before.payments);
    expect(after.stock).toEqual(before.stock);
    expect(after.findings).toEqual(before.findings);
    expect(after.observations[0]).toEqual(before.observations[0]);
    expect((await w.commit()).alreadyApplied).toBe(true);
    expect(await w.snapshot()).toEqual(after);
    // A replay revalidates the bound item itself, not a caller token.
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { cost: 4100n },
      eq(expense.id, w.item.id),
    );
    const changed = await w.snapshot();
    await expect(w.commit()).rejects.toThrow(/preserve|amount/i);
    expect(await w.snapshot()).toEqual(changed);
  });

  // A prior silent-success import has a known accepted original and immutable
  // prepared identities, but no Product binding. Repair creates only the
  // deliberately reviewed Product, preserving the original and all spend.
  // Current item drift must be a refusal before both fresh review and replay;
  // a failed replay match must never turn an invalid item into a fresh success.
  it.each(
    (["first binding", "replay"] as const).flatMap((phase) =>
      (["basis", "ledger claim"] as const).map((change) => ({
        phase,
        change,
      })),
    ),
  )(
    "refuses existing Product $phase after current item $change changes without writes",
    async ({ phase, change }) => {
      const w = await world();
      const setup =
        phase === "replay" ? [await w.commit(), await w.commit()] : [];
      expect(setup.map((result) => result.alreadyApplied)).toEqual(
        phase === "replay" ? [false, true] : [],
      );
      await driftAcceptedExpense(w, w.item, change);
      const before = await refusalSnapshot(w);
      await expect(w.commit()).rejects.toThrow(/exact|preserve|claim/i);
      await expect(w.prepare()).rejects.toThrow(/exact|preserve|claim/i);
      expect(await refusalSnapshot(w)).toEqual(before);
    },
  );

  // Omitted retained items and adjustments are still part of the accepted
  // command's live roster, including lines that never carry a Product.
  it.each(
    (["existing", "new"] as const).flatMap((choice) =>
      (
        [
          { lineKind: "principal", change: "ledger claim" },
          { lineKind: "tax", change: "basis" },
        ] as const
      ).map((drift) => ({ choice, ...drift })),
    ),
  )(
    "refuses partial $choice replay after omitted $lineKind $change drift without writes",
    async ({ choice, lineKind, change }) => {
      const w = await world(false, true);
      const resolution =
        choice === "new" ? w.newProductResolution : w.resolution;
      const original = await w.snapshot();
      expect((await w.commit(resolution)).alreadyApplied).toBe(false);
      expect(
        (await w.snapshot()).expenses.filter((row) => row.id !== w.item.id),
      ).toEqual(original.expenses.filter((row) => row.id !== w.item.id));
      expect((await w.commit(resolution)).alreadyApplied).toBe(true);
      const omitted =
        lineKind === "principal"
          ? w.retainedItem
          : original.expenses.find((row) => row.lineKind === "tax");
      if (!omitted) throw new Error("Synthetic omitted line missing");
      await driftAcceptedExpense(w, omitted, change);
      const before = await refusalSnapshot(w);
      await expect(w.commit(resolution)).rejects.toThrow(
        /exact|preserve|claim/i,
      );
      expect(await refusalSnapshot(w)).toEqual(before);
    },
  );

  it.each(["existing", "new"] as const)(
    "preserves partial %s binding and replay with normalized titles and a catalog merge",
    async (choice) => {
      const w = await world(false, true);
      if (!w.retainedItem) throw new Error("Synthetic retained item missing");
      for (const item of [w.item, w.retainedItem])
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { name: `  ${item.name.replaceAll(" ", "  ")}  ` },
          eq(expense.id, item.id),
        );
      const resolution =
        choice === "new" ? w.newProductResolution : w.resolution;
      const before = await refusalSnapshot(w);
      expect(
        before.ledger.expenses.find((row) => row.id === w.item.id),
      ).toMatchObject({ productId: null, productQuantity: null });
      const review = await prepareSourceOrderReconciliation(
        ctx.db,
        { sourceOrderId: w.association.id, resolution },
        ctx.actor,
      );
      expect(review.resolution.lines).toHaveLength(3);
      expect(review.resolution.lines[0]).toMatchObject(resolution.lines[0]!);
      expect(review.resolution.lines[2]?.productId).toBeNull();
      expect(await refusalSnapshot(w)).toEqual(before);
      expect((await w.commit(resolution)).alreadyApplied).toBe(false);
      const bound = await w.db.query.expense.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(expense.id, w.item.id)),
        },
      });
      const boundProductId = bound?.productId;
      const created = boundProductId
        ? await w.db.query.product.findFirst({
            where: {
              RAW: (table: PgTable) =>
                relationalSql(table, eq(product.id, boundProductId)),
            },
          })
        : null;
      if (!created) throw new Error("Synthetic bound Product missing");
      const keep = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic surviving catalog item" }),
        ctx.actor,
      );
      await mergeProducts(
        ctx.db,
        {
          keepId: keep.id,
          mergeIds: [parseShortcodeFor("product", created.shortcode)],
        },
        ctx.actor,
      );
      const merged = await refusalSnapshot(w);
      // Existing decisions name live catalog codes; a new decision's receipt
      // retains the created identity and follows its durable merge redirect.
      const replayResolution =
        choice === "existing"
          ? {
              ...w.resolution,
              lines: [{ ...w.resolution.lines[0]!, productId: keep.id }],
            }
          : resolution;
      expect((await w.commit(replayResolution)).alreadyApplied).toBe(true);
      expect(await refusalSnapshot(w)).toEqual(merged);
      expect(
        merged.ledger.expenses.filter((row) => row.id !== w.item.id),
      ).toEqual(before.ledger.expenses.filter((row) => row.id !== w.item.id));
      expect(merged.ledger.payments).toEqual(before.ledger.payments);
      expect(merged.ledger.attributions).toEqual(before.ledger.attributions);
      expect(merged.ledger.stock).toEqual(before.ledger.stock);
    },
  );

  it("creates a reviewed new Product from known accepted preparation and replays with conserved ledger evidence", async () => {
    const w = await world(false, true);
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: w.item.id,
        role: "beneficiary",
        ledgerPartyId: w.party.id,
        weight: 1,
      },
      {
        expenseId: w.item.id,
        role: "funder",
        ledgerPartyId: w.party.id,
        weight: 1,
      },
    ]);
    const before = await w.snapshot();
    const productsBefore = await w.db.select().from(product);
    const resolution = {
      kind: "attach_only" as const,
      lines: [
        {
          lineIndex: 0,
          expenseId: parseShortcodeFor("expense", w.item.shortcode),
          productId: null,
          newProduct: { kind: "new" as const },
        },
      ],
    };
    // A preparation that extracted another order time is the same original;
    // one that also disagrees on any other field is not.
    const differing = (path: string, value: string) =>
      w.db.update(importPreparedOrder).set({
        extraction: sql`jsonb_set(${importPreparedOrder.extraction}, ${path}, ${value}::jsonb)`,
      });
    await differing("{candidate,orderedAt}", '"2026-09-03"');
    await differing("{candidate,merchant}", '"Synthetic other retailer"');
    await expect(
      prepareSourceOrderReconciliation(
        ctx.db,
        { sourceOrderId: w.association.id, resolution },
        ctx.actor,
      ),
    ).rejects.toThrow(/preparation is missing, changed or ambiguous/);
    await differing("{candidate,merchant}", '"Synthetic photo retailer"');
    const review = await prepareSourceOrderReconciliation(
      ctx.db,
      { sourceOrderId: w.association.id, resolution },
      ctx.actor,
    );
    expect(review.resolution.lines[0]).toMatchObject({
      newProduct: {
        kind: "new",
        preparedFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    });
    expect(review.spend).toEqual({ before: 65, after: 65, delta: 0 });
    expect(await w.snapshot()).toEqual(before);
    expect(await w.db.select().from(product)).toEqual(productsBefore);
    await w.commit(resolution);
    const created = await w.db.query.product.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(product.name, "Synthetic household item")),
      },
    });
    if (!created) throw new Error("Reviewed accepted Product not created");
    const after = await w.snapshot();
    expect(after.expenses.find((row) => row.id === w.item.id)).toMatchObject({
      id: w.item.id,
      cost: 40,
      productId: created.id,
      productQuantity: 2,
    });
    expect(after.expenses.filter((row) => row.id !== w.item.id)).toEqual(
      before.expenses.filter((row) => row.id !== w.item.id),
    );
    expect(after.attributions).toEqual(before.attributions);
    expect(after.payments).toEqual(before.payments);
    expect(after.stock).toEqual(before.stock);
    expect(after.findings).toEqual(before.findings);
    expect(
      after.observations.find((row) => row.id === before.observations[0]?.id),
    ).toEqual(before.observations[0]);
    const accepted = await w.db.query.importSourceOrder.findFirst();
    expect(accepted?.originalOrder).toEqual(w.association.originalOrder);
    // The unchanged command recognizes its own applied binding: no fork.
    expect((await w.commit(resolution)).alreadyApplied).toBe(true);
    expect(await w.snapshot()).toEqual(after);
    expect(await w.db.select().from(product)).toHaveLength(
      productsBefore.length + 1,
    );
    // A different decision for the bound item never rebinds it blindly.
    await expect(w.commit()).rejects.toThrow(/Product/);
    expect(await w.snapshot()).toEqual(after);
  });

  it("refuses a new Product request for an item already bound to an existing Product", async () => {
    const w = await world();
    await w.commit();
    const bound = await w.snapshot();
    const products = await w.db.select().from(product);
    await expect(w.commit(w.newProductResolution)).rejects.toThrow(
      /selected Product bound/i,
    );
    expect(await w.snapshot()).toEqual(bound);
    expect(await w.db.select().from(product)).toEqual(products);
  });

  // A creation receipt proves the earlier write, not that the current Expense
  // still describes the accepted item or remains free of ledger source claims.
  it.each<string>(["quantity", "ledger claim"])(
    "refuses new Product replay after current item %s changes without writes",
    async (change) => {
      const w = await world();
      await w.commit(w.newProductResolution);
      if (change === "quantity")
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { productQuantity: 3 },
          eq(expense.id, w.item.id),
        );
      if (change === "name")
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { name: "Synthetic different item" },
          eq(expense.id, w.item.id),
        );
      if (change === "economic role")
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { economicRole: "reimbursement" },
          eq(expense.id, w.item.id),
        );
      if (change === "ledger claim")
        await updateExpense(
          ctx.db,
          w.newProductResolution.lines[0]!.expenseId,
          {
            sourceClaims: [
              ledgerSourceClaimInput.parse({
                source: "synthetic-provider",
                providerId: "synthetic-newly-claimed-item",
                normalizedEvidence: {
                  amount: 40,
                  occurredOn: "2026-09-01",
                  description: "Synthetic item claim",
                  context: null,
                  disambiguator: null,
                },
                reconciliation: { decision: "amounts_match" },
              }),
            ],
          },
          ctx.actor,
        );
      const snapshot = async () => ({
        ledger: await w.snapshot(),
        products: await w.db.select().from(product),
        orders: await w.db.select().from(importSourceOrder),
        claims: await w.db.select().from(importSourceClaim),
        ledgerClaims: await w.db.select().from(ledgerSourceClaim),
        bindings: await w.db.select().from(importSourceProduct),
        audits: await w.db.select().from(auditLog),
      });
      const before = await snapshot();
      await expect(w.commit(w.newProductResolution)).rejects.toThrow(
        /exact|bound|claim|preserve/i,
      );
      expect(await snapshot()).toEqual(before);
    },
  );

  it("replays a new Product decision after a catalog Product merge retaining the Expense item identity", async () => {
    const w = await world();
    await w.commit(w.newProductResolution);
    const bound = await w.db.query.expense.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(expense.id, w.item.id)),
      },
    });
    const boundProductId = bound?.productId;
    const created = boundProductId
      ? await w.db.query.product.findFirst({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(table, eq(product.id, boundProductId)),
          },
        })
      : null;
    if (!created) throw new Error("Synthetic created Product missing");
    await mergeProducts(
      ctx.db,
      {
        keepId: w.photographed.id,
        mergeIds: [parseShortcodeFor("product", created.shortcode)],
      },
      ctx.actor,
    );
    const before = await w.snapshot();
    expect((await w.commit(w.newProductResolution)).alreadyApplied).toBe(true);
    expect(await w.snapshot()).toEqual(before);
  });

  // Malformed commands must not become valid just because each repeated
  // binding individually matches an earlier applied decision.
  it.each(["existing Product", "new Product"] as const)(
    "refuses duplicate accepted %s bindings before and after applying without writes",
    async (choice) => {
      const w = await world();
      const resolution =
        choice === "new Product" ? w.newProductResolution : w.resolution;
      const malformed =
        choice === "new Product"
          ? {
              ...w.newProductResolution,
              lines: [
                w.newProductResolution.lines[0]!,
                w.newProductResolution.lines[0]!,
              ],
            }
          : {
              ...w.resolution,
              lines: [w.resolution.lines[0]!, w.resolution.lines[0]!],
            };
      const snapshot = async () => ({
        ledger: await w.snapshot(),
        products: await w.db.select().from(product),
        orders: await w.db.select().from(importSourceOrder),
        claims: await w.db.select().from(importSourceClaim),
        bindings: await w.db.select().from(importSourceProduct),
        audits: await w.db.select().from(auditLog),
      });
      const before = await snapshot();
      await expect(w.commit(malformed)).rejects.toThrow(
        /distinct|binding|unique/i,
      );
      expect(await snapshot()).toEqual(before);
      await w.commit(resolution);
      const applied = await snapshot();
      await expect(w.commit(malformed)).rejects.toThrow(
        /distinct|binding|unique/i,
      );
      expect(await snapshot()).toEqual(applied);
      expect((await w.commit(resolution)).alreadyApplied).toBe(true);
      expect(await snapshot()).toEqual(applied);
    },
  );

  /** Another accepted source on the same Purchase. A null extraction leaves
   * its history unknown, like legacy rows that never retained one. */
  async function addAcceptedSibling(
    w: World,
    key: string,
    checksumDigit: string,
    extraction: AcceptedExtraction | null,
  ) {
    const primary = await w.db.query.importSourceClaim.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            eq(importSourceClaim.id, w.association.sourceClaimId),
          ),
      },
    });
    if (!primary) throw new Error("Synthetic primary source missing");
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: w.party.id,
      messageId: `synthetic-${key}`,
      checksum: checksumDigit.repeat(64),
    });
    const [claim] = await w.db
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: w.party.id,
        kind: "mail_message",
        externalKey: mailSource(mail).externalKey,
        checksum: mail.rawChecksum,
        firstRunId: primary.firstRunId,
        lastRunId: primary.lastRunId,
      })
      .returning();
    if (!claim) throw new Error("Synthetic sibling source missing");
    const [order] = await w.db
      .insert(importSourceOrder)
      .values({
        sourceClaimId: claim.id,
        orderKey: `synthetic-mail/order/${key}`,
        purchaseId: w.association.purchaseId,
        checksum: mail.rawChecksum,
        outputFingerprint: w.association.outputFingerprint,
        originalOrder: extraction
          ? { checksum: mail.rawChecksum, extraction }
          : null,
        acceptedObservationId: null,
      })
      .returning();
    if (!order || !isLiveSourceOrder(order))
      throw new Error("Synthetic sibling accepted order missing");
    return { claim, order, mail };
  }
  type AcceptedExtraction = NonNullable<
    World["association"]["originalOrder"]
  >["extraction"];
  const lifecycle = (
    w: World,
    candidate: Partial<NonNullable<AcceptedExtraction["candidate"]>>,
  ): AcceptedExtraction => {
    const original = w.association.originalOrder?.extraction.candidate;
    if (!original) throw new Error("Synthetic original missing");
    return {
      status: "ready",
      candidate: {
        ...original,
        printedGrandTotal: null,
        payments: [],
        allShipmentsDelivered: false,
        ...candidate,
      },
    };
  };

  // A later accepted repair stores its binding in the current observation;
  // unbinding the Expense does not erase that competing source ownership.
  it("refuses new Product repair beside a sibling current-observation-only binding without writes", async () => {
    const w = await world();
    const sibling = await addAcceptedSibling(
      w,
      "later-binding",
      "c",
      lifecycle(w, {}),
    );
    const original = await withTransaction(ctx.db, (tx) =>
      recordSourceOrderObservation(
        tx,
        {
          sourceClaimId: sibling.claim.id,
          orderKey: sibling.order.orderKey,
          purchaseId: sibling.order.purchaseId,
        },
        {
          runId: null,
          vendorId: w.vendor.id,
          source: mailSource(sibling.mail),
          extraction: lifecycle(w, {}),
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ),
    );
    await w.db
      .update(importSourceOrder)
      .set({ acceptedObservationId: original.id })
      .where(eq(importSourceOrder.id, sibling.order.id));
    await commitAcceptedSourceOrderReconciliation(
      ctx.db,
      { sourceOrderId: sibling.order.id, resolution: w.resolution },
      ctx.actor,
    );
    expect(
      (await w.db.select().from(importSourceProduct)).filter(
        (row) => row.productId !== null,
      ),
    ).toEqual([]);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { productId: null, productQuantity: null },
      eq(expense.id, w.item.id),
    );
    const snapshot = async () => ({
      ledger: await w.snapshot(),
      products: await w.db.select().from(product),
      orders: await w.db.select().from(importSourceOrder),
      claims: await w.db.select().from(importSourceClaim),
      bindings: await w.db.select().from(importSourceProduct),
      audits: await w.db.select().from(auditLog),
    });
    const before = await snapshot();
    await expect(w.commit(w.newProductResolution)).rejects.toThrow(
      /competing accepted source bindings: 1/i,
    );
    expect(await snapshot()).toEqual(before);
  });

  // Legacy lifecycle and cash-back Emails on the same Purchase corroborate or
  // stay unknown; neither is a competing claim on the exact unbound item.
  it("creates an exact new Product beside legacy lifecycle and unknown sources, preserving them and all money, then replays", async () => {
    const w = await world();
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic settlement account",
      ledgerPartyId: w.party.id,
      identity: { kind: "credit_card", network: "visa" },
    });
    const transaction = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "pending",
      amount: moneyToMinor(40),
      transactionDate: "2026-09-02",
      merchant: "Synthetic retailer",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: transaction.id,
      purchaseId: w.association.purchaseId,
      amountMinor: moneyToMinor(40),
    });
    const shipped = await addAcceptedSibling(
      w,
      "partial-shipment",
      "c",
      lifecycle(w, {
        sourceEvent: "shipped",
        lines: [
          {
            title: "Synthetic household item",
            amount: 20,
            quantity: 1,
            lineKind: "principal",
          },
        ],
      }),
    );
    const cashback = await addAcceptedSibling(
      w,
      "cash-back",
      "d",
      lifecycle(w, {
        sourceEvent: "refunded",
        lines: [],
        payments: [{ amount: -2, chargedAt: "2026-09-03T18:00:00Z" }],
      }),
    );
    const unknown = await addAcceptedSibling(w, "unknown-history", "e", null);
    await w.db.insert(purchasePaymentEvidence).values({
      purchaseId: w.association.purchaseId,
      sourceClaimId: cashback.claim.id,
      evidenceIndex: 0,
      amountMinor: -200n,
      chargedAt: new Date("2026-09-03T18:00:00Z"),
    });
    const siblings = async () => ({
      allocations: await w.db.select().from(financialTransactionAllocation),
      orders: await w.db
        .select()
        .from(importSourceOrder)
        .where(
          inArray(importSourceOrder.id, [
            shipped.order.id,
            cashback.order.id,
            unknown.order.id,
          ]),
        ),
      claims: await w.db
        .select()
        .from(importSourceClaim)
        .where(
          inArray(importSourceClaim.id, [
            shipped.claim.id,
            cashback.claim.id,
            unknown.claim.id,
          ]),
        ),
      bindings: await w.db.select().from(importSourceProduct),
      emails: await w.db.select().from(emailTable),
    });
    // An optional preview, then unrelated Email metadata changes. A pending
    // charge has no posted date, and the preview reports that as missing.
    expect((await w.prepare()).allocations).toEqual([
      { transactionId: transaction.shortcode, amount: 40, postedDate: null },
    ]);
    await w.db
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.orderMailId, shipped.mail.id));
    const before = await w.snapshot();
    const siblingsBefore = await siblings();
    const productsBefore = await w.db.select().from(product);
    const result = await w.commit(w.newProductResolution);
    expect(result.alreadyApplied).toBe(false);
    const created = await w.db.query.product.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(product.name, "Synthetic household item")),
      },
    });
    if (!created) throw new Error("Exact new Product not created");
    const after = await w.snapshot();
    expect(after.expenses.find((row) => row.id === w.item.id)).toMatchObject({
      cost: 40,
      productId: created.id,
      productQuantity: 2,
    });
    expect(after.expenses.filter((row) => row.id !== w.item.id)).toEqual(
      before.expenses.filter((row) => row.id !== w.item.id),
    );
    expect(after.attributions).toEqual(before.attributions);
    expect(after.payments).toEqual(before.payments);
    expect(after.stock).toEqual(before.stock);
    expect(after.findings).toEqual(before.findings);
    expect(await siblings()).toEqual(siblingsBefore);
    expect((await w.commit(w.newProductResolution)).alreadyApplied).toBe(true);
    expect(await w.snapshot()).toEqual(after);
    expect(await siblings()).toEqual(siblingsBefore);
    expect(await w.db.select().from(product)).toHaveLength(
      productsBefore.length + 1,
    );
  });

  // Root Email metadata may move after acceptance; a Product-only binding
  // neither depends on nor rewrites it.
  it("binds after unrelated source metadata changes without rewriting source identity", async () => {
    const w = await world();
    await w.prepare();
    await w.db
      .update(importSourceClaim)
      .set({ checksum: "f".repeat(64), updatedAt: new Date() })
      .where(eq(importSourceClaim.id, w.association.sourceClaimId));
    const claims = await w.db.select().from(importSourceClaim);
    const before = await w.snapshot();
    expect((await w.commit()).alreadyApplied).toBe(false);
    expect((await w.snapshot()).expenses[0]).toMatchObject({
      id: w.item.id,
      productId: w.photographed.entityId,
    });
    expect((await w.snapshot()).payments).toEqual(before.payments);
    expect(await w.db.select().from(importSourceClaim)).toEqual(claims);
  });

  // A combined refusal hid whether exact item matching or another accepted
  // source blocked a repair. A blanket count of other sources also refused
  // corroborating lifecycle mail; only an actual competing binding or a
  // contradicting known extraction blocks, and each names its cause.
  it.each([
    {
      cause: "item mismatch",
      refusal: /exact current item Expense.*title matches: false/i,
    },
    {
      cause: "competing Product binding",
      refusal: /competing accepted source bindings: 1/i,
    },
    {
      cause: "unknown-history Product binding",
      refusal: /competing accepted source bindings: 1/i,
    },
    {
      cause: "contradicting order identity",
      refusal: /contradicting accepted sources: 1/i,
    },
    {
      cause: "contradicting item quantity",
      refusal: /contradicting accepted sources: 1/i,
    },
    {
      cause: "contradicting zero item price",
      refusal: /contradicting accepted sources: 1/i,
    },
  ] as const)(
    "explains accepted new Product repair refusal for $cause without writes",
    async ({ cause, refusal }) => {
      const w = await world();
      const sameItem = {
        title: "Synthetic household item",
        amount: 40,
        quantity: 2,
        lineKind: "principal" as const,
      };
      if (cause === "item mismatch")
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { name: "Synthetic changed item" },
          eq(expense.id, w.item.id),
        );
      if (
        cause === "competing Product binding" ||
        cause === "unknown-history Product binding"
      ) {
        const other = await addAcceptedSibling(
          w,
          "competing-binding",
          "c",
          cause === "unknown-history Product binding"
            ? null
            : lifecycle(w, { lines: [sameItem] }),
        );
        await w.db.insert(importSourceProduct).values({
          sourceOrderId: other.order.id,
          lineIndex: 0,
          productId: w.photographed.entityId,
        });
      }
      if (cause === "contradicting order identity")
        await addAcceptedSibling(
          w,
          "other-order",
          "c",
          lifecycle(w, { orderId: "SYNTHETIC-OTHER-ORDER", lines: [] }),
        );
      if (cause === "contradicting item quantity")
        await addAcceptedSibling(
          w,
          "more-items",
          "c",
          lifecycle(w, { lines: [{ ...sameItem, amount: 60, quantity: 3 }] }),
        );
      if (cause === "contradicting zero item price")
        await addAcceptedSibling(
          w,
          "zero-price-item",
          "c",
          lifecycle(w, { lines: [{ ...sameItem, amount: 0 }] }),
        );
      const snapshot = async () => ({
        ledger: await w.snapshot(),
        products: await w.db.select().from(product),
        orders: await w.db.select().from(importSourceOrder),
        claims: await w.db.select().from(importSourceClaim),
        bindings: await w.db.select().from(importSourceProduct),
        audits: await w.db.select().from(auditLog),
      });
      const before = await snapshot();
      await expect(
        prepareSourceOrderReconciliation(
          ctx.db,
          {
            sourceOrderId: w.association.id,
            resolution: w.newProductResolution,
          },
          ctx.actor,
        ),
      ).rejects.toThrow(refusal);
      await expect(w.commit(w.newProductResolution)).rejects.toThrow(refusal);
      expect(await snapshot()).toEqual(before);
    },
  );

  it.each(["exact Product appears", "unknown preparation"] as const)(
    "refuses accepted new Product repair after %s without partial Products or binding writes",
    async (change) => {
      const w = await world();
      // An earlier preview is inspection only; commit re-reads current state.
      await prepareSourceOrderReconciliation(
        ctx.db,
        { sourceOrderId: w.association.id, resolution: w.newProductResolution },
        ctx.actor,
      );
      if (change === "unknown preparation")
        await w.db.delete(importPreparedLine);
      if (change === "exact Product appears")
        await createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name: "Synthetic household item" }),
          ctx.actor,
        );
      const before = await w.snapshot();
      const products = await w.db.select().from(product);
      await expect(w.commit(w.newProductResolution)).rejects.toThrow(
        /changed|prepar|exact|match|identity/i,
      );
      expect(await w.snapshot()).toEqual(before);
      expect(await w.db.select().from(product)).toEqual(products);
    },
  );

  it.each<string>(["cosmetic"])(
    "returns explicit review for %s accepted-source replay with new Product choices",
    async (revision) => {
      const w = await world();
      const claim = await w.db.query.importSourceClaim.findFirst();
      const original = w.association.originalOrder;
      if (!claim || !original?.extraction.candidate)
        throw new Error("Synthetic original missing");
      const before = await w.snapshot();
      const result = await memberImport(ctx.db, ctx.actor, {
        key: `new-product-replay-${revision}`,
        orders: [
          {
            stableOrderId: `new-product-replay-${revision}`,
            vendorId: w.vendor.shortcode,
            source: {
              kind: "receipt_photo",
              externalKey: claim.externalKey,
              checksum:
                revision === "exact" ? w.association.checksum : "b".repeat(64),
            },
            extraction:
              revision === "exact"
                ? original.extraction
                : {
                    ...original.extraction,
                    candidate: {
                      ...original.extraction.candidate,
                      merchant: "Synthetic refreshed source label",
                    },
                  },
            resolutions: [{ kind: "new" }],
          },
        ],
      });
      expect(result.committed.items[0]).toMatchObject({
        outcome: "conflict",
        findingCount: 1,
      });
      expect(
        (await w.db.query.importSourceOrder.findFirst())?.originalOrder,
      ).toEqual(original);
      const after = await w.snapshot();
      expect(after.expenses).toEqual(before.expenses);
      expect(after.attributions).toEqual(before.attributions);
      expect(after.payments).toEqual(before.payments);
      expect(after.stock).toEqual(before.stock);
    },
  );

  // Without a caller token, commit itself refuses the current invalid item.
  it.each(["cost", "quantity", "different Product", "ownership"] as const)(
    "refuses a current %s mismatch after a preview before any association",
    async (change) => {
      const w = await world(change === "quantity");
      await w.prepare();
      if (change === "cost")
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { cost: 4100n },
          eq(expense.id, w.item.id),
        );
      if (change === "quantity")
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { productQuantity: 3 },
          eq(expense.id, w.item.id),
        );
      if (change === "different Product") {
        const other = await createProductFixture(
          ctx.db,
          makeProductInput({ name: "Synthetic other bound item" }),
          ctx.actor,
        );
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { productId: other.entityId, productQuantity: 2 },
          eq(expense.id, w.item.id),
        );
      }
      if (change === "ownership") {
        const other = await insertWithShortcode(ctx.db, "ledgerParty", {
          name: "Synthetic other owner",
          kind: "guest",
        });
        await w.db
          .update(importSourceClaim)
          .set({ ledgerPartyId: other.id })
          .where(eq(importSourceClaim.id, w.association.sourceClaimId));
      }
      const before = await w.snapshot();
      await expect(w.commit()).rejects.toThrow(
        /preserve|owner|member|not found/i,
      );
      expect(await w.snapshot()).toEqual(before);
    },
  );

  it("refuses an existing quantity disagreement instead of stamping an association", async () => {
    const w = await world(true);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { productQuantity: 3 },
      eq(expense.id, w.item.id),
    );
    await expect(w.prepare()).rejects.toThrow(/quantity|preserve/i);
    expect((await w.snapshot()).expenses[0]?.productId).toBe(
      w.photographed.entityId,
    );
  });

  // The deployment transform preserves the real ledger and stock, skips
  // unverifiable originals and converges without changing accepted snapshots.
  it("deployment transform promotes only verifiable originals without changing money or stock and repeats with zero promotions", async () => {
    const { vendor: seller } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: { name: "Synthetic historical workshop" },
    });
    await memberImport(ctx.db, ctx.actor, {
      key: "synthetic-historical-transform",
      orders: ["known", "unknown"].map((key) => ({
        stableOrderId: key,
        vendorId: seller.shortcode,
        source: {
          kind: "vendor_export",
          externalKey: `synthetic:historical:${key}`,
          checksum: (key === "known" ? "a" : "b").repeat(64),
        },
        extraction: {
          status: "ready",
          candidate: {
            orderId: `SYNTHETIC-${key}`,
            orderedAt: "2026-09-01T18:00:00Z",
            merchant: seller.name,
            currency: "USD",
            printedGrandTotal: 40,
            lines: [
              {
                title: "Workshop admission",
                amount: 40,
                lineKind: "principal",
              },
            ],
            payments: [{ amount: 40, chargedAt: "2026-09-01T18:00:00Z" }],
            allShipmentsDelivered: false,
          },
        },
      })),
    });
    const database = getDb(ctx.db);
    // The transform consumes retained predecessor associations, while current
    // imports publish observations. Seed that stored predecessor explicitly.
    const originals = await database.select().from(acceptedOrders);
    for (const original of originals) {
      if (!original.ledgerPartyId || !original.purchaseId || !original.runId)
        throw new Error("Synthetic predecessor source ownership is missing");
      const [claim] = await database
        .insert(importSourceClaim)
        .values({
          ledgerPartyId: original.ledgerPartyId,
          kind: original.sourceKind,
          externalKey: original.sourceExternalKey,
          checksum: original.checksum,
          firstRunId: original.runId,
          lastRunId: original.runId,
        })
        .returning();
      if (!claim)
        throw new Error("Synthetic predecessor source claim is missing");
      const observation = await withTransaction(ctx.db, (tx) =>
        recordSourceOrderObservation(
          tx,
          {
            sourceClaimId: claim.id,
            purchaseId: original.purchaseId,
            orderKey: original.orderKey,
          },
          {
            runId: original.runId,
            vendorId: original.vendorId,
            source: {
              kind: importSourceKind.parse(original.sourceKind),
              externalKey: original.sourceExternalKey,
              checksum: original.checksum,
            },
            extraction: original.extraction,
            primaryDocumentImageId: original.primaryDocumentImageId,
            screenshotImageId: original.screenshotImageId,
          },
        ),
      );
      await database.insert(importSourceOrder).values({
        sourceClaimId: claim.id,
        orderKey: original.orderKey,
        purchaseId: original.purchaseId,
        checksum: original.checksum,
        outputFingerprint: "2".repeat(64),
        acceptedObservationId: observation.id,
        originalOrder: {
          checksum: original.checksum,
          extraction: original.extraction,
        },
      });
    }
    const orders = await database.select().from(importSourceOrder);
    const known = orders.find((row) => row.checksum === "a".repeat(64));
    const unknown = orders.find((row) => row.checksum === "b".repeat(64));
    if (!known || !unknown)
      throw new Error("Synthetic accepted orders unavailable");
    await database
      .update(importSourceOrder)
      .set({ acceptedObservationId: null })
      .where(eq(importSourceOrder.id, known.id));
    await database
      .update(importSourceOrder)
      .set({ acceptedObservationId: null, originalOrder: null })
      .where(eq(importSourceOrder.id, unknown.id));
    const sku = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic retained stock" }),
      ctx.actor,
    );
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic shelf", type: "shelf" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: sku.id,
        locationId: shelf.id,
        amount: { value: 3, unit: "each" },
      },
      ctx.actor,
    );
    const stock = await database.select().from(inventoryEntry);
    expect(await promoteHistoricalAcceptedOrders(ctx.db)).toMatchObject({
      scanned: 2,
      promoted: 1,
      alreadyKnown: 0,
      unknown: 1,
      refused: 0,
      financialUnchanged: true,
    });
    const [accepted] = await database
      .select()
      .from(importSourceOrder)
      .where(eq(importSourceOrder.id, known.id));
    expect(accepted).toMatchObject({
      originalOrder: known.originalOrder,
      checksum: known.checksum,
      outputFingerprint: known.outputFingerprint,
      acceptedObservationId: known.acceptedObservationId,
    });
    expect(await database.select().from(inventoryEntry)).toEqual(stock);
    expect(await promoteHistoricalAcceptedOrders(ctx.db)).toMatchObject({
      scanned: 2,
      promoted: 0,
      alreadyKnown: 1,
      unknown: 1,
      financialUnchanged: true,
    });
  });
});
