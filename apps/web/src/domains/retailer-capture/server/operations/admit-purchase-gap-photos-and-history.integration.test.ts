import {
  browserCommandObservation,
  browserPageReference,
  type BrowserCommandObservation,
  type PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  type ImageShortcode,
  type LedgerPartyId,
  type RunShortcode,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { purchaseRepairContextMcpResult } from "@cubby/schemas/purchase-agent-services";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, sql } from "drizzle-orm";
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
import {
  productionImageStoragePorts,
  stageBrowserUploads,
} from "~/domains/image/server/repo/image-storage";
import {
  BrowserCommandSignal,
  browserRepairExtension,
} from "~/domains/purchase-agent/server/service/browser-tools";
import { runServicesFor } from "~/domains/purchase-import/server/operations/agent-services";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import { shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import { setCfEnv } from "~/server/cf-env";
import * as mediaStore from "~/server/clients/s3";
import {
  browserAgentCommand,
  browserOrderLocator,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityAttachment,
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  image,
  product,
  purchase,
  run,
  runOperation,
  vendor as vendorTable,
} from "~/server/db/schema";
import { readRecordWorkQueueWith } from "~/server/generic/work-queue/repo/work-queue";

import { claimAsExtraction } from "../policy/ai-receipt-extraction";
import { reserveBrowserMedia } from "../repo/media-reservations";
import { PURCHASE_REPAIR_PICK } from "../repo/purchase-repair-priority";
import { admitPurchaseGap } from "./admit-purchase-gap";
import {
  discardSyntheticAdmission,
  purchaseGapFixture,
  ORIGIN,
  pageOf,
  today,
  HOST,
} from "./admit-purchase-gap.fixtures";
import { readBrowserCommand } from "./browser-command-lifecycle";
import {
  loadPurchaseRepairContext,
  startPurchaseRepairRun,
} from "./browser-repair";
import type { ActiveGrant } from "./capture-endpoint";
import { itemizePurchase } from "./itemize-purchase";
import { YES } from "./itemize-purchase.fixtures";
import { undoRepairWrite } from "./save-order-page";
import { saveProductCover } from "./save-product-cover";

// Every member, store, order number and page here is synthetic.
describe("a repair Run that Cubby starts by itself", () => {
  const ctx = withTestDb();
  const {
    readyToItemize,
    visit,
    claimed,
    report,
    q,
    load,
    finish,
    claimNext,
    itemLines,
    pay,
    readPage,
    orderOf,
    pastCheck,
    found,
    household,
    partnerOf,
    receiptMail,
  } = purchaseGapFixture(ctx);

  beforeEach(() =>
    setCfEnv(
      fromPartial<Env>({
        MEDIA_BUCKET: {
          delete: async () => undefined,
        },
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
    describe("the photo of an item it saved", () => {
      const MUG = `${ORIGIN}/products/pine-mug`;
      const TRAY = `${ORIGIN}/products/oak-tray`;
      const LINKS = [
        ["Pine mug", MUG],
        ["Oak tray", TRAY],
      ] as const;
      type Links = readonly (readonly [label: string, href: string])[];

      /** Read its order page again, now that its items are saved. */
      async function readAgain(
        {
          home,
          code,
          text,
        }: Pick<
          Awaited<ReturnType<typeof readyToItemize>>,
          "home" | "code" | "text"
        >,
        links: Links = LINKS,
        orderId = "SYN-1001",
      ) {
        await visit(code, pageOf(orderId), "reread");
        const command = await claimed(home.primary);
        await report(home.primary, command, {
          text,
          links: links.map(([label, href], i) => ({
            ref: `l${i}`,
            label,
            href,
            kind: "other",
          })),
        });
        return browserPageReference(command.id);
      }
      /** Give each saved item a Product without a photo. */
      async function stock() {
        for (const [name] of LINKS) {
          const { id } = await insert(ctx.db, "product", { name });
          await q()
            .update(expense)
            .set({ productId: parseEntityId("product", id) })
            .where(eq(expense.name, name));
        }
      }
      /** A Run whose items are saved, each with a Product. */
      async function savedItems(links?: Links) {
        const ready = await readyToItemize();
        expect(await ready.itemize()).toMatchObject({ status: "applied" });
        await stock();
        return { ...ready, orderPageRef: await readAgain(ready, links) };
      }
      const photo = (stagedMediaKey: ImageShortcode) => ({
        ref: "i1",
        src: `${MUG}.png`,
        alt: "Pine mug",
        width: 24,
        height: 24,
        stagedMediaKey,
      });
      async function stage({ primary }: { primary: ActiveGrant }) {
        const uploads = await stageBrowserUploads(ctx.db, [
          { contentType: "image/png", byteLength: 67 },
        ]);
        await reserveBrowserMedia(ctx.db, primary, uploads);
        return uploads[0]!;
      }
      const isStaged = async ({ id }: { id: string }) =>
        (await q().$count(image, sql`${image.id} = ${id}`)) === 1;

      it("comes from the listing its order page links, and can be undone", async () => {
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMIAAAAUgBR9yHZtwAAAABJRU5ErkJggg==",
          "base64",
        );
        const get = async () => new Response(new Uint8Array(png));
        const storage = productionImageStoragePorts.objectStorage;
        vi.spyOn(mediaStore, "getS3ObjectRange").mockImplementation(get);
        vi.spyOn(storage, "getObject").mockImplementation(get);
        vi.spyOn(storage, "upload").mockResolvedValue(undefined);
        vi.spyOn(storage, "deleteObject").mockResolvedValue(undefined);
        vi.spyOn(runFeature, "runStructuredFeature").mockResolvedValue({
          verdict: "product_photo",
        });
        const { home, target, code, enter, orderPageRef } = await savedItems();
        expect(await visit(code, MUG, "follow")).toMatchObject({
          status: "queued",
        });
        const command = await claimed(home.primary);
        expect(command).toMatchObject({ url: MUG });
        expect(command.skipImages).toBeUndefined();
        const sent = await stage(home);
        await report(home.primary, command, {
          kind: "page",
          title: "Pine mug",
          text: "Deliver to a synthetic address",
          links: [{ ref: "l1", label: "More", href: TRAY, kind: "other" }],
          images: [photo(sent.imageId)],
          truncated: true,
        });
        expect(await isStaged(sent)).toBe(true);
        const { id } = await load(code);
        const read = async (forMember = false) =>
          (
            await readBrowserCommand(
              ctx.db,
              id,
              { commandId: command.id },
              forMember,
            )
          ).observation;
        expect(await read()).toMatchObject({
          title: "Pine mug",
          text: "",
          links: [],
          images: [{ stagedMediaKey: sent.imageId }],
        });

        const lines = () =>
          q()
            .select({ id: expense.id, cost: expense.cost })
            .from(expense)
            .where(notDeleted(expense))
            .orderBy(expense.id);
        const before = await lines();
        const [mug] = await q()
          .select({ code: product.shortcode, id: product.id })
          .from(product)
          .where(eq(product.name, "Pine mug"));
        const covers = () =>
          q().$count(
            entityAttachment,
            and(
              eq(entityAttachment.entityId, mug!.id),
              notDeleted(entityAttachment),
            ),
          );
        const purchaseShortcode = parseShortcodeFor(
          "purchase",
          target.shortcode,
        );
        const result = await saveProductCover(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          enter,
          {
            requestKey: "cover",
            purchaseShortcode,
            productShortcode: parseShortcodeFor("product", mug!.code),
            pageRef: await browserPageReference(command.id),
            orderPageRef,
            coverKey: sent.imageId,
          },
        );
        if (result.status !== "applied") throw new Error(result.detail);
        expect(await covers()).toBe(1);
        // The page stays readable for its member, also once the Run is over.
        await finish(code);
        expect(await read(true)).toMatchObject({ title: "Pine mug" });

        await undoRepairWrite(ctx.db, ctx.actor, home.party.id, {
          purchaseShortcode,
          receiptRef: result.receiptRef,
        });
        expect(await covers()).toBe(0);
        expect(await lines()).toEqual(before);
      });

      it("waits until its items are saved and its order page links them", async () => {
        const ready = await readyToItemize();
        const open = () => visit(ready.code, MUG, "follow");
        expect(await open()).toMatchObject({ status: "refused" });
        await ready.itemize();
        expect(await open()).toMatchObject({ status: "refused" });
        await readAgain(ready);
        // No Product yet, so none lacks a photo.
        expect(await open()).toMatchObject({ status: "refused" });
        await stock();
        expect(await open()).toMatchObject({ status: "queued" });
      });

      const MARKET = "https://market.store.example/products/pine-mug";
      it.each<[string, string, Links]>([
        ["another store's page", MARKET, [["Pine mug", MARKET]]],
        [
          "a page on no known store",
          "https://elsewhere.example/pine-mug",
          [["Pine mug", "https://elsewhere.example/pine-mug"]],
        ],
        [
          "one of two listings for a title",
          MUG,
          [...LINKS, ["Pine mug", `${MUG}-2`]],
        ],
        [
          "a listing two items share",
          MUG,
          [
            ["Pine mug", MUG],
            ["Oak tray", MUG],
          ],
        ],
        [
          "another item's link",
          `${MUG}-rack`,
          [["Pine mug rack", `${MUG}-rack`]],
        ],
        ["a page nothing links", `${ORIGIN}/products/other`, LINKS],
      ])("is never looked for on %s", async (_name, url, links) => {
        await insert(ctx.db, "vendor", {
          name: "Synthetic market",
          website: new URL(MARKET).origin,
          browserDomains: [new URL(MARKET).hostname],
        });
        const { code } = await savedItems(links);
        for (const kind of ["read", "follow", "reread"] as const)
          expect(await visit(code, url, kind)).toMatchObject({
            status: "refused",
          });
      });

      it("is not looked for when the Product has one", async () => {
        const { home, code } = await savedItems();
        const queued = await visit(code, MUG, "follow");
        expect(queued).toMatchObject({ status: "queued" });
        const [mug] = await q()
          .select({ id: product.id })
          .from(product)
          .where(eq(product.name, "Pine mug"));
        const cover = await insert(ctx.db, "image", {
          key: "synthetic/cover.png",
          filename: "cover.png",
          size: 67,
          contentType: "image/png",
          sha256: await sha256Hex("cover"),
          status: "UPLOADED",
        });
        await q()
          .insert(entityAttachment)
          .values({
            entityKind: "product",
            entityId: mug!.id,
            imageId: parseEntityId("image", cover.id),
            purpose: "item",
          });
        // Also when the photo came after the page was asked for.
        expect((await claimNext(home.primary)).command).toBeNull();
        expect(await visit(code, MUG, "follow")).toMatchObject({
          status: "refused",
        });
        expect(await visit(code, TRAY, "follow")).toMatchObject({
          status: "queued",
        });
      });

      it.each<[string, Partial<BrowserCommandObservation>]>([
        ["led elsewhere", { finalUrl: `${ORIGIN}/products` }],
        ["is an order", { kind: "order" }],
        [
          "asks for a sign-in",
          { challenge: { detected: true, reason: "login_required" } },
        ],
      ])(
        "is given up for good when its page %s, and the items stay",
        async (_name, page) => {
          const { home, code } = await savedItems();
          const before = await itemLines();
          await visit(code, MUG, "follow");
          const command = await claimed(home.primary);
          const sent = await stage(home);
          expect(
            await report(home.primary, command, {
              kind: "product",
              images: [photo(sent.imageId)],
              ...page,
            }),
          ).toMatchObject({ status: "failed" });
          expect(await isStaged(sent)).toBe(false);
          expect(await visit(code, MUG, "follow")).toMatchObject({
            status: "refused",
          });
          expect(await load(code)).toMatchObject({ status: "running" });
          expect(await itemLines()).toBe(before);
          await finish(code);
          expect(await home.admit()).toBeNull();
        },
      );

      /** A page the Run opens asks for a sign-in. Then a second order is paid. */
      async function askedToSignIn(url: string, kind: "follow" | "reread") {
        const { home, code, card } = await savedItems();
        await visit(code, url, kind);
        await report(home.primary, await claimed(home.primary), {
          challenge: { detected: true, reason: "login_required" },
        });
        // It opens no second listing either way.
        expect(await visit(code, TRAY, "follow")).toMatchObject({
          status: "refused",
        });
        const reread = await visit(code, pageOf("SYN-1001"), "reread");
        await finish(code);
        const next = await home.order("SYN-1002", { daysAgo: 2 });
        await pay(home, next, next.date!, card);
        const work = await readRecordWorkQueueWith(
          ctx.db,
          workQueueComposition(),
          {
            memberPartyId: home.party.id,
            memberOnly: true,
            id: next.shortcode,
          },
        );
        const item = work.items.find(({ key }) =>
          key.startsWith("purchase-missing-items:"),
        );
        return {
          home,
          next,
          reread: reread.status,
          needsSignIn: item?.reason.startsWith("Needs sign-in"),
        };
      }

      it("stops no order when its listing asks for a sign-in, only listings", async () => {
        const { home, next, ...after } = await askedToSignIn(MUG, "follow");
        expect(after).toEqual({ reread: "queued", needsSignIn: false });
        const orderId = "SYN-1002";
        const second = await readPage(home, next, next.date!, {
          ending: "4242",
          tip: 0,
          printed: "Visa ending in 4242 $20.00",
          orderId,
        });
        expect(await second.itemize()).toMatchObject({ status: "applied" });
        await stock();
        await readAgain({ ...second, home }, LINKS, orderId);
        const open = async () =>
          (await visit(second.code, MUG, "follow")).status;
        expect(await open()).toBe("refused");
        // What ends a stop for orders ends this one.
        const order = await orderOf(second.code);
        await pastCheck(home.primary, home.profile, order, found);
        expect(await open()).toBe("queued");
      });

      it("stops with the orders when an order page asks for a sign-in", async () => {
        const { home, reread, needsSignIn } = await askedToSignIn(
          pageOf("SYN-1001"),
          "reread",
        );
        expect({ reread, needsSignIn }).toEqual({
          reread: "refused",
          needsSignIn: true,
        });
        expect(await home.admit()).toBeNull();
      });

      it("takes no more than three listings", async () => {
        const { home, code } = await savedItems();
        await visit(code, TRAY, "follow");
        const { id } = await claimed(home.primary);
        const [asked] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, id));
        await q()
          .insert(browserAgentCommand)
          .values({
            ...asked!,
            id: crypto.randomUUID(),
            url: `${TRAY}-1`,
            status: "failed" as const,
          });
        const third = await visit(code, MUG, "follow");
        expect(third).toMatchObject({ status: "queued" });
        await q()
          .update(browserAgentCommand)
          .set({ url: `${TRAY}-2`, status: "failed" })
          .where(eq(browserAgentCommand.url, MUG));
        expect(await visit(code, MUG, "follow")).toMatchObject({
          status: "refused",
          reason: expect.stringContaining("at most 3 listings"),
        });
      });
    });

    describe("searching an order history", () => {
      const LIST = `${ORIGIN}/orders`;
      const KNOWN = "SYN-0500";
      /** An order from before any day the purchases here can be of. */
      const OLD = "SYN-0400";
      const provingText = (anchorDay = today()) => `Order ${KNOWN}
Order placed ${shiftPlainDate(anchorDay, -5)}
Grand total $45.00
Payment method
Visa ending in 4242 $45.00`;
      /** A purchase the bank recorded, with no order number. */
      async function unnumbered(
        home: Awaited<ReturnType<typeof household>>,
        amount = 2000n,
        daysAgo = 1,
        itemized?: { orderId: string },
      ) {
        const day = shiftPlainDate(today(), -daysAgo);
        const bought = await insert(ctx.db, "purchase", {
          displayLabel: "Synthetic store",
          date: day,
          vendorId: home.vendor.id,
          vendorAccountId: home.account.id,
          itemizationExpectation: "required",
          statedTotal: amount,
          ...itemized,
        });
        const [known] = await q().select().from(financialAccount).limit(1);
        const card =
          known ??
          (await insert(ctx.db, "financialAccount", {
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
          }));
        const charge = await seedBankTransaction(ctx.db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount,
          transactionDate: day,
          postedDate: day,
          merchant: home.vendor.name,
        });
        await insert(ctx.db, "expense", {
          purchaseId: bought.id,
          name: home.vendor.name,
          cost: amount,
          date: day,
          lineBasis: itemized ? "item_line" : "allocation",
          lineKind: "principal",
          costType: "materials",
          trade: "other",
          economicRole: "vendor",
        });
        await q().insert(financialTransactionAllocation).values({
          transactionId: charge.id,
          purchaseId: bought.id,
          amountMinor: amount,
        });
        return parseShortcodeFor("purchase", bought.shortcode);
      }
      /** An itemized order whose saved page proved the login before. */
      async function knownOrder(home: Awaited<ReturnType<typeof household>>) {
        const known = await unnumbered(home, 4500n, 5, { orderId: KNOWN });
        const [row] = await q()
          .select({ id: purchase.id })
          .from(purchase)
          .where(eq(purchase.shortcode, known));
        const url = pageOf(KNOWN);
        await q()
          .insert(browserOrderLocator)
          .values({
            ledgerPartyId: home.party.id,
            vendorId: home.vendor.id,
            purchaseId: row!.id,
            orderKey: `order:${KNOWN}`,
            verifiedAt: new Date(),
            detailUrl: url,
          });
        const earlier = await insert(ctx.db, "run", {
          actorUserId: ctx.actor.userId,
          actorName: "Synthetic member",
          actorEmail: "",
          actorLedgerPartyShortcode: home.party.shortcode,
          actorLedgerPartyName: home.party.name,
          actorLedgerPartyKind: "person",
          ledgerPartyId: home.party.id,
          purpose: "purchase_repair",
          coordinatorModel: coordinatorModelFor("purchase_repair"),
          trigger: "manual",
          status: "completed",
        });
        await q()
          .insert(browserAgentCommand)
          .values({
            runId: earlier.id,
            ledgerPartyId: home.party.id,
            userId: ctx.actor.userId,
            generation: "earlier",
            piTaskId: "earlier",
            kind: "read",
            url,
            expectedHost: HOST,
            status: "completed",
            expiresAt: new Date(),
            completedAt: new Date(),
            observation: browserCommandObservation.parse({
              url,
              finalUrl: url,
              origin: ORIGIN,
              title: "Order details",
              kind: "order",
              headings: [],
              text: provingText(),
              tables: [],
              identifiers: {},
              links: [],
              images: [],
              challenge: { detected: false },
              truncated: false,
              observedAt: new Date().toISOString(),
            }),
          });
      }
      async function searchable(proven = true) {
        const home = await household();
        await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
        if (proven) await knownOrder(home);
        await home.order(OLD, { daysAgo: 20 });
        await q()
          .update(vendorTable)
          .set({
            agentHints: {
              ordersListUrl: LIST,
              pagination: null,
              orderLinkPattern: null,
              notes: [],
            },
          })
          .where(eq(vendorTable.id, home.vendor.id));
        return home;
      }
      async function searching(proven = true) {
        const home = await searchable(proven);
        const bought = await unnumbered(home);
        return { home, bought, code: await home.admit() };
      }

      it("records the purchases that share a boosted history search", async () => {
        const home = await searchable();
        const shared = await unnumbered(home);
        const admitBoosted = () =>
          admitPurchaseGap(ctx.db, home.primary, new Date(), "boosted");
        expect(await admitBoosted()).toBeNull();

        const raised = await unnumbered(home, 2500n);
        await mutateWorkPriority(ctx.db, ctx.actor, home.party.id, {
          id: raised,
          check: "purchase_itemization",
          intent: "boost",
          reason: "Synthetic priority",
          revision: null,
        });
        await home.order("SYN-1002");
        await home.payAll();
        const found = await load(await admitBoosted());
        expect(found.input).toMatchObject({
          search: {
            wanted: [
              expect.objectContaining({ purchaseShortcode: raised }),
              expect.objectContaining({ purchaseShortcode: shared }),
            ],
          },
        });
        const [receipt] = await q()
          .select({ result: runOperation.result })
          .from(runOperation)
          .where(
            and(
              eq(runOperation.runId, found.id),
              eq(runOperation.kind, PURCHASE_REPAIR_PICK),
            ),
          );
        expect(receipt?.result).toMatchObject({
          outcome: { id: raised, check: "purchase_itemization" },
          incidental: [{ id: shared, check: "purchase_itemization" }],
        });
      });
      /** The browser reads the page of the known order. */
      async function readKnown(
        grant: ActiveGrant,
        code: RunShortcode | null,
        page: Partial<BrowserCommandObservation> = {},
      ) {
        await visit(code, pageOf(KNOWN));
        const command = await claimed(grant);
        await report(grant, command, { text: provingText(), ...page });
        const [stored] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, command.id));
        return stored!;
      }
      /** The browser reads a page of the history that lists these orders. */
      async function readList(
        grant: ActiveGrant,
        code: RunShortcode | null,
        orders: string[],
        url = LIST,
        address = pageOf,
        change: (
          page: Pick<BrowserCommandObservation, "text" | "links">,
        ) => Partial<BrowserCommandObservation> = (page) => page,
      ) {
        if (url === LIST) await readKnown(grant, code);
        await visit(code, url, url === LIST ? "read" : "follow");
        const next = `?page=${Number(new URL(url).searchParams.get("page") ?? 1) + 1}`;
        const command = await claimed(grant);
        expect(command.skipImages).toBe(true);
        const shown = {
          text: orders
            .map((id) => `Order ${id}\n$${id === "SYN-1001" ? 20 : 99}.00`)
            .join("\n"),
          links: [
            ...orders.map((id) => ({
              ref: id,
              label: id,
              href: address(id),
              kind: "order" as const,
            })),
            ...[next, `${next}&variant=old`, "/../account"].map((to, i) => ({
              ref: `n${i}`,
              label: "Next",
              href: to.startsWith("?") ? LIST + to : `${ORIGIN}/account`,
              kind: "other" as const,
            })),
          ],
        };
        await report(grant, command, {
          kind: "order_list",
          title: "Your orders",
          visibleOrders: orders.map((orderId) => ({
            orderId,
            linkRef: orderId,
          })),
          ...shown,
          ...change(shown),
          images: [
            {
              ref: "i1",
              src: `${ORIGIN}/cup.png`,
              alt: "Cup",
              width: 9,
              height: 9,
            },
          ],
        });
        const [stored] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, command.id));
        return stored!;
      }
      const host = (id: Parameters<typeof runServicesFor>[2]) =>
        runServicesFor(
          fromPartial<Env>({
            HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
          }),
          { waitUntil: () => {} },
          id,
        );
      const lead = (
        code: RunShortcode | null,
        leads: { purchaseShortcode: string; orderId: string }[],
      ) =>
        load(code).then((row) =>
          host(row.id).saveBrowserRepairProposal({
            generation: row.dispatchEventId!,
            proposalId: crypto.randomUUID(),
            piTaskId: "synthetic",
            proposal: {
              summary: "Searched",
              findings: [],
              leads: leads.map((one) => ({
                ...one,
                purchaseShortcode: parseShortcodeFor(
                  "purchase",
                  one.purchaseShortcode,
                ),
              })),
            },
          }),
        );
      const savedLeads = async () =>
        (await q().select().from(browserRepairProposal)).map(({ proposal }) =>
          proposal.leads?.map(({ orderId }) => orderId),
        );
      /** The next day, as a history is searched once a day. */
      const nextDay = (days = 1) =>
        q()
          .update(run)
          .set({
            createdAt: sql`${run.createdAt} - ${days}::int * interval '1 day'`,
            // The key of a search names its day.
            clientKey: sql`${run.clientKey} ||
              CASE WHEN ${run.input}->'search' IS NULL THEN '' ELSE '-earlier' END`,
          })
          .where(eq(run.trigger, "scheduled"));

      /** The member starts a Run at the account. */
      const startOwn = (
        home: Awaited<ReturnType<typeof household>>,
        mode: "investigate" | "repair" = "investigate",
      ) =>
        startPurchaseRepairRun(
          ctx.db,
          { userId: ctx.actor.userId, name: "Synthetic member", email: null },
          {
            ...home.party,
            shortcode: parseShortcodeFor("ledgerParty", home.party.shortcode),
          },
          {
            vendorAccountShortcode: parseShortcodeFor(
              "vendorAccount",
              home.account.shortcode,
            ),
            mode,
          },
        );

      it("reads the history's own pages, and starts a repair on the order it found", async () => {
        const { home, bought, code } = await searching();
        const { input } = await load(code);
        expect(input).toMatchObject({
          targetKind: "vendor_account",
          mode: "investigate",
          includedOnly: true,
          initialUrl: pageOf(KNOWN),
          search: {
            history: LIST,
            wanted: [{ purchaseShortcode: bought, total: 20, cards: ["4242"] }],
          },
        });
        const refused = { status: "refused" };
        // The login has to be proved before any page of the history.
        expect(await visit(code, LIST)).toMatchObject(refused);
        expect(await visit(code, `${LIST}?page=2`, "follow")).toMatchObject(
          refused,
        );
        const stored = await readList(home.primary, code, ["SYN-1001"]);
        expect(stored.observation).toMatchObject({ images: [] });
        expect(stored.observation?.links.map(({ href }) => href)).toEqual([
          pageOf("SYN-1001"),
          `${LIST}?page=2`,
        ]);
        for (const url of [
          pageOf("SYN-1001"),
          `${ORIGIN}/`,
          `${LIST}?page=3`,
          `${LIST}?page=2&variant=old`,
        ])
          for (const kind of ["read", "follow"] as const)
            expect(await visit(code, url, kind)).toMatchObject(refused);
        await readList(home.primary, code, ["SYN-0900", OLD], `${LIST}?page=2`);

        await lead(code, [
          { purchaseShortcode: bought, orderId: "SYN-1001" },
          // Neither a made-up order nor another purchase is kept.
          { purchaseShortcode: bought, orderId: "SYN-7777" },
          { purchaseShortcode: "PUR-ZZZZ", orderId: "SYN-0900" },
        ]);
        expect(await savedLeads()).toEqual([["SYN-1001"]]);
        await finish(code);
        // A lead is no number: only the order's own page can prove it.
        const [row] = await q()
          .select({ orderId: purchase.orderId })
          .from(purchase)
          .where(eq(purchase.shortcode, bought));
        expect(row?.orderId).toBeNull();
        const repair = await load(await home.admit());
        expect(repair.input).toMatchObject({
          purchaseShortcode: bought,
          initialUrl: pageOf("SYN-1001"),
          admission: { orderNumber: "SYN-1001" },
        });
      });

      it("opens five pages of a history at most", async () => {
        const { home, code } = await searching();
        const page = (n: number) => (n === 1 ? LIST : `${LIST}?page=${n}`);
        for (const n of [1, 2, 3, 4, 5])
          expect(
            await readList(home.primary, code, [`SYN-010${n}`], page(n)),
          ).toMatchObject({ status: "completed" });
        expect(await visit(code, page(6), "follow")).toMatchObject({
          status: "refused",
          reason: expect.stringContaining("limit (6)"),
        });
      });

      it("searches a history once a day, and again only for new facts", async () => {
        const { home, bought, code } = await searching();
        await readList(home.primary, code, ["SYN-1001"]);
        await finish(code);
        expect(await home.admit()).toBeNull();
        await nextDay();
        expect(await home.admit()).toBeNull();

        const later = await unnumbered(home, 3500n);
        const next = await home.admit();
        const { input } = await load(next);
        expect(input).toMatchObject({
          search: { wanted: [{ purchaseShortcode: later, total: 35 }] },
        });
        expect(JSON.stringify(input)).not.toContain(bought);
        await finish(next);
        await unnumbered(home, 4500n);
        expect(await home.admit()).toBeNull();
      });

      it.each(["two orders for one purchase", "one order for two"])(
        "starts nothing on %s",
        async (what) => {
          const { home, bought, code } = await searching();
          await readList(home.primary, code, ["SYN-1001", "SYN-1002", OLD]);
          if (what === "one order for two") {
            const row = await load(code);
            const other = await unnumbered(home, 2000n);
            const input = row.input as PurchaseRepairRunInput;
            if (input.targetKind !== "vendor_account" || !input.search)
              throw new Error("Not a search");
            await q()
              .update(run)
              .set({
                input: {
                  ...input,
                  search: {
                    ...input.search,
                    wanted: [
                      ...input.search.wanted,
                      { ...input.search.wanted[0]!, purchaseShortcode: other },
                    ],
                  },
                },
              })
              .where(eq(run.id, row.id));
            await lead(code, [
              { purchaseShortcode: bought, orderId: "SYN-1001" },
              { purchaseShortcode: other, orderId: "SYN-1001" },
            ]);
          } else
            await lead(code, [
              { purchaseShortcode: bought, orderId: "SYN-1001" },
              { purchaseShortcode: bought, orderId: "SYN-1002" },
            ]);
          expect((await savedLeads())[0]).toHaveLength(2);
          await finish(code);
          expect(await home.admit()).toBeNull();
        },
      );

      it("ends at an order of another member's account, and saves no lead", async () => {
        const { home, bought, code } = await searching();
        const partner = await partnerOf(home);
        await insert(ctx.db, "purchase", {
          date: today(),
          displayLabel: "Synthetic order",
          vendorId: home.vendor.id,
          vendorAccountId: partner.account.id,
          orderId: "SYN-2002",
          itemizationExpectation: "required",
        });
        await readList(home.primary, code, ["SYN-1001"]);
        const seen = await readList(
          home.primary,
          code,
          ["SYN-2002"],
          `${LIST}?page=2`,
        );
        expect(seen).toMatchObject({
          status: "failed",
          errorCode: "other_login",
          observation: null,
        });
        expect(await visit(code, LIST, "reread")).toMatchObject({
          status: "refused",
        });
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        expect(await savedLeads()).toEqual([[]]);
        await finish(code);

        // Nothing is searched there while the browser may have that login. A
        // repair still proves itself, as it does without any search.
        await nextDay();
        await unnumbered(home, 3500n);
        expect(await home.admit()).toBeNull();
        const numbered = await unnumbered(home, 2500n);
        await q()
          .update(purchase)
          .set({ orderId: "SYN-1003" })
          .where(eq(purchase.shortcode, numbered));
        const repair = await home.admit();
        expect((await load(repair)).input).toMatchObject({
          purchaseShortcode: numbered,
        });
        await finish(repair);
        expect(await home.admit()).toBeNull();
        await nextDay(30);
        expect((await load(await home.admit())).input).toHaveProperty("search");
      });

      it("drops what it found before it met another member's login", async () => {
        const { home, bought, code } = await searching();
        const partner = await partnerOf(home);
        await insert(ctx.db, "purchase", {
          date: today(),
          displayLabel: "Synthetic order",
          vendorId: home.vendor.id,
          vendorAccountId: partner.account.id,
          orderId: "SYN-2002",
          itemizationExpectation: "required",
        });
        await readList(home.primary, code, ["SYN-1001", OLD]);
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        await finish(code);
        const total = (statedTotal: bigint) =>
          q()
            .update(purchase)
            .set({ statedTotal })
            .where(eq(purchase.shortcode, bought));
        // The lead waits while the purchase has another total.
        await total(2100n);
        await nextDay();
        const next = await home.admit();
        await readList(home.primary, next, ["SYN-2002"]);
        await finish(next);
        await total(2000n);
        expect(await home.admit()).toBeNull();
        await q()
          .update(browserAgentCommand)
          .set({ errorCode: null })
          .where(eq(browserAgentCommand.errorCode, "other_login"));
        expect((await load(await home.admit())).input).toMatchObject({
          initialUrl: pageOf("SYN-1001"),
        });
      });

      it("starts nothing on a number a list shows, without a payment", async () => {
        const { home, code } = await searching();
        const unpaid = await home.order("SYN-1003");
        const seen = await readList(home.primary, code, ["SYN-1003", OLD]);
        expect(seen).toMatchObject({
          status: "completed",
          observation: {
            visibleOrders: expect.arrayContaining([
              expect.objectContaining({ orderId: "SYN-1003" }),
            ]),
          },
        });
        await lead(code, [
          { purchaseShortcode: unpaid.shortcode, orderId: "SYN-1003" },
        ]);
        expect(await savedLeads()).toEqual([[]]);
        await finish(code);
        expect(await home.admit()).toBeNull();
      });

      const more = (...pages: number[]) =>
        pages.map((n) => ({
          ref: `m${n}`,
          label: `${n}`,
          href: `${LIST}?page=${n}`,
          kind: "other" as const,
        }));
      type Change = NonNullable<Parameters<typeof readList>[5]>;
      const linking =
        (...pages: number[]): Change =>
        (page) => ({
          links: [
            ...page.links.filter(({ kind }) => kind === "order"),
            ...more(...pages),
          ],
        });
      const pricing =
        (from: string, to: string): Change =>
        (page) => ({ text: page.text.replaceAll(from, to) });
      const FOUND = "SYN-1001";
      it.each<[string, boolean, string[], number[], Change?]>([
        ["reaches an older order", true, [FOUND, OLD], []],
        ["reaches one on its second page", true, [FOUND], [2]],
        ["has no further page", false, [FOUND], [], linking()],
        ["ends before the purchase's dates", false, [FOUND], []],
        ["shows an older order only above it", false, [OLD, FOUND], []],
        ["is cut off", false, [FOUND, OLD], [], () => ({ truncated: true })],
        ["had a page left out", false, [FOUND], [3], linking(2, 3)],
        // Page 1 is the second page of a list that counts from 0.
        ["had its page 1 left out", false, [FOUND], [2], linking(1, 2)],
        [
          "links back to its start as page 1",
          true,
          [FOUND],
          [2],
          // Only the second page links to a third.
          ({ links }) =>
            links.some(({ href }) => href === `${LIST}?page=3`)
              ? { links: [...links, ...more(1)] }
              : {},
        ],
        ["had every page read", true, [FOUND], [1, 2], linking(1, 2)],
        [
          "prints the total again",
          false,
          [FOUND, "SYN-1002", OLD],
          [],
          pricing("99", "20"),
        ],
        [
          "prints the total again on another page",
          false,
          [FOUND],
          [2],
          pricing("99", "20"),
        ],
        [
          "does not print the total",
          false,
          [FOUND, OLD],
          [],
          pricing("20", "21"),
        ],
        [
          "has the same total in a table",
          true,
          [FOUND, OLD],
          [],
          () => ({ tables: [{ rows: [[FOUND, "$20.00"]] }] }),
        ],
      ])(
        "takes a lead only from a list that settles it: it %s",
        async (_name, kept, orders, pages, change) => {
          const { home, bought, code } = await searching();
          await readList(home.primary, code, orders, LIST, pageOf, change);
          for (const n of pages)
            await readList(
              home.primary,
              code,
              n === 1 ? orders : [OLD],
              `${LIST}?page=${n}`,
              pageOf,
              change,
            );
          await lead(code, [{ purchaseShortcode: bought, orderId: FOUND }]);
          expect(await savedLeads()).toEqual([kept ? [FOUND] : []]);
        },
      );

      it("drops an order that may be another purchase's from before the list", async () => {
        const { home, bought, code } = await searching();
        await discardSyntheticAdmission(ctx.db, eq(run.shortcode, code!));
        // The list reaches back 20 days, and this one may be of 27 days ago.
        const early = await unnumbered(home, 2000n, 20);
        const both = await home.admit();
        await readList(home.primary, both, ["SYN-1001", OLD]);
        await lead(both, [
          { purchaseShortcode: bought, orderId: "SYN-1001" },
          { purchaseShortcode: early, orderId: "SYN-1001" },
        ]);
        expect(await savedLeads()).toEqual([[]]);
      });

      /** Pay the purchase with a card held by one member and lent to others. */
      async function payWith(
        home: Awaited<ReturnType<typeof household>>,
        bought: string,
        whose: "shared" | "another member's",
      ) {
        const partner = await partnerOf(home);
        const everyone = await insert(ctx.db, "ledgerParty", {
          kind: "household",
          name: "Synthetic household",
        });
        const card = await insert(ctx.db, "financialAccount", {
          name: "Synthetic second card",
          identity: { kind: "credit_card", network: "visa" },
          ledgerPartyId: everyone.id,
          primaryCardholderId: partner.party.id,
          authorizedUsers:
            whose === "shared"
              ? [
                  {
                    ledgerPartyId: parseShortcodeFor(
                      "ledgerParty",
                      home.party.shortcode,
                    ),
                    validFrom: null,
                    validTo: null,
                  },
                ]
              : [],
          cardNumbers: [
            {
              last4: "5555",
              kind: "primary",
              validFrom: null,
              validTo: null,
              note: null,
            },
          ],
        });
        await q().execute(sql`UPDATE ${financialTransaction} t
          SET "accountId" = ${card.id} FROM ${financialTransactionAllocation} a, ${purchase} p
          WHERE a."transactionId" = t.id AND p.id = a."purchaseId" AND p.shortcode = ${bought}`);
        return { card, partner };
      }
      /** The repair of a lead reads the order's page and saves its items. */
      async function fill(
        home: Awaited<ReturnType<typeof household>>,
        bought: string,
        from: "its page" | "a mail" = "its page",
      ) {
        const code = await home.admit();
        const active = await load(code);
        await visit(code, pageOf("SYN-1001"));
        const command = await claimed(home.primary);
        const day = shiftPlainDate(today(), -1);
        const text = `Order SYN-1001
Order placed ${day}
Pine mug
Qty: 1
$20.00
Grand total $20.00
Payment method
Visa ending in 5555 $20.00`;
        await report(home.primary, command, { text });
        const order = {
          orderId: "SYN-1001",
          orderedAt: day,
          currency: "USD",
          total: 20,
          subtotal: null,
          lines: [
            {
              title: "Pine mug",
              amount: 20,
              quantity: 1,
              unit: null,
              unitPrice: null,
            },
          ],
          charges: [],
          payments: [
            {
              tender: "card" as const,
              label: "Visa ending in 5555",
              amount: 20,
              cardLastFour: "5555",
            },
          ],
          refunds: [],
          tenderNotes: [],
          tender: "single_payment" as const,
          confidence: "high" as const,
          warnings: [],
          answers: YES,
        };
        const result = await itemizePurchase(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          (db, work) =>
            withTransactionDatabase(db, (tx) =>
              work(tx, {
                runId: active.id,
                generation: active.dispatchEventId!,
              }),
            ),
          {
            requestKey: "first",
            purchaseShortcode: parseShortcodeFor("purchase", bought),
            ...(from === "a mail"
              ? {
                  emailShortcode: await receiptMail(
                    home,
                    (
                      await q()
                        .select({ id: purchase.id })
                        .from(purchase)
                        .where(eq(purchase.shortcode, bought))
                    )[0]!.id,
                    text,
                  ),
                }
              : { pageRef: await browserPageReference(command.id) }),
            order,
          },
          {
            read: async () => ({
              order: claimAsExtraction(order),
              model: "synthetic-reader",
            }),
          },
        );
        const [row] = await q()
          .select({ orderId: purchase.orderId })
          .from(purchase)
          .where(eq(purchase.shortcode, bought));
        return { result, orderId: row?.orderId };
      }

      it.each(["shared", "another member's"] as const)(
        "fills a purchase it found an order for on this card: %s",
        async (whose) => {
          const { home, bought, code } = await searching();
          await readList(home.primary, code, ["SYN-1001", OLD]);
          await lead(code, [
            { purchaseShortcode: bought, orderId: "SYN-1001" },
          ]);
          await finish(code);
          // Whose card it is may be learned after the search.
          await payWith(home, bought, whose);
          expect(await fill(home, bought)).toMatchObject(
            whose === "shared"
              ? { result: { status: "applied" }, orderId: "SYN-1001" }
              : {
                  result: { status: "refused", reason: "needs_member" },
                  orderId: null,
                },
          );
        },
      );

      it("fills a purchase it found an order for from no mail", async () => {
        const { home, bought, code } = await searching();
        await readList(home.primary, code, ["SYN-1001", OLD]);
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        await finish(code);
        await payWith(home, bought, "shared");
        expect(await fill(home, bought, "a mail")).toMatchObject({
          result: { status: "refused", reason: "needs_member" },
          orderId: null,
        });
      });

      it("searches for no purchase that another member paid or made", async () => {
        const { home, bought, code } = await searching();
        const again = () =>
          discardSyntheticAdmission(ctx.db, eq(run.trigger, "scheduled"));
        await again();
        const { card, partner } = await payWith(
          home,
          bought,
          "another member's",
        );
        expect(await home.admit()).toBeNull();
        const pin = (purchaserOverrideId: LedgerPartyId | null) =>
          q()
            .update(purchase)
            .set({ purchaserOverrideId })
            .where(eq(purchase.shortcode, bought));
        await q()
          .update(financialAccount)
          .set({ primaryCardholderId: home.party.id })
          .where(eq(financialAccount.id, card.id));
        await pin(partner.party.id);
        expect(await home.admit()).toBeNull();
        await pin(null);
        const dated = (day: string | null) =>
          q()
            .update(financialTransaction)
            .set({ status: "pending", transactionDate: day, postedDate: null })
            .where(eq(financialTransaction.accountId, card.id));
        await dated(null);
        expect(await home.admit()).toBeNull();
        await dated(shiftPlainDate(today(), -1));
        expect((await load(await home.admit())).input).toHaveProperty("search");
        expect(code).not.toBeNull();
      });

      it("gives way to its member's own Run at the account", async () => {
        const { home, code } = await searching();
        await visit(code, pageOf(KNOWN));
        const open = await claimed(home.primary);
        const own = await startOwn(home);
        expect(await load(own.runShortcode)).toMatchObject({
          status: "running",
          trigger: "manual",
        });
        expect(await load(code)).toMatchObject({ status: "cancelled" });
        await report(home.primary, open, { text: provingText() }).catch(
          () => undefined,
        );
        const [late] = await q()
          .select()
          .from(browserAgentCommand)
          .where(eq(browserAgentCommand.id, open.id));
        expect(late?.observation).toBeNull();
        // Only a search gives way.
        await expect(startOwn(home, "repair")).rejects.toThrow(
          /Another Run is active/u,
        );
      });

      it("searches nothing without a saved history", async () => {
        const home = await household();
        await knownOrder(home);
        await unnumbered(home);
        expect(await home.admit()).toBeNull();
      });

      it("searches nothing without a known order whose page proves the login", async () => {
        const { home, code } = await searching(false);
        expect(code).toBeNull();
        await knownOrder(home);
        await q()
          .update(purchase)
          .set({ orderId: "SYN-0501" })
          .where(eq(purchase.orderId, KNOWN));
        expect(await home.admit()).toBeNull();
        await q()
          .update(purchase)
          .set({ orderId: KNOWN })
          .where(eq(purchase.orderId, "SYN-0501"));
        expect(await home.admit()).not.toBeNull();
      });

      it.each<
        [string, (anchorDay: string) => Partial<BrowserCommandObservation>]
      >([
        [
          "another card",
          (day) => ({ text: provingText(day).replaceAll("4242", "1111") }),
        ],
        [
          "no card",
          (day) => ({
            text: provingText(day).replaceAll(" ending in 4242", ""),
          }),
        ],
        [
          "another total",
          (day) => ({ text: provingText(day).replaceAll("45.00", "25.00") }),
        ],
        [
          "another day",
          (day) => ({
            text: provingText(day).replace(
              shiftPlainDate(day, -5),
              shiftPlainDate(day, -30),
            ),
          }),
        ],
        [
          "another order",
          (day) => ({ text: provingText(day).replaceAll(KNOWN, "SYN-9999") }),
        ],
        ["a list of orders", () => ({ kind: "order_list" as const })],
      ])(
        "reads no order history when the known order shows %s",
        async (_name, buildPage) => {
          const anchorDay = today();
          const { home, code } = await searching();
          expect(
            await readKnown(home.primary, code, buildPage(anchorDay)),
          ).toMatchObject({
            status: "failed",
            errorCode: "login_unproven",
            observation: null,
          });
          expect(await visit(code, LIST)).toMatchObject({ status: "refused" });
          await finish(code);
          // It stops nothing else.
          expect(await home.admit()).toBeNull();
          const numbered = await unnumbered(home, 3500n);
          await q()
            .update(purchase)
            .set({ orderId: "SYN-1003" })
            .where(eq(purchase.shortcode, numbered));
          const repair = await home.admit();
          expect((await load(repair)).input).toMatchObject({
            purchaseShortcode: numbered,
          });
          await finish(repair);
          await nextDay();
          expect(await home.admit()).toBeNull();
        },
      );

      it("reads no order history when another member uses the known order's card", async () => {
        const { home, code } = await searching();
        const partner = await partnerOf(home);
        await q()
          .update(financialAccount)
          .set({
            authorizedUsers: [
              {
                ledgerPartyId: parseShortcodeFor(
                  "ledgerParty",
                  partner.party.shortcode,
                ),
                validFrom: null,
                validTo: null,
              },
            ],
          });
        expect(await readKnown(home.primary, code)).toMatchObject({
          status: "failed",
          errorCode: "login_unproven",
        });
      });

      it.each([
        ["did not reach its list", "30 days"],
        ["did not reach its list", "its member starts a Run there"],
        ["failed", "30 days"],
        ["failed", "its member starts a Run there"],
        ["cancelled", "its member starts a Run there"],
        ["found nothing", "its member starts a Run there"],
      ])(
        "searches an account again, where a search %s, after %s",
        async (ended, what) => {
          const { home, bought, code } = await searching();
          if (ended === "did not reach its list")
            await readKnown(home.primary, code, { text: "Your account" });
          else await readList(home.primary, code, ["SYN-0900", OLD]);
          await finish(
            code,
            ended === "failed" || ended === "cancelled" ? ended : undefined,
          );
          await nextDay(29);
          // One that found nothing says nothing of a purchase it did not have.
          if (ended !== "found nothing") await unnumbered(home, 3500n);
          expect(await home.admit()).toBeNull();
          if (what === "30 days") await nextDay(2);
          else await finish((await startOwn(home)).runShortcode);
          expect((await load(await home.admit())).input).toMatchObject({
            search: {
              wanted: expect.arrayContaining([
                expect.objectContaining({ purchaseShortcode: bought }),
              ]),
            },
          });
        },
      );

      it.each(["timeout", "other_login"] as const)(
        "preserves the shared history budget after an older search ends with %s",
        async (errorCode) => {
          const home = await searchable();
          await unnumbered(home, 2000n, 45);
          const historical = await admitPurchaseGap(
            ctx.db,
            home.primary,
            undefined,
            "historical",
          );
          expect((await load(historical)).input).toHaveProperty("search");
          await readKnown(home.primary, historical);
          await q()
            .update(browserAgentCommand)
            .set({ status: "failed", errorCode })
            .where(eq(browserAgentCommand.runId, (await load(historical)).id));
          await finish(historical, "failed");

          const recent = await unnumbered(home);
          expect(
            await admitPurchaseGap(ctx.db, home.primary, undefined, "current"),
          ).toBeNull();
          await nextDay();
          const current = await admitPurchaseGap(
            ctx.db,
            home.primary,
            undefined,
            "current",
          );
          const recentSearch = expect.objectContaining({
            search: expect.objectContaining({
              wanted: [expect.objectContaining({ purchaseShortcode: recent })],
            }),
          });
          expect(current && (await load(current)).input).toEqual(
            errorCode === "other_login" ? null : recentSearch,
          );
        },
      );

      it("reads no order history after a sign-in page, and says so", async () => {
        const { home, code } = await searching();
        expect(
          await readKnown(home.primary, code, {
            challenge: { detected: true, reason: "login_required" },
          }),
        ).toMatchObject({ errorCode: "login_required", observation: null });
        expect(await visit(code, LIST)).toMatchObject({ status: "refused" });
      });

      it("drops a lead when the payment or date changes, or a newer search finds none", async () => {
        const { home, bought, code } = await searching();
        const change = (set: Partial<typeof purchase.$inferInsert>) =>
          q().update(purchase).set(set).where(eq(purchase.shortcode, bought));
        await readList(home.primary, code, ["SYN-1001", OLD]);
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        await finish(code);
        await change({ statedTotal: 2100n });
        expect(await home.admit()).toBeNull();
        await change({ statedTotal: 2000n, date: shiftPlainDate(today(), -2) });
        expect(await home.admit()).toBeNull();
        await nextDay();
        const again = await home.admit();
        expect((await load(again)).input).toHaveProperty("search");
        await lead(again, []);
        await finish(again);
        await change({ date: shiftPlainDate(today(), -1) });
        expect(await home.admit()).toBeNull();
        // Without the newer search the first lead would hold again.
        await discardSyntheticAdmission(ctx.db, eq(run.shortcode, again!));
        expect((await load(await home.admit())).input).toMatchObject({
          initialUrl: pageOf("SYN-1001"),
        });
      });

      it("starts nothing on one order found for two purchases by two addresses", async () => {
        const { home, bought, code } = await searching();
        await readList(home.primary, code, ["SYN-1001", OLD]);
        await lead(code, [{ purchaseShortcode: bought, orderId: "SYN-1001" }]);
        await finish(code);
        // The repair of the first purchase fails.
        await finish(await home.admit());
        await nextDay();
        const other = await unnumbered(home, 2000n);
        const next = await home.admit();
        await readList(
          home.primary,
          next,
          ["SYN-1001", OLD],
          LIST,
          (id) => `${ORIGIN}/account/orders/${id}`,
        );
        await lead(next, [{ purchaseShortcode: other, orderId: "SYN-1001" }]);
        expect(await savedLeads()).toEqual([["SYN-1001"], ["SYN-1001"]]);
        await finish(next);
        expect(await home.admit()).toBeNull();
      });

      it("searches past 100 previously tried purchases in daily batches of 50", async () => {
        const { home, bought, code } = await searching();
        await discardSyntheticAdmission(ctx.db, eq(run.shortcode, code!));
        for (let i = 0; i < 100; i++)
          await unnumbered(home, 3000n + BigInt(i), 0);
        const wanted = async (from: RunShortcode | null) => {
          const input = (await load(from)).input as PurchaseRepairRunInput;
          if (input.targetKind !== "vendor_account") throw new Error("Wrong");
          return input.search?.wanted.map((one) => one.purchaseShortcode);
        };
        for (const _ of [0, 1]) {
          const newest = await home.admit();
          const batch = await wanted(newest);
          expect(batch).toHaveLength(50);
          expect(batch).not.toContain(bought);
          await readList(home.primary, newest, ["SYN-1001"]);
          await finish(newest);
          await nextDay();
        }
        expect(await wanted(await home.admit())).toEqual([bought]);
      });

      it("brings a lead from the store's list to a repair through Pi's own tools", async () => {
        const { home, bought, code } = await searching();
        const { id, dispatchEventId } = await load(code);
        const faux = fauxProvider();
        const models = createModels();
        models.setProvider(faux.provider);
        const registry = createRegistry();
        const services = host(id);
        registry.install(
          browserRepairExtension({
            unattended: true,
            services: () => services,
            generationFor: async () => dispatchEventId!,
            loadContext: async () =>
              purchaseRepairContextMcpResult.parse(
                await loadPurchaseRepairContext(ctx.db, id),
              ),
          }),
        );
        const results: string[] = [];
        const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
          fauxAssistantMessage(fauxToolCall(name, args), {
            stopReason: "toolUse",
          });
        type Turn = { messages: readonly unknown[] };
        const after =
          (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
          (request: Turn) => {
            results.push(JSON.stringify(request.messages.at(-1)));
            return call(name, args);
          };
        faux.setResponses([
          () => call("inspect_target_purchase", {}),
          after("browser_read", { reason: "Prove the login" }),
          after("browser_read", { url: LIST, reason: "Read the history" }),
          after("propose_purchase_repair", {
            summary: "One order fits",
            findings: [],
            leads: [{ purchaseShortcode: bought, orderId: "SYN-1001" }],
          }),
        ]);
        const pi = await Harness.open(
          new MemoryStorage(),
          { models, registry },
          BACKGROUND_CONTEXT,
        );
        try {
          const root = await pi.root(BACKGROUND_CONTEXT);
          await root.configure(
            {
              model: {
                provider: faux.provider.id,
                modelId: faux.getModel().id,
              },
            },
            BACKGROUND_CONTEXT,
          );
          const submitted = await root.submit(
            { type: "input", content: "Search" },
            BACKGROUND_CONTEXT,
          );
          const pages = {
            [pageOf(KNOWN)]: { text: provingText() },
            [LIST]: {
              kind: "order_list" as const,
              text: `Order SYN-1001\n$20.00\nOrder ${OLD}\n$99.00`,
              visibleOrders: ["SYN-1001", OLD].map((orderId) => ({
                orderId,
                linkRef: orderId,
              })),
              links: ["SYN-1001", OLD].map((id) => ({
                ref: id,
                label: id,
                href: pageOf(id),
                kind: "order" as const,
              })),
            },
          };
          for (const [url, page] of Object.entries(pages)) {
            const command = await vi.waitFor(
              async () => claimed(home.primary),
              { timeout: 3_000, interval: 20 },
            );
            expect(command.url).toBe(url);
            await report(home.primary, command, page);
            const [row] = await q()
              .select({ piTaskId: browserAgentCommand.piTaskId })
              .from(browserAgentCommand)
              .where(eq(browserAgentCommand.id, command.id));
            await pi.commit(
              (tx) =>
                tx.signal(
                  Number(row!.piTaskId) as TaskId,
                  BrowserCommandSignal,
                  command.id,
                  { commandId: command.id, status: "completed" },
                ),
              BACKGROUND_CONTEXT,
            );
          }
          expect((await submitted.wait(BACKGROUND_CONTEXT)).status).toBe(
            "done",
          );
        } finally {
          await pi.close(BACKGROUND_CONTEXT);
        }
        expect(results[0]).toContain(bought);
        expect(results[0]).toContain(LIST);
        expect(results[2]).toContain("SYN-1001");
        expect(await savedLeads()).toEqual([["SYN-1001"]]);
        await finish(code);
        expect((await load(await home.admit())).input).toMatchObject({
          purchaseShortcode: bought,
          initialUrl: pageOf("SYN-1001"),
          admission: { orderNumber: "SYN-1001" },
        });
      });
    });
  });
});
