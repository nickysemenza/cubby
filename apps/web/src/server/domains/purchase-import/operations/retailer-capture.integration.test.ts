import {
  parseShortcodeFor,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { statementDecisionInput } from "@cubby/schemas/statement-decision";
import { and, eq } from "drizzle-orm";
import { createEntity } from "tooling/factories/create";
import { createRepoEntity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  evidenceBinding,
  factKey,
  manualEntry,
  recordKey,
  scopeDirty,
  scopeState,
} from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
  sourceTransactionRecord,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import { ingestRetailerCapture } from "~/server/domains/purchase-import/operations/ingest-retailer-capture";
import { memberImportWorld } from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { orderEventKey } from "~/server/domains/purchase-import/repo/order-evidence";
import { recordSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-transaction-record";
import { decideStatement } from "~/server/domains/transaction-import/repo/statement-decisions";
import { readRetailerShortlist } from "~/server/domains/work/repo/retailer-shortlist";
import { decide, reconcileNow, runProductionKernel } from "~/server/kernel/api";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

describe("retailer shortlist and durable retailer capture intake", () => {
  const ctx = withTestDb();

  it("ranks retailers with unitemized Purchases, filters by orderEvidence, and excludes itemized Purchases", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Buyer",
      kind: "member",
    });
    const bigRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Hardware Supply",
      website: "https://hardware.example.test",
      orderEvidence: "online_account",
      agentHints: {
        ordersListUrl: "https://hardware.example.test/account/orders",
      },
    });
    const smallRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Bookshop",
      website: "https://books.example.test",
      orderEvidence: "online_account",
    });
    const cafeRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Corner Cafe",
      orderEvidence: "receipt_only",
    });
    const utilityVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Power Utility",
      orderEvidence: "not_expected",
    });

    const hardwareAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: bigRetailer.id,
      ledgerPartyId: member.id,
    });

    // Big retailer: 1 unitemized Purchase ($120.00) + 1 already-itemized Purchase (excluded).
    const openBig = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: bigRetailer.id,
      date: "2026-10-05",
      orderId: "SYN-HW-100",
      displayLabel: "Synthetic hardware charge",
      itemizationExpectation: "required",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: openBig.id,
      name: "Synthetic lump sum charge",
      date: "2026-10-05",
      cost: 12_000n,
      economicRole: "vendor",
      lineKind: "principal",
      costType: "materials",
      lineBasis: "allocation",
    });

    const itemizedBig = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: bigRetailer.id,
      date: "2026-10-06",
      orderId: "SYN-HW-101",
      itemizationExpectation: "required",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: itemizedBig.id,
      name: "Synthetic brass hinges",
      date: "2026-10-06",
      cost: 4_500n,
      economicRole: "vendor",
      lineKind: "principal",
      costType: "materials",
      lineBasis: "item_line",
    });

    // Small retailer: 2 unitemized Purchases ($30 + $20 = $50), newer date.
    for (const [orderId, date, amount] of [
      ["SYN-BK-1", "2026-10-12", 30],
      ["SYN-BK-2", "2026-10-15", 20],
    ] as const) {
      const p = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: smallRetailer.id,
        date,
        orderId,
        itemizationExpectation: "required",
      });
      await insertWithShortcode(ctx.db, "expense", {
        purchaseId: p.id,
        name: `Synthetic bookshop charge ${orderId}`,
        date,
        cost: BigInt(amount * 100),
        economicRole: "vendor",
        lineKind: "principal",
        costType: "materials",
        lineBasis: "allocation",
      });
    }

    // Receipt-only retailer: $80 unitemized (excluded unless includeReceiptOnly).
    const openCafe = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: cafeRetailer.id,
      date: "2026-10-10",
      itemizationExpectation: "required",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: openCafe.id,
      name: "Synthetic cafe charge",
      date: "2026-10-10",
      cost: 8_000n,
      economicRole: "vendor",
      lineKind: "principal",
      costType: "services",
      lineBasis: "allocation",
    });

    // Not-expected vendor: always excluded.
    const openUtility = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: utilityVendor.id,
      date: "2026-10-11",
      itemizationExpectation: "required",
    });
    await insertWithShortcode(ctx.db, "expense", {
      purchaseId: openUtility.id,
      name: "Synthetic utility bill",
      date: "2026-10-11",
      cost: 20_000n,
      economicRole: "vendor",
      lineKind: "principal",
      costType: "services",
      lineBasis: "allocation",
    });

    // Default order: unitemized_amount, online_account / null only.
    const byAmount = await readRetailerShortlist(ctx.db, {
      includeReceiptOnly: false,
      order: "unitemized_amount",
      limit: 20,
      ordersPerRetailer: 10,
    });
    expect(byAmount.totalRetailers).toBe(2);
    expect(byAmount.totalOpenPurchases).toBe(3);
    expect(byAmount.totalOpenAmount).toBe(170);
    expect(byAmount.retailers.map((r) => r.vendorId)).toEqual([
      bigRetailer.shortcode,
      smallRetailer.shortcode,
    ]);
    expect(byAmount.retailers[0]).toMatchObject({
      vendorId: bigRetailer.shortcode,
      vendorName: "Synthetic Hardware Supply",
      website: "https://hardware.example.test",
      ordersListUrl: "https://hardware.example.test/account/orders",
      orderEvidence: "online_account",
      openPurchaseCount: 1,
      openTotalAmount: 120,
      accounts: [
        { id: hardwareAccount.shortcode, memberName: "Synthetic Buyer" },
      ],
    });
    expect(byAmount.retailers[0]?.purchases).toEqual([
      expect.objectContaining({
        purchaseId: openBig.shortcode,
        amount: 120,
        orderNumber: "SYN-HW-100",
      }),
    ]);

    // Order by open_count puts smallRetailer (2 open) ahead of bigRetailer (1 open).
    const byCount = await readRetailerShortlist(ctx.db, {
      includeReceiptOnly: false,
      order: "open_count",
      limit: 20,
      ordersPerRetailer: 10,
    });
    expect(byCount.retailers.map((r) => r.vendorId)).toEqual([
      smallRetailer.shortcode,
      bigRetailer.shortcode,
    ]);

    // includeReceiptOnly brings in cafeRetailer while still excluding not_expected.
    const withReceiptOnly = await readRetailerShortlist(ctx.db, {
      includeReceiptOnly: true,
      order: "unitemized_amount",
      limit: 20,
      ordersPerRetailer: 10,
    });
    expect(withReceiptOnly.retailers.map((r) => r.vendorId)).toEqual([
      bigRetailer.shortcode,
      cafeRetailer.shortcode,
      smallRetailer.shortcode,
    ]);

    // vendorIds filter restricts to requested retailers.
    const filtered = await readRetailerShortlist(ctx.db, {
      vendorIds: [parseShortcodeFor("vendor", smallRetailer.shortcode)],
      includeReceiptOnly: false,
      order: "most_recent",
      limit: 20,
      ordersPerRetailer: 1,
    });
    expect(filtered.totalRetailers).toBe(1);
    expect(filtered.retailers[0]?.purchases).toHaveLength(1);
    expect(filtered.retailers[0]?.purchases[0]?.orderNumber).toBe("SYN-BK-2");
  });

  it("durably ingests retailer captures without inline settlement, replays idempotently, and converges asynchronously", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
    });
    const retailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Outdoors Co",
      orderEvidence: "online_account",
    });
    const otherRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Other Retailer",
      orderEvidence: "online_account",
    });
    const retailerAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: retailer.id,
      ledgerPartyId: member.id,
    });
    const wrongAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: otherRetailer.id,
      ledgerPartyId: member.id,
    });

    const capturePayload = ingestRetailerCaptureInput.parse({
      orders: [
        {
          vendorId: parseShortcodeFor("vendor", retailer.shortcode),
          vendorAccountId: parseShortcodeFor(
            "vendorAccount",
            retailerAccount.shortcode,
          ),
          source: {
            externalKey: "synthetic-outdoors:ORD-CAP-7741",
          },
          orderId: "ORD-CAP-7741",
          orderedAt: "2026-10-14",
          currency: "USD",
          printedGrandTotal: 64.5,
          lines: [
            {
              title: "Synthetic Headlamp",
              amount: 49.5,
              lineKind: "principal" as const,
              costType: "tools" as const,
            },
            {
              title: "Synthetic Shipping",
              amount: 15,
              lineKind: "shipping" as const,
              costType: "services" as const,
            },
          ],
          payments: [
            {
              amount: 64.5,
              chargedAt: "2026-10-14T12:00:00Z",
              tender: "card" as const,
              cardLastFour: "4242",
            },
          ],
        },
      ],
    });

    // Mismatched VendorAccount is rejected before writing any evidence.
    await expect(
      ingestRetailerCapture(ctx.db, ctx.actor, member.id as LedgerPartyId, {
        orders: [
          {
            ...capturePayload.orders[0]!,
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              wrongAccount.shortcode,
            ),
          },
        ],
      }),
    ).rejects.toThrow(/does not belong to Vendor/);

    const q = repositoryQueries(ctx.db);
    expect(await q.select().from(sourceOrderObservation)).toHaveLength(0);

    // First intake: durably appends SourceOrderObservation and enqueues dirty scopes
    // without synchronously creating or settling a Purchase inline.
    const first = await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      capturePayload,
    );
    expect(first.ingestedCount).toBe(1);
    expect(first.replayedCount).toBe(0);
    expect(first.queuedScopes).toBeGreaterThanOrEqual(1);
    expect(first.items).toEqual([
      expect.objectContaining({
        externalKey: "synthetic-outdoors:ORD-CAP-7741",
        orderId: "ORD-CAP-7741",
        vendorId: retailer.shortcode,
        status: "ingested",
      }),
    ]);

    expect(
      await q
        .select()
        .from(purchase)
        .where(and(eq(purchase.vendorId, retailer.id), notDeleted(purchase))),
    ).toHaveLength(0);
    expect(
      await q
        .select()
        .from(scopeDirty)
        .where(eq(scopeDirty.scopeKind, "purchaseEvent")),
    ).not.toHaveLength(0);

    // Identical replay is idempotent: zero duplicate observations.
    const replay = await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      capturePayload,
    );
    expect(replay.ingestedCount).toBe(0);
    expect(replay.replayedCount).toBe(1);
    expect(replay.items[0]?.status).toBe("replayed");
    expect(replay.items[0]?.checksum).toBe(first.items[0]?.checksum);
    expect(await q.select().from(sourceOrderObservation)).toHaveLength(1);

    // Async kernel convergence materializes the itemized Purchase + Expenses.
    const converged = await runProductionKernel(ctx.db, { budgetMs: 15_000 });
    expect(converged.ran).toBeGreaterThan(0);

    const [booked] = await q
      .select()
      .from(purchase)
      .where(and(eq(purchase.vendorId, retailer.id), notDeleted(purchase)));
    expect(booked).toMatchObject({
      vendorId: retailer.id,
      vendorAccountId: retailerAccount.id,
      orderId: "ORD-CAP-7741",
      date: "2026-10-14",
    });

    const lines = await q
      .select({
        name: expense.name,
        cost: expense.cost,
        lineKind: expense.lineKind,
        lineBasis: expense.lineBasis,
      })
      .from(expense)
      .where(and(eq(expense.purchaseId, booked!.id), notDeleted(expense)));
    expect(lines).toHaveLength(2);
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "Synthetic Headlamp",
          cost: 4950n,
          lineKind: "principal",
          lineBasis: "item_line",
        }),
        expect.objectContaining({
          name: "Synthetic Shipping",
          cost: 1500n,
          lineKind: "shipping",
          lineBasis: "item_line",
        }),
      ]),
    );
    // Double-check vendor row was untouched.
    expect(
      (await q.select().from(vendor).where(eq(vendor.id, retailer.id))).length,
    ).toBe(1);
  });

  async function seedStatementBackedPurchase(opts: {
    amount: number;
    merchant: string;
    date: string;
    cardLastFour?: string;
    householdAccount?: boolean;
    jointAuthorizedUser?: boolean;
    withBaseline?: boolean;
    spendingCategoryName?: string;
  }) {
    const kernel = buildKernelContext(ctx.db, ctx.actor.userId);
    const { party: member, vendor: seller } = await memberImportWorld(
      ctx.db,
      ctx.actor,
      { vendor: { name: opts.merchant, orderEvidence: "online_account" } },
    );
    const q = repositoryQueries(ctx.db);
    const householdEntity = opts.householdAccount
      ? await createEntity(kernel, "ledgerParty", {
          name: "Synthetic Household",
          kind: "household",
        })
      : null;
    const secondMember = opts.jointAuthorizedUser
      ? await createEntity(kernel, "ledgerParty", {
          name: "Synthetic Partner",
          kind: "member",
        })
      : null;
    const vendorAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: seller.id,
      ledgerPartyId: member.id,
    });
    const account = (
      await createRepoEntity(ctx, "financialAccount", {
        name: "Synthetic Card",
        ledgerPartyId: parseShortcodeFor(
          "ledgerParty",
          householdEntity?.id ?? member.shortcode,
        ),
        ...(opts.householdAccount
          ? {
              primaryCardholderId: parseShortcodeFor(
                "ledgerParty",
                member.shortcode,
              ),
              ...(secondMember
                ? {
                    authorizedUsers: [
                      {
                        ledgerPartyId: parseShortcodeFor(
                          "ledgerParty",
                          secondMember.id,
                        ),
                        validFrom: null,
                        validTo: null,
                      },
                    ],
                  }
                : {}),
            }
          : {}),
        ...(opts.cardLastFour
          ? {
              identity: {
                kind: "credit_card" as const,
                network: "visa" as const,
              },
              cardNumbers: [
                {
                  last4: opts.cardLastFour,
                  kind: "primary" as const,
                  validFrom: null,
                  validTo: null,
                  note: null,
                },
              ],
            }
          : {}),
      })
    ).output;
    const createdCategory = await createEntity(kernel, "spendingCategory", {
      name: opts.spendingCategoryName ?? "Shopping",
    });
    const providerTxId = `syn-tx-${crypto.randomUUID()}`;
    await recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "synthetic-statement.csv",
          fingerprint: `syn-fp-${crypto.randomUUID()}`,
          dateKind: "transaction",
          rowCountDeclared: null,
          notes: null,
        },
        rows: [
          {
            accountDescriptor: "Synthetic Card",
            statementDate: opts.date,
            providerAmount: -opts.amount,
            merchant: opts.merchant,
            rawDescription: opts.merchant.toUpperCase(),
            sourceCategory: "Shopping",
            providerTransactionId: providerTxId,
            providerAccountId: "synthetic-card",
            providerData: { id: providerTxId, account_id: "synthetic-card" },
            providerStatus: "posted",
            providerNotes: null,
            rowPosition: 1,
          },
        ],
      }),
      ctx.actor,
    );
    const [obs] = await q.select().from(sourceTransactionRecord);
    const booked = await decideStatement(
      ctx.db,
      ctx.actor,
      statementDecisionInput.parse({
        observationId: obs!.shortcode,
        accountId: account.id,
        application: {
          action: "book",
          kindOverride: "purchase",
        },
      }),
    );
    expect(booked.status).toBe("applied");

    const [p] = await q.select().from(purchase).where(notDeleted(purchase));
    const [tx] = await q
      .select()
      .from(financialTransaction)
      .where(notDeleted(financialTransaction));
    if (opts.spendingCategoryName && tx) {
      await decide(ctx.db, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: `purchaseEvent:${tx.id}`,
          field: "spendingCategoryId",
          value: createdCategory.id,
        },
      ]);
      await reconcileNow(ctx.db, [{ kind: "purchaseEvent", key: tx.id }]);
    }
    const [lump] = await q.select().from(expense).where(notDeleted(expense));
    const [alloc] = await q
      .select()
      .from(financialTransactionAllocation)
      .where(notDeleted(financialTransactionAllocation));

    if (opts.withBaseline && p && tx && lump) {
      const [owner] = await q
        .select({ naturalKey: recordKey.naturalKey })
        .from(recordKey)
        .where(
          and(
            eq(recordKey.scopeKind, "purchaseEvent"),
            eq(recordKey.scopeKey, tx.id),
            eq(recordKey.entityId, lump.id),
          ),
        );
      const [snapshot] = await q
        .insert(manualEntry)
        .values({
          entity: "expense",
          userId: ctx.actor.userId,
          payload: {
            purchaseEvent: tx.id,
            acceptedScope: { kind: "purchaseEvent", key: tx.id },
            table: "Expense",
            naturalKey: owner!.naturalKey,
            values: {
              purchaseId: p.id,
              name: lump.name,
              date: lump.date,
              lineKind: lump.lineKind,
              lineBasis: "allocation",
              economicRole: lump.economicRole,
              costType: lump.costType,
              cost: String(lump.cost),
              spendingCategoryId: lump.spendingCategoryId,
              future: false,
            },
          },
        })
        .returning({ id: manualEntry.id });
      await q.insert(factKey).values({
        key: `purchaseEvent:${tx.id}`,
        factKind: "manualEntry",
        factId: snapshot!.id,
      });
      await q.insert(evidenceBinding).values({
        scopeKind: "purchaseEvent",
        scopeKey: tx.id,
        factKind: "manualEntry",
        factId: snapshot!.id,
        eventKey: lump.id,
        basis: "baseline",
      });
    }

    const productFixture = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Widget" }),
      ctx.actor,
    );

    return {
      member: member!,
      vendor: seller!,
      vendorAccount,
      p: p!,
      tx: tx!,
      lump: lump!,
      alloc: alloc!,
      product: productFixture,
    };
  }

  it("itemizes an existing statement-backed Purchase with explicit productResolutions, preserves charge/allocations/attributions, and replays without duplicates", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
      alloc,
      product,
    } = await seedStatementBackedPurchase({
      amount: 64.5,
      merchant: "Synthetic Gear Supply",
      date: "2026-10-14",
      cardLastFour: "4242",
    });
    const q = repositoryQueries(ctx.db);

    const payload = ingestRetailerCaptureInput.parse({
      orders: [
        {
          vendorId: parseShortcodeFor("vendor", seller.shortcode),
          vendorAccountId: parseShortcodeFor(
            "vendorAccount",
            vendorAccount.shortcode,
          ),
          targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
          source: { externalKey: "gear:ORD-ITEM-1" },
          orderId: "ORD-ITEM-1",
          orderedAt: "2026-10-14",
          currency: "USD",
          printedGrandTotal: 64.5,
          lines: [
            {
              title: "Synthetic Widget",
              amount: 49.5,
              lineKind: "principal",
              costType: "tools",
            },
            {
              title: "Synthetic Shipping",
              amount: 15,
              lineKind: "shipping",
              costType: "services",
            },
          ],
          payments: [
            {
              amount: 64.5,
              chargedAt: "2026-10-14T12:00:00Z",
              tender: "card",
              cardLastFour: "4242",
            },
          ],
          productResolutions: [
            { kind: "existing", lineIndex: 0, productId: product.id },
          ],
        },
      ],
    });

    const first = await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      payload,
    );
    expect(first.ingestedCount).toBe(1);
    expect(first.replayedCount).toBe(0);
    expect(first.recordedDecisionCount).toBe(3);
    expect(first.queuedScopes).toBeGreaterThanOrEqual(3);
    expect(first.reconciledScopes).toBe(0);
    expect(first.ledgerChangesApplied).toBe(false);

    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const livePurchases = await q
      .select()
      .from(purchase)
      .where(notDeleted(purchase));
    expect(livePurchases).toHaveLength(1);
    expect(livePurchases[0]).toMatchObject({
      id: p.id,
      orderId: "ORD-ITEM-1",
      statedTotal: 6450n,
      vendorAccountId: vendorAccount.id,
    });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(2);
    expect(liveExpenses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "Synthetic Widget",
          cost: 4950n,
          lineKind: "principal",
          lineBasis: "item_line",
          productId: product.entityId,
        }),
        expect.objectContaining({
          name: "Synthetic Shipping",
          cost: 1500n,
          lineKind: "shipping",
          lineBasis: "item_line",
          productId: null,
        }),
      ]),
    );
    expect(liveExpenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n)).toBe(
      6450n,
    );

    const liveAllocations = await q
      .select()
      .from(financialTransactionAllocation)
      .where(notDeleted(financialTransactionAllocation));
    expect(liveAllocations).toHaveLength(1);
    expect(liveAllocations[0]).toMatchObject({
      id: alloc.id,
      purchaseId: p.id,
      transactionId: tx.id,
      amountMinor: 6450n,
    });

    const liveAttributions = await q
      .select()
      .from(expenseAttribution)
      .where(notDeleted(expenseAttribution));
    expect(liveAttributions).toHaveLength(2);
    expect(
      liveAttributions.every(
        (row) => row.role === "beneficiary" && row.ledgerPartyId === member.id,
      ),
    ).toBe(true);

    const openPurchaseEventGaps = (
      await q
        .select()
        .from(scopeState)
        .where(eq(scopeState.scopeKind, "purchaseEvent"))
    ).filter((s) => s.gaps.length > 0);
    expect(openPurchaseEventGaps).toEqual([]);

    // Replaying the same capture does not create duplicate observations, lines, purchases, or allocations.
    const replay = await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      payload,
    );
    expect(replay.ingestedCount).toBe(0);
    expect(replay.replayedCount).toBe(1);
    expect(replay.recordedDecisionCount).toBe(0);
    expect(replay.queuedScopes).toBe(0);
    expect(replay.reconciledScopes).toBe(0);
    expect(replay.ledgerChangesApplied).toBe(false);

    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    expect(await q.select().from(sourceOrderObservation)).toHaveLength(1);
    expect(
      await q.select().from(purchase).where(notDeleted(purchase)),
    ).toHaveLength(1);
    expect(
      await q.select().from(expense).where(notDeleted(expense)),
    ).toHaveLength(2);
    expect(
      await q
        .select()
        .from(financialTransactionAllocation)
        .where(notDeleted(financialTransactionAllocation)),
    ).toHaveLength(1);
  });

  it("supersedes a prior kind=new line decision and createProduct observation when a capture supplies an explicit existing Product resolution", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
      alloc,
      product,
    } = await seedStatementBackedPurchase({
      amount: 50,
      merchant: "Synthetic Gear Supply",
      date: "2026-10-14",
      cardLastFour: "4242",
    });
    const q = repositoryQueries(ctx.db);

    const baseOrder = {
      vendorId: parseShortcodeFor("vendor", seller.shortcode),
      vendorAccountId: parseShortcodeFor(
        "vendorAccount",
        vendorAccount.shortcode,
      ),
      targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
      source: { externalKey: "gear:ORD-SUP-1" },
      orderId: "ORD-SUP-1",
      orderedAt: "2026-10-14",
      currency: "USD",
      printedGrandTotal: 50,
      lines: [
        {
          title: "Synthetic Widget",
          amount: 50,
          lineKind: "principal" as const,
          costType: "tools" as const,
        },
      ],
      payments: [
        {
          amount: 50,
          chargedAt: "2026-10-14T12:00:00Z",
          tender: "card" as const,
          cardLastFour: "4242",
        },
      ],
    };

    // Initial capture asks for a new Product and leaves a stale line:<stableLineId> = { kind: "new" } decision.
    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            ...baseOrder,
            productResolutions: [{ kind: "new", lineIndex: 0 }],
          },
        ],
      }),
    );
    const [firstObs] = await q.select().from(sourceOrderObservation);
    const stableLineId = firstObs!.productBindings[0]!.stableLineId!;
    const event = orderEventKey(firstObs!);
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `purchaseEvent:${event}`,
        field: `line:${stableLineId}`,
        value: { kind: "new" },
        scopes: [
          { kind: "purchaseEvent", key: event },
          { kind: "purchaseEvent", key: tx.id },
        ],
      },
    ]);
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const [blockedState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(blockedState?.gaps.map((g) => g.cause)).toContain(
      "purchaseEvent.order.reviewed-product-identity-accepted-item",
    );

    // Follow-up capture supplies an explicit existing Product resolution (even without repeating payments).
    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            ...baseOrder,
            source: { externalKey: "gear:ORD-SUP-1-resolved" },
            payments: [],
            productResolutions: [
              { kind: "existing", lineIndex: 0, productId: product.id },
            ],
          },
        ],
      }),
    );
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]).toMatchObject({
      name: "Synthetic Widget",
      cost: 5000n,
      lineBasis: "item_line",
      productId: product.entityId,
    });

    const liveAllocations = await q
      .select()
      .from(financialTransactionAllocation)
      .where(notDeleted(financialTransactionAllocation));
    expect(liveAllocations).toHaveLength(1);
    expect(liveAllocations[0]?.id).toBe(alloc.id);

    const [resolvedState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(resolvedState?.gaps).toEqual([]);
  });

  it("routes a payment-free targeted capture without creating a duplicate Purchase, holds until payment proof arrives, and itemizes without a bank-charge gap once matched", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
      alloc,
      product,
    } = await seedStatementBackedPurchase({
      amount: 50,
      merchant: "Synthetic Gear Supply",
      date: "2026-10-14",
      cardLastFour: "4242",
    });
    const q = repositoryQueries(ctx.db);

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              vendorAccount.shortcode,
            ),
            targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
            source: { externalKey: "gear:ORD-NOPAY-1" },
            orderId: "ORD-NOPAY-1",
            orderedAt: "2026-10-14",
            currency: "USD",
            printedGrandTotal: 50,
            lines: [
              {
                title: "Synthetic Widget",
                amount: 50,
                lineKind: "principal",
                costType: "tools",
              },
            ],
            payments: [],
            productResolutions: [
              { kind: "existing", lineIndex: 0, productId: product.id },
            ],
          },
        ],
      }),
    );

    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    // No duplicate unbacked Purchase is created, and no false duplicate-order hold appears.
    const livePurchasesBefore = await q
      .select()
      .from(purchase)
      .where(notDeleted(purchase));
    expect(livePurchasesBefore).toHaveLength(1);
    expect(livePurchasesBefore[0]?.id).toBe(p.id);

    const gapsBefore = (
      await q
        .select()
        .from(scopeState)
        .where(eq(scopeState.scopeKind, "purchaseEvent"))
    ).flatMap((s) => s.gaps.map((g) => g.cause));
    expect(gapsBefore).not.toContain(
      "purchaseEvent.order.whether-order-records-same",
    );
    expect(gapsBefore).not.toContain("purchaseEvent.order.bank-charge");

    // Without printed payment evidence or an explicit same-payment decision, the
    // settled aggregate stays held for settlement proof.
    const expensesBefore = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(expensesBefore).toHaveLength(1);
    expect(expensesBefore[0]?.lineBasis).toBe("allocation");

    // Once the order is explicitly linked to the posted bank charge, it itemizes in
    // place with no duplicate Purchase and no bank-charge gap.
    const [obs] = await q.select().from(sourceOrderObservation);
    await decide(ctx.db, ctx.actor, [
      {
        channel: "identity",
        kind: "same",
        subject: orderEventKey(obs!),
        field: `financialTransaction:${tx.id}`,
        scopes: [{ kind: "purchaseEvent", key: tx.id }],
      },
    ]);
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const livePurchases = await q
      .select()
      .from(purchase)
      .where(notDeleted(purchase));
    expect(livePurchases).toHaveLength(1);
    expect(livePurchases[0]).toMatchObject({
      id: p.id,
      orderId: "ORD-NOPAY-1",
      statedTotal: 5000n,
    });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]).toMatchObject({
      name: "Synthetic Widget",
      cost: 5000n,
      lineBasis: "item_line",
      productId: product.entityId,
    });

    const liveAllocations = await q
      .select()
      .from(financialTransactionAllocation)
      .where(notDeleted(financialTransactionAllocation));
    expect(liveAllocations).toHaveLength(1);
    expect(liveAllocations[0]).toMatchObject({
      id: alloc.id,
      purchaseId: p.id,
      transactionId: tx.id,
      amountMinor: 5000n,
    });

    const openPurchaseEventGaps = (
      await q
        .select()
        .from(scopeState)
        .where(eq(scopeState.scopeKind, "purchaseEvent"))
    ).filter((s) => s.gaps.length > 0);
    expect(openPurchaseEventGaps).toEqual([]);
  });

  it("matches and itemizes a statement-backed Purchase paid on a sole-access household credit card", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
      alloc,
      product,
    } = await seedStatementBackedPurchase({
      amount: 50,
      merchant: "Synthetic Gear Supply",
      date: "2026-10-14",
      cardLastFour: "4242",
      householdAccount: true,
    });
    const q = repositoryQueries(ctx.db);

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              vendorAccount.shortcode,
            ),
            targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
            source: { externalKey: "gear:ORD-HH-1" },
            orderId: "ORD-HH-1",
            orderedAt: "2026-10-14",
            currency: "USD",
            printedGrandTotal: 50,
            lines: [
              {
                title: "Synthetic Widget",
                amount: 50,
                lineKind: "principal",
                costType: "tools",
              },
            ],
            payments: [
              {
                amount: 50,
                chargedAt: "2026-10-14T12:00:00Z",
                tender: "card",
                cardLastFour: "4242",
              },
            ],
            productResolutions: [
              { kind: "existing", lineIndex: 0, productId: product.id },
            ],
          },
        ],
      }),
    );

    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]).toMatchObject({
      name: "Synthetic Widget",
      cost: 5000n,
      lineBasis: "item_line",
      productId: product.entityId,
    });

    const liveAllocations = await q
      .select()
      .from(financialTransactionAllocation)
      .where(notDeleted(financialTransactionAllocation));
    expect(liveAllocations).toHaveLength(1);
    expect(liveAllocations[0]).toMatchObject({
      id: alloc.id,
      purchaseId: p.id,
      transactionId: tx.id,
      amountMinor: 5000n,
    });

    const [txState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(txState?.gaps).toEqual([]);
  });

  it("refuses to auto-itemize on cross-member authority conflicts", async () => {
    const crossMember = await seedStatementBackedPurchase({
      amount: 50,
      merchant: "Synthetic Gear Supply",
      date: "2026-10-14",
      cardLastFour: "4242",
    });
    const otherMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Other Member",
      kind: "member",
    });
    const q = repositoryQueries(ctx.db);

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      otherMember.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", crossMember.vendor.shortcode),
            targetPurchaseId: parseShortcodeFor(
              "purchase",
              crossMember.p.shortcode,
            ),
            source: { externalKey: "gear:ORD-CROSS-1" },
            orderId: "ORD-CROSS-1",
            orderedAt: "2026-10-14",
            currency: "USD",
            printedGrandTotal: 50,
            lines: [
              {
                title: "Synthetic Widget",
                amount: 50,
                lineKind: "principal",
                costType: "tools",
              },
            ],
            payments: [
              {
                amount: 50,
                chargedAt: "2026-10-14T12:00:00Z",
                tender: "card",
                cardLastFour: "4242",
              },
            ],
            productResolutions: [
              {
                kind: "existing",
                lineIndex: 0,
                productId: crossMember.product.id,
              },
            ],
          },
        ],
      }),
    );
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const crossExpenses = await q
      .select()
      .from(expense)
      .where(
        and(eq(expense.purchaseId, crossMember.p.id), notDeleted(expense)),
      );
    expect(crossExpenses).toHaveLength(1);
    expect(crossExpenses[0]?.lineBasis).toBe("allocation");

    const [crossState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, crossMember.tx.id),
        ),
      );
    expect(crossState?.gaps.length).toBeGreaterThan(0);
  });

  it("refuses to auto-itemize when payment-free capture total mismatches the posted bank charge", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
      product,
    } = await seedStatementBackedPurchase({
      amount: 50,
      merchant: "Synthetic Gear Supply",
      date: "2026-10-14",
      cardLastFour: "4242",
    });
    const q = repositoryQueries(ctx.db);

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              vendorAccount.shortcode,
            ),
            targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
            source: { externalKey: "gear:ORD-MISMATCH-1" },
            orderId: "ORD-MISMATCH-1",
            orderedAt: "2026-10-14",
            currency: "USD",
            printedGrandTotal: 60,
            lines: [
              {
                title: "Synthetic Widget",
                amount: 60,
                lineKind: "principal",
                costType: "tools",
              },
            ],
            payments: [],
            productResolutions: [
              { kind: "existing", lineIndex: 0, productId: product.id },
            ],
          },
        ],
      }),
    );
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]?.lineBasis).toBe("allocation");

    const [txState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(txState?.gaps.length).toBeGreaterThan(0);
  });

  it("holds baseline-protected Purchases when itemizing would drop the aggregate effective spending category", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
      product,
    } = await seedStatementBackedPurchase({
      amount: 50,
      merchant: "Synthetic Gear Supply",
      date: "2026-10-14",
      cardLastFour: "4242",
      withBaseline: true,
    });
    const q = repositoryQueries(ctx.db);
    const [shopping] = await q
      .select({ id: spendingCategory.id })
      .from(spendingCategory)
      .where(
        and(
          eq(spendingCategory.name, "Shopping"),
          notDeleted(spendingCategory),
        ),
      );
    // `food_retail` supplies a vendor default only to unlinked aggregates
    // (`productId IS NULL`); linking an uncategorized Product drops the
    // effective spending category, so Cubby must hold the split for review.
    await q
      .update(vendor)
      .set({
        spendingProfile: "food_retail",
        defaultSpendingCategoryId: shopping!.id,
      })
      .where(eq(vendor.id, seller.id));

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              vendorAccount.shortcode,
            ),
            targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
            source: { externalKey: "gear:ORD-BASE-1" },
            orderId: "ORD-BASE-1",
            orderedAt: "2026-10-14",
            currency: "USD",
            printedGrandTotal: 50,
            lines: [
              {
                title: "Synthetic Widget",
                amount: 50,
                lineKind: "principal",
                costType: "tools",
              },
            ],
            payments: [
              {
                amount: 50,
                chargedAt: "2026-10-14T12:00:00Z",
                tender: "card",
                cardLastFour: "4242",
              },
            ],
            productResolutions: [
              { kind: "existing", lineIndex: 0, productId: product.id },
            ],
          },
        ],
      }),
    );
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]?.lineBasis).toBe("allocation");

    const [txState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(txState?.gaps.map((g) => g.cause)).toContain("kernel.held-baseline");
  });

  it("auto-itemizes balanced baseline-protected aggregate splits when total, allocations, and effective spending category are conserved", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
      alloc,
      product,
    } = await seedStatementBackedPurchase({
      amount: 50,
      merchant: "Synthetic Pet Supply",
      date: "2026-10-14",
      cardLastFour: "4242",
      withBaseline: true,
    });
    const q = repositoryQueries(ctx.db);
    const [shopping] = await q
      .select({ id: spendingCategory.id })
      .from(spendingCategory)
      .where(
        and(
          eq(spendingCategory.name, "Shopping"),
          notDeleted(spendingCategory),
        ),
      );
    await q
      .update(vendor)
      .set({
        spendingProfile: "single_category",
        defaultSpendingCategoryId: shopping!.id,
      })
      .where(eq(vendor.id, seller.id));

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              vendorAccount.shortcode,
            ),
            targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
            source: { externalKey: "pet:ORD-BASE-AUTO-1" },
            orderId: "ORD-BASE-AUTO-1",
            orderedAt: "2026-10-13",
            currency: "USD",
            printedGrandTotal: 50,
            lines: [
              {
                title: "Synthetic Kibble",
                amount: 45.69,
                lineKind: "principal",
                costType: "materials",
              },
              {
                title: "Sales tax",
                amount: 4.31,
                lineKind: "tax",
              },
            ],
            payments: [
              {
                amount: 50,
                chargedAt: "2026-10-14T12:00:00Z",
                tender: "card",
                cardLastFour: "4242",
              },
            ],
            productResolutions: [
              { kind: "existing", lineIndex: 0, productId: product.id },
            ],
          },
        ],
      }),
    );
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(2);
    expect(liveExpenses.every((row) => row.lineBasis === "item_line")).toBe(
      true,
    );
    expect(
      liveExpenses.find((row) => row.lineKind === "principal"),
    ).toMatchObject({
      name: "Synthetic Kibble",
      cost: 4569n,
      productId: product.entityId,
    });
    expect(liveExpenses.find((row) => row.lineKind === "tax")).toMatchObject({
      name: "Sales tax",
      cost: 431n,
      productId: null,
    });

    const liveAllocations = await q
      .select()
      .from(financialTransactionAllocation)
      .where(notDeleted(financialTransactionAllocation));
    expect(liveAllocations).toHaveLength(1);
    expect(liveAllocations[0]).toMatchObject({
      id: alloc.id,
      purchaseId: p.id,
      transactionId: tx.id,
      amountMinor: 5000n,
    });

    const [txState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(txState?.gaps).toEqual([]);

    // Reconciling again after an item edit must not resurrect the superseded
    // baseline allocation seed beside the itemized lines.
    const principalLine = liveExpenses.find(
      (row) => row.lineKind === "principal",
    )!;
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `expense:${principalLine.id}`,
        field: "productQuantity",
        value: 2,
      },
    ]);
    await reconcileNow(ctx.db, [{ kind: "purchaseEvent", key: tx.id }]);
    const afterReconcile = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(afterReconcile).toHaveLength(2);
    expect(afterReconcile.every((row) => row.lineBasis === "item_line")).toBe(
      true,
    );
    const [afterState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(afterState?.gaps).toEqual([]);
  });

  it("auto-itemizes balanced baseline-protected aggregate splits when both before and after are uncategorized", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
    } = await seedStatementBackedPurchase({
      amount: 12.84,
      merchant: "Synthetic Marketplace",
      date: "2026-10-14",
      cardLastFour: "4242",
      withBaseline: true,
    });
    const q = repositoryQueries(ctx.db);

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              vendorAccount.shortcode,
            ),
            targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
            source: { externalKey: "mkt:ORD-UNCAT-1" },
            orderId: "ORD-UNCAT-1",
            orderedAt: "2026-10-14",
            currency: "USD",
            printedGrandTotal: 12.84,
            lines: [
              {
                title: "Synthetic seller fee",
                amount: 12.84,
                lineKind: "principal",
                costType: "services",
              },
            ],
            payments: [
              {
                amount: 12.84,
                chargedAt: "2026-10-14T12:00:00Z",
                tender: "card",
                cardLastFour: "4242",
              },
            ],
            productResolutions: [],
          },
        ],
      }),
    );
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]).toMatchObject({
      name: "Synthetic seller fee",
      cost: 1284n,
      lineBasis: "item_line",
      spendingCategoryId: null,
    });
    const [txState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(txState?.gaps).toEqual([]);
  });

  it("carries aggregate spendingCategoryId onto product-less expense_only item lines and auto-itemizes", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
    } = await seedStatementBackedPurchase({
      amount: 40.54,
      merchant: "Synthetic Delivery Co",
      date: "2026-10-14",
      cardLastFour: "4242",
      withBaseline: true,
      spendingCategoryName: "Dining",
    });
    const q = repositoryQueries(ctx.db);
    const [dining] = await q
      .select({ id: spendingCategory.id })
      .from(spendingCategory)
      .where(
        and(eq(spendingCategory.name, "Dining"), notDeleted(spendingCategory)),
      );

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              vendorAccount.shortcode,
            ),
            targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
            source: { externalKey: "deliv:ORD-MEAL-1" },
            orderId: "ORD-MEAL-1",
            orderedAt: "2026-10-14",
            currency: "USD",
            printedGrandTotal: 40.54,
            lines: [
              {
                title: "Prepared restaurant meal — Synthetic Bistro",
                amount: 40.54,
                lineKind: "principal",
                costType: "services",
              },
            ],
            payments: [
              {
                amount: 40.54,
                chargedAt: "2026-10-14T12:00:00Z",
                tender: "card",
                cardLastFour: "4242",
              },
            ],
            productResolutions: [],
          },
        ],
      }),
    );
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]).toMatchObject({
      name: "Prepared restaurant meal — Synthetic Bistro",
      cost: 4054n,
      lineBasis: "item_line",
      productId: null,
      spendingCategoryId: dining!.id,
    });
    const [txState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(txState?.gaps).toEqual([]);
  });

  it("does not auto-match a joint household credit card with an active authorized user", async () => {
    const {
      member,
      vendor: seller,
      vendorAccount,
      p,
      tx,
      product,
    } = await seedStatementBackedPurchase({
      amount: 50,
      merchant: "Synthetic Gear Supply",
      date: "2026-10-14",
      cardLastFour: "4242",
      householdAccount: true,
      jointAuthorizedUser: true,
    });
    const q = repositoryQueries(ctx.db);

    await ingestRetailerCapture(
      ctx.db,
      ctx.actor,
      member.id as LedgerPartyId,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: parseShortcodeFor("vendor", seller.shortcode),
            vendorAccountId: parseShortcodeFor(
              "vendorAccount",
              vendorAccount.shortcode,
            ),
            targetPurchaseId: parseShortcodeFor("purchase", p.shortcode),
            source: { externalKey: "gear:ORD-JOINT-1" },
            orderId: "ORD-JOINT-1",
            orderedAt: "2026-10-14",
            currency: "USD",
            printedGrandTotal: 50,
            lines: [
              {
                title: "Synthetic Widget",
                amount: 50,
                lineKind: "principal",
                costType: "tools",
              },
            ],
            payments: [
              {
                amount: 50,
                chargedAt: "2026-10-14T12:00:00Z",
                tender: "card",
                cardLastFour: "4242",
              },
            ],
            productResolutions: [
              { kind: "existing", lineIndex: 0, productId: product.id },
            ],
          },
        ],
      }),
    );
    await runProductionKernel(ctx.db, { budgetMs: 15_000 });

    const liveExpenses = await q
      .select()
      .from(expense)
      .where(and(eq(expense.purchaseId, p.id), notDeleted(expense)));
    expect(liveExpenses).toHaveLength(1);
    expect(liveExpenses[0]?.lineBasis).toBe("allocation");

    const [txState] = await q
      .select()
      .from(scopeState)
      .where(
        and(
          eq(scopeState.scopeKind, "purchaseEvent"),
          eq(scopeState.scopeKey, tx.id),
        ),
      );
    expect(txState?.gaps.length).toBeGreaterThan(0);
  });
});
