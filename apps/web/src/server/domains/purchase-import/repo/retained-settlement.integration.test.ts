import { type FinancialAccountId } from "@cubby/schemas/identifiers";
import { importWriterInput } from "@cubby/schemas/purchase-import";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { moneyToMinor } from "@cubby/shared";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import {
  evidenceBinding,
  recordKey,
  scopeDirty,
  scopeState,
} from "~/server/db/kernel-schema";
import {
  purchasePaymentEvidence,
  sourceOrderObservation,
} from "~/server/db/retained-tables";
import {
  financialTransactionAllocation,
  importSourceClaim,
  orderMail,
  orderMailEvent,
  purchase,
  expense,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { publishEmailLinkDecision } from "~/server/domains/email/repo/email-link-write";
import { paymentAmountKey } from "~/server/domains/financial-transaction/policy/payment-amount-key";
import {
  seedBankTransaction,
  updateSeedBankTransaction,
} from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { allocationRecords } from "~/server/domains/financial-transaction/repo/purchase-event-records";
import {
  appendOrderEvidence,
  orderEventKey,
} from "~/server/domains/purchase-money/repo/order-evidence";
import { orderProofDependencies } from "~/server/domains/purchase-money/repo/payment-match";
import { provenOrderSettlement } from "~/server/domains/purchase-money/repo/proven-order-settlement";
import { recordSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-transaction-record";
import { decide, reconcileNow } from "~/server/kernel/api";
import { recordEntity } from "~/server/kernel/compute";
import { recordSubject } from "~/server/kernel/declare";

import { startImportRunFixture } from "../service/import-run.fixtures";

describe("settlement from retained order evidence", () => {
  const ctx = withTestDb();

  it("proves a whole settlement from both originals and reads back only the intended allocation", async () => {
    const setup = await world();
    const database = getDb(ctx.db);
    const run = await startImportRunFixture(ctx.db, setup.run);
    const orderId = "SYNTHETIC-DURABLE-ORDER";
    const orderKey = `${setup.vendor.id}/order/${orderId}`;
    const source = {
      kind: "mail_message" as const,
      externalKey: "synthetic:durable",
      checksum: "d".repeat(64),
    };
    const input = importWriterInput.parse({
      runId: run.id,
      ledgerPartyId: setup.party.id,
      vendorId: setup.vendor.id,
      vendorAccountId: setup.account.id,
      source,
      extraction: {
        status: "ready",
        candidate: {
          orderId,
          merchant: setup.vendor.name,
          orderedAt: "2026-09-01T12:00:00Z",
          currency: "USD",
          printedGrandTotal: 27,
          lines: [
            { title: "Synthetic item", amount: 27, lineKind: "principal" },
          ],
          payments: [{ amount: 27, tender: "card" }],
        },
      },
      primaryDocumentImageId: null,
      screenshotImageId: null,
    });
    const [original] = await appendOrderEvidence(ctx.db, [{ input, orderKey }]);
    if (!original) throw new Error("Synthetic order observation missing");
    const scope = { kind: "purchaseEvent", key: orderEventKey(original) };
    const paymentScope = {
      kind: "purchaseEvent",
      key: paymentAmountKey(2700n),
    };
    await reconcileNow(ctx.db, [paymentScope, scope]);
    await reconcileNow(ctx.db, [scope]);
    const [order] = await database
      .select()
      .from(purchase)
      .where(notDeleted(purchase));
    if (!order) throw new Error("Synthetic Purchase missing");
    const [claim] = await database
      .insert(importSourceClaim)
      .values({
        ...source,
        ledgerPartyId: setup.party.id,
        firstRunId: run.id,
        lastRunId: run.id,
      })
      .returning();
    if (!claim) throw new Error("Synthetic source claim missing");
    await database
      .update(sourceOrderObservation)
      .set({ sourceClaimId: claim.id, purchaseId: order.id })
      .where(eq(sourceOrderObservation.id, original.id));
    await database
      .update(purchasePaymentEvidence)
      .set({ sourceClaimId: claim.id, purchaseId: order.id })
      .where(eq(purchasePaymentEvidence.orderObservationId, original.id));
    const bank = await charge(setup.card.id, {
      amount: 27,
      postedDate: "2026-09-02",
      merchant: setup.vendor.name,
    });
    const retainStatement = (providerAmount: number) =>
      recordSourceTransactionRecords(
        ctx.db,
        recordSourceTransactionRecordsInput.parse({
          import: {
            source: "monarch",
            label: "Synthetic statement",
            fingerprint: `synthetic-settlement:${providerAmount}`,
            dateKind: "posted",
            rowCountDeclared: 1,
            notes: null,
          },
          rows: [
            {
              rowPosition: 1,
              providerTransactionId: "synthetic-settlement",
              providerAccountId: "synthetic-settlement-account",
              accountDescriptor: "Synthetic card",
              statementDate: "2026-09-02",
              providerAmount,
              merchant: setup.vendor.name,
              providerStatus: "posted",
              rawDescription: "SYNTHETIC PURCHASE",
              sourceCategory: null,
              providerNotes: null,
            },
          ],
        }),
        ctx.actor,
      );
    await retainStatement(-27);
    await reconcileNow(ctx.db, [paymentScope]);
    const row = {
      table: "FinancialTransactionAllocation",
      id: crypto.randomUUID(),
      values: {
        transactionId: bank.id,
        purchaseId: order.id,
        amountMinor: 2700n,
        confirmsMerchant: true,
      },
    };
    await expect(
      provenOrderSettlement(ctx.db, scope, row, false),
    ).resolves.toBeNull();
    await database
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: bank.id })
      .where(eq(sourceTransactionRecord.id, sourceTransactionRecord.eventId));
    expect(
      await provenOrderSettlement(ctx.db, scope, row, false),
    ).not.toBeNull();
    const competing = await charge(setup.card.id, {
      amount: 27,
      postedDate: "2026-09-02",
      merchant: setup.vendor.name,
    });
    await expect(
      provenOrderSettlement(ctx.db, scope, row, false),
    ).resolves.toBeNull();
    await updateSeedBankTransaction(ctx.db, competing.id, { status: "void" });
    await reconcileNow(ctx.db, [paymentScope]);
    const before = await provenOrderSettlement(ctx.db, scope, row, false);
    expect(before).not.toBeNull();
    await expect(
      provenOrderSettlement(ctx.db, scope, row, true),
    ).resolves.toBeNull();
    await withKernelApply(null, async () =>
      database.insert(financialTransactionAllocation).values({
        id: row.id,
        ...row.values,
      }),
    );
    await expect(
      provenOrderSettlement(ctx.db, scope, row, true),
    ).resolves.toEqual(before);
    await retainStatement(-28);
    await expect(
      provenOrderSettlement(ctx.db, scope, row, true),
    ).resolves.toBeNull();
  });

  it("keeps an ambiguous order payment unbound until a same decision, then binds the complete set", async () => {
    const setup = await world();
    const run = await startImportRunFixture(ctx.db, setup.run);
    const first = await charge(setup.card.id, {
      amount: 27,
      postedDate: "2026-09-02",
    });
    await charge(setup.card.id, { amount: 27, postedDate: "2026-09-02" });
    const [observation] = await appendOrderEvidence(ctx.db, [
      {
        orderKey: `${setup.vendor.id}/order/SYNTHETIC-MATCH`,
        input: importWriterInput.parse({
          runId: run.id,
          ledgerPartyId: setup.party.id,
          vendorId: setup.vendor.id,
          vendorAccountId: setup.account.id,
          source: {
            kind: "vendor_export",
            externalKey: "synthetic:match",
            checksum: "c".repeat(64),
          },
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYNTHETIC-MATCH",
              merchant: setup.vendor.name,
              orderedAt: "2026-09-01T12:00:00Z",
              currency: "USD",
              printedGrandTotal: 27,
              lines: [
                {
                  title: "Synthetic service",
                  amount: 27,
                  lineKind: "principal",
                },
              ],
              payments: [
                {
                  amount: 27,
                  chargedAt: "2026-09-02T12:00:00Z",
                  tender: "card",
                },
              ],
            },
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
        }),
      },
    ]);
    if (!observation)
      throw new Error("Synthetic accepted observation is missing");
    const scope = { kind: "purchaseEvent", key: paymentAmountKey(2700n) };
    const [ambiguous] = await reconcileNow(ctx.db, [scope]);
    expect(
      ambiguous?.gaps.some((gap) =>
        gap.actions.some((action) => action.kind === "same"),
      ),
    ).toBe(true);
    expect(
      await getDb(ctx.db)
        .select()
        .from(evidenceBinding)
        .where(eq(evidenceBinding.factKind, "retainedPayment")),
    ).toEqual([]);
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "same",
        subject: orderEventKey(observation),
        field: recordSubject("financialTransaction", first.id),
        scopes: [scope],
      },
    ]);
    const [resolved] = await reconcileNow(ctx.db, [scope]);
    expect(resolved?.status).toBe("applied");
    expect(
      await getDb(ctx.db)
        .select({
          event: evidenceBinding.eventKey,
          basis: evidenceBinding.basis,
        })
        .from(evidenceBinding)
        .where(eq(evidenceBinding.factKind, "retainedPayment")),
    ).toEqual([{ event: `bank:${first.id}`, basis: "decision" }]);

    // Legacy evidence can carry extracted payments without retained payment rows.
    const database = getDb(ctx.db);
    const candidate = observation.extraction.candidate!;
    const firstPayment = candidate.payments[0]!;
    await database
      .delete(purchasePaymentEvidence)
      .where(eq(purchasePaymentEvidence.orderObservationId, observation.id));
    await database
      .update(sourceOrderObservation)
      .set({
        extraction: {
          ...observation.extraction,
          candidate: {
            ...candidate,
            payments: [firstPayment, { ...firstPayment, amount: 13 }],
          },
        },
      })
      .where(eq(sourceOrderObservation.id, observation.id));
    const secondary = { kind: "purchaseEvent", key: paymentAmountKey(1300n) };
    await reconcileNow(ctx.db, [scope]);
    await reconcileNow(ctx.db, [secondary]);
    expect(
      await database
        .select({ owner: evidenceBinding.scopeKey })
        .from(evidenceBinding)
        .where(eq(evidenceBinding.factKind, "orderObservation")),
    ).toEqual([{ owner: scope.key }]);
  });

  it.each(["charge-first", "order-first"])(
    "itemizes one spending event from accepted Email evidence (%s)",
    async (arrival) => {
      const setup = await world();
      const run = await startImportRunFixture(ctx.db, setup.run);
      const orderId = "SYNTHETIC-ARRIVAL";
      const fact = importWriterInput.parse({
        runId: run.id,
        ledgerPartyId: setup.party.id,
        vendorId: setup.vendor.id,
        vendorAccountId: setup.account.id,
        source: {
          kind: "mail_message",
          externalKey: "synthetic:arrival",
          checksum: "d".repeat(64),
        },
        extraction: {
          status: "ready",
          candidate: {
            orderId,
            merchant: setup.vendor.name,
            orderedAt: "2026-09-01T12:00:00Z",
            currency: "USD",
            printedGrandTotal: 27,
            lines: [
              {
                title: "Synthetic first item",
                amount: 20,
                lineKind: "principal",
              },
              {
                title: "Synthetic second item",
                amount: 7,
                lineKind: "principal",
              },
            ],
            payments: [
              { amount: 27, chargedAt: "2026-09-02T12:00:00Z", tender: "card" },
            ],
          },
        },
        primaryDocumentImageId: null,
        screenshotImageId: null,
      });
      const orderKey = `${setup.vendor.id}/order/${orderId}`;
      const scopeKey = orderEventKey({
        ledgerPartyId: setup.party.id,
        vendorId: setup.vendor.id,
        orderKey,
        extraction: fact.extraction,
        sourceKind: fact.source.kind,
        sourceExternalKey: fact.source.externalKey,
        sourceClaimId: null,
      });
      const orderScope = { kind: "purchaseEvent", key: scopeKey };
      const matching = { kind: "purchaseEvent", key: paymentAmountKey(2700n) };
      const addOrder = async () => {
        await appendOrderEvidence(ctx.db, [{ input: fact, orderKey }]);
        await reconcileNow(ctx.db, [matching]);
        await reconcileNow(ctx.db, [orderScope]);
      };
      const addCharge = async () => {
        const [consumer] = await getDb(ctx.db)
          .select()
          .from(scopeState)
          .where(eq(scopeState.scopeKey, matching.key));
        const [beforeWake] = await getDb(ctx.db)
          .select()
          .from(scopeDirty)
          .where(eq(scopeDirty.scopeKey, matching.key));
        const bank = await charge(setup.card.id, {
          amount: 27,
          postedDate: "2026-09-02",
          merchant: setup.vendor.name,
        });
        await reconcileNow(ctx.db, [{ kind: "purchaseEvent", key: bank.id }]);
        const [afterWake] = await getDb(ctx.db)
          .select()
          .from(scopeDirty)
          .where(eq(scopeDirty.scopeKey, matching.key));
        expect({
          exists: !!afterWake,
          advanced: Number(afterWake?.seq ?? 0) > Number(beforeWake?.seq ?? 0),
        }).toEqual(
          consumer
            ? { exists: true, advanced: true }
            : { exists: false, advanced: false },
        );
        return bank;
      };
      const category = await insertWithShortcode(ctx.db, "spendingCategory", {
        name: "Synthetic member category",
      });
      let bank;
      if (arrival === "charge-first") {
        bank = await addCharge();
        const [lump] = await getDb(ctx.db)
          .select()
          .from(expense)
          .where(notDeleted(expense));
        if (!lump) throw new Error("Synthetic charge must book a lump first");
        await decide(ctx.db, ctx.actor, [
          {
            channel: "assignment",
            kind: "set",
            subject: recordSubject("expense", lump.id),
            field: "spendingCategoryId",
            value: category.id,
          },
        ]);
        await addOrder();
      } else {
        await addOrder();
        bank = await addCharge();
      }
      await reconcileNow(ctx.db, [matching]);
      const scopes = [orderScope, { kind: "purchaseEvent", key: bank.id }];
      await reconcileNow(ctx.db, scopes);
      await reconcileNow(ctx.db, scopes);
      await reconcileNow(ctx.db, [matching]);
      await reconcileNow(ctx.db, scopes);
      await reconcileNow(ctx.db, [matching]);
      expect(
        await getDb(ctx.db)
          .select({ key: scopeDirty.scopeKey })
          .from(scopeDirty)
          .where(eq(scopeDirty.scopeKey, orderScope.key)),
      ).toHaveLength(0);
      expect(
        await getDb(ctx.db)
          .select({ id: purchase.id })
          .from(purchase)
          .where(notDeleted(purchase)),
      ).toHaveLength(1);
      expect(
        (
          await getDb(ctx.db)
            .select({ name: expense.name, cost: expense.cost })
            .from(expense)
            .where(notDeleted(expense))
        ).sort((a, b) => a.name.localeCompare(b.name)),
      ).toEqual([
        { name: "Synthetic first item", cost: 2000n },
        { name: "Synthetic second item", cost: 700n },
      ]);
      expect(
        await getDb(ctx.db)
          .select({ category: expense.spendingCategoryId })
          .from(expense)
          .where(notDeleted(expense)),
      ).toEqual([
        { category: arrival === "charge-first" ? category.id : null },
        { category: arrival === "charge-first" ? category.id : null },
      ]);
      expect(
        await getDb(ctx.db)
          .select({ amount: financialTransactionAllocation.amountMinor })
          .from(financialTransactionAllocation)
          .where(notDeleted(financialTransactionAllocation)),
      ).toEqual([{ amount: 2700n }]);

      // A cross-scope merge leaves an absorbed key on the survivor's id; the
      // Order's proof follows the live owner whichever row reads first.
      const database = getDb(ctx.db);
      const [booked] = await database
        .select()
        .from(purchase)
        .where(notDeleted(purchase));
      const [owner] = await database
        .select()
        .from(recordKey)
        .where(
          and(
            eq(recordKey.scopeKind, "purchaseEvent"),
            eq(recordKey.entity, "purchase"),
            eq(recordKey.entityId, booked!.id),
          ),
        );
      await database
        .update(sourceOrderObservation)
        .set({ purchaseId: booked!.id });
      await database.insert(recordKey).values({
        scopeKind: "purchaseEvent",
        scopeKey: "0-synthetic-absorbed",
        entity: "purchase",
        naturalKey: owner!.naturalKey,
        entityId: booked!.id,
        mergedAt: new Date(),
      });
      const proofOwner = async () => {
        await reconcileNow(ctx.db, [matching]);
        return database
          .select({ event: evidenceBinding.eventKey })
          .from(evidenceBinding)
          .where(
            and(
              eq(evidenceBinding.factKind, "orderObservation"),
              eq(evidenceBinding.basis, "proven"),
            ),
          );
      };
      expect(await proofOwner()).toEqual([{ event: owner!.scopeKey }]);
      // Rewriting the live row moves it after the absorbed row in the heap.
      await database
        .update(recordKey)
        .set({ createdAt: owner!.createdAt })
        .where(
          and(
            eq(recordKey.scopeKind, owner!.scopeKind),
            eq(recordKey.scopeKey, owner!.scopeKey),
            eq(recordKey.entity, owner!.entity),
            eq(recordKey.naturalKey, owner!.naturalKey),
          ),
        );
      expect(await proofOwner()).toEqual([{ event: owner!.scopeKey }]);
    },
  );

  it("leaves a charge scope's allocation in place when the order later matches that charge", async () => {
    const setup = await world();
    const database = getDb(ctx.db);
    const run = await startImportRunFixture(ctx.db, setup.run);
    const observation = await syntheticOrder(
      setup,
      run,
      "SYNTHETIC-PRE-SETTLED",
      27,
      "f",
    );
    const orderScope = {
      kind: "purchaseEvent",
      key: orderEventKey(observation),
    };
    const matching = { kind: "purchaseEvent", key: paymentAmountKey(2700n) };
    await reconcileNow(ctx.db, [matching]);
    await reconcileNow(ctx.db, [orderScope]);
    const [order] = await database
      .select()
      .from(purchase)
      .where(notDeleted(purchase));
    if (!order) throw new Error("Synthetic order Purchase missing");
    await database
      .update(sourceOrderObservation)
      .set({ purchaseId: order.id })
      .where(eq(sourceOrderObservation.id, observation.id));
    const bank = await charge(setup.card.id, {
      amount: 27,
      postedDate: "2026-09-02",
      merchant: setup.vendor.name,
    });
    const chargeScope = { kind: "purchaseEvent", key: bank.id };
    // The charge's own scope booked it to the order's Purchase before the
    // order's payment matched it, as its keyed proof does.
    const [booked] = await withKernelApply(null, async () =>
      database
        .insert(financialTransactionAllocation)
        .values({
          transactionId: bank.id,
          purchaseId: order.id,
          amountMinor: 2700n,
          confirmsMerchant: true,
        })
        .returning(),
    );
    await database.insert(recordKey).values({
      scopeKind: chargeScope.kind,
      scopeKey: chargeScope.key,
      entity: recordEntity(allocationRecords),
      naturalKey: "allocation",
      entityId: booked!.id,
      minted: true,
    });
    await reconcileNow(ctx.db, [matching]);
    expect(
      await database
        .select({ event: evidenceBinding.eventKey })
        .from(evidenceBinding)
        .where(eq(evidenceBinding.factKind, "retainedPayment")),
    ).toEqual([{ event: `bank:${bank.id}` }]);
    const [orderFirst] = await reconcileNow(ctx.db, [orderScope]);
    expect(orderFirst?.status).toBe("applied");
    const [chargeNext] = await reconcileNow(ctx.db, [chargeScope]);
    expect(chargeNext?.status).toBe("applied");
    const together = await reconcileNow(ctx.db, [orderScope, chargeScope]);
    expect(together.map((row) => row.status)).toEqual(["applied", "applied"]);
    expect(
      await database
        .select({ id: financialTransactionAllocation.id })
        .from(financialTransactionAllocation)
        .where(notDeleted(financialTransactionAllocation)),
    ).toEqual([{ id: booked!.id }]);
    expect(
      await database
        .select({ scopeKey: recordKey.scopeKey })
        .from(recordKey)
        .where(eq(recordKey.entityId, booked!.id)),
    ).toEqual([{ scopeKey: chargeScope.key }]);
    expect(
      await database
        .select({ key: scopeDirty.scopeKey })
        .from(scopeDirty)
        .where(eq(scopeDirty.scopeKey, orderScope.key)),
    ).toHaveLength(0);
  });

  it("keeps a reviewed Email link on its own order when a sibling is captured", async () => {
    const setup = await world();
    const run = await startImportRunFixture(ctx.db, setup.run);
    const db = getDb(ctx.db);
    const checksum = "a".repeat(64);
    const [original] = await db
      .insert(orderMail)
      .values({
        ledgerPartyId: setup.party.id,
        rawChecksum: checksum,
        hasRetainedText: true,
        hasRetainedBody: true,
      })
      .returning();
    const [event] = await db
      .insert(orderMailEvent)
      .values([
        {
          orderMailId: original!.id,
          event: "confirmation",
          orderId: "SYNTHETIC-ORDER-A",
          sourceKey: "confirmation",
        },
        {
          orderMailId: original!.id,
          event: "labels_removed",
          sourceKey: "history-label",
        },
      ])
      .returning();
    const email = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: setup.party.id,
      mailboxId: "synthetic-settlement-mailbox",
      messageId: "synthetic-multi-order-message",
      status: "completed",
      checksum,
      orderMailId: original!.id,
    });
    const first = await syntheticOrder(
      setup,
      run,
      "SYNTHETIC-ORDER-A",
      27,
      "e",
      email.id,
    );
    const [purchaseA, purchaseB] = await Promise.all(
      ["2026-09-01", "2026-09-03"].map((date) =>
        insertWithShortcode(ctx.db, "purchase", {
          date,
          vendorId: setup.vendor.id,
        }),
      ),
    );
    const ownerOf = async (id: string) => {
      const [owner] = await getDb(ctx.db)
        .select({ key: recordKey.scopeKey })
        .from(recordKey)
        .where(
          and(
            eq(recordKey.scopeKind, "purchaseEvent"),
            eq(recordKey.entity, "purchase"),
            eq(recordKey.entityId, id),
          ),
        );
      if (!owner) throw new Error("Synthetic Purchase owner is missing");
      return owner.key;
    };
    const [ownerA, ownerB] = await Promise.all([
      ownerOf(purchaseA!.id),
      ownerOf(purchaseB!.id),
    ]);
    await getDb(ctx.db)
      .update(sourceOrderObservation)
      .set({ purchaseId: purchaseA!.id })
      .where(eq(sourceOrderObservation.id, first.id));
    await charge(setup.card.id, {
      amount: 27,
      postedDate: "2026-09-02",
      merchant: setup.vendor.name,
    });
    const scope = { kind: "purchaseEvent", key: paymentAmountKey(2700n) };
    await publishEmailLinkDecision(ctx.db, {
      eventId: event!.id,
      purchaseId: purchaseB!.id,
      decision: "linked",
      evidenceChecksum: checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member",
    });
    const proofOwner = async () => {
      await reconcileNow(ctx.db, [scope]);
      return getDb(ctx.db)
        .select({ event: evidenceBinding.eventKey })
        .from(evidenceBinding)
        .where(
          and(
            eq(evidenceBinding.factKind, "orderObservation"),
            eq(evidenceBinding.factId, first.id),
            eq(evidenceBinding.basis, "proven"),
          ),
        );
    };
    expect(await proofOwner()).toEqual([{ event: ownerB }]);

    // The sibling's payment does not enter the first Order's amount closure.
    await syntheticOrder(setup, run, "SYNTHETIC-ORDER-B", 41, "f", email.id);
    expect(await proofOwner()).toEqual([{ event: ownerB }]);

    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: orderEventKey(first),
        field: "purchaseId",
        value: purchaseA!.id,
        scopes: [scope],
      },
    ]);
    expect(await proofOwner()).toEqual([{ event: ownerA }]);
  });

  it("uses the reviewed Email event while another order has no capture", async () => {
    const setup = await world();
    const run = await startImportRunFixture(ctx.db, setup.run);
    const db = getDb(ctx.db);
    const checksum = "b".repeat(64);
    const [original] = await db
      .insert(orderMail)
      .values({
        ledgerPartyId: setup.party.id,
        rawChecksum: checksum,
        hasRetainedText: true,
        hasRetainedBody: true,
      })
      .returning();
    const email = await insertWithShortcode(ctx.db, "email", {
      ledgerPartyId: setup.party.id,
      mailboxId: "synthetic-settlement-mailbox",
      messageId: "synthetic-reviewed-events",
      orderMailId: original!.id,
      checksum,
      status: "completed",
    });
    const [eventA, eventB] = await db
      .insert(orderMailEvent)
      .values(
        ["SYNTHETIC-A", "SYNTHETIC-B"].map((orderId) => ({
          orderMailId: original!.id,
          event: "confirmation" as const,
          orderId,
          sourceKey: orderId,
        })),
      )
      .returning();
    const order = await syntheticOrder(
      setup,
      run,
      "SYNTHETIC-A",
      27,
      "b",
      email.id,
    );
    expect(order.purchaseId).toBeNull();
    const target = await insertWithShortcode(ctx.db, "purchase", {
      date: "2026-09-01",
      vendorId: setup.vendor.id,
    });
    const [owner] = await db
      .select({ key: recordKey.scopeKey })
      .from(recordKey)
      .where(
        and(
          eq(recordKey.entity, "purchase"),
          eq(recordKey.entityId, target.id),
        ),
      );
    const link = (
      eventId: string,
      decision: "linked" | "dismissed" = "linked",
    ) =>
      publishEmailLinkDecision(ctx.db, {
        eventId,
        purchaseId: target.id,
        decision,
        evidenceChecksum: checksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "member",
      });
    await charge(setup.card.id, {
      amount: 27,
      postedDate: "2026-09-02",
      merchant: setup.vendor.name,
    });
    const scope = { kind: "purchaseEvent", key: paymentAmountKey(2700n) };
    const proof = async () => {
      await reconcileNow(ctx.db, [scope]);
      const [binding] = await db
        .select({ event: evidenceBinding.eventKey })
        .from(evidenceBinding)
        .where(
          and(
            eq(evidenceBinding.factId, order.id),
            eq(evidenceBinding.basis, "proven"),
          ),
        );
      return binding?.event;
    };
    await link(eventB!.id);
    expect(await proof()).toBe(orderEventKey(order));
    await link(eventA!.id);
    await link(eventA!.id, "dismissed");
    expect(await proof()).toBe(orderEventKey(order));
    await link(eventA!.id);
    expect(await proof()).toBe(owner!.key);
  });

  it("dirties only the payment scope whose own amount gains a charge", async () => {
    const setup = await world();
    // One running import Run per VendorAccount imports both Orders.
    const run = await startImportRunFixture(ctx.db, setup.run);
    await syntheticOrder(setup, run, "SYNTHETIC-FIRST", 27, "e");
    await syntheticOrder(setup, run, "SYNTHETIC-SECOND", 41, "f");
    const keys = [paymentAmountKey(2700n), paymentAmountKey(4100n)];
    const dirty = async () =>
      (
        await getDb(ctx.db)
          .select({ key: scopeDirty.scopeKey })
          .from(scopeDirty)
          .where(eq(scopeDirty.scopeKind, "purchaseEvent"))
      )
        .map((row) => row.key)
        .filter((key) => keys.includes(key))
        .sort();
    await reconcileNow(
      ctx.db,
      keys.map((key) => ({ kind: "purchaseEvent", key })),
    );
    expect(await dirty()).toEqual([]);
    await charge(setup.card.id, { amount: 41, postedDate: "2026-09-02" });
    expect(await dirty()).toEqual([keys[1]]);
    await charge(setup.card.id, { amount: 27, postedDate: "2026-09-02" });
    expect(await dirty()).toEqual(keys);
  });

  it("keeps a member's same-payment choice at another amount from an automatic match", async () => {
    const setup = await world();
    const observation = await syntheticOrder(
      setup,
      await startImportRunFixture(ctx.db, setup.run),
      "SYNTHETIC-CHOSEN",
      10,
      "a",
    );
    const matching = await charge(setup.card.id, {
      amount: 10,
      postedDate: "2026-09-02",
    });
    const chosen = await charge(setup.card.id, {
      amount: 20,
      postedDate: "2026-09-02",
    });
    const scope = { kind: "purchaseEvent", key: paymentAmountKey(1000n) };
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "same",
        subject: orderEventKey(observation),
        field: recordSubject("financialTransaction", chosen.id),
        scopes: [scope],
      },
    ]);
    await reconcileNow(ctx.db, [scope]);
    expect(
      await getDb(ctx.db)
        .select({ event: evidenceBinding.eventKey })
        .from(evidenceBinding)
        .where(eq(evidenceBinding.factKind, "retainedPayment")),
    ).not.toContainEqual({ event: `bank:${matching.id}` });
  });

  it("proves a corrected Order proof from the retained order reference and the bank's own posting", async () => {
    const setup = await world();
    const run = await startImportRunFixture(ctx.db, setup.run);
    const posted = await charge(setup.card.id, {
      amount: 41,
      postedDate: "2026-09-02",
    });
    const observation = await syntheticOrder(
      setup,
      run,
      "SYNTHETIC-PROOF",
      41,
      "e",
    );
    const retained = await insertWithShortcode(ctx.db, "purchase", {
      date: "2026-09-01",
      vendorId: setup.vendor.id,
      orderId: "SYNTHETIC-PROOF",
    });
    const sibling = await insertWithShortcode(ctx.db, "purchase", {
      date: "2026-09-01",
      vendorId: setup.vendor.id,
      orderId: "SYNTHETIC-SIBLING",
    });
    // The retained Purchase is the posting's own purchase event.
    const owner = (id: string) =>
      and(eq(recordKey.entity, "purchase"), eq(recordKey.entityId, id));
    await getDb(ctx.db)
      .update(recordKey)
      .set({ scopeKey: posted.id })
      .where(owner(retained.id));
    const [siblingKey] = await getDb(ctx.db)
      .select()
      .from(recordKey)
      .where(owner(sibling.id));
    const needs = async (to: string) =>
      (
        await orderProofDependencies(getDb(ctx.db), [
          { fact: { kind: "orderObservation", id: observation.id }, to },
        ])
      ).get(observation.id);

    expect(await needs(posted.id)).toEqual([]);
    // The sibling Purchase retains another reference and has no posting.
    expect(await needs(siblingKey!.scopeKey)).toEqual(["orderRef", "posting"]);

    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "distinct",
        subject: orderEventKey(observation),
        field: recordSubject("financialTransaction", posted.id),
      },
    ]);
    expect(await needs(posted.id)).toEqual(["decision"]);

    await charge(setup.card.id, { amount: 41, postedDate: "2026-09-03" });
    expect(await needs(posted.id)).toEqual(["decision", "exclusive"]);

    // An unattributed original still loses its authority when revised.
    const revision = await syntheticOrder(
      setup,
      run,
      "SYNTHETIC-PROOF",
      42,
      "f",
    );
    for (const id of [observation.id, revision.id]) {
      await getDb(ctx.db)
        .update(sourceOrderObservation)
        .set({ ledgerPartyId: null })
        .where(eq(sourceOrderObservation.id, id));
    }
    expect(await needs(posted.id)).toEqual(
      expect.arrayContaining(["source", "owner"]),
    );
  });

  async function syntheticOrder(
    setup: Awaited<ReturnType<typeof world>>,
    run: Awaited<ReturnType<typeof startImportRunFixture>>,
    orderId: string,
    amount: number,
    checksum: string,
    emailId?: string,
  ) {
    const [observation] = await appendOrderEvidence(ctx.db, [
      {
        emailId,
        orderKey: `${setup.vendor.id}/order/${orderId}`,
        input: importWriterInput.parse({
          runId: run.id,
          ledgerPartyId: setup.party.id,
          vendorId: setup.vendor.id,
          vendorAccountId: setup.account.id,
          source: {
            kind: "vendor_export",
            externalKey: `synthetic:${orderId}`,
            checksum: checksum.repeat(64),
          },
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              merchant: setup.vendor.name,
              orderedAt: "2026-09-01T12:00:00Z",
              currency: "USD",
              printedGrandTotal: amount,
              lines: [
                { title: "Synthetic line", amount, lineKind: "principal" },
              ],
              payments: [
                {
                  amount,
                  chargedAt: "2026-09-02T12:00:00Z",
                  tender: "card",
                },
              ],
            },
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
        }),
      },
    ]);
    if (!observation)
      throw new Error("Synthetic accepted observation is missing");
    return observation;
  }

  async function world() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Settlement member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `ForgeWear ${crypto.randomUUID()}`,
      website: "https://shop.example.test",
      browserDomains: ["shop.example.test"],
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Settlement card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    // Each order is imported by its own member Run: a commit settles the Run.
    const run = { ledgerPartyId: party.id, vendorAccountId: account.id };
    return { party, vendor, account, card, run };
  }

  async function charge(
    accountId: FinancialAccountId,
    input: {
      amount: number;
      postedDate: string;
      status?: "posted" | "pending" | "void" | "expected";
      merchant?: string;
    },
  ) {
    return seedBankTransaction(ctx.db, {
      accountId,
      kind: input.amount < 0 ? "refund" : "purchase",
      status: input.status ?? "posted",
      amount: moneyToMinor(input.amount),
      transactionDate: null,
      postedDate: input.postedDate,
      merchant: input.merchant ?? "FORGEWEAR",
    });
  }
});
