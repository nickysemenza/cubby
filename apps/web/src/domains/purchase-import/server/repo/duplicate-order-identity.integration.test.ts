import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { type ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createExpense } from "~/domains/expense/server/repo/crud";
import {
  insertPurchaseEventRows,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { acceptedOrders } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { renameChargeOrderId } from "~/domains/purchase/server/repo/order-number-correction";
import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { recordScopeKey as recordSubject } from "~/server/ai/fields/repo/provenance-keys";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { email, expense, purchase, run } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { makeExpenseInput } from "~/server/testing/repo.fixtures";

import {
  mailSource,
  memberImport,
  memberImportWorld,
  prepareMemberImport,
  retainedMailFixture,
  type MemberImportOrder,
} from "../operations/order-import.fixtures";

const checksum = (digit: string) => digit.repeat(64);

// One order arriving as two source documents (a pre-payment notice and its
// receipt) must stay one Purchase: label-variant order ids converge, a
// same-thread Purchase is the reviewed target rather than a second Purchase,
// and an existing duplicate converges atomically without double spend.
describe("one order from two source documents", () => {
  const ctx = withTestDb();

  const candidate = (orderId: string | null): ExtractedOrderCandidate => ({
    orderId,
    orderedAt: "2026-10-01T12:00:00Z",
    merchant: "Synthetic ride merchant",
    currency: "USD",
    printedGrandTotal: 12.5,
    lines: [
      {
        title: "Synthetic fare",
        amount: 10,
        quantity: 1,
        lineKind: "principal",
      },
      { title: "Synthetic fee", amount: 2.5, quantity: 1, lineKind: "fee" },
    ],
    payments: [],
    allShipmentsDelivered: true,
  });

  async function threadMails(threadA: string, threadB: string) {
    const world = await memberImportWorld(ctx.db, ctx.actor);
    const notice = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-notice",
      threadId: threadA,
      checksum: checksum("a"),
      receivedAt: new Date("2026-10-01T13:00:00Z"),
    });
    const receipt = await retainedMailFixture(ctx.db, {
      ledgerPartyId: world.party.id,
      messageId: "synthetic-receipt",
      threadId: threadB,
      checksum: checksum("b"),
      receivedAt: new Date("2026-10-01T15:00:00Z"),
    });
    return { ...world, notice, receipt };
  }

  const liveCents = async () =>
    (
      await getDb(ctx.db)
        .select({ cost: expense.cost })
        .from(expense)
        .where(notDeleted(expense))
    ).reduce((total, row) => total + Number(row.cost ?? 0n), 0);
  const livePurchases = () =>
    getDb(ctx.db)
      .select({ shortcode: purchase.shortcode, orderId: purchase.orderId })
      .from(purchase)
      .where(isNull(purchase.deletedAt));

  it("stores the canonical order id and converges a label-variant id on it", async () => {
    const variants = [
      { printed: "Order #", key: "" },
      { printed: "  Trip ID:\u00a0#", key: "" },
      { printed: "\u2003Trip ID: 00Straße-a\uFEFF", key: "00STRASSE-A" },
      { printed: "\t##\u202f00é-2\n", key: "00É-2" },
    ];
    for (const { printed, key } of variants) {
      const { rows } = await getDb(ctx.db).execute<{ normalized: string }>(
        sql`SELECT ${normalizedOrderIdSql(sql`${printed}::text`)} AS normalized`,
      );
      expect(rows[0]?.normalized).toBe(key);
      expect(normalizeOrderKey(printed)).toBe(key);
    }
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const first = await memberImport(ctx.db, ctx.actor, {
      key: "labelled",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "labelled",
          vendorId: vendor.shortcode,
          source: {
            kind: "receipt_photo",
            externalKey: "synthetic:labelled",
            checksum: checksum("c"),
          },
          extraction: {
            status: "ready",
            candidate: candidate("Trip ID: abc-123"),
          },
        },
      ],
    });
    const second = await memberImport(ctx.db, ctx.actor, {
      key: "bare",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "bare",
          vendorId: vendor.shortcode,
          source: {
            kind: "receipt_photo",
            externalKey: "synthetic:bare",
            checksum: checksum("d"),
          },
          extraction: { status: "ready", candidate: candidate("ABC-123") },
        },
      ],
    });
    expect(second.committed.items[0]?.purchaseId).toBe(
      first.committed.items[0]?.purchaseId,
    );
    expect(await livePurchases()).toEqual([
      { shortcode: first.committed.items[0]?.purchaseId, orderId: "abc-123" },
    ]);
    expect(await liveCents()).toBe(1250);
    const weak = await memberImport(ctx.db, ctx.actor, {
      key: "missing-id",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "missing-id",
          vendorId: vendor.shortcode,
          targetPurchaseId: first.committed.items[0]!.purchaseId!,
          source: {
            kind: "receipt_photo",
            externalKey: "synthetic:missing-id",
            checksum: checksum("e"),
          },
          extraction: { status: "ready", candidate: candidate(null) },
        },
      ],
    });
    expect(weak.committed.items[0]?.purchaseId).toBe(
      first.committed.items[0]?.purchaseId,
    );
    expect(await livePurchases()).toEqual([
      { shortcode: first.committed.items[0]?.purchaseId, orderId: "abc-123" },
    ]);
    expect(await liveCents()).toBe(1250);
  });

  it("refuses a second Purchase beside a same-thread Purchase and imports into the reviewed target", async () => {
    const { vendor, notice, receipt } = await threadMails(
      "thread-1",
      "thread-1",
    );
    const noticeImport = await memberImport(ctx.db, ctx.actor, {
      key: "notice",
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: "notice",
          vendorId: vendor.shortcode,
          source: mailSource(notice),
          extraction: { status: "ready", candidate: candidate(null) },
        },
      ],
    });
    const target = noticeImport.committed.items[0]?.purchaseId;
    if (!target) throw new Error("The notice created no Purchase");
    const receiptOrder = {
      stableOrderId: "receipt",
      vendorId: vendor.shortcode,
      source: mailSource(receipt),
      extraction: {
        status: "ready" as const,
        candidate: candidate("Trip ID: XYZ-9"),
      },
    };
    await expect(
      prepareMemberImport(ctx.db, ctx.actor, {
        key: "receipt-untargeted",
        orders: [receiptOrder],
      }),
    ).rejects.toThrow(/same Email thread.*may already hold this order/);
    // The refused preparation rolls back the file_import Run it opened.
    expect(
      await getDb(ctx.db)
        .select({ id: run.id })
        .from(run)
        .where(
          eq(
            run.clientKey,
            `purchase-import:${ctx.actor.userId}:prepare:receipt-untargeted`,
          ),
        ),
    ).toEqual([]);

    const targeted = await memberImport(ctx.db, ctx.actor, {
      key: "receipt-targeted",
      defaultTrade: "other",
      orders: [{ ...receiptOrder, targetPurchaseId: target }],
    });
    expect(targeted.committed.items[0]?.purchaseId).toBe(target);
    expect(await livePurchases()).toEqual([
      { shortcode: target, orderId: "XYZ-9" },
    ]);
    expect(await liveCents()).toBe(1250);
  });

  it.each(["confirmation", "another-thread"])(
    "reviews matching itemizations across document numbers in %s",
    async (thread) => {
      const { vendor, notice, receipt } = await threadMails(
        "confirmation",
        thread,
      );
      const order = (mail: typeof notice, key: string) => ({
        stableOrderId: key,
        vendorId: vendor.shortcode,
        source: mailSource(mail),
        extraction: { status: "ready" as const, candidate: candidate(key) },
      });
      const first = await memberImport(ctx.db, ctx.actor, {
        key: "first",
        defaultTrade: "other",
        orders: [order(notice, "PO-1")],
      });
      const invoice = order(receipt, "INV-2");
      invoice.extraction.candidate.lines.reverse();
      await expect(
        prepareMemberImport(ctx.db, ctx.actor, {
          key: "duplicate",
          orders: [invoice],
        }),
      ).rejects.toThrow(/line amounts/);
      expect(await liveCents()).toBe(1250);
      const target = first.committed.items[0]?.purchaseId;
      if (!target) throw new Error("Missing first order");
      await memberImport(ctx.db, ctx.actor, {
        key: "distinct",
        defaultTrade: "other",
        orders: [{ ...invoice, distinctFromPurchases: [target] }],
      });
      expect(await liveCents()).toBe(2500);
    },
  );

  it.each([2.5, 2])(
    "preserves the paid invoice with estimated tax %s",
    async (tax) => {
      const { vendor, notice, receipt, party } = await threadMails(
        "po",
        "invoice",
      );
      const book = async (
        mail: typeof notice,
        key: string,
        distinctFromPurchases?: MemberImportOrder["distinctFromPurchases"],
      ) => {
        const proposed = candidate(key);
        const amount = key === "PO-3" ? tax : 2.5;
        proposed.lines[1] = {
          title: "Tax",
          lineKind: "tax",
          amount,
          quantity: 1,
        };
        proposed.printedGrandTotal = 10 + amount;
        return bookMailOrder({
          replayKey: crypto.randomUUID(),
          stableOrderId: key,
          mail,
          vendorId: vendor.shortcode,
          candidate: proposed,
          distinctFromPurchases,
        });
      };
      const duplicate = await book(notice, "PO-3");
      const keepId = await book(receipt, "INV-4", [duplicate]);
      const base = { keepId, mergeIds: [duplicate], sourceOrder: true };
      await expect(mergePurchases(ctx.db, base, ctx.actor)).rejects.toThrow(
        /different order ids/,
      );
      const [source] = await getDb(ctx.db)
        .select()
        .from(email)
        .where(eq(email.id, notice.emailId));
      const rows = await getDb(ctx.db)
        .select({
          owner: purchase.shortcode,
          ownerId: purchase.id,
          kind: expense.lineKind,
          code: expense.shortcode,
          cost: expense.cost,
        })
        .from(expense)
        .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
        .where(notDeleted(expense));
      const reviewedDocuments = {
        evidence: {
          id: parseShortcodeFor("email", source!.shortcode),
          expectedChecksum: source!.checksum,
        },
        reason: "The invoice names this PO.",
        keepOrderId: "INV-4",
        duplicateOrderId: "PO-3",
        lines: rows
          .filter((row) => row.owner === duplicate)
          .map((row) => ({
            duplicateId: parseShortcodeFor("expense", row.code),
            duplicateCents: Number(row.cost),
            keepId: parseShortcodeFor(
              "expense",
              rows.find(
                (other) => other.owner === keepId && other.kind === row.kind,
              )!.code,
            ),
            keepCents: row.kind === "tax" ? 250 : 1000,
          })),
      };
      const card = await createRepoIdentity(ctx, "financialAccount", {
        name: "Synthetic card",
        ledgerPartyId: parseShortcodeFor("ledgerParty", party.shortcode),
        identity: { kind: "cash" },
      });
      const charge = await insertWithShortcode(ctx.db, "financialTransaction", {
        accountId: card.entityId,
        amount: 1250n,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-10-02",
        merchant: "Synthetic store",
        proofTier: "proven",
      });
      await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
        transactionId: charge.id,
        purchaseId: rows.find((row) => row.owner === keepId)!.ownerId,
        amountMinor: 1250n,
        confirmsMerchant: true,
      });
      await expect(
        mergePurchases(
          ctx.db,
          {
            ...base,
            reviewedDocuments: {
              ...reviewedDocuments,
              evidence: {
                ...reviewedDocuments.evidence,
                expectedChecksum: checksum("d"),
              },
            },
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/retained duplicate/);
      await expect(
        mergePurchases(
          ctx.db,
          {
            ...base,
            reviewedDocuments: {
              ...reviewedDocuments,
              lines: reviewedDocuments.lines.slice(1),
            },
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/every booked line/);
      expect(await liveCents()).toBe(2250 + tax * 100);
      await mergePurchases(
        ctx.db,
        { ...base, reviewedDocuments },
        {
          ...ctx.actor,
          channel: "mcp",
          agentId: "member-session:synthetic-mcp",
        },
      );
      expect(await book(notice, "PO-3")).toBe(keepId);
      const later = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        messageId: "revision",
        checksum: checksum("f"),
        threadId: "revision",
      });
      await expect(
        prepareMemberImport(ctx.db, ctx.actor, {
          key: "revision",
          orders: [
            {
              stableOrderId: "revision",
              vendorId: vendor.shortcode,
              source: mailSource(later),
              extraction: {
                status: "ready",
                candidate: {
                  ...candidate("PO-3"),
                  orderedAt: "2026-12-01T12:00:00Z",
                },
              },
            },
          ],
        }),
      ).rejects.toThrow(/accepted document/);
      expect(await liveCents()).toBe(1250);
      const [kept] = await getDb(ctx.db)
        .select()
        .from(purchase)
        .where(eq(purchase.shortcode, keepId));
      expect(kept).toMatchObject({
        date: "2026-10-01",
        statedTotal: 1250n,
        orderId: "INV-4",
      });
      expect(await livePurchases()).toEqual([
        { shortcode: keepId, orderId: "INV-4" },
      ]);
    },
  );

  async function bookMailOrder(input: {
    replayKey: string;
    stableOrderId: string;
    mail: Parameters<typeof mailSource>[0];
    vendorId: MemberImportOrder["vendorId"];
    candidate: ReturnType<typeof candidate>;
    distinctFromPurchases?: MemberImportOrder["distinctFromPurchases"];
  }) {
    const result = await memberImport(ctx.db, ctx.actor, {
      key: input.replayKey,
      defaultTrade: "other",
      orders: [
        {
          stableOrderId: input.stableOrderId,
          source: mailSource(input.mail),
          vendorId: input.vendorId,
          distinctFromPurchases: input.distinctFromPurchases,
          extraction: { status: "ready", candidate: input.candidate },
        },
      ],
    });
    return result.committed.items[0]!.purchaseId!;
  }

  it("retains the receipt's zero tax line when a subscription notice has no number", async () => {
    const { vendor, notice, receipt } = await threadMails(
      "subscription",
      "receipt",
    );
    const book = async (
      mail: typeof notice,
      key: string,
      distinctFromPurchases?: MemberImportOrder["distinctFromPurchases"],
    ) => {
      const proposed = candidate(mail === notice ? null : "R-5");
      proposed.printedGrandTotal = 10;
      proposed.lines = proposed.lines.slice(0, 1);
      if (mail === receipt) {
        proposed.orderedAt = "2026-10-04T12:00:00Z";
        proposed.lines.push({
          title: "Tax",
          lineKind: "tax",
          amount: 0,
          quantity: 1,
        });
      }
      return bookMailOrder({
        replayKey: key,
        stableOrderId: key,
        mail,
        vendorId: vendor.shortcode,
        candidate: proposed,
        distinctFromPurchases,
      });
    };
    const duplicate = await book(notice, "notice");
    const keepId = await book(receipt, "receipt", [duplicate]);
    const [source] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.id, notice.emailId));
    const rows = await getDb(ctx.db)
      .select({ code: expense.shortcode, owner: purchase.shortcode })
      .from(expense)
      .innerJoin(purchase, eq(expense.purchaseId, purchase.id))
      .where(eq(expense.cost, 1000n));
    const code = (id: string) =>
      parseShortcodeFor("expense", rows.find((row) => row.owner === id)!.code);
    await mergePurchases(
      ctx.db,
      {
        keepId,
        mergeIds: [duplicate],
        sourceOrder: true,
        reviewedDocuments: {
          evidence: {
            id: parseShortcodeFor("email", source!.shortcode),
            expectedChecksum: source!.checksum,
          },
          reason: "Same subscription term",
          keepOrderId: "R-5",
          duplicateOrderId: null,
          lines: [
            {
              duplicateId: code(duplicate),
              keepId: code(keepId),
              duplicateCents: 1000,
              keepCents: 1000,
            },
          ],
        },
      },
      { ...ctx.actor, channel: "mcp", agentId: "member-session:synthetic-mcp" },
    );
    expect(await liveCents()).toBe(1000);
    expect(await livePurchases()).toHaveLength(1);
    const preservedTax = await getDb(ctx.db)
      .select({ name: expense.name, cost: expense.cost })
      .from(expense)
      .innerJoin(purchase, eq(expense.purchaseId, purchase.id))
      .where(
        and(
          eq(purchase.shortcode, keepId),
          eq(expense.lineKind, "tax"),
          notDeleted(expense),
        ),
      );
    expect(preservedTax).toEqual([{ name: "Tax", cost: 0n }]);
  });

  it("converges an existing duplicate atomically and replays its source inertly", async () => {
    const { vendor, notice, receipt } = await threadMails(
      "thread-a",
      "thread-a",
    );
    const importOne = (
      key: string,
      mail: typeof notice,
      orderId: string | null,
      distinctFromPurchases?: MemberImportOrder["distinctFromPurchases"],
    ) =>
      memberImport(ctx.db, ctx.actor, {
        key,
        defaultTrade: "other",
        orders: [
          {
            stableOrderId: key,
            vendorId: vendor.shortcode,
            source: mailSource(mail),
            distinctFromPurchases,
            extraction: { status: "ready", candidate: candidate(orderId) },
          },
        ],
      });
    const duplicate = (await importOne("notice", notice, null)).committed
      .items[0]?.purchaseId;
    if (!duplicate) throw new Error("The notice must commit");
    // The pre-fix duplicate: the receipt imported beside the notice.
    const survivor = (
      await importOne("receipt", receipt, "Trip ID: R-1", [duplicate])
    ).committed.items[0]?.purchaseId;
    if (!survivor) throw new Error("The receipt must commit");
    expect(duplicate).not.toBe(survivor);
    expect(await liveCents()).toBe(2500);
    const [duplicateRow] = await getDb(ctx.db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.shortcode, duplicate));
    const [duplicateLine] = await getDb(ctx.db)
      .select({ id: expense.id, cost: expense.cost })
      .from(expense)
      .where(eq(expense.purchaseId, duplicateRow!.id));
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { cost: duplicateLine!.cost! + 1n },
      eq(expense.id, duplicateLine!.id),
      ctx.actor,
    );
    const changed = await getDb(ctx.db).select().from(expense);
    await expect(
      mergePurchases(
        ctx.db,
        { keepId: survivor, mergeIds: [duplicate], sourceOrder: true },
        ctx.actor,
      ),
    ).rejects.toThrow(/same amount/);
    expect(await getDb(ctx.db).select().from(expense)).toEqual(changed);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { cost: duplicateLine!.cost },
      eq(expense.id, duplicateLine!.id),
      ctx.actor,
    );

    const merged = await mergePurchases(
      ctx.db,
      { keepId: survivor, mergeIds: [duplicate], sourceOrder: true },
      ctx.actor,
    );
    const converged = merged.mergeSummary.sourceOrder!;
    expect(converged).toMatchObject({
      status: "applied",
      survivorPurchaseId: survivor,
      movedSourceOrders: 1,
    });
    expect(converged.retiredExpenseIds).toHaveLength(2);
    expect(await livePurchases()).toEqual([
      { shortcode: survivor, orderId: "R-1" },
    ]);
    expect(await liveCents()).toBe(1250);
    const [kept] = await getDb(ctx.db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.shortcode, survivor));
    expect(
      await getDb(ctx.db)
        .select({ purchaseId: acceptedOrders.purchaseId })
        .from(acceptedOrders),
    ).toEqual([{ purchaseId: kept?.id }, { purchaseId: kept?.id }]);

    const replay = await importOne("notice-replay", notice, null);
    expect(replay.committed.items[0]?.purchaseId).toBe(survivor);
    expect(await liveCents()).toBe(1250);
    expect(await livePurchases()).toHaveLength(1);
    await expect(
      mergePurchases(
        ctx.db,
        { keepId: survivor, mergeIds: [duplicate], sourceOrder: true },
        ctx.actor,
      ),
    ).resolves.toMatchObject({
      mergeSummary: { sourceOrder: { status: "already_applied" } },
    });
  });

  it("refuses to converge two rides from different threads when one carries no order id", async () => {
    const { vendor, notice, receipt } = await threadMails("ride-1", "ride-2");
    const ids: (string | null | undefined)[] = [];
    for (const [key, mail, orderId] of [
      ["ride-1", notice, null],
      ["ride-2", receipt, "R-2"],
    ] as const)
      ids.push(
        (
          await memberImport(ctx.db, ctx.actor, {
            key,
            defaultTrade: "other",
            orders: [
              {
                stableOrderId: key,
                vendorId: vendor.shortcode,
                source: mailSource(mail),
                extraction: { status: "ready", candidate: candidate(orderId) },
                // An equal fare is a receipt-identity candidate until named.
                ...(ids[0]
                  ? {
                      distinctFromPurchases: [
                        parseShortcodeFor("purchase", ids[0]),
                      ],
                    }
                  : {}),
              },
            ],
          })
        ).committed.items[0]?.purchaseId,
      );
    const [first, second] = ids;
    if (!first || !second) throw new Error("Both rides must commit");
    await expect(
      mergePurchases(
        ctx.db,
        {
          keepId: parseShortcodeFor("purchase", first),
          mergeIds: [parseShortcodeFor("purchase", second)],
          sourceOrder: true,
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/may be two orders/);
    expect(await liveCents()).toBe(2500);
  });

  it("refuses case and whitespace variants of one Vendor order id that several Purchases carry", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const stored = {
      case: ["AMB-1", "amb-1"],
      whitespace: ["WS-2", "WS-2 "],
    } as const;
    const owners: Record<string, string[]> = {};
    for (const [variant, [firstId, secondId]] of Object.entries(stored)) {
      const first = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: firstId,
      });
      const second = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
      });
      await withTransactionDatabase(ctx.db, async (tx) => {
        await appendDecisionFixtures(tx, ctx.actor, [
          {
            channel: "identity",
            kind: "distinct",
            subject: recordSubject("purchase", first.id),
            field: recordSubject("purchase", second.id),
          },
        ]);
        await updatePurchaseEventWhere(
          tx,
          "purchase",
          { orderId: secondId },
          eq(purchase.id, second.id),
        );
      });
      owners[variant] = [first.shortcode, second.shortcode];
    }
    const order = (key: string, orderId: string, target?: string) => ({
      stableOrderId: key,
      vendorId: vendor.shortcode,
      ...(target
        ? { targetPurchaseId: parseShortcodeFor("purchase", target) }
        : {}),
      source: {
        kind: "receipt_photo" as const,
        externalKey: `synthetic:${key}`,
        checksum: checksum("e"),
      },
      extraction: { status: "ready" as const, candidate: candidate(orderId) },
    });
    for (const [key, orderId] of [
      ["case-variant", "AMB-1"],
      ["whitespace-variant", "WS-2"],
    ] as const)
      await expect(
        prepareMemberImport(ctx.db, ctx.actor, {
          key,
          orders: [order(key, orderId)],
        }),
      ).rejects.toThrow(/Several Purchases of this Vendor carry this order ID/);
    // A reviewed target settles the ambiguity while the other owner has no lines.
    const reviewed = await memberImport(ctx.db, ctx.actor, {
      key: "reviewed-variant",
      defaultTrade: "other",
      orders: [order("reviewed-variant", "amb-1", owners.case?.[0])],
    });
    expect(reviewed.committed.items[0]?.purchaseId).toBe(owners.case?.[0]);

    const writeExpense = (orderId: string) =>
      createExpense(
        ctx.db,
        makeExpenseInput({
          name: "Synthetic order charge",
          vendor: vendor.name,
          orderId,
          date: "2026-10-01",
        }),
        ctx.actor,
      );
    await expect(writeExpense("ws-2")).rejects.toThrow(
      /already hold this spending/,
    );
    const single = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "one-1",
    });
    expect((await writeExpense(" ONE-1")).output.purchaseId).toBe(
      single.shortcode,
    );
    const other = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "two-2",
    });
    expect(
      await withTransaction(ctx.db, (tx) =>
        renameChargeOrderId(tx, other.id, "ONE-1", ctx.actor),
      ),
    ).toBe(false);
    expect(
      await withTransaction(ctx.db, (tx) =>
        renameChargeOrderId(tx, other.id, "TWO-2", ctx.actor),
      ),
    ).toBe(true);
  });
});
