import { systemActor } from "@cubby/schemas/context";
import { parseShortcodeFor, type PurchaseId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, desc, eq, sql } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import {
  decision,
  email,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  orderMail,
  orderMailEvent,
  purchase,
  run,
} from "~/server/db/schema";
import * as coordinatorHost from "~/server/workflows/runs/hosted-coordinator";
import { executeRunStepJob } from "~/server/workflows/runs/run-step-executor";

import * as writesSwitch from "../repo/itemization-switch";
import { memberCharges } from "../repo/open-charges";
import * as mailOffers from "../repo/order-mail";
import * as admission from "../repo/repair-admission";
import { readUndoableWrites } from "../repo/repair-writes";
import { admitReceipts } from "./admit-purchase-gap";
import { discardSyntheticAdmission } from "./admit-purchase-gap.fixtures";
import {
  enqueueBrowserCommand,
  loadActivePurchaseRepairRun,
} from "./browser-command-lifecycle";
import { loadPurchaseRepairContext } from "./browser-repair";
import { itemizePurchase } from "./itemize-purchase";
import {
  claim,
  type Claim,
  type Household,
  itemizePurchaseFixture,
  type MailShape,
  ORDER,
  pageText,
  readingOf,
  receiptMailFixture,
  YES,
} from "./itemize-purchase.fixtures";

// Every member, store, order and amount here is synthetic.
describe("a repair Run that Cubby starts for a receipt", () => {
  const ctx = withTestDb();
  const fixture = itemizePurchaseFixture(ctx);
  const { q, bankPurchase, repairRun, applied, lines, ITEMS } = fixture;
  const { receive } = receiptMailFixture(ctx);

  beforeEach(() =>
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          send: async () => undefined,
          sendBatch: async () => undefined,
        },
      }),
    ),
  );
  afterEach(() => {
    vi.restoreAllMocks();
    setCfEnv(undefined);
  });

  const allow = ({ party }: Household, unattended: boolean, enabled = true) =>
    writesSwitch.setRepairWritesSwitch(
      ctx.db,
      { enabled, unattended },
      party.id,
    );
  async function household() {
    const home = await fixture.household();
    await allow(home, true);
    return home;
  }
  const change = (
    { id }: { id: PurchaseId },
    values: Partial<typeof purchase.$inferInsert>,
  ) => q().update(purchase).set(values).where(eq(purchase.id, id));
  /** A mail of the store that nothing links. */
  const unlinked = (mark = "a", orderKeys = [ORDER]): MailShape => ({
    mark,
    linked: false,
    stored: { orderKeys, mailKeysChecksum: mark.repeat(64) },
  });
  /** A charge from long ago without an order number, and its receipt. */
  async function charged(
    home: Household,
    options: Parameters<typeof bankPurchase>[1] = {},
    mail: MailShape = {},
  ) {
    const target = await bankPurchase(home, options);
    await change(target, { itemizationExpectation: "required" });
    return { target, mail: await receive(home, target, mail) };
  }
  async function partner({ vendor }: Household) {
    const userId = testUserId("synthetic-partner");
    await q().insert(user).values({
      id: userId,
      name: "Synthetic partner",
      email: "partner@example.test",
      updatedAt: new Date(),
    });
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      userId,
      name: "Synthetic partner",
    });
    const account = await insert(ctx.db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
    });
    return { party, account };
  }

  /** Decide on a stored mail and a purchase, as its member does. */
  async function decide(
    mail: Awaited<ReturnType<typeof receive>>,
    { id }: { id: PurchaseId },
    decision: "linked" | "dismissed",
  ) {
    const [event] = await q()
      .select({ id: orderMailEvent.id, checksum: orderMail.rawChecksum })
      .from(orderMailEvent)
      .innerJoin(orderMail, eq(orderMail.id, orderMailEvent.orderMailId))
      .where(eq(orderMail.id, mail.id))
      .orderBy(desc(orderMailEvent.createdAt));
    await seedEmailLinkDecision(ctx.db, {
      eventId: event!.id,
      purchaseId: id,
      decision,
      evidenceChecksum: event!.checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member",
    });
  }

  const started = () =>
    q()
      .select()
      .from(run)
      .where(
        and(eq(run.purpose, "purchase_repair"), eq(run.trigger, "scheduled")),
      )
      .orderBy(desc(run.createdAt));
  /** The purchase of the Run this starts, or null when it starts none. */
  async function admit() {
    const before = (await started()).length;
    await admitReceipts(ctx.db);
    const [last, ...rest] = await started();
    if (!last || rest.length + 1 === before) return null;
    return { ...last, input: last.input as { purchaseId: string } };
  }
  type Started = NonNullable<Awaited<ReturnType<typeof admit>>>;
  const admitted = async () => {
    const active = await admit();
    if (!active) throw new Error("No Run was started");
    return active;
  };
  const end = (
    { id }: Pick<Started, "id">,
    status: "completed" | "failed" = "completed",
  ) =>
    q().update(run).set({ status, endedAt: new Date() }).where(eq(run.id, id));
  const itemize = (
    active: Started,
    target: { shortcode: string },
    cite: Awaited<ReturnType<typeof receive>>["cite"],
    { orderId = ORDER }: Partial<Claim> = {},
  ) =>
    itemizePurchase(
      ctx.db,
      { ...ctx.actor, writeSource: "pi_repair" },
      (db, work) =>
        withTransactionDatabase(db, (tx) =>
          work(tx, { runId: active.id, generation: active.dispatchEventId }),
        ),
      {
        ...cite,
        requestKey: "first",
        purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
        order: { ...claim, orderId, answers: YES },
      },
      { read: async () => readingOf({ orderId, answers: YES }) },
    );

  it.each<[string, MailShape, { orderId?: null }]>([
    ["a receipt that prints its number", {}, {}],
    [
      "a receipt without a number",
      { text: pageText().replace(/Order # .*\n/u, "") },
      { orderId: null },
    ],
    ["a receipt nothing links", unlinked(), {}],
  ])(
    "fills an old purchase without an order number from %s, opens no page and leaves an undo alone",
    async (_what, shape, order) => {
      const home = await household();
      const { target, mail } = await charged(home, {}, shape);
      const active = await admitted();
      expect(active.input).toMatchObject({
        purchaseId: target.id,
        initialUrl: null,
        includedOnly: true,
      });
      expect(active.input).not.toHaveProperty("targetGrantId");
      expect(
        await enqueueBrowserCommand(ctx.db, active.id, {
          commandId: crypto.randomUUID(),
          generation: active.dispatchEventId!,
          piTaskId: crypto.randomUUID(),
          kind: "read",
          url: "https://store.example/orders/1001",
        }),
      ).toMatchObject({ status: "refused" });

      const receipt = applied(await itemize(active, target, mail.cite, order));
      expect(await lines(target.id)).toMatchObject(ITEMS);
      // It goes on after its own items took the purchase off the list.
      expect(
        await loadActivePurchaseRepairRun(ctx.db, active.id),
      ).not.toBeNull();
      await end(active);
      // Even without the key of its first try, a filled purchase starts none.
      await q()
        .update(run)
        .set({ clientKey: null })
        .where(eq(run.id, active.id));
      expect(await admit()).toBeNull();
      await fixture.undoWrite(home, target.id, receipt.receiptRef);
      expect(await lines(target.id)).toHaveLength(1);
      expect(await admit()).toBeNull();
    },
  );

  describe("beside a linked mail that names the order", () => {
    const numbered = (mark: string, orderKeys = [ORDER]): MailShape => ({
      mark,
      stored: { orderKeys, mailKeysChecksum: mark.repeat(64) },
    });
    const confirmed = async (numbers = [ORDER], amount = 20) => {
      const home = await household();
      const { target } = await charged(
        home,
        { amount },
        { ...numbered("b", numbers), text: "Your parcel is on its way." },
      );
      const mail = await receive(home, target, {
        ...numbered("a", [ORDER, "TEST-SHIPMENT-1"]),
        linked: false,
      });
      return { target, mail, active: await admitted() };
    };

    it("books from the store's confirmation, which nothing links", async () => {
      const { target, mail, active } = await confirmed();
      applied(await itemize(active, target, mail.cite));
      expect(await lines(target.id)).toMatchObject(ITEMS);
    });

    it.each<[string, string, string[], number?, string?]>([
      ["wrong_store", "the linked mail has another number", ["TEST-2002"]],
      ["wrong_store", "the claim has another", [ORDER], 20, "TEST-SHIPMENT-1"],
      ["needs_member", "the one charge is not its total", [ORDER], 25],
    ])(
      "answers %s when %s",
      async (reason, _what, numbers, amount = 20, orderId = ORDER) => {
        const { target, mail, active } = await confirmed(numbers, amount);
        expect(
          await itemize(active, target, mail.cite, { orderId }),
        ).toMatchObject({ reason });
        expect(await lines(target.id)).toHaveLength(1);
      },
    );
  });

  it("reads one receipt at a time, newest first, and the same evidence once", async () => {
    const home = await household();
    const old = await charged(home, {}, { mark: "a" });
    const recent = await charged(home, { date: "2026-05-04" }, { mark: "b" });
    const first = await admitted();
    expect(first.input.purchaseId).toBe(recent.target.id);
    expect(await admit()).toBeNull();
    await end(first);
    const second = await admitted();
    expect(second.input.purchaseId).toBe(old.target.id);
    await end(second, "failed");
    expect(await admit()).toBeNull();
    await receive(home, old.target, { mark: "c" });
    const third = await admitted();
    expect(third.input.purchaseId).toBe(old.target.id);
    await end(third);
    // Another charge of the same amount is another payment.
    const other = await bankPurchase(home, { date: "2026-01-04" });
    const paidBy = (id: PurchaseId) =>
      eq(financialTransactionAllocation.purchaseId, id);
    const [charge] = await q()
      .delete(financialTransactionAllocation)
      .where(paidBy(other.id))
      .returning();
    await q()
      .update(financialTransactionAllocation)
      .set({ transactionId: charge!.transactionId })
      .where(paidBy(old.target.id));
    expect((await admitted()).input.purchaseId).toBe(old.target.id);
  });

  it("finds a readable receipt past 100 newer purchases paid in parts", async () => {
    const home = await household();
    const today = householdLocalDate(new Date());
    const { target } = await charged(home, { date: shiftPlainDate(today, -1) });
    const blocked = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      Array.from({ length: 100 }, () => ({
        vendorId: home.vendor.id,
        purchaserOverrideId: home.party.id,
        itemizationExpectation: "required" as const,
        date: today,
      })),
      systemActor(),
    );
    for (const amount of [1000n, 2000n]) {
      const transaction = await seedBankTransaction(ctx.db, {
        accountId: home.card.id,
        kind: "purchase",
        status: "posted",
        amount,
        transactionDate: today,
        postedDate: today,
        merchant: home.vendor.name,
      });
      await q()
        .insert(financialTransactionAllocation)
        .values(
          blocked.map(({ id }) => ({
            purchaseId: id,
            transactionId: transaction.id,
            amountMinor: amount / BigInt(blocked.length),
          })),
        );
    }
    expect((await admitted()).input.purchaseId).toBe(target.id);
  });

  it("tries a purchase without a linked receipt once, and only from its store's mail", async () => {
    const home = await household();
    const { target } = await charged(
      home,
      {},
      { ...unlinked(), sender: "news@other.example" },
    );
    expect(await admit()).toBeNull();
    await q().delete(observabilitySnapshot);
    await receive(home, target, unlinked("b"));
    await change(target, { purchaserOverrideId: null });
    expect(await admit()).toBeNull();
    await change(target, { purchaserOverrideId: home.party.id });
    const first = await admitted();
    expect(first.input.purchaseId).toBe(target.id);
    await end(first);
    await receive(home, target, unlinked("c"));
    expect(await admit()).toBeNull();
    // A receipt that is linked later is new evidence.
    await receive(home, target, { mark: "d" });
    expect((await admitted()).input.purchaseId).toBe(target.id);
  });

  it("passes over a purchase without a mail, and looks again the next day", async () => {
    const home = await household();
    const { target } = await charged(home, {}, unlinked());
    const newer = await bankPurchase(home, { date: "2026-05-04" });
    await change(newer, { itemizationExpectation: "required" });
    const first = await admitted();
    expect(first.input.purchaseId).toBe(target.id);
    await end(first);
    await receive(home, newer, {
      ...unlinked("b", ["TEST-2002"]),
      receivedAt: new Date("2026-05-04T20:00:00Z"),
    });
    expect(await admit()).toBeNull();
    await q()
      .update(observabilitySnapshot)
      .set({
        payload: sql`${observabilitySnapshot.payload} || jsonb_build_object('day', ${shiftPlainDate(householdLocalDate(), -1)}::text)`,
      });
    expect((await admitted()).input.purchaseId).toBe(newer.id);
  });

  it("goes on where a look that was cut off had come to", async () => {
    const home = await household();
    for (let at = 0; at < 12; at++)
      await change(await bankPurchase(home), {
        itemizationExpectation: "required",
      });
    const look = mailOffers.offeredMails;
    const looks = vi.spyOn(mailOffers, "offeredMails");
    let saved: (typeof observabilitySnapshot.$inferSelect)[] = [];
    looks.mockImplementation(async (...given) => {
      if (looks.mock.calls.length === 12)
        saved = await q().select().from(observabilitySnapshot);
      return look(...given);
    });
    expect(await admit()).toBeNull();
    expect(looks).toHaveBeenCalledTimes(12);
    // Back to what a cut at the last one leaves.
    await q().delete(observabilitySnapshot);
    if (saved.length) await q().insert(observabilitySnapshot).values(saved);
    looks.mockClear();
    expect(await admit()).toBeNull();
    expect(looks).toHaveBeenCalledTimes(2);
    looks.mockClear();
    expect(await admit()).toBeNull();
    expect(looks).not.toHaveBeenCalled();
  });

  it.each([
    ["one lookup fails", 1, 1],
    ["three in a row fail", 3, 0],
  ])(
    "when %s, starts the next purchase or stops",
    async (_what, bad, count) => {
      const home = await household();
      const { target } = await charged(home, {}, unlinked());
      for (let at = 0; at < bad; at++)
        await change(await bankPurchase(home, { date: "2026-05-04" }), {
          itemizationExpectation: "required",
        });
      const looks = vi.spyOn(mailOffers, "offeredMails");
      for (let at = 0; at < bad; at++)
        looks.mockRejectedValueOnce(new Error("synthetic failure"));
      const first = await admit();
      expect(first ? 1 : 0).toBe(count);
      // The ones that failed wait a day, so they never hold up the rest.
      const next = first ?? (await admitted());
      expect(next.input.purchaseId).toBe(target.id);
      await end(next);
      looks.mockClear();
      expect(await admit()).toBeNull();
      expect(looks).not.toHaveBeenCalled();
    },
  );

  it("goes on past a purchase that was tried before it changed hands", async () => {
    const home = await household();
    const other = await partner(home);
    const older = await charged(home, {}, { mark: "a" });
    const moved = await charged(home, { date: "2026-05-04" }, { mark: "b" });
    const first = await admitted();
    expect(first.input.purchaseId).toBe(moved.target.id);
    await end(first);
    await q()
      .update(run)
      .set({ ledgerPartyId: other.party.id })
      .where(eq(run.id, first.id));
    expect((await admitted()).input.purchaseId).toBe(older.target.id);
  });

  it.each([
    ["completed", "as usual", 2],
    ["completed", "while the next cannot be looked up", 1],
    ["failed", "as usual", 2],
    ["failed", "like the one before it", 2],
  ] as const)(
    "after a Run has %s %s, %i were started",
    async (status, next, count) => {
      const home = await household();
      await charged(home, {}, { mark: "a" });
      await charged(home, { date: "2026-05-04" }, { mark: "b" });
      if (next === "like the one before it") {
        await charged(home, { date: "2026-06-04" }, { mark: "c" });
        await end(await admitted(), status);
      }
      const first = await admitted();
      if (next === "while the next cannot be looked up")
        vi.spyOn(admission, "receiptsToRead").mockImplementation(() => {
          throw new Error("synthetic failure");
        });
      const slot = { acquired: true, activeCount: 1, earliestExpiryMs: null };
      vi.spyOn(coordinatorHost, "loadCoordinatorRuntime").mockResolvedValue(
        fromPartial({
          deliverPurchaseDispatch: async () => undefined,
          coordinatorEnvironment: () => ({
            coordinator: () => ({
              work: async () => {
                await end(first, status);
                return { state: "idle" };
              },
            }),
          }),
        }),
      );
      setCfEnv(
        fromPartial<Env>({
          CRON_GATE: {
            idFromName: () => fromPartial({}),
            get: () =>
              fromPartial({
                acquireSlot: async () => slot,
                releaseSlot: async () => undefined,
                checkProviderGate: async () => ({ admitted: true }),
              }),
          },
          BACKGROUND_QUEUE: { sendBatch: async () => undefined },
        }),
      );
      expect(
        await executeRunStepJob(ctx.db, {
          runId: first.id,
          purpose: "purchase_repair",
        }),
      ).toMatchObject({ status: "terminal", runStatus: status });
      expect(await started()).toHaveLength(count);
    },
  );

  it("counts a repair by hand on the same mail and payment as tried", async () => {
    const home = await household();
    const { target } = await charged(home);
    const { run: byHand } = await repairRun(home, target);
    expect(await admit()).toBeNull();
    await end(byHand, "failed");
    const again = await admitted();
    await discardSyntheticAdmission(ctx.db, eq(run.id, again.id));
    await end(byHand);
    expect(await admit()).toBeNull();
    await receive(home, target, { mark: "b" });
    expect(await admit()).not.toBeNull();
  });

  it.each<
    [string, (home: Household, target: { id: PurchaseId }) => Promise<unknown>]
  >([
    ["its member has not turned it on", (home) => allow(home, false)],
    ["the household stopped it", (home) => allow(home, true, false)],
    [
      "the charge is pending",
      () => q().update(financialTransaction).set({ status: "pending" }),
    ],
    [
      "the charge also paid for something else",
      () => q().update(financialTransaction).set({ amount: 2500n }),
    ],
    [
      "the charge only just posted",
      () =>
        q()
          .update(financialTransaction)
          .set({ status: "observed", postedDate: householdLocalDate() }),
    ],
    [
      "the payment is no charge",
      () => q().update(financialTransaction).set({ kind: "fee" }),
    ],
    [
      "the charge is deleted",
      () => q().update(financialTransaction).set({ deletedAt: new Date() }),
    ],
    [
      "its account is deleted",
      () => q().update(financialAccount).set({ deletedAt: new Date() }),
    ],
    [
      "its import still holds the mail",
      () => q().update(email).set({ status: "researching" }),
    ],
    [
      "another member alone uses the card",
      async (home) => {
        const { party } = await partner(home);
        await q().update(financialAccount).set({ ledgerPartyId: party.id });
      },
    ],
  ])("starts nothing while %s", async (_, block) => {
    const home = await household();
    const { target } = await charged(home);
    await block(home, target);
    expect(await admit()).toBeNull();
  });

  const recordBillingUndo = (purchaseId: PurchaseId) =>
    q()
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "none",
        subject: `repairWrite:${crypto.randomUUID()}`,
        slot: "synthetic",
        field: "repairWrite",
        value: { kind: "fill_from_billing", purchaseId },
        actorKind: "member",
      });

  it("leaves a purchase alone once a member undid its fill from a billing page", async () => {
    const home = await household();
    const { target } = await charged(home);
    const active = await admitted();
    await recordBillingUndo(target.id);
    expect(await loadActivePurchaseRepairRun(ctx.db, active.id)).toBeNull();
    await discardSyntheticAdmission(ctx.db, eq(run.id, active.id));
    expect(await admit()).toBeNull();
  });

  it("starts nothing in the quiet hours, without a mail or for a refused one", async () => {
    const home = await household();
    const { target } = await charged(home, {}, { decision: "dismissed" });
    expect(await admit()).toBeNull();
    await receive(home, target, { mark: "b", linked: false });
    expect(await admit()).toBeNull();
    await receive(home, target, { mark: "c" });
    // 22:50 at home, too close to the quiet hours to finish. The harness puts
    // the clock back.
    Object.assign(globalThis, {
      [Symbol.for("cubby.test.admission-clock-offset")]:
        Date.parse("2026-06-02T05:50:00Z") - Date.now(),
    });
    expect(await admit()).toBeNull();
  });

  describe("for a purchase without a buyer or store account", () => {
    async function unowned(home: Household) {
      const { target, mail } = await charged(home);
      await change(target, { purchaserOverrideId: null });
      return { target, mail };
    }

    it("lets the member whose mailbox has the receipt fill it and undo that", async () => {
      const home = await household();
      const { target, mail } = await unowned(home);
      const active = await admitted();
      const { emailShortcode } = mail.cite;
      const context = await loadPurchaseRepairContext(ctx.db, active.id);
      expect(context).toMatchObject({
        purchase: {
          emails: [{ shortcode: emailShortcode }],
          expenses: [{}],
        },
      });
      const receipt = applied(await itemize(active, target, mail.cite));
      expect(await lines(target.id)).toMatchObject(ITEMS);
      expect(
        await readUndoableWrites(
          ctx.db,
          home.party.id,
          parseShortcodeFor("purchase", target.shortcode),
        ),
      ).toMatchObject([{ receiptRef: receipt.receiptRef }]);
      await end(active);
      await fixture.undoWrite(home, target.id, receipt.receiptRef);
      expect(await lines(target.id)).toHaveLength(1);
    });

    it.each<
      [
        string,
        (
          home: Household,
          target: { id: PurchaseId },
          other: Awaited<ReturnType<typeof partner>>,
          mail: Awaited<ReturnType<typeof receive>>,
        ) => Promise<unknown>,
      ]
    >([
      [
        "another member's mail is linked too",
        (home, target, { party }) =>
          receive(home, target, { mark: "b", ledgerPartyId: party.id }),
      ],
      [
        "another member is recorded as its buyer",
        (_, target, { party }) =>
          change(target, { purchaserOverrideId: party.id }),
      ],
      [
        "it is on another member's store account",
        (_, target, { account }) =>
          change(target, { vendorAccountId: account.id }),
      ],
      [
        "the link is taken back",
        (_, target, __, mail) => decide(mail, target, "dismissed"),
      ],
    ])("leaves it alone once %s, also midway", async (_, claimIt) => {
      const home = await household();
      const { target, mail } = await unowned(home);
      const active = await admitted();
      await claimIt(home, target, await partner(home), mail);
      expect(await loadActivePurchaseRepairRun(ctx.db, active.id)).toBeNull();
      await expect(itemize(active, target, mail.cite)).rejects.toThrow(
        "no longer active",
      );
      await discardSyntheticAdmission(ctx.db, eq(run.id, active.id));
      expect(await admit()).toBeNull();
    });

    it("takes no mail for it in a Run by hand while another member alone uses the card", async () => {
      const home = await household();
      const { target, mail } = await unowned(home);
      const { party } = await partner(home);
      const byHand = await repairRun(home, target);
      await q().update(financialAccount).set({ ledgerPartyId: party.id });
      expect(await byHand.itemize(mail.cite)).toMatchObject({
        status: "refused",
        reason: "needs_member",
        field: "payments",
      });
      await change(target, { purchaserOverrideId: home.party.id });
      applied(await byHand.itemize({ ...mail.cite, requestKey: "second" }));
    });

    it("gives its mail's owner no other way to change it", async () => {
      const home = await household();
      const { target } = await unowned(home);
      const byHand = await repairRun(home, target);
      await expect(byHand.itemize()).rejects.toThrow("no longer available");
      const member = { ledgerPartyId: home.party.id, userId: ctx.actor.userId };
      const charges = () => memberCharges(ctx.db, member, [home.vendor.id]);
      expect(await charges()).toEqual([]);
      await change(target, { purchaserOverrideId: home.party.id });
      expect(await charges()).toHaveLength(1);
    });
  });

  it("refuses a mail that is linked to another purchase too", async () => {
    const home = await household();
    const { target, mail } = await charged(home);
    const active = await admitted();
    const other = await bankPurchase(home, { amount: 35, date: "2026-03-20" });
    // The mail tells of a second order.
    await q().insert(orderMailEvent).values({
      orderMailId: mail.id,
      event: "placed",
      orderId: null,
      sourceKey: "synthetic-second",
    });
    await decide(mail, other, "linked");
    expect(await itemize(active, target, mail.cite)).toMatchObject({
      status: "refused",
      reason: "unclear_evidence",
    });
  });

  it("refuses a receipt of another total than the charge", async () => {
    const home = await household();
    const { target, mail } = await charged(home, { amount: 21 });
    expect(await itemize(await admitted(), target, mail.cite)).toMatchObject({
      status: "refused",
    });
    expect(await lines(target.id)).toHaveLength(1);
  });

  it("scopes the locked recheck to the chosen purchase", async () => {
    const home = await household();
    const { target } = await charged(home);
    const readSpy = vi.spyOn(admission, "receiptsToRead");
    const active = await admitted();
    expect(active.input.purchaseId).toBe(target.id);
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(readSpy.mock.calls[0]?.[2]).toBeUndefined();
    expect(readSpy.mock.calls[1]?.[2]).toEqual({ purchaseId: target.id });
  });

  it("honors a receipt snooze applied before the locked recheck", async () => {
    const home = await household();
    const { target } = await charged(home);
    const original = admission.receiptsToRead;
    const readSpy = vi.spyOn(admission, "receiptsToRead");
    readSpy.mockImplementationOnce(async (...args) => {
      const rows = await original(...args);
      await mutateWorkPriority(ctx.db, ctx.actor, home.party.id, {
        id: parseShortcodeFor("purchase", target.shortcode),
        check: "purchase_itemization",
        intent: "snooze",
        until: new Date(Date.now() + 86_400_000).toISOString(),
        reason: "Synthetic snooze before claim",
        revision: null,
      });
      return rows;
    });
    expect(await admit()).toBeNull();
  });

  it.each<
    [
      string,
      boolean,
      (home: Household, target: { id: PurchaseId }) => Promise<unknown>,
    ]
  >([
    [
      "a new receipt arrives (changes clientKey)",
      true,
      (home, target) => receive(home, target, { mark: "b" }),
    ],
    [
      "an undo of a billing fill is recorded",
      true,
      (_, target) => recordBillingUndo(target.id),
    ],
    [
      "ownership moves to another member",
      false,
      async (home, target) => {
        const { party } = await partner(home);
        await change(target, { purchaserOverrideId: party.id });
      },
    ],
    [
      "a second allocation splits the payment into parts",
      false,
      async (home, target) => {
        const extra = await insert(ctx.db, "financialTransaction", {
          accountId: home.card.id,
          kind: "purchase",
          status: "posted",
          amount: 500n,
          postedDate: "2026-01-01",
        });
        await q().insert(financialTransactionAllocation).values({
          transactionId: extra.id,
          purchaseId: target.id,
          amountMinor: 500n,
        });
      },
    ],
  ])(
    "does not admit when %s between choice and locked recheck",
    async (_, expectScopedRecheck, mutate) => {
      const home = await household();
      const { target } = await charged(home);
      const original = admission.receiptsToRead;
      const outcome = {
        completed: false,
        failed: false,
        error: undefined as unknown,
      };
      const readSpy = vi
        .spyOn(admission, "receiptsToRead")
        .mockImplementation(async (db, member, scope) => {
          const rows = await original(db, member, scope);
          if (!scope && !outcome.completed && !outcome.failed) {
            try {
              await mutate(home, target);
              outcome.completed = true;
            } catch (error) {
              outcome.failed = true;
              outcome.error = error;
              throw error;
            }
          }
          return rows;
        });
      expect(await admit()).toBeNull();
      if (outcome.failed) throw outcome.error;
      expect(outcome.completed).toBe(true);
      expect(readSpy.mock.calls.map(([, , scope]) => scope)).toEqual(
        expectScopedRecheck
          ? [undefined, { purchaseId: target.id }]
          : [undefined],
      );
    },
  );
});
