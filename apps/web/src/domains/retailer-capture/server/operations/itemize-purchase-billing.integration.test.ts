import {
  browserPageReference,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { systemActor } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type EntityId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import type { BillingRow } from "@cubby/schemas/repair-writes";
import { billingLookup } from "@cubby/schemas/testing/capture";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vite-plus/test";

import { updateExpense } from "~/domains/expense/server/repo/crud";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createPendingImageRecord } from "~/domains/image/server/repo/image";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import { runWithExecutionCtx } from "~/server/cf-env";
import {
  browserAgentCommand,
  browserMediaReservation,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransaction,
  financialTransactionAllocation,
  image,
  purchase,
  run,
  vendorAccount,
} from "~/server/db/schema";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";

import { openCharges } from "../repo/open-charges";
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
} from "./capture-endpoint";
import { captureDepsForDatabase } from "./capture-routes";
import { fillFromBilling, type BillingReader } from "./fill-from-billing";
import { DAY, HOST, type Household, ORDER } from "./itemize-purchase.fixtures";
import { savedPageFixture } from "./saved-page.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("itemizing a repair Run's purchase from a stored page", () => {
  const ctx = withTestDb();
  const {
    setRepairWritesSwitch,
    q,
    household,
    bankPurchase,
    repairRun: startRun,
    stateOf,
    undoWrite,
    inEnv,
    agentOf,
    pages: storedPages,
    queued,
  } = savedPageFixture(ctx);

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
    const CELLS = { date: 0, description: 1, amount: 2, status: 3 };
    /** A reader who takes the first four columns, if the row says Paid. */
    const reader = vi.fn<BillingReader>(async (rows) =>
      rows.map(({ row }) => (row[CELLS.status] === "Paid" ? CELLS : null)),
    );
    beforeEach(() => {
      reader.mockClear();
    });

    /** A repair Run that cites the first row of the page it read. */
    const repairRun = async (...args: Parameters<typeof startRun>) => {
      const repair = await startRun(...args);
      const [command] = await q()
        .select({
          id: browserAgentCommand.id,
          generation: browserAgentCommand.generation,
        })
        .from(browserAgentCommand)
        .where(eq(browserAgentCommand.runId, repair.run.id));
      const pageRef = await browserPageReference(command!.id);
      const fill = (requestKey = "fill", at: Partial<BillingRow> = {}) =>
        fillFromBilling(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          (db, work) =>
            withTransactionDatabase(db, (tx) =>
              work(tx, {
                runId: repair.run.id,
                generation: command!.generation,
              }),
            ),
          {
            requestKey,
            purchaseShortcode: parseShortcodeFor("purchase", args[1].shortcode),
            pageRef,
            row: { table: 0, row: 1, ...CELLS, ...at },
          },
          { read: reader },
        );
      return { ...repair, fill };
    };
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
      expect(await fill("again")).toMatchObject({ reason: "unclear_evidence" });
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

      const receipt = filled(await repair.fill("fill", { row: 5 }));
      // The reader is told no column, name or day of the citation.
      expect(reader.mock.calls.map(([rows]) => rows)).toEqual([
        [
          {
            header: [PRINTED],
            row: MONTHS[4]!.map((cell, at) => (at ? cell : "(this day)")),
          },
        ],
      ]);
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

    it("takes one row for a purchase once the second reader answered", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { fill } = await repairRun(home, target, {
        page: history(billed({ 3: "Refunded" }), billed()),
      });
      const before = await stateOf();
      // A row that prints none of the charge asks nobody and can be corrected.
      expect(await fill("wrong", { row: 0 })).toMatchObject({
        reason: "unclear_evidence",
        detail: expect.stringContaining("Table 0, row 1 does."),
      });
      expect(reader).not.toHaveBeenCalled();
      expect(await fill("first")).toMatchObject({
        reason: "unclear_evidence",
        detail: expect.stringContaining("second reader"),
      });
      // The same request repeats its answer. Another row gets none.
      expect(await fill("first")).toMatchObject({ reason: "unclear_evidence" });
      expect(await fill("second", { row: 2 })).toMatchObject({
        reason: "unclear_evidence",
        detail: expect.stringContaining("no other row"),
      });
      expect(reader).toHaveBeenCalledTimes(1);
      expect(await stateOf()).toEqual(before);
    });

    it("saves nothing while the second reader is away, and then takes the same request", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { fill } = await repairRun(home, target, {
        page: history(billed()),
      });
      const before = await stateOf();
      reader.mockRejectedValueOnce(new Error("No budget"));
      expect(await fill()).toMatchObject({ reason: "unavailable" });
      expect(await stateOf()).toEqual(before);
      expect(await fill()).toMatchObject({ status: "applied" });
    });

    it.each(["void", "deleted"] as const)(
      "does not offer an allocation when its charge is %s",
      async (state) => {
        const target = await bankPurchase(await household());
        const scoped = () => openCharges(ctx.db, eq(purchase.id, target.id));
        expect(await scoped()).toHaveLength(1);
        const [allocation] = await q()
          .select({
            transactionId: financialTransactionAllocation.transactionId,
          })
          .from(financialTransactionAllocation)
          .where(eq(financialTransactionAllocation.purchaseId, target.id));
        expect(allocation).toBeDefined();
        await q()
          .update(financialTransaction)
          .set(
            state === "void" ? { status: "void" } : { deletedAt: new Date() },
          )
          .where(eq(financialTransaction.id, allocation!.transactionId));
        expect(await scoped()).toEqual([]);
      },
    );

    it("checks the charge again after the second reading", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { fill } = await repairRun(home, target, {
        page: history(billed()),
      });
      reader.mockImplementationOnce(async (rows) => {
        await bankPurchase(home);
        return rows.map(() => CELLS);
      });
      expect(await fill()).toMatchObject({
        reason: "unclear_evidence",
        detail: expect.stringContaining("Several purchases"),
      });
      expect((await lineOf(target.id)).lineBasis).toBe("allocation");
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
        "unclear_evidence",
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
      ["an order page", "source_unusable", {}],
      [
        "a second purchase of that day and amount",
        "unclear_evidence",
        { page: history(billed()) },
        ({ home }) => bankPurchase(home),
      ],
      [
        "an order number",
        "unclear_evidence",
        { page: history(billed()) },
        ({ target }) =>
          q()
            .update(purchase)
            .set({ orderId: ORDER })
            .where(eq(purchase.id, target.id)),
      ],
      [
        "a second line",
        "unclear_evidence",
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
        "unclear_evidence",
        { page: history(billed()) },
        ({ target }) =>
          q()
            .update(purchase)
            .set({ sourceCurrency: "CAD" })
            .where(eq(purchase.id, target.id)),
      ],
      [
        "a payment of only a part",
        "unclear_evidence",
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
      let model: MockInstance<typeof runFeature.runStructuredFeature>;
      beforeEach(() => {
        queued.mockClear();
        model = vi.spyOn(runFeature, "runStructuredFeature");
        model.mockImplementation(async (_feature, request) => ({
          rows: await reader(
            JSON.parse(String(request.messages[0]!.content)),
            undefined as never,
          ),
        }));
        return () => model.mockRestore();
      });
      const noAccounts = () =>
        q().update(vendorAccount).set({ deletedAt: new Date() });
      /** What Capture asks as this member, of the routes it uses. */
      const capture = () => {
        const { context, quickAction } = createCaptureHandlers(
          captureDepsForDatabase(
            ctx.db,
            {
              classifyPage: () => {
                throw new Error("Capture asked a model");
              },
            },
            { authenticateSession: async () => ctx.actor },
          ),
        );
        const post = async (handler: typeof context, body: object) => {
          const response = await inEnv(async () =>
            handler.POST({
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
            }),
          );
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
      /** The charges a press handed its Run, and the Run's own fills of them. */
      const work = async (runShortcode: string) => {
        const [active] = await q()
          .select()
          .from(run)
          .where(eq(run.shortcode, runShortcode));
        const agent = await agentOf(active!.id);
        const { value } = await agent.call("run_read", "repair_context", {});
        const { purchases } = (
          value as {
            savedPage: {
              purchases: { purchaseShortcode: string; date: string }[];
            };
          }
        ).savedPage;
        const { tables } = agent.seed.observation!;
        const results: Record<string, unknown> = {};
        for (const { purchaseShortcode, date } of purchases) {
          const [cited] = tables.flatMap(({ rows }, table) =>
            rows.flatMap(([day = ""], row) =>
              new Date(`${day} UTC`).toJSON()?.startsWith(date)
                ? [{ table, row, ...CELLS }]
                : [],
            ),
          );
          const { value: result } = await agent.call(
            "run",
            "fill_from_billing",
            {
              requestKey: purchaseShortcode,
              purchaseShortcode,
              pageRef: agent.pageRef,
              row: cited,
            },
          );
          results[purchaseShortcode] = result;
        }
        return results;
      };

      it("starts one Run covering all charges that fit, and saves nothing itself", async () => {
        const home = await household();
        await noAccounts();
        const { look, press } = capture();
        const initial = await look();
        expect(initial).toMatchObject({ similar: "pending" });
        expect(initial.charges).toBeUndefined();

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
            "Open this store’s billing history to fill them in, and keep Capture open while it reads the pages.",
          button: "Fill in from this page",
        });
        for (const record of [{ orderId: "SYN-1001" }, { snippet: "A pot" }])
          expect((await look(record)).charges).toBeUndefined();

        const tables = [
          { rows: [["Setting", "Value"]] },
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
        expect(pressed).toEqual({
          status: 200,
          body: {
            ok: true,
            summary:
              "Reading 3 charges on this page. Not on this page: Feb 2024. If the history has more pages, go to the next one and press the button again.",
            runShortcode: expect.stringMatching(/^RUN-/u),
          },
        });
        expect(await states()).toEqual(before);
        expect(model).not.toHaveBeenCalled();
        expect(queued).toHaveBeenCalledTimes(1);
        // Pressed again, the same history joins its Run.
        expect(await press(tables)).toEqual(pressed);
        expect(await q().$count(run)).toBe(1);
        expect(queued).toHaveBeenCalledTimes(1);

        const { runShortcode } = pressed.body;
        const [active] = await q().select().from(run);
        expect(active).toMatchObject({
          status: "running",
          trigger: "manual",
          cause: "member_request",
          input: { targetKind: "saved_page", page: "billing" },
        });
        const [stored] = await storedPages(active!.id);
        expect(stored!.observation!.tables).toEqual([tables[1]]);

        expect(await work(runShortcode)).toEqual({
          [march.shortcode]: expect.objectContaining({ status: "applied" }),
          [february.shortcode]: expect.objectContaining({ status: "applied" }),
          [april.shortcode]: expect.objectContaining({
            status: "refused",
            reason: "unclear_evidence",
          }),
        });
        for (const { id } of [february, march])
          expect(await lineOf(id)).toMatchObject({
            name: "Kiln AI Pro Plan",
            lineBasis: "item_line",
          });
        expect((await states()).slice(2)).toEqual(before.slice(2));
        expect((await look()).charges).toMatchObject({
          title: "2 charges here need details",
        });
        // What is left of it was in that Run too.
        expect((await press(tables)).body).toMatchObject({ runShortcode });

        for (const { id } of [february, march])
          await undoWrite(home, id, await receiptOf(id));
        expect(await states()).toEqual(before);
      });

      describe("over several pages", () => {
        const pages = [MONTHS.slice(0, 5), MONTHS.slice(5), []].map((rows) => ({
          rows: [PRINTED, ...rows],
        }));

        it("goes on while charges are missing, and starts one Run on all pages", async () => {
          const home = await household();
          const { press } = capture();
          const march = await bankPurchase(home, { date: "2026-03-03" });
          // The last row of the first page.
          const february = await bankPurchase(home);
          const december = await bankPurchase(home, { date: "2025-12-03" });
          await bankPurchase(home, { date: "2024-02-03" });

          const next = (page: number) => ({
            ok: true,
            summary: "Cubby has not read the next page.",
            next: { page },
          });
          const first = await press(pages.slice(0, 1), { hasNext: true });
          expect(first.body).toEqual(next(2));
          const second = await press(pages.slice(0, 2), {
            hasNext: true,
            after: first.body.next,
          });
          expect(second.body).toEqual(next(3));
          expect(await q().$count(run)).toBe(0);
          const last = await press(
            [...pages.slice(0, 2), { rows: [PRINTED, MONTHS[11]!] }],
            { after: second.body.next },
          );
          expect(last.body.summary).toBe(
            "Reading 3 charges on 3 pages. Not on these pages: Feb 2024.",
          );
          const results = await work(last.body.runShortcode);
          expect(Object.keys(results).toSorted()).toEqual(
            [march, february, december].map((one) => one.shortcode).toSorted(),
          );
          for (const { id } of [march, february, december])
            expect((await lineOf(id)).name).toBe("Kiln AI Pro Plan");
          expect(await q().$count(run)).toBe(1);
        });

        it("asks for no page once every charge has its row", async () => {
          const home = await household();
          await bankPurchase(home, { date: "2026-03-03" });
          const { body } = await capture().press(pages.slice(0, 1), {
            hasNext: true,
          });
          expect(body).toMatchObject({
            summary: "Reading 1 charge on this page.",
            runShortcode: expect.any(String),
          });
        });

        it("works from the pages it has when the next one does not come", async () => {
          const home = await household();
          const { press } = capture();
          const march = await bankPurchase(home, { date: "2026-03-03" });
          // The page that did not come could have another row like it.
          const february = await bankPurchase(home);
          const slow = "The next page took too long to load.";
          const more = "go to the next one and press the button again.";
          const stopped = {
            hasNext: true,
            stopped: "no_rows",
            after: { page: 2 },
          };
          const { body } = await press(pages.slice(0, 1), stopped);
          expect(body.summary).toBe(
            `Reading 1 charge on this page. Left alone: Feb 3, 2026, $20.00. The next page could have another row of that day and amount. ${slow} If the history has more pages, ${more}`,
          );
          expect(Object.keys(await work(body.runShortcode))).toEqual([
            march.shortcode,
          ]);
          expect((await lineOf(february.id)).lineBasis).toBe("allocation");
          // With nothing to read there is no Run.
          const nothing = await press(pages.slice(0, 1), stopped);
          expect(nothing).toMatchObject({
            status: 409,
            body: { message: expect.stringContaining(slow) },
          });
          expect(await q().$count(run)).toBe(1);
        });

        it("leaves a charge that the next page contradicts", async () => {
          const home = await household();
          const target = await bankPurchase(home);
          const { press } = capture();
          const first = await press(pages.slice(0, 1), { hasNext: true });
          expect(first.body).toMatchObject({ next: { page: 2 } });
          const other = MONTHS[4]!.map((cell) =>
            cell === "Kiln AI Pro Plan" ? "Kiln AI Team Plan" : cell,
          );
          const before = await stateOf(target.id);
          const second = await press(
            [pages[0]!, { rows: [PRINTED, other, ...MONTHS.slice(5)] }],
            { hasNext: true, after: first.body.next },
          );
          expect(await work(second.body.runShortcode)).toMatchObject({
            [target.shortcode]: {
              status: "refused",
              reason: "unclear_evidence",
            },
          });
          expect(await stateOf(target.id)).toEqual(before);
        });

        it("ends after eight pages", async () => {
          const home = await household();
          await bankPurchase(home, { date: "2024-02-03" });
          const { press } = capture();
          const at = (page: number) =>
            press(page === 8 ? pages : pages.slice(0, 1), {
              hasNext: true,
              after: { page },
            });
          expect((await at(7)).body.next).toEqual({ page: 8 });
          expect(await at(8)).toMatchObject({
            status: 409,
            body: {
              message:
                "Not on these pages: Feb 2024. If the history has more pages, go to the next one and press the button again.",
            },
          });
          expect(await q().$count(run)).toBe(0);
        });
      });

      it("leaves a charge alone once its fill was undone", async () => {
        const home = await household();
        const { look, press } = capture();
        const february = await bankPurchase(home);
        await bankPurchase(home, { date: "2026-03-03" });
        await work((await press()).body.runShortcode);
        await undoWrite(home, february.id, await receiptOf(february.id));
        const before = await stateOf(february.id);
        const undid =
          "Left alone: Feb 3, 2026, $20.00. You undid this before. Name it in Cubby if you want details.";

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
        const rows = [PRINTED, MONTHS[4]!, MONTHS[4]!, MONTHS[5]!];
        const { body } = await press([{ rows }], { hasNext: true });
        expect(body.summary).toBe(`Reading 1 charge on this page. ${undid}`);
        expect(await work(body.runShortcode)).toMatchObject({
          [twin.shortcode]: { status: "applied" },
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
        await work((await press()).body.runShortcode);
        expect((await lineOf(march.id)).lineBasis).toBe("item_line");
        expect((await lineOf(february.id)).lineBasis).toBe("item_line");
        expect((await look()).charges).toMatchObject({
          title: "2 charges here need details",
          button: "Fill in from this page",
        });
      });

      it("starts the Run also when the popup is closed", async () => {
        const home = await household();
        await bankPurchase(home);
        const kept: Promise<unknown>[] = [];
        void runWithExecutionCtx(
          { waitUntil: (task) => void kept.push(task) },
          () => capture().press(),
        );
        await vi.waitFor(() => expect(kept.length).toBeGreaterThan(0));
        await Promise.all(kept);
        expect(await q().$count(run)).toBe(1);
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
          "These purchases are not on your one account at this store.",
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
      ])("starts no Run %s", async (_, change, tables, message) => {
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
        expect(queued).not.toHaveBeenCalled();
      });
    });
  });
});
