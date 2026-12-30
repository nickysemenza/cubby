import type { BrowserClipOut } from "@cubby/schemas/browser-companion";
import type { ProductId, PurchaseId } from "@cubby/schemas/identifiers";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPendingImageRecord } from "~/domains/image/server/repo/image";
import { productionImageStoragePorts } from "~/domains/image/server/repo/image-storage";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import * as mediaStore from "~/server/clients/s3";
import {
  browserCompanionGrant,
  browserMediaReservation,
  browserProductEvidence,
} from "~/server/db/browser-companion-schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityAttachment,
  entityExternalId,
  expense,
  financialTransactionAllocation,
  product,
  productCatalogLookup,
  productCoverLookup,
  purchase,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";

import { resolveBrowserInstance } from "../repo/grants";
import {
  productsByEvidence,
  recordProductEvidence,
} from "../repo/product-evidence";
import { readUndoableWrites } from "../repo/repair-writes";
import {
  BROWSER_INSTANCE_HEADER,
  PINNED_CHROME_EXTENSION_ORIGIN,
} from "./capture-endpoint";
import { bookingCaptureHandlers } from "./clip-booking.fixtures";
import { undoRepairWrite } from "./save-order-page";

type Line = {
  title: string;
  quantity?: number;
  unit?: string;
  amount: number;
  sku?: string;
  productUrl?: string;
  imageUrl?: string;
  stagedMediaKey?: string;
};

// Every member, Vendor, order number, item and amount here is synthetic.
describe("Sibling retailer captures and observed Products", () => {
  const ctx = withTestDb();
  afterEach(() => void vi.restoreAllMocks());

  async function setup() {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic member",
    });
    const other = await insert(db, "ledgerParty", {
      kind: "member",
      name: "Other synthetic member",
    });
    const amazon = await insert(db, "vendor", {
      name: "Synthetic marketplace",
      website: "https://www.amazon.com",
      // Its image CDN: an order row's thumbnail is kept only on the store or
      // a domain its Vendor records.
      browserDomains: ["media-amazon.com"],
    });
    const grocery = await insert(db, "vendor", {
      name: "Synthetic grocer",
      website: "www.wholefoodsmarket.com",
    });
    const amazonAccount = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: amazon.id,
    });
    const groceryAccount = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: grocery.id,
    });
    const member = { userId: actor.userId, ledgerPartyId: party.id };
    const installationId = crypto.randomUUID();
    await resolveBrowserInstance(db, actor.userId, installationId, {
      autoRegister: true,
      deviceLabel: "Synthetic browser",
    });
    const card = await insert(db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
      ledgerPartyId: party.id,
      cardNumbers: [
        {
          last4: "0000",
          kind: "primary" as const,
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });
    const charge = (amount: number, day: string, merchant: string) =>
      seedBankTransaction(db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(amount),
        transactionDate: day,
        postedDate: day,
        merchant,
      });
    // What the page prints, and so what both readers of it give, without a
    // model call.
    let read: BrowserExtractedOrder | null = null;
    const endpoint = bookingCaptureHandlers(
      db,
      { read: async () => read },
      {
        authenticateSession: async (req) =>
          req.headers.get("cookie") === `session=${actor.userId}`
            ? { userId: actor.userId }
            : null,
      },
    );
    let day = 0;
    /** Clip one order page at `host`; a posted card charge corroborates it. */
    const submit = async (order: {
      orderId: string;
      host?: string;
      grandTotal?: number;
      lines?: Line[];
      charges?: BrowserExtractedOrder["charges"];
      merchant?: string;
    }) => {
      const host = order.host ?? "www.amazon.com";
      const lines = order.lines ?? [
        { title: "Synthetic produce", quantity: 1, amount: 10 },
      ];
      const total = order.grandTotal ?? 10;
      day += 1;
      const orderedAt = `2026-02-${String(day).padStart(2, "0")}`;
      await charge(total, orderedAt, order.merchant ?? "Synthetic marketplace");
      const evidenceDoc = {
        blocks: lines.map((line, index) => ({
          id: `b${index + 1}`,
          text: `${line.title} ${line.amount}${line.sku ? ` ${line.sku}` : ""}`,
          groupId: `g${index + 1}`,
          ...(line.productUrl ? { linkIds: [`L${index + 1}`] } : {}),
          ...(line.imageUrl ? { imageIds: [`I${index + 1}`] } : {}),
        })),
        links: lines.flatMap((line, index) =>
          line.productUrl
            ? [
                {
                  id: `L${index + 1}`,
                  href: line.productUrl,
                  text: line.title,
                  groupId: `g${index + 1}`,
                },
              ]
            : [],
        ),
        images: lines.flatMap((line, index) =>
          line.imageUrl
            ? [
                {
                  id: `I${index + 1}`,
                  url: line.imageUrl,
                  groupId: `g${index + 1}`,
                  ...(line.stagedMediaKey && {
                    stagedMediaKey: line.stagedMediaKey,
                  }),
                },
              ]
            : [],
        ),
      };
      read = {
        orderId: order.orderId,
        orderedAt,
        merchantName: null,
        currency: "USD",
        subtotal: null,
        total,
        lines: lines.map((line, index) => ({
          title: line.title,
          quantity: line.quantity ?? 1,
          unit: line.unit ?? null,
          unitPrice: null,
          amount: line.amount,
          sku: line.sku ?? null,
          sourceBlockIds: [`b${index + 1}`],
          productLinkId: line.productUrl ? `L${index + 1}` : null,
          imageId: line.imageUrl ? `I${index + 1}` : null,
        })),
        charges: order.charges ?? [],
        payments: [
          {
            tender: "card",
            label: "Card ending 0000",
            amount: total,
            cardLastFour: "0000",
          },
        ],
        refunds: [],
        tenderNotes: [],
        tender: "single_payment",
        confidence: "high",
        warnings: [],
      };
      const response = await endpoint.clip.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/clip", {
          method: "POST",
          headers: {
            cookie: `session=${actor.userId}`,
            [BROWSER_INSTANCE_HEADER]: installationId,
            origin: PINNED_CHROME_EXTENSION_ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            destination: "order",
            orderId: order.orderId,
            pageUrl: `https://${host}/orders/${order.orderId}`,
            title: `Order ${order.orderId}`,
            compactText: `Order ${order.orderId}`,
            evidenceDoc,
          }),
        }),
      });
      return {
        status: response.status,
        body: (await response.json()) as BrowserClipOut,
      };
    };
    const purchasesOf = (orderId: string) =>
      repositoryQueries(db)
        .select({
          id: purchase.id,
          vendorId: purchase.vendorId,
          vendorAccountId: purchase.vendorAccountId,
        })
        .from(purchase)
        .where(and(eq(purchase.orderId, orderId), notDeleted(purchase)));
    /** A row's photo, staged by the browser that clips the page. */
    const stagePhoto = async () => {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMIAAAAUgBR9yHZtwAAAABJRU5ErkJggg==",
        "base64",
      );
      const stored = new Map<string, Buffer>();
      const storage = productionImageStoragePorts.objectStorage;
      const get = async (key: string) =>
        new Response(new Uint8Array(stored.get(key) ?? png));
      vi.spyOn(mediaStore, "getS3ObjectRange").mockImplementation(get);
      vi.spyOn(storage, "getObject").mockImplementation(get);
      vi.spyOn(storage, "upload").mockImplementation(async (file) => {
        stored.set(file.key, Buffer.from(file.body as Uint8Array));
      });
      vi.spyOn(storage, "deleteObject").mockResolvedValue(undefined);
      const [grant] = await repositoryQueries(db)
        .select({ id: browserCompanionGrant.id })
        .from(browserCompanionGrant);
      const staged = await createPendingImageRecord(db, {
        key: crypto.randomUUID(),
        filename: "photo.png",
        size: png.length,
        contentType: "image/png",
      });
      await repositoryQueries(db).insert(browserMediaReservation).values({
        imageId: staged.id,
        grantId: grant!.id,
        userId: member.userId,
        ledgerPartyId: party.id,
        contentType: "image/png",
        byteLength: png.length,
      });
      return {
        imageUrl: "https://m.media-amazon.com/images/I/synthetic-photo.png",
        stagedMediaKey: parseShortcodeFor("image", staged.shortcode),
      };
    };
    const listingsOf = (productId: ProductId) =>
      repositoryQueries(db)
        .select({ url: browserProductEvidence.url })
        .from(browserProductEvidence)
        .where(eq(browserProductEvidence.productId, productId));
    const photosOf = (productId: ProductId) =>
      repositoryQueries(db)
        .select({ id: entityAttachment.id })
        .from(entityAttachment)
        .where(
          and(
            eq(entityAttachment.entityId, productId),
            notDeleted(entityAttachment),
          ),
        );
    /** Take back the booking of this order. */
    const undo = async (orderId: string) => {
      const [booked] = await repositoryQueries(db)
        .select({ shortcode: purchase.shortcode })
        .from(purchase)
        .where(and(eq(purchase.orderId, orderId), notDeleted(purchase)));
      const purchaseShortcode = parseShortcodeFor(
        "purchase",
        booked!.shortcode,
      );
      const writes = await readUndoableWrites(db, party.id, purchaseShortcode);
      const [booking, ...more] = writes.filter(
        ({ kind }) => kind === "itemize_purchase",
      );
      expect(more).toEqual([]);
      await undoRepairWrite(db, actor, party.id, {
        purchaseShortcode,
        receiptRef: booking!.receiptRef,
      });
    };
    const linesOf = (purchaseId: PurchaseId) =>
      repositoryQueries(db)
        .select({
          id: expense.id,
          name: expense.name,
          lineKind: expense.lineKind,
          productId: expense.productId,
          productQuantity: expense.productQuantity,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense)))
        .orderBy(expense.name);
    const productsWithAsin = (asin: string) =>
      repositoryQueries(db)
        .select({ productId: entityExternalId.entityId })
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.kind, "asin"),
            eq(entityExternalId.externalId, asin),
            notDeleted(entityExternalId),
          ),
        );
    /** Clip a raw page body with this read, as the extension would. */
    const clipPage = async (
      body: Record<string, unknown>,
      pageRead: BrowserExtractedOrder | null,
    ) => {
      read = pageRead;
      const response = await endpoint.clip.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/clip", {
          method: "POST",
          headers: {
            cookie: `session=${actor.userId}`,
            [BROWSER_INSTANCE_HEADER]: installationId,
            origin: PINNED_CHROME_EXTENSION_ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      });
      return {
        status: response.status,
        body: (await response.json()) as BrowserClipOut,
      };
    };
    return {
      db,
      member,
      charge,
      clipPage,
      party,
      other,
      amazon,
      grocery,
      amazonAccount,
      groceryAccount,
      submit,
      stagePhoto,
      listingsOf,
      photosOf,
      undo,
      purchasesOf,
      linesOf,
      productsWithAsin,
    };
  }

  const GROCER_HOST = "www.wholefoodsmarket.com";

  it("moves an order booked under one sibling store to the other when that store's page is clipped", async () => {
    const s = await setup();
    const orderId = "111-0000000-0000101";
    // The order first reached Cubby as marketplace mail, booked there.
    const booked = await insert(s.db, "purchase", {
      vendorId: s.amazon.id,
      vendorAccountId: s.amazonAccount.id,
      orderId,
      date: "2026-02-10",
    });
    const captured = await s.submit({
      orderId,
      host: GROCER_HOST,
      merchant: "Synthetic grocer",
    });
    expect(captured).toMatchObject({
      status: 200,
      body: { entity: { kind: "purchase" } },
    });
    expect(await s.purchasesOf(orderId)).toEqual([
      {
        id: booked.id,
        vendorId: s.grocery.id,
        vendorAccountId: s.groceryAccount.id,
      },
    ]);
    expect(await s.linesOf(booked.id)).toHaveLength(1);

    // One undo takes the order back to the store and account it was at.
    await s.undo(orderId);
    expect(await s.purchasesOf(orderId)).toEqual([
      {
        id: booked.id,
        vendorId: s.amazon.id,
        vendorAccountId: s.amazonAccount.id,
      },
    ]);
    expect(await s.linesOf(booked.id)).toEqual([]);
  });

  it.each(["deleted", "transferred"])(
    "does not move an order back to an account that was %s",
    async (change) => {
      const s = await setup();
      const orderId = "111-0000000-0000108";
      const booked = await insert(s.db, "purchase", {
        vendorId: s.amazon.id,
        vendorAccountId: s.amazonAccount.id,
        orderId,
        date: "2026-02-10",
      });
      await s.submit({
        orderId,
        host: GROCER_HOST,
        merchant: "Synthetic grocer",
      });
      const moved = await s.purchasesOf(orderId);
      expect(moved).toMatchObject([{ vendorId: s.grocery.id }]);
      await repositoryQueries(s.db)
        .update(vendorAccount)
        .set(
          change === "deleted"
            ? { deletedAt: new Date() }
            : { ledgerPartyId: s.other.id },
        )
        .where(eq(vendorAccount.id, s.amazonAccount.id));
      await expect(s.undo(orderId)).rejects.toThrow("is gone");
      expect(await s.purchasesOf(orderId)).toEqual(moved);
      expect(await s.linesOf(booked.id)).toHaveLength(1);
    },
  );

  it("keeps a grocer order there when the sibling marketplace shows it later", async () => {
    const s = await setup();
    const orderId = "111-0000000-0000102";
    expect(
      await s.submit({
        orderId,
        host: GROCER_HOST,
        merchant: "Synthetic grocer",
      }),
    ).toMatchObject({
      status: 200,
      body: { entity: { kind: "purchase" }, reviewReasons: [] },
    });
    const [first] = await s.purchasesOf(orderId);
    expect(first).toMatchObject({
      vendorId: s.grocery.id,
      vendorAccountId: s.groceryAccount.id,
    });
    expect((await s.submit({ orderId })).status).toBe(200);
    expect(await s.purchasesOf(orderId)).toEqual([first]);
  });

  it("still refuses unrelated Vendors and other members", async () => {
    const s = await setup();
    const third = await insert(s.db, "vendor", {
      name: "Synthetic hardware",
      website: "https://hardware.example.test",
    });
    const thirdAccount = await insert(s.db, "vendorAccount", {
      ledgerPartyId: s.party.id,
      vendorId: third.id,
    });
    // The same printed number already booked at an unrelated store is held
    // rather than guessed: only sibling retailers converge on one Purchase.
    const sharedId = "111-0000000-0000103";
    await insert(s.db, "purchase", {
      vendorId: third.id,
      vendorAccountId: thirdAccount.id,
      orderId: sharedId,
      date: "2026-02-10",
    });
    expect((await s.submit({ orderId: sharedId })).status).toBe(409);
    expect(await s.purchasesOf(sharedId)).toHaveLength(1);

    const otherGrocery = await insert(s.db, "vendorAccount", {
      ledgerPartyId: s.other.id,
      vendorId: s.grocery.id,
    });
    const othersId = "111-0000000-0000104";
    await insert(s.db, "purchase", {
      vendorId: s.grocery.id,
      vendorAccountId: otherGrocery.id,
      orderId: othersId,
      date: "2026-02-10",
    });
    expect(
      (
        await s.submit({
          orderId: othersId,
          host: GROCER_HOST,
          merchant: "Synthetic grocer",
        })
      ).status,
    ).toBe(409);
    expect(await s.purchasesOf(othersId)).toHaveLength(1);
  });

  it("creates one observed Product per identified receipt item and enriches it", async () => {
    const s = await setup();
    const kettle = {
      title: "Synthetic Kettle",
      quantity: 2,
      amount: 40,
      productUrl: "https://www.amazon.com/dp/B0SYNTH001",
      imageUrl: "https://m.media-amazon.com/images/I/synthetic-kettle.jpg",
    };
    const orderId = "111-0000000-0000105";
    expect(
      (
        await s.submit({
          orderId,
          grandTotal: 45,
          lines: [
            kettle,
            { title: "Synthetic loose item", quantity: 1, amount: 3 },
          ],
          charges: [{ kind: "tip", label: "Tip", amount: 2 }],
        })
      ).status,
    ).toBe(200);
    const [booked] = await s.purchasesOf(orderId);
    const lines = await s.linesOf(booked!.id);
    const kettles = lines.filter((line) => line.name === "Synthetic Kettle");
    expect(kettles).toHaveLength(1);
    const productId = kettles[0]!.productId;
    expect(productId).not.toBeNull();
    expect(kettles[0]!.productQuantity).not.toBeNull();
    const otherLines = lines
      .filter((row) => !kettles.includes(row))
      .map(({ name, productId: linked }) => ({ name, productId: linked }))
      .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    expect(otherLines).toEqual([
      { name: "Synthetic loose item", productId: null },
      { name: "Tip", productId: null },
    ]);
    expect(await s.productsWithAsin("B0SYNTH001")).toEqual([{ productId }]);
    const q = repositoryQueries(s.db);
    expect(
      await q
        .select({ productId: productCatalogLookup.productId })
        .from(productCatalogLookup)
        .where(eq(productCatalogLookup.productId, productId!)),
    ).toHaveLength(1);
    expect(
      await q
        .select({ productId: productCoverLookup.productId })
        .from(productCoverLookup)
        .where(eq(productCoverLookup.productId, productId!)),
    ).toHaveLength(1);

    // A later order of the same item binds the same Product.
    const repeatId = "111-0000000-0000106";
    expect(
      (
        await s.submit({
          orderId: repeatId,
          grandTotal: 20,
          lines: [{ ...kettle, quantity: 1, amount: 20 }],
        })
      ).status,
    ).toBe(200);
    const [repeat] = await s.purchasesOf(repeatId);
    expect((await s.linesOf(repeat!.id)).map((line) => line.productId)).toEqual(
      [productId],
    );
    expect(await s.productsWithAsin("B0SYNTH001")).toHaveLength(1);

    // The later order still uses the Product when the first is taken back.
    await s.undo(orderId);
    expect(await s.purchasesOf(orderId)).toEqual([]);
    expect(await s.productsWithAsin("B0SYNTH001")).toEqual([{ productId }]);
    expect((await s.linesOf(repeat!.id)).map((line) => line.productId)).toEqual(
      [productId],
    );
  });

  it.each([
    ["with its cover when still unused", "unused", false, 0],
    ["unless a later photo cites the same page", "page", true, 1],
    ["unless it was renamed since", "name", true, 0],
    ["unless it got a photo from elsewhere", "photo", true, 1],
    ["unless its cover was edited since", "cover", true, 1],
    ["unless its listing was saved again since", "listing", true, 0],
  ] as const)(
    "removes the Product an undone order made, %s",
    async (_, change, isKept, photosLeft) => {
      const s = await setup();
      const orderId = "111-0000000-0000109";
      const productUrl = "https://www.amazon.com/dp/B0SYNTH004";
      expect(
        (
          await s.submit({
            orderId,
            lines: [
              {
                title: "Synthetic Teapot",
                quantity: 1,
                amount: 10,
                productUrl,
                ...(await s.stagePhoto()),
              },
            ],
          })
        ).status,
      ).toBe(200);
      const [made] = await s.productsWithAsin("B0SYNTH004");
      const productId = parseEntityId("product", made!.productId);
      const q = repositoryQueries(s.db);
      expect(await s.photosOf(productId)).toHaveLength(1);
      if (change === "cover")
        await q
          .update(entityAttachment)
          .set({ sortOrder: 7 })
          .where(eq(entityAttachment.entityId, productId));
      else if (change === "listing")
        await recordProductEvidence(s.db, s.member, {
          vendorId: parseEntityId("vendor", s.amazon.id),
          productId,
          url: productUrl,
          sku: null,
        });
      else if (change === "name")
        await q
          .update(product)
          .set({ name: "Synthetic renamed teapot" })
          .where(eq(product.id, productId));
      else if (change !== "unused") {
        const photo = await insert(s.db, "image", {
          key: "synthetic/teapot.jpg",
          filename: "teapot.jpg",
          contentType: "image/jpeg",
          size: 1,
          sha256: "a".repeat(64),
          status: "UPLOADED",
          ...(change === "page" && {
            sourcePageUrl: `https://www.amazon.com/orders/${orderId}`,
          }),
        });
        await q.insert(entityAttachment).values({
          entityKind: "product",
          entityId: productId,
          imageId: parseEntityId("image", photo.id),
          purpose: "item",
        });
      }

      await s.undo(orderId);
      expect(await s.purchasesOf(orderId)).toEqual([]);
      expect(
        await q
          .select({ id: product.id })
          .from(product)
          .where(and(eq(product.id, productId), notDeleted(product))),
      ).toHaveLength(isKept ? 1 : 0);
      expect(await s.productsWithAsin("B0SYNTH004")).toHaveLength(
        isKept ? 1 : 0,
      );
      expect(await s.photosOf(productId)).toHaveLength(photosLeft);
      expect(await s.listingsOf(productId)).toHaveLength(
        change === "listing" ? 1 : 0,
      );
    },
  );

  it.each([
    ["the listing and cover", null, 0, 0],
    ["the listing, but no edited cover", "cover", 0, 1],
    ["the cover, but no edited listing", "listing", 1, 0],
  ] as const)(
    "takes %s of an undone order off a Product it did not make",
    async (_, change, listingsLeft, photosLeft) => {
      const s = await setup();
      const q = repositoryQueries(s.db);
      const teapot = {
        title: "Synthetic Teapot",
        amount: 10,
        productUrl: "https://www.amazon.com/dp/B0SYNTH005",
      };
      await s.submit({ orderId: "111-0000000-0000110", lines: [teapot] });
      const [known] = await s.productsWithAsin("B0SYNTH005");
      const productId = parseEntityId("product", known!.productId);
      // Its code alone still finds it, so the next page can add the listing.
      await q
        .update(entityExternalId)
        .set({ url: null })
        .where(eq(entityExternalId.entityId, productId));

      const orderId = "111-0000000-0000111";
      const photo = await s.stagePhoto();
      await s.submit({ orderId, lines: [{ ...teapot, ...photo }] });
      expect(await s.listingsOf(productId)).toEqual([
        { url: teapot.productUrl },
      ]);
      expect(await s.photosOf(productId)).toHaveLength(1);
      if (change === "cover")
        await q
          .update(entityAttachment)
          .set({ sortOrder: 7 })
          .where(eq(entityAttachment.entityId, productId));
      if (change === "listing")
        await q
          .update(browserProductEvidence)
          .set({ sku: "SYN-LATER" })
          .where(eq(browserProductEvidence.productId, productId));

      await s.undo(orderId);
      expect(await s.purchasesOf(orderId)).toEqual([]);
      expect(await s.listingsOf(productId)).toHaveLength(listingsLeft);
      expect(await s.photosOf(productId)).toHaveLength(photosLeft);
      expect(await s.productsWithAsin("B0SYNTH005")).toEqual([known]);
    },
  );

  it("abstains, without failing settlement, when a Product already resembles the item", async () => {
    const s = await setup();
    await insert(s.db, "product", { name: "Synthetic Lamp" });
    const orderId = "111-0000000-0000107";
    expect(
      (
        await s.submit({
          orderId,
          lines: [
            {
              title: "Synthetic Lamp",
              quantity: 1,
              amount: 10,
              productUrl: "https://www.amazon.com/dp/B0SYNTH003",
            },
          ],
        })
      ).status,
    ).toBe(200);
    const [booked] = await s.purchasesOf(orderId);
    expect(await s.linesOf(booked!.id)).toEqual([
      expect.objectContaining({ name: "Synthetic Lamp", productId: null }),
    ]);
    expect(await s.productsWithAsin("B0SYNTH003")).toEqual([]);
    expect(
      await repositoryQueries(s.db)
        .select({ id: product.id })
        .from(product)
        .where(and(eq(product.name, "Synthetic Lamp"), notDeleted(product))),
    ).toHaveLength(1);
  });

  it("keeps a weighed line's printed measure", async () => {
    const s = await setup();
    const orderId = "111-0000000-0000108";
    expect(
      (
        await s.submit({
          orderId,
          host: GROCER_HOST,
          merchant: "Synthetic grocer",
          grandTotal: 4,
          lines: [
            { title: "Synthetic Apples", quantity: 1.2, unit: "lb", amount: 4 },
          ],
        })
      ).status,
    ).toBe(200);
    const [booked] = await s.purchasesOf(orderId);
    expect(booked?.vendorId).toBe(s.grocery.id);
    const [line] = await s.linesOf(booked!.id);
    expect(line?.name).toBe("Synthetic Apples (1.2 lb)");
  });

  /** What a page prints of one order, with its number or without. */
  const produceOrder = (orderId: string | null): BrowserExtractedOrder => ({
    orderId,
    orderedAt: "2026-03-01",
    merchantName: null,
    currency: "USD",
    subtotal: null,
    total: 10,
    lines: [
      {
        title: "Synthetic produce",
        quantity: 1,
        unit: null,
        unitPrice: null,
        amount: 10,
        sku: null,
        sourceBlockIds: [],
        productLinkId: null,
        imageId: null,
      },
    ],
    charges: [],
    payments: [
      {
        tender: "card",
        label: "Card ending 0000",
        amount: 10,
        cardLastFour: "0000",
      },
    ],
    refunds: [],
    tenderNotes: [],
    tender: "single_payment",
    confidence: "high",
    warnings: [],
  });

  it("finds a numberless hold from its sibling store's numbered page at the same URL", async () => {
    const s = await setup();
    const shared = `https://${GROCER_HOST}/orders/receipt-5552001`;
    // Its one charge vouches for the order, so nothing but the hold stops it.
    await s.charge(10, "2026-03-01", "Synthetic grocer");
    // Numberless at the marketplace, canonical on the grocer's host.
    const numberless = await s.clipPage(
      {
        destination: "order",
        pageUrl: "https://www.amazon.com/orders/view?id=5552001",
        canonicalUrl: shared,
        title: "Your order",
        compactText: "Your order Synthetic produce $10.00",
      },
      produceOrder(null),
    );
    expect(numberless.body).toMatchObject({
      stage: "needs_review",
      entity: null,
      reviewReasons: expect.arrayContaining([
        "claim_mismatch",
        "missing_order_number",
      ]),
    });
    // The sibling grocer's page, numbered, at that canonical URL.
    const later = await s.clipPage(
      {
        destination: "order",
        pageUrl: shared,
        orderId: "SYN-5552001",
        title: "Order SYN-5552001",
        compactText: "Order SYN-5552001 Synthetic produce $10.00",
      },
      produceOrder("SYN-5552001"),
    );
    expect(later.body).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["existing_browser_hold"],
    });
    expect(await s.purchasesOf("SYN-5552001")).toEqual([]);
  });

  it("keeps no numberless claim of a page that names an order", async () => {
    const s = await setup();
    const { body } = await s.clipPage(
      {
        destination: "order",
        pageUrl: "https://www.amazon.com/orders/view?id=5552002",
        title: "Your order",
        compactText: "Order # SYN-5552002",
      },
      produceOrder(null),
    );
    expect(body).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["claim_mismatch"],
    });
    expect(await repositoryQueries(s.db).$count(sourceOrderObservation)).toBe(
      0,
    );
  });

  it("matches a SKU only at the exact store Vendor, never its sibling", async () => {
    const s = await setup();
    const listed = await insert(s.db, "product", {
      name: "Synthetic sibling listing",
    });
    const amazonId = parseEntityId("vendor", s.amazon.id);
    const groceryId = parseEntityId("vendor", s.grocery.id);
    const url = "https://www.amazon.com/products/synthetic-listing";
    await recordProductEvidence(s.db, s.member, {
      vendorId: amazonId,
      productId: parseEntityId("product", listed.id),
      url,
      sku: "SKU-SIBLING",
    });
    const family = [groceryId, amazonId];
    // On the grocer's page, the marketplace's identical SKU names nothing.
    expect(
      await productsByEvidence(
        s.db,
        s.member,
        { vendorIds: family, exactVendorIds: [groceryId] },
        { urls: [], skus: ["SKU-SIBLING"] },
      ),
    ).toEqual([]);
    // A recorded listing URL still holds across the sibling family.
    expect(
      await productsByEvidence(
        s.db,
        s.member,
        { vendorIds: family, exactVendorIds: [groceryId] },
        { urls: [url], skus: [] },
      ),
    ).toEqual([listed.id]);
    // At the marketplace itself, its own SKU matches.
    expect(
      await productsByEvidence(
        s.db,
        s.member,
        { vendorIds: family, exactVendorIds: [amazonId] },
        { urls: [], skus: ["SKU-SIBLING"] },
      ),
    ).toEqual([listed.id]);
  });

  it("promotes an Amazon Purchase to Whole Foods Market on a WFM delivery page and restores it cleanly on undo", async () => {
    const s = await setup();
    const orderId = "111-0000000-0000201";
    const day = "2026-02-14";
    const tx = await s.charge(24, day, "Synthetic marketplace");
    const placeholder = await insert(s.db, "purchase", {
      vendorId: s.amazon.id,
      vendorAccountId: s.amazonAccount.id,
      orderId,
      date: day,
      statedTotal: moneyToMinor(24),
    });
    await insert(s.db, "expense", {
      purchaseId: placeholder.id,
      name: "Synthetic marketplace",
      cost: moneyToMinor(24),
      date: day,
      costType: "materials",
      trade: "other",
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
      bookingTransactionCode: tx.shortcode,
    });
    await getDb(s.db)
      .insert(financialTransactionAllocation)
      .values({
        transactionId: tx.id,
        purchaseId: placeholder.id,
        amountMinor: moneyToMinor(24),
      });

    const clipped = await s.clipPage(
      {
        destination: "order",
        orderId,
        pageUrl: `https://www.amazon.com/uff/your-account/order-details?orderID=${orderId}`,
        title: "Order Details",
        compactText: `Whole Foods Market delivery\nOrder # ${orderId}\nSynthetic Apples $14.00\nSynthetic Oats $10.00\nTotal $24.00`,
        evidenceDoc: {
          blocks: [
            { id: "b1", text: "Whole Foods Market delivery", groupId: "g0" },
            { id: "b2", text: "Synthetic Apples 14.00", groupId: "g1" },
            { id: "b3", text: "Synthetic Oats 10.00", groupId: "g2" },
          ],
          links: [],
          images: [],
        },
      },
      {
        orderId,
        orderedAt: day,
        merchantName: null,
        currency: "USD",
        subtotal: 24,
        total: 24,
        lines: [
          {
            title: "Synthetic Apples",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 14,
            sku: null,
            sourceBlockIds: ["b2"],
            productLinkId: null,
            imageId: null,
          },
          {
            title: "Synthetic Oats",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 10,
            sku: null,
            sourceBlockIds: ["b3"],
            productLinkId: null,
            imageId: null,
          },
        ],
        charges: [],
        payments: [
          {
            tender: "card",
            label: "Card ending 0000",
            amount: 24,
            cardLastFour: "0000",
          },
        ],
        refunds: [],
        tenderNotes: [],
        tender: "single_payment",
        confidence: "high",
        warnings: [],
      },
    );
    expect(clipped.status).toBe(200);
    expect(clipped.body).toEqual(
      expect.objectContaining({ stage: "itemized" }),
    );
    const booked = await s.purchasesOf(orderId);
    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({
      id: placeholder.id,
      vendorId: s.grocery.id,
      vendorAccountId: s.groceryAccount.id,
    });

    await s.undo(orderId);
    const [restored] = await repositoryQueries(s.db)
      .select({
        vendorId: purchase.vendorId,
        vendorAccountId: purchase.vendorAccountId,
        orderId: purchase.orderId,
      })
      .from(purchase)
      .where(eq(purchase.id, placeholder.id));
    expect(restored).toEqual({
      vendorId: s.amazon.id,
      vendorAccountId: s.amazonAccount.id,
      orderId,
    });
  });

  it("keeps an ordinary Amazon order shipped to Amazon Counter at Whole Foods Market under Amazon", async () => {
    const s = await setup();
    const orderId = "111-0000000-0000202";
    const day = "2026-02-15";
    await s.charge(18, day, "Synthetic marketplace");
    const clipped = await s.clipPage(
      {
        destination: "order",
        orderId,
        pageUrl: `https://www.amazon.com/gp/css/order-history?orderID=${orderId}`,
        title: "Your Orders",
        compactText: `Order # ${orderId}\nShip to\nAmazon Counter at Whole Foods Market\nSynthetic Cable $18.00`,
        evidenceDoc: {
          blocks: [
            {
              id: "b1",
              text: "Ship to Amazon Counter at Whole Foods Market",
              groupId: "g0",
            },
            { id: "b2", text: "Synthetic Cable 18.00", groupId: "g1" },
          ],
          links: [],
          images: [],
        },
      },
      {
        orderId,
        orderedAt: day,
        // Even if an extractor pre-populates "Whole Foods Market" from the pickup
        // address text, unverified page evidence must strip it and keep Amazon.
        merchantName: "Whole Foods Market",
        currency: "USD",
        subtotal: 18,
        total: 18,
        lines: [
          {
            title: "Synthetic Cable",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 18,
            sku: null,
            sourceBlockIds: ["b2"],
            productLinkId: null,
            imageId: null,
          },
        ],
        charges: [],
        payments: [
          {
            tender: "card",
            label: "Card ending 0000",
            amount: 18,
            cardLastFour: "0000",
          },
        ],
        refunds: [],
        tenderNotes: [],
        tender: "single_payment",
        confidence: "high",
        warnings: [],
      },
    );
    expect(clipped.status).toBe(200);
    expect(clipped.body).toEqual(
      expect.objectContaining({ stage: "itemized" }),
    );
    const booked = await s.purchasesOf(orderId);
    expect(booked).toHaveLength(1);
    expect(booked[0]).toMatchObject({
      vendorId: s.amazon.id,
      vendorAccountId: s.amazonAccount.id,
    });
  });

  it("promotes an already-itemized Amazon Purchase when a later WFM detail page prints identical lines, and restores it on undo", async () => {
    const s = await setup();
    const orderId = "111-0000000-0000203";
    const day = "2026-02-01";
    const lines = [
      { title: "Synthetic Spinach", quantity: 1, amount: 9 },
      { title: "Synthetic Berries", quantity: 1, amount: 11 },
    ];
    // First clip on ordinary Amazon order URL books it under Amazon.
    const first = await s.submit({
      orderId,
      grandTotal: 20,
      lines,
    });
    expect(first.status).toBe(200);
    const [bookedFirst] = await s.purchasesOf(orderId);
    expect(bookedFirst).toMatchObject({
      vendorId: s.amazon.id,
      vendorAccountId: s.amazonAccount.id,
    });

    // Later detail page on /uff/your-account/order-details with identical lines
    // proves Whole Foods Market and must NOT be swallowed by repeated/enrich fast path.
    const second = await s.clipPage(
      {
        destination: "order",
        orderId,
        pageUrl: `https://www.amazon.com/uff/your-account/order-details?orderID=${orderId}`,
        title: "Order Details",
        compactText: `Whole Foods Market delivery\nOrder # ${orderId}\nSynthetic Spinach $9.00\nSynthetic Berries $11.00\nTotal $20.00`,
        evidenceDoc: {
          blocks: [
            { id: "b1", text: "Whole Foods Market delivery", groupId: "g0" },
            { id: "b2", text: "Synthetic Spinach 9.00", groupId: "g1" },
            { id: "b3", text: "Synthetic Berries 11.00", groupId: "g2" },
          ],
          links: [],
          images: [],
        },
      },
      {
        orderId,
        orderedAt: day,
        merchantName: "Whole Foods Market",
        currency: "USD",
        subtotal: 20,
        total: 20,
        lines: [
          {
            title: "Synthetic Spinach",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 9,
            sku: null,
            sourceBlockIds: ["b2"],
            productLinkId: null,
            imageId: null,
          },
          {
            title: "Synthetic Berries",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 11,
            sku: null,
            sourceBlockIds: ["b3"],
            productLinkId: null,
            imageId: null,
          },
        ],
        charges: [],
        payments: [
          {
            tender: "card",
            label: "Card ending 0000",
            amount: 20,
            cardLastFour: "0000",
          },
        ],
        refunds: [],
        tenderNotes: [],
        tender: "single_payment",
        confidence: "high",
        warnings: [],
      },
    );
    expect(second.status).toBe(200);
    expect(second.body).toEqual(expect.objectContaining({ stage: "itemized" }));
    const afterSecond = await s.purchasesOf(orderId);
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0]).toMatchObject({
      id: bookedFirst!.id,
      vendorId: s.grocery.id,
      vendorAccountId: s.groceryAccount.id,
    });

    const [bookedRow] = await repositoryQueries(s.db)
      .select({ shortcode: purchase.shortcode })
      .from(purchase)
      .where(eq(purchase.id, bookedFirst!.id));
    const purchaseShortcode = parseShortcodeFor(
      "purchase",
      bookedRow!.shortcode,
    );
    const writes = await readUndoableWrites(
      s.db,
      s.member.ledgerPartyId,
      purchaseShortcode,
    );
    const latestWrite = writes.find(({ kind }) => kind === "itemize_purchase");
    expect(latestWrite).toBeDefined();
    await undoRepairWrite(s.db, ctx.actor, s.member.ledgerPartyId, {
      purchaseShortcode,
      receiptRef: latestWrite!.receiptRef,
    });
    const [restored] = await s.purchasesOf(orderId);
    expect(restored).toMatchObject({
      id: bookedFirst!.id,
      vendorId: s.amazon.id,
      vendorAccountId: s.amazonAccount.id,
    });
    expect(await s.linesOf(bookedFirst!.id)).toHaveLength(2);
  });
});
