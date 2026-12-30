import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import type { ItemizePurchaseRequest } from "@cubby/schemas/purchase-itemization";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { productionImageStoragePorts } from "~/domains/image/server/repo/image-storage";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import {
  browserCompanionGrant,
  browserOrderLocator,
  browserProductEvidence,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityAttachment,
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  run,
  sourceOrderObservation,
  utilityBill,
  vendorAccount,
} from "~/server/db/schema";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { coverReceipt } from "../repo/cover-receipt";
import * as orderMemory from "../repo/order-memory";
import { readUndoableWrites, recordRepairWrite } from "../repo/repair-writes";
import { itemizePurchase, type OrderReader } from "./itemize-purchase";
import {
  type Claim,
  claim,
  DAY,
  type Household,
  HOST,
  ORDER,
  pageText,
  type Reading,
  readingOf,
  receiptMailFixture,
  YES,
} from "./itemize-purchase.fixtures";
import { savedPageFixture } from "./saved-page.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("itemizing a saved order page that names no purchase", () => {
  const ctx = withTestDb();
  const {
    q,
    household,
    bankPurchase,
    stateOf,
    evidence,
    lines,
    ITEMS,
    undoWrite,
    setRepairWritesSwitch,
    orderPage,
    grantOf,
    save,
    runRow,
    agentOf,
  } = savedPageFixture(ctx);
  const { receive } = receiptMailFixture(ctx);

  /** The store's order Email, which vouches for an order nothing paid yet. */
  async function orderMail(home: Household, printedGrandTotal = 20) {
    const { emailId } = await receive(
      home,
      { id: parseEntityId("purchase", crypto.randomUUID()) },
      { linked: false },
    );
    await q()
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: home.party.id,
        emailId,
        vendorId: home.vendor.id,
        orderKey: `${home.vendor.id}/order/${ORDER}`,
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:synthetic-mailbox:synthetic-a",
        checksum: "a".repeat(64),
        contentFingerprint: "b".repeat(64),
        productBindings: [],
        extraction: {
          status: "ready",
          candidate: {
            orderId: ORDER,
            orderedAt: DAY,
            merchant: home.vendor.name,
            currency: "USD",
            printedGrandTotal,
            lines: [],
            payments: [],
          },
        },
      });
  }

  type Options = {
    enrichOnly?: true;
    authority?: "member" | "passive";
    fingerprint?: string;
    page?: Partial<BrowserCommandObservation>;
    reading?: Reading;
    purchaseShortcodes?: PurchaseShortcode[];
    /** Happens while the second reader reads. */
    meanwhile?: () => Promise<unknown>;
  };
  async function saved(home: Household, options: Options = {}) {
    const { runId } = await save(await grantOf(home), {
      authority: options.authority ?? "passive",
      ...(options.enrichOnly && { enrichOnly: true }),
      purchaseShortcodes: options.purchaseShortcodes ?? [],
      ...(options.fingerprint && { fingerprint: options.fingerprint }),
      observation: orderPage(options.page),
    });
    const { pageRef, generation } = await agentOf(runId);
    const read = vi.fn<OrderReader>(async () => {
      await options.meanwhile?.();
      return readingOf(options.reading);
    });
    const itemize = (change: Partial<ItemizePurchaseRequest> = {}) =>
      itemizePurchase(
        ctx.db,
        { ...ctx.actor, writeSource: "pi_repair" },
        (db, work) =>
          withTransactionDatabase(db, (tx) =>
            work(tx, { runId: parseEntityId("run", runId), generation }),
          ),
        { requestKey: "items", pageRef, order: claim, ...change },
        {
          read,
          pair: async (claimed) =>
            claimed.map((_, at) => ({ a: at + 1, b: at + 1 })),
        },
      );
    const finish = () =>
      q()
        .update(run)
        .set({ status: "completed" })
        .where(eq(run.id, parseEntityId("run", runId)));
    return { runId, itemize, read, finish };
  }
  const appliedTo = async (
    result: Awaited<ReturnType<typeof itemizePurchase>>,
  ) => {
    if (result.status !== "applied") throw new Error(JSON.stringify(result));
    const [row] = await q()
      .select()
      .from(purchase)
      .where(eq(purchase.shortcode, result.purchaseShortcode));
    return { ...result, row: row! };
  };
  const livePurchases = () => q().$count(purchase, notDeleted(purchase));
  const money = async () => {
    const { purchases, expenses, allocations } = await stateOf();
    return { purchases, expenses, allocations };
  };
  const holds = async () =>
    (await q().select().from(sourceOrderObservation)).flatMap(
      ({ extraction }) => extraction.browserReviewHold?.detail ?? [],
    );
  const PAGE = `https://${HOST}/orders/${ORDER}`;
  const links = () =>
    q()
      .select({
        purchaseId: browserOrderLocator.purchaseId,
        orderId: browserOrderLocator.orderId,
        detailUrl: browserOrderLocator.detailUrl,
        fingerprint: browserOrderLocator.receiptFingerprint,
      })
      .from(browserOrderLocator);
  const FINGERPRINT = `v3:${"a".repeat(64)}`;
  const linkTo = (purchaseId: typeof purchase.$inferSelect.id) => ({
    purchaseId,
    orderId: ORDER,
    detailUrl: PAGE,
    fingerprint: FINGERPRINT,
  });
  /** Only that the page was seen, which ties the order to nothing. */
  const UNLINKED = {
    purchaseId: null,
    orderId: null,
    detailUrl: null,
    fingerprint: FINGERPRINT,
  };
  /** Undo every change the member is offered on a purchase, in its order. */
  const undoAll = async (
    home: Household,
    { id, shortcode }: Pick<typeof purchase.$inferSelect, "id" | "shortcode">,
  ) => {
    const writes = await readUndoableWrites(
      ctx.db,
      home.party.id,
      parseShortcodeFor("purchase", shortcode),
    );
    for (const { receiptRef } of writes) await undoWrite(home, id, receiptRef);
    return writes.map(({ receiptRef }) => receiptRef);
  };
  const itemNames = async (id: typeof purchase.$inferSelect.id) =>
    (await lines(id)).map(({ name, cost, basis }) => ({ name, cost, basis }));

  describe.each(["member", "passive"] as const)(
    "for a %s save",
    (authority) => {
      it.each([
        ["with this order's number", { orderId: ORDER }, false],
        ["that only the order's Email vouches for", {}, true],
      ])(
        "books the bank purchase %s, and undoes it",
        async (_, bank, isMailed) => {
          const home = await household();
          const known = await bankPurchase(home, bank);
          if (isMailed) await orderMail(home);
          const before = await stateOf(known.id);
          const { itemize, read } = await saved(home, { authority });

          const { row, receiptRef } = await appliedTo(await itemize());
          expect(row.id).toBe(known.id);
          expect(await livePurchases()).toBe(1);
          expect(await itemNames(known.id)).toEqual(ITEMS);
          const after = await stateOf(known.id);
          expect(after.allocations).toEqual(before.allocations);
          // Asked again it repeats its answer, and never asks the reader twice.
          expect(await itemize()).toMatchObject({
            status: "applied",
            receiptRef,
            replayed: true,
          });
          expect(read).toHaveBeenCalledOnce();
          expect(await links()).toEqual([linkTo(known.id)]);

          expect(await undoAll(home, known)).toEqual([receiptRef]);
          expect(await links()).toEqual([UNLINKED]);
          const undone = await stateOf(known.id);
          expect(undone.expenses).toEqual(before.expenses);
          expect(undone.allocations).toEqual(before.allocations);
          expect(undone.purchases).toEqual(before.purchases);
        },
      );

      it("makes a purchase for an order nothing paid yet, and undo removes it", async () => {
        const home = await household();
        await orderMail(home);
        const { itemize } = await saved(home, { authority });
        const { row, receiptRef } = await appliedTo(await itemize());
        expect(row).toMatchObject({
          orderId: ORDER,
          date: DAY,
          vendorId: home.vendor.id,
          statedTotal: 2000n,
        });
        expect(await itemNames(row.id)).toEqual(ITEMS);
        expect((await stateOf()).allocations).toEqual([]);
        expect(await links()).toEqual([linkTo(row.id)]);

        expect(await undoAll(home, row)).toEqual([receiptRef]);
        expect(await links()).toEqual([UNLINKED]);
        expect(await livePurchases()).toBe(0);
        expect((await stateOf(row.id)).expenses).toEqual([]);
        expect(await holds()).toEqual([
          "Held because its itemization was undone.",
        ]);
      });

      // A charge that already paid for a purchase without this order's number
      // vouches for no order.
      it.each([
        ["nothing vouches for", false],
        ["only a numberless bank purchase could be", true],
      ])("keeps an order that %s, without money", async (_, isPaid) => {
        const home = await household();
        if (isPaid) await bankPurchase(home);
        const before = await money();
        const { itemize } = await saved(home, { authority });
        expect(await itemize()).toMatchObject({
          status: "refused",
          reason: "held",
          detail: expect.stringContaining("uncorroborated"),
        });
        expect(await money()).toEqual(before);
        expect(await holds()).toHaveLength(1);
      });
    },
  );

  it("keeps the page saved for the order before, and undo restores its link", async () => {
    const home = await household();
    const known = await bankPurchase(home, { orderId: ORDER });
    const older = {
      orderId: ORDER,
      purchaseId: null,
      detailUrl: `https://${HOST}/account/${ORDER}`,
      verifiedAt: new Date("2026-02-04T00:00:00Z"),
    };
    await q()
      .insert(browserOrderLocator)
      .values({
        ...older,
        ledgerPartyId: home.party.id,
        vendorId: home.vendor.id,
        orderKey: `order:${ORDER}`,
      });
    const { itemize } = await saved(home);
    await appliedTo(await itemize());
    const row = () => q().select().from(browserOrderLocator);
    expect(await row()).toMatchObject([
      { ...older, purchaseId: known.id, receiptFingerprint: FINGERPRINT },
    ]);
    await undoAll(home, known);
    expect(await row()).toMatchObject([older]);
  });

  it("undoes nothing once the order's saved page was changed", async () => {
    const home = await household();
    const known = await bankPurchase(home, { orderId: ORDER });
    const { itemize } = await saved(home);
    await appliedTo(await itemize());
    await q()
      .update(browserOrderLocator)
      .set({ detailUrl: `${PAGE}/newer` });
    const before = [await evidence(), await links()];
    await expect(undoAll(home, known)).rejects.toThrow("URL changed");
    expect([await evidence(), await links()]).toEqual(before);
  });

  it("remembers a booked order whose links could not be added", async () => {
    const home = await household();
    const known = await bankPurchase(home, { orderId: ORDER });
    const { itemize } = await saved(home);
    const enriching = vi
      .spyOn(orderMemory, "readMemberPurchaseByShortcode")
      .mockRejectedValue(new Error("Synthetic failure"));
    const result = await itemize();
    expect(enriching).toHaveBeenCalledOnce();
    enriching.mockRestore();
    await appliedTo(result);
    expect(await links()).toEqual([linkTo(known.id)]);
    await undoAll(home, known);
    expect(await links()).toEqual([UNLINKED]);
  });

  describe("whose one charge no purchase has yet", () => {
    const freeCharge = (
      home: Household,
      over: Partial<Parameters<typeof seedBankTransaction>[1]> = {},
    ) =>
      seedBankTransaction(ctx.db, {
        accountId: home.card.id,
        kind: "purchase",
        status: "posted",
        amount: 2000n,
        transactionDate: DAY,
        postedDate: DAY,
        merchant: home.vendor.name,
        ...over,
      });
    const charges = async () =>
      (
        await q()
          .select()
          .from(financialTransaction)
          .orderBy(financialTransaction.id)
      ).map(({ updatedAt: _updatedAt, ...charge }) => charge);
    const liveAllocations = () =>
      q()
        .select({
          purchaseId: financialTransactionAllocation.purchaseId,
          transactionId: financialTransactionAllocation.transactionId,
          amountMinor: financialTransactionAllocation.amountMinor,
        })
        .from(financialTransactionAllocation)
        .where(notDeleted(financialTransactionAllocation));
    /** What a shipping notice leaves: the number, with no owner or money. */
    const emptyPurchase = (home: Household) =>
      insert(ctx.db, "purchase", {
        vendorId: home.vendor.id,
        orderId: ORDER,
        vendorAccountId: null,
        purchaserOverrideId: null,
      });

    it.each([false, true])(
      "checks an unknown card against independent order evidence (known number %s)",
      async (known) => {
        const home = await household();
        await q()
          .update(financialAccount)
          .set({ cardNumbers: [] })
          .where(eq(financialAccount.id, home.card.id));
        const prior = known ? await emptyPurchase(home) : null;
        await freeCharge(home);
        const { itemize } = await saved(home);
        const result = await itemize();
        expect((await stateOf(prior?.id)).expenses).toEqual([]);
        expect(result).toMatchObject({
          status: "refused",
          reason: "held",
          detail: expect.stringContaining("uncorroborated"),
        });
        expect(await liveAllocations()).toEqual([]);
        expect(await livePurchases()).toBe(known ? 1 : 0);
        expect(await holds()).toHaveLength(1);
      },
    );

    it.each([
      ["a purchase of its own", false],
      ["the empty purchase that has its number", true],
    ])("books it on %s, and one undo frees the charge", async (_, isKnown) => {
      const home = await household();
      const known = isKnown ? await emptyPurchase(home) : null;
      const { id: transactionId } = await freeCharge(home);
      const before = await money();
      const bank = await charges();

      const { itemize, finish } = await saved(home);
      const { row, receiptRef } = await appliedTo(await itemize());
      expect(await livePurchases()).toBe(1);
      expect(known ? row.id : Boolean(row.id)).toBe(known ? known.id : true);
      expect(row).toMatchObject({ orderId: ORDER, statedTotal: 2000n });
      expect(await itemNames(row.id)).toEqual(ITEMS);
      const joined = [
        { purchaseId: row.id, transactionId, amountMinor: 2000n },
      ];
      expect(await liveAllocations()).toEqual(joined);
      expect(await holds()).toEqual([]);
      // Asked again, it writes neither the items nor the payment twice.
      const booked = await evidence();
      expect(await itemize()).toMatchObject({ receiptRef, replayed: true });
      expect(await evidence()).toEqual(booked);
      expect(await liveAllocations()).toEqual(joined);
      await finish();

      // The member is offered one change, which takes back both.
      expect(await undoAll(home, row)).toEqual([receiptRef]);
      const other = await insert(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Other synthetic member",
      });
      const afterUndo = await evidence();
      await expect(
        undoWrite({ ...home, party: other }, row.id, receiptRef),
      ).rejects.toThrow("Only the member");
      expect(await undoWrite(home, row.id, receiptRef)).toEqual({
        replayed: true,
      });
      expect(await evidence()).toEqual(afterUndo);
      expect(await livePurchases()).toBe(isKnown ? 1 : 0);
      expect((await stateOf(row.id)).expenses).toEqual([]);
      const undone = await money();
      expect(undone.allocations).toEqual(before.allocations);
      const removed = expect.objectContaining({
        id: row.id,
        deletedAt: expect.any(String),
      });
      expect(undone.purchases).toEqual(isKnown ? before.purchases : [removed]);
      expect(await charges()).toEqual(bank);

      // Free or not, the charge never books the undone order by itself.
      const again = await saved(home, { fingerprint: "b".repeat(64) });
      expect(await again.itemize()).toMatchObject({ status: "refused" });
      expect(await money()).toEqual(undone);
      expect(await holds()).toEqual([
        "Held because its itemization was undone.",
      ]);
    });

    describe("with something else saved on it since", () => {
      afterEach(() => void vi.restoreAllMocks());

      /** The charge booked on a purchase that its undo removes, or takes from
       * the member when it was there before. */
      async function bookedCharge(isKnown = false) {
        vi.spyOn(
          productionImageStoragePorts.objectStorage,
          "deleteObject",
        ).mockResolvedValue(undefined);
        const home = await household();
        if (isKnown) await emptyPurchase(home);
        await freeCharge(home);
        const { itemize, finish } = await saved(home);
        const { row, receiptRef } = await appliedTo(await itemize());
        await finish();
        const undo = (ref = receiptRef) => undoWrite(home, row.id, ref);
        const refusesNaming = async (named: string) => {
          const before = [await evidence(), await links(), await charges()];
          await expect(undo()).rejects.toThrow(named);
          expect([await evidence(), await links(), await charges()]).toEqual(
            before,
          );
        };
        const isUndone = async () => {
          expect(await undo()).toEqual({ replayed: false });
          expect(await livePurchases()).toBe(isKnown ? 1 : 0);
          expect((await stateOf(row.id)).expenses).toEqual([]);
        };
        /** What a later Run saved on the Product of an item, and no line. */
        const saveLater = async (
          kind: "save_product_cover" | "link_products",
          booking?: string,
        ) => {
          const { runId } = await saved(home, { fingerprint: "b".repeat(64) });
          const item = await insert(ctx.db, "product", { name: "Pine mug" });
          const photo = await insert(ctx.db, "image", {
            key: "synthetic/pine-mug.jpg",
            filename: "pine-mug.jpg",
            contentType: "image/jpeg",
            size: 1,
            sha256: "a".repeat(64),
            status: "UPLOADED",
          });
          await q()
            .insert(entityAttachment)
            .values({
              entityKind: "product",
              entityId: item.id,
              imageId: parseEntityId("image", photo.id),
              purpose: "item",
            });
          const isCover = kind === "save_product_cover";
          const receipt = await recordRepairWrite(ctx.db, ctx.actor, {
            kind,
            runId,
            requestKey: "later",
            requestDigest: "synthetic",
            generation: "synthetic",
            pageRef: "synthetic",
            commandId: "synthetic",
            model: null,
            purchaseId: row.id,
            ...(booking && { booking }),
            undo: {
              reversible: true,
              kind: isCover ? "attach_product_cover" : "link_expense_product",
              purchaseShortcode: row.shortcode,
              productShortcode: item.shortcode,
              ...(isCover
                ? await coverReceipt(ctx.db, item.shortcode, photo.shortcode)
                : { before: { productShortcode: item.shortcode } }),
            },
          });
          const changeCover = () =>
            q()
              .update(entityAttachment)
              .set({ sortOrder: 7 })
              .where(eq(entityAttachment.entityId, item.id));
          return { ref: receipt.receiptRef, changeCover };
        };
        return {
          row,
          home,
          receiptRef,
          undo,
          refusesNaming,
          isUndone,
          saveLater,
        };
      }

      it.each([
        ["removes the purchase", false],
        ["leaves the purchase without an owner", true],
      ])(
        "undoes a later Run's cover first when the undo %s",
        async (_, isKnown) => {
          expect.hasAssertions();
          const { undo, refusesNaming, isUndone, saveLater } =
            await bookedCharge(isKnown);
          const { ref } = await saveLater("save_product_cover");
          await refusesNaming(`Undo ${ref} first`);
          await undo(ref);
          await isUndone();
        },
      );

      it("names a later Run's listing", async () => {
        expect.hasAssertions();
        const { refusesNaming, saveLater } = await bookedCharge();
        const { ref } = await saveLater("link_products");
        await refusesNaming(`Undo ${ref} first`);
      });

      it("keeps the purchase for a later cover that was changed", async () => {
        const { undo, refusesNaming, saveLater } = await bookedCharge();
        const { ref, changeCover } = await saveLater("save_product_cover");
        await changeCover();
        await expect(undo(ref)).rejects.toThrow("cover changed");
        await refusesNaming(`Undo ${ref} first`);
      });

      it("leaves a changed cover of its own booking behind", async () => {
        expect.hasAssertions();
        const { receiptRef, isUndone, saveLater } = await bookedCharge();
        const { changeCover } = await saveLater(
          "save_product_cover",
          receiptRef,
        );
        await changeCover();
        await isUndone();
      });

      it("keeps a purchase that pays a utility bill until it is unlinked", async () => {
        expect.hasAssertions();
        const { row, home, refusesNaming, isUndone } = await bookedCharge();
        const [account] = await q()
          .select({ id: vendorAccount.id })
          .from(vendorAccount)
          .where(eq(vendorAccount.vendorId, home.vendor.id));
        await q().insert(utilityBill).values({
          vendorAccountId: account!.id,
          purchaseId: row.id,
          statementDate: DAY,
          amountMinor: 2000n,
          lines: [],
        });
        await refusesNaming("A utility bill");
        await q().update(utilityBill).set({ purchaseId: null });
        await isUndone();
      });
    });

    it("undoes nothing once the charge was taken off", async () => {
      const home = await household();
      await freeCharge(home);
      const { itemize } = await saved(home);
      const { row } = await appliedTo(await itemize());
      await q()
        .update(financialTransactionAllocation)
        .set({ deletedAt: new Date() });
      const before = [await evidence(), await links(), await charges()];
      await expect(undoAll(home, row)).rejects.toThrow(
        "changed after the itemization",
      );
      expect([await evidence(), await links(), await charges()]).toEqual(
        before,
      );
    });

    it.each<[string, (home: Household) => Promise<unknown>]>([
      [
        "has not posted",
        (home) => freeCharge(home, { status: "pending", postedDate: null }),
      ],
      [
        "is one of two that could be it",
        async (home) => {
          await freeCharge(home);
          await freeCharge(home);
        },
      ],
      ["is of another amount", (home) => freeCharge(home, { amount: 2100n })],
      [
        "is another store's",
        (home) => freeCharge(home, { merchant: "Other synthetic store" }),
      ],
    ])("keeps it when that charge %s", async (_, charge) => {
      const home = await household();
      await emptyPurchase(home);
      await charge(home);
      const before = [await money(), await charges()];
      const { itemize } = await saved(home);
      expect(await itemize()).toMatchObject({
        status: "refused",
        detail: expect.stringContaining("Cubby kept the order"),
      });
      expect([await money(), await charges()]).toEqual(before);
      expect(await holds()).toHaveLength(1);
    });
  });

  it.each<[string, { amount?: number }, Options, string]>([
    ["the bank paid another amount", { amount: 25 }, {}, "held"],
    [
      "the second reader reads other money",
      {},
      { reading: { total: 21 } },
      "unclear_evidence",
    ],
    [
      "the second reader says that some was cancelled",
      {},
      { reading: { answers: { ...YES, stands: "no" } } },
      "unclear_evidence",
    ],
    [
      "the page was cut",
      {},
      { authority: "member", page: { truncated: true } },
      "source_unusable",
    ],
  ])(
    "keeps the order and moves no money when %s",
    async (...[, bank, options, reason]) => {
      const home = await household();
      await bankPurchase(home, { orderId: ORDER, ...bank });
      const before = await money();
      const { itemize } = await saved(home, options);
      expect(await itemize()).toMatchObject({ status: "refused", reason });
      expect(await money()).toEqual(before);
      expect(await holds()).toHaveLength(1);
      const [held] = await q().select().from(sourceOrderObservation);
      expect(held?.extraction.status).toBe(
        reason === "held" ? "needs_review" : "unreadable",
      );
      expect(Boolean(held?.extraction.candidate)).toBe(reason === "held");
    },
  );

  it("keeps nothing that the page does not print", async () => {
    const home = await household();
    await bankPurchase(home, { orderId: ORDER });
    const { itemize, read } = await saved(home);
    const before = await evidence();
    expect(
      await itemize({
        order: {
          ...claim,
          lines: [{ ...claim.lines[0]!, title: "Cedar bowl" }, claim.lines[1]!],
        },
      }),
    ).toMatchObject({ status: "refused", reason: "claim_mismatch" });
    expect(await evidence()).toEqual(before);
    expect(read).not.toHaveBeenCalled();
  });

  it("asks the second reader about the page's own rows, not the claim", async () => {
    const home = await household();
    await bankPurchase(home, { orderId: ORDER });
    const { itemize, read } = await saved(home, {
      authority: "member",
      page: {
        links: [
          {
            ref: "L1.g1",
            href: `https://${HOST}/p/pine-mug`,
            label: "Pine mug",
            kind: "product",
          },
        ],
        positions: [{ ref: "L1.g1", offset: pageText().indexOf("Pine mug") }],
      },
    });
    await appliedTo(await itemize());
    const [bundle] = read.mock.calls[0]!;
    expect(bundle.evidence).toContain("[L1] Pine mug");
    // Remembered with its links, so the same visit has nothing left to add.
    expect(
      await q()
        .select({ fingerprint: browserOrderLocator.receiptFingerprint })
        .from(browserOrderLocator),
    ).toEqual([{ fingerprint: `v3:${"a".repeat(64)}` }]);
  });

  it.each([
    [
      "its own row's link and SKU",
      [1, 2],
      [1, 2],
      [
        ["pine-mug", "MUG-RED"],
        ["oak-tray", "TRAY-OAK"],
      ],
    ],
    [
      "its own link, but no SKU of another row",
      [1, 2],
      [2, 1],
      [
        ["pine-mug", null],
        ["oak-tray", null],
      ],
    ],
    [
      "nothing the reader took from another row",
      [2, 1],
      [2, 1],
      [
        [null, null],
        [null, null],
      ],
    ],
  ])("books two items of one price with %s", async (...row) => {
    const [, cited, coded, kept] = row;
    const home = await household();
    await bankPurchase(home, { orderId: ORDER });
    const text = pageText()
      .replace("$12.00", "$10.00\nSKU MUG-RED")
      .replace("$8.00", "$10.00\nSKU TRAY-OAK");
    const { order } = readingOf();
    const { itemize } = await saved(home, {
      page: {
        text,
        links: ["pine-mug", "oak-tray"].map((path, at) => ({
          ref: `L${at + 1}.g${at + 1}`,
          href: `https://${HOST}/p/${path}`,
          label: claim.lines[at]!.title,
          kind: "other" as const,
        })),
        positions: claim.lines.map(({ title }, at) => ({
          ref: `L${at + 1}.g${at + 1}`,
          offset: text.indexOf(title),
        })),
      },
      reading: {
        lines: order.lines.map((line, at) => ({
          ...line,
          amount: 10,
          sourceBlockIds: [`b${cited[at]}`],
          productLinkId: `L${cited[at]}`,
          sku: coded[at] === 1 ? "MUG-RED" : "TRAY-OAK",
        })),
      },
    });
    await appliedTo(
      await itemize({
        order: {
          ...claim,
          lines: claim.lines.map((line) => ({ ...line, amount: 10 })),
        },
      }),
    );
    const [filed] = await q().select().from(sourceOrderObservation);
    expect(
      filed?.extraction.candidate?.lines.map(({ productUrl, sku }) => [
        productUrl?.split("/p/")[1] ?? null,
        sku ?? null,
      ]),
    ).toEqual(kept);
  });

  it("never replaces a named purchase's items on an enrichment request", async () => {
    const home = await household();
    const named = await bankPurchase(home, { orderId: ORDER });
    const purchaseShortcode = parseShortcodeFor("purchase", named.shortcode);
    const agent = await saved(home, {
      authority: "member",
      enrichOnly: true,
      purchaseShortcodes: [purchaseShortcode],
    });
    const before = await evidence();
    await expect(agent.itemize({ purchaseShortcode })).rejects.toThrow(
      "A saved page does not allow",
    );
    expect(agent.read).not.toHaveBeenCalled();
    expect(await evidence()).toEqual(before);
  });

  it("lets each Run change only what its member named", async () => {
    const home = await household();
    const named = await bankPurchase(home, { orderId: ORDER });
    const purchaseShortcode = parseShortcodeFor("purchase", named.shortcode);
    const unnamedRun = await saved(home);
    const namedRun = await saved(home, {
      authority: "member",
      purchaseShortcodes: [purchaseShortcode],
    });
    const before = await evidence();
    await expect(unnamedRun.itemize({ purchaseShortcode })).rejects.toThrow(
      "own target",
    );
    await expect(namedRun.itemize()).rejects.toThrow("Name the purchase");
    expect(await evidence()).toEqual(before);
  });

  it("never books another member's purchase", async () => {
    const home = await household();
    const theirs = await bankPurchase(home, { orderId: ORDER });
    const other = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Other synthetic member",
    });
    await q()
      .update(purchase)
      .set({ purchaserOverrideId: other.id })
      .where(eq(purchase.id, theirs.id));
    const before = await money();
    const { itemize } = await saved(home);
    expect(await itemize()).toMatchObject({ status: "refused" });
    expect(await money()).toEqual(before);
  });

  it("writes nothing once a member stopped it while the page was read", async () => {
    const home = await household();
    await bankPurchase(home, { orderId: ORDER });
    const { itemize } = await saved(home, {
      meanwhile: () => setRepairWritesSwitch(ctx.db, { enabled: false }),
    });
    const before = await money();
    expect(await itemize()).toMatchObject({
      status: "refused",
      reason: "stopped",
    });
    expect(await money()).toEqual(before);
    expect(await holds()).toEqual([]);
  });

  it("writes nothing once its browser was revoked while the page was read", async () => {
    const home = await household();
    await bankPurchase(home, { orderId: ORDER });
    const { grantId } = await grantOf(home);
    const { itemize } = await saved(home, {
      meanwhile: () =>
        q()
          .update(browserCompanionGrant)
          .set({ revokedAt: new Date() })
          .where(eq(browserCompanionGrant.id, grantId)),
    });
    const before = await money();
    await expect(itemize()).rejects.toThrow(
      "This private repair Run is no longer",
    );
    expect(await money()).toEqual(before);
    expect(await holds()).toEqual([]);
  });

  it("books an order once, and never again by itself after an undo", async () => {
    const home = await household();
    const known = await bankPurchase(home, { orderId: ORDER });
    const first = await saved(home);
    const { receiptRef } = await appliedTo(await first.itemize());
    await first.finish();
    const booked = await stateOf(known.id);
    // Another address of the order leaves the saved one, and its undo, alone.
    const second = await saved(home, {
      fingerprint: "b".repeat(64),
      page: { finalUrl: `https://${HOST}/orders/view/${ORDER}` },
    });
    expect(await second.itemize()).toMatchObject({
      status: "refused",
      reason: "already_done",
    });
    expect(await stateOf(known.id)).toEqual(booked);
    await second.finish();
    const revisited = `v3:${"b".repeat(64)}`;
    expect(await links()).toEqual([
      { ...linkTo(known.id), fingerprint: revisited },
    ]);

    expect(await undoAll(home, known)).toEqual([receiptRef]);
    const unlinked = [{ ...UNLINKED, fingerprint: revisited }];
    const undone = await money();
    for (const [authority, mark] of [
      ["passive", "c"],
      ["member", "d"],
    ] as const) {
      const again = await saved(home, {
        authority,
        fingerprint: mark.repeat(64),
      });
      expect([authority, await again.itemize()]).toMatchObject([
        authority,
        { status: "refused" },
      ]);
      expect(await money()).toEqual(undone);
      expect(await links()).toEqual(unlinked);
      expect(await holds()).toEqual([
        "Held because its itemization was undone.",
      ]);
      await again.finish();
    }

    // Naming the purchase is the member's own word, and lifts the undo.
    const purchaseShortcode = parseShortcodeFor("purchase", known.shortcode);
    const asked = await saved(home, {
      authority: "member",
      fingerprint: "e".repeat(64),
      purchaseShortcodes: [purchaseShortcode],
    });
    await appliedTo(await asked.itemize({ purchaseShortcode }));
    expect(await itemNames(known.id)).toEqual(ITEMS);
  });

  describe("seen again after it was booked", () => {
    const TAXED = pageText("22.00").replace("Grand", "Sales tax $2.00\nGrand");
    const taxed: Claim = {
      ...claim,
      total: 22,
      charges: [{ kind: "tax", label: "Sales tax", amount: 2 }],
      payments: [{ ...claim.payments[0]!, amount: 22 }],
    };
    const revisited = `v3:${"b".repeat(64)}`;
    /** Both readers read the page alike. */
    const visit = async (
      home: Household,
      mark: string,
      order: Claim,
      page: Partial<BrowserCommandObservation>,
      reading: Reading = claimAsExtraction(order),
    ) => {
      const { itemize, finish } = await saved(home, {
        fingerprint: mark.repeat(64),
        page,
        reading,
      });
      const result = await itemize({ order });
      await finish();
      return result;
    };
    async function booked() {
      const home = await household();
      const known = await bankPurchase(home, { orderId: ORDER, amount: 22 });
      await appliedTo(await visit(home, "a", taxed, { text: TAXED }));
      return { home, known, before: await money() };
    }
    const unpaid = (text: string) => text.split("\nPayment method")[0]!;
    const NO_PAYMENT: Partial<Claim> = { payments: [], tender: "not_printed" };

    it.each<[string, Partial<Claim>, Partial<BrowserCommandObservation>]>([
      [
        "at another address, with other spacing",
        {},
        {
          finalUrl: `https://${HOST}/orders/view/${ORDER}`,
          text: TAXED.replaceAll("\n", "\n\n  "),
        },
      ],
      [
        "with its tax in other words",
        { charges: [{ ...taxed.charges[0]!, label: "State tax" }] },
        { text: TAXED.replace("Sales tax", "State tax") },
      ],
      ["without its payment", NO_PAYMENT, { text: unpaid(TAXED) }],
    ])("adds nothing %s", async (_, change, page) => {
      const { home, known, before } = await booked();
      expect(
        await visit(home, "b", { ...taxed, ...change }, page),
      ).toMatchObject({ status: "refused", reason: "already_done" });
      expect(await money()).toEqual(before);
      expect(await holds()).toEqual([]);
      expect(await links()).toEqual([
        { ...linkTo(known.id), fingerprint: revisited },
      ]);
    });

    const recounted = {
      lines: [claim.lines[0]!, { ...claim.lines[1]!, quantity: 2 }],
    };
    const RECOUNTED = TAXED.replace("Qty: 1", "Qty: 2");
    it.each<[string, Partial<Claim>, string]>([
      ["another count at the same price", recounted, RECOUNTED],
      [
        "shipping instead of tax at the same total",
        { charges: [{ kind: "shipping", label: "Shipping", amount: 2 }] },
        TAXED.replace("Sales tax", "Shipping"),
      ],
      [
        "another count and no payment",
        { ...recounted, ...NO_PAYMENT },
        unpaid(RECOUNTED),
      ],
    ])("holds %s for the member", async (_, change, text) => {
      const { home, before } = await booked();
      const order = { ...taxed, ...change };
      expect(await visit(home, "b", order, { text })).toMatchObject({
        status: "refused",
        reason: "held",
        detail: expect.stringContaining("settlement_conflict"),
      });
      // Nor does the recorded charge answer it on a later visit.
      expect(await visit(home, "c", order, { text })).toMatchObject({
        status: "refused",
        reason: "held",
      });
      expect(await money()).toEqual(before);
      expect(await holds()).toEqual([
        expect.stringContaining("settlement_conflict"),
      ]);
    });

    // Its lines came from elsewhere, so no saved page was ever compared.
    it.each<[string, Partial<Claim>, string, boolean]>([
      ["adds the link of a page that prints its lines", {}, TAXED, true],
      [
        "adds nothing of a page with another count",
        { lines: [{ ...claim.lines[0]!, quantity: 3 }, claim.lines[1]!] },
        TAXED.replace("Qty: 2", "Qty: 3"),
        false,
      ],
      [
        "adds nothing of a page with shipping instead of tax",
        { charges: [{ kind: "shipping", label: "Shipping", amount: 2 }] },
        TAXED.replace("Sales tax", "Shipping"),
        false,
      ],
    ])("first %s", async (_, change, text, isSame) => {
      const home = await household();
      const known = await bankPurchase(home, { orderId: ORDER, amount: 22 });
      const mug = await insert(ctx.db, "product", { name: "Pine mug" });
      await q()
        .update(expense)
        .set({ deletedAt: new Date() })
        .where(eq(expense.purchaseId, known.id));
      await createPurchaseEventRecords(
        ctx.db,
        "expense",
        [
          ...taxed.lines.map(({ title, quantity, amount }, at) => ({
            name: title,
            cost: moneyToMinor(amount!),
            lineKind: "principal" as const,
            // An item without a Product keeps no count.
            ...(at === 0 && { productId: mug.id, productQuantity: quantity }),
          })),
          { name: "Sales tax", cost: 200n, lineKind: "tax" as const },
        ].map((line) => ({
          ...line,
          purchaseId: known.id,
          date: DAY,
          lineBasis: "item_line" as const,
          costType: "materials" as const,
          trade: "other" as const,
        })),
        ctx.actor,
      );
      const before = await money();
      const order = { ...taxed, ...change };
      const { lines: read } = claimAsExtraction(order);
      const listing = `https://${HOST}/p/pine-mug`;
      const result = await visit(
        home,
        "a",
        order,
        {
          text,
          links: [listing, `https://${HOST}/p/oak-tray`].map((href, at) => ({
            ref: `L${at + 1}.g${at + 1}`,
            href,
            label: claim.lines[at]!.title,
            kind: "other" as const,
          })),
          positions: claim.lines.map(({ title }, at) => ({
            ref: `L${at + 1}.g${at + 1}`,
            offset: text.indexOf(title),
          })),
        },
        {
          ...claimAsExtraction(order),
          lines: read.map((line, at) =>
            at
              ? line
              : { ...line, sourceBlockIds: ["b1"], productLinkId: "L1" },
          ),
        },
      );
      expect(result).toMatchObject({ status: "refused" });
      expect(await money()).toEqual(before);
      expect(
        await q()
          .select({
            productId: browserProductEvidence.productId,
            url: browserProductEvidence.url,
          })
          .from(browserProductEvidence),
      ).toEqual(isSame ? [{ productId: mug.id, url: listing }] : []);
    });
  });

  it("takes the order from the Run's own tool", async () => {
    const reader = vi
      .spyOn(runFeature, "runStructuredFeature")
      .mockImplementation(async () => readingOf().order);
    const home = await household();
    const known = await bankPurchase(home, { orderId: ORDER });
    const { runId } = await save(await grantOf(home));
    const agent = await agentOf(runId);
    const result = await agent.call("run", "itemize_purchase", {
      requestKey: "items",
      pageRef: agent.pageRef,
      order: claim,
    });
    reader.mockRestore();
    expect(result).toMatchObject({
      value: { status: "applied", purchaseShortcode: known.shortcode },
    });
    expect((await runRow(runId)).updated).toBe(1);
    expect(
      await q().$count(
        purchase,
        and(notDeleted(purchase), eq(purchase.orderId, ORDER)),
      ),
    ).toBe(1);
  });
});
