import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { asc, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { deleteExpenses } from "~/domains/expense/server/repo/crud";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mergeProducts } from "~/domains/product/server/repo/merge";
import {
  memberImport,
  memberImportWorld,
  type MemberImportOrder,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { reviewImportEvidence } from "~/domains/purchase-import/server/repo/findings";
import { prepareSourceOrderReconciliation } from "~/domains/purchase-import/server/repo/reconciliation";
import {
  promoteHistoricalAcceptedObservation,
  recordSourceOrderObservation,
  reconciliationFingerprint,
} from "~/domains/purchase-import/server/repo/reconciliation-observations";
import { acceptedOrderLinesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { recordRetainedImportAcceptance } from "~/domains/purchase-money/server/repo/source-claim-family";
import {
  deletePurchases,
  mergePurchases,
} from "~/domains/purchase/server/repo/purchase";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  expense,
  importSourceClaim,
  importSourceOrder,
  importSourceProduct,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { seedRunFinding } from "~/server/testing/run-finding.fixtures";

import { readImportParity } from "./import-storage-parity";

// Retiring ImportSourceOrder and ImportSourceProduct deletes evidence unless
// every fact in them can be rebuilt. The audit must pass on histories that can
// be and name the exact fact on those that cannot. Money and evidence are lost
// if it passes wrongly.
describe("import storage parity", { timeout: 30_000 }, () => {
  const ctx = withTestDb();

  async function world() {
    const db = getDb(ctx.db);
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const product = async (name: string) =>
      createProductFixture(ctx.db, makeProductInput({ name }), ctx.actor);
    const item = await product("Synthetic shelf bracket");
    const order = (
      input: { checksum?: string; amount?: number; orderId?: string } = {},
    ): MemberImportOrder => {
      const { checksum = "a", amount = 40, orderId = "SYNTHETIC-1" } = input;
      return {
        stableOrderId: orderId.toLowerCase(),
        vendorId: vendor.shortcode,
        source: {
          kind: "vendor_export",
          externalKey: `synthetic:${orderId}`,
          checksum: checksum.repeat(64),
        },
        resolutions: [{ kind: "existing", productId: item.id }, undefined],
        extraction: {
          status: "ready",
          candidate: {
            orderId,
            orderedAt: "2026-09-01T12:00:00Z",
            merchant: "Synthetic service merchant",
            currency: "USD",
            printedGrandTotal: amount + 5,
            lines: [
              {
                title: "Synthetic shelf bracket",
                amount,
                quantity: 1,
                lineKind: "principal",
              },
              { title: "Shipping", amount: 5, lineKind: "shipping" },
            ],
            payments: [],
            allShipmentsDelivered: false,
          },
        },
      };
    };
    const submit = (key: string, input?: Parameters<typeof order>[0]) =>
      memberImport(ctx.db, ctx.actor, { key, orders: [order(input)] });

    /** The rows an earlier release left beside what today's import writes. */
    async function retain(orderId = "SYNTHETIC-1") {
      const [observation] = await db
        .select()
        .from(sourceOrderObservation)
        .where(
          eq(sourceOrderObservation.sourceExternalKey, `synthetic:${orderId}`),
        );
      const [target] = await db
        .select()
        .from(purchase)
        .where(eq(purchase.orderId, orderId));
      if (!observation?.ledgerPartyId || !observation.runId || !target)
        throw new Error("Synthetic import missing");
      const [claim] = await db
        .insert(importSourceClaim)
        .values({
          ledgerPartyId: observation.ledgerPartyId,
          kind: observation.sourceKind,
          externalKey: observation.sourceExternalKey,
          checksum: observation.checksum,
          firstRunId: observation.runId,
          lastRunId: observation.runId,
        })
        .returning();
      await db
        .update(sourceOrderObservation)
        .set({ sourceClaimId: claim!.id, purchaseId: target.id })
        .where(eq(sourceOrderObservation.id, observation.id));
      const reviewedFingerprint = "1".repeat(64);
      await seedRunFinding(ctx.db, {
        runId: observation.runId,
        ledgerPartyId: observation.ledgerPartyId,
        entityKind: "purchase",
        entityId: target.id,
        kind: "source_financial_changed",
        summary: "Synthetic applied review",
        evidenceFingerprint: await reconciliationFingerprint(orderId),
        status: "applied",
        proposedFix: { observationId: observation.id, reviewedFingerprint },
      });
      const [association] = await db
        .insert(importSourceOrder)
        .values({
          sourceClaimId: claim!.id,
          orderKey: observation.orderKey,
          purchaseId: target.id,
          checksum: observation.checksum,
          outputFingerprint: await reconciliationFingerprint({
            observation: observation.id,
            reviewedFingerprint,
          }),
          originalOrder: {
            checksum: observation.checksum,
            extraction: observation.extraction,
          },
          acceptedObservationId: observation.id,
          createdAt: observation.createdAt,
        })
        .returning();
      await db.execute(sql`
        INSERT INTO "ImportSourceProduct" ("sourceOrderId", "lineIndex", "productId", "expenseId")
        SELECT ${association!.id}::uuid, "lineIndex", "productId", "expenseId"
        FROM ${acceptedOrderLinesSql} WHERE "sourceOrderId" = ${observation.id}::uuid`);
      return { observation, target, claim: claim!, association: association! };
    }
    /** What would be left to rebuild from. */
    const evidence = async () => ({
      observations: await db
        .select()
        .from(sourceOrderObservation)
        .orderBy(asc(sourceOrderObservation.id)),
      decisions: await db.select().from(decision).orderBy(asc(decision.id)),
    });
    const stored = async () => ({
      orders: await db
        .select()
        .from(importSourceOrder)
        .orderBy(asc(importSourceOrder.id)),
      lines: await db
        .select()
        .from(importSourceProduct)
        .orderBy(
          asc(importSourceProduct.sourceOrderId),
          asc(importSourceProduct.lineIndex),
        ),
      expenses: await db.select().from(expense).orderBy(asc(expense.id)),
    });
    const gaps = async () => (await readImportParity(db)).map((row) => row.gap);
    return {
      db,
      party,
      vendor,
      product,
      item,
      submit,
      retain,
      evidence,
      stored,
      gaps,
    };
  }
  type World = Awaited<ReturnType<typeof world>>;

  it("rebuilds a complete history through replay and both merges, and writes nothing", async () => {
    const w = await world();
    await w.submit("first");
    await w.submit("other", { orderId: "SYNTHETIC-2" });
    await w.retain();
    const before = { ...(await w.stored()), ...(await w.evidence()) };
    expect(before.lines).toHaveLength(2);
    expect(before.lines.every((line) => line.expenseId !== null)).toBe(true);
    expect(await w.gaps()).toEqual([]);
    expect({ ...(await w.stored()), ...(await w.evidence()) }).toEqual(before);

    await w.submit("replay");
    expect((await w.stored()).orders).toEqual(before.orders);
    expect(await w.gaps()).toEqual([]);

    const keeper = await w.product("Synthetic shelf bracket, boxed");
    await mergeProducts(
      ctx.db,
      { keepId: keeper.id, mergeIds: [w.item.id] },
      ctx.actor,
    );
    expect((await w.stored()).lines[0]!.productId).toBe(keeper.entityId);
    expect(await w.gaps()).toEqual([]);

    // Only a Purchase without its own order number can absorb this one.
    const [target] = await w.db
      .update(purchase)
      .set({ orderId: null })
      .where(eq(purchase.orderId, "SYNTHETIC-2"))
      .returning();
    const [source] = await w.db
      .select()
      .from(purchase)
      .where(eq(purchase.orderId, "SYNTHETIC-1"));
    await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", target!.shortcode),
        mergeIds: [parseShortcodeFor("purchase", source!.shortcode)],
      },
      ctx.actor,
    );
    expect((await w.stored()).orders[0]!.purchaseId).toBe(target!.id);
    expect(await w.gaps()).toEqual([]);
  });

  it("blocks removal of a referenced order, an ambiguous identity or a different purchase binding", async () => {
    const w = await world();
    await w.submit("first");
    await w.submit("other", { orderId: "SYNTHETIC-2" });
    const { association, observation, target } = await w.retain();
    const other = await w.retain("SYNTHETIC-2");
    expect(await w.gaps()).toEqual([]);

    await seedRunFinding(ctx.db, {
      runId: observation.runId!,
      ledgerPartyId: observation.ledgerPartyId!,
      entityKind: "purchase",
      entityId: target.id,
      kind: "source_financial_changed",
      summary: "Synthetic retained preparation",
      evidenceFingerprint: await reconciliationFingerprint("retained"),
      status: "applied",
      proposedFix: { retainedPreparation: { sourceOrderId: association.id } },
    });
    expect(await w.gaps()).toEqual(["referenced_id"]);

    await w.db
      .update(importSourceOrder)
      .set({ purchaseId: other.target.id })
      .where(eq(importSourceOrder.id, association.id));
    expect(await readImportParity(w.db)).toContainEqual({
      sourceOrderId: association.id,
      gap: "purchase_binding",
      lineIndex: null,
      stored: other.target.id,
      rebuilt: target.id,
    });

    const [duplicate] = await w.db
      .insert(importSourceOrder)
      .values({
        sourceClaimId: association.sourceClaimId,
        orderKey: association.orderKey,
        purchaseId: null,
        checksum: association.checksum,
        outputFingerprint: association.outputFingerprint,
      })
      .returning();
    const repeated = (await readImportParity(w.db))
      .filter(({ gap }) => gap === "repeated_order")
      .map(({ sourceOrderId }) => sourceOrderId);
    expect(repeated.sort()).toEqual([association.id, duplicate!.id].sort());
  });

  it.each([
    [
      "the payload was never known",
      { originalOrder: null, acceptedObservationId: null },
      ["unobserved_order", "missing_line"],
      ["unobserved_order", "missing_line"],
    ],
    [
      "the payload is only here",
      { acceptedObservationId: null },
      ["unobserved_order", "missing_line"],
      // Promotion saves the payload, but dates it now and leaves its lines
      // without the Expense they were accepted as.
      ["accepted_at", "bound_total", "line_expense"],
    ],
  ] as const)(
    "blocks on an order with no observation when %s",
    async (_name, change, before, afterPromotion) => {
      const w = await world();
      await w.submit("first");
      const { association, observation } = await w.retain();
      await w.db
        .update(importSourceOrder)
        .set(change)
        .where(eq(importSourceOrder.id, association.id));
      await w.db
        .delete(sourceOrderObservation)
        .where(eq(sourceOrderObservation.id, observation.id));
      expect(await w.gaps()).toEqual(expect.arrayContaining([...before]));
      // The existing promotion can only save the row that kept its payload.
      await withTransaction(ctx.db, (tx) =>
        promoteHistoricalAcceptedObservation(tx, association.id),
      );
      expect(await w.gaps()).toEqual(
        expect.arrayContaining([...afterPromotion]),
      );
    },
  );

  it("cannot rebuild an unknown first payload without inventing it", async () => {
    const w = await world();
    await w.submit("first");
    const { association } = await w.retain();
    const known = await w.evidence();
    await w.db
      .update(importSourceOrder)
      .set({ originalOrder: null })
      .where(eq(importSourceOrder.id, association.id));
    expect(await w.evidence()).toEqual(known);
    expect(await w.gaps()).toEqual(["first_payload"]);
  });

  it("cannot use another order's reviewed fingerprint", async () => {
    const w = await world();
    await w.submit("first");
    await w.submit("other", { orderId: "SYNTHETIC-2" });
    const { association } = await w.retain();
    const other = await w.retain("SYNTHETIC-2");
    expect(await w.gaps()).toEqual([]);

    await w.db
      .update(importSourceOrder)
      .set({ outputFingerprint: other.association.outputFingerprint })
      .where(eq(importSourceOrder.id, association.id));
    expect(await readImportParity(w.db)).toMatchObject([
      { sourceOrderId: association.id, gap: "output_fingerprint" },
    ]);
  });

  it.each(["open", "dismissed"] as const)(
    "cannot use a reviewed fingerprint from a review with status %s",
    async (status) => {
      const w = await world();
      await w.submit("first");
      const { association, observation, target } = await w.retain();
      const reviewedFingerprint = "2".repeat(64);
      await seedRunFinding(ctx.db, {
        runId: observation.runId!,
        ledgerPartyId: observation.ledgerPartyId!,
        entityKind: "purchase",
        entityId: target.id,
        kind: "source_financial_changed",
        summary: "Synthetic unaccepted review of an accepted observation",
        evidenceFingerprint: await reconciliationFingerprint(status),
        status,
        proposedFix: { observationId: observation.id, reviewedFingerprint },
      });
      expect(await w.gaps()).toEqual([]);

      await w.db
        .update(importSourceOrder)
        .set({
          outputFingerprint: await reconciliationFingerprint({
            observation: observation.id,
            reviewedFingerprint,
          }),
        })
        .where(eq(importSourceOrder.id, association.id));
      expect(await w.gaps()).toEqual(["output_fingerprint"]);
    },
  );

  it.each(["open", "dismissed"] as const)(
    "cannot use a purchase binding from a review with status %s",
    async (status) => {
      const w = await world();
      await w.submit("first");
      await w.submit("other", { orderId: "SYNTHETIC-2" });
      const { association, claim, observation, target } = await w.retain();
      const other = await w.retain("SYNTHETIC-2");
      const pending = await laterCapture(
        w,
        claim.id,
        observation,
        other.target.id,
      );
      await seedRunFinding(ctx.db, {
        runId: observation.runId!,
        ledgerPartyId: observation.ledgerPartyId!,
        entityKind: "purchase",
        entityId: other.target.id,
        kind: "source_financial_changed",
        summary: "Synthetic unaccepted purchase binding",
        evidenceFingerprint: await reconciliationFingerprint(pending.id),
        status,
        proposedFix: { observationId: pending.id },
      });
      expect(await w.gaps()).toEqual([]);

      await w.db
        .update(importSourceOrder)
        .set({ purchaseId: other.target.id })
        .where(eq(importSourceOrder.id, association.id));
      expect(await readImportParity(w.db)).toEqual([
        {
          sourceOrderId: association.id,
          gap: "purchase_binding",
          lineIndex: null,
          stored: other.target.id,
          rebuilt: target.id,
        },
      ]);
    },
  );

  it.each([
    ["accepted", 40, "updated", "b"],
    ["held for review", 50, "conflict", "a"],
  ] as const)(
    "rebuilds a changed source that is %s, then replayed both ways",
    async (_name, amount, outcome, accepted) => {
      const w = await world();
      await w.submit("first");
      await w.retain();
      const changed = { checksum: "b", amount };
      const { committed } = await w.submit("changed", changed);
      expect(committed.items).toMatchObject([{ outcome }]);
      await w.submit("replay-first");
      await w.submit("replay-changed", changed);
      const { orders } = await w.stored();
      expect(orders).toMatchObject([
        {
          checksum: accepted.repeat(64),
          originalOrder: { checksum: "a".repeat(64) },
        },
      ]);
      expect(await w.gaps()).toEqual([]);
    },
  );

  // Import replays never do this today, so it bounds the writer, not known data.
  it("leaves no trace when the acceptance writer selects an earlier capture again", async () => {
    const w = await world();
    await w.submit("first");
    const { association, claim, observation, target } = await w.retain();
    const accept = (id: string, checksum: string) =>
      withTransaction(ctx.db, (tx) =>
        recordRetainedImportAcceptance(tx, {
          ledgerPartyId: claim.ledgerPartyId,
          kind: claim.kind,
          externalKey: claim.externalKey,
          checksum,
          orderKey: association.orderKey,
          vendorId: observation.vendorId,
          purchaseId: target.id,
          observationId: id,
          runId: null,
        }),
      );
    const second = await laterCapture(w, claim.id, observation, target.id);
    await accept(second.id, second.checksum);
    const newer = { evidence: await w.evidence(), stored: await w.stored() };
    await accept(observation.id, observation.checksum);
    const older = { evidence: await w.evidence(), stored: await w.stored() };
    // One body of evidence, two different accepted captures.
    expect(older.evidence).toEqual(newer.evidence);
    expect(older.stored.orders[0]!.acceptedObservationId).not.toBe(
      newer.stored.orders[0]!.acceptedObservationId,
    );
    expect(older.stored.orders[0]!.checksum).not.toBe(
      newer.stored.orders[0]!.checksum,
    );
  });

  it("rebuilds a detached line as if it still named its Expense", async () => {
    const w = await world();
    await w.submit("first");
    const { claim, observation, target, association } = await w.retain();
    const proposal = await laterCapture(w, claim.id, observation, target.id);
    const finding = await seedRunFinding(ctx.db, {
      runId: observation.runId,
      ledgerPartyId: claim.ledgerPartyId,
      entityKind: "purchase",
      entityId: target.id,
      kind: "source_financial_changed",
      summary: "Synthetic reviewed correction",
      evidenceFingerprint: "4".repeat(64),
      proposedFix: {
        kind: "reconcile_source_order",
        purchaseId: target.id,
        source: {
          kind: proposal.sourceKind,
          externalKey: proposal.sourceExternalKey,
          checksum: proposal.checksum,
        },
        orderKey: proposal.orderKey,
        acceptedChecksum: observation.checksum,
        proposedExtraction: proposal.extraction,
        reviewedFingerprint: "0".repeat(64),
        observationId: proposal.id,
      },
    });
    const before = await w.stored();
    const lines = before.lines.map((line) => ({
      lineIndex: line.lineIndex,
      expenseId: parseShortcodeFor(
        "expense",
        before.expenses.find((row) => row.id === line.expenseId)!.shortcode,
      ),
      productId: line.productId ? w.item.id : null,
    }));
    const preview = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: lines.map((line) => line.expenseId),
          lines,
          attributionTargets: [
            { role: "beneficiary", partyId: null, amount: 55 },
            { role: "funder", partyId: null, amount: 55 },
          ],
        },
      },
      ctx.actor,
    );
    await reviewImportEvidence(
      ctx.db,
      {
        id: finding.id,
        action: "apply",
        reviewedFingerprint: preview.reviewedFingerprint,
      },
      ctx.actor,
    );
    const after = await w.stored();
    expect(after.orders[0]).toMatchObject({
      id: association.id,
      acceptedObservationId: proposal.id,
      originalOrder: association.originalOrder,
    });
    // The corrected line no longer matches the first payload's line.
    expect(after.lines.map((line) => line.expenseId === null)).toEqual([
      true,
      false,
    ]);
    const findings = await readImportParity(w.db);
    expect(findings.map((row) => row.gap)).toEqual([
      "bound_total",
      "detached_line",
    ]);
    expect(findings[1]).toMatchObject({
      sourceOrderId: association.id,
      lineIndex: 0,
      stored: null,
      rebuilt: before.lines[0]!.expenseId,
    });
  });

  it("keeps a deleted Purchase's history and its reimport apart", async () => {
    const w = await world();
    await w.submit("first");
    const { association, target } = await w.retain();
    await deleteExpenses(
      ctx.db,
      (await w.stored()).expenses.map((row) =>
        parseShortcodeFor("expense", row.shortcode),
      ),
      ctx.actor,
    );
    await deletePurchases(
      ctx.db,
      [parseShortcodeFor("purchase", target.shortcode)],
      ctx.actor,
    );
    const detached = await w.stored();
    expect(detached.orders).toMatchObject([
      { id: association.id, purchaseId: null },
    ]);
    expect(detached.lines).toEqual([]);
    expect(await w.gaps()).toEqual([]);
    await w.submit("reimport");
    expect((await w.stored()).orders).toEqual(detached.orders);
    expect(await w.gaps()).toEqual([]);
  });

  it.each([
    ["output_fingerprint", { outputFingerprint: "f".repeat(64) }],
    ["accepted_at", { createdAt: new Date("2026-01-01T00:00:00Z") }],
    ["checksum", { checksum: "e".repeat(64) }],
  ] as const)(
    "reports a stored %s that nothing else records",
    async (gap, change) => {
      const w = await world();
      await w.submit("first");
      const { association } = await w.retain();
      await w.db
        .update(importSourceOrder)
        .set(change)
        .where(eq(importSourceOrder.id, association.id));
      expect(await w.gaps()).toEqual([gap]);
    },
  );

  it("reports line differences and spending they would move", async () => {
    const w = await world();
    await w.submit("first");
    const { association } = await w.retain();
    const other = await w.product("Synthetic unrelated item");
    const [line] = (await w.stored()).lines;
    const change = (set: Partial<typeof importSourceProduct.$inferInsert>) =>
      w.db
        .update(importSourceProduct)
        .set(set)
        .where(eq(importSourceProduct.id, line!.id));
    await change({ productId: other.entityId });
    expect(await w.gaps()).toEqual(["line_product"]);
    await change({ productId: line!.productId, lineIndex: 7 });
    expect(await w.gaps()).toEqual(["extra_line", "missing_line"]);
    await change({ lineIndex: line!.lineIndex });
    expect(await w.gaps()).toEqual([]);
    // A later member correction of the Expense is not a storage difference.
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { productId: other.entityId },
      eq(expense.id, line!.expenseId!),
      ctx.actor,
    );
    expect(await w.gaps()).toEqual([]);
    expect(association.purchaseId).not.toBeNull();
  });

  /** The same source and order, printed again with another price. */
  async function laterCapture(
    w: World,
    sourceClaimId: string,
    first: typeof sourceOrderObservation.$inferSelect,
    purchaseId: typeof purchase.$inferSelect.id,
  ) {
    const candidate = first.extraction.candidate!;
    return withTransaction(ctx.db, (tx) =>
      recordSourceOrderObservation(
        tx,
        { sourceClaimId, orderKey: first.orderKey, purchaseId },
        {
          vendorId: first.vendorId,
          runId: first.runId,
          source: {
            kind: "vendor_export",
            externalKey: first.sourceExternalKey,
            checksum: "b".repeat(64),
          },
          extraction: {
            status: "ready",
            candidate: {
              ...candidate,
              printedGrandTotal: 55,
              lines: candidate.lines.map((line, index) =>
                index === 0 ? { ...line, amount: 50 } : line,
              ),
            },
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
          productResolutions: [
            { kind: "existing", lineIndex: 0, productId: w.item.entityId },
          ],
        },
      ),
    );
  }
});
