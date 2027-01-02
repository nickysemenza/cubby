import type {
  BrowserClipInput,
  BrowserClipOut,
} from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type ImageShortcode,
} from "@cubby/schemas/identifiers";
import { eq, inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createPendingImageRecord } from "~/domains/image/server/repo/image";
import { productionImageStoragePorts } from "~/domains/image/server/repo/image-storage";
import {
  browserAgentCommand,
  browserMediaReservation,
  browserOrderLocator,
} from "~/server/db/browser-companion-schema";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  expense,
  image,
  purchase,
  run,
  sourceOrderObservation,
} from "~/server/db/schema";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";

import { resolveBrowserInstance, revokeMemberGrant } from "../repo/grants";
import {
  enrichSavedOrder,
  matchSavedOrder,
  type SavedOrder,
} from "./book-saved-order";
import {
  BROWSER_INSTANCE_HEADER,
  createCaptureHandlers,
  type ActiveGrant,
} from "./capture-endpoint";
import { captureDepsForDatabase } from "./capture-routes";
import {
  DAY,
  HOST,
  type Household,
  ORDER,
  pageText,
  readingOf,
} from "./itemize-purchase.fixtures";
import { savedOrderPage } from "./saved-order-page";
import { savedPageFixture } from "./saved-page.fixtures";

// Every member, store, order, item and amount here is synthetic.
describe("an order page Capture sends", () => {
  const ctx = withTestDb();
  const {
    q,
    household,
    bankPurchase,
    repairRun,
    applied,
    grantOf,
    save,
    queued,
    inEnv,
  } = savedPageFixture(ctx);
  beforeEach(() => {
    queued.mockClear();
    vi.spyOn(
      productionImageStoragePorts.objectStorage,
      "deleteObject",
    ).mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  const clipOf = (over: Partial<BrowserClipInput> = {}): BrowserClipInput => ({
    destination: "order",
    trigger: "manual",
    orderId: ORDER,
    pageUrl: `https://${HOST}/orders/1001`,
    title: "Order details",
    compactText: pageText(),
    ...over,
  });

  async function browser() {
    const home = await household();
    const instance = crypto.randomUUID();
    const resolved = await resolveBrowserInstance(
      ctx.db,
      ctx.actor.userId,
      instance,
      { autoRegister: true },
    );
    if (resolved.kind !== "active") throw new Error("No browser");
    const grant: ActiveGrant = {
      grantId: resolved.grant.id,
      member: { userId: ctx.actor.userId, ledgerPartyId: home.party.id },
      memberName: "Synthetic member",
      deviceLabel: "Synthetic browser",
    };
    const model = vi.fn(async () => null);
    const { clip } = createCaptureHandlers(
      captureDepsForDatabase(
        ctx.db,
        { classifyPage: async () => null, extractProduct: model },
        { authenticateSession: async () => ctx.actor },
      ),
    );
    const send = async (over: Partial<BrowserClipInput> = {}) => {
      const response = await inEnv(async () =>
        clip.POST({
          params: {},
          request: new Request("https://cubby.example.test/api/capture/clip", {
            method: "POST",
            headers: {
              [BROWSER_INSTANCE_HEADER]: instance,
              origin: PINNED_CHROME_EXTENSION_ORIGIN,
              "content-type": "application/json",
            },
            body: JSON.stringify(clipOf(over)),
          }),
        }),
      );
      return {
        status: response.status,
        body: (await response.json()) as BrowserClipOut & { error?: string },
      };
    };
    /** An upload this browser holds, as `media-upload` leaves it. */
    const photo = async () => {
      const created = await createPendingImageRecord(ctx.db, {
        key: crypto.randomUUID(),
        filename: "photo.png",
        size: 67,
        contentType: "image/png",
      });
      await q()
        .insert(browserMediaReservation)
        .values({
          imageId: created.id,
          grantId: grant.grantId,
          ...grant.member,
          contentType: "image/png",
          byteLength: 67,
        });
      return parseShortcodeFor("image", created.shortcode);
    };
    return { home, grant, model, send, photo };
  }
  const released = async (...keys: ImageShortcode[]) => {
    const rows = await q()
      .select({
        shortcode: image.shortcode,
        consumedAt: browserMediaReservation.consumedAt,
      })
      .from(browserMediaReservation)
      .innerJoin(image, eq(image.id, browserMediaReservation.imageId))
      .where(inArray(image.shortcode, keys));
    const held = new Set(
      rows.flatMap(({ shortcode, consumedAt }) =>
        consumedAt ? [] : [shortcode],
      ),
    );
    return keys.filter((key) => !held.has(key));
  };
  const rowWith = (stagedMediaKey: ImageShortcode) => ({
    evidenceDoc: {
      blocks: [
        {
          id: "b1",
          text: "Pine mug Qty: 2 $12.00",
          groupId: "g1",
          linkIds: ["L1"],
          imageIds: ["I1"],
        },
      ],
      links: [{ id: "L1", href: `https://${HOST}/p/pine-mug`, groupId: "g1" }],
      images: [
        {
          id: "I1",
          url: `https://${HOST}/img/pine-mug.png`,
          groupId: "g1",
          stagedMediaKey,
        },
      ],
    },
  });
  const written = async () => ({
    purchases: await q().$count(purchase),
    expenses: await q().$count(expense),
    observations: await q().$count(sourceOrderObservation),
  });

  describe("starting its Run", () => {
    it.each([
      ["manual", "member"],
      ["passive", "passive"],
    ] as const)(
      "gives a %s visit one Run and writes nothing itself",
      async (trigger, authority) => {
        const { model, send } = await browser();
        const first = await send({ trigger });
        expect(first).toMatchObject({
          status: 200,
          body: { stage: "captured", entity: null, reviewReasons: [] },
        });
        const [started] = await q().select().from(run);
        expect(started).toMatchObject({
          shortcode: first.body.runShortcode,
          purpose: "purchase_repair",
          input: {
            targetKind: "saved_page",
            page: "order",
            authority,
            targets: [],
          },
        });
        const [seed] = await q().select().from(browserAgentCommand);
        expect(seed!.observation).toMatchObject({
          kind: "order",
          text: pageText(),
        });
        // The same page again, from a retry or a second visit, joins it.
        expect((await send({ trigger })).body.runShortcode).toBe(
          started!.shortcode,
        );
        expect(await q().$count(run)).toBe(1);
        expect(queued).toHaveBeenCalledOnce();
        expect(model).not.toHaveBeenCalled();
        expect(await written()).toEqual({
          purchases: 0,
          expenses: 0,
          observations: 0,
        });
      },
    );

    it("may change only the Purchase its member picked, of this store", async () => {
      const { home, send } = await browser();
      const known = await bankPurchase(home, { orderId: ORDER });
      const targetPurchaseId = parseShortcodeFor("purchase", known.shortcode);
      const targetsOf = async (runShortcode?: string) => {
        const [row] = await q()
          .select({ input: run.input })
          .from(run)
          .where(eq(run.shortcode, runShortcode!));
        return (row!.input as { targets: { purchaseShortcode: string }[] })
          .targets;
      };
      const found = await send();
      expect(found.body.entity?.shortcode).toBe(known.shortcode);
      expect(await targetsOf(found.body.runShortcode)).toEqual([]);
      const picked = await send({ targetPurchaseId });
      expect(await targetsOf(picked.body.runShortcode)).toEqual([
        { purchaseId: known.id, purchaseShortcode: known.shortcode },
      ]);

      const runs = await q().$count(run);
      const elsewhere = { pageUrl: "https://other.example/orders/1001" };
      expect(await send({ ...elsewhere, targetPurchaseId })).toMatchObject({
        status: 409,
      });
      expect(
        await send({
          targetPurchaseId: parseShortcodeFor("purchase", "PUR-ZZZZ"),
        }),
      ).toMatchObject({ status: 404 });
      expect(await q().$count(run)).toBe(runs);
    });

    it("holds a page of an unknown store and refuses a disabled browser", async () => {
      const { grant, send, photo } = await browser();
      const key = await photo();
      expect(
        await send({
          pageUrl: "https://nobody.example/orders/1001",
          ...rowWith(key),
        }),
      ).toMatchObject({
        status: 200,
        body: { stage: "needs_review", reviewReasons: ["vendor_unknown"] },
      });
      expect(await released(key)).toEqual([key]);
      await revokeMemberGrant(ctx.db, ctx.actor.userId, grant.grantId);
      expect(await send()).toMatchObject({ status: 401 });
      expect(await q().$count(run)).toBe(0);
    });

    it("starts from a www address", async () => {
      const { send } = await browser();
      expect(
        await send({ pageUrl: `https://www.${HOST}/orders/1001` }),
      ).toMatchObject({ status: 200 });
    });
  });

  describe("handing over its photos", () => {
    it("leaves a row's photo to the Run and releases every other upload", async () => {
      const { send, photo } = await browser();
      const [row, loose] = [await photo(), await photo()];
      const sent = { ...rowWith(row), stagedMediaKeys: [loose] };
      expect(await send(sent)).toMatchObject({ status: 200 });
      expect(await released(row, loose)).toEqual([loose]);

      // A second visit joins the Run, which keeps the photo it has.
      const again = await photo();
      await send(rowWith(again));
      await send(rowWith(row));
      expect(await released(row, again)).toEqual([again]);
      expect(await q().$count(run)).toBe(1);
    });

    it("releases every photo when no Run started", async () => {
      const { send, photo } = await browser();
      const key = await photo();
      expect(
        await send({
          trigger: "passive",
          compactText: `${pageText()}\nOrder # TEST-2002`,
          ...rowWith(key),
        }),
      ).toMatchObject({ status: 409 });
      expect(await released(key)).toEqual([key]);
      expect(await q().$count(run)).toBe(0);
    });

    it("keeps the passive order's positioned row and releases loose uploads", async () => {
      const { send, photo } = await browser();
      const [key, loose] = [await photo(), await photo()];
      expect(
        await send({
          trigger: "passive",
          ...rowWith(key),
          stagedMediaKeys: [loose],
        }),
      ).toMatchObject({ status: 200 });
      const [seed] = await q().select().from(browserAgentCommand);
      expect(seed!.observation).toMatchObject({
        identifiers: { pageKey: expect.any(String) },
        links: [{ ref: "L1.g1" }],
        images: [{ ref: "I1.g1", stagedMediaKey: key }],
        positions: [{ ref: "L1.g1" }, { ref: "I1.g1" }],
      });
      expect(await released(key, loose)).toEqual([loose]);
    });
  });

  describe("matching what its Run verified", () => {
    const FINGERPRINT = "a".repeat(64);
    const savedOf = async (
      home: Household,
      over: Partial<SavedOrder> = {},
      clip: Partial<BrowserClipInput> = {},
    ): Promise<SavedOrder> => ({
      authority: "member",
      page: await savedOrderPage(clipOf(clip)),
      fingerprint: FINGERPRINT,
      printedCards: ["4242"],
      order: readingOf().order,
      runId: parseEntityId("run", (await save(await grantOf(home))).runId),
      ...over,
    });

    it("is one write with its caller's, and nothing after a refusal", async () => {
      const { home, grant } = await browser();
      await bankPurchase(home, { orderId: ORDER });
      const saved = await savedOf(home);
      const before = await written();
      await expect(
        withMoneyLock(ctx.db, async (tx) => {
          const match = await matchSavedOrder(tx, ctx.actor, grant, saved);
          expect(match).toMatchObject({ kind: "matched", reviewReasons: [] });
          throw new Error("the caller's own refusal");
        }),
      ).rejects.toThrow("the caller's own refusal");
      expect(await written()).toEqual(before);
      expect(await q().$count(browserOrderLocator)).toBe(0);

      await revokeMemberGrant(ctx.db, ctx.actor.userId, grant.grantId);
      await expect(
        matchSavedOrder(ctx.db, ctx.actor, grant, saved),
      ).rejects.toMatchObject({ code: "grant_revoked" });
      expect(await written()).toEqual(before);
    });

    it("finds the same Purchase each time, and leaves its money to the Run", async () => {
      const { home, grant } = await browser();
      const known = await bankPurchase(home, { orderId: ORDER });
      const saved = await savedOf(home);
      const before = await written();
      for (let visit = 0; visit < 2; visit++)
        expect(
          await matchSavedOrder(ctx.db, ctx.actor, grant, saved),
        ).toMatchObject({
          kind: "matched",
          purchaseId: known.id,
          purchaseShortcode: known.shortcode,
          observationId: null,
          reviewReasons: [],
        });
      // Nothing that settlement tried out is left, the order's evidence included.
      expect(await written()).toEqual(before);
      expect(
        await q()
          .select({
            purchaseId: browserOrderLocator.purchaseId,
            fingerprint: browserOrderLocator.receiptFingerprint,
          })
          .from(browserOrderLocator),
      ).toEqual([{ purchaseId: known.id, fingerprint: `v3:${FINGERPRINT}` }]);
    });

    it("keeps what verification left open as one held copy without money", async () => {
      const { home, grant } = await browser();
      await bankPurchase(home, { orderId: ORDER });
      const before = await written();
      const { dispute, ...saved } = await savedOf(
        home,
        { dispute: "unclear_evidence" },
        { canonicalUrl: `https://${HOST}/orders/canonical` },
      );
      const held = await matchSavedOrder(ctx.db, ctx.actor, grant, {
        ...saved,
        dispute: dispute!,
      });
      expect(held).toMatchObject({
        kind: "held",
        purchaseId: null,
        reviewReasons: ["unclear_evidence"],
      });
      const [copy] = await q().select().from(sourceOrderObservation);
      expect(copy).toMatchObject({
        id: held.observationId,
        extraction: {
          // Its amounts are in dispute, so not even a release can book them.
          status: "unreadable",
          browserReviewHold: {
            aliases: expect.arrayContaining(
              saved.page.identifiers.aliases!.split(" "),
            ),
          },
        },
      });
      // A clean reading later does not book past the member.
      expect(
        await matchSavedOrder(ctx.db, ctx.actor, grant, saved),
      ).toMatchObject({
        kind: "held",
        observationId: held.observationId,
        reviewReasons: ["existing_browser_hold"],
      });
      expect(await written()).toEqual({
        ...before,
        observations: before.observations + 1,
      });
    });

    it.each<[string, Partial<SavedOrder>, Partial<BrowserClipInput>, string]>([
      [
        "another order than its page",
        { order: readingOf({ orderId: "TEST-2002" }).order },
        {},
        "identity_mismatch",
      ],
      [
        "an unknown store",
        {},
        { pageUrl: "https://nobody.example/orders/1001" },
        "vendor_unknown",
      ],
      ["no items", { order: readingOf({ lines: [] }).order }, {}, "no_lines"],
      [
        "no currency",
        { order: readingOf({ currency: null }).order },
        {},
        "missing_currency",
      ],
      [
        "links for an order without items",
        { enrichOnly: true },
        {},
        "not_itemized",
      ],
    ])("records nothing for %s", async (_, over, clip, reason) => {
      const { home, grant } = await browser();
      const before = await written();
      expect(
        await matchSavedOrder(
          ctx.db,
          ctx.actor,
          grant,
          await savedOf(home, over, clip),
        ),
      ).toMatchObject({
        kind: "unrecorded",
        observationId: null,
        reviewReasons: [reason],
      });
      expect(await written()).toEqual(before);
    });

    it("adds links on a first unattended visit to a booked order, and no money", async () => {
      const { home, grant, photo } = await browser();
      const known = await bankPurchase(home, { orderId: ORDER });
      const { itemize } = await repairRun(home, known);
      applied(await itemize());
      // Booked before Cubby remembered visits.
      await q().delete(browserOrderLocator);
      const page = await savedOrderPage(clipOf(rowWith(await photo())));
      const { order } = readingOf();
      const saved = await savedOf(home, {
        authority: "passive",
        page: {
          ...page,
          images: page.images.map((one) => ({ ...one, stagedMediaKey: null })),
        },
        order: {
          ...order,
          orderedAt: DAY,
          lines: order.lines.map((line, at) =>
            at === 0
              ? { ...line, sourceBlockIds: ["b1"], productLinkId: "L1" }
              : line,
          ),
        },
      });
      const before = await written();
      const match = await matchSavedOrder(ctx.db, ctx.actor, grant, saved);
      expect(match).toMatchObject({
        kind: "enrich",
        lines: [{ productUrl: `https://${HOST}/p/pine-mug` }, {}],
      });
      // Remembered with the links, so a failure in between tries again.
      expect(await q().$count(browserOrderLocator)).toBe(0);
      expect(
        await enrichSavedOrder(
          ctx.db,
          ctx.actor,
          grant,
          match,
          {
            enter: async () => {
              throw new Error("No item has a Product to write to.");
            },
            requestKey: "items",
            pageRef: "page_synthetic",
            commandId: "synthetic-command",
          },
          { pageUrl: saved.page.finalUrl },
        ),
      ).toMatchObject({ linkedProductsCount: 0 });
      expect(await q().$count(browserOrderLocator)).toBe(1);
      expect(await written()).toEqual(before);
    });
  });
});
