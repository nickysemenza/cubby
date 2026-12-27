import type { BrowserClipOut } from "@cubby/schemas/browser-companion";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityExternalId,
  expense,
  product,
  productCatalogLookup,
  productCoverLookup,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";

import { resolveBrowserInstance } from "../repo/grants";
import { releaseHeldReceipt } from "../repo/held-receipts";
import {
  productsByEvidence,
  recordProductEvidence,
} from "../repo/product-evidence";
import {
  BROWSER_INSTANCE_HEADER,
  PINNED_CHROME_EXTENSION_ORIGIN,
} from "./capture-endpoint";
import { bookingCaptureHandlers } from "./clip-booking.fixtures";

type Line = {
  title: string;
  quantity?: number;
  unit?: string;
  amount: number;
  sku?: string;
  productUrl?: string;
  imageUrl?: string;
};

// Every member, Vendor, order number, item and amount here is synthetic.
describe("Sibling retailer captures and observed Products", () => {
  const ctx = withTestDb();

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
    /** Clip one order page at `host`; a posted card charge corroborates it. A
     * `released` one gets its charge only later, and its member then releases
     * the held page: that can book what no undo of a Run's booking restores. */
    const submit = async (order: {
      orderId: string;
      host?: string;
      grandTotal?: number;
      lines?: Line[];
      charges?: BrowserExtractedOrder["charges"];
      merchant?: string;
      released?: true;
    }) => {
      const host = order.host ?? "www.amazon.com";
      const lines = order.lines ?? [
        { title: "Synthetic produce", quantity: 1, amount: 10 },
      ];
      const total = order.grandTotal ?? 10;
      day += 1;
      const orderedAt = `2026-02-${String(day).padStart(2, "0")}`;
      const charge = () =>
        seedBankTransaction(db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount: moneyToMinor(total),
          transactionDate: orderedAt,
          postedDate: orderedAt,
          merchant: order.merchant ?? "Synthetic marketplace",
        });
      if (!order.released) await charge();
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
      if (!order.released)
        return {
          status: response.status,
          body: (await response.json()) as BrowserClipOut,
        };
      await charge();
      const held = (
        await repositoryQueries(db).select().from(sourceOrderObservation)
      ).filter(({ extraction }) => extraction.browserReviewHold);
      for (const { id } of held)
        await releaseHeldReceipt(db, actor, member, id);
      return { status: response.status, body: null };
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
      clipPage,
      match: endpoint.match,
      party,
      other,
      amazon,
      grocery,
      amazonAccount,
      groceryAccount,
      submit,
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
    // A Run's booking never moves a Purchase to another Vendor, as its receipt
    // could not move it back.
    const captured = await s.submit({
      orderId,
      host: GROCER_HOST,
      merchant: "Synthetic grocer",
      released: true,
    });
    expect(captured.status).toBe(200);
    expect(await s.purchasesOf(orderId)).toEqual([
      {
        id: booked.id,
        vendorId: s.grocery.id,
        vendorAccountId: s.groceryAccount.id,
      },
    ]);
    expect(await s.linesOf(booked.id)).toHaveLength(1);
  });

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
    // A Run's booking makes and links no Product, as its receipt could not take
    // one back. Only the released page binds them.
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
          released: true,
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
    for (const line of lines.filter((row) => !kettles.includes(row)))
      expect(line.productId).toBeNull();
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
          released: true,
        })
      ).status,
    ).toBe(200);
    const [repeat] = await s.purchasesOf(repeatId);
    expect((await s.linesOf(repeat!.id)).map((line) => line.productId)).toEqual(
      [productId],
    );
    expect(await s.productsWithAsin("B0SYNTH001")).toHaveLength(1);
  });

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
    expect(await s.linesOf(booked!.id)).toHaveLength(1);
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

  it("finds a numberless hold from its sibling store's numbered page at the same URL", async () => {
    const s = await setup();
    const shared = `https://${GROCER_HOST}/orders/receipt-5552001`;
    const read = (orderId: string | null): BrowserExtractedOrder => ({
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
    // Numberless at the marketplace, canonical on the grocer's host. No claim
    // of it passes the page check, so the matcher itself holds it.
    const numberless = await s.clipPage(
      {
        destination: "order",
        pageUrl: "https://www.amazon.com/orders/view?id=5552001",
        canonicalUrl: shared,
        title: "Your order",
        compactText: "Your order Synthetic produce $10.00",
      },
      read(null),
    );
    expect(numberless.body).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["not_printed"],
    });
    expect(
      await s.match(numberless.body.runShortcode, read(null)),
    ).toMatchObject({ kind: "held" });
    // The sibling grocer's page, numbered, at that canonical URL.
    const later = await s.clipPage(
      {
        destination: "order",
        pageUrl: shared,
        orderId: "SYN-5552001",
        title: "Order SYN-5552001",
        compactText: "Order SYN-5552001 Synthetic produce $10.00",
      },
      read("SYN-5552001"),
    );
    expect(later.body).toMatchObject({
      stage: "needs_review",
      reviewReasons: ["existing_browser_hold"],
    });
    expect(await s.purchasesOf("SYN-5552001")).toEqual([]);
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
});
