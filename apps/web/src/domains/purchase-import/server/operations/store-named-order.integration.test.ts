/**
 * Failures: one order is booked twice because one mail prints its number with
 * the store's name; two orders whose numbers only share a part become one.
 */
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { bookUnconfirmedOrder } from "~/domains/purchase-money/server/repo/order-purchase-review";
import * as receipts from "~/domains/retailer-capture/server/operations/itemize-purchase.fixtures";
import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { email, purchase, run, user } from "~/server/db/schema";

import { asks, bookedChargeWorldFixture } from "./fill-booked-charge.fixtures";
import { commitPurchaseImport, preparePurchaseImport } from "./import-orders";
import { mailSource } from "./order-import.fixtures";

const BARE = "864213";
// The fixture's store is "Synthetic service merchant".
const NAMED = `SyntheticServiceMerchant-${BARE}`;
const FREE = { title: "Shipping", amount: 0, lineKind: "shipping" } as const;
const ADMISSION = {
  title: "Workshop admission",
  amount: 30,
  lineKind: "principal",
} as const;
const KIT = {
  title: "Workshop kit",
  amount: 10,
  lineKind: "principal",
} as const;
/** The model's answer to whose mail it is. */
const firstChoice: DecisionPort = async () => ({
  answers: {
    selection: {
      type: "choice",
      choice: "c0",
      confidence: 0.97,
      probabilities: { c0: 0.97, c1: 0.01, c2: 0.01 },
    },
  },
});
const NEXT_DAY = "2026-09-21T18:00:00Z";

describe("an order number with the store's name", () => {
  const ctx = withTestDb();
  const { world, removePurchase } = bookedChargeWorldFixture(ctx);
  type World = Awaited<ReturnType<typeof world>>;
  type Order = NonNullable<NonNullable<Parameters<World["mail"]>[1]>["order"]>;
  /** A charge that one mail filled under `orderId`, and the next mail. */
  const booked = async (
    orderId: string,
    next: Order,
    options: Parameters<World["mail"]>[1] = {},
  ) => {
    const w = await world();
    const target = await w.charge();
    const first = await w.mail("first", { order: { orderId } });
    expect(await first.send()).toMatchObject({ purchaseId: target.shortcode });
    const second = await w.mail("second", {
      ...options,
      order: { orderedAt: NEXT_DAY, ...next },
    });
    return { w, target, second, before: await w.books() };
  };

  it.each([
    [BARE, NAMED],
    [NAMED, BARE],
  ])("keeps one Purchase of %s when a mail prints %s", async (one, orderId) => {
    const { w, target, second, before } = await booked(one, { orderId });
    for (const read of [second.send, second.again]) {
      expect(await read()).toMatchObject({ purchaseId: target.shortcode });
      expect(await w.books()).toEqual(before);
    }
  });

  it("prepares again when the other number was booked meanwhile", async () => {
    const w = await world();
    const second = await w.mail("second", { order: { orderId: NAMED } });
    await second.prepare();
    const target = await w.charge();
    await (await w.mail("first", { order: { orderId: BARE } })).send();
    const before = await w.books();
    await expect(second.commit()).rejects.toMatchObject({
      reason: "PURCHASE_IMPORT_PREPARATION_STALE",
    });
    await second.prepare("-anew");
    expect(await second.commit("-anew")).toMatchObject({
      purchaseId: target.shortcode,
    });
    expect(await w.books()).toEqual(before);
  });

  it.each([
    [BARE, NAMED],
    [NAMED, BARE],
  ])("books %s and %s of one import once", async (...numbers) => {
    const w = await world();
    const mails = [];
    for (const orderId of numbers)
      mails.push(await w.mail(`mail-${mails.length}`, { order: { orderId } }));
    const runId = mails[0]!.runId();
    await getDb(ctx.db).update(email).set({ runId });
    await getDb(ctx.db)
      .update(run)
      .set({
        input: mailResearchRunInput.parse({
          kind: "mail_research",
          sources: mails.map(({ retained }) => ({
            orderMailId: retained.id,
            checksum: retained.rawChecksum,
          })),
        }),
      })
      .where(eq(run.id, runId));
    const lineIds = (at: number) => [`${at}:0`, `${at}:1`];
    await preparePurchaseImport(
      ctx.db,
      {
        _runExecution: { runId, operationId: "prepare" },
        orders: mails.map(({ retained }, at) => ({
          stableOrderId: `order-${at}`,
          itemOperationId: `item-${at}`,
          vendorId: w.vendor.shortcode,
          source: mailSource(retained),
          evidenceChecksum: retained.rawChecksum,
          extractionRevision: "synthetic@1",
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: numbers[at]!,
              orderedAt: NEXT_DAY,
              merchant: w.vendor.name,
              currency: "USD",
              printedGrandTotal: 40,
              lines: [ADMISSION, KIT],
              payments: [],
            },
          },
          lineIds: lineIds(at),
          primaryDocumentImageId: null,
          screenshotImageId: null,
        })),
      },
      ctx.actor,
      firstChoice,
    );
    const { items } = await commitPurchaseImport(
      ctx.db,
      {
        _runExecution: { runId, operationId: "commit" },
        prepareOperationId: "prepare",
        defaultTrade: "other",
        resolutions: mails.flatMap((_, at) =>
          lineIds(at).map((stableLineId) => ({
            stableOrderId: `order-${at}`,
            stableLineId,
            resolution: { kind: "expense_only" as const },
          })),
        ),
      },
      ctx.actor,
    );
    expect(new Set(items.map(({ purchaseId }) => purchaseId)).size).toBe(1);
    const books = await w.books();
    expect(books.purchases).toHaveLength(1);
    expect(books.expenses).toHaveLength(2);
  });

  it.each([BARE, NAMED])(
    "cancels an unpaid order when a mail prints %s",
    async (orderId) => {
      const w = await world();
      await (await w.mail("first", { order: { orderId: BARE } })).send();
      const notice = await w.mail("cancelled", {
        order: {
          orderId,
          sourceEvent: "cancelled",
          printedGrandTotal: null,
          lines: [],
        },
      });
      expect(await notice.send()).toMatchObject({ outcome: "updated" });
      expect((await w.books()).purchases).toMatchObject([
        { orderId: BARE, lifecycleDisposition: "cancelled", statedTotal: 0n },
      ]);
    },
  );

  it("reads the mail of a removed twin again into the booked order", async () => {
    const { w, target, second, before } = await booked(BARE, {
      orderId: NAMED,
    });
    // Hide the booked order, so that the mail makes the twin of old imports.
    const show = (orderId: string, date: string) =>
      getDb(ctx.db)
        .update(purchase)
        .set({ orderId, date })
        .where(eq(purchase.id, target.id));
    await show("975310", "2025-01-02");
    const twin = await second.send();
    expect(twin).toMatchObject({ outcome: "created" });
    await show(BARE, before.purchases[0]!.date!);
    await removePurchase(twin!.purchaseId!);

    expect(await second.again()).toMatchObject({
      purchaseId: target.shortcode,
    });
    expect(await w.books()).toEqual(before);
  });

  it("starts no empty Purchase for a notice of a booked order", async () => {
    const { w, second, before } = await booked(BARE, { orderId: NAMED });
    expect(
      await withTransaction(ctx.db, (tx) =>
        bookUnconfirmedOrder(tx, {
          ledgerPartyId: w.party.id,
          vendorId: w.vendor.id,
          orderKey: NAMED.toUpperCase(),
          day: "2026-09-21",
          actor: { ...ctx.actor, runId: second.runId() },
        }),
      ),
    ).toBeNull();
    expect(await w.books()).toEqual(before);
  });

  // A number that a mail prints parts its order from others with its total.
  it("asks about no other order of an equal total", async () => {
    const w = await world();
    const send = async (messageId: string, orderId: string, amount: number) =>
      (
        await w.mail(messageId, {
          order: {
            orderId,
            lines: [
              { ...ADMISSION, amount },
              { ...KIT, amount: 40 - amount },
            ],
          },
        })
      ).send();
    const other = await send("other", "975310", 25);
    const notice = await w.mail("notice", { order: { orderId: BARE } });
    const started = await withTransaction(ctx.db, (tx) =>
      bookUnconfirmedOrder(tx, {
        ledgerPartyId: w.party.id,
        vendorId: w.vendor.id,
        orderKey: BARE,
        day: "2026-09-21",
        actor: { ...ctx.actor, runId: notice.runId() },
      }),
    );
    expect(other).toMatchObject({ outcome: "created" });
    expect(await send("named", NAMED, 30)).toMatchObject({
      purchaseId: started,
    });
    expect(await send("next", "975311", 22)).toMatchObject({
      outcome: "created",
    });
  });

  it("refuses another member's Purchase", async () => {
    const w = await world();
    const { another } = await w.cardOf("household", "another", "this");
    await w.charge({ purchaserOverrideId: another.id, orderId: BARE });
    const before = await w.books();
    const second = await w.mail("second", { order: { orderId: NAMED } });
    await expect(second.send()).rejects.toMatchObject({
      ...asks,
      message: expect.stringContaining("ownership decision"),
    });
    expect(await w.books()).toEqual(before);
  });

  it.each([
    [BARE, `RMA-${BARE}`],
    [BARE, `${BARE}-2`],
    ["111111", "111111, 222222"],
  ])("keeps %s and %s two orders", async (one, orderId) => {
    const { w, second } = await booked(one, {
      orderId,
      printedGrandTotal: 25,
      lines: [{ ...ADMISSION, amount: 25 }],
    });
    expect(await second.send()).toMatchObject({ outcome: "created" });
    expect(
      new Set((await w.books()).purchases.map((row) => row.orderId)),
    ).toEqual(new Set([one, orderId]));
  });
});

describe("a receipt Run's Purchase and the order's next mail", () => {
  const ctx = withTestDb();
  const { household, bankPurchase, repairRun, applied, lines, q } =
    receipts.itemizePurchaseFixture(ctx);
  const { receive, PROVEN } = receipts.receiptMailFixture(ctx);

  it("keeps the itemized Purchase, its number and its lines", async () => {
    const home = await household();
    const target = await bankPurchase(home, { date: "2026-02-04" });
    const order = { ...receipts.claim, orderId: BARE };
    const text = receipts.pageText().replace(receipts.ORDER, BARE);
    const first = await receive(home, target, { text });
    const { itemize } = await repairRun(home, target, {
      reading: { orderId: BARE },
    });
    applied(await itemize({ ...first.cite, order }));
    const before = await lines(target.id);

    const [member] = await q()
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, ctx.actor.userId));
    const second = await receive(home, target, {
      headers: { "authentication-results": PROVEN, to: member!.email },
      mark: "b",
      linked: false,
      stored: {
        orderKeys: [`SYNTHETICCERAMICS-${BARE}`],
        mailKeysChecksum: "b".repeat(64),
      },
      text: text.replace(BARE, `syntheticceramics-${BARE}`),
    });
    const reader = await insert(ctx.db, "run", {
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      status: "running",
      trigger: "discovery",
      ledgerPartyId: home.party.id,
      actorUserId: ctx.actor.userId,
      actorName: home.party.name,
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: home.party.shortcode,
      actorLedgerPartyName: home.party.name,
      actorLedgerPartyKind: "member",
      input: mailResearchRunInput.parse({
        kind: "mail_research",
        sources: [{ orderMailId: second.id, checksum: second.rawChecksum }],
      }),
    });
    await q()
      .update(email)
      .set({ runId: reader.id, status: "researching" })
      .where(eq(email.id, second.emailId));
    const items = [
      { title: "Pine mug", quantity: 2, amount: 12, lineKind: "principal" },
      { title: "Oak tray", quantity: 1, amount: 8, lineKind: "principal" },
      FREE,
    ] as const;
    const lineIds = items.map((_, at) => `line-${at}`);
    await preparePurchaseImport(
      ctx.db,
      {
        _runExecution: { runId: reader.id, operationId: "prepare" },
        orders: [
          {
            stableOrderId: "second",
            itemOperationId: "item",
            vendorId: home.vendor.shortcode,
            source: mailSource(second),
            evidenceChecksum: second.rawChecksum,
            extractionRevision: "synthetic@1",
            extraction: {
              status: "ready",
              candidate: {
                orderId: `syntheticceramics-${BARE}`,
                orderedAt: `${receipts.DAY}T20:00:00Z`,
                merchant: home.vendor.name,
                currency: "USD",
                printedGrandTotal: 20,
                lines: [...items],
                payments: [],
              },
            },
            lineIds,
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      },
      ctx.actor,
      firstChoice,
    );
    const {
      items: [saved],
    } = await commitPurchaseImport(
      ctx.db,
      {
        _runExecution: { runId: reader.id, operationId: "commit" },
        prepareOperationId: "prepare",
        defaultTrade: "other",
        resolutions: lineIds.map((stableLineId) => ({
          stableOrderId: "second",
          stableLineId,
          resolution: { kind: "expense_only" as const },
        })),
      },
      ctx.actor,
    );
    expect(saved).toMatchObject({ purchaseId: target.shortcode });
    expect(await lines(target.id)).toEqual(before);
    expect(await q().select().from(purchase)).toMatchObject([
      { orderId: BARE },
    ]);
  });
});
