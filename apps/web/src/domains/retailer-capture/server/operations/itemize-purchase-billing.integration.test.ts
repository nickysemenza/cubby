import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { systemActor } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type EntityId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { billingLookup } from "@cubby/schemas/testing/capture";
import { and, asc, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createPendingImageRecord } from "~/domains/image/server/repo/image";
import { readRecordHops } from "~/domains/observability/server/repo/record-trace-hops";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { runWithExecutionCtx } from "~/server/cf-env";
import {
  browserAgentCommand,
  browserMediaReservation,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  expense,
  financialTransactionAllocation,
  image,
  purchase,
  run,
  runOperation,
  vendorAccount,
} from "~/server/db/schema";

import {
  findRepairWrites,
  readRunRepairWrites,
  readUndoableWrites,
} from "../repo/repair-writes";
import { reportBrowserCommandResult } from "./browser-command-lifecycle";
import { startPurchaseRepairRun } from "./browser-repair";
import {
  BROWSER_INSTANCE_HEADER,
  createCaptureHandlers,
  PINNED_CHROME_EXTENSION_ORIGIN,
} from "./capture-endpoint";
import { captureDepsForDatabase } from "./capture-routes";
import { fillFromBilling } from "./fill-from-billing";
import {
  DAY,
  HOST,
  type Household,
  itemizePurchaseFixture,
  ORDER,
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
    undoWrite,
  } = itemizePurchaseFixture(ctx);

  describe("filling from a billing history", () => {
    const HEADER = [
      "Date",
      "Description",
      "Amount",
      "Status",
      "Payment Method",
      "Credits Used",
    ];
    /** A store's billing page as it prints one: a dozen months of one plan. */
    const PRINTED = [
      "Date",
      "Description",
      "Charge Amount",
      "Status",
      "Payment Method",
      "Reason",
      "Credits Used",
      "Invoice Details",
    ];
    const MONTHS = [
      ...["Jun", "May", "Apr", "Mar", "Feb", "Jan"].map((m) => `${m} 3, 2026`),
      ...["Dec", "Nov", "Oct", "Sep", "Aug", "Jul"].map((m) => `${m} 3, 2025`),
    ].map((date) => [
      date,
      "Kiln AI Pro Plan",
      "$20.00 USD",
      "Paid",
      "AMEX 4242 (4/2030)",
      "Subscription",
      "$0 USD",
      "Download Invoice",
    ]);
    const billed = (over: Record<number, string> = {}) =>
      [
        "February 3, 2026",
        "Kiln Watch Plan",
        "$20.00",
        "Paid",
        "Visa 4242 (4/2030)",
        "$0.00",
      ].map((cell, index) => over[index] ?? cell);
    const history = (...rows: string[][]) => ({
      kind: "page" as const,
      title: "Billing",
      text: "Billing",
      headings: [],
      tables: [{ rows: [HEADER, ...rows] }],
    });
    const filled = (result: Awaited<ReturnType<typeof fillFromBilling>>) => {
      if (result.status !== "applied") throw new Error(JSON.stringify(result));
      return result;
    };
    /** What the Purchase page offers a member to undo. */
    const offered = async (
      { party }: Pick<Household, "party">,
      { shortcode }: { shortcode: string },
    ) =>
      (
        await readUndoableWrites(
          ctx.db,
          party.id,
          parseShortcodeFor("purchase", shortcode),
        )
      ).map(({ kind, receiptRef }) => [kind, receiptRef]);
    const lineOf = async (purchaseId: PurchaseId) => {
      const [line, ...more] = await q()
        .select({
          name: expense.name,
          lineBasis: expense.lineBasis,
          productId: expense.productId,
          cost: expense.cost,
          date: expense.date,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)));
      expect(more).toEqual([]);
      return line!;
    };
    /** Another month of a plan, at the store account, with its Product. */
    const filledMonth = async (
      home: Household,
      name: string,
      productName = "Synthetic plan",
      date = "2026-01-03",
      known?: { id: EntityId<"product">; shortcode: string },
    ) => {
      const plan =
        known ?? (await insert(ctx.db, "product", { name: productName }));
      const month = await bankPurchase(home, { date });
      await q()
        .update(expense)
        .set({ name, lineBasis: "item_line", productId: plan.id })
        .where(eq(expense.purchaseId, month.id));
      const [account] = await q()
        .select({ id: vendorAccount.id })
        .from(vendorAccount)
        .where(eq(vendorAccount.vendorId, home.vendor.id));
      await q()
        .update(purchase)
        .set({ vendorAccountId: account!.id, purchaserOverrideId: null })
        .where(eq(purchase.id, month.id));
      return plan;
    };

    /** Capture reports the Run's page, with one uploaded picture. */
    const arrive = async (
      home: Household,
      repair: Awaited<ReturnType<typeof repairRun>>,
      page: Partial<BrowserCommandObservation>,
    ) => {
      const url = `https://${HOST}/billing`;
      await q()
        .update(run)
        .set({
          input: sql`${run.input} || ${JSON.stringify({ initialUrl: url })}::jsonb`,
        })
        .where(eq(run.id, repair.run.id));
      const [command] = await q()
        .select()
        .from(browserAgentCommand)
        .where(eq(browserAgentCommand.runId, repair.run.id));
      const claimToken = crypto.randomUUID();
      await q()
        .update(browserAgentCommand)
        .set({
          url,
          status: "claimed",
          claimToken,
          claimedByGrantId: command!.targetGrantId,
          claimExpiresAt: new Date(Date.now() + 60_000),
          observation: null,
        })
        .where(eq(browserAgentCommand.id, command!.id));
      const picture = await createPendingImageRecord(ctx.db, {
        key: crypto.randomUUID(),
        filename: "photo.png",
        size: 67,
        contentType: "image/png",
      });
      await q().insert(browserMediaReservation).values({
        imageId: picture.id,
        grantId: command!.targetGrantId!,
        userId: ctx.actor.userId,
        ledgerPartyId: home.party.id,
        contentType: "image/png",
        byteLength: 67,
      });
      await reportBrowserCommandResult(
        ctx.db,
        {
          grantId: command!.targetGrantId!,
          member: { userId: ctx.actor.userId, ledgerPartyId: home.party.id },
          memberName: home.party.name,
          deviceLabel: "Chrome",
        },
        command!.id,
        {
          outcome: "completed",
          claimToken,
          observation: {
            ...command!.observation!,
            ...page,
            url,
            finalUrl: url,
            images: [
              {
                ref: "i1",
                src: `${url}.png`,
                alt: "",
                width: 24,
                height: 24,
                stagedMediaKey: parseShortcodeFor("image", picture.shortcode),
              },
            ],
          },
        },
      );
      const [stored] = await q()
        .select()
        .from(browserAgentCommand)
        .where(eq(browserAgentCommand.id, command!.id));
      const pictures = await q().$count(image, eq(image.id, picture.id));
      return { stored, pictures };
    };

    it("names the charge, links the plan's Product, replays, and undoes both", async () => {
      const home = await household();
      const plan = await filledMonth(home, "Kiln Watch Plan (monthly)");
      const target = await bankPurchase(home);
      const { run: active, fill } = await repairRun(home, target, {
        page: history(billed()),
      });
      const before = await stateOf(target.id);
      const line = await lineOf(target.id);
      expect(await offered(home, target)).toEqual([]);

      const receipt = filled(await fill());
      expect(await offered(home, target)).toEqual([
        ["fill_from_billing", receipt.receiptRef],
      ]);
      const roommate = await insert(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Synthetic roommate",
      });
      expect(await offered({ party: roommate }, target)).toEqual([]);
      expect(receipt).toMatchObject({
        name: "Kiln Watch Plan",
        productShortcode: plan.shortcode,
        replayed: false,
      });
      expect(await lineOf(target.id)).toEqual({
        ...line,
        name: "Kiln Watch Plan",
        lineBasis: "item_line",
        productId: plan.id,
      });
      expect(await fill()).toEqual({ ...receipt, replayed: true });
      expect(await fill("again")).toMatchObject({ reason: "not_one_charge" });
      expect(await readRunRepairWrites(ctx.db, active.id)).toMatchObject([
        { kind: "fill_from_billing", itemCount: 1, undone: false },
      ]);

      const back = () => undoWrite(home, target.id, receipt.receiptRef);
      expect(await back()).toEqual({ replayed: false });
      expect(await offered(home, target)).toEqual([]);
      expect(await stateOf(target.id)).toEqual(before);
      expect(await lineOf(target.id)).toEqual(line);
      expect(await back()).toEqual({ replayed: true });
      expect(await fill()).toEqual({
        ...receipt,
        replayed: true,
        undone: true,
      });
      // The member unlinked the Product. A new request names the charge only.
      expect(await fill("anew")).toMatchObject({
        status: "applied",
        productShortcode: null,
      });
    });

    it("fills a plan's month from the page as a store prints it, between months with a Product", async () => {
      const home = await household();
      const PLAN = "Kiln AI Pro Plan";
      await filledMonth(home, "Kiln Home Plan (monthly monitoring)", "Old");
      const plan = await filledMonth(
        home,
        `${PLAN} (monthly monitoring)`,
        "Plan",
        "2026-03-03",
      );
      await filledMonth(
        home,
        `${PLAN} (monthly monitoring)`,
        "Plan",
        "2026-04-03",
        plan,
      );
      const target = await bankPurchase(home);
      expect(target.vendorAccountId).toBeNull();
      await q()
        .update(expense)
        .set({ name: "Kiln Ai Pro Plan" })
        .where(eq(expense.purchaseId, target.id));
      const before = [await stateOf(target.id), await lineOf(target.id)];
      const repair = await repairRun(home, target);
      const { stored, pictures } = await arrive(home, repair, {
        kind: "page",
        title: "Billing",
        text: "Credits apply before tax. Download invoice. Bought your subscription in another store? Manage it there.",
        tables: [{ rows: [PRINTED, ...MONTHS] }],
      });
      expect(stored!.observation!.tables).toEqual([
        { rows: [PRINTED, ...MONTHS] },
      ]);
      expect(stored!.observation!.images).toHaveLength(1);
      expect(pictures).toBe(1);

      const receipt = filled(await repair.fill());
      expect(receipt).toMatchObject({
        name: PLAN,
        productShortcode: plan.shortcode,
      });
      expect(await lineOf(target.id)).toMatchObject({
        name: PLAN,
        lineBasis: "item_line",
        productId: plan.id,
      });
      await undoWrite(home, target.id, receipt.receiptRef);
      expect([await stateOf(target.id), await lineOf(target.id)]).toEqual(
        before,
      );
    });

    it("starts on no charge without a purchaser and a store account", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { fill } = await repairRun(home, target, {
        page: history(billed()),
      });
      await q()
        .update(purchase)
        .set({ purchaserOverrideId: null })
        .where(eq(purchase.id, target.id));
      await expect(fill()).rejects.toThrow("no longer");
      await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
      await expect(
        startPurchaseRepairRun(
          ctx.db,
          { userId: ctx.actor.userId, name: home.party.name, email: null },
          {
            ...home.party,
            shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
          },
          {
            mode: "repair",
            purchaseShortcode: parseShortcodeFor("purchase", target.shortcode),
          },
        ),
      ).rejects.toThrow("set who bought it");
    });

    it.each([
      ["another plan", ["Kiln Alarm Plan"]],
      ["two Products", ["Kiln Watch Plan", "Kiln Watch Plan (monthly)"]],
    ])("links no Product by %s", async (_, names) => {
      const home = await household();
      for (const name of names) await filledMonth(home, name, name);
      const target = await bankPurchase(home);
      const { fill } = await repairRun(home, target, {
        page: history(billed()),
      });
      expect(filled(await fill()).productShortcode).toBeNull();
      expect((await lineOf(target.id)).productId).toBeNull();
    });

    it("refuses undo once the line was changed", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { fill } = await repairRun(home, target, {
        page: history(billed()),
      });
      const receipt = filled(await fill());
      await updateExpense(
        ctx.db,
        receipt.expenseShortcode,
        { name: "Kiln plan" },
        ctx.actor,
      );
      await expect(
        undoWrite(home, target.id, receipt.receiptRef),
      ).rejects.toThrow("changed after");
      expect((await lineOf(target.id)).name).toBe("Kiln plan");
    });

    type Setup = {
      home: Household;
      target: Awaited<ReturnType<typeof bankPurchase>>;
    };
    it.each<
      [
        string,
        string,
        Parameters<typeof repairRun>[2],
        ((setup: Setup) => Promise<unknown>)?,
      ]
    >([
      [
        "another day",
        "row_unclear",
        { page: history(billed({ 0: "May 1, 2026" })) },
      ],
      [
        "a card the account does not have",
        "account_conflict",
        { page: history(billed({ 4: "Visa 1111 (4/2030)" })) },
      ],
      [
        "another store's page",
        "wrong_store",
        { page: history(billed()), host: "other.example" },
      ],
      ["an order page", "page_unusable", {}],
      [
        "a second purchase of that day and amount",
        "row_unclear",
        { page: history(billed()) },
        ({ home }) => bankPurchase(home),
      ],
      [
        "an order number",
        "not_one_charge",
        { page: history(billed()) },
        ({ target }) =>
          q()
            .update(purchase)
            .set({ orderId: ORDER })
            .where(eq(purchase.id, target.id)),
      ],
      [
        "a second line",
        "not_one_charge",
        { page: history(billed()) },
        ({ target }) =>
          createPurchaseEventRecords(
            ctx.db,
            "expense",
            [
              {
                purchaseId: target.id,
                name: "Synthetic fee",
                cost: 0n,
                date: DAY,
                lineBasis: "allocation",
                lineKind: "principal",
                costType: "materials",
                trade: "other",
              },
            ],
            systemActor(),
          ),
      ],
      [
        "a foreign currency",
        "not_one_charge",
        { page: history(billed()) },
        ({ target }) =>
          q()
            .update(purchase)
            .set({ sourceCurrency: "CAD" })
            .where(eq(purchase.id, target.id)),
      ],
      [
        "a payment of only a part",
        "not_one_charge",
        { page: history(billed()) },
        ({ target }) =>
          q()
            .update(financialTransactionAllocation)
            .set({ amountMinor: 1500n })
            .where(eq(financialTransactionAllocation.purchaseId, target.id)),
      ],
      [
        "the household's stop",
        "stopped",
        { page: history(billed()) },
        () => setRepairWritesSwitch(ctx.db, { enabled: false }),
      ],
    ])("changes nothing with %s", async (_, reason, options, change) => {
      const home = await household();
      const target = await bankPurchase(home);
      const { fill } = await repairRun(home, target, options);
      await change?.({ home, target });
      const before = await stateOf();
      expect(await fill()).toMatchObject({ status: "refused", reason });
      expect(await stateOf()).toEqual(before);
    });

    describe("from Capture", () => {
      const { url } = billingLookup;
      const page = [{ rows: [PRINTED, ...MONTHS] }];
      const instance = crypto.randomUUID();
      const noAccounts = () =>
        q().update(vendorAccount).set({ deletedAt: new Date() });
      /** What Capture asks as this member, of the routes it uses. */
      const capture = () => {
        const { context, quickAction } = createCaptureHandlers(
          captureDepsForDatabase(
            ctx.db,
            {
              extractOrder: () => {
                throw new Error("Capture asked a model");
              },
            },
            { authenticateSession: async () => ctx.actor },
          ),
        );
        const post = async (handler: typeof context, body: object) => {
          const response = await handler.POST({
            params: {},
            request: new Request("https://cubby.example.test/api/capture", {
              method: "POST",
              headers: {
                [BROWSER_INSTANCE_HEADER]: instance,
                origin: PINNED_CHROME_EXTENSION_ORIGIN,
                "content-type": "application/json",
              },
              body: JSON.stringify(body),
            }),
          });
          return { status: response.status, body: await response.json() };
        };
        return {
          look: async (more: object = {}) =>
            (await post(context, { ...billingLookup, ...more })).body,
          press: (tables: object[] = page, more: object = {}) =>
            post(quickAction, {
              action: "fill_charges",
              url,
              tables,
              ...more,
            }),
        };
      };
      const receiptOf = async (purchaseId: PurchaseId) => {
        const [write] = await findRepairWrites(ctx.db, { purchaseId });
        return write!.receipt.receiptRef;
      };

      it("fills every charge that fits with one press, without a store account, and undoes each", async () => {
        const home = await household();
        await noAccounts();
        const { look, press } = capture();
        expect(await look()).toMatchObject({ similar: "pending" });
        expect((await look()).charges).toBeUndefined();

        const february = await bankPurchase(home);
        const march = await bankPurchase(home, { date: "2026-03-03" });
        const april = await bankPurchase(home, { date: "2026-04-03" });
        const old = await bankPurchase(home, { date: "2024-02-03" });
        const roommate = await insert(ctx.db, "ledgerParty", {
          kind: "member",
          name: "Synthetic roommate",
        });
        const theirs = await bankPurchase(
          { ...home, party: roommate },
          { date: "2026-01-03" },
        );
        const nobodys = await bankPurchase(home, { date: "2026-05-03" });
        await q()
          .update(purchase)
          .set({ purchaserOverrideId: null })
          .where(eq(purchase.id, nobodys.id));
        const all = [february, march, april, old, theirs, nobodys];
        const states = () => Promise.all(all.map(({ id }) => stateOf(id)));
        const before = await states();
        expect((await look()).charges).toEqual({
          title: "4 charges here need details",
          detail:
            "Open this store’s billing history to fill them in, and keep Capture open until it is done.",
          button: "Fill in from this page",
        });
        for (const record of [{ orderId: "SYN-1001" }, { snippet: "A pot" }])
          expect((await look(record)).charges).toBeUndefined();

        const tables = [
          {
            rows: [
              PRINTED,
              ...MONTHS.map((row) =>
                row[0] === "Apr 3, 2026"
                  ? row.map((cell) => (cell === "Paid" ? "Refunded" : cell))
                  : row,
              ),
            ],
          },
        ];
        const pressed = await press(tables);
        expect(pressed).toMatchObject({
          status: 200,
          body: {
            summary:
              "Filled in 2 charges. Not filled in: Apr 3, 2026, $20.00. The row's status is not Paid. Not on this page: Feb 2024. If the history has more pages, go to the next one and press the button again.",
            entityUrl: `/${home.vendor.shortcode}`,
          },
        });
        for (const { id } of [february, march])
          expect(await lineOf(id)).toMatchObject({
            name: "Kiln AI Pro Plan",
            lineBasis: "item_line",
          });
        expect((await states()).slice(2)).toEqual(before.slice(2));
        // Cubby filled them in Runs of its own, which its changes name.
        const filled = await q()
          .select({ runId: auditLog.runId })
          .from(auditLog)
          .where(eq(auditLog.writeSource, "capture"));
        expect(filled.length).toBeGreaterThan(0);
        expect(filled.every(({ runId }) => runId !== null)).toBe(true);
        // Nothing Pi did, so the line's trace never names it.
        const [line] = await q()
          .select({ id: expense.id, shortcode: expense.shortcode })
          .from(expense)
          .where(eq(expense.purchaseId, february.id));
        const filledTrace = await readRecordHops(
          ctx.db,
          { entity: "expense", ...line! },
          home.party.id,
        );
        expect(filledTrace.hops.map((hop) => hop.label)).toContain(
          "Billing history fill",
        );
        expect(JSON.stringify(filledTrace.hops)).not.toMatch(/\bPi\b/);
        const runs = await q()
          .select({
            status: run.status,
            endedAt: run.endedAt,
            page: browserAgentCommand.observation,
          })
          .from(run)
          .innerJoin(browserAgentCommand, eq(browserAgentCommand.runId, run.id))
          .orderBy(asc(run.createdAt), asc(run.id));
        expect(runs.map(({ status }) => status)).toEqual([
          "completed",
          "completed",
        ]);
        expect(runs.every(({ endedAt }) => endedAt !== null)).toBe(true);
        expect(runs.map((one) => one.page!.tables[0]!.rows.length)).toEqual([
          13, 13,
        ]);
        expect(await q().$count(runOperation)).toBe(0);

        expect((await look()).charges).toEqual({
          title: "2 charges here need details",
          detail:
            "Cubby filled in 2 here in the last day. Apr 3, 2026, $20.00; Feb 3, 2024, $20.00. Open this store’s billing history to fill them in, and keep Capture open until it is done.",
          button: "Fill in from this page",
        });
        expect(await press(tables)).toMatchObject({
          status: 409,
          body: {
            message:
              "Not filled in: Apr 3, 2026, $20.00. The row's status is not Paid. Not on this page: Feb 2024. If the history has more pages, go to the next one and press the button again.",
          },
        });

        // A page of the history with none of them.
        expect(await press([{ rows: [PRINTED, MONTHS[11]!] }])).toMatchObject({
          status: 409,
          body: {
            message:
              "Not on this page: Apr 2026, Feb 2024. If the history has more pages, go to the next one and press the button again.",
          },
        });

        for (const { id } of [february, march])
          await undoWrite(home, id, await receiptOf(id));
        expect(await states()).toEqual(before);
        expect((await look()).charges).toMatchObject({
          title: "2 charges here need details",
        });
      });

      describe("over several pages", () => {
        const pages = [MONTHS.slice(0, 5), MONTHS.slice(5), []].map((rows) => ({
          rows: [PRINTED, ...rows],
        }));

        it("goes on while charges are missing, and answers for all pages", async () => {
          const home = await household();
          const { press } = capture();
          const march = await bankPurchase(home, { date: "2026-03-03" });
          // The last row of the first page.
          const february = await bankPurchase(home);
          const december = await bankPurchase(home, { date: "2025-12-03" });
          await bankPurchase(home, { date: "2024-02-03" });

          const first = await press(pages.slice(0, 1), { hasNext: true });
          expect(first.body).toEqual({
            ok: true,
            summary:
              "Filled in 1 charge. Not filled in: Feb 3, 2026, $20.00. The next page could have another row of that day and amount. Cubby has not read the next page. Once it shows, press the button again.",
            entityUrl: `/${march.shortcode}`,
            next: { page: 2, filled: [march.shortcode] },
          });
          const second = await press(pages.slice(0, 2), {
            hasNext: true,
            after: first.body.next,
          });
          expect(second.body.next).toEqual({
            page: 3,
            filled: expect.arrayContaining([
              march.shortcode,
              february.shortcode,
              december.shortcode,
            ]),
          });
          for (const { id } of [march, february, december])
            expect((await lineOf(id)).name).toBe("Kiln AI Pro Plan");
          const last = await press(pages, { after: second.body.next });
          expect(last.body).toEqual({
            ok: true,
            summary:
              "Filled in 3 charges. Cubby read 3 pages, and this page is now on the last of them. Not on these pages: Feb 2024.",
            entityUrl: `/${home.vendor.shortcode}`,
          });
          expect(await q().$count(run)).toBe(3);
        });

        it("says why it could not read on, and what it filled in until then", async () => {
          const home = await household();
          const { press } = capture();
          const march = await bankPurchase(home, { date: "2026-03-03" });
          const missing = await bankPurchase(home, { date: "2025-12-03" });
          const more = { hasNext: true, stopped: "no_rows" };
          const first = await press(pages.slice(0, 1), { hasNext: true });
          const { next } = first.body;
          const slow =
            "The next page took too long to load. Once it shows, press the button again.";
          const ended = await press(pages.slice(0, 1), {
            ...more,
            after: next,
          });
          expect(ended.body).toEqual({
            ok: true,
            summary: `Filled in 1 charge. ${slow}`,
            entityUrl: `/${march.shortcode}`,
          });
          // Without a purchase to open, the popup shows it as a problem.
          const nothing = await press(pages.slice(0, 1), {
            ...more,
            after: { page: 3, filled: [] },
          });
          expect(nothing.body).toEqual({
            ok: true,
            summary: `Cubby read 2 pages. ${slow}`,
          });

          // The page that was slow, read by a press of its own.
          const second = await press([pages[1]!]);
          expect(second.body).toMatchObject({
            entityUrl: `/${missing.shortcode}`,
          });
        });

        it("leaves a charge that the next page contradicts", async () => {
          const home = await household();
          const target = await bankPurchase(home);
          const { press } = capture();
          const first = await press(pages.slice(0, 1), { hasNext: true });
          expect(first.body).toMatchObject({ next: { page: 2, filled: [] } });
          expect(first.body).not.toHaveProperty("entityUrl");
          const other = MONTHS[4]!.map((cell) =>
            cell === "Kiln AI Pro Plan" ? "Kiln AI Team Plan" : cell,
          );
          const before = await stateOf(target.id);
          const second = await press(
            [pages[0]!, { rows: [PRINTED, other, ...MONTHS.slice(5)] }],
            { hasNext: true, after: first.body.next },
          );
          expect(second.body.summary).toContain(
            "Several rows have this date and amount and do not say the same.",
          );
          expect(second.body).not.toHaveProperty("next");
          expect(await stateOf(target.id)).toEqual(before);
          expect(await q().$count(run)).toBe(0);
        });

        it("ends after eight pages and counts only charges it filled in", async () => {
          const home = await household();
          const missing = await bankPurchase(home, { date: "2024-02-03" });
          const { press } = capture();
          // Filled in by an earlier press, which this one does not count.
          await bankPurchase(home);
          await press();
          const at = (page: number) =>
            press(page === 8 ? pages : pages.slice(0, 1), {
              hasNext: true,
              after: { page, filled: [missing.shortcode] },
            });
          expect((await at(7)).body.next).toEqual({ page: 8, filled: [] });
          const last = await at(8);
          expect(last.body).toEqual({
            ok: true,
            summary:
              "Cubby read 8 pages, and this page is now on the last of them. Not on these pages: Feb 2024. If the history has more pages, go to the next one and press the button again.",
          });
        });
      });

      it("leaves a charge alone once its fill was undone", async () => {
        const home = await household();
        const { look, press } = capture();
        const february = await bankPurchase(home);
        await bankPurchase(home, { date: "2026-03-03" });
        await press();
        await undoWrite(home, february.id, await receiptOf(february.id));
        const before = await stateOf(february.id);
        const undid =
          "Not filled in: Feb 3, 2026, $20.00. You undid this before. Name it in Cubby if you want details.";

        // Alone it is no reason to offer the button or to turn a page.
        expect((await look()).charges).toEqual({
          title: "Your charges here have details",
          detail: "Cubby filled in 1 here in the last day. No other needs any.",
        });
        expect(await press(undefined, { hasNext: true })).toMatchObject({
          status: 409,
          body: { message: undid },
        });

        const without = [{ rows: [PRINTED, MONTHS[11]!] }];
        expect(await press(without, { hasNext: true })).toMatchObject({
          status: 409,
          body: { message: expect.stringMatching(/^No charge of yours here/u) },
        });

        // Another one of that day and amount is filled in as before.
        const twin = await bankPurchase(home);
        expect((await look()).charges).toMatchObject({
          title: "1 charge here needs details",
        });
        const rows = [PRINTED, MONTHS[4]!, MONTHS[4]!, MONTHS[5]!];
        expect((await press([{ rows }], { hasNext: true })).body).toEqual({
          ok: true,
          summary: `Filled in 1 charge. ${undid}`,
          entityUrl: `/${twin.shortcode}`,
        });
        expect(await stateOf(february.id)).toEqual(before);

        // Named by hand it stays as it is, without a word.
        const [line] = await q()
          .select({ shortcode: expense.shortcode })
          .from(expense)
          .where(eq(expense.purchaseId, february.id));
        await updateExpense(
          ctx.db,
          parseShortcodeFor("expense", line!.shortcode),
          { name: "Kiln plan" },
          ctx.actor,
        );
        expect(await press()).toMatchObject({
          status: 409,
          body: { message: expect.stringMatching(/^No charge of yours here/u) },
        });
        expect((await lineOf(february.id)).name).toBe("Kiln plan");
      });

      it("offers the button where an amount recurs, also after a new price", async () => {
        const home = await household();
        const { look, press } = capture();
        const march = await bankPurchase(home, { date: "2026-03-03" });
        expect((await look()).charges).toBeUndefined();
        await bankPurchase(home, { date: "2026-03-20" });
        expect((await look()).charges).toBeUndefined();
        const february = await bankPurchase(home);
        await bankPurchase(home, { date: "2026-04-03", amount: 25 });
        expect((await look()).charges).toHaveProperty("button");
        // Those with details count too.
        await press();
        expect((await lineOf(march.id)).lineBasis).toBe("item_line");
        expect((await lineOf(february.id)).lineBasis).toBe("item_line");
        expect((await look()).charges).toMatchObject({
          title: "2 charges here need details",
          button: "Fill in from this page",
        });
      });

      it("finishes when the popup is closed, and says so when it opens again", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const { look, press } = capture();
        const kept: Promise<unknown>[] = [];
        void runWithExecutionCtx(
          { waitUntil: (work) => void kept.push(work) },
          () => press(),
        );
        await vi.waitFor(() => expect(kept).toHaveLength(1));
        await kept[0];
        expect((await lineOf(target.id)).name).toBe("Kiln AI Pro Plan");
        expect((await look()).charges).toEqual({
          title: "Your charges here have details",
          detail: "Cubby filled in 1 here in the last day. No other needs any.",
        });
      });

      it.each([
        [
          "at a store where only another member has an account",
          async (home: Household) => {
            await noAccounts();
            const roommate = await insert(ctx.db, "ledgerParty", {
              kind: "member",
              name: "Synthetic roommate",
            });
            await insert(ctx.db, "vendorAccount", {
              ledgerPartyId: roommate.id,
              vendorId: home.vendor.id,
            });
          },
          page,
          "Not filled in: Feb 3, 2026, $20.00. The purchase is not on the member's one account at this store.",
        ],
        [
          "of another member",
          async () => {
            const roommate = await insert(ctx.db, "ledgerParty", {
              kind: "member",
              name: "Synthetic roommate",
            });
            await q()
              .update(purchase)
              .set({ purchaserOverrideId: roommate.id });
          },
          page,
          "No charge of yours here needs details. If a charge has no purchaser, set who bought it in Cubby first.",
        ],
        [
          "from a page without a list of charges",
          async () => {},
          [{ rows: [["Plan", "Price"]] }],
          "This page has no list of charges Cubby can read. Open the store’s billing history, then try again.",
        ],
      ])("fills no charge %s", async (_, change, tables, message) => {
        const home = await household();
        const target = await bankPurchase(home);
        await change(home);
        const before = await stateOf(target.id);
        expect(await capture().press(tables)).toMatchObject({
          status: 409,
          body: { message },
        });
        expect(await stateOf(target.id)).toEqual(before);
        expect(await q().$count(run)).toBe(0);
      });
    });
  });
});
