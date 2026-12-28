import {
  purchaseRepairRunInput,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import {
  parseShortcodeFor,
  userId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import type { SaveOrderPageRequest } from "@cubby/schemas/repair-writes";
import { asc, eq, ne } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { cubbyToolResult } from "~/domains/purchase-agent/server/service/cubby-mcp";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { repairContextPage } from "~/domains/run/server/operations/repair-context-page";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  browserAgentCommand,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityExternalId,
  image,
  orderMailEvent,
  product,
  purchase,
  run,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";

import { enqueueBrowserCommand } from "./browser-command-lifecycle";
import {
  loadPurchaseRepairContext,
  loadSavedOrderContext,
  startPurchaseRepairRun,
  undoBrowserRepairProposal,
} from "./browser-repair";
import {
  DAY,
  HOST,
  type Household,
  itemizePurchaseFixture,
  ORDER,
  pageText,
  readingOf,
  transactionPage,
} from "./itemize-purchase.fixtures";
import { storeOlderRepair } from "./older-repair.fixtures";
import { saveOrderPage } from "./save-order-page";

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
    undo,
    undoWrite,
    applied,
    untilBlocked,
  } = itemizePurchaseFixture(ctx);

  it("keeps the cited table link and SKU on an explicit repair and rejects the adjacent row", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const href = `https://${HOST}/products/mug`;
    const activeCodes = () =>
      q()
        .select({ code: entityExternalId.externalId })
        .from(entityExternalId)
        .where(notDeleted(entityExternalId))
        .orderBy(asc(entityExternalId.id));
    const original = await activeCodes();
    const { itemize, reads } = await repairRun(home, target, {
      page: {
        links: [{ ref: "l1", label: "Pine mug", kind: "product", href }],
        tables: [
          {
            rows: [
              ["Pine mug", "PINE-102", "$12.00"],
              ["Oak tray", "OAK-103", "$8.00"],
            ],
            rowAssets: [{ row: 0, linkRefs: ["l1"] }],
          },
        ],
      },
      reading: {
        lines: readingOf().order.lines.map((line) => ({
          ...line,
          sourceBlockIds: ["b1"],
          productLinkId: "l1",
          sku: "PINE-102",
        })),
      },
    });
    const result = applied(await itemize());
    expect(reads[0]?.evidence).toContain("[b1] [l1] Pine mug");
    const [stored] = await q()
      .select({ extraction: sourceOrderObservation.extraction })
      .from(sourceOrderObservation);
    expect(stored?.extraction).toMatchObject({
      candidate: {
        lines: [
          { title: "Pine mug", productUrl: href, sku: "PINE-102" },
          { title: "Oak tray" },
        ],
      },
    });
    expect(stored?.extraction).not.toHaveProperty("candidate.lines.1.sku");
    expect(stored?.extraction).not.toHaveProperty(
      "candidate.lines.1.productUrl",
    );
    expect(await activeCodes()).toContainEqual({ code: "PINE-102" });
    await undoWrite(home, target.id, result.receiptRef);
    expect(await activeCodes()).toEqual(original);
    expect((await stateOf(target.id)).purchases).toMatchObject([
      { orderId: null },
    ]);
  });

  it("keeps the cited photo of an exact list item on an explicit repair, and undoes it", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const before = await stateOf(target.id);
    const media = async () => ({
      images: await q().$count(image),
      products: await q().$count(product),
    });
    const mediaBefore = await media();
    const src = "https://cdn.example.test/mug.jpg";
    const text = pageText();
    const { itemize, reads } = await repairRun(home, target, {
      page: {
        images: [{ ref: "i1", src, alt: "", width: 200, height: 200 }],
        positions: [
          {
            ref: "i1",
            offset: text.indexOf("Pine mug"),
            end: text.indexOf("\nOak tray"),
          },
        ],
      },
      // The reader gives both items the one photo. Only one prints it.
      reading: {
        lines: readingOf().order.lines.map((line) => ({
          ...line,
          sourceBlockIds: ["b1"],
          imageId: "i1",
        })),
      },
    });
    const result = applied(await itemize());
    expect(reads[0]?.evidence).toContain("[b1] [i1] Pine mug");
    const [kept] = await q()
      .select({ extraction: sourceOrderObservation.extraction })
      .from(sourceOrderObservation);
    expect(kept?.extraction).toMatchObject({
      candidate: {
        lines: [{ title: "Pine mug", imageUrl: src }, { title: "Oak tray" }],
      },
    });
    expect(kept?.extraction).not.toHaveProperty("candidate.lines.1.imageUrl");
    expect(await media()).toEqual(mediaBefore);
    await undoWrite(home, target.id, result.receiptRef);
    expect((await stateOf(target.id)).purchases).toMatchObject([
      { orderId: null },
    ]);
    expect((await stateOf(target.id)).expenses).toHaveLength(
      before.expenses.length,
    );
    expect(await media()).toEqual(mediaBefore);
  });

  it("omits an absent investigation on purchase context reloads so structured reads accept it", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const purchaseShortcode = parseShortcodeFor("purchase", target.shortcode);
    const { run: active } = await repairRun(home, target);

    const readStructured = async () => {
      const context = await loadPurchaseRepairContext(ctx.db, active.id);
      const page = await repairContextPage(context);
      const tool = cubbyToolResult(
        { content: [], structuredContent: page },
        true,
      );
      expect(tool.isError).toBe(false);
      return tool.structuredOutput;
    };

    const ordinary = await readStructured();
    expect(ordinary).toMatchObject({
      targetKind: "purchase",
      purchase: { shortcode: purchaseShortcode },
    });
    expect(ordinary).not.toHaveProperty("investigation");

    const receiptUrl = `https://${HOST}/orders/receipt-1001`;
    await q()
      .update(run)
      .set({
        input: purchaseRepairRunInput.parse({
          ...active.input,
          initialUrl: null,
          receiptStart: { url: receiptUrl, proof: "a".repeat(64) },
        }),
      })
      .where(eq(run.id, active.id));
    {
      using receipt = vi
        .spyOn(await import("../repo/repair-receipt"), "currentReceiptStart")
        .mockResolvedValueOnce(true);
      const fromReceipt = await readStructured();
      expect(receipt).toHaveBeenCalledTimes(1);
      expect(fromReceipt).toMatchObject({
        initialUrl: receiptUrl,
        purchase: { shortcode: purchaseShortcode },
      });
      expect(fromReceipt).not.toHaveProperty("investigation");
    }

    await q()
      .update(run)
      .set({
        input: purchaseRepairRunInput.parse({
          ...active.input,
          investigation: {
            target: { entity: "purchase", id: purchaseShortcode },
            intent: "find_receipt",
          },
        }),
      })
      .where(eq(run.id, active.id));
    const investigated = await readStructured();
    expect(investigated).toMatchObject({
      purchase: { shortcode: purchaseShortcode },
      investigation: {
        target: { entity: "purchase", id: purchaseShortcode },
        intent: "find_receipt",
        purchases: [purchaseShortcode],
      },
    });
  });

  describe("saving the order page", () => {
    const PAGE = `https://${HOST}/orders/1001`;
    /** A verified link an earlier visit saved for this purchase. */
    const saveLink = (
      { party, vendor }: Household,
      purchaseId: PurchaseId,
      change: Partial<typeof browserOrderLocator.$inferInsert> = {},
    ) =>
      q()
        .insert(browserOrderLocator)
        .values({
          ledgerPartyId: party.id,
          vendorId: vendor.id,
          orderKey: `order:${ORDER}`,
          orderId: ORDER,
          purchaseId,
          detailUrl: PAGE,
          verifiedAt: new Date("2026-02-04T00:00:00Z"),
          ...change,
        });
    const links = () =>
      q()
        .select({
          orderKey: browserOrderLocator.orderKey,
          orderId: browserOrderLocator.orderId,
          purchaseId: browserOrderLocator.purchaseId,
          detailUrl: browserOrderLocator.detailUrl,
          verifiedAt: browserOrderLocator.verifiedAt,
        })
        .from(browserOrderLocator)
        .orderBy(asc(browserOrderLocator.orderKey));
    /** The books, the saved links and the live aliases. */
    const records = async () => ({
      ...(await stateOf()),
      links: await links(),
      aliases: await q()
        .select({ id: entityExternalId.id })
        .from(entityExternalId)
        .where(notDeleted(entityExternalId))
        .orderBy(asc(entityExternalId.id)),
    });
    const everything = async () => ({
      ...(await evidence()),
      ...(await records()),
    });
    const saved = (result: Awaited<ReturnType<typeof saveOrderPage>>) => {
      if (result.status !== "applied") throw new Error(JSON.stringify(result));
      return result;
    };
    it("fills a blank number and refreshes its link, replays, and undoes both", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const before = await records();

      const receipt = saved(await savePage());
      expect(receipt).toMatchObject({
        orderId: ORDER,
        orderUrl: PAGE,
        replayed: false,
        undone: false,
      });
      const [row] = (await stateOf(target.id)).purchases;
      expect(row).toMatchObject({ orderId: ORDER, statedTotalMinor: 2000 });
      const [link] = await links();
      expect(link!.verifiedAt! > before.links[0]!.verifiedAt!).toBe(true);

      const settled = await everything();
      expect(await savePage()).toEqual({ ...receipt, replayed: true });
      await expect(savePage({ orderId: undefined })).rejects.toThrow(
        "already used",
      );
      expect(await everything()).toEqual(settled);

      const back = () => undoWrite(home, target.id, receipt.receiptRef);
      expect(await back()).toEqual({ replayed: false });
      expect(await records()).toEqual(before);
      expect(await back()).toEqual({ replayed: true });
      expect(await savePage()).toEqual({
        ...receipt,
        replayed: true,
        undone: true,
      });
      expect(await records()).toEqual(before);
    });

    it("saves the first link of a numbered purchase, and removes it on undo", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const { savePage } = await repairRun(home, target);
      const before = await records();
      const receipt = saved(await savePage({ orderId: undefined }));
      expect(await links()).toMatchObject([
        { orderId: ORDER, detailUrl: PAGE, purchaseId: target.id },
      ]);
      expect(await stateOf()).toMatchObject({ purchases: before.purchases });
      await undoWrite(home, target.id, receipt.receiptRef);
      expect(await records()).toEqual(before);
    });

    type Case = {
      orderId?: string;
      page?: Partial<BrowserCommandObservation>;
      request?: Partial<SaveOrderPageRequest>;
      prepare?: (
        home: Household,
        target: { id: PurchaseId },
      ) => Promise<unknown>;
    };
    const REFUSALS: [string, string, Case][] = [
      [
        "wrong_target",
        "a purchase with another number",
        { orderId: "TEST-2002" },
      ],
      [
        "wrong_target",
        "a page saved for another purchase",
        {
          prepare: async (home) =>
            saveLink(
              home,
              (await bankPurchase(home, { date: "2026-05-20" })).id,
            ),
        },
      ],
      [
        "unclear_evidence",
        "a purchase without a number and none given",
        { request: { orderId: undefined } },
      ],
      ["source_unusable", "a cut-off page", { page: { truncated: true } }],
      [
        "source_unusable",
        "an incomplete page",
        {
          page: {
            incomplete: {
              reason: "synthetic",
              textChars: 0,
              linkCount: 0,
              retryable: true,
            },
          },
        },
      ],
      [
        "source_unusable",
        "a page of another order",
        { page: { text: pageText().replace(ORDER, "TEST-3003") } },
      ],
      [
        "needs_member",
        "a number nothing ties to the purchase",
        { prepare: async () => undefined },
      ],
      [
        "needs_member",
        "a saved number without a verified link",
        {
          prepare: (home, target) =>
            saveLink(home, target.id, {
              detailUrl: null,
              verifiedAt: null,
            }),
        },
      ],
      [
        "needs_member",
        "another link saved for the numbered purchase",
        {
          orderId: ORDER,
          prepare: (home, target) =>
            saveLink(home, target.id, { detailUrl: `${PAGE}-older` }),
        },
      ],
      [
        "wrong_target",
        "a number that retained mail carries",
        {
          prepare: async (home, target) => {
            await saveLink(home, target.id);
            const mail = await syntheticRetainedMail(ctx.db, {
              ledgerPartyId: home.party.id,
              vendorId: home.vendor.id,
              mailboxId: "synthetic-mailbox",
              messageId: "synthetic-order",
              sender: "orders@example.test",
              subject: "Synthetic order",
              receivedAt: new Date("2026-02-03T12:00:00Z"),
              rawChecksum: "e".repeat(64),
              content: { bodyText: "Synthetic", bodyHtml: null, snippet: null },
            });
            await q().insert(orderMailEvent).values({
              orderMailId: mail.id,
              event: "placed",
              orderId: ORDER,
              sourceKey: "synthetic-order",
            });
          },
        },
      ],
      [
        "stopped",
        "every write while the switch is off",
        {
          prepare: async (home, target) => {
            await saveLink(home, target.id);
            await setRepairWritesSwitch(ctx.db, { enabled: false });
          },
        },
      ],
    ];
    it.each(REFUSALS)(
      "answers %s for %s and writes nothing",
      async (reason, _what, { orderId, page, request, prepare = null }) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId });
        await (prepare
          ? prepare(home, target)
          : orderId || saveLink(home, target.id));
        const { savePage } = await repairRun(home, target, { page });
        const before = await everything();
        expect(await savePage(request)).toMatchObject({
          status: "refused",
          reason,
        });
        expect(await everything()).toEqual(before);
      },
    );

    it.each([
      ["path", `/purchases/${ORDER}`],
      ["query", `/purchase?id=${ORDER}`],
    ])(
      "saves a page that prints the recorded number as a transaction's at its own %s",
      async (_, path) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        const page = transactionPage(path);
        const { savePage } = await repairRun(home, target, { page });
        expect(await savePage({ orderId: undefined })).toMatchObject({
          status: "applied",
          orderId: ORDER,
          orderUrl: page.finalUrl,
        });
      },
    );

    const OTHER = "TEST-2002";
    const printing = (text: string) => ({
      text: `${transactionPage().text}\n${text}`,
    });
    it.each<[string, Partial<BrowserCommandObservation>]>([
      ["of kind order", { kind: "order" }],
      ["of kind order_list", { kind: "order_list" }],
      ["of kind product", { kind: "product" }],
      ["of kind pdf", { kind: "pdf" }],
      ["of kind recipe", { kind: "recipe" }],
      ["at the list of purchases", transactionPage("/purchases")],
      ["at another purchase's address", transactionPage(`/purchases/${OTHER}`)],
      [
        "at a longer number's address",
        transactionPage(`/purchases/${ORDER}-2`),
      ],
      ["that prints another number", transactionPage(undefined, OTHER)],
      ["that prints a longer number", transactionPage(undefined, `${ORDER}-2`)],
      [
        "that prints the number only in its title",
        { ...transactionPage(undefined, OTHER), title: `Purchase ${ORDER}` },
      ],
      ["that also names another order", printing(`Order # ${OTHER}`)],
      ["that names two orders", printing(`Order # ${ORDER}\nOrder # ${OTHER}`)],
      [
        "with a list of orders",
        { visibleOrders: [{ orderId: ORDER, linkRef: "l1" }] },
      ],
      ["that is cut short", { truncated: true }],
      [
        "that is still loading",
        {
          incomplete: {
            reason: "loading",
            textChars: 9,
            linkCount: 0,
            retryable: true,
          },
        },
      ],
      ["behind a sign-in check", { challenge: { detected: true } }],
    ])("refuses a transaction page %s", async (_, change) => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const page = { ...transactionPage(), ...change };
      const { savePage } = await repairRun(home, target, { page });
      const before = await everything();
      expect(await savePage()).toMatchObject({
        status: "refused",
        reason: "source_unusable",
      });
      expect(await everything()).toEqual(before);
    });

    it("refuses a transaction number that only Pi gives", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const page = transactionPage();
      await saveLink(home, target.id, { detailUrl: page.finalUrl });
      const { savePage } = await repairRun(home, target, { page });
      const before = await everything();
      expect(await savePage({ orderId: ORDER })).toMatchObject({
        status: "refused",
        reason: "source_unusable",
      });
      expect(await everything()).toEqual(before);
    });

    it("refuses the wrong member, dispatch, purchase and mode", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const sibling = await bankPurchase(home, { date: "2026-05-20" });
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const inspecting = await repairRun(home, target, { mode: "investigate" });
      const before = await everything();
      const someoneElse = {
        ...ctx.actor,
        userId: userId.parse("someone-else"),
      };
      await expect(savePage({}, { actor: someoneElse })).rejects.toThrow(
        "no longer active",
      );
      await expect(
        savePage({}, { generation: crypto.randomUUID() }),
      ).rejects.toThrow("no longer active");
      await expect(
        savePage({
          purchaseShortcode: parseShortcodeFor("purchase", sibling.shortcode),
        }),
      ).rejects.toThrow("own target");
      await expect(inspecting.savePage()).rejects.toThrow("only investigate");
      const other = await insert(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Other synthetic member",
      });
      await q()
        .update(purchase)
        .set({ purchaserOverrideId: other.id })
        .where(eq(purchase.id, target.id));
      await expect(savePage()).rejects.toThrow("no longer active");
      await q()
        .update(purchase)
        .set({ purchaserOverrideId: home.party.id })
        .where(eq(purchase.id, target.id));
      expect(await everything()).toEqual(before);
    });

    it("refuses another store's page and another account", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const elsewhere = await repairRun(home, target, {
        host: "other.example",
      });
      const { run: active, savePage } = await repairRun(home, target);
      const [other] = await q()
        .select({ id: vendorAccount.id })
        .from(vendorAccount)
        .where(ne(vendorAccount.vendorId, home.vendor.id));
      await q()
        .update(run)
        .set({ vendorAccountId: other!.id })
        .where(eq(run.id, active.id));
      const before = await everything();
      expect(await elsewhere.savePage()).toMatchObject({
        reason: "wrong_store",
      });
      expect(await savePage()).toMatchObject({ reason: "account_conflict" });
      expect(await everything()).toEqual(before);
    });

    it.each([undefined, ORDER])(
      "saves an undone order again only once the member set its number (before: %s)",
      async (orderId) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId });
        if (!orderId) await saveLink(home, target.id);
        const { itemize, savePage } = await repairRun(home, target);
        const receipt = saved(await savePage());
        await undoWrite(home, target.id, receipt.receiptRef);
        const setNumber = (number: string | null) =>
          updatePurchase(
            ctx.db,
            parseShortcodeFor("purchase", target.shortcode),
            { orderId: number },
            ctx.actor,
          );
        const refused = async (again: typeof savePage) => {
          const before = await everything();
          expect(await again({ requestKey: "fresh" })).toMatchObject({
            status: "refused",
            reason: "needs_member",
          });
          expect(await everything()).toEqual(before);
        };
        // Another Run, or another address of the page, is the same order.
        await refused(savePage);
        await refused((await repairRun(home, target)).savePage);
        await refused(
          (await repairRun(home, target, { query: "?page=2" })).savePage,
        );
        // Itemizing would fill the undone number, so it waits as well.
        const items = await itemize();
        expect(items).toMatchObject(
          orderId
            ? { status: "applied" }
            : { status: "refused", reason: "needs_member" },
        );
        await refused(savePage);
        if (items.status === "applied")
          await undoWrite(home, target.id, items.receiptRef);
        await setNumber(null);
        await refused(savePage);
        await setNumber(ORDER);
        saved(await savePage({ requestKey: "asked" }));
        applied(await itemize({ requestKey: "asked" }));
      },
    );

    it("undoes an itemization only after the page that needs its number", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      const { itemize, savePage } = await repairRun(home, target);
      const before = await records();
      const items = applied(await itemize());
      const page = saved(await savePage());
      const back = ({ receiptRef }: { receiptRef: string }) =>
        undoWrite(home, target.id, receiptRef);
      const booked = await everything();
      await expect(back(items)).rejects.toThrow(page.receiptRef);
      expect(await everything()).toEqual(booked);
      await back(page);
      await back(items);
      const { purchases, allocations, links: restored } = await records();
      expect({ purchases, allocations, restored }).toEqual({
        purchases: before.purchases,
        allocations: before.allocations,
        restored: before.links,
      });
    });

    it("refuses to undo a saved link once the order number changed", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const { savePage } = await repairRun(home, target);
      const receipt = saved(await savePage());
      await q()
        .update(purchase)
        .set({ orderId: "OTHER-2" })
        .where(eq(purchase.id, target.id));
      await expect(
        undoWrite(home, target.id, receipt.receiptRef),
      ).rejects.toThrow("order number was changed");
    });

    it("keeps its own request keys, and replays and undoes while stopped", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      const { savePage, itemize } = await repairRun(home, target);
      const key = { requestKey: "shared" };
      const receipt = saved(await savePage(key));
      const items = applied(await itemize(key));
      await undo(target.id, items.receiptRef);
      await setRepairWritesSwitch(ctx.db, { enabled: false });
      expect(await savePage(key)).toEqual({ ...receipt, replayed: true });
      expect(await undoWrite(home, target.id, receipt.receiptRef)).toEqual({
        replayed: false,
      });
    });

    it.each(["itemize", "savePage"] as const)(
      "refuses an undo of %s that waited while the purchase changed hands",
      async (write) => {
        const home = await household();
        const target = await bankPurchase(home, { orderId: ORDER });
        const active = await repairRun(home, target);
        const receipt = await active[write]();
        const receiptRef =
          receipt.status === "applied" ? receipt.receiptRef : "";
        const next = await insert(ctx.db, "ledgerParty", {
          kind: "member",
          name: "Other synthetic member",
        });
        let waiting: Promise<unknown> = Promise.resolve();
        await withMoneyLock(ctx.db, async (tx) => {
          await repositoryQueries(tx)
            .update(purchase)
            .set({ purchaserOverrideId: next.id })
            .where(eq(purchase.id, target.id));
          waiting = undoWrite(home, target.id, receiptRef).catch(String);
          await untilBlocked(tx);
        });
        expect(await waiting).toContain("Only the member who owns");
      },
    );

    it("lets an account Run reach only that account's purchases in its window", async () => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      // An account Run may open an order through the link saved for it.
      await saveLink(home, target.id);
      const { run: active, itemize, savePage } = await repairRun(home, target);
      const accounts = await q()
        .select()
        .from(vendorAccount)
        .orderBy(asc(vendorAccount.shortcode));
      const own = accounts.find((a) => a.vendorId === home.vendor.id)!;
      const aim = (from: string) =>
        q()
          .update(run)
          .set({
            input: {
              kind: "purchase_repair",
              targetKind: "vendor_account",
              mode: "repair",
              vendorAccountId: own.id,
              vendorAccountShortcode: parseShortcodeFor(
                "vendorAccount",
                own.shortcode,
              ),
              vendorId: home.vendor.id,
              vendorName: home.vendor.name,
              initialUrl: null,
              allowedOrigins: [HOST],
              reconciliation: { mode: "fill_gaps", from },
            },
          })
          .where(eq(run.id, active.id));
      await aim(DAY);
      // The purchase is the member's, but not on this account.
      await expect(savePage()).rejects.toThrow("no longer available");
      await q()
        .update(purchase)
        .set({ vendorAccountId: own.id })
        .where(eq(purchase.id, target.id));
      await aim("2026-03-01");
      await expect(savePage()).rejects.toThrow("no longer available");
      await aim(DAY);
      await expect(itemize()).rejects.toThrow("own target");
      saved(await savePage());
    });

    describe("the search for an order from the store's home page", () => {
      const SITE = `https://${HOST}/`;
      const LISTED = "https://orders.example/history";
      /** Saves the store's orders page, which may be on a domain of its own. */
      const saveOrdersPage = (ordersListUrl: string) =>
        q()
          .update(vendor)
          .set({
            browserDomains: ["orders.example"],
            agentHints: {
              ordersListUrl,
              pagination: null,
              orderLinkPattern: null,
              notes: [],
            },
          })
          .where(eq(vendor.website, `https://${HOST}`));

      it.each([
        ["on a domain it lists", LISTED, true],
        ["on its own subdomain", `https://account.${HOST}/orders`, true],
        ["on another store's domain", "https://other.example/orders", false],
        ["with a query", `${SITE}orders?page=2`, false],
      ])("starts at an orders page %s: %s", async (_, page, isStart) => {
        const home = await household();
        const target = await bankPurchase(home);
        await saveOrdersPage(page);
        await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
        const purchaseShortcode = parseShortcodeFor(
          "purchase",
          target.shortcode,
        );
        const { runShortcode } = await startPurchaseRepairRun(
          ctx.db,
          { userId: ctx.actor.userId, name: home.party.name, email: null },
          {
            ...home.party,
            shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
          },
          { mode: "repair", purchaseShortcode },
        );
        const [active] = await q()
          .update(run)
          .set({ status: "running", agentSessionId: crypto.randomUUID() })
          .where(eq(run.shortcode, runShortcode))
          .returning();
        // The page is where to look, not this purchase's own order page.
        expect(
          await loadPurchaseRepairContext(ctx.db, active!.id),
        ).toMatchObject({
          initialUrl: null,
          purchase: { orderUrl: null, vendorWebsite: isStart ? page : SITE },
        });
        const member = {
          userId: ctx.actor.userId,
          ledgerPartyId: home.party.id,
        };
        expect(
          await loadSavedOrderContext(ctx.db, member, {
            shortcode: purchaseShortcode,
          }),
        ).toMatchObject({ purchase: { vendorWebsite: SITE } });
        const visit = async (url: string) => {
          const answer = await enqueueBrowserCommand(ctx.db, active!.id, {
            commandId: crypto.randomUUID(),
            generation: active!.dispatchEventId!,
            piTaskId: url,
            kind: "read",
            url,
          }).catch(() => null);
          return answer?.status === "queued";
        };
        expect(await visit(page)).toBe(isStart);
        await q().delete(browserAgentCommand);
        expect(await visit(SITE)).toBe(true);
      });

      it.each([
        ["the store's own domain", `https://${HOST}/orders/{orderId}`, true],
        ["a domain it lists", "https://orders.example/o/{orderId}", true],
        ["a query it may use", `${SITE}detail?orderId={orderId}`, true],
        ["another store's domain", "https://other.example/{orderId}", false],
        ["no number", `${SITE}account/orders`, false],
        ["a member's address", `${SITE}{orderId}/a@example.test`, false],
        ["an action", `${SITE}cancel/{orderId}`, false],
      ])(
        "starts at the order's own page for a template with %s: %s",
        async (_, orderUrlTemplate, isStart) => {
          const home = await household();
          await saveOrdersPage(LISTED);
          await q()
            .update(vendor)
            .set({ orderUrlTemplate })
            .where(eq(vendor.id, home.vendor.id));
          await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
          const start = async (
            orderId?: string,
            link?: string,
            options?: Parameters<typeof startPurchaseRepairRun>[4],
          ) => {
            const target = await bankPurchase(home, orderId ? { orderId } : {});
            if (link) await saveLink(home, target.id, { detailUrl: link });
            const { runShortcode } = await startPurchaseRepairRun(
              ctx.db,
              { userId: ctx.actor.userId, name: home.party.name, email: null },
              {
                ...home.party,
                shortcode: parseShortcodeFor(
                  "ledgerParty",
                  home.party.shortcode,
                ),
              },
              {
                mode: "repair",
                purchaseShortcode: parseShortcodeFor(
                  "purchase",
                  target.shortcode,
                ),
              },
              options,
            );
            const [active] = await q()
              .update(run)
              .set({ status: "running", agentSessionId: crypto.randomUUID() })
              .where(eq(run.shortcode, runShortcode))
              .returning();
            const { initialUrl, purchase: seen } =
              await loadPurchaseRepairContext(ctx.db, active!.id);
            const visit = (url: string) =>
              enqueueBrowserCommand(ctx.db, active!.id, {
                commandId: crypto.randomUUID(),
                generation: active!.dispatchEventId!,
                piTaskId: url,
                kind: "read",
                url,
              }).then(
                ({ status }) => status,
                () => "refused",
              );
            return { initialUrl, next: seen?.vendorWebsite, visit };
          };
          // A number is no part of the address until it is encoded.
          const page = orderUrlTemplate.replace("{orderId}", "T%2F1001");
          const numbered = await start("T/1001");
          expect(numbered).toMatchObject({
            initialUrl: isStart ? page : null,
            next: LISTED,
          });
          expect((await numbered.visit(page)) === "queued").toBe(isStart);
          expect(await start()).toMatchObject({ initialUrl: null });
          const scheduled = { clientKey: "synthetic" };
          expect(await start("T/1003", undefined, { scheduled })).toMatchObject(
            { initialUrl: null },
          );
          const link = `${SITE}saved/1002`;
          expect(await start("T-1002", link)).toMatchObject({
            initialUrl: link,
          });
        },
      );

      /** What a Run gets that asks for a page `after` seconds of searching. */
      async function next(
        after: number,
        options: {
          input?: object;
          /** The page it opened first and asks for again. */
          url?: string;
          /** How the home page answered. */
          home?: Partial<typeof browserAgentCommand.$inferInsert>;
          /** Whether it has read an order page since. */
          isFound?: boolean;
          /** The store has a saved orders page. */
          hasOrdersPage?: boolean;
        } = {},
      ) {
        const member = await household();
        if (options.hasOrdersPage) await saveOrdersPage(LISTED);
        const target = await bankPurchase(member);
        // The Run comes with an order page it has read.
        const { run: active } = await repairRun(member, target);
        const input = { ...active.input, initialUrl: null, ...options.input };
        await q()
          .update(run)
          .set({
            input: purchaseRepairRunInput.parse({
              ...input,
              allowedOrigins: [HOST, "orders.example"],
            }),
          })
          .where(eq(run.id, active.id));
        const start = Date.now() - after * 1000;
        const [read] = await q().select().from(browserAgentCommand);
        const { url = SITE } = options;
        const home = {
          url,
          createdAt: new Date(start),
          observation: null,
          status: "failed" as const,
          errorCode: "tab_closed",
          ...options.home,
        };
        if (options.isFound)
          await q()
            .insert(browserAgentCommand)
            .values({ ...read!, id: crypto.randomUUID(), ...home });
        else await q().update(browserAgentCommand).set(home);
        const answer = await enqueueBrowserCommand(ctx.db, active.id, {
          commandId: crypto.randomUUID(),
          generation: active.dispatchEventId!,
          piTaskId: "next",
          kind: "reread",
          url,
        });
        return answer.status === "queued"
          ? Math.round((Date.parse(answer.expiresAt) - start) / 1000)
          : answer;
      }
      const over = {
        status: "refused",
        reason: expect.stringContaining("search for the order page is over"),
      };

      it("ends 90 seconds after it opened that page", async () => {
        // The page may take what is left of them, not its usual 3 minutes.
        expect(await next(80)).toBe(90);
      });

      it("opens no page after them", async () => {
        expect(await next(91)).toEqual(over);
      });

      it.each([LISTED, SITE])("counts from either start: %s", async (url) => {
        expect(await next(91, { hasOrdersPage: true, url })).toEqual(over);
      });

      it.each(["login_required", "captcha"])(
        "ends at %s",
        async (errorCode) => {
          expect(await next(5, { home: { errorCode } })).toEqual(over);
        },
      );

      const receiptStart = { url: PAGE, proof: "a".repeat(64) };
      it.each([
        { who: "that has read an order page since", isFound: true },
        { who: "with a start page", input: { initialUrl: PAGE }, url: PAGE },
        { who: "with a receipt's link", input: { receiptStart } },
        { who: "that only investigates", input: { mode: "investigate" } },
      ])("sets no limit for a Run $who", async (options) => {
        const home = { errorCode: "captcha" };
        expect(await next(200, { ...options, home })).toBe(200 + 180);
      });
    });

    it("leaves nothing behind when it fails after the write", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const before = await everything();
      {
        using _failure = vi
          .spyOn(await import("../repo/repair-writes"), "recordRepairWrite")
          .mockRejectedValue(new Error("synthetic failure"));
        await expect(savePage()).rejects.toThrow("synthetic failure");
      }
      expect(await everything()).toEqual(before);
      saved(await savePage());
    });

    it("takes the number back when mail starts to carry it during the write", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const before = await everything();
      {
        const mail =
          await import("~/domains/email/server/repo/email-purchase-links");
        using touches = vi
          .spyOn(mail, "orderNumberTouchesMail")
          .mockResolvedValueOnce(false)
          .mockImplementationOnce(async (tx) => {
            // The number is already written when mail is checked again.
            const [row] = await repositoryQueries(tx)
              .select({ orderId: purchase.orderId })
              .from(purchase)
              .where(eq(purchase.id, target.id));
            expect(row).toEqual({ orderId: ORDER });
            return true;
          });
        expect(await savePage()).toMatchObject({
          status: "refused",
          reason: "wrong_target",
        });
        expect(touches).toHaveBeenCalledTimes(2);
      }
      expect(await everything()).toEqual(before);
    });

    it("refuses to undo once a member changed the number or the link", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const receipt = saved(await savePage());
      const number = (orderId: string) =>
        q().update(purchase).set({ orderId }).where(eq(purchase.id, target.id));
      await number("TEST-1001-B");
      const back = () => undoWrite(home, target.id, receipt.receiptRef);
      let edited = await everything();
      await expect(back()).rejects.toThrow("order number was changed");
      expect(await everything()).toEqual(edited);
      await number(ORDER);
      await q()
        .update(browserOrderLocator)
        .set({ detailUrl: `${PAGE}-newer` });
      edited = await everything();
      await expect(back()).rejects.toThrow("locator URL changed");
      expect(await everything()).toEqual(edited);
    });

    it("unwinds with an itemization of the same purchase", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { itemize, savePage } = await repairRun(home, target);
      const before = await records();
      const page = saved(await savePage());
      const items = applied(await itemize());
      const link = saved(await savePage({ requestKey: "again" }));
      const back = ({ receiptRef }: { receiptRef: string }) =>
        undoWrite(home, target.id, receiptRef);
      // The number it filled is part of what both later receipts restore.
      await expect(back(page)).rejects.toThrow(link.receiptRef);
      await back(link);
      await expect(back(page)).rejects.toThrow(items.receiptRef);
      await back(items);
      expect(await lines(target.id)).toMatchObject([{ basis: "allocation" }]);
      await back(page);
      const { purchases, allocations, links: restored } = await records();
      expect({ purchases, allocations, restored }).toEqual({
        purchases: before.purchases,
        allocations: before.allocations,
        restored: before.links,
      });
    });

    it("keeps the number when the purchase moved to another store", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { savePage } = await repairRun(home, target);
      const page = saved(await savePage());
      const elsewhere = await insert(ctx.db, "vendor", {
        name: "Synthetic replacement",
      });
      await updatePurchase(
        ctx.db,
        parseShortcodeFor("purchase", target.shortcode),
        { vendorId: parseShortcodeFor("vendor", elsewhere.shortcode) },
        ctx.actor,
      );
      const moved = await everything();
      await expect(undoWrite(home, target.id, page.receiptRef)).rejects.toThrow(
        "moved to another vendor",
      );
      expect(await everything()).toEqual(moved);
    });

    it.each(["# test-1001", "test-1001", ORDER])(
      "unwinds an itemization and two pages in order (%s)",
      async (orderId) => {
        const home = await household();
        const target = await bankPurchase(home);
        const { itemize, savePage } = await repairRun(home, target);
        const items = applied(await itemize());
        const first = saved(await savePage({ orderId }));
        const second = saved(await savePage({ orderId, requestKey: "two" }));
        const back = ({ receiptRef }: { receiptRef: string }) =>
          undoWrite(home, target.id, receiptRef);
        await expect(back(items)).rejects.toThrow(second.receiptRef);
        await expect(back(first)).rejects.toThrow(second.receiptRef);
        await back(second);
        await expect(back(items)).rejects.toThrow(first.receiptRef);
        await back(first);
        await back(items);
        expect((await stateOf(target.id)).purchases).toMatchObject([
          { orderId: null },
        ]);
        expect(await links()).toEqual([]);
      },
    );

    it("unwinds a page saved while the itemization was being read", async () => {
      const home = await household();
      const target = await bankPurchase(home);
      await saveLink(home, target.id);
      const { itemize, savePage } = await repairRun(home, target);
      let pageRef = "";
      const items = applied(
        await itemize(
          {},
          {},
          {
            read: async () => {
              pageRef = saved(await savePage()).receiptRef;
              return readingOf();
            },
          },
        ),
      );
      await expect(undoWrite(home, target.id, pageRef)).rejects.toThrow(
        items.receiptRef,
      );
      await undoWrite(home, target.id, items.receiptRef);
      await undoWrite(home, target.id, pageRef);
      expect((await stateOf(target.id)).purchases).toMatchObject([
        { orderId: null },
      ]);
    });

    describe("next to a change an older report applied", () => {
      /** Fill the number, or save its link, as an older report did. */
      const older = async (
        home: Household,
        active: Awaited<ReturnType<typeof repairRun>>["run"],
        target: { id: PurchaseId; shortcode: string },
        change: "number" | "link",
      ) => {
        const onTarget = eq(purchase.id, target.id);
        const [before] = await q()
          .select({ orderId: purchase.orderId, notes: purchase.notes })
          .from(purchase)
          .where(onTarget);
        const verifiedAt = new Date();
        if (change === "number")
          await q().update(purchase).set({ orderId: ORDER }).where(onTarget);
        else await saveLink(home, target.id, { verifiedAt });
        const code = parseShortcodeFor("purchase", target.shortcode);
        const proposalId = await storeOlderRepair(
          ctx.db,
          active,
          { purchaseId: target.id },
          [
            {
              kind: "update_purchase_metadata",
              purchaseShortcode: code,
              ...(change === "number"
                ? { orderId: ORDER }
                : { orderLocatorUrl: PAGE }),
              undo: {
                purchaseShortcode: code,
                vendorId: home.vendor.id,
                before: before!,
                after: { ...before, orderId: ORDER },
                ...(change === "link" && {
                  orderKey: `order:${ORDER}`,
                  before: {
                    ...before,
                    locatorDetailUrl: null,
                    locatorVerifiedAt: null,
                    locatorPurchaseId: null,
                    locatorOrderId: null,
                    locatorExisted: false,
                  },
                  after: {
                    ...before,
                    locatorDetailUrl: PAGE,
                    locatorVerifiedAt: verifiedAt.toISOString(),
                    locatorPurchaseId: target.id,
                    locatorOrderId: ORDER,
                  },
                }),
              },
            },
          ],
        );
        return () =>
          undoBrowserRepairProposal(
            ctx.db,
            ctx.actor,
            home.party,
            active.shortcode,
            { proposalId },
          );
      };

      it("undoes an itemization only after the older link on its number", async () => {
        const home = await household();
        const target = await bankPurchase(home);
        const active = await repairRun(home, target);
        const items = applied(await active.itemize());
        const back = await older(home, active.run, target, "link");
        await expect(
          undoWrite(home, target.id, items.receiptRef),
        ).rejects.toThrow(`order link saved in ${active.run.shortcode}`);
        expect(await back()).toMatchObject({ undoneCount: 1 });
        expect(await links()).toEqual([]);
        await undoWrite(home, target.id, items.receiptRef);
        expect(await stateOf(target.id)).toMatchObject({
          purchases: [{ orderId: null }],
        });
      });

      it.each([false, true])(
        "undoes the older number only after the page that needs it (itemized: %s)",
        async (itemized) => {
          const home = await household();
          const target = await bankPurchase(home);
          await saveLink(home, target.id);
          const active = await repairRun(home, target);
          const before = await records();
          const back = await older(home, active.run, target, "number");
          const items = itemized ? applied(await active.itemize()) : null;
          const page = saved(await active.savePage());
          const booked = await records();
          for (const { receiptRef } of items ? [page, items] : [page]) {
            expect(await back()).toMatchObject({
              undoneCount: 0,
              messages: [expect.stringContaining(receiptRef)],
            });
            await undoWrite(home, target.id, receiptRef);
          }
          expect(booked.purchases).toMatchObject([{ orderId: ORDER }]);
          expect(await back()).toMatchObject({ undoneCount: 1 });
          const { purchases, links: restored } = await records();
          expect({ purchases, restored }).toEqual({
            purchases: before.purchases,
            restored: before.links,
          });
        },
      );
    });
  });
});
