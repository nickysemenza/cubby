import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { ledgerSourceClaimInput } from "@cubby/schemas/ledger-transfer";
import { importWriterInput } from "@cubby/schemas/purchase-import";
import { importSourceKind } from "@cubby/schemas/purchase-import";
import { nullableMinorToMoney } from "@cubby/shared";
import { eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { withTestDb } from "tooling/test/test-setup";
import { beforeAll, describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  orderMail,
  expense,
  expenseAttribution,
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
import { insertPurchaseEventRows } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { mergeProducts } from "~/server/domains/product/repo/merge";
import { startImportRunFixture } from "~/server/domains/purchase-import/service/import-run.fixtures";
import { acceptedOrderLinesSql } from "~/server/domains/purchase-money/repo/accepted-order-read";
import {
  appendOrderEvidence,
  mailOwnerUserIdSql,
} from "~/server/domains/purchase-money/repo/order-evidence";
import { isLiveSourceOrder } from "~/server/domains/purchase-money/repo/source-claim-family";
import { mergePurchases } from "~/server/domains/purchase/repo/purchase";
import { mergeVendors } from "~/server/domains/vendor/repo/vendor";
import {
  createImageFixture,
  createProductFixture,
  createProductIdentityFixture,
  makeProductInput,
  dollarExpenseColumns,
} from "~/server/testing/repo.fixtures";
import { runFinding } from "~/server/testing/run-finding.fixtures";

import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "../operations/order-import.fixtures";
import { prepareSourceOrderReconciliation } from "./reconciliation";
import { commitAcceptedSourceOrderReconciliation } from "./reconciliation";
import {
  promoteHistoricalAcceptedObservation,
  recordSourceOrderObservation,
} from "./reconciliation-observations";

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
      ["mail_message", "vendor_export", "receipt_photo"] as const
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
    expect(before).toHaveLength(3);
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
    (multi: boolean, unboundSecond: boolean) =>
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
              kind: "receipt_photo",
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
    let association =
      await getRelationalDb(db).query.importSourceOrder.findFirst();
    const item = await getRelationalDb(db)
      .query.expense.findFirst({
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
      ? await getRelationalDb(db)
          .query.expense.findFirst({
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

  it("keeps historical browser_order observations editable when a member changes a Product", async () => {
    const seeded = await world(false, false, false);
    await seeded.db.update(importSourceClaim).set({ kind: "browser_order" });
    await seeded.db
      .update(sourceOrderObservation)
      .set({ sourceKind: "browser_order" });
    const committed = await seeded.commit();
    expect(committed).toMatchObject({ alreadyApplied: false });
    const updated = await getRelationalDb(seeded.db).query.expense.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(expense.id, seeded.item.id)),
      },
    });
    expect(updated?.productId).toBe(seeded.photographed.entityId);
  });

  it.each(["existing", "new"] as const)(
    "reviews a retained %s Product while a payment baseline disagreement remains held",
    async (kind) => {
      const seeded = await world(false, false, false);
      const { and } = await import("drizzle-orm");
      const { recordKey, evidenceBinding, scopeState } =
        await import("~/server/db/kernel-schema");
      const { reconcileNow } = await import("~/server/kernel/api");
      const { orderEventKey } =
        await import("~/server/domains/purchase-money/repo/order-evidence");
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
    const alias = await getRelationalDb(
      w.db,
    ).query.importSourceClaim.findFirst();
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
          await getRelationalDb(w.db).query.importSourceOrder.findFirst({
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
          const current = await getRelationalDb(w.db).query.purchase.findFirst({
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
          const current = await getRelationalDb(w.db).query.purchase.findFirst({
            where: {
              RAW: (table: PgTable) =>
                relationalSql(table, eq(purchase.id, survivingPurchase)),
            },
          });
          const previous = current
            ? await getRelationalDb(w.db).query.vendor.findFirst({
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
      // Vendor merges re-index `factKeys` in place (replacing the retired FactKey table) without rewriting evidence.
      const withoutFactKeys = (rows: typeof original) =>
        rows.map(({ factKeys: _factKeys, ...rest }) => rest);
      expect(withoutFactKeys((await w.snapshot()).observations)).toEqual(
        withoutFactKeys(original),
      );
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
        withoutFactKeys(
          after.observations.filter((row) =>
            original.some((old) => old.id === row.id),
          ),
        ),
      ).toEqual(withoutFactKeys(original));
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
    const claim = await getRelationalDb(
      w.db,
    ).query.importSourceClaim.findFirst();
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
    const loserAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: w.vendor.id,
      ledgerPartyId: w.party.id,
    });
    const claim = await getRelationalDb(
      w.db,
    ).query.importSourceClaim.findFirst();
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

    const accounts = await getRelationalDb(w.db).query.vendorAccount.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(vendorAccount.ledgerPartyId, w.party.id)),
      },
    });
    expect(
      accounts.filter((row) => row.deletedAt === null).map((row) => row.id),
    ).toEqual([keeperAccount.id]);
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
      const historical = await getRelationalDb(
        w.db,
      ).query.importSourceClaim.findFirst({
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
      const replayRun = await getRelationalDb(w.db).query.run.findFirst({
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
        await getRelationalDb(w.db).query.importSourceClaim.findFirst({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(table, eq(importSourceClaim.id, alias.id)),
          },
        }),
      ).toEqual(historical);
      expect(
        await getRelationalDb(w.db).query.importSourceClaim.findFirst({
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
      const bound = await getRelationalDb(w.db).query.expense.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(expense.id, w.item.id)),
        },
      });
      const boundProductId = bound?.productId;
      const created = boundProductId
        ? await getRelationalDb(w.db).query.product.findFirst({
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
    const created = await getRelationalDb(w.db).query.product.findFirst({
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
    const accepted = await getRelationalDb(
      w.db,
    ).query.importSourceOrder.findFirst();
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

  // Give the accepted observation and its original preparation one real
  // retained document, so image equality is evidence rather than null = null.
  const retainImage = async (w: Awaited<ReturnType<typeof world>>) => {
    const image = await createImageFixture(ctx.db, "synthetic-receipt");
    await w.db
      .update(sourceOrderObservation)
      .set({ primaryDocumentImageId: image.id });
    await w.db
      .update(importPreparedOrder)
      .set({ primaryDocumentImageId: image.id });
    return image;
  };
  const prepareNewProduct = (w: Awaited<ReturnType<typeof world>>) =>
    prepareSourceOrderReconciliation(
      ctx.db,
      { sourceOrderId: w.association.id, resolution: w.newProductResolution },
      ctx.actor,
    );
  const stale = /preparation is missing, changed or ambiguous/;

  // Repeated identical preparations of one original are still that original,
  // and a non-mail source may prepare from separate evidence when the retained
  // document is the original's. A preparation that differs in what it offers
  // for Product binding, such as its identifiers, leaves the original
  // ambiguous.
  it("repairs a new Product through equivalent repeated preparations of separate non-mail evidence", async () => {
    const w = await world();
    await retainImage(w);
    const [original, ...others] = await w.db.select().from(importPreparedOrder);
    if (!original || others.length)
      throw new Error("Synthetic accepted preparation missing");
    const lines = await w.db
      .select()
      .from(importPreparedLine)
      .where(eq(importPreparedLine.preparedOrderId, original.id));
    let repeats = 0;
    const repeat = async (identifiers?: Record<string, string>) => {
      const { id: _id, createdAt, ...order } = original;
      repeats++;
      const [copy] = await w.db
        .insert(importPreparedOrder)
        .values({
          ...order,
          stableOrderId: `${order.stableOrderId}:repeat-${repeats}`,
          itemOperationId: `${order.itemOperationId}:repeat-${repeats}`,
          evidenceChecksum: "c".repeat(64),
          createdAt: new Date(createdAt.getTime() + 1000),
        })
        .returning();
      if (!copy) throw new Error("Synthetic repeated preparation missing");
      await w.db.insert(importPreparedLine).values(
        lines.map(({ id: _line, createdAt: _at, ...line }) => ({
          ...line,
          preparedOrderId: copy.id,
          identifiers: identifiers ?? line.identifiers,
        })),
      );
      return copy;
    };
    const prepare = () => prepareNewProduct(w);
    const reviewed = await prepare();
    const divergent = await repeat({ sku: "SYN-OTHER-ITEM" });
    await expect(prepare()).rejects.toThrow(stale);
    await w.db
      .delete(importPreparedLine)
      .where(eq(importPreparedLine.preparedOrderId, divergent.id));
    await w.db
      .delete(importPreparedOrder)
      .where(eq(importPreparedOrder.id, divergent.id));
    await repeat();
    // The earlier review froze the first preparation; the equivalent repeat
    // neither invalidates it nor changes what a fresh review freezes.
    expect((await prepare()).resolution).toEqual(reviewed.resolution);
    const before = await w.snapshot();
    await commitAcceptedSourceOrderReconciliation(
      ctx.db,
      { sourceOrderId: w.association.id, resolution: reviewed.resolution },
      ctx.actor,
    );
    const after = await w.snapshot();
    expect(after.expenses.find((row) => row.id === w.item.id)?.productId).toBe(
      (
        await getRelationalDb(w.db).query.product.findFirst({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(
                table,
                eq(product.name, "Synthetic household item"),
              ),
          },
        })
      )?.id,
    );
    expect(after.payments).toEqual(before.payments);
    expect(
      after.observations.find((row) => row.id === before.observations[0]?.id),
    ).toEqual(before.observations[0]);
  });

  // Without a retained document or screenshot, a non-mail preparation from
  // other evidence has nothing tying it to the accepted original.
  it("refuses an un-imaged non-mail preparation of separate evidence", async () => {
    const w = await world();
    await prepareNewProduct(w);
    await w.db
      .update(importPreparedOrder)
      .set({ evidenceChecksum: "c".repeat(64) });
    await expect(prepareNewProduct(w)).rejects.toThrow(stale);
  });

  // Mail evidence is the message itself, attachments included: matching
  // retained images never substitute for the message checksum.
  it.each(["mail_message", "mail_attachment"] as const)(
    "refuses a %s preparation whose evidence checksum differs",
    async (kind) => {
      const w = await world();
      await retainImage(w);
      await w.db.update(importSourceClaim).set({ kind });
      await w.db.update(sourceOrderObservation).set({ sourceKind: kind });
      await w.db.update(importPreparedOrder).set({ sourceKind: kind });
      await prepareNewProduct(w);
      await w.db
        .update(importPreparedOrder)
        .set({ evidenceChecksum: "c".repeat(64) });
      await expect(prepareNewProduct(w)).rejects.toThrow(stale);
    },
  );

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
    const bound = await getRelationalDb(w.db).query.expense.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(table, eq(expense.id, w.item.id)),
      },
    });
    const boundProductId = bound?.productId;
    const created = boundProductId
      ? await getRelationalDb(w.db).query.product.findFirst({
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
    const primary = await getRelationalDb(
      w.db,
    ).query.importSourceClaim.findFirst({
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
      const claim = await getRelationalDb(
        w.db,
      ).query.importSourceClaim.findFirst();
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
        (await getRelationalDb(w.db).query.importSourceOrder.findFirst())
          ?.originalOrder,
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
});
