import { browserPageReference } from "@cubby/schemas/browser-repair";
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  userId,
  type ExpenseId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  importExtractionOutcome,
  type ImportExtractionOutcome,
  isBrowserReviewHeld,
} from "@cubby/schemas/purchase-import";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  like,
  ne,
  sql,
  type SQL,
} from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { effectiveExpenseSpendingCategorySql } from "~/domains/expense/server/repo/expense-category-resolution";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import {
  dismissNeedsYouByDedupeKey,
  upsertNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/needs-you";
import { ingestAndSettleRetailerCaptures } from "~/domains/purchase-import/server/operations/ingest-and-settle-captures";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import {
  mailSource,
  memberImport,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { convergeFinancialEvidence } from "~/domains/purchase-money/server/repo/financial-convergence";
import {
  loadItemizationGraph,
  readItemizations,
  readRunItemizations,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { MODEL_FOR_TIER } from "~/server/ai/policy/feature-identity";
import { withCfEnv } from "~/server/cf-env";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { appSettings } from "~/server/db/retained-tables";
import {
  financialAccount,
  auditLog,
  decisionCurrentState,
  expense,
  expenseAttribution,
  externalSource,
  financialTransaction,
  financialTransactionAllocation,
  ledgerSourceClaim,
  oauthRefreshToken,
  purchase,
  run,
  shipmentItem,
  sourceOrderObservation,
  spendingCategory,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { shortcodeGenerator } from "~/server/entity-kernel/repo/entity-identity-writer";
import { withDatabaseWriteOutcome } from "~/server/errors/db-errors";
import { jsonSnapshot } from "~/server/lib/canonical-json";

import { captureInputFromExtraction } from "../policy/ai-receipt-extraction";
import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { addToHeldReceipt, releaseHeldReceipt } from "../repo/held-receipts";
import { reusedNumberHolds } from "../repo/receipt-hold";
import {
  claimNextBrowserCommand,
  enqueueBrowserCommand,
  readBrowserCommand,
} from "./browser-command-lifecycle";
import { replayAliases } from "./clip-handler";
import type { OrderReader } from "./itemize-purchase";
import {
  type BankStatus,
  claim,
  type Claim,
  DAY,
  HOST,
  type Household,
  itemizePurchaseFixture,
  ORDER,
  pageText,
  type Reading,
  readingOf,
  YES,
} from "./itemize-purchase.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("itemizing a repair Run's purchase from a stored page", () => {
  const ctx = withTestDb();
  const {
    setRepairWritesSwitch,
    q,
    household,
    bankPurchase,
    repairRun,
    stateOf,
    evidence,
    lines,
    ITEMS,
    undo,
    reconcileObservation,
    applied,
    booked,
    importOrder,
    emptyPurchase,
    refusal,
  } = itemizePurchaseFixture(ctx);

  describe("when no browser picks a page up", () => {
    const setup = async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const repair = await repairRun(home, target);
      const [grant] = await q().select().from(browserCompanionGrant);
      const seen = (at: number) =>
        q()
          .update(browserCompanionGrant)
          .set({ lastSeenAt: new Date(at) });
      await seen(Date.now() - 60_000);
      // Another page than the one the Run already has.
      const url = `https://${HOST}/orders/1001`;
      const request = async (piTaskId = "read") => {
        const commandId = crypto.randomUUID();
        const answer = await enqueueBrowserCommand(ctx.db, repair.run.id, {
          commandId,
          generation: repair.run.dispatchEventId!,
          piTaskId,
          kind: "reread",
          url,
        });
        return { commandId, answer };
      };
      const expire = (commandId: string) =>
        readBrowserCommand(ctx.db, repair.run.id, {
          commandId,
          expireIfPending: true,
        });
      const claim = (now?: Date) =>
        claimNextBrowserCommand(
          ctx.db,
          {
            grantId: grant!.id,
            member: { userId: ctx.actor.userId, ledgerPartyId: home.party.id },
            memberName: home.party.name,
            deviceLabel: "Chrome",
          },
          now,
        );
      return { ...repair, request, expire, claim, seen };
    };

    it.each(["read", "poll"] as const)(
      "keeps the untouched-command retry reason when %s expires it first",
      async (first) => {
        const { request, expire, claim } = await setup();
        const { answer, commandId } = await request();
        expect(answer.status).toBe("queued");
        if (answer.status !== "queued")
          throw new Error("Expected a queued command");
        const afterExpiry = new Date(Date.parse(answer.expiresAt) + 1);
        if (first === "poll") await claim(afterExpiry);
        expect(await expire(commandId)).toMatchObject({
          status: "expired",
          errorCode: "browser_away",
        });
      },
    );

    it("asks for no more pages once the Run has saved something", async () => {
      const { itemize, request, expire, seen } = await setup();
      const waited = await request();
      expect(waited.answer.status).toBe("queued");
      expect(await expire(waited.commandId)).toMatchObject({
        status: "expired",
        errorCode: "browser_away",
      });
      expect(await itemize()).toMatchObject({ status: "applied" });

      expect((await request()).answer).toMatchObject({
        status: "refused",
        reason: expect.stringMatching(/^browser_away: /u),
      });
      // The member is at the browser, so their own request waits as before.
      const own = await request("member:synthetic");
      expect(own.answer.status).toBe("queued");
      await expire(own.commandId);
      // Back since then.
      await seen(Date.now() + 1_000);
      expect((await request()).answer.status).toBe("queued");
    });

    it("keeps waiting while the Run has saved nothing", async () => {
      const { request, expire } = await setup();
      await expire((await request()).commandId);
      expect((await request()).answer.status).toBe("queued");
    });

    it("calls a page a browser took but never returned a timeout", async () => {
      const { itemize, request, expire, claim, seen } = await setup();
      const { commandId } = await request();
      expect((await claim()).command?.id).toBe(commandId);
      // Its lease lapsed, which puts it back in the queue.
      await q()
        .update(browserAgentCommand)
        .set({
          status: "pending",
          claimedByGrantId: null,
          updatedAt: new Date(),
        })
        .where(eq(browserAgentCommand.id, commandId));
      expect((await expire(commandId)).errorCode).toBe("timeout");
      await itemize();
      const late = await request();
      expect(late.answer.status).toBe("queued");
      // The replacement was never claimed. A browser that is back can
      // expire it, but cannot retroactively have taken it.
      await q()
        .update(browserAgentCommand)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(browserAgentCommand.id, late.commandId));
      expect((await claim()).command).toBeNull();
      expect((await expire(late.commandId)).errorCode).toBe("browser_away");
      expect((await request()).answer).toMatchObject({
        status: "refused",
        reason: expect.stringMatching(/^browser_away: /u),
      });
      await seen(Date.now() + 1_000);
      expect((await request()).answer.status).toBe("queued");
    });
  });

  describe("on a page that calls the order's number a transaction's", () => {
    const PHONE = "7788";
    /** Bought in a store by phone the day before the bank has it. */
    async function buy(
      {
        orderId,
        printed = ORDER,
        path = `/purchases/${ORDER}`,
        status,
      }: {
        orderId?: string;
        /** What the page prints as its transaction number. */
        printed?: string;
        /** Where the stored page is. */
        path?: string;
        status?: BankStatus;
      },
      reading: Reading,
    ) {
      const finalUrl = `https://${HOST}${path}`;
      const home = await household();
      await q()
        .update(financialAccount)
        .set({
          cardNumbers: ["4242", PHONE].map((last4) => ({
            last4,
            kind: last4 === PHONE ? "wallet_token" : "primary",
            validFrom: null,
            validTo: null,
            note: null,
          })),
        })
        .where(eq(financialAccount.id, home.card.id));
      const target = await bankPurchase(home, {
        ...(orderId && { orderId }),
        date: "2026-02-04",
        ...(status && { status }),
      });
      const paid = {
        ...claim.payments[0]!,
        label: `Visa **** ${PHONE}`,
        cardLastFour: PHONE,
      };
      const { itemize } = await repairRun(home, target, {
        page: {
          kind: "page",
          finalUrl,
          title: "Purchase details",
          headings: ["Purchase details"],
          text: pageText()
            .replace(`Order # ${ORDER}`, `Transaction number\n${printed}`)
            .replace("Order placed", "Purchase date")
            .replace("Visa ending in 4242", `Visa **** ${PHONE}`),
        },
        reading: { payments: [paid], ...reading },
      });
      return (order: Partial<Claim> = {}) =>
        itemize({
          order: { ...claim, payments: [paid], ...order },
        }).then((result) =>
          result.status === "refused"
            ? [result.reason, result.field]
            : [result.status],
        );
    }
    const unnumbered: Reading = {
      orderId: null,
      warnings: ["Order number is missing."],
      confidence: "low",
    };

    it.each<[string, Reading]>([
      ["gives it", {}],
      ["finds no order number", unnumbered],
    ])("books it by its recorded number when a reader %s", async (_, read) => {
      const send = await buy({ orderId: ORDER }, read);
      expect(await send()).toEqual(["applied"]);
    });

    it.each<[string, Parameters<typeof buy>[0], Reading, string]>([
      [
        "the page prints another",
        { printed: "TEST-2002" },
        {},
        "claim_mismatch",
      ],
      ["a reader gives another", {}, { orderId: "2002" }, "unclear_evidence"],
      [
        "a reader has another doubt",
        {},
        { ...unnumbered, warnings: ["The total may not be final."] },
        "unclear_evidence",
      ],
    ])("refuses it when %s", async (_, page, read, reason) => {
      const send = await buy({ orderId: ORDER, ...page }, read);
      expect((await send())[0]).toBe(reason);
    });

    const TWO = `${ORDER}\nTransaction number\nTEST-2002`;
    const ELSEWHERE = `TEST-2002\nStore number ${ORDER}`;
    it.each<[string, string, string, string?]>([
      ["applied", "its own query", `/purchase?id=${ORDER}`],
      ["applied", "its own path, encoded", "/purchases/TEST%2D1001/"],
      ["unclear_evidence", "the list of two", "/purchases", TWO],
      ["unclear_evidence", "another's", "/purchases/TEST-2002", ELSEWHERE],
      ["unclear_evidence", "a longer number's", `/purchases/${ORDER}-2`],
      ["unclear_evidence", "a longer value's", `/purchase?id=a${ORDER}`],
      ["unclear_evidence", "a fragment's", `/purchases#${ORDER}`],
    ])(
      "answers %s without the reader's number at this address: %s",
      async (answer, _, path, printed) => {
        const send = await buy({ orderId: ORDER, path, printed }, unnumbered);
        expect((await send())[0]).toBe(answer);
      },
    );

    it.each<[string, BankStatus]>([
      ["applied", "posted"],
      ["needs_member", "pending"],
    ])(
      "answers %s for an estimated total that is %s",
      async (answer, status) => {
        const send = await buy(
          { orderId: ORDER, status },
          {
            ...unnumbered,
            warnings: [
              "Order number is missing.",
              "Order total is labeled as estimated.",
            ],
          },
        );
        expect((await send())[0]).toBe(answer);
      },
    );

    it("needs both readings to give a number nobody recorded", async () => {
      const send = await buy({}, unnumbered);
      expect(await send()).toEqual(["unclear_evidence", "orderId"]);
      expect(await send({ orderId: null })).toEqual([
        "claim_mismatch",
        "orderId",
      ]);
    });
  });

  it.each([
    ["without an order number", undefined],
    ["with an order number", ORDER],
  ])(
    "replaces a bank placeholder %s, replays, and undoes it exactly",
    async (_shape, orderId) => {
      const home = await household();
      const target = await bankPurchase(home, { orderId });
      const sibling = await bankPurchase(home, {
        date: "2026-05-20",
        amount: 31,
      });
      const { run: active, itemize } = await repairRun(home, target);
      const before = await stateOf(target.id);
      const siblingBefore = await stateOf(sibling.id);

      const receipt = applied(await itemize());
      expect(receipt).toMatchObject({ replayed: false, undone: false });
      expect(receipt.expenseShortcodes).toHaveLength(2);
      expect(await lines(target.id)).toMatchObject(ITEMS);
      const after = await stateOf(target.id);
      expect(after.allocations).toEqual(before.allocations);
      expect(after.purchases).toMatchObject([
        { orderId: ORDER, statedTotalMinor: 2000 },
      ]);
      expect(await stateOf(sibling.id)).toMatchObject({
        purchases: siblingBefore.purchases,
        expenses: siblingBefore.expenses,
        allocations: siblingBefore.allocations,
      });
      expect(
        await q()
          .select({ updated: run.updated })
          .from(run)
          .where(eq(run.id, active.id)),
      ).toEqual([{ updated: 1 }]);
      expect(await readRunItemizations(ctx.db, active.id)).toMatchObject([
        { receiptRef: receipt.receiptRef, itemCount: 2, undone: false },
      ]);

      // The same request returns the first receipt and writes nothing.
      const settled = await evidence();
      expect(await itemize()).toEqual({ ...receipt, replayed: true });
      expect(await evidence()).toEqual(settled);
      await expect(
        itemize({ order: { ...claim, confidence: "medium" } }),
      ).rejects.toThrow("already used");
      expect(await itemize({ requestKey: "second" })).toMatchObject({
        status: "refused",
        reason: "already_done",
      });

      expect(await undo(target.id, receipt.receiptRef)).toEqual({
        replayed: false,
      });
      expect(await stateOf(target.id)).toEqual(before);
      expect(await undo(target.id, receipt.receiptRef)).toEqual({
        replayed: true,
      });
      expect(await itemize()).toEqual({
        ...receipt,
        replayed: true,
        undone: true,
      });

      // No background pass may put the items back.
      await reconcileObservation();
      expect(await lines(target.id)).toMatchObject([{ basis: "allocation" }]);

      const again = applied(await itemize({ requestKey: "second" }));
      expect(again.receiptRef).not.toBe(receipt.receiptRef);
      expect(await lines(target.id)).toMatchObject(ITEMS);
      await undo(target.id, again.receiptRef);
      expect(await stateOf(target.id)).toMatchObject({
        purchases: before.purchases,
        expenses: before.expenses,
        allocations: before.allocations,
      });
    },
  );

  describe("when a drawn code is taken", () => {
    const draw = shortcodeGenerator.generate;
    /** Every new item draws the code of an unrelated one `times` times. */
    async function colliding(times: number) {
      const home = await household();
      const target = await bankPurchase(home);
      const sibling = await bankPurchase(home, { date: "2026-05-20" });
      const taken = (await lines(sibling.id))[0]!.shortcode;
      const { itemize } = await repairRun(home, target);
      let drawn = 0;
      const spy = vi
        .spyOn(shortcodeGenerator, "generate")
        .mockImplementation((entity) =>
          entity === "expense" && drawn++ % (times + 1) < times
            ? parseShortcodeFor(entity, taken)
            : draw(entity),
        );
      return { target, itemize, taken, spy };
    }
    afterEach(() => void vi.restoreAllMocks());

    it.each([
      ["one item", claim.lines.slice(0, 1).map((l) => ({ ...l, amount: 20 }))],
      ["several items", claim.lines],
    ])("itemizes %s under other codes", async (_, items) => {
      const { target, itemize, taken } = await colliding(1);
      const before = await stateOf(target.id);
      const order = { ...claim, lines: items };
      const receipt = applied(
        await itemize(
          { order },
          {},
          {
            read: async () => readingOf(claimAsExtraction(order)),
          },
        ),
      );
      const stored = (await lines(target.id)).map((line) => line.shortcode);
      expect(stored).toHaveLength(items.length);
      expect(stored).not.toContain(taken);
      // The receipt names the codes that were stored.
      expect(receipt.expenseShortcodes.toSorted()).toEqual(stored.toSorted());
      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
    });

    it("saves nothing and can be retried when no code is free", async () => {
      const { target, itemize, spy } = await colliding(Infinity);
      const before = await stateOf(target.id);
      await expect(itemize()).rejects.toMatchObject({
        reason: "DATABASE_WRITE_BUSY",
      });
      expect(await stateOf(target.id)).toEqual(before);
      spy.mockRestore();
      applied(await itemize());
      expect(await lines(target.id)).toMatchObject(ITEMS);
    });
  });

  describe("with a placeholder a member edited", () => {
    const TAXED = pageText("22.00").replace("Grand", "Sales tax $2.00\nGrand");
    const taxed: Claim = {
      ...claim,
      total: 22,
      charges: [{ kind: "tax", label: "Sales tax", amount: 2 }],
      payments: [{ ...claim.payments[0]!, amount: 22 }],
    };
    const chosen = (shortcode: string) => ({
      spendingCategoryId: parseShortcodeFor("spendingCategory", shortcode),
    });
    const supplies = (extra = {}) =>
      insert(ctx.db, "spendingCategory", {
        name: "Synthetic supplies",
        ...extra,
      });
    async function edited(
      data: Parameters<typeof updateExpense>[2],
      {
        orderId,
        by = ctx.actor,
        settle,
        order = taxed,
        isDirect = false,
      }: {
        order?: Claim;
        orderId?: string;
        /** The member calls the operation; no Run is on the actor. */
        isDirect?: boolean;
        by?: ActorContext;
        settle?: typeof settleOrderEvidence;
      } = {},
    ) {
      const home = await household();
      const target = await bankPurchase(home, { orderId, amount: 22 });
      const [line] = await lines(target.id);
      if (Object.keys(data).length)
        await updateExpense(ctx.db, line!.shortcode, data, by);
      const { itemize, run } = await repairRun(home, target, {
        page: {
          text: TAXED.replace("Sales tax", order.charges[0]!.label).replace(
            "Qty: 2",
            `Qty: ${order.lines[0]!.quantity}`,
          ),
        },
        reading: claimAsExtraction(order),
      });
      const pi: ActorContext = {
        ...ctx.actor,
        channel: "mcp",
        ...(!isDirect && { runId: run.id }),
      };
      return {
        home,
        target,
        line: line!,
        before: await stateOf(target.id),
        itemize: () => itemize({ order }, { actor: pi }, { settle }),
      };
    }
    /** Each item's own category, and the one it is counted under. */
    const filed = async (purchaseId: PurchaseId) =>
      (
        await q().execute<{ name: string; own: string; counted: string }>(
          sql`SELECT e.name, e."spendingCategoryId" AS own, ${effectiveExpenseSpendingCategorySql("e")} AS counted
            FROM "Expense" e WHERE e."purchaseId" = ${purchaseId} AND ${notDeleted("e")} ORDER BY e.name`,
        )
      ).rows;
    const purchaseCategory = async (purchaseId: PurchaseId) =>
      (
        await q()
          .select({
            id: purchase.spendingCategoryId,
            origin: purchase.spendingCategoryOrigin,
          })
          .from(purchase)
          .where(eq(purchase.id, purchaseId))
      )[0];

    /** What anyone decided about the purchase's category that still holds. */
    const categoryDecisions = (purchaseId: PurchaseId) =>
      q()
        .select({
          slot: decisionCurrentState.slot,
          value: decisionCurrentState.value,
          actorKind: decisionCurrentState.actorKind,
          actorId: decisionCurrentState.actorId,
        })
        .from(decisionCurrentState)
        .where(
          and(
            eq(decisionCurrentState.subject, `purchase:${purchaseId}`),
            ne(decisionCurrentState.kind, "release"),
          ),
        )
        .orderBy(asc(decisionCurrentState.slot));
    const file = (
      { shortcode }: { shortcode: string },
      category: { shortcode: string },
      ...how: [ActorContext, { spendingCategoryOrigin?: "source" }?]
    ) =>
      updatePurchase(
        ctx.db,
        parseShortcodeFor("purchase", shortcode),
        chosen(category.shortcode),
        ...how,
      );

    it.each([
      ["without an order number", undefined, false],
      ["with an order number", ORDER, false],
      ["when the member calls it", undefined, true],
    ])(
      "moves its category to the purchase %s, and undoes it exactly",
      async (_shape, orderId, isDirect) => {
        const { id, shortcode } = await supplies();
        const { home, target, before, itemize } = await edited(
          { name: "Synthetic studio order", ...chosen(shortcode) },
          { orderId, isDirect },
        );
        const receipt = applied(await itemize());
        expect(await purchaseCategory(target.id)).toEqual({
          id,
          origin: "manual",
        });
        expect(await filed(target.id)).toMatchObject([
          { name: "Oak tray", own: null, counted: id },
          { name: "Pine mug", own: null, counted: id },
          { name: "Sales tax", own: null },
        ]);

        await undo(target.id, receipt.receiptRef);
        expect(await stateOf(target.id)).toEqual(before);
        expect(await categoryDecisions(target.id)).toEqual([]);
        await importOrder(home, claimAsExtraction(taxed));
        expect((await stateOf(target.id)).expenses).toEqual(before.expenses);
      },
    );

    /** An outing and two people with unequal shares, which no cent fits. */
    async function shared() {
      const outing = await insert(ctx.db, "outing", {
        name: "Synthetic show",
        startDate: DAY,
      });
      const people = await Promise.all(
        ["Synthetic guest", "Synthetic friend"].map((name) =>
          insert(ctx.db, "ledgerParty", { kind: "guest", name }),
        ),
      );
      const weights = [1, 2];
      return {
        data: {
          outingId: parseShortcodeFor("outing", outing.shortcode),
          beneficiaries: people.map(({ shortcode }, at) => ({
            partyId: parseShortcodeFor("ledgerParty", shortcode),
            weight: weights[at]!,
          })),
        },
        /** What one line then holds. */
        held: {
          outingId: outing.id,
          shares: people
            .map(({ id }, at) => `beneficiary:${id}:${weights[at]}`)
            .toSorted(),
        },
      };
    }
    const heldBy = async (purchaseId: PurchaseId) => {
      const { expenses, attributions } = await withTransactionDatabase(
        ctx.db,
        (tx) => loadItemizationGraph(tx, purchaseId, []),
      );
      return expenses.map((line) => ({
        outingId: line.outingId,
        shares: attributions
          .filter(({ expenseId }) => expenseId === line.id)
          .map((row) => [row.role, row.ledgerPartyId, row.weight].join(":"))
          .toSorted(),
      }));
    };

    it.each([
      ["without an order number", undefined],
      ["with an order number", ORDER],
    ])(
      "gives every line its outing and people %s, and undoes it exactly",
      async (_shape, orderId) => {
        const { id, shortcode } = await supplies();
        const { data, held } = await shared();
        const { target, before, itemize } = await edited(
          { name: "Synthetic studio order", ...chosen(shortcode), ...data },
          { orderId },
        );
        const receipt = applied(await itemize());
        expect(await heldBy(target.id)).toEqual([held, held, held]);
        expect(await purchaseCategory(target.id)).toMatchObject({ id });

        await undo(target.id, receipt.receiptRef);
        expect(await stateOf(target.id)).toEqual(before);
        expect(await heldBy(target.id)).toEqual([held]);
      },
    );

    it("refuses when a member chose who paid", async () => {
      const { data } = await shared();
      const { itemize } = await edited({ funders: data.beneficiaries });
      const before = await evidence();
      expect(await refusal(itemize)).toBe("needs_member");
      expect(await evidence()).toEqual(before);
    });

    it.each([
      ["as they are", "same"],
      ["whose charge has an outing and shares of its own", "own"],
      ["whose two charges disagree about them", "disagree"],
    ] as const)(
      "lets a later export of the order refine items %s",
      async (_, charges) => {
        const { id, shortcode } = await supplies();
        const { data, held } = await shared();
        // A lump charge ranks the page below an export that names the charge.
        const exported: Claim = {
          ...taxed,
          lines: taxed.lines.map((line) => ({ ...line, quantity: 1 })),
        };
        const lump: Claim = {
          ...exported,
          charges: [
            {
              kind: "other_adjustment" as "fee",
              label: "Tax and fees",
              amount: 2,
            },
          ],
        };
        const { home, target, itemize } = await edited(
          { ...chosen(shortcode), ...data },
          { order: lump },
        );
        applied(await itemize());
        const own = {
          outingId: (await shared()).held.outingId,
          shares: held.shares.map((share) => share.replace(/\d+$/u, "7")),
        };
        const [charge] = await q()
          .select()
          .from(expense)
          .where(and(eq(expense.name, "Tax and fees"), notDeleted(expense)));
        if (charges === "own") {
          await q()
            .update(expense)
            .set({ outingId: own.outingId })
            .where(eq(expense.id, charge!.id));
          await q()
            .update(expenseAttribution)
            .set({ weight: 7 })
            .where(eq(expenseAttribution.expenseId, charge!.id));
        }
        if (charges === "disagree") {
          await q()
            .update(expense)
            .set({ cost: 100n })
            .where(eq(expense.id, charge!.id));
          await insert(ctx.db, "expense", {
            purchaseId: target.id,
            name: "Synthetic fee",
            cost: 100n,
            date: DAY,
            lineKind: charge!.lineKind,
            lineBasis: charge!.lineBasis,
            costType: charge!.costType,
            trade: charge!.trade,
          });
        }
        const [outcome] = await importOrder(
          home,
          claimAsExtraction(exported),
          undefined,
          "vendor_export",
        );
        expect(outcome!.result).toMatchObject({
          reason: "refined_breakdown_applied",
        });
        expect(await filed(target.id)).toMatchObject([
          { name: "Oak tray", counted: id },
          { name: "Pine mug", counted: id },
          { name: "Sales tax" },
        ]);
        const none = { outingId: null, shares: [] };
        const last = { same: held, own, disagree: none }[charges];
        const sorted = (rows: unknown[]) =>
          rows.map((row) => JSON.stringify(row)).toSorted();
        expect(sorted(await heldBy(target.id))).toEqual(
          sorted([held, held, last]),
        );
      },
    );

    it("accepts the same category on the purchase, not another", async () => {
      const mine = await supplies();
      const other = await supplies({ name: "Synthetic gifts" });
      const { target, itemize } = await edited(chosen(mine.shortcode));
      await file(target, other, ctx.actor);
      const differing = await stateOf(target.id);
      expect(await refusal(itemize)).toBe("needs_member");
      expect(await stateOf(target.id)).toEqual(differing);

      await file(target, mine, ctx.actor);
      const same = await stateOf(target.id);
      const decided = await categoryDecisions(target.id);
      const receipt = applied(await itemize());
      expect(await categoryDecisions(target.id)).toEqual(decided);
      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toEqual(same);
      expect(await categoryDecisions(target.id)).toEqual(decided);
    });

    it("gives back another category a statement decided", async () => {
      const mine = await supplies();
      const other = await supplies({ name: "Synthetic gifts" });
      const { target, itemize } = await edited(chosen(mine.shortcode));
      await file(target, other, systemActor(), {
        spendingCategoryOrigin: "source",
      });
      const before = await stateOf(target.id);
      const decided = await categoryDecisions(target.id);
      expect(decided).toMatchObject([
        { slot: "spendingCategoryId", actorKind: "system" },
        { slot: "spendingCategoryOrigin", value: "source" },
      ]);
      const receipt = applied(await itemize());
      expect(await purchaseCategory(target.id)).toEqual({
        id: mine.id,
        origin: "manual",
      });
      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
      expect(await categoryDecisions(target.id)).toEqual(decided);
    });

    it.each(["source", "legacy"] as const)(
      "makes the same %s category the member's, and undoes it exactly",
      async (origin) => {
        const { id, shortcode } = await supplies();
        const { target, itemize } = await edited(chosen(shortcode));
        await q()
          .update(purchase)
          .set({ spendingCategoryId: id, spendingCategoryOrigin: origin })
          .where(eq(purchase.id, target.id));
        const before = await stateOf(target.id);
        const receipt = applied(await itemize());
        expect(await purchaseCategory(target.id)).toEqual({
          id,
          origin: "manual",
        });
        await undo(target.id, receipt.receiptRef);
        expect(await stateOf(target.id)).toEqual(before);
        expect(await categoryDecisions(target.id)).toEqual([]);
      },
    );

    it.each([
      ["a Run", false],
      ["the member", true],
    ])(
      "keeps a category the member changed and chose again after %s itemized",
      async (_who, isDirect) => {
        const mine = await supplies();
        const other = await supplies({ name: "Synthetic gifts" });
        const { target, itemize } = await edited(chosen(mine.shortcode), {
          isDirect,
        });
        const receipt = applied(await itemize());
        await file(target, other, ctx.actor);
        await file(target, mine, ctx.actor);
        const before = await evidence();
        await expect(undo(target.id, receipt.receiptRef)).rejects.toThrow(
          "changed after the itemization",
        );
        expect(await evidence()).toEqual(before);
      },
    );

    it("undoes a receipt older than the category's move", async () => {
      const { target, itemize } = await edited({});
      await file(target, await supplies(), ctx.actor);
      const before = await stateOf(target.id);
      const decided = await categoryDecisions(target.id);
      const digest = (subjects: string[]) =>
        withTransactionDatabase(ctx.db, async (tx) =>
          digestValue(await loadItemizationGraph(tx, target.id, subjects)),
        );
      const beforeDigest = await digest([]);
      applied(await itemize());
      const [entry] = (await readItemizations(ctx.db, target.id)).map(
        ({ receipt }) => receipt,
      );
      const {
        spendingCategoryId: _id,
        spendingCategoryOrigin: _origin,
        ...purchaseBefore
      } = entry!.purchaseBefore;
      const orderSubjects = entry!.orderSubjects.filter(
        (subject) => !subject.startsWith("purchase:"),
      );
      const old = {
        ...entry!,
        receiptRef: "itemization_older",
        purchaseBefore,
        orderSubjects,
        beforeDigest,
        afterDigest: await digest(orderSubjects),
      };
      expect(old.afterDigest).not.toBe(entry!.afterDigest);
      await q()
        .insert(decision)
        .values({
          channel: "assignment",
          kind: "set",
          actorKind: "member",
          subject: `purchaseItemization:${target.id}`,
          slot: "itemization",
          field: "itemization",
          value: jsonSnapshot.parse(old),
        });
      await undo(target.id, old.receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
      expect(await categoryDecisions(target.id)).toEqual(decided);
    });

    it.each([
      ["was deleted since", { deletedAt: new Date() }],
      ["became a group", { groupOnly: true }],
      ["allows no Product on a linked item", undefined],
    ])("refuses when its category %s", async (_why, since) => {
      const { id, shortcode } = await supplies(
        since ? {} : { productExpectation: "not_allowed" },
      );
      const mug = await insert(ctx.db, "product", { name: "Synthetic mug" });
      const { itemize } = await edited(chosen(shortcode), {
        settle: async (tx, ...rest) => {
          const outcomes = await settleOrderEvidence(tx, ...rest);
          if (!since)
            await repositoryQueries(tx)
              .update(expense)
              .set({ productId: mug.id })
              .where(eq(expense.name, "Pine mug"));
          return outcomes;
        },
      });
      if (since)
        await q()
          .update(spendingCategory)
          .set(since)
          .where(eq(spendingCategory.id, id));
      const before = await evidence();
      expect(await refusal(itemize)).toBe("needs_member");
      expect(await evidence()).toEqual(before);
    });

    it("refuses when a member chose its project", async () => {
      const { shortcode } = await insert(ctx.db, "project", {
        name: "Synthetic project",
      });
      const { itemize } = await edited({
        projectId: parseShortcodeFor("project", shortcode),
      });
      const before = await evidence();
      expect(await refusal(itemize)).toBe("needs_member");
      expect(await evidence()).toEqual(before);
    });

    it("leaves out a category Cubby gave it when it was booked", async () => {
      const { id } = await supplies();
      const { target, line, itemize } = await edited({});
      await q()
        .update(expense)
        .set({ spendingCategoryId: id })
        .where(eq(expense.shortcode, line.shortcode));
      applied(await itemize());
      expect(await purchaseCategory(target.id)).toMatchObject({ id: null });
    });

    it("refuses a category Cubby's own Run gave it later", async () => {
      const { shortcode } = await supplies();
      const { itemize } = await edited(chosen(shortcode), {
        by: systemActor(),
      });
      expect(await refusal(itemize)).toBe("needs_member");
    });

    it("counts a line kind sent as it already was as no edit", async () => {
      const { target, itemize } = await edited(
        { name: "Synthetic studio order", lineKind: "principal" },
        { by: { ...ctx.actor, channel: "mcp" } },
      );
      const traces = await q()
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityKind, "expense"),
            eq(auditLog.action, "update"),
          ),
        );
      expect(traces.map(({ changes }) => Object.keys(changes ?? {}))).toEqual([
        ["name"],
      ]);
      const slots = await q()
        .select({ slot: decisionCurrentState.slot })
        .from(decisionCurrentState)
        .where(eq(decisionCurrentState.actorKind, "member"))
        .orderBy(asc(decisionCurrentState.slot));
      expect(slots).toEqual([{ slot: "lineKind" }, { slot: "name" }]);
      applied(await itemize());
      expect(await filed(target.id)).toHaveLength(3);
    });

    it("refuses a name Cubby's own Run gave it", async () => {
      const other = await insert(ctx.db, "run", {
        purpose: "agent_work",
        status: "completed",
        trigger: "manual",
        actorName: "Synthetic member",
        actorEmail: "member@example.test",
        actorUserId: ctx.actor.userId,
      });
      const { itemize } = await edited(
        { name: "Synthetic studio order" },
        { by: { ...ctx.actor, channel: "mcp", runId: other.id } },
      );
      expect(await refusal(itemize)).toBe("needs_member");
    });

    it("takes the printed names over a member's", async () => {
      const { target, before, itemize } = await edited({
        name: "Synthetic studio order",
      });
      const receipt = applied(await itemize());
      expect((await filed(target.id)).map(({ name }) => name)).toEqual([
        "Oak tray",
        "Pine mug",
        "Sales tax",
      ]);
      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
    });

    it.each([
      ["notes", { notes: "Synthetic note" }],
      ["trade", { trade: "electrical" as const }],
      ["cost type", { costType: "services" as const }],
      ["name and date", { name: "Synthetic gift", date: "2026-02-04" }],
    ])("refuses one with another %s", async (_what, data) => {
      const { itemize } = await edited(data);
      const before = await evidence();
      expect(await refusal(itemize)).toBe("needs_member");
      expect(await evidence()).toEqual(before);
    });

    it("leaves it to the member when the order arrives by import", async () => {
      const { home, target, before } = await edited({
        name: "Synthetic studio order",
      });
      await importOrder(home, claimAsExtraction(taxed));
      expect((await stateOf(target.id)).expenses).toEqual(before.expenses);
    });
  });

  it.each([
    ["a bank placeholder", (home: Household) => bankPurchase(home)],
    [
      "a numbered bank placeholder",
      (home: Household) => bankPurchase(home, { orderId: ORDER }),
    ],
    ["an empty purchase", emptyPurchase],
  ])(
    "books an undone order nowhere until it is asked for again: %s",
    async (_shape, make) => {
      const home = await household();
      const target = await make(home);
      const { itemize } = await repairRun(home, target);
      const before = await booked();
      const receipt = applied(await itemize());
      await undo(target.id, receipt.receiptRef);
      expect(await booked()).toEqual(before);
      const restored = await stateOf();

      // A member's release says the receipt may be read, not booked again.
      const [stored] = await q().select().from(sourceOrderObservation);
      await releaseHeldReceipt(
        ctx.db,
        ctx.actor,
        {
          ledgerPartyId: home.party.id,
          userId: userId.parse(ctx.actor.userId),
        },
        stored!.id,
      );
      expect(await booked()).toEqual(before);
      expect(await importOrder(home, {})).toMatchObject([
        { status: "waiting", purchaseId: null },
      ]);
      await importOrder(home, { orderId: `#${ORDER.toLowerCase()}` });
      await importOrder(home, { orderId: null });
      expect(await booked()).toEqual(before);
      const now = await stateOf();
      expect(now.purchases).toEqual(restored.purchases);
      expect(now.expenses).toEqual(restored.expenses);
      expect(now.allocations).toEqual(restored.allocations);

      // Another order of the same store is not part of that decision.
      expect(
        await importOrder(home, {
          orderId: "TEST-2002",
          orderedAt: "2026-04-20",
        }),
      ).toMatchObject([{ status: "settled" }]);
      expect((await booked()).purchases).toBe(before.purchases + 1);
    },
  );

  it("lists the items of an order its Email booked as a total, before any charge", async () => {
    const home = await household();
    const checksum = "e".repeat(64);
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: home.party.id,
      messageId: "synthetic-open-total",
      checksum,
      sender: `orders@${HOST}`,
    });
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "open-total",
      orders: [
        {
          stableOrderId: "open-total",
          vendorId: parseShortcodeFor("vendor", home.vendor.shortcode),
          source: mailSource(mail),
          extraction: {
            status: "needs_review",
            reason: "open_total",
            detail: "Synthetic items leave part of the total open.",
            candidate: {
              orderId: ORDER,
              orderedAt: DAY,
              merchant: "Synthetic ceramics",
              currency: "USD",
              printedGrandTotal: 20,
              lines: [
                { title: "Pine mug", amount: 11, lineKind: "principal" },
                { title: "Oak tray", amount: 7, lineKind: "principal" },
              ],
              payments: [],
            },
          },
        },
      ],
    });
    const [target] = await q()
      .select()
      .from(purchase)
      .where(eq(purchase.shortcode, committed.items[0]!.purchaseId!));
    const before = await stateOf(target!.id);
    expect(await lines(target!.id)).toMatchObject([
      { name: "Synthetic ceramics", cost: 2000n, basis: "allocation" },
    ]);

    const { itemize } = await repairRun(home, target!);
    const receipt = applied(await itemize());
    expect(await lines(target!.id)).toMatchObject(ITEMS);
    expect(await q().$count(financialTransactionAllocation)).toBe(0);

    await undo(target!.id, receipt.receiptRef);
    expect(await stateOf(target!.id)).toEqual(before);
  });

  it.each([
    [
      "an import reference",
      async (expenseId: ExpenseId) => {
        const source = "synthetic-itemize-claim";
        await q()
          .insert(externalSource)
          .values({ slug: source, label: "Synthetic claim" })
          .onConflictDoNothing();
        await q()
          .insert(ledgerSourceClaim)
          .values({
            expenseId,
            source,
            sourceKey: "synthetic-itemize-claim-1",
            sourceKeyVersion: 1,
            normalizedEvidence: {
              amount: 8,
              occurredOn: DAY,
              description: "Synthetic claim",
              context: null,
              disambiguator: null,
            },
            targetAmountMinor: 800n,
            reconciliationDecision: "amounts_match",
          });
      },
    ],
    [
      "a stocked copy",
      async (expenseId: ExpenseId) => {
        const item = await insert(ctx.db, "product", { name: "Synthetic mug" });
        const location = await insert(ctx.db, "location", {
          name: "Synthetic shelf",
          type: "room",
        });
        await insert(ctx.db, "inventory", {
          productId: item.id,
          amountValue: 1,
          amountUnit: "each",
          locationId: location.id,
          sourceExpenseId: expenseId,
        });
      },
    ],
    [
      "a parcel item",
      async (expenseId: ExpenseId) => {
        const item = await insert(ctx.db, "product", { name: "Synthetic mug" });
        const parcel = await insert(ctx.db, "shipment", {
          name: "Synthetic parcel",
          purpose: "incoming",
        });
        await q()
          .insert(shipmentItem)
          .values({ shipmentId: parcel.id, productId: item.id, expenseId });
      },
    ],
  ])("refuses to undo once %s hangs off an item", async (_what, attach) => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const receipt = applied(await itemize());
    const [line] = await q()
      .select({ id: expense.id })
      .from(expense)
      .where(eq(expense.shortcode, receipt.expenseShortcodes[0]!));
    await attach(line!.id);
    const attached = await evidence();
    await expect(undo(target.id, receipt.receiptRef)).rejects.toThrow(
      "changed after the itemization",
    );
    expect(await evidence()).toEqual(attached);
  });

  const extractions = async () =>
    new Map(
      (await q().select().from(sourceOrderObservation)).map((row) => [
        row.id,
        row.extraction,
      ]),
    );

  it("leaves a hold that is no longer the undo's own", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    await undo(target.id, applied(await itemize()).receiptRef);
    const [stored] = await q().select().from(sourceOrderObservation);
    await q()
      .update(sourceOrderObservation)
      .set({
        extraction: importExtractionOutcome.parse({
          ...stored!.extraction,
          browserReviewHold: {
            detail: "Synthetic hold for another reason.",
            aliases: ["order:other"],
          },
        }),
      })
      .where(eq(sourceOrderObservation.id, stored!.id));
    const held = await extractions();
    expect(await refusal(() => itemize({ requestKey: "second" }))).toBe("held");
    expect(await extractions()).toEqual(held);
  });

  it("releases only the hold of the page it books", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const first = await repairRun(home, target);
    await undo(target.id, applied(await first.itemize()).receiptRef);
    // Another order's page once explained this purchase too, and was undone.
    const later = await repairRun(home, target, {
      page: { text: pageText().replace(ORDER, "TEST-3003") },
      reading: { orderId: "TEST-3003" },
    });
    const order = { ...claim, orderId: "TEST-3003" };
    await undo(target.id, applied(await later.itemize({ order })).receiptRef);
    const held = await extractions();
    expect(held.size).toBe(2);
    applied(await first.itemize({ requestKey: "second" }));
    const changed = [...(await extractions())].filter(
      ([id, extraction]) =>
        JSON.stringify(extraction) !== JSON.stringify(held.get(id)),
    );
    expect(changed).toHaveLength(1);
    expect(changed[0]![1].status).toBe("ready");
  });

  it("releases the undo's hold when the same page reads differently, and undo puts it back", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const first = await repairRun(home, target);
    await undo(target.id, applied(await first.itemize()).receiptRef);
    const before = await stateOf(target.id);
    const [[undone, held]] = [...(await extractions())] as [[string, unknown]];
    // The page prints another title now, so Cubby stores a second reading.
    const text = pageText().replace("Pine mug", "Pine mug, tall");
    const order = {
      ...claim,
      lines: claim.lines.map((line) =>
        line.title === "Pine mug" ? { ...line, title: "Pine mug, tall" } : line,
      ),
    };
    for (const requestKey of ["second", "third"]) {
      const { itemize } = await repairRun(home, target, {
        page: { text },
        reading: { lines: claimAsExtraction(order).lines },
      });
      const receipt = applied(await itemize({ requestKey, order }));
      const booked = await extractions();
      expect(booked.size).toBe(2);
      expect([...booked.values()].map(({ status }) => status)).toEqual([
        "ready",
        "ready",
      ]);
      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toMatchObject({
        purchases: before.purchases,
        allocations: before.allocations,
      });
      const back = await extractions();
      expect(back.get(undone)).toEqual(held);
      expect([...back.values()].every(isBrowserReviewHeld)).toBe(true);
    }
  });

  describe("with a copy of the order held for review", () => {
    const observations = () =>
      q()
        .select()
        .from(sourceOrderObservation)
        .orderBy(sourceOrderObservation.id);
    /** Hold a clip of the Run's page, or of another address of the order. */
    async function holdCopy(
      { party, vendor }: Household,
      change: Partial<Claim> = {},
      externalKey: string = crypto.randomUUID(),
      ledgerPartyId = party.id,
      detail = "Held by the Browser Companion: uncorroborated.",
    ) {
      const { items } = await ingestRetailerCapture(
        ctx.db,
        ctx.actor,
        ledgerPartyId,
        captureInputFromExtraction(claimAsExtraction({ ...claim, ...change }), {
          vendorShortcode: parseShortcodeFor("vendor", vendor.shortcode),
          vendorName: vendor.name,
          vendorAccountShortcode: undefined,
          externalKey,
        }),
        {
          reviewHold: {
            detail,
            aliases: await replayAliases([`https://${HOST}/orders/1001`], []),
          },
        },
      );
      return items[0]!.observationId;
    }
    const isHeld = async (id: string) =>
      isBrowserReviewHeld(
        (await observations()).find((row) => row.id === id)!.extraction,
      );
    const renamed = {
      lines: [{ ...claim.lines[0]!, title: "Pine mugs" }, claim.lines[1]!],
    };
    const pageKey = `clip:${HOST}:${ORDER}`;

    it.each<[string, Partial<Claim>, string | undefined]>([
      ["from another address", {}, undefined],
      ["that names no payment", { payments: [] }, pageKey],
      ["read earlier from this page", renamed, pageKey],
      ["read alike from this page", {}, pageKey],
    ])(
      "settles a copy %s, and undo puts it back exactly",
      async (_what, change, externalKey) => {
        const home = await household();
        const target = await bankPurchase(home);
        const copy = await holdCopy(home, change, externalKey);
        const held = await observations();
        const before = await stateOf();
        const { itemize } = await repairRun(home, target);

        const receipt = applied(await itemize());
        expect(await lines(target.id)).toMatchObject(ITEMS);
        expect((await stateOf()).allocations).toEqual(before.allocations);
        expect(await isHeld(copy)).toBe(false);

        await undo(target.id, receipt.receiptRef);
        expect(await stateOf(target.id)).toMatchObject({
          purchases: before.purchases,
          allocations: before.allocations,
        });
        expect((await observations()).find(({ id }) => id === copy)).toEqual(
          held[0],
        );
        // The member's next Run may ask again, and its undo is as exact.
        const next = await repairRun(home, target);
        const again = applied(await next.itemize());
        expect(await lines(target.id)).toMatchObject(ITEMS);
        expect(await isHeld(copy)).toBe(false);
        await undo(target.id, again.receiptRef);
        expect((await observations()).find(({ id }) => id === copy)).toEqual(
          held[0],
        );
      },
    );

    it("moves no money when the bank feed repeats after a page replaced its older read", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const copy = await holdCopy(home, renamed, pageKey);
      const { itemize } = await repairRun(home, target);
      applied(await itemize());
      expect(await isHeld(copy)).toBe(false);
      const settled = await stateOf();
      const [paid] = await q()
        .select({ shortcode: financialTransaction.shortcode })
        .from(financialTransaction);
      await convergeFinancialEvidence(
        ctx.db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            paid!.shortcode,
          ),
        },
        systemActor(),
      );
      expect(await stateOf()).toEqual(settled);
    });

    it("settles every copy that agrees", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await holdCopy(home);
      await holdCopy(home);
      const held = await observations();
      const { itemize } = await repairRun(home, target);
      const receipt = applied(await itemize());
      const settled = await observations();
      expect(settled.map((row) => row.purchaseId)).toEqual(
        Array(3).fill(target.id),
      );
      expect(settled.some((row) => isBrowserReviewHeld(row.extraction))).toBe(
        false,
      );
      await undo(target.id, receipt.receiptRef);
      expect(await observations()).toEqual(expect.arrayContaining(held));
    });

    it.each<[string, Partial<Claim>]>([
      ["number", { orderId: "TEST-9009" }],
      ["total", { total: 25 }],
      ["currency", { currency: "XTS" }],
      ["day", { orderedAt: "2026-02-04" }],
      [
        "payments",
        { payments: [{ ...claim.payments[0]!, cardLastFour: "8181" }] },
      ],
    ])("names the %s when a copy differs in it", async (fact, change) => {
      const home = await household();
      const target = await bankPurchase(home);
      await holdCopy(home);
      await holdCopy(home, change);
      const held = await observations();
      const { itemize } = await repairRun(home, target);
      const before = await evidence();
      expect(await itemize()).toMatchObject({
        reason: "held",
        detail: expect.stringMatching(
          new RegExp(
            String.raw`since \d{4}-\d\d-\d\d differs from this page in: ${fact}\.`,
            "u",
          ),
        ),
      });
      expect(await evidence()).toEqual(before);
      expect(await observations()).toEqual(held);
    });

    const REFUND =
      "Held by the Browser Companion: uncorroborated, refund_present.";
    it.each([
      ["a refund, from another address", REFUND, undefined],
      ["a refund, from this page", REFUND, pageKey],
      ["a reason Cubby does not know", "Synthetic hold", undefined],
    ])("keeps a copy held for %s", async (_what, detail, externalKey) => {
      const home = await household();
      const target = await bankPurchase(home);
      await holdCopy(home, {}, externalKey, undefined, detail);
      const held = await observations();
      const { itemize } = await repairRun(home, target);
      expect(await refusal(() => itemize())).toBe("held");
      expect(await observations()).toEqual(held);
    });

    it("refuses while a copy that agrees cannot be linked", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await holdCopy(home);
      await holdCopy(home, renamed);
      const held = await observations();
      const { itemize } = await repairRun(home, target);
      const before = await evidence();
      expect(await itemize()).toMatchObject({ reason: "held" });
      expect(await evidence()).toEqual(before);
      expect(await observations()).toEqual(held);
    });

    it("keeps a copy on which a second reading found a refund", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const copy = await holdCopy(home, {}, pageKey);
      expect(await holdCopy(home, {}, pageKey, undefined, REFUND)).toBe(copy);
      const { itemize } = await repairRun(home, target);
      expect(await itemize()).toMatchObject({
        reason: "held",
        detail: expect.stringContaining("refund_present"),
      });
    });

    it("keeps a copy held for a refund when the member releases another", async () => {
      const home = await household();
      await bankPurchase(home, { orderId: ORDER });
      const refunded = await holdCopy(home, {}, undefined, undefined, REFUND);
      const agreeing = await holdCopy(home);
      const copy = await holdCopy(home);
      const member = { ledgerPartyId: home.party.id, userId: ctx.actor.userId };
      expect(
        await releaseHeldReceipt(ctx.db, ctx.actor, member, copy),
      ).toMatchObject({ released: true, purchaseId: expect.any(String) });
      expect(await isHeld(agreeing)).toBe(false);
      expect(await isHeld(refunded)).toBe(true);
    });

    it.each([
      ["another address", undefined],
      ["this page", pageKey],
    ])(
      "says and changes nothing about another member's copy from %s",
      async (_what, externalKey) => {
        const home = await household();
        const target = await bankPurchase(home);
        const other = await insert(ctx.db, "ledgerParty", {
          kind: "member",
          name: "Other synthetic member",
        });
        await holdCopy(home, {}, externalKey, other.id);
        await q()
          .update(sourceOrderObservation)
          .set({ orderScopeKey: "THEIRS" });
        const held = await observations();
        const { itemize } = await repairRun(home, target);
        applied(await itemize());
        const now = await observations();
        expect(now).toEqual(expect.arrayContaining(held));
        expect(
          now.find((row) => row.ledgerPartyId === home.party.id),
        ).toMatchObject({ orderScopeKey: ORDER });
      },
    );

    it("leaves no account assignment behind on a copy it puts back", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const copy = await holdCopy(home, {}, pageKey);
      const { itemize } = await repairRun(home, target);
      await undo(target.id, applied(await itemize()).receiptRef);
      expect(await isHeld(copy)).toBe(true);
      expect(
        await q().$count(
          decision,
          eq(decision.subject, `browserReviewHold:${copy}`),
        ),
      ).toBe(0);
    });

    it("closes the questions its copies left open, and undo opens just those", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const ask = async (id: string, dismissed = false) => {
        const dedupeKey = `order:purchase:${id}`;
        await upsertNeedsYouQuestion(ctx.db, {
          dedupeKey,
          clusterKey: dedupeKey,
          kind: "duplicate_or_conflict",
          primaryEntity: "vendor",
          primaryEntityId: home.vendor.id,
          primaryShortcode: home.vendor.shortcode,
          memberPartyId: home.party.id,
          prompt: "Which purchase does this synthetic order describe?",
          actions: [],
        });
        if (dismissed) await dismissNeedsYouByDedupeKey(ctx.db, dedupeKey);
      };
      const older = await holdCopy(home, renamed, pageKey);
      const linked = await holdCopy(home);
      const touched = await holdCopy(home);
      const closed = await holdCopy(home);
      const unrelated = crypto.randomUUID();
      for (const id of [older, linked, touched, unrelated]) await ask(id);
      await ask(closed, true);
      const open = async () =>
        (
          await q()
            .select({ key: needsYouQuestion.dedupeKey })
            .from(needsYouQuestion)
            .where(eq(needsYouQuestion.status, "open"))
        )
          .map(({ key }) => key.replace("order:purchase:", ""))
          .toSorted();

      const { itemize } = await repairRun(home, target);
      const receipt = applied(await itemize());
      expect(await open()).toEqual([unrelated]);
      // Someone has decided this one since.
      await q()
        .update(needsYouQuestion)
        .set({ updatedAt: new Date(Date.now() + 1_000) })
        .where(eq(needsYouQuestion.dedupeKey, `order:purchase:${touched}`));
      await undo(target.id, receipt.receiptRef);
      expect(await open()).toEqual([older, linked, unrelated].toSorted());
    });

    it.each<[string, string | undefined]>([
      ["another address", undefined],
      ["this page", pageKey],
    ])(
      "refuses to undo once the copy from %s changed",
      async (_what, externalKey) => {
        const home = await household();
        const target = await bankPurchase(home);
        const copy = await holdCopy(home, renamed, pageKey);
        const other = await holdCopy(home, {}, externalKey);
        const { itemize } = await repairRun(home, target);
        const receipt = applied(await itemize());
        for (const id of [copy, other]) {
          const [settled] = (await observations()).filter(
            (row) => row.id === id,
          );
          const set = (extraction: ImportExtractionOutcome) =>
            q()
              .update(sourceOrderObservation)
              .set({ extraction })
              .where(eq(sourceOrderObservation.id, settled!.id));
          await set({
            ...settled!.extraction,
            candidate: { ...settled!.extraction.candidate!, merchant: "Other" },
          });
          const changed = [await observations(), await evidence()];
          await expect(undo(target.id, receipt.receiptRef)).rejects.toThrow(
            "changed after the itemization",
          );
          expect([await observations(), await evidence()]).toEqual(changed);
          await set(settled!.extraction);
        }
        await undo(target.id, receipt.receiptRef);
      },
    );
  });

  it.each([
    ["Pi", "read", "pi_browser_read"],
    ["the member's Capture press", "seed", "browser_capture"],
    ["the member's own agent", "member:synthetic", "agent_page"],
  ])("records that %s had the page read", async (_who, piTaskId, route) => {
    const home = await household();
    const target = await emptyPurchase(home);
    const { run: active, itemize } = await repairRun(home, target);
    await q()
      .update(browserAgentCommand)
      .set({ piTaskId })
      .where(eq(browserAgentCommand.runId, active.id));
    applied(await itemize());
    expect(await q().select().from(sourceOrderObservation)).toMatchObject([
      { route },
    ]);
  });

  it("fills an empty purchase with a recorded order number, and undoes it", async () => {
    const home = await household();
    const target = await emptyPurchase(home);
    const { itemize } = await repairRun(home, target);
    const before = await stateOf(target.id);
    const receipt = applied(await itemize());
    expect(await lines(target.id)).toMatchObject(ITEMS);
    await undo(target.id, receipt.receiptRef);
    expect(await stateOf(target.id)).toEqual(before);
    // A Run on a change says Cubby made it, and here a member did.
    expect(
      await q()
        .selectDistinct({ source: auditLog.writeSource, runId: auditLog.runId })
        .from(auditLog)
        .where(isNotNull(auditLog.writeSource))
        .orderBy(auditLog.writeSource),
    ).toEqual([
      { source: "pi_repair", runId: null },
      { source: "repair_undo", runId: null },
    ]);
  });

  it("keeps a member's edit to the priced line", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const [line] = await lines(target.id);
    await updateExpense(
      ctx.db,
      line!.shortcode,
      { name: "Synthetic gift set", notes: "Synthetic note" },
      ctx.actor,
    );
    const { itemize } = await repairRun(home, target);
    expect(await refusal(() => itemize())).toBe("needs_member");
    expect(await lines(target.id)).toMatchObject([
      { name: "Synthetic gift set", basis: "allocation" },
    ]);
  });

  it.each<[string, "beneficiary" | "funder", SQL]>([
    [
      "gives two people each other's weight",
      "beneficiary",
      sql`UPDATE "ExpenseAttribution" SET weight = 4 - weight WHERE "deletedAt" IS NULL AND role = ${"beneficiary"}`,
    ],
    [
      "gives each person items of their own",
      "beneficiary",
      sql`DELETE FROM "ExpenseAttribution" a USING "Expense" e
        WHERE e.id = a."expenseId" AND a.role = ${"beneficiary"} AND (e.name = ${"Pine mug"}) = (a.weight = 1)`,
    ],
    [
      "takes the people off one item",
      "beneficiary",
      sql`DELETE FROM "ExpenseAttribution" a USING "Expense" e
        WHERE e.id = a."expenseId" AND a.role = ${"beneficiary"} AND e.name = ${"Pine mug"}`,
    ],
    [
      "gives two payers each other's weight",
      "funder",
      sql`UPDATE "ExpenseAttribution" SET weight = 4 - weight WHERE "deletedAt" IS NULL AND role = ${"funder"}`,
    ],
  ])("refuses a settlement that %s", async (_what, role, change) => {
    const home = await household();
    const target = await bankPurchase(home);
    const guest = await insert(ctx.db, "ledgerParty", {
      kind: "guest",
      name: "Synthetic guest",
    });
    await q()
      .update(expenseAttribution)
      .set({ deletedAt: new Date() })
      .where(eq(expenseAttribution.role, role));
    const [row] = await q()
      .select({ id: expense.id })
      .from(expense)
      .where(eq(expense.purchaseId, target.id));
    await q()
      .insert(expenseAttribution)
      .values(
        [home.party, guest].map(({ id }, index) => ({
          expenseId: row!.id,
          role,
          ledgerPartyId: id,
          weight: index * 2 + 1,
        })),
      );
    const { itemize } = await repairRun(home, target);
    const before = await evidence();
    const settle: typeof settleOrderEvidence = async (tx, ...rest) => {
      const outcomes = await settleOrderEvidence(tx, ...rest);
      await repositoryQueries(tx).execute(change);
      return outcomes;
    };
    expect(await refusal(() => itemize({}, {}, { settle }))).toBe(
      "needs_member",
    );
    expect(await evidence()).toEqual(before);
    applied(await itemize());
  });

  it("refuses when several purchases could be this order", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    expect(await refusal(() => itemize())).toBe("unclear_evidence");
  });

  it("refuses a page whose total is a cent off, and a claim that hides it", async () => {
    const home = await household();
    const target = await bankPurchase(home, { amount: 20.01 });
    const { itemize } = await repairRun(home, target);
    expect(await refusal(() => itemize())).toBe("unclear_evidence");
    const order = {
      ...claim,
      total: 20.01,
      lines: [claim.lines[0]!, { ...claim.lines[1]!, amount: 8.01 }],
    };
    const again = await repairRun(home, target);
    expect(await refusal(() => again.itemize({ order }))).toBe(
      "claim_mismatch",
    );
  });

  it("never matches on the amount alone", async () => {
    const home = await household();
    const target = await bankPurchase(home, { date: "2026-06-30" });
    const { itemize } = await repairRun(home, target);
    expect(await refusal(() => itemize())).toBe("needs_member");
  });

  it.each([
    ["one final charge", {}],
    ["a pending charge", { status: "pending" as const }],
  ])(
    "books no invoice beside a cancelled page that its reader sees, with %s",
    async (_what, bank) => {
      const home = await household();
      const target = await bankPurchase(home, bank);
      const { itemize, run } = await repairRun(home, target);
      const [own] = await q()
        .select()
        .from(browserAgentCommand)
        .where(eq(browserAgentCommand.runId, run.id));
      await q()
        .insert(browserAgentCommand)
        .values({
          ...own!,
          id: crypto.randomUUID(),
          piTaskId: "details",
          observation: {
            ...own!.observation!,
            text: `${pageText()}\nOrder cancelled`,
          },
        });
      const read = async ({ otherPages = [] }: Parameters<OrderReader>[0]) => {
        const isOff = otherPages.some(({ compactText }) =>
          compactText.includes("cancelled"),
        );
        return readingOf({ answers: { ...YES, stands: isOff ? "no" : "yes" } });
      };
      expect(await itemize({}, {}, { read })).toMatchObject({
        reason: "unclear_evidence",
        field: "answers",
      });
      expect(await lines(target.id)).toHaveLength(1);
    },
  );

  it("refuses a value the stored page does not print without a second reading", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const [mug, tray] = claim.lines;
    const answer = async (change: Partial<Claim>, asked: number) => {
      const { itemize, reads } = await repairRun(home, target);
      const order = { ...claim, ...change };
      const reason = await refusal(() => itemize({ order }));
      expect(reads).toHaveLength(asked);
      return reason;
    };
    for (const stated of [
      [{ ...mug!, title: "Birch bowl" }, tray!],
      [
        { ...mug!, amount: 13 },
        { ...tray!, amount: 7 },
      ],
    ])
      expect(await answer({ lines: stated }, 0)).toBe("claim_mismatch");
    expect(await answer({ orderId: "TEST-9999" }, 0)).toBe("unclear_evidence");
    // A count has no label of its own, so only the second reading settles it.
    const miscounted = [{ ...mug!, quantity: 5 }, tray!];
    expect(await answer({ lines: miscounted }, 1)).toBe("unclear_evidence");
  });

  /** A receipt around these items, in the wording most stores share. */
  const receipt = (
    items: string,
    {
      number = `Order # ${ORDER}`,
      date = "Order placed February 3, 2026",
      sums = "Grand total $20.00",
      paid = "Visa ending in 4242 $20.00",
    } = {},
  ) =>
    ["Order details", number, date, items, sums, "Payment method", paid].join(
      "\n",
    );
  const item = (
    title: string,
    amount: number,
    quantity: number | null = null,
  ) => ({ title, quantity, unit: null, unitPrice: null, amount }) as const;
  const read = (
    title: string,
    amount: number,
    quantity: number | null = null,
  ) =>
    claimAsExtraction({ ...claim, lines: [item(title, amount, quantity)] })
      .lines[0]!;
  const visa = claim.payments[0]!;
  const charge = (
    kind: Claim["charges"][number]["kind"],
    label: string,
    amount: number,
  ) => ({ kind, label, amount });
  const twelve = {
    sums: "Grand total $12.00",
    paid: "Visa ending in 4242 $12.00",
  };
  const PAID_12 = { total: 12, payments: [{ ...visa, amount: 12 }] };
  const ONE_MUG = { lines: [item("Pine mug", 20)] };

  const storedLines = async () =>
    (await q().select().from(sourceOrderObservation)).flatMap(
      ({ extraction }) => extraction.candidate?.lines ?? [],
    );

  it("keeps a color and size beside the plain title, which a later import matches", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const options = { color: "Navy", size: "M" };
    const { itemize } = await repairRun(home, target, {
      page: { text: receipt("Crew tee\nNavy / M\n$20.00") },
      reading: { lines: [{ ...read("Crew tee", 20), ...options }] },
    });
    const order = {
      ...claim,
      lines: [{ ...item("Crew tee", 20), ...options }],
    };
    applied(await itemize({ order }));
    expect(await storedLines()).toMatchObject([
      { title: "Crew tee", ...options },
    ]);

    const [before, items] = [await booked(), await lines(target.id)];
    expect(items).toMatchObject([{ name: "Crew tee", cost: 2000n }]);
    await importOrder(home, { lines: [read("Crew tee", 20)] });
    expect(await booked()).toEqual(before);
    expect(await lines(target.id)).toEqual(items);
  });

  it("gives no item the color of another at the same price", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const link = (ref: string, label: string) => ({
      ref,
      label,
      href: `https://${HOST}/products/${ref}`,
      kind: "product" as const,
    });
    const { itemize } = await repairRun(home, target, {
      page: {
        text: receipt("Pine mug\nBlue\n$10.00\nOak tray\nRed\n$10.00"),
        tables: [
          {
            rows: [
              ["Pine mug", "Blue", "$10.00"],
              ["Oak tray", "Red", "$10.00"],
            ],
            rowAssets: [
              { row: 0, linkRefs: ["l1"] },
              { row: 1, linkRefs: ["l2"] },
            ],
          },
        ],
        links: [link("l1", "Pine mug"), link("l2", "Oak tray")],
      },
      reading: {
        lines: [
          { ...read("Pine mug", 10), color: "Blue", sourceBlockIds: ["b1"] },
          { ...read("Oak tray", 10), color: "Red", sourceBlockIds: ["b2"] },
        ],
      },
    });
    const claimed = [
      { ...item("Pine mug", 10), color: "Blue" },
      { ...item("Oak tray", 10), color: "Blue" },
    ];
    applied(await itemize({ order: { ...claim, lines: claimed } }));
    const stored = await storedLines();
    expect(stored.map(({ title, color }) => [title, color])).toEqual([
      ["Pine mug", "Blue"],
      ["Oak tray", undefined],
    ]);
  });

  it("keeps the payment card out of the size on a page without rows", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const { itemize } = await repairRun(home, target, {
      page: { text: receipt("Crew tee\nQty 1 $20.00") },
      reading: { lines: [{ ...read("Crew tee", 20, 1), size: "4242" }] },
    });
    const claimed = { ...item("Crew tee", 20, 1), size: "4242" };
    applied(await itemize({ order: { ...claim, lines: [claimed] } }));
    const [stored] = await storedLines();
    expect(stored).not.toHaveProperty("size");
  });

  it("refuses two printed colors for one item", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const { itemize } = await repairRun(home, target, {
      page: { text: receipt("Crew tee\nNavy\nBlack\n$20.00") },
      reading: { lines: [{ ...read("Crew tee", 20), color: "Black" }] },
    });
    const claimed = { ...item("Crew tee", 20), color: "Navy" };
    expect(
      await refusal(() => itemize({ order: { ...claim, lines: [claimed] } })),
    ).toBe("unclear_evidence");
  });

  it.each([
    ["in another section", "Crew tee\n$20.00\n---\nNavy"],
    ["five lines below", "Crew tee\nCotton\nSoft\nWarm\n$20.00\nNavy"],
    ["at one of two titles", "Crew tee\nNavy\n$20.00\n---\nCrew tee"],
    ["at a line that says more", "Crew tee - $20.00\nNavy"],
  ])("saves no color printed %s", async (_, printed) => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const { itemize } = await repairRun(home, target, {
      page: { text: receipt(printed) },
      reading: { lines: [{ ...read("Crew tee", 20), color: "Navy" }] },
    });
    const claimed = { ...item("Crew tee", 20), color: "Navy" };
    applied(await itemize({ order: { ...claim, lines: [claimed] } }));
    const [stored] = await storedLines();
    expect(stored).toMatchObject({ title: "Crew tee" });
    expect(stored).not.toHaveProperty("color");
  });

  it.each([
    ["an uncited item", "", expect.stringContaining("[b1] [i1] Crew tee")],
    [
      "an item whose photo is shown again",
      "Navy",
      expect.stringContaining("[b1] Crew tee"),
    ],
    ["an item with overlapping photos", "$20.00", undefined],
  ])("saves no color from below the exact end of %s", async (_, again, b1) => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const row = "Crew tee\n$20.00";
    const text = receipt(`${row}\nNavy`);
    const offset = text.indexOf(row);
    const src = "https://cdn.example.test/tee.jpg";
    const { itemize, reads } = await repairRun(home, target, {
      page: {
        text,
        images: [{ ref: "i1", src, alt: "", width: 200, height: 200 }],
        positions: [
          { ref: "i1", offset, end: offset + row.length },
          ...(again
            ? [{ ref: "i1", offset: text.indexOf(again, offset) }]
            : []),
        ],
      },
      reading: { lines: [{ ...read("Crew tee", 20), color: "Navy" }] },
    });
    const claimed = { ...item("Crew tee", 20), color: "Navy" };
    applied(await itemize({ order: { ...claim, lines: [claimed] } }));
    expect(reads[0]?.evidence).toEqual(b1);
    const [stored] = await storedLines();
    expect(stored).toMatchObject({ title: "Crew tee" });
    expect(stored).not.toHaveProperty("color");
  });

  /** The readings agree on one item, but its titles are too loose for a link. */
  const looselyTitled = async (color: string) => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const cells = ["Acorn crew tee", "Navy / Black", "$20.00"];
    const href = `https://${HOST}/products/l1`;
    const { itemize } = await repairRun(home, target, {
      page: {
        text: receipt(cells.join("\n")),
        tables: [{ rows: [cells], rowAssets: [{ row: 0, linkRefs: ["l1"] }] }],
        links: [{ ref: "l1", label: cells[0]!, href, kind: "product" }],
      },
      reading: {
        lines: [
          {
            ...read("Crew tee", 20),
            color,
            sourceBlockIds: ["b1"],
            productLinkId: "l1",
          },
        ],
      },
    });
    const claimed = { ...item("Acorn crew tee", 20), color: "Navy" };
    return () => itemize({ order: { ...claim, lines: [claimed] } });
  };

  it("refuses two printed colors for one item under two titles", async () => {
    expect(await refusal(await looselyTitled("Black"))).toBe(
      "unclear_evidence",
    );
  });

  it("saves the color of one item under two titles, but no link", async () => {
    const book = await looselyTitled("Navy");
    applied(await book());
    const [stored] = await storedLines();
    expect(stored).toMatchObject({ title: "Acorn crew tee", color: "Navy" });
    expect(stored).not.toHaveProperty("productUrl");
  });

  /** `honest`: the claim that says what the page says, and books. */
  type Misreading = {
    page: string;
    bank?: number;
    reading: Reading;
    wrong: Partial<Claim>;
    refused: { reason: string; field?: string; detail?: unknown };
    honest?: Partial<Claim>;
  };
  const disagree = (field: string, where?: string) => ({
    reason: "unclear_evidence",
    field,
    ...(where && { detail: expect.stringContaining(`agree on ${where}.`) }),
  });
  const MISREADINGS: Record<string, Misreading> = {
    "an item that was replaced": {
      page: receipt(
        "Pine mug\nOut of stock\nReplaced with\nCeramic cup\n$12.00",
        twelve,
      ),
      bank: 12,
      reading: { ...PAID_12, lines: [read("Ceramic cup", 12)] },
      wrong: { ...PAID_12, lines: [item("Pine mug", 12)] },
      refused: disagree("lines", "the title of line 1"),
      honest: { ...PAID_12, lines: [item("Ceramic cup", 12)] },
    },
    "a variant as the item's name": {
      page: receipt("Crew Neck T-Shirt\nNavy / M\n$12.00", twelve),
      bank: 12,
      reading: {
        ...PAID_12,
        lines: [read("Crew Neck T-Shirt - Navy / M", 12)],
      },
      wrong: { ...PAID_12, lines: [item("Navy / M", 12)] },
      refused: disagree("lines"),
      honest: { ...PAID_12, lines: [item("Crew Neck T-Shirt Navy / M", 12)] },
    },
    "two of one item as one at the struck price": {
      page: receipt("Pine mug\n$20.00\n$12.00\nPine mug\n$8.00"),
      reading: { lines: [read("Pine mug", 12), read("Pine mug", 8)] },
      wrong: ONE_MUG,
      refused: disagree("lines", "how many items there are"),
      honest: { lines: [item("Pine mug", 8), item("Pine mug", 12)] },
    },
    "a charge as an item": {
      page: receipt("Pine mug\n$12.00\nShipping\n$8.00"),
      reading: {
        lines: [read("Pine mug", 12)],
        charges: [charge("shipping", "Shipping", 8)],
      },
      wrong: { lines: [item("Pine mug", 12), item("Shipping", 8)] },
      refused: disagree("lines"),
      honest: {
        lines: [item("Pine mug", 12)],
        charges: [charge("shipping", "Shipping", 8)],
      },
    },
    "a bare count left out": {
      page: receipt("Pine mug 2 $20.00"),
      reading: { lines: [read("Pine mug", 20, 2)] },
      wrong: ONE_MUG,
      refused: disagree("lines", "the count of line 1"),
      honest: { lines: [item("Pine mug", 20, 2)] },
    },
    "a count before its title left out": {
      page: receipt("Qty: 2\nPine mug\n$20.00"),
      reading: { lines: [read("Pine mug", 20, 2)] },
      wrong: { lines: [item("Pine mug", 20, 1)] },
      refused: disagree("lines"),
      honest: { lines: [item("Pine mug", 20, 2)] },
    },
    "a count inside the title": {
      page: receipt("Pine mug\nQty: 2\n$20.00"),
      reading: { lines: [read("Pine mug", 20, 2)] },
      wrong: { lines: [item("Pine mug Qty: 2", 20)] },
      refused: { reason: "claim_mismatch", field: "lines" },
      honest: { lines: [item("Pine mug", 20, 2)] },
    },
    "the cheaper of two items for the whole total": {
      page: pageText(),
      reading: {},
      wrong: { lines: [item("Oak tray", 20)] },
      refused: disagree("lines"),
      honest: {},
    },
    "a recommended product": {
      page: `${pageText()}\nYou may also like\nBirch bowl\n$20.00`,
      reading: {},
      wrong: { lines: [item("Birch bowl", 20)] },
      refused: { reason: "claim_mismatch", field: "lines" },
      honest: {},
    },
    "one printed row twice": {
      page: receipt("Pine mug\n$10.00\nOak tray\n$10.00"),
      reading: { lines: [read("Pine mug", 10), read("Oak tray", 10)] },
      wrong: { lines: [item("Pine mug", 10), item("Pine mug", 10)] },
      refused: disagree("lines"),
      honest: { lines: [item("Pine mug", 10), item("Oak tray", 10)] },
    },
    "a year as the order number": {
      page: receipt("Pine mug\n$20.00", { number: `Confirmation ${ORDER}` }),
      reading: { lines: [read("Pine mug", 20)] },
      wrong: { ...ONE_MUG, orderId: "2026" },
      refused: disagree("orderId"),
      honest: ONE_MUG,
    },
    "a name that both readings cut off": {
      page: receipt("Pine mug lid\n$20.00"),
      reading: { lines: [read("Pine mug", 20)] },
      wrong: ONE_MUG,
      refused: { reason: "claim_mismatch", field: "lines" },
    },
    "a page's name joined past one of its lines": {
      page: receipt("Mug Warmer\nMug\nLarge\n$20.00"),
      reading: { lines: [read("Mug Warmer Large", 20)] },
      wrong: { lines: [item("Mug Warmer Large", 20)] },
      refused: { reason: "claim_mismatch", field: "lines" },
    },
    "a weight without its number": {
      page: receipt("Pine nuts\n1 kg\n$20.00"),
      reading: { lines: [{ ...read("Pine nuts", 20, 1), unit: "kg" }] },
      wrong: { lines: [{ ...item("Pine nuts", 20), unit: "kg" }] },
      refused: { reason: "claim_mismatch", field: "lines" },
      honest: { lines: [{ ...item("Pine nuts", 20, 1), unit: "kg" }] },
    },
    "an item's name on a charge": {
      page: receipt("Pine mug\n$12.00\nShipping\n$8.00"),
      reading: {
        lines: [read("Pine mug", 12)],
        charges: [charge("shipping", "Shipping", 8)],
      },
      wrong: {
        lines: [item("Pine mug", 12)],
        charges: [charge("shipping", "Pine mug", 8)],
      },
      refused: disagree("charges"),
      honest: {
        lines: [item("Pine mug", 12)],
        charges: [
          charge("shipping", "Shipping", 8),
          charge("tax", "Pine mug", 0),
        ],
      },
    },
    "the year of a dated order from a yearless delivery": {
      page: receipt("Pine mug\n$20.00", {
        date: "Order placed February 3, 2025\nDelivery confirmed February 3",
      }),
      reading: { lines: [read("Pine mug", 20)], orderedAt: "2025-02-03" },
      wrong: ONE_MUG,
      refused: { reason: "claim_mismatch", field: "orderedAt" },
    },
    ...Object.fromEntries(
      [
        "Order placed 2025/02/03",
        "Order placed 02/03/25",
        "Order placed 2025-2-3",
        "Order placed 20250203",
        "Order placed 020325",
        "Order placed 3 Feb 25",
        "Order placed 3rd Feb 25",
        "Order placed February 3,25",
        "Order placed 02/03 25",
        "Order placed February 3, \u201925",
      ].map((placed): [string, Misreading] => [
        `another year for "${placed}"`,
        {
          page: receipt("Pine mug\n$20.00", {
            date: `${placed}\nConfirmed February 3`,
          }),
          reading: { lines: [read("Pine mug", 20)], orderedAt: "2025-02-03" },
          wrong: ONE_MUG,
          refused: [
            "Order placed 2025/02/03",
            "Order placed 02/03/25",
            "Order placed 3 Feb 25",
            "Order placed 3rd Feb 25",
          ].includes(placed)
            ? { reason: "claim_mismatch", field: "orderedAt" }
            : disagree("orderedAt"),
        },
      ]),
    ),
    "a pickup day as the order date": {
      page: receipt("Pine mug\n$20.00", {
        date: "Pickup confirmed February 3",
      }),
      reading: { lines: [read("Pine mug", 20)] },
      wrong: ONE_MUG,
      refused: { reason: "claim_mismatch", field: "orderedAt" },
    },
    "an item's name that starts like the charge": {
      page: receipt("Shipping boxes\n$12.00\nShipping & handling\n$8.00"),
      reading: {
        lines: [read("Shipping boxes", 12)],
        charges: [charge("shipping", "Shipping", 8)],
      },
      wrong: {
        lines: [item("Shipping boxes", 12)],
        charges: [charge("shipping", "Shipping boxes", 8)],
      },
      refused: disagree("charges"),
      honest: {
        lines: [item("Shipping boxes", 12)],
        charges: [charge("shipping", "Shipping & handling", 8)],
      },
    },
    ...Object.fromEntries(
      [
        "Visa ending in (9999)",
        "Visa last four 9999",
        "Visa ...9999",
        "Visa \u20269999",
      ].map((label): [string, Misreading] => [
        `another card as "${label}"`,
        {
          page: pageText(),
          reading: {},
          wrong: { payments: [{ ...visa, label }] },
          refused: disagree("payments"),
          honest: {},
        },
      ]),
    ),
    "a state's tax as shipping": {
      page: receipt("Pine mug\n$18.00\nCA sales tax\n$2.00", {
        paid: "Visa 4242 Exp 11 2028 $20.00",
      }),
      reading: {
        lines: [read("Pine mug", 18)],
        charges: [charge("tax", "Sales tax", 2)],
        payments: [{ ...visa, label: "Visa 4242 Exp 11 2028" }],
      },
      wrong: {
        lines: [item("Pine mug", 18)],
        charges: [charge("shipping", "CA sales tax", 2)],
      },
      refused: disagree("charges"),
      honest: {
        lines: [item("Pine mug", 18)],
        charges: [charge("tax", "CA sales tax", 2)],
        payments: [{ ...visa, label: "Visa 4242 Exp 11 2028" }],
      },
    },
    "a payment label that names another card": {
      page: `Store card ending in 9999\n${pageText()}`,
      reading: {},
      wrong: { payments: [{ ...visa, label: "card ending in 9999" }] },
      refused: disagree("payments"),
    },
    "the delivery date as the order date": {
      page: receipt("Pine mug\n$20.00", {
        date: "Order placed February 1, 2026\nDelivered February 3, 2026",
      }),
      reading: { lines: [read("Pine mug", 20)], orderedAt: "2026-02-01" },
      wrong: ONE_MUG,
      refused: { reason: "claim_mismatch", field: "orderedAt" },
      honest: { ...ONE_MUG, orderedAt: "2026-02-01" },
    },
    "a confirmed delivery as the order date": {
      page: receipt("Pine mug\n$20.00", {
        date: "Delivery confirmed February 3, 2026",
      }),
      reading: { lines: [read("Pine mug", 20)], orderedAt: null },
      wrong: ONE_MUG,
      refused: { reason: "claim_mismatch", field: "orderedAt" },
    },
    "a shipping day that both readers and the charge give": {
      page: receipt("Pine mug\n$20.00", {
        date: "Shipped\nFebruary 3, 2026",
        sums: "Estimated total $20.00",
      }),
      reading: { lines: [read("Pine mug", 20)] },
      wrong: ONE_MUG,
      refused: { reason: "claim_mismatch", field: "orderedAt" },
    },
    "the subtotal as the total": {
      page: receipt("Pine mug\n$20.00", {
        sums: "Subtotal $20.00\nTax $5.00\nGrand total $25.00",
        paid: "Visa ending in 4242",
      }),
      reading: {
        lines: [read("Pine mug", 20)],
        charges: [charge("tax", "Tax", 5)],
        total: 25,
        payments: [{ ...visa, amount: 25 }],
      },
      wrong: ONE_MUG,
      refused: disagree("total"),
    },
    "the total's label as a payment": {
      page: pageText(),
      reading: {},
      wrong: {
        payments: [{ ...visa, label: "Grand total", cardLastFour: null }],
      },
      refused: disagree("payments"),
      honest: {},
    },
    "a card number from elsewhere on the page": {
      page: `SKU 4242\n${pageText().replace("4242", "9999")}`,
      reading: { payments: [{ ...visa, cardLastFour: "9999" }] },
      wrong: {},
      refused: disagree("payments"),
    },
    "shipping as a discount": {
      page: receipt("Pine mug\n$14.00\nShipping\n$6.00"),
      reading: {
        lines: [read("Pine mug", 14)],
        charges: [charge("shipping", "Shipping", 6)],
      },
      wrong: {
        lines: [item("Pine mug", 14)],
        charges: [charge("discount", "Shipping", -6)],
      },
      refused: { reason: "claim_mismatch", field: "total" },
      honest: {
        lines: [item("Pine mug", 14)],
        charges: [charge("shipping", "Shipping", 6)],
      },
    },
    "cash as a bank payment": {
      page: receipt("Pine mug\n$20.00", { paid: "Cash $20.00" }),
      reading: {
        lines: [read("Pine mug", 20)],
        payments: [
          { tender: "other", label: "Cash", amount: 20, cardLastFour: null },
        ],
      },
      wrong: {
        ...ONE_MUG,
        payments: [
          { tender: "bank", label: "Cash", amount: 20, cardLastFour: null },
        ],
      },
      refused: { reason: "unclear_evidence", field: "payments" },
    },
  };
  it.each(
    Object.entries(MISREADINGS).map(
      ([what, spec]) =>
        [
          spec.honest
            ? `refuses ${what}, then books the honest claim`
            : `refuses ${what}`,
          spec,
        ] as const,
    ),
  )("%s", async (_title, { page, bank, reading, wrong, refused, honest }) => {
    const home = await household();
    const target = await bankPurchase(home, { amount: bank });
    const options = { page: { text: page }, reading };
    const { itemize } = await repairRun(home, target, options);
    const before = await evidence();
    expect(await itemize({ order: { ...claim, ...wrong } })).toMatchObject({
      status: "refused",
      ...refused,
    });
    expect(await evidence()).toEqual(before);
    if (!honest) return;
    const order = { ...claim, ...honest };
    const again = await repairRun(home, target, options);
    applied(await again.itemize({ order }));
    const booked = await lines(target.id);
    expect(booked.map(({ name }) => name)).toEqual(
      expect.arrayContaining(
        order.lines.map(({ title }) => expect.stringContaining(title)),
      ),
    );
    expect(booked).toHaveLength(
      order.lines.length + order.charges.filter((row) => row.amount).length,
    );
  });

  // Both readings are the same and wrong. Money or the page still refuses.
  const noEnding = {
    payments: [{ ...visa, label: "Visa", cardLastFour: null }],
  };
  it.each<[string, string, Partial<Claim>, number, string]>([
    [
      "the subtotal for the total",
      receipt("Pine mug\n$20.00", {
        sums: "Subtotal $20.00\nTax $5.00\nGrand total $25.00",
        paid: "Visa ending in 4242",
      }),
      ONE_MUG,
      25,
      "unclear_evidence",
    ],
    [
      "one item missing",
      pageText(),
      { lines: [item("Pine mug", 12, 2)] },
      20,
      "claim_mismatch",
    ],
    [
      "a title nobody printed",
      pageText(),
      { lines: [item("Birch bowl", 20)] },
      20,
      "claim_mismatch",
    ],
    [
      "a second order",
      `${pageText()}\nOrder # TEST-2002`,
      {},
      20,
      "unclear_evidence",
    ],
    [
      "a card on two lines",
      pageText().replace("4242", "\n9999"),
      noEnding,
      20,
      "account_conflict",
    ],
    [
      "a card in brackets",
      pageText().replace("ending in 4242", "(9999)"),
      noEnding,
      20,
      "account_conflict",
    ],
    [
      "a card by its last four",
      pageText().replace("ending in 4242", "last four digits: 9999"),
      noEnding,
      20,
      "account_conflict",
    ],
    [
      "a masked card",
      pageText().replace("ending in 4242", "\u2022\u2022\u2022\u2022 9999"),
      noEnding,
      20,
      "account_conflict",
    ],
  ])(
    "refuses when both readings miss the same thing: %s",
    async (_what, text, shared, amount, reason) => {
      const home = await household();
      // The order number names the target, so nothing else vouches for it.
      const target = await bankPurchase(home, { amount, orderId: ORDER });
      const order = { ...claim, ...shared };
      const { itemize } = await repairRun(home, target, {
        page: { text },
        reading: claimAsExtraction(order),
      });
      expect(await refusal(() => itemize({ order }))).toBe(reason);
    },
  );

  it("shows the second reader the page and nothing else, outside the money lock", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize, reads } = await repairRun(home, target);
    const receipt = applied(
      await itemize(
        {},
        {},
        {
          read: async (page) => {
            reads.push(page);
            // Another writer takes the lock and the Run while the model reads.
            await withMoneyLock(
              ctx.db,
              (tx) => repositoryQueries(tx).update(run).set({ updated: 7 }),
              { limits: "queued" },
            );
            return readingOf();
          },
        },
      ),
    );
    expect(reads).toEqual([
      {
        pageUrl: `https://${HOST}/orders/1001`,
        title: "Order details",
        compactText: pageText(),
        tables: "",
        readOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u),
        questions: true,
      },
    ]);
    // A replay needs no model.
    expect(await itemize()).toEqual({ ...receipt, replayed: true });
    expect(reads).toHaveLength(1);
  });

  describe("the requests of a second reading", () => {
    /** Read with the real reader, and list how each request was paid. */
    const sent = async (meanwhile?: (runId: RunId) => unknown) => {
      const home = await household();
      const target = await bankPurchase(home);
      const { run: active, itemize } = await repairRun(home, target);
      await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
      const routes: (string | null)[] = [];
      const gateway = {
        fetch: async (_url: unknown, init?: RequestInit) => {
          routes.push(
            new Headers(init?.headers).get("x-cubby-inference-funding"),
          );
          return new Response("{}", { status: 400 });
        },
      };
      const features = await import("~/server/ai/run-feature");
      const real = features.runStructuredFeature;
      using _ask = vi
        .spyOn(features, "runStructuredFeature")
        .mockImplementation(async (...args) => {
          await meanwhile?.(active.id);
          return real(...args);
        });
      const result = await withCfEnv(
        fromPartial<Env & { CUBBY_TEST_AI_GATEWAY: typeof gateway }>({
          CUBBY_TEST_AI_GATEWAY: gateway,
        }),
        () => itemize({}, {}, { read: undefined }),
      );
      expect(result).toMatchObject({ reason: "unavailable" });
      return routes;
    };

    it("go out while the Run and the member's grant are live", async () => {
      expect((await sent()).length).toBeGreaterThan(0);
    });

    it("stop with the Run", async () => {
      const stop = (runId: RunId) =>
        q().update(run).set({ status: "cancelled" }).where(eq(run.id, runId));
      expect(await sent(stop)).toEqual([]);
    });

    it("stop with the member's grant", async () => {
      const revoke = () =>
        q().update(oauthRefreshToken).set({ revoked: new Date() });
      expect(await sent(revoke)).toEqual([]);
    });
  });

  describe("when the second reading contradicts itself", () => {
    // An item whose price the page takes back, listed as if it was bought.
    const misread = {
      ...readingOf().order,
      lines: [
        ...readingOf().order.lines,
        { ...readingOf().order.lines[0]!, title: "Oat crackers", amount: 4.99 },
      ],
    };

    it("asks a stronger model afresh, once, and keeps what it says", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { itemize } = await repairRun(home, target);
      using ask = vi
        .spyOn(await import("~/server/ai/run-feature"), "runStructuredFeature")
        .mockResolvedValueOnce(misread)
        .mockResolvedValueOnce({ ...misread, orderId: "1002" })
        .mockResolvedValue(readingOf().order);
      const answer = () => itemize({}, {}, { read: undefined });
      expect(await answer()).toMatchObject({
        reason: "unclear_evidence",
        field: "orderId",
      });
      expect(await answer()).toMatchObject({ field: "orderId" });
      expect(ask).toHaveBeenCalledTimes(2);
      const [first, second] = ask.mock.calls;
      expect(second![1]).toEqual(first![1]);
      expect(first![2]).not.toHaveProperty("force");
      expect(second![0]).toMatchObject({
        tier: "quality",
        model: MODEL_FOR_TIER.quality,
      });
      expect(second![2]).toMatchObject({
        minTier: "quality",
        force: true,
        applicationCache: false,
        beforeRequest: expect.any(Function),
      });
    });

    it.each<[string, Reading]>([
      ["adds up", {}],
      [
        "prints a refund",
        {
          ...misread,
          refunds: claimAsExtraction({
            ...claim,
            refunds: [{ label: "Refund", amount: 4.99 }],
          }).refunds,
        },
      ],
      ["is paid in parts", { ...misread, tender: "split_or_stored_value" }],
      ["names a doubt", { ...misread, warnings: ["A price is illegible"] }],
      [
        "misses an amount",
        {
          ...misread,
          lines: misread.lines.map((l) => ({ ...l, amount: null })),
        },
      ],
    ])("does not ask again when a reading %s", async (_what, reading) => {
      const home = await household();
      const target = await bankPurchase(home);
      const { itemize, reads } = await repairRun(home, target, { reading });
      await itemize();
      expect(reads).toHaveLength(1);
    });
  });

  it("tries again when another writer keeps the money lock too long", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize, reads } = await repairRun(home, target);
    const before = await stateOf();
    const release = Promise.withResolvers<void>();
    const taken = Promise.withResolvers<void>();
    let holder: Promise<void> | undefined;
    let waited: Awaited<ReturnType<typeof stateOf>> | undefined;
    // The reading before it is stored, which made this refusal look uncertain.
    const result = await withDatabaseWriteOutcome(() =>
      itemize(
        {},
        {},
        {
          read: async (page) => {
            reads.push(page);
            holder = withMoneyLock(ctx.db, async () => {
              taken.resolve();
              await release.promise;
            });
            await taken.promise;
            return readingOf();
          },
          wait: async () => {
            waited = await stateOf();
            release.resolve();
            await holder;
          },
        },
      ),
    );
    applied(result);
    expect(waited).toEqual(before);
    expect(reads).toHaveLength(1);
    expect(await lines(target.id)).toMatchObject(ITEMS);
  }, 15_000);

  it("checks the Run and the switch again after the second reading", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const during = (change: () => Promise<unknown>) =>
      itemize(
        {},
        {},
        {
          read: async () => {
            await change();
            return readingOf();
          },
        },
      );
    const before = await stateOf();
    expect(
      await during(() => setRepairWritesSwitch(ctx.db, { enabled: false })),
    ).toMatchObject({ status: "refused", reason: "stopped" });
    await setRepairWritesSwitch(ctx.db, { enabled: true });
    const other = await repairRun(home, target);
    await expect(
      other.itemize(
        {},
        {},
        {
          read: async () => {
            await q()
              .update(run)
              .set({ dispatchEventId: crypto.randomUUID() })
              .where(eq(run.id, other.run.id));
            return readingOf();
          },
        },
      ),
    ).rejects.toThrow("no longer active");
    expect(await stateOf()).toEqual(before);
  });

  it("saves nothing when the page cannot be read again, and can be retried", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    expect(
      await refusal(() =>
        itemize(
          {},
          {},
          {
            read: async () => {
              throw new Error("synthetic budget refusal");
            },
          },
        ),
      ),
    ).toBe("unavailable");
    applied(await itemize());
  });

  it("refuses a page from another store and a card that did not pay", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const elsewhere = await repairRun(home, target, { host: "other.example" });
    expect(await refusal(() => elsewhere.itemize())).toBe("wrong_store");
    const payments = [
      { ...claim.payments[0]!, label: "Visa", cardLastFour: "7777" },
    ];
    const card = await repairRun(home, target, {
      page: { text: pageText().replace("4242", "7777") },
      reading: { payments },
    });
    expect(
      await refusal(() => card.itemize({ order: { ...claim, payments } })),
    ).toBe("account_conflict");
  });

  it("accepts a yearless date or unprinted payment only with the bank's support", async () => {
    const home = await household();
    const recent = new Date(Date.now() - 20 * 86_400_000);
    const date = recent.toISOString().slice(0, 10);
    const day = recent.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    const text = pageText()
      .replace(
        "Order placed February 3, 2026",
        `Shipping information\nConfirmed ${day}`,
      )
      .replace("4242 $20.00", "4242");
    const order = {
      ...claim,
      orderedAt: date,
      payments: [{ ...claim.payments[0]!, amount: null }],
    };
    // Same order number and total, but the bank paid in another season.
    const far = await bankPurchase(home, {
      orderId: ORDER,
      date: "2025-01-15",
    });
    // The reader dates it from the day the page was read.
    const reading = {
      orderedAt: date,
      payments: order.payments,
    };
    const wrong = await repairRun(home, far, { page: { text }, reading });
    expect(await refusal(() => wrong.itemize({ order }))).toBe("needs_member");
    await q()
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, far.id));

    const target = await bankPurchase(home, { date });
    const { itemize } = await repairRun(home, target, {
      page: { text },
      reading,
    });
    const receipt = applied(await itemize({ order }));
    await undo(target.id, receipt.receiptRef);
    // An empty purchase has no payment that could support either.
    const unpaid = await repairRun(home, target, { page: { text }, reading });
    await q()
      .update(financialTransactionAllocation)
      .set({ deletedAt: new Date() })
      .where(eq(financialTransactionAllocation.purchaseId, target.id));
    expect(await refusal(() => unpaid.itemize({ order }))).toBe("needs_member");
  });

  it("asks about a much later order that reuses an undone order's number", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const receipt = applied(await itemize());
    await undo(target.id, receipt.receiptRef);
    const orderDecisions = () =>
      q()
        .select({ subject: decision.subject, field: decision.field })
        .from(decision)
        .where(like(decision.subject, "purchaseEvent:%"));
    const on = async (orderedAt: string, amount: number) => {
      const { items } = await ingestAndSettleRetailerCaptures(
        ctx.db,
        ctx.actor,
        home.party.id,
        ingestRetailerCaptureInput.parse({
          orders: [
            {
              vendorId: home.vendor.shortcode,
              source: { externalKey: `synthetic:${orderedAt}` },
              orderId: ORDER,
              orderedAt,
              defaultTrade: "other",
              currency: "USD",
              printedGrandTotal: amount,
              lines: [{ title: "Birch bowl", amount, lineKind: "principal" }],
              payments: [{ amount, tender: "card", cardLastFour: "4242" }],
            },
          ],
        }),
      );
      return items[0]!;
    };
    expect(await on("2026-02-10", 45)).toMatchObject({
      settlementStatus: "held",
    });
    // An instant counts on the household's day, here the sixtieth.
    const before = await orderDecisions();
    expect(await on("2026-04-05T01:00:00Z", 45)).toMatchObject({
      settlementStatus: "held",
    });
    expect(await orderDecisions()).toEqual(before);
    // A clip asks the same of an order it has not recorded yet.
    const undoneBy = (orderedAt: string | null) =>
      reusedNumberHolds(ctx.db, home.party.id, [home.vendor.id], {
        orderId: ORDER,
        orderedAt,
      });
    const [undoHold] = await undoneBy("2026-10-03");
    // Seeing the undone order's page again leaves the hold the undo's own.
    await addToHeldReceipt(
      ctx.db,
      { ledgerPartyId: home.party.id, userId: ctx.actor.userId },
      undoHold!,
      [],
      ["url:synthetic-page"],
    );
    expect(await undoneBy("2026-10-03")).toEqual([undoHold]);
    expect(await undoneBy("2026-02-10")).toEqual([]);
    expect(await undoneBy(null)).toEqual([]);
    // Release those copies, so only the undo's own hold is left.
    for (const { id } of await q()
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .where(
        inArray(sourceOrderObservation.sourceExternalKey, [
          "synthetic:2026-02-10",
          "synthetic:2026-04-05T01:00:00Z",
        ]),
      ))
      await releaseHeldReceipt(
        ctx.db,
        ctx.actor,
        { ledgerPartyId: home.party.id, userId: ctx.actor.userId },
        id,
      );
    expect(await on("2026-10-03", 45)).toMatchObject({
      settlementStatus: "conflict",
      settlementReason: expect.stringMatching(/two orders are distinct/u),
      purchaseId: null,
    });
    expect(await lines(target.id)).toHaveLength(1);
  });

  it.each<[string, string, Reading]>([
    [
      "calls the one card not printed for want of its amount",
      pageText().replace("4242 $20.00", "4242"),
      {
        tender: "not_printed",
        payments: [{ ...claim.payments[0]!, amount: null }],
      },
    ],
    [
      "keeps an item and the charge that takes it off again",
      pageText().replace(
        "Grand",
        "Elm bowl\nQty: 1\n$5.00\nOut of stock (1)\n-$5.00\nGrand",
      ),
      {
        lines: [
          ...claimAsExtraction(claim).lines,
          {
            ...claimAsExtraction(claim).lines[1]!,
            title: "Elm bowl",
            amount: 5,
          },
        ],
        charges: [{ kind: "discount", label: "Out of stock (1)", amount: -5 }],
      },
    ],
  ])(
    "books what was charged when the reader %s",
    async (_how, text, reading) => {
      const home = await household();
      const target = await bankPurchase(home);
      const order = { ...claim, payments: reading.payments ?? claim.payments };
      const { itemize } = await repairRun(home, target, {
        page: { text },
        reading,
      });
      applied(await itemize({ order }));
      expect(await lines(target.id)).toMatchObject(ITEMS);
    },
  );

  describe("with a total the page calls estimated", () => {
    const LABEL = ["Estimated Total"];
    async function estimated(
      warnings: string[] = LABEL,
      claimed: Partial<Claim> = {},
    ) {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const { itemize } = await repairRun(home, target, {
        page: { text: pageText().replace("Grand", "Estimated") },
        reading: { warnings, confidence: "low" },
      });
      return {
        target,
        itemize: () => itemize({ order: { ...claim, ...claimed } }),
      };
    }
    const allocated = (target: { id: PurchaseId }) =>
      eq(financialTransactionAllocation.purchaseId, target.id);

    it.each<[string, Partial<Claim>]>([
      ["the reader", {}],
      ["both readings", { warnings: LABEL, confidence: "low" }],
    ])(
      "books what the bank charged when %s doubt it",
      async (_who, claimed) => {
        const { target, itemize } = await estimated(LABEL, claimed);
        const before = await stateOf(target.id);
        const receipt = applied(await itemize());
        expect(await lines(target.id)).toMatchObject(ITEMS);
        await undo(target.id, receipt.receiptRef);
        expect(await stateOf(target.id)).toEqual(before);
      },
    );

    it("refuses with another doubt beside it", async () => {
      const { itemize } = await estimated([...LABEL, "Not yet shipped"]);
      expect(await refusal(itemize)).toBe("unclear_evidence");
    });

    async function charged(target: { id: PurchaseId }, status: BankStatus) {
      const [link] = await q()
        .select({ id: financialTransactionAllocation.transactionId })
        .from(financialTransactionAllocation)
        .where(allocated(target));
      await q()
        .update(financialTransaction)
        .set({ status })
        .where(eq(financialTransaction.id, link!.id));
    }

    it.each(["pending", "expected", "void"] as const)(
      "refuses while the charge is %s",
      async (status) => {
        const { target, itemize } = await estimated();
        await charged(target, status);
        expect(await refusal(itemize)).toBe("needs_member");
      },
    );

    it("takes a charge without a bank status only once it is old", async () => {
      const { target, itemize } = await estimated();
      await charged(target, "observed");
      const daysLater = (days: number) =>
        vi.setSystemTime(Date.parse(DAY) + days * 86_400_000);
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        daysLater(1);
        expect(await refusal(itemize)).toBe("needs_member");
        daysLater(15);
        applied(await itemize());
      } finally {
        vi.useRealTimers();
      }
      expect(await lines(target.id)).toMatchObject(ITEMS);
    });

    it("refuses without a payment, or with one a cent off", async () => {
      const { target, itemize } = await estimated();
      await q()
        .update(financialTransactionAllocation)
        .set({ amountMinor: 1999n })
        .where(allocated(target));
      expect(await refusal(itemize)).toBe("unclear_evidence");
      await q().delete(financialTransactionAllocation).where(allocated(target));
      expect(await refusal(itemize)).toBe("needs_member");
    });
  });

  it("reads one page once however often the Run opened it", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { run: active, itemize, reads } = await repairRun(home, target);
    const wrong = { ...claim, lines: [{ ...claim.lines[1]!, amount: 20 }] };
    expect(await refusal(() => itemize({ order: wrong }))).toBe(
      "unclear_evidence",
    );
    const [first] = await q()
      .select()
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, active.id));
    const { id: _, ...copy } = first!;
    const [again] = await q()
      .insert(browserAgentCommand)
      .values(copy)
      .returning({ id: browserAgentCommand.id });
    const pageRef = await browserPageReference(again!.id);
    expect(
      await refusal(() =>
        itemize({ order: wrong, requestKey: "second", pageRef }),
      ),
    ).toBe("unclear_evidence");
    const [different] = await q()
      .insert(browserAgentCommand)
      .values({
        ...copy,
        observation: {
          ...copy.observation!,
          text: `${copy.observation!.text}\nChanged receipt footer`,
        },
      })
      .returning({ id: browserAgentCommand.id });
    expect(
      await refusal(async () =>
        itemize({
          order: wrong,
          requestKey: "third",
          pageRef: await browserPageReference(different!.id),
        }),
      ),
    ).toBe("already_done");
    expect(reads).toHaveLength(1);
  });

  describe("the questions about a page", () => {
    /** The Run also reads another page of the order. */
    async function alsoRead(runId: string, text: string) {
      const [{ id: _, ...copy }] = (await q()
        .select()
        .from(browserAgentCommand)
        .where(sql`${browserAgentCommand.runId} = ${runId}`)) as [
        typeof browserAgentCommand.$inferSelect,
      ];
      await q()
        .insert(browserAgentCommand)
        .values({ ...copy, observation: { ...copy.observation!, text } });
    }
    const refunded = `Order # ${ORDER}\nYour return is complete\n$8.00`;

    it.each(
      Object.keys(YES).flatMap((question) =>
        (["no", "unsure"] as const).flatMap((answer) =>
          (["claim", "reading"] as const).map(
            (reader) => [reader, answer, question] as const,
          ),
        ),
      ),
    )("book nothing when the %s answers %s to %s", async (...given) => {
      const [reader, answer, question] = given;
      const answers = { ...YES, [question]: answer };
      const home = await household();
      const target = await bankPurchase(home);
      const { itemize, reads } = await repairRun(home, target, {
        ...(reader === "reading" && { reading: { answers } }),
      });
      const before = await evidence();
      const order = reader === "claim" ? { ...claim, answers } : claim;
      expect(await itemize({ order })).toMatchObject({
        reason: "unclear_evidence",
        field: "answers",
      });
      expect(reads).toHaveLength(reader === "claim" ? 0 : 1);
      expect(await evidence()).toEqual(before);
    });

    it("book nothing when the second reader leaves them out", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { itemize } = await repairRun(home, target, {
        reading: { answers: undefined },
      });
      expect(await refusal(() => itemize())).toBe("claim_mismatch");
    });

    it("can be answered in a correction of the claim", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { itemize, reads } = await repairRun(home, target);
      const bare = { ...claim, answers: undefined };
      expect(await itemize({ order: bare })).toMatchObject({
        reason: "claim_mismatch",
        field: "answers",
      });
      expect(reads).toEqual([]);
      applied(await itemize({ requestKey: "second" }));
    });

    it("are asked with every page of the order in view", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { run: active, itemize, reads } = await repairRun(home, target);
      await alsoRead(active.id, refunded);
      await itemize();
      expect(reads).toEqual([
        expect.objectContaining({
          compactText: pageText(),
          otherPages: [
            expect.objectContaining({
              compactText: expect.stringContaining(refunded),
            }),
          ],
        }),
      ]);
    });

    it("are not asked again once the Run reads more of the order", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const {
        run: active,
        itemize,
        reads,
      } = await repairRun(home, target, {
        reading: { answers: { ...YES, stands: "unsure" } },
      });
      expect(await refusal(() => itemize())).toBe("unclear_evidence");
      await alsoRead(active.id, refunded);
      const read = vi.fn(async () => readingOf());
      expect(await itemize({}, {}, { read })).toMatchObject({
        reason: "already_done",
      });
      expect(read).not.toHaveBeenCalled();
      expect(reads).toHaveLength(1);
      expect(await lines(target.id)).toHaveLength(1);
    });

    it("are asked again after a reader that failed", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { run: active, itemize } = await repairRun(home, target);
      const read = async () => {
        throw new Error("unavailable");
      };
      expect(await itemize({}, {}, { read })).toMatchObject({
        reason: "unavailable",
      });
      expect(await lines(target.id)).toHaveLength(1);
      await alsoRead(active.id, `${pageText()}\nReturns & Orders`);
      applied(await itemize());
    });
  });

  describe("when a claim is wrong", () => {
    // The mail prints what was saved, and the items have their lower price.
    const SAVED = `Order details
Order # ${ORDER}
Order placed February 3, 2026
Pine mug
$31.40
Oak tray
$20.00
Shipping $9.99
Total $61.39
You saved $3.00
Payment method
Visa ending in 4242 $61.39`;
    const [mug, tray] = claim.lines;
    const unpriced = { quantity: null, unitPrice: null };
    const honest: Claim = {
      ...claim,
      total: 61.39,
      subtotal: null,
      lines: [
        { ...mug!, ...unpriced, amount: 31.4 },
        { ...tray!, ...unpriced, amount: 20 },
      ],
      charges: [{ kind: "shipping", label: "Shipping", amount: 9.99 }],
      payments: [{ ...claim.payments[0]!, amount: 61.39 }],
    };
    const saved: Claim = {
      ...honest,
      charges: [
        ...honest.charges,
        { kind: "discount", label: "You saved", amount: -3 },
      ],
    };
    const start = async () => {
      const home = await household();
      const target = await bankPurchase(home, { amount: 61.39 });
      const begin = () =>
        repairRun(home, target, {
          page: { text: SAVED },
          reading: claimAsExtraction(honest),
        });
      return { target, begin, ...(await begin()) };
    };
    const claims = (order: Claim, requestKey = "second") => ({
      order,
      requestKey,
    });

    it("says which sum is off, and takes one correction", async () => {
      const { target, itemize, reads } = await start();
      const before = await evidence();
      const refused = await itemize({ order: saved });
      expect(refused).toMatchObject({
        reason: "claim_mismatch",
        field: "charges",
      });
      expect("detail" in refused && refused.detail).toContain(
        'items of 51.40 and charges of 6.99 make 58.39, which is 3.00 less than the total of 61.39. Without "You saved" (−3.00) the rest reaches the total.',
      );
      expect(await evidence()).toEqual(before);
      expect(reads).toEqual([]);
      applied(await itemize(claims(honest)));
      expect(reads).toHaveLength(1);
      expect(await lines(target.id)).toHaveLength(3);
    });

    it("takes no third claim, and a new Run starts afresh", async () => {
      const { begin, itemize, reads } = await start();
      const birch = {
        ...honest,
        lines: [{ ...honest.lines[0]!, title: "Birch bowl" }, honest.lines[1]!],
      };
      expect(await refusal(() => itemize({ order: birch }))).toBe(
        "claim_mismatch",
      );
      expect(await refusal(() => itemize(claims(saved)))).toBe(
        "claim_mismatch",
      );
      expect(await refusal(() => itemize(claims(honest, "third")))).toBe(
        "already_done",
      );
      expect(await refusal(() => itemize(claims(birch, "replay")))).toBe(
        "claim_mismatch",
      );
      expect(reads).toEqual([]);
      applied(await (await begin()).itemize({ order: honest }));
    });

    it("takes one of two corrections sent together", async () => {
      const { itemize, reads } = await start();
      await itemize({ order: saved });
      const other = { ...honest, orderedAt: "2026-02-04" };
      const answers = await Promise.all([
        refusal(() => itemize(claims(other))),
        refusal(() => itemize(claims({ ...other, subtotal: 1 }, "third"))),
      ]);
      expect(answers.filter((one) => one === "already_done")).toHaveLength(1);
      expect(reads).toEqual([]);
    });

    it("keeps a claim and its correction on the original page", async () => {
      const { run: active, itemize } = await start();
      await itemize({ order: saved });
      const [{ id: _, ...copy }] = (await q()
        .select()
        .from(browserAgentCommand)
        .where(eq(browserAgentCommand.runId, active.id))) as [
        typeof browserAgentCommand.$inferSelect,
      ];
      const [again] = await q()
        .insert(browserAgentCommand)
        .values(copy)
        .returning({ id: browserAgentCommand.id });
      const pageRef = await browserPageReference(again!.id);
      for (const [index, order] of [saved, honest].entries()) {
        expect(
          await refusal(() =>
            itemize({ ...claims(order, `other-${index}`), pageRef }),
          ),
        ).toBe("already_done");
      }
    });

    it.each<[string, string, Partial<Claim>, object?]>([
      [
        "a count only the second reader settles",
        "unclear_evidence",
        {
          lines: [{ ...honest.lines[0]!, quantity: 5 }, honest.lines[1]!],
        },
      ],
      ["another order's number", "unclear_evidence", { orderId: "TEST-9999" }],
      [
        "a card the page does not print",
        "unclear_evidence",
        {
          payments: [{ ...honest.payments[0]!, cardLastFour: "9999" }],
        },
      ],
      [
        "a payment the page does not print",
        "claim_mismatch",
        {
          payments: [{ ...honest.payments[0]!, amount: 60 }],
        },
      ],
      [
        "a refund that explains the sum",
        "unclear_evidence",
        {
          charges: saved.charges,
          refunds: [{ label: "You saved", amount: 3 }],
        },
      ],
    ])("takes no correction after %s", async (_what, reason, wrong) => {
      const { itemize } = await start();
      expect(
        await refusal(() => itemize({ order: { ...honest, ...wrong } })),
      ).toBe(reason);
      expect(await refusal(() => itemize(claims(honest)))).toBe("already_done");
    });
  });

  // Text mails print a row on one line, or each cell on its own.
  const LAYOUTS = {
    row: (text: string) => text,
    cell: (text: string) =>
      text
        .replace(/(?<=\S) (?=\(?-?\$\d)/gu, "\n")
        .replace("You saved\n", "You saved ")
        .replaceAll("\n", "\r\n\r\n"),
  };
  describe("included discounts and pre-discount subtotals", () => {
    // The printed prices already contain the discount.
    // A shop builder's text mail: the shipping price is the reduced one.
    const ROW = "3.00 USD (-$3.00)";
    const MAIL = `Order details
Order # ${ORDER}
Order placed February 3, 2026
Pine mug
$31.40
Oak tray
$20.00
Subtotal $51.40
Shipping $9.99
${ROW}
Taxes $0.00
Total $61.39 USD
You saved $3.00
Payment method
Visa ending in 4242 $61.39`;
    type Charge = Claim["charges"][number];
    const charge = (label: string, amount: number, kind: Charge["kind"]) => ({
      kind,
      label,
      amount,
    });
    const row = charge("3.00 USD", -3, "discount");
    const saved = charge("You saved", -3, "discount");
    const shipping = charge("Shipping", 9.99, "shipping");
    const gift = charge("Gift wrap", 3, "fee");
    const [mug, tray] = claim.lines.map((own) => ({
      ...own,
      quantity: null,
      unitPrice: null,
    }));
    const order = (
      charges: Charge[],
      { total = 61.39, subtotal = 51.4, oak = 20, ...rest } = {},
    ): Claim => ({
      ...claim,
      total,
      subtotal,
      lines: [
        { ...mug!, amount: 31.4 },
        { ...tray!, amount: oak },
      ],
      charges: [shipping, ...charges],
      payments: [{ ...claim.payments[0]!, amount: total }],
      ...rest,
    });
    /** A page with another row for the discount, and another total. */
    const page = (rows: string, total = "61.39") =>
      MAIL.replace(ROW, rows).replaceAll("61.39", total);
    const bare = (charges: Charge[]) => ({
      ...order(charges),
      subtotal: null,
    });
    const answer = async (
      claimed: Claim,
      read: Claim,
      text = MAIL,
      amount = claimed.total,
      layout: keyof typeof LAYOUTS = "row",
    ) => {
      const home = await household();
      const target = await bankPurchase(home, { amount });
      const { itemize } = await repairRun(home, target, {
        page: { text: LAYOUTS[layout](text) },
        reading: claimAsExtraction(read),
      });
      const result = await itemize({ order: claimed });
      if (result.status === "refused") {
        expect(await lines(target.id)).toHaveLength(1);
        return result.reason;
      }
      const booked = await lines(target.id);
      expect(booked.reduce((sum, { cost }) => sum + cost!, 0n)).toBe(
        moneyToMinor(amount),
      );
      const [entry] = await readItemizations(ctx.db, target.id);
      return {
        charges: booked
          .map(({ name }) => name)
          .filter((name) => !["Oak tray", "Pine mug"].includes(name)),
        kept: entry!.receipt.includedDiscount?.label ?? null,
      };
    };
    const books = (kept: string | null, ...charges: string[]) => ({
      charges: [...charges, "Shipping"].toSorted(),
      kept,
    });

    it.each<[string, Claim, Claim, unknown]>([
      ["neither", order([]), order([]), books(null)],
      ["only the claim", order([row]), order([]), books("3.00 USD")],
      ["only the reader", order([]), order([row]), books("3.00 USD")],
      ["both", order([row]), order([row]), books("3.00 USD")],
      [
        "each in another place",
        order([row]),
        order([saved]),
        books("3.00 USD"),
      ],
      ["the claim twice", order([row, saved]), order([]), "claim_mismatch"],
      [
        "the reader twice",
        order([row]),
        order([row, saved]),
        "unclear_evidence",
      ],
      [
        "a claim without the subtotal",
        bare([row]),
        order([row]),
        "claim_mismatch",
      ],
      [
        "a reader without the subtotal",
        order([row]),
        bare([row]),
        books("3.00 USD"),
      ],
      [
        "only the reader, and no claimed subtotal",
        bare([]),
        order([row]),
        books("3.00 USD"),
      ],
      [
        "only the reader, and no subtotal at all",
        bare([]),
        bare([row]),
        "unclear_evidence",
      ],
    ])(
      "settles a discount listed by %s",
      async (_who, claimed, read, result) => {
        expect(await answer(claimed, read)).toEqual(result);
      },
    );

    const real = charge("Discount", -3, "discount");
    const spring = charge("Spring sale", -5, "discount");
    const less = { total: 58.39 };
    it.each<
      [string, { text: string; claimed: Claim; read?: Claim; result: unknown }]
    >([
      [
        "books a discount that still comes off",
        {
          text: page("Discount -$3.00", "58.39"),
          claimed: order([real], less),
          result: books(null, "Discount"),
        },
      ],
      [
        "books such a discount when its price names it",
        {
          text: page(ROW, "58.39"),
          claimed: order([row], less),
          result: books(null, "3.00 USD"),
        },
      ],
      [
        "ignores an invisible character after the price that names it",
        {
          text: page("3.00 USD\u2060 (-$3.00)"),
          claimed: order([row]),
          result: books("3.00 USD"),
        },
      ],
      [
        "refuses a claim without a discount that still comes off",
        {
          text: page("Discount -$3.00", "58.39"),
          claimed: order([], less),
          read: order([real], less),
          result: "claim_mismatch",
        },
      ],
      [
        "refuses when the reader misses a discount that still comes off",
        {
          text: page("Discount -$3.00", "58.39"),
          claimed: order([real], less),
          read: order([], less),
          result: "unclear_evidence",
        },
      ],
      [
        "refuses a real discount claimed twice, by its row and its summary",
        {
          text: page("Discount -$3.00", "58.39"),
          claimed: order([real, saved], less),
          read: order([real], less),
          result: "claim_mismatch",
        },
      ],
      [
        "books the real one of two discounts",
        {
          text: page(`Spring sale -$5.00\n${ROW}`, "56.39"),
          claimed: order([spring, row], { total: 56.39 }),
          result: books("3.00 USD", "Spring sale"),
        },
      ],
      [
        "refuses two discounts that only fit together",
        {
          text: page(`Spring sale -$5.00\n${ROW}`),
          claimed: order([spring, row]),
          result: "claim_mismatch",
        },
      ],
      [
        "takes a tax of the same amount",
        {
          text: page(ROW, "64.39").replace("Taxes $0.00", "Taxes\n$3.00"),
          claimed: order([charge("Taxes", 3, "tax"), row], { total: 64.39 }),
          result: books("3.00 USD", "Taxes"),
        },
      ],
      [
        "takes an item of the same amount",
        {
          text: page(ROW, "44.39")
            .replace("$20.00", "$3.00")
            .replace("$51.40", "$34.40"),
          claimed: order([row], { total: 44.39, subtotal: 34.4, oak: 3 }),
          result: books("3.00 USD"),
        },
      ],
      [
        "books a charge of the same amount and its discount",
        {
          text: page("Gift wrap $3.00\nDiscount -$3.00"),
          claimed: order([gift, real]),
          result: books(null, "Discount", "Gift wrap"),
        },
      ],
      ...[
        "Gift wrap $3.00",
        "Gift wrap\n$3.00",
        "Shipping cover $3.00",
        "Gift wrap $5.00\n$3.00",
        "Gift wrap $5.00\n$3.00\n$0.00",
        "Gift wrap $3.00\n-$3.00\nPromo",
      ].map(
        (
          missed,
        ): [string, { text: string; claimed: Claim; result: string }] => [
          `refuses when both readings miss "${missed}"`,
          {
            text: page(`${missed}\nDiscount -$3.00`),
            claimed: order([real]),
            result: "claim_mismatch",
          },
        ],
      ),
      [
        "refuses a subtotal the page does not print",
        {
          text: MAIL.replace("Subtotal $51.40\n", ""),
          claimed: order([row]),
          result: "claim_mismatch",
        },
      ],
      [
        "refuses with a second subtotal",
        {
          text: page("Subtotal before discount $54.40\nDiscount -$3.00"),
          claimed: order([real]),
          result: "claim_mismatch",
        },
      ],
      [
        "refuses a deduction that is no discount",
        {
          text: MAIL,
          claimed: order([{ ...row, kind: "fee" }]),
          result: "claim_mismatch",
        },
      ],
      [
        "refuses points, which paid a part",
        {
          text: page("Points -$3.00"),
          claimed: order([charge("Points", -3, "discount")]),
          result: "claim_mismatch",
        },
      ],
      [
        "refuses a voucher, which paid a part",
        {
          text: page("Voucher -$3.00"),
          claimed: order([charge("Voucher", -3, "discount")]),
          result: "claim_mismatch",
        },
      ],
    ])("%s", async (_what, { text, claimed, read = claimed, result }) => {
      expect(await answer(claimed, read, text)).toEqual(result);
    });

    // Its items have their lower price, its subtotal the price before.
    const EARLY = page("Item discount -$14.60")
      .replace("$51.40", "$66.00")
      .replace("You saved $3.00", "");
    const cut = charge("Item discount", -14.6, "discount");
    const early = { subtotal: 66 };
    it.each<[string, Claim, string, string]>([
      [
        "with the discount",
        order([cut], early),
        EARLY,
        'The item prices already include "Item discount" (−14.60), and the subtotal of 66.00 is from before it. The items and the other charges make the total of 61.39. Send this claim again without that discount and without the subtotal, and change nothing else.',
      ],
      [
        "with the subtotal alone",
        order([], early),
        EARLY,
        "The item prices already include a discount (−14.60), and the subtotal of 66.00 is from before it. The items and the charges make the total of 61.39. Send this claim again without the subtotal, and change nothing else.",
      ],
      [
        "with a missed item that was free",
        order([], early),
        EARLY.replace("Subtotal", "Elm bowl $14.60\nSubtotal"),
        "not the subtotal of 66.00",
      ],
      // The advice alone books none of these: the reader still has to agree.
      ...(
        [
          ["two missed items", "Elm bowl $10.00\nFir spoon $4.60"],
          ["a missed item named like a saving", "Coupon book $14.60"],
          ["the same, after a dash", "Coupon book - $14.60"],
        ] as const
      ).map(([what, missed]): [string, Claim, string, string] => [
        `with ${what}`,
        order([cut], early),
        EARLY.replace("Subtotal", `${missed}\nSubtotal`),
        "Send this claim again without that discount and without the subtotal",
      ]),
      [
        "with a subtotal nothing explains",
        order([], { subtotal: 60 }),
        EARLY.replace("$66.00", "$60.00"),
        "not the subtotal of 60.00",
      ],
      [
        "with a discount that still comes off",
        order([cut], { ...early, total: 60 }),
        EARLY.replaceAll("61.39", "60.00"),
        "which is 13.21 less than the total",
      ],
    ])(
      "says what to leave out of a claim %s",
      async (_, claimed, text, says) => {
        const home = await household();
        const target = await bankPurchase(home, { amount: claimed.total });
        const { itemize } = await repairRun(home, target, {
          page: { text: LAYOUTS.row(text) },
          reading: claimAsExtraction(claimed),
        });
        expect(await itemize({ order: claimed })).toMatchObject({
          reason: "claim_mismatch",
          detail: expect.stringContaining(says),
        });
      },
    );

    it("then books it when the reader leaves out the same", async () => {
      expect(await answer(bare([]), bare([]), EARLY)).toEqual(books(null));
    });

    const part = (label: string, amount: number) =>
      charge(label, amount, "discount");
    const PARTS = "Item discount -$10.00\nMember discount -$4.60";
    const unclear = "unclear_evidence";
    it.each<[string, Claim, string?]>([
      ["the subtotal", order([], early)],
      ["the discount and the subtotal", order([cut], early)],
      ["a subtotal one cent off", order([], { subtotal: 66.01 })],
      ["both, one cent off", order([cut], { subtotal: 66.01 })],
      [
        "a discount one cent off",
        order([part("Item discount", -14.61)], { subtotal: 66.01 }),
      ],
      [
        "two discounts",
        order(
          [part("Item discount", -10), part("Member discount", -4.6)],
          early,
        ),
        EARLY.replace("Item discount -$14.60", PARTS),
      ],
      [
        "the sum of two discounts",
        order([], early),
        EARLY.replace("Item discount -$14.60", PARTS),
      ],
      ["one discount twice", order([cut, cut], early)],
      [
        "a deduction that is no saving",
        order([part("Voucher", -14.6)], early),
        EARLY.replace("Item discount", "Voucher"),
      ],
      [
        "an item both miss",
        order([], early),
        EARLY.replace("Subtotal", "Elm bowl $14.60\nSubtotal"),
      ],
      ...[
        "Elm bowl $10.00\nFir spoon $4.60",
        "Coupon book $14.60",
        "Coupon book - $14.60",
        "Oak tray $20.00",
        "Elm bowl $9.99\nFir spoon $9.99",
      ].map((missed): [string, Claim, string] => [
        `the discount and both miss "${missed}"`,
        order([cut], early),
        EARLY.replace("Subtotal", `${missed}\nSubtotal`),
      ]),
      [
        "a saving that is not taken off",
        order([], early),
        EARLY.replace("-$14.60", "$14.60"),
      ],
      ["another item price", order([cut], { ...early, subtotal: 65, oak: 19 })],
      [
        "a discount that comes off the order",
        order([cut], { total: 46.79 }),
        page("Item discount -$14.60").replace("You saved $3.00", ""),
      ],
    ])("still refuses when the reader gives %s", async (_, read, text) => {
      expect(await answer(bare([]), read, text ?? EARLY)).toBe(unclear);
    });

    it("refuses a claim that leaves out a discount that comes off the order", async () => {
      const read = order([cut], { total: 46.79 });
      const text = page("Item discount -$14.60", "46.79");
      const claimed = { ...read, subtotal: null, charges: [shipping] };
      expect(await answer(claimed, read, text)).toBe("claim_mismatch");
    });

    it.each<[string, Claim, Claim, string, unknown]>([
      [
        "included discount listed by claim",
        order([row]),
        order([]),
        MAIL,
        books("3.00 USD"),
      ],
      [
        "discount that still comes off",
        order([real], less),
        order([real], less),
        page("Discount -$3.00", "58.39"),
        books(null, "Discount"),
      ],
      [
        "early subtotal refused when reader keeps discount",
        bare([]),
        order([cut], early),
        EARLY,
        unclear,
      ],
    ])(
      "keeps the same discount outcome when each cell is on its own line: %s",
      async (_what, claimed, read, text, expected) => {
        expect(
          await answer(claimed, read, text, claimed.total, "cell"),
        ).toEqual(expected);
      },
    );

    it.each(["row", "cell"] as const)(
      "asks the reader once, and undoes the booking exactly (%s layout)",
      async (layout) => {
        const home = await household();
        const target = await bankPurchase(home, { amount: 61.39 });
        const before = await stateOf(target.id);
        const { itemize, reads } = await repairRun(home, target, {
          page: { text: LAYOUTS[layout](MAIL) },
          reading: claimAsExtraction(order([row])),
        });
        const receipt = applied(await itemize({ order: order([row]) }));
        expect(reads).toHaveLength(1);
        await undo(target.id, receipt.receiptRef);
        expect(await stateOf(target.id)).toEqual(before);
      },
    );

    it("refuses when the bank charged the total less the discount", async () => {
      expect(await answer(order([row]), order([row]), MAIL, 58.39)).toBe(
        "unclear_evidence",
      );
    });
  });

  it("refuses a Run bound to another store account", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { run: active, itemize } = await repairRun(home, target);
    const [elsewhere] = await q()
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(ne(vendorAccount.vendorId, home.vendor.id));
    await q()
      .update(run)
      .set({ vendorAccountId: elsewhere!.id })
      .where(eq(run.id, active.id));
    expect(await refusal(() => itemize())).toBe("account_conflict");
  });

  it("refuses the wrong member, dispatch, page, purchase and mode", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const sibling = await bankPurchase(home, { date: "2026-05-20" });
    const { itemize } = await repairRun(home, target);
    const before = await evidence();
    await expect(
      itemize(
        {},
        { actor: { ...ctx.actor, userId: userId.parse("someone-else") } },
      ),
    ).rejects.toThrow("no longer active");
    await expect(
      itemize({}, { generation: crypto.randomUUID() }),
    ).rejects.toThrow("no longer active");
    await expect(
      itemize({ pageRef: await browserPageReference(crypto.randomUUID()) }),
    ).rejects.toThrow("no completed page");
    await expect(
      itemize({
        purchaseShortcode: parseShortcodeFor("purchase", sibling.shortcode),
      }),
    ).rejects.toThrow("own target");
    const inspecting = await repairRun(home, target, { mode: "investigate" });
    await expect(inspecting.itemize()).rejects.toThrow("only investigate");
    expect(await evidence()).toEqual(before);
  });

  it("stops new writes at the switch while replay and undo keep working", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    await setRepairWritesSwitch(ctx.db, { enabled: false });
    expect(await refusal(() => itemize())).toBe("stopped");
    await setRepairWritesSwitch(ctx.db, { enabled: true });
    const receipt = applied(await itemize());
    await setRepairWritesSwitch(ctx.db, { enabled: false });
    expect(await itemize()).toMatchObject({ replayed: true });
    await undo(target.id, receipt.receiptRef);
    expect(await refusal(() => itemize({ requestKey: "second" }))).toBe(
      "stopped",
    );
  });

  it("obeys a stop stored before the switch covered every repair write", async () => {
    const home = await household();
    const target = await bankPurchase(home, { orderId: ORDER });
    const { itemize, savePage } = await repairRun(home, target);
    // The row `run.set_itemization` writes, spelled out: a member may store it
    // before this rename ships, so neither the id nor the shape may change.
    await q()
      .insert(appSettings)
      .values({
        id: "21cfde4f-c435-4b3e-b167-8caccfa22683",
        metadata: { enabled: false },
      });
    const before = await stateOf();
    expect(await refusal(() => itemize())).toBe("stopped");
    expect(await savePage()).toMatchObject({
      status: "refused",
      reason: "stopped",
    });
    expect(await stateOf()).toEqual(before);
    // Turning the new switch on lifts that same stop.
    await setRepairWritesSwitch(ctx.db, { enabled: true });
    applied(await itemize());
  });

  it("leaves nothing behind when it fails after settlement", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const before = await evidence();
    await expect(
      itemize(
        {},
        {},
        {
          settle: async (...args) => {
            const [outcome] = await settleOrderEvidence(...args);
            expect(outcome?.result?.kind).toBe("enriched_bank_purchase");
            throw new Error("synthetic failure");
          },
        },
      ),
    ).rejects.toThrow("synthetic failure");
    expect(await evidence()).toEqual(before);
    applied(await itemize());
  });

  it("rolls back when booking the order would touch another purchase", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const sibling = await bankPurchase(home, { date: "2026-05-20" });
    const { itemize } = await repairRun(home, target);
    expect(
      await refusal(() =>
        itemize(
          {},
          {},
          {
            settle: async (tx, ...rest) => {
              await repositoryQueries(tx)
                .update(expense)
                .set({ notes: "Synthetic side effect" })
                .where(eq(expense.purchaseId, sibling.id));
              return settleOrderEvidence(tx, ...rest);
            },
          },
        ),
      ),
    ).toBe("wrong_target");
  });

  it("files the evidence under the Run and its receipt under the page read", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { run: active, itemize } = await repairRun(home, target);
    applied(await itemize());
    const [command] = await q().select().from(browserAgentCommand);
    const [entry] = await withTransactionDatabase(ctx.db, (tx) =>
      readItemizations(tx, target.id),
    );
    expect(entry?.receipt).toMatchObject({
      runId: active.id,
      commandId: command!.id,
      pageRef: await browserPageReference(command!.id),
      generation: command!.generation,
      claimModel: "synthetic-pi",
      readerModel: "synthetic-reader",
      readingDigest: digestValue(readingOf().order),
    });
    expect(
      await q()
        .select({ runId: sourceOrderObservation.runId })
        .from(sourceOrderObservation),
    ).toEqual([{ runId: active.id }]);
  });

  it("refuses to undo once an item was edited", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const receipt = applied(await itemize());
    const [line] = await lines(target.id);
    await updateExpense(
      ctx.db,
      line!.shortcode,
      { name: "Synthetic oak tray" },
      ctx.actor,
    );
    const edited = await evidence();
    await expect(undo(target.id, receipt.receiptRef)).rejects.toThrow(
      "changed after the itemization",
    );
    expect(await evidence()).toEqual(edited);
  });
});
