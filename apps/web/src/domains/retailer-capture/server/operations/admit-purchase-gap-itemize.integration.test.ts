import { browserPageReference } from "@cubby/schemas/browser-repair";
import { systemActor } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, isNotNull, sql } from "drizzle-orm";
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
import { purchaseFinancialMismatch } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import {
  orderMailContentKey,
  productionOrderMailContentStorage,
  putOrderMailContent,
} from "~/domains/mail/server/repo/order-mail-content-storage";
import { answerNeedsYouQuestion } from "~/domains/needs-you/server/repo/answer-needs-you";
import { readNeedsYouQuestions } from "~/domains/needs-you/server/repo/read-needs-you";
import {
  mailSource,
  memberImport,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { convergeFinancialEvidence } from "~/domains/purchase-money/server/repo/financial-convergence";
import { recordUndoneOrder } from "~/domains/purchase-money/server/repo/itemization-undo";
import { undoPurchaseItemization } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { householdDateTime, shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { vendorAccount } from "~/server/db/schema";
import {
  auditLog,
  deviceAlertDelivery,
  email,
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  orderMail,
  purchase,
  run,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import {
  admitDailyQuestions,
  DAILY_QUESTIONS_KEY_PREFIX,
} from "~/server/generic/push/repo/admission";
import { givePhone } from "~/server/generic/push/repo/delivery.fixtures";

import { signedInSince } from "../repo/browser-evidence";
import { revokeMemberGrant } from "../repo/grants";
import * as orderMails from "../repo/order-mail";
import {
  purchaseGapFixture,
  today,
  HOST,
  pageOf,
  ORIGIN,
} from "./admit-purchase-gap.fixtures";
import { answerRepairQuestion } from "./answer-repair-question";
import type { ActiveGrant } from "./capture-endpoint";
import { partyOf } from "./itemize-purchase.fixtures";
import { linkProducts } from "./link-products";
import { saveOrderPage, undoRepairWrite } from "./save-order-page";

// Every member, store, order number and page here is synthetic.
describe("a repair Run that Cubby starts by itself", () => {
  const ctx = withTestDb();
  const {
    household,
    q,
    readPage,
    finish,
    repairs,
    partnerOf,
    readyToItemize,
    load,
    receiptMail,
    visit,
    claimed,
    report,
    browser,
    repairAsMember,
    setRepairWritesSwitch,
  } = purchaseGapFixture(ctx);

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
    setCfEnv(undefined);
    vi.restoreAllMocks();
  });

  describe("under way", () => {
    describe("an order its store confirmed by mail, before any payment", () => {
      const NOON = 12 * 3_600_000;
      const provenBy = (domain: string) =>
        `mx.google.com; dmarc=pass header.from=${domain}`;
      type Home = Awaited<ReturnType<typeof household>>;
      type MailShape = {
        key?: string;
        owner?: LedgerPartyId;
        /** The address's part after the @. */
        from?: string;
        /** After the start of yesterday, for the household. */
        cameAfter?: number;
        total?: number;
        orderedAt?: string | null;
        authentication?: string | null;
        subject?: string;
        event?: "confirmation" | "cancelled";
      };
      type Refusal = [
        what: string,
        shape: MailShape,
        change?: (order: Awaited<ReturnType<typeof booked>>) => Promise<void>,
      ];
      const yesterday = () => shiftPlainDate(today(), -1);

      /** Import one mail about the order, as Pi would. */
      async function mailed(home: Home, shape: MailShape = {}) {
        const { key = "a", total = 20, event = "confirmation" } = shape;
        const received = new Date(
          householdDateTime(yesterday()).getTime() + (shape.cameAfter ?? NOON),
        );
        const { from = HOST, authentication = provenBy(from) } = shape;
        // The store wrote to the member's own address, so the order is theirs.
        const [recipient] = await q()
          .select({ to: user.email })
          .from(user)
          .where(eq(user.id, home.primary.member.userId));
        if (!recipient?.to?.trim())
          throw new Error("Missing synthetic mail recipient");
        const mail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: shape.owner ?? home.party.id,
          messageId: `synthetic-confirmation-${key}`,
          checksum: key.repeat(64),
          sender: `orders@${from}`,
          subject: shape.subject ?? "Your order SYN-1001",
          receivedAt: received,
          content: {
            snippet: null,
            bodyText: `Order SYN-1001\nTotal $${total}.00`,
            bodyHtml: null,
            headers: {
              from: `orders@${from}`,
              to: recipient.to,
              ...(authentication && {
                "authentication-results": authentication,
              }),
            },
          },
        });
        const { committed } = await memberImport(ctx.db, ctx.actor, {
          key: `mail-${key}`,
          orders: [
            {
              stableOrderId: `mail-${key}`,
              vendorId: parseShortcodeFor("vendor", home.vendor.shortcode),
              source: mailSource(mail),
              extraction: {
                ...(event === "cancelled"
                  ? { status: "ready" }
                  : {
                      status: "needs_review",
                      reason: "open_total",
                      detail: "Synthetic items leave part of the total open.",
                    }),
                candidate: {
                  orderId: "SYN-1001",
                  orderedAt: shape.orderedAt ?? null,
                  merchant: "Synthetic store",
                  currency: "USD",
                  printedGrandTotal: total,
                  sourceEvent: event,
                  lines: [
                    { title: "Pine mug", amount: 12, lineKind: "principal" },
                    {
                      title: "Oak tray",
                      amount: event === "cancelled" ? total - 12 : 6,
                      lineKind: "principal",
                    },
                  ],
                  payments: [],
                },
              },
            },
          ],
        });
        return { mail, committed };
      }

      async function booked(shape: MailShape = {}) {
        const home = await household();
        const { committed, mail } = await mailed(home, shape);
        const [target] = await q()
          .update(purchase)
          .set({ itemizationExpectation: "required" })
          .where(eq(purchase.shortcode, committed.items[0]!.purchaseId!))
          .returning();
        return { home, target: target!, mail };
      }

      /** Its Run, with the page read. */
      async function read({
        day,
        printed = "Visa ending in 4242",
        ending = "4242",
        ...shape
      }: MailShape & {
        day?: string;
        printed?: string;
        ending?: string;
      } = {}) {
        const order = await booked(shape);
        const page = await readPage(
          order.home,
          order.target,
          day ?? order.target.date!,
          { ending, tip: 0, printed },
        );
        return { ...order, ...page };
      }

      /** The bank's charge, matched as its feed matches it. */
      async function charged(home: Home, amount: number) {
        const card = await insert(ctx.db, "financialAccount", {
          name: "Synthetic card",
          identity: { kind: "cash" },
          ledgerPartyId: home.party.id,
          cardNumbers: [
            {
              last4: "4242",
              kind: "primary",
              validFrom: null,
              validTo: null,
              note: null,
            },
          ],
        });
        const charge = await seedBankTransaction(ctx.db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount: moneyToMinor(amount),
          transactionDate: today(),
          postedDate: today(),
          merchant: home.vendor.name,
        });
        await convergeFinancialEvidence(
          ctx.db,
          {
            transactionId: parseShortcodeFor(
              "financialTransaction",
              charge.shortcode,
            ),
          },
          systemActor(),
        );
        return { charge };
      }
      const linesOf = async (id: PurchaseId) =>
        (
          await q()
            .select({ basis: expense.lineBasis, cost: expense.cost })
            .from(expense)
            .where(and(eq(expense.purchaseId, id), notDeleted(expense)))
            .orderBy(expense.cost)
        ).map(({ basis, cost }) => [basis, cost]);
      const ITEMS = [
        ["item_line", 800n],
        ["item_line", 1200n],
      ];
      const TOTAL = [["allocation", 2000n]];
      const paidFor = async (id: PurchaseId) =>
        (
          await q()
            .select({ amount: financialTransactionAllocation.amountMinor })
            .from(financialTransactionAllocation)
            .where(
              and(
                eq(financialTransactionAllocation.purchaseId, id),
                notDeleted(financialTransactionAllocation),
              ),
            )
        ).map(({ amount }) => amount);

      it.each([
        ["prints its card", {}],
        ["prints no card", { printed: "Visa $20.00", ending: "" }],
      ])(
        "saves its items and page when that %s, and undoes both after the charge",
        async (_what, change) => {
          const ready = await read(change);
          const { home, target, mail } = ready;
          const started = await load(ready.code);
          expect(started.input).toMatchObject({
            admission: { confirmationEmailId: mail.emailId },
          });
          expect(await linesOf(target.id)).toEqual(TOTAL);
          const receipt = await ready.itemize();
          if (receipt.status !== "applied")
            throw new Error(JSON.stringify(receipt));
          const locators = () =>
            q()
              .select({
                orderKey: browserOrderLocator.orderKey,
                orderId: browserOrderLocator.orderId,
                purchaseId: browserOrderLocator.purchaseId,
                detailUrl: browserOrderLocator.detailUrl,
                verifiedAt: browserOrderLocator.verifiedAt,
                receiptFingerprint: browserOrderLocator.receiptFingerprint,
              })
              .from(browserOrderLocator)
              .where(
                and(
                  eq(browserOrderLocator.ledgerPartyId, home.party.id),
                  eq(browserOrderLocator.vendorId, home.vendor.id),
                ),
              )
              .orderBy(browserOrderLocator.orderKey);
          const before = await locators();
          const page = await saveOrderPage(
            ctx.db,
            { ...ctx.actor, writeSource: "pi_repair" },
            ready.enter,
            {
              requestKey: "page",
              purchaseShortcode: parseShortcodeFor(
                "purchase",
                target.shortcode,
              ),
              pageRef: ready.pageRef,
              orderId: "SYN-1001",
            },
          );
          if (page.status !== "applied") throw new Error(JSON.stringify(page));
          expect(await locators()).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                orderKey: "order:SYN-1001",
                purchaseId: target.id,
                detailUrl: expect.stringContaining("SYN-1001"),
              }),
            ]),
          );
          expect(await linesOf(target.id)).toEqual(ITEMS);

          await charged(home, 20);
          expect(await paidFor(target.id)).toEqual([2000n]);
          expect(await linesOf(target.id)).toEqual(ITEMS);

          const undo = (receiptRef: typeof page.receiptRef) =>
            undoRepairWrite(
              ctx.db,
              { ...ctx.actor, writeSource: "repair_undo" },
              home.party.id,
              {
                purchaseShortcode: parseShortcodeFor(
                  "purchase",
                  target.shortcode,
                ),
                receiptRef,
              },
            );
          await undo(page.receiptRef);
          expect(await locators()).toEqual(before);
          await undo(receipt.receiptRef);
          expect(
            await q()
              .selectDistinct({
                source: auditLog.writeSource,
                runId: auditLog.runId,
              })
              .from(auditLog)
              .where(isNotNull(auditLog.writeSource))
              .orderBy(auditLog.writeSource),
          ).toEqual([
            { source: "pi_repair", runId: null },
            { source: "repair_undo", runId: null },
          ]);
          expect(await linesOf(target.id)).toEqual(TOTAL);
          expect(await paidFor(target.id)).toEqual([2000n]);
          await finish(ready.code);
          expect(await home.admit()).toBeNull();
        },
      );

      it.each<Refusal>([
        ["no result about its sender", { authentication: null }],
        [
          "a failed one",
          { authentication: provenBy(HOST).replace("=pass", "=fail") },
        ],
        ["an ordering platform's mail", { from: "toasttab.com" }],
        [
          "a forwarded copy",
          {},
          async ({ mail }) => {
            const contentObjectKey = orderMailContentKey(
              mail.id,
              crypto.randomUUID(),
            );
            await putOrderMailContent(
              productionOrderMailContentStorage,
              contentObjectKey,
              {
                ...mail.content,
                bodyText: `---------- Forwarded message ----------\n${mail.content.bodyText}`,
              },
            );
            await q()
              .update(orderMail)
              .set({ contentObjectKey })
              .where(eq(orderMail.id, mail.id));
          },
        ],
        [
          "another printed day than the recorded one",
          {},
          async ({ target }) => {
            await q()
              .update(purchase)
              .set({ date: shiftPlainDate(target.date!, -1) })
              .where(eq(purchase.id, target.id));
          },
        ],
        [
          "another total than the recorded one",
          {},
          async ({ target }) => {
            await q()
              .update(purchase)
              .set({ statedTotal: 2100n })
              .where(eq(purchase.id, target.id));
          },
        ],
        [
          "a second confirmation of its number",
          {},
          async ({ home }) => {
            await mailed(home, { key: "b" });
          },
        ],
        [
          "a cancellation",
          {},
          async ({ home }) => {
            await mailed(home, { key: "c", event: "cancelled" });
          },
        ],
        [
          "an original that cannot be read",
          {},
          async ({ mail }) => {
            await q()
              .update(orderMail)
              .set({ contentObjectKey: "order-mail-content/gone/gone.json.gz" })
              .where(eq(orderMail.id, mail.id));
          },
        ],
      ])("starts nothing on %s", async (_what, shape, change) => {
        const order = await booked(shape);
        await change?.(order);
        expect(await order.home.admit()).toBeNull();
        expect(await repairs()).toBe(0);
      });

      it("starts nothing when that mail's stored copy changes before its Run is locked", async () => {
        const { home, mail } = await booked();
        const { isSentByStore } = orderMails;
        const check = vi
          .spyOn(orderMails, "isSentByStore")
          .mockImplementationOnce(async (confirmation) => {
            const sent = await isSentByStore(confirmation);
            const contentObjectKey = orderMailContentKey(
              mail.id,
              crypto.randomUUID(),
            );
            await putOrderMailContent(
              productionOrderMailContentStorage,
              contentObjectKey,
              mail.content,
            );
            await q()
              .update(orderMail)
              .set({ contentObjectKey })
              .where(eq(orderMail.id, mail.id));
            return sent;
          });
        expect(await home.admit()).toBeNull();
        expect(await check.mock.results[0]!.value).toBe(true);
        expect(await repairs()).toBe(0);
        // Nothing is spent, so its new copy is checked afresh.
        expect(await home.admit()).not.toBeNull();
      });

      it("starts nothing on a mail in another member's mailbox", async () => {
        const { home, target, mail } = await booked();
        const partner = await partnerOf(home);
        await q()
          .update(email)
          .set({ ledgerPartyId: partner.party.id })
          .where(eq(email.id, mail.emailId));
        await q()
          .update(orderMail)
          .set({ ledgerPartyId: partner.party.id })
          .where(eq(orderMail.id, mail.id));
        expect(await home.admit()).toBeNull();
        expect(await home.admit(partner.primary)).toBeNull();
        expect(await linesOf(target.id)).toEqual(TOTAL);
      });

      it.each([
        ["another day", { day: shiftPlainDate(today(), -2) }],
        [
          "the evening before a mail that came after midnight",
          { cameAfter: 5 * 60_000, day: shiftPlainDate(today(), -2) },
        ],
        [
          "the day it came, when the mail prints another",
          {
            orderedAt: shiftPlainDate(today(), -2),
            day: shiftPlainDate(today(), -1),
          },
        ],
        [
          "a second total",
          { printed: "Visa ending in 4242\nAmount charged $25.00" },
        ],
      ])("saves nothing from a page that prints %s", async (_what, change) => {
        const { target, itemize } = await read(change);
        expect(await itemize()).toMatchObject({
          status: "refused",
          reason: "needs_member",
        });
        expect(await linesOf(target.id)).toEqual(TOTAL);
      });

      it("takes the day the mail prints over the day it came", async () => {
        const day = shiftPlainDate(today(), -2);
        const { target, itemize } = await read({ orderedAt: day, day });
        expect(await itemize()).toMatchObject({ status: "applied" });
        expect(await linesOf(target.id)).toEqual(ITEMS);
      });

      it("saves the items when the exact charge comes while the page is read", async () => {
        const { home, target, itemize } = await read();
        expect(
          await itemize("first", async () => {
            await charged(home, 20);
          }),
        ).toMatchObject({ status: "applied" });
        expect(await paidFor(target.id)).toEqual([2000n]);
        expect(await linesOf(target.id)).toEqual(ITEMS);
      });

      it.each([
        ["a second confirmation", { key: "b" }],
        ["a cancellation", { key: "c", event: "cancelled" }],
      ] satisfies [string, MailShape][])(
        "stops when %s comes while the page is read",
        async (_what, shape) => {
          const { home, target, itemize } = await read();
          await expect(
            itemize("first", async () => {
              await mailed(home, shape);
            }),
          ).rejects.toThrow(/no longer active/);
          expect(
            (await linesOf(target.id)).some(([basis]) => basis === "item_line"),
          ).toBe(false);
        },
      );

      it("keeps the items when another amount is charged later", async () => {
        const { home, target, itemize } = await read();
        expect(await itemize()).toMatchObject({ status: "applied" });
        const { charge } = await charged(home, 23);
        expect(await linesOf(target.id)).toEqual(ITEMS);
        expect(await paidFor(target.id)).toEqual([]);
        // The bank booked it on a purchase of its own. Linked to the order, it
        // shows as a settlement mismatch there.
        const mismatch = async () =>
          (
            await q()
              .select({
                is: sql<boolean>`${purchaseFinancialMismatch(sql`${outer(purchase.id)}`)}`,
              })
              .from(purchase)
              .where(eq(purchase.id, target.id))
          )[0]!.is;
        expect(await mismatch()).toBe(false);
        await q()
          .update(financialTransactionAllocation)
          .set({ purchaseId: target.id })
          .where(eq(financialTransactionAllocation.transactionId, charge.id));
        expect(await mismatch()).toBe(true);
      });

      it("tries again on the payment after the page did not fit the mail", async () => {
        const { home, code, itemize } = await read({
          day: shiftPlainDate(today(), -2),
        });
        expect(await itemize()).toMatchObject({ status: "refused" });
        await finish(code);
        expect(await home.admit()).toBeNull();
        await charged(home, 20);
        expect(await home.admit()).not.toBeNull();
      });
    });

    describe("a login nothing has proven", () => {
      const lines = () =>
        q().$count(expense, eq(expense.lineBasis, "item_line"));
      const saveFrom = (
        { target, enter, pageRef }: Awaited<ReturnType<typeof readyToItemize>>,
        page = pageRef,
      ) =>
        saveOrderPage(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey: page,
            purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
            pageRef: page,
            orderId: "SYN-1001",
          },
        );

      it("saves nothing before the order page matches the payment in full", async () => {
        const ready = await readyToItemize();
        const { code, itemize } = ready;
        const { input } = await load(code);
        expect(input).toMatchObject({ admission: { orderNumber: "SYN-1001" } });
        // Its payment let it start, which is no one mail.
        expect(JSON.stringify(input)).not.toContain("confirmationEmailId");
        await expect(saveFrom(ready)).rejects.toThrow(
          /Itemize this purchase first/,
        );
        expect(await itemize()).toMatchObject({ status: "applied" });
        expect(await saveFrom(ready)).toMatchObject({ status: "applied" });
      });

      it.each([
        ["linked", true],
        ["unlinked", false],
      ])(
        "does not take a receipt mail as proof of whose login it is: %s",
        async (_what, linked) => {
          const ready = await readyToItemize();
          const { home, target, text, itemize } = ready;
          const cited = await receiptMail(home, target.id, text, linked);
          expect(await itemize("first", undefined, cited)).toMatchObject({
            status: "applied",
          });
          await expect(saveFrom(ready)).rejects.toThrow(
            /Itemize this purchase first/,
          );
        },
      );

      it.each([
        ["no printed card", { ending: "" }],
        ["unknown card", {}],
        ["another day", {}],
        ["a card only the readers give", { printed: "Visa $20.00" }],
        [
          "digits that are no card's",
          { printed: "Visa $20.00\nContact phone ending in 4242" },
        ],
        [
          "digits under another label",
          { printed: "Visa $20.00\nContact phone\n•••• 4242" },
        ],
        [
          "a card from a list of them",
          { printed: "Visa $20.00\nYour cards\nVisa ending in 4242" },
        ],
        [
          "two different totals",
          { printed: "Visa ending in 4242\nAmount charged $25.00" },
        ],
        [
          "a card saved for later",
          { printed: "Visa $20.00\nSaved cards\nVisa ending in 4242" },
        ],
        [
          "two cards of the account",
          { printed: "Visa ending in 4242 $20.00\nVisa ending in 4343" },
        ],
        ["an order from long before the recorded date", { lag: 8 }],
        ["an order after the recorded date", { lag: -1 }],
      ] as const)("changes nothing for %s", async (gap, change) => {
        const { itemize, charge, card } = await readyToItemize({
          ...change,
        });
        if (gap === "two cards of the account")
          await q()
            .update(financialAccount)
            .set({
              cardNumbers: ["4242", "4343"].map((last4) => ({
                last4,
                kind: "unknown" as const,
                validFrom: null,
                validTo: null,
                note: null,
              })),
            })
            .where(eq(financialAccount.id, card.id));
        if (gap === "unknown card")
          await q().update(financialAccount).set({ cardNumbers: [] });
        if (gap === "another day")
          await q()
            .update(financialTransaction)
            .set({ transactionDate: shiftPlainDate(today(), -25) })
            .where(eq(financialTransaction.id, charge.id));
        expect(await itemize()).toMatchObject({
          status: "refused",
          reason: "needs_member",
          field: "payments",
        });
        expect(await lines()).toBe(0);
      });

      it("joins no tip charged apart", async () => {
        const { itemize } = await readyToItemize({ tip: 2 });
        expect(await itemize()).toMatchObject({
          status: "refused",
          reason: "needs_member",
          field: "payments",
        });
        expect(await lines()).toBe(0);
        expect(await q().$count(purchase, notDeleted(purchase))).toBe(2);
      });

      it("goes on after the bank's later date gave way to the order's", async () => {
        const ready = await readyToItemize({ lag: 3 });
        expect(await ready.itemize()).toMatchObject({ status: "applied" });
        expect(await saveFrom(ready)).toMatchObject({ status: "applied" });
      });

      it("stops once the recorded date changes", async () => {
        const { target, itemize } = await readyToItemize();
        await q()
          .update(purchase)
          .set({ date: shiftPlainDate(target.date!, 1) })
          .where(eq(purchase.id, target.id));
        await expect(itemize()).rejects.toThrow(/no longer active/);
      });

      it.each(["own", "shared", "lent"] as const)(
        "names the store account only on a card nobody else uses: %s",
        async (use) => {
          const ready = await readyToItemize({
            account: "none",
            pinned: true,
          });
          const { home, target, card } = ready;
          const partner = await partnerOf(home);
          const everyone = await insert(ctx.db, "ledgerParty", {
            kind: "household",
            name: "Synthetic household",
          });
          await q()
            .update(financialAccount)
            .set({
              identity: { kind: "credit_card", network: "visa" },
              // One lent out is still its member's, and no less used by others.
              ledgerPartyId: use === "lent" ? home.party.id : everyone.id,
              primaryCardholderId: home.party.id,
              authorizedUsers:
                use === "own"
                  ? []
                  : [
                      {
                        ledgerPartyId: parseShortcodeFor(
                          "ledgerParty",
                          partner.party.shortcode,
                        ),
                        validFrom: null,
                        validTo: null,
                      },
                    ],
            })
            .where(eq(financialAccount.id, card.id));
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          expect(await lines()).toBe(2);
          expect(await saveFrom(ready)).toMatchObject({ status: "applied" });
          const [row] = await q()
            .select({ account: purchase.vendorAccountId })
            .from(purchase)
            .where(eq(purchase.id, target.id));
          expect(row?.account).toBe(use === "own" ? home.account.id : null);
        },
      );

      it.each([
        ["the same payment", (text: string) => text, "applied"],
        [
          "another total",
          (text: string) =>
            text.replaceAll("$20.00", "$25.00").replace("$8.00", "$13.00"),
          "refused",
        ],
        [
          "another card",
          (text: string) => text.replace("4242", "4343"),
          "refused",
        ],
        [
          "no card",
          (text: string) => text.replace(" ending in 4242", ""),
          "refused",
        ],
        [
          "no clear total",
          (text: string) =>
            text
              .replace(
                "Grand total $20.00",
                "Subtotal $20.00\nShipping $5.00\nAmount charged $25.00",
              )
              .replace("4242 $20.00", "4242 $25.00"),
          "refused",
        ],
      ])(
        "reads the order page again with %s",
        async (_what, change, status) => {
          const ready = await readyToItemize();
          const { home, code } = ready;
          expect(await ready.itemize()).toMatchObject({ status: "applied" });
          await visit(code, pageOf("SYN-1001"), "reread");
          const command = await claimed(home.primary);
          await report(home.primary, command, { text: change(ready.text) });
          expect(
            await saveFrom(ready, await browserPageReference(command.id)),
          ).toMatchObject({ status });
          // Nor does the first page stand once a later one contradicts it.
          expect(await saveFrom(ready)).toMatchObject({ status });
        },
      );

      it.each(["before", "during"] as const)(
        "books nothing after another read shows another card: %s the second reading",
        async (when) => {
          const { home, code, text, itemize } = await readyToItemize({});
          const reread = async () => {
            await visit(code, pageOf("SYN-1001"), "reread");
            await report(home.primary, await claimed(home.primary), {
              text: text.replace("4242", "4343"),
            });
          };
          if (when === "before") await reread();
          expect(
            await itemize("first", when === "during" ? reread : undefined),
          ).toMatchObject({ status: "refused", field: "payments" });
          expect(await lines()).toBe(0);
        },
      );

      describe("a stop of the store account", () => {
        /** A browser that is gone by now met a stop there, a day ago unless
         * the test says when. */
        async function stoppedBefore(
          { home }: { home: Awaited<ReturnType<typeof household>> },
          change: { login?: "other"; at?: Date; grant?: ActiveGrant } = {},
        ) {
          const met = change.grant ?? (await browser(ctx.actor.userId));
          const at = change.at ?? new Date(Date.now() - 86_400_000);
          const reason = change.login ? "identity" : "challenge";
          const check = await insert(ctx.db, "run", {
            actorUserId: ctx.actor.userId,
            ledgerPartyId: home.party.id,
            actorName: "Synthetic member",
            actorEmail: "",
            purpose: "background",
            status: "failed",
            trigger: "scheduled",
          });
          const input = {
            kind: "browser_evidence",
            grantId: met.grantId,
            approval: { vendorAccount: home.profile.vendorAccount },
            result: { kind: "refused", reason },
            [change.login ? "otherLoginAt" : "challengedAt"]: at.toISOString(),
          };
          await q()
            .update(run)
            .set({ endedAt: at, input: sql`${JSON.stringify(input)}::jsonb` })
            .where(eq(run.id, check.id));
          if (change.grant) return;
          await q()
            .update(browserCompanionGrant)
            .set({ revokedAt: new Date() })
            .where(eq(browserCompanionGrant.id, met.grantId));
        }
        const ended = ({ account }: Awaited<ReturnType<typeof household>>) =>
          q().$count(
            vendorAccount,
            signedInSince({ vendorAccountId: account.id }),
          );

        it.each([
          ["of another login", { login: "other" as const }],
          ["by a browser that is gone", {}],
        ])(
          "%s ends once its member starts a Run there",
          async (_what, stop) => {
            const home = await household();
            await home.order("SYN-1001");
            await home.payAll();
            const code = await home.admit();
            await finish(code);
            await finish((await repairAsMember(home, code)).runShortcode);
            // The check, and the member's own earlier Run, came before the stop.
            const before = new Date(Date.now() - 2 * 86_400_000);
            await q().update(run).set({ createdAt: before, endedAt: before });
            await stoppedBefore({ home }, stop);
            expect(await ended(home)).toBe(0);
            const { runShortcode } = await repairAsMember(home, code);
            expect(await ended(home)).toBe(1);
            const own = eq(run.shortcode, runShortcode);
            await q().update(run).set({ trigger: "scheduled" }).where(own);
            expect(await ended(home)).toBe(0);
            // One about a product opens nobody's orders.
            await q()
              .update(run)
              .set({
                trigger: "manual",
                input: sql`${run.input} || '{"productId":"any"}'::jsonb`,
              })
              .where(own);
            expect(await ended(home)).toBe(0);
          },
        );
      });

      it("keeps the proof to the dispatch that gave it", async () => {
        const ready = await readyToItemize();
        const { code } = ready;
        expect(await ready.itemize()).toMatchObject({ status: "applied" });
        const { id } = await load(code);
        const generation = crypto.randomUUID();
        await q()
          .update(run)
          .set({ dispatchEventId: generation })
          .where(eq(run.id, id));
        // It could use nothing the page says, so the page is not read again.
        expect(await visit(code, pageOf("SYN-1001"))).toMatchObject({
          status: "refused",
        });
        await expect(
          saveFrom({
            ...ready,
            enter: (db, work) =>
              withTransactionDatabase(db, (tx) =>
                work(tx, { runId: id, generation }),
              ),
          }),
        ).rejects.toThrow(/Itemize this purchase first/);
      });
    });

    it("asks only what its member has to decide", async () => {
      const { home, target, pageRef, enter, itemize } = await readyToItemize();
      expect(await itemize()).toMatchObject({ status: "applied" });
      const save = () =>
        saveOrderPage(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey: "page",
            purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
            pageRef,
            orderId: "SYN-1001",
          },
        );
      const questions = async () =>
        (
          await readNeedsYouQuestions(ctx.db, {
            memberPartyId: home.party.id,
          })
        ).items;
      const saved = {
        ledgerPartyId: home.party.id,
        vendorId: home.vendor.id,
        purchaseId: target.id,
        orderKey: "order:SYN-1001",
        verifiedAt: new Date(),
        detailUrl: `${ORIGIN}/account/orders/SYN-1001`,
      };
      await q().insert(browserOrderLocator).values(saved);
      await givePhone(
        ctx.db,
        { party: home.party, userId: ctx.actor.userId },
        "a",
      );
      expect(await save()).toMatchObject({ reason: "needs_member" });
      // Its member's phone hears of it once, in the next daily notice.
      const told = () =>
        q()
          .select({ key: deviceAlertDelivery.creationKey })
          .from(deviceAlertDelivery);
      expect(await told()).toEqual([]);
      expect(await admitDailyQuestions(ctx.db)).toBe(true);
      expect(await admitDailyQuestions(ctx.db)).toBe(false);
      await q()
        .update(deviceAlertDelivery)
        .set({ creationKey: `${DAILY_QUESTIONS_KEY_PREFIX}2026-01-01` });
      expect(await admitDailyQuestions(ctx.db)).toBe(false);
      expect(await told()).toHaveLength(1);
      const [asked] = await questions();
      expect(asked?.prompt).toBe("Is this the order for this purchase?");
      expect(await q().select().from(browserOrderLocator)).toMatchObject([
        saved,
      ]);

      // A stop also keeps it from asking, but not its member from answering.
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      await expect(save()).rejects.toThrow(/no longer active/);
      const yes = asked!.actions[0]!.id;
      const answered = await answerNeedsYouQuestion(
        ctx.db,
        ctx.actor,
        { questionId: asked!.id, actionId: yes },
        {
          memberPartyId: home.party.id,
          answer: (tx, row) =>
            answerRepairQuestion(tx, ctx.actor, partyOf(home), row, yes),
        },
      );
      // It has its items, so nothing is left to read.
      expect(answered).toMatchObject({ notice: "Saved 1 answer." });
      expect(await q().$count(run, eq(run.trigger, "manual"))).toBe(0);
      expect(await questions()).toEqual([]);
      expect(await q().select().from(browserOrderLocator)).toMatchObject([
        {
          ...saved,
          verifiedAt: expect.any(Date),
          detailUrl: pageOf("SYN-1001"),
        },
      ]);
    });

    it("links its items from its order page", async () => {
      const ready = await readyToItemize();
      const { home, target, code, enter } = ready;
      const actor = { ...ctx.actor, writeSource: "pi_repair" as const };
      const purchaseShortcode = parseShortcodeFor("purchase", target.shortcode);
      const itemized = await ready.itemize();
      if (itemized.status !== "applied") throw new Error("Not itemized");
      const link = async (pageRef: string) => {
        const { lines } = await linkProducts(ctx.db, actor, enter, {
          requestKey: pageRef,
          purchaseShortcode,
          pageRef,
          lines: itemized.expenseShortcodes.map((expenseShortcode) => ({
            expenseShortcode,
            choices: [{ create: {} }],
          })),
        });
        return lines;
      };
      // That page came without links, which says nothing about its items.
      expect(await link(ready.pageRef)).toMatchObject(
        [1, 2].map(() => ({ status: "refused", reason: "source_unusable" })),
      );
      expect(await q().$count(needsYouQuestion)).toBe(0);

      const listing = (name: string) =>
        `${ORIGIN}/products/${name.replaceAll(" ", "-")}`;
      const readAgain = async () => {
        await visit(code, pageOf("SYN-1001"), "reread");
        const command = await claimed(home.primary);
        expect(command.skipImages).toBe(true);
        await report(home.primary, command, {
          text: ready.text,
          links: ["Pine mug", "Oak tray", "Pine mug rack"].map((label, i) => ({
            ref: `l${i}`,
            label,
            href: listing(label),
            kind: "other",
          })),
        });
        return command.id;
      };
      const stored = async (id: string) => {
        const [row] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, id));
        return row!.observation!;
      };
      const again = await readAgain();
      expect((await stored(again)).links.map(({ label }) => label)).toEqual([
        "Pine mug",
        "Oak tray",
      ]);
      const linked = await link(await browserPageReference(again));
      // Lines come back by id, in no set order.
      const [named] = await q()
        .select({ code: expense.shortcode })
        .from(expense)
        .where(eq(expense.name, "Pine mug"));
      const mug = linked.find((line) => line.expenseShortcode === named?.code);
      if (mug?.status !== "applied") throw new Error(JSON.stringify(linked));

      const undo = (receiptRef: string) =>
        undoRepairWrite(ctx.db, ctx.actor, home.party.id, {
          purchaseShortcode,
          receiptRef,
        });
      await undo(mug.receiptRef);
      const [line] = await q()
        .select({ productId: expense.productId })
        .from(expense)
        .where(eq(expense.shortcode, mug.expenseShortcode));
      expect(line).toEqual({ productId: null });
    });

    it("itemizes its own purchase unless stopped, and never after an undo", async () => {
      const { home, target, code, itemize } = await readyToItemize();
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: false });
      await expect(itemize()).rejects.toThrow(/no longer active/);
      // The other flag alone brings it back: each keeps its own value.
      await setRepairWritesSwitch(ctx.db, { enabled: true, unattended: true });
      await setRepairWritesSwitch(ctx.db, { enabled: true });
      const receipt = await itemize();
      if (receipt.status !== "applied")
        throw new Error(JSON.stringify(receipt));
      expect(receipt.expenseShortcodes).toHaveLength(2);
      await finish(code);
      expect(await home.admit()).toBeNull();

      await undoPurchaseItemization(
        ctx.db,
        { ...ctx.actor, writeSource: "repair_undo" },
        { purchaseId: target.id, receiptRef: receipt.receiptRef },
      );
      // Even new evidence does not reopen what a member took back.
      await q()
        .update(purchase)
        .set({ statedTotal: 2100n })
        .where(eq(purchase.id, target.id));
      expect(await home.admit()).toBeNull();
      expect(await repairs()).toBe(1);
    });

    it.each(["this purchase", "another purchase"])(
      "never itemizes again an order a member took back from %s, with no copy held",
      async (where) => {
        const { home, target, itemize } = await readyToItemize();
        if (where === "this purchase") {
          const first = await itemize("earlier");
          if (first.status !== "applied") throw Error("fixture");
          await undoPurchaseItemization(
            ctx.db,
            { ...ctx.actor, writeSource: "repair_undo" },
            { purchaseId: target.id, receiptRef: first.receiptRef },
          );
        } else {
          const undone = await home.order("SYN-9009");
          await recordUndoneOrder(
            ctx.db,
            ctx.actor,
            { orderId: "SYN-1001" },
            {
              purchaseId: undone.id,
              receiptRef: "synthetic",
              vendorId: home.vendor.id,
              ledgerPartyId: home.party.id,
              totalMinor: 2000,
              date: target.date,
            },
          );
        }
        const decisions = await q().select().from(decision);
        const outcome = await itemize("later").catch((error: Error) => ({
          status: "refused",
          detail: error.message,
        }));
        expect(outcome).toMatchObject({
          status: "refused",
          detail: expect.stringMatching(/a member took back|no longer active/),
        });
        expect(await q().select().from(decision)).toEqual(decisions);
        expect(
          await q().$count(
            expense,
            and(eq(expense.lineBasis, "item_line"), notDeleted(expense)),
          ),
        ).toBe(0);
      },
    );

    it.each([
      "waived",
      "cancelled",
      "revoked",
      "not_expected",
      "undo",
      "account",
      "number",
    ])(
      "writes nothing once the purchase is no longer the one: %s",
      async (why) => {
        const { home, target, itemize } = await readyToItemize();
        if (why === "waived")
          await setDataException(
            ctx.db,
            {
              entityId: target.shortcode,
              check: "purchase_itemization",
              reason: "unavailable",
              note: "Synthetic archive expired.",
            },
            ctx.actor,
          );
        if (why === "cancelled")
          await q()
            .update(purchase)
            .set({ lifecycleDisposition: "cancelled" })
            .where(eq(purchase.id, target.id));
        if (why === "not_expected")
          await q()
            .update(purchase)
            .set({ itemizationExpectation: "not_expected" })
            .where(eq(purchase.id, target.id));
        if (why === "revoked")
          await revokeMemberGrant(
            ctx.db,
            ctx.actor.userId,
            home.primary.grantId,
          );

        if (why === "undo") {
          const first = await itemize("earlier");
          if (first.status !== "applied") throw Error("fixture");
          await undoPurchaseItemization(
            ctx.db,
            { ...ctx.actor, writeSource: "repair_undo" },
            { purchaseId: target.id, receiptRef: first.receiptRef },
          );
        }
        if (why === "account") {
          await q()
            .update(vendorAccount)
            .set({ deletedAt: new Date() })
            .where(eq(vendorAccount.id, home.account.id));
          const replacement = await insert(ctx.db, "vendorAccount", {
            ledgerPartyId: home.party.id,
            vendorId: home.vendor.id,
          });
          await q()
            .update(purchase)
            .set({ vendorAccountId: replacement.id })
            .where(eq(purchase.id, target.id));
        }
        if (why === "number")
          await q()
            .update(purchase)
            .set({ orderId: "SYN-2002" })
            .where(eq(purchase.id, target.id));
        const liveLines = () =>
          q()
            .select()
            .from(expense)
            .where(and(eq(expense.purchaseId, target.id), notDeleted(expense)))
            .orderBy(expense.id);
        const before = await liveLines();
        await expect(itemize()).rejects.toMatchObject({
          reason: "RUN_CONTROL_REFUSED",
          message: expect.stringMatching(
            /^(?:This private repair Run is no longer active\.|The purchase is no longer available to this member\.)$/u,
          ),
        });
        expect(await liveLines()).toEqual(before);
      },
    );
  });
});
