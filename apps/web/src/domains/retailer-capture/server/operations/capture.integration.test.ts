import type { BrowserClipOut } from "@cubby/schemas/browser-companion";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  price,
  product,
  sourceOrderObservation,
} from "~/server/db/schema";

import {
  listMemberGrants,
  resolveBrowserInstance,
  revokeMemberGrant,
} from "../repo/grants";
import {
  BROWSER_INSTANCE_HEADER,
  createCaptureHandlers,
  PINNED_CHROME_EXTENSION_ORIGIN,
} from "./capture-endpoint";
import { captureDepsForDatabase } from "./capture-routes";
import { bookingCaptureHandlers } from "./clip-booking.fixtures";
import { printedReceiptReader } from "./printed-receipt.fixtures";

const SHOP_HOST = "shop.example.test";

// Every member, Vendor, order number, item and amount here is synthetic.
describe("Member-bound capture", () => {
  const ctx = withTestDb();
  it("binds the key's member, replays once, refuses another member's order and a revoked key", async () => {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic member",
    });
    const other = await insert(db, "ledgerParty", {
      kind: "member",
      name: "Other member",
    });
    const shop = await insert(db, "vendor", {
      name: "Synthetic shop",
      browserDomains: [SHOP_HOST],
    });
    const foreign = await insert(db, "vendorAccount", {
      ledgerPartyId: other.id,
      vendorId: shop.id,
    });
    const card = await insert(db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "cash" },
      ledgerPartyId: party.id,
    });
    const installationId = crypto.randomUUID();
    const resolved = await resolveBrowserInstance(
      db,
      actor.userId,
      installationId,
      { autoRegister: true, deviceLabel: "Synthetic browser" },
    );
    if (resolved.kind !== "active") throw new Error("Failed to register grant");
    const grant = resolved.grant;
    // Each page prints its receipt, card payment amount included, as text;
    // the synthetic model reads it (a `paymentMethod` alone never pays).
    const printed = new Map<string, Record<string, unknown>>();
    const endpoint = bookingCaptureHandlers(
      db,
      { read: printedReceiptReader(printed) },
      {
        authenticateSession: async (req) =>
          req.headers.get("cookie") === `session=${actor.userId}`
            ? { userId: actor.userId }
            : null,
      },
    );
    const clip = (
      orderId: string,
      total = "10.00",
      browser: Record<string, string> = {
        origin: PINNED_CHROME_EXTENSION_ORIGIN,
      },
    ) => {
      const pageUrl = `https://${SHOP_HOST}/orders/${orderId}`;
      printed.set(pageUrl, {
        "@context": "https://schema.org",
        "@type": "Order",
        orderNumber: orderId,
        orderDate: "2026-01-15",
        totalPaymentDue: { price: total, priceCurrency: "USD" },
        acceptedOffer: [
          {
            "@type": "Offer",
            price: total,
            itemOffered: { "@type": "Product", name: "Synthetic Widget" },
          },
        ],
      });
      return endpoint.clip.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/clip", {
          method: "POST",
          headers: {
            cookie: `session=${actor.userId}`,
            [BROWSER_INSTANCE_HEADER]: installationId,
            "content-type": "application/json",
            ...browser,
          },
          body: JSON.stringify({
            destination: "order",
            pageUrl,
            title: `Order ${orderId}`,
            orderId,
            compactText: `Order ${orderId} Synthetic Widget Total $${total}`,
          }),
        }),
      });
    };
    const observations = (orderId: string) =>
      repositoryQueries(db)
        .select({
          party: sourceOrderObservation.ledgerPartyId,
          route: sourceOrderObservation.route,
        })
        .from(sourceOrderObservation)
        .where(
          eq(
            sourceOrderObservation.sourceExternalKey,
            `clip:${SHOP_HOST}:${orderId}`,
          ),
        );
    await seedBankTransaction(db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(10),
      transactionDate: "2026-01-15",
      postedDate: "2026-01-15",
      merchant: "Synthetic shop",
    });

    // The key names a member, never an account: the clip's Run opens the
    // member's own account at the store and files the order under it.
    const first = (await (await clip("SYN-0001")).json()) as BrowserClipOut;
    expect(first).toMatchObject({
      entity: { kind: "purchase" },
      reviewReasons: [],
    });
    const history = await repositoryQueries(db)
      .select({
        source: auditLog.writeSource,
        channel: auditLog.channel,
        entity: auditLog.entityKind,
        user: auditLog.userId,
      })
      .from(auditLog)
      .where(eq(auditLog.writeSource, "pi_repair"));
    expect(history).toContainEqual({
      source: "pi_repair",
      channel: "mcp",
      entity: "vendorAccount",
      user: actor.userId,
    });
    const again = (await (await clip("SYN-0001")).json()) as BrowserClipOut;
    expect(again.entity?.shortcode).toBe(first.entity?.shortcode);
    const captured = { party: party.id, route: "browser_capture" };
    expect(await observations("SYN-0001")).toEqual([captured]);
    expect((await listMemberGrants(db, actor.userId))[0]?.captureCount).toBe(1);
    // Safari's extension sends its clips over the app's bearer token.
    await clip("SYN-0002", "11.00", { authorization: "Bearer synthetic" });
    expect(await observations("SYN-0002")).toEqual([captured]);

    // An order booked to another member's account at the store is refused,
    // not re-filed under this key's member.
    await insert(db, "purchase", {
      vendorId: shop.id,
      vendorAccountId: foreign.id,
      orderId: "SYN-0005",
      date: "2026-01-15",
    });
    expect((await clip("SYN-0005")).status).toBe(409);
    expect(await observations("SYN-0005")).toEqual([]);

    expect(await revokeMemberGrant(db, actor.userId, grant.id)).toBe(true);
    expect((await clip("SYN-0006")).status).toBe(401);
    expect(await observations("SYN-0006")).toEqual([]);
  });
});

describe("Product capture pricing", () => {
  const ctx = withTestDb();

  afterEach(() => {
    vi.useRealTimers();
  });

  it("saves a Price with seller, page link, rounded cents, and household local date in the same transaction; handles 0, missing, retry, and rollback", async () => {
    const { db, actor } = ctx;
    await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic Clipper",
    });
    const shop = await insert(db, "vendor", {
      name: "Synthetic Outfitters",
      browserDomains: [SHOP_HOST],
    });
    const installationId = crypto.randomUUID();
    const resolved = await resolveBrowserInstance(
      db,
      actor.userId,
      installationId,
      { autoRegister: true, deviceLabel: "Synthetic Chrome" },
    );
    if (resolved.kind !== "active") throw new Error("Failed to register grant");

    const extractedByUrl = new Map<
      string,
      { title: string; price: number | null; currency?: string }
    >();
    const endpoint = createCaptureHandlers(
      captureDepsForDatabase(
        db,
        {
          extractProduct: async (bundle) => {
            const match = extractedByUrl.get(bundle.pageUrl);
            if (!match) return null;
            return {
              title: match.title,
              brand: null,
              variant: null,
              price: match.price,
              currency: match.currency ?? "USD",
              identifiers: [],
              confidence: "high",
            };
          },
        },
        {
          authenticateSession: async (req) =>
            req.headers.get("cookie") === `session=${actor.userId}`
              ? { userId: actor.userId }
              : null,
        },
      ),
    );

    const clipProductPage = (pageUrl: string, title: string) =>
      endpoint.clip.POST({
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
            destination: "product",
            pageUrl,
            title,
            compactText: title,
          }),
        }),
      });

    // 1. Half-cent price near UTC midnight: rounds to cents on household local date,
    //    leaves Product.price null, records seller and page link, and retry does not duplicate.
    vi.useFakeTimers({
      now: new Date("2026-07-23T02:30:00.000Z"),
      toFake: ["Date"],
    });
    const kettleUrl = `https://${SHOP_HOST}/products/synthetic-kettle`;
    extractedByUrl.set(kettleUrl, {
      title: "Synthetic Stovetop Kettle",
      price: 19.995,
    });
    const createdRes = await clipProductPage(
      kettleUrl,
      "Synthetic Stovetop Kettle",
    );
    expect(createdRes.status).toBe(200);
    const createdBody = (await createdRes.json()) as BrowserClipOut;
    expect(createdBody.stage).toBe("created");
    const productCode = createdBody.entity!.shortcode;

    const retryRes = await clipProductPage(
      kettleUrl,
      "Synthetic Stovetop Kettle",
    );
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as BrowserClipOut;
    expect(retryBody.stage).toBe("updated");
    expect(retryBody.entity?.shortcode).toBe(productCode);

    const [kettleRow] = await repositoryQueries(db)
      .select({ id: product.id, price: product.price })
      .from(product)
      .where(eq(product.shortcode, productCode));
    expect(kettleRow?.price).toBeNull();
    const kettlePrices = await repositoryQueries(db)
      .select()
      .from(price)
      .where(eq(price.productId, kettleRow!.id));
    expect(kettlePrices).toHaveLength(1);
    expect(kettlePrices[0]).toMatchObject({
      vendorId: shop.id,
      seenOn: "2026-07-22",
      price: 2000n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      sourceUrl: kettleUrl,
    });
    vi.useRealTimers();

    // 2. A page that prints 0 has a placeholder, not a free item.
    const freeUrl = `https://${SHOP_HOST}/products/synthetic-free-guide`;
    extractedByUrl.set(freeUrl, {
      title: "Synthetic Free Guide",
      price: 0,
    });
    const freeRes = await clipProductPage(freeUrl, "Synthetic Free Guide");
    expect(freeRes.status).toBe(200);
    const freeBody = (await freeRes.json()) as BrowserClipOut;
    const [freeRow] = await repositoryQueries(db)
      .select({ id: product.id, price: product.price })
      .from(product)
      .where(eq(product.shortcode, freeBody.entity!.shortcode));
    expect(freeRow?.price).toBeNull();
    expect(
      await repositoryQueries(db)
        .select({ price: price.price, estimated: price.estimated })
        .from(price)
        .where(eq(price.productId, freeRow!.id)),
    ).toEqual([]);

    // 3. Missing, sub-cent rounding to $0, or invalid negative price saves no Price.
    for (const [slug, title, badPrice] of [
      ["unpriced", "Synthetic Unpriced Tray", null],
      ["subcent", "Synthetic Subcent Tray", 0.004],
      ["neg-tiny", "Synthetic Negative Tray", -0.001],
    ] as const) {
      const url = `https://${SHOP_HOST}/products/${slug}`;
      extractedByUrl.set(url, { title, price: badPrice });
      const res = await clipProductPage(url, title);
      expect(res.status).toBe(200);
      const body = (await res.json()) as BrowserClipOut;
      const [row] = await repositoryQueries(db)
        .select({ id: product.id, price: product.price })
        .from(product)
        .where(eq(product.shortcode, body.entity!.shortcode));
      expect(row?.price).toBeNull();
      expect(
        await repositoryQueries(db)
          .select({ id: price.id })
          .from(price)
          .where(eq(price.productId, row!.id)),
      ).toEqual([]);
    }

    // A later clip of a Product saved without a price adds it once; a price in
    // another currency is not one.
    const trayUrl = `https://${SHOP_HOST}/products/unpriced`;
    const trayTitle = "Synthetic Unpriced Tray";
    const clipTray = async (asked: number, currency: string) => {
      extractedByUrl.set(trayUrl, { title: trayTitle, price: asked, currency });
      const res = await clipProductPage(trayUrl, trayTitle);
      expect(res.status).toBe(200);
      const body = (await res.json()) as BrowserClipOut;
      expect(body.stage).toBe("updated");
      return repositoryQueries(db)
        .select({
          price: price.price,
          vendorId: price.vendorId,
          sourceUrl: price.sourceUrl,
        })
        .from(price)
        .innerJoin(product, eq(product.id, price.productId))
        .where(
          and(
            eq(product.shortcode, body.entity!.shortcode),
            eq(price.amountValue, 1),
          ),
        );
    };
    const added = [{ price: 2400n, vendorId: shop.id, sourceUrl: trayUrl }];
    expect(await clipTray(30, "EUR")).toEqual([]);
    // The same dollars for a three-pack, a different unit, or an estimate today
    // are different offers; dedupe distinguishes amount value, amount unit,
    // estimated flag and (for an unknown seller) source URL.
    const [tray] = await repositoryQueries(db)
      .select({ id: product.id })
      .from(product)
      .where(eq(product.name, trayTitle));
    for (const distinct of [
      { amountValue: 3, amountUnit: "each", estimated: false },
      { amountValue: 1, amountUnit: "lb", estimated: false },
      { amountValue: 1, amountUnit: "each", estimated: true },
    ] as const) {
      await insert(db, "price", {
        productId: tray!.id,
        vendorId: shop.id,
        seenOn: householdLocalDate(),
        price: 2400n,
        ...distinct,
      });
    }
    const ownEach = () =>
      repositoryQueries(db)
        .select({
          price: price.price,
          vendorId: price.vendorId,
          sourceUrl: price.sourceUrl,
        })
        .from(price)
        .where(
          and(
            eq(price.productId, tray!.id),
            eq(price.vendorId, shop.id),
            eq(price.amountValue, 1),
            eq(price.amountUnit, "each"),
            eq(price.estimated, false),
          ),
        );
    await clipTray(24, "USD");
    expect(await ownEach()).toEqual(added);
    await clipTray(24, "USD");
    expect(await ownEach()).toEqual(added);

    // Unknown seller: dedupe distinguishes sourceUrl.
    const unknownA = "https://unknown.example.test/items/tray?ref=a";
    const unknownB = "https://unknown.example.test/items/tray?ref=b";
    extractedByUrl.set(unknownA, {
      title: trayTitle,
      price: 24,
      currency: "USD",
    });
    extractedByUrl.set(unknownB, {
      title: trayTitle,
      price: 24,
      currency: "USD",
    });
    for (const url of [unknownA, unknownA, unknownB]) {
      const res = await clipProductPage(url, trayTitle);
      expect(res.status).toBe(200);
    }
    const unknownUrls = (
      await repositoryQueries(db)
        .select({ sourceUrl: price.sourceUrl })
        .from(price)
        .where(
          and(
            eq(price.productId, tray!.id),
            eq(price.amountValue, 1),
            eq(price.amountUnit, "each"),
            eq(price.estimated, false),
          ),
        )
    )
      .map((row) => row.sourceUrl)
      .filter((url): url is string =>
        Boolean(url?.startsWith("https://unknown.example.test/")),
      )
      .toSorted((a, b) => a.localeCompare(b));
    expect(unknownUrls).toEqual([unknownA, unknownB]);

    // Auto-matched unpriced small variant: reader returning large SKU at $39
    // must not price the small Product.
    const shirtUrl = `https://${SHOP_HOST}/products/synthetic-shirt`;
    const smallShirt = await insert(db, "product", {
      name: "Synthetic Shirt — Small",
      size: "Small",
    });
    const smallClipRes = await endpoint.clip.POST({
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
          destination: "product",
          pageUrl: shirtUrl,
          title: "Synthetic Shirt",
          targetProductId: smallShirt.shortcode,
          jsonLd: [
            {
              "@type": "Product",
              name: "Synthetic Shirt",
              sku: "SHIRT-S",
            },
          ],
        }),
      }),
    });
    expect(smallClipRes.status).toBe(200);
    const largeEndpoint = createCaptureHandlers(
      captureDepsForDatabase(
        db,
        {
          extractProduct: async () => ({
            title: "Synthetic Shirt",
            brand: null,
            variant: "Large",
            price: 39,
            currency: "USD",
            identifiers: [{ kind: "sku", value: "SHIRT-L" }],
            confidence: "high",
          }),
        },
        {
          authenticateSession: async (req) =>
            req.headers.get("cookie") === `session=${actor.userId}`
              ? { userId: actor.userId }
              : null,
        },
      ),
    );
    const autoMatchRes = await largeEndpoint.clip.POST({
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
          destination: "product",
          pageUrl: shirtUrl,
          title: "Synthetic Shirt",
          compactText: "Synthetic Shirt Large $39",
        }),
      }),
    });
    expect(autoMatchRes.status).toBe(200);
    expect(
      await repositoryQueries(db)
        .select({ id: price.id })
        .from(price)
        .where(eq(price.productId, smallShirt.id)),
    ).toEqual([]);

    // 4. If the Price write fails inside the transaction (e.g. out-of-range amount),
    //    the Product rolls back too so no Product is left without its Price.
    const rollbackUrl = `https://${SHOP_HOST}/products/synthetic-overflow`;
    extractedByUrl.set(rollbackUrl, {
      title: "Synthetic Overflow Item",
      price: 1e13,
    });
    const failedRes = await clipProductPage(
      rollbackUrl,
      "Synthetic Overflow Item",
    );
    expect(failedRes.status).toBeGreaterThanOrEqual(400);
    expect(
      await repositoryQueries(db)
        .select({ id: product.id })
        .from(product)
        .where(eq(product.name, "Synthetic Overflow Item")),
    ).toEqual([]);
  });
});
