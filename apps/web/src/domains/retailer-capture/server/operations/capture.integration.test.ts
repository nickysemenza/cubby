import type {
  BrowserClipOut,
  BrowserContextOut,
} from "@cubby/schemas/browser-companion";
import {
  parseShortcodeFor,
  type PriceId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { pagePrice } from "@cubby/schemas/values/page-price";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  readVendor,
  readVendorById,
  replaceVendorLogo,
} from "~/domains/vendor/server/repo/vendor";
import { createVendorLogoService } from "~/domains/vendor/server/service/vendor-logo.service";
import { householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { acquireMoneyLock, withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  price,
  product,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { singularAttachmentImageIds } from "~/server/entity-kernel/repo/singular-attachment";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";

import {
  fenceGrant,
  GrantFenceError,
  listMemberGrants,
  resolveBrowserInstance,
  revokeMemberGrant,
} from "../repo/grants";
import {
  BROWSER_INSTANCE_HEADER,
  createCaptureHandlers,
  isNativeBearerCaptureRequest,
} from "./capture-endpoint";
import { captureDepsForDatabase } from "./capture-routes";
import { bookingCaptureHandlers } from "./clip-booking.fixtures";
import { printedReceiptReader } from "./printed-receipt.fixtures";
import { kernelContext } from "./staged-media";

const SHOP_HOST = "shop.example.test";

/** A Product clip as the extension sends it: the page's own price verdict, and
 * `enrich` when the member picked the Product. */
const extensionClip = (page: {
  pageUrl: string;
  jsonLd?: unknown[];
  targetProductId?: string;
  [field: string]: unknown;
}) => ({
  destination: "product",
  ...(page.targetProductId ? { intent: "enrich" } : {}),
  pagePrice: pagePrice(
    page.pageUrl,
    (page.jsonLd ?? []).map((node) => JSON.stringify(node)),
    page.jsonLd ?? [],
  ),
  ...page,
});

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
        authenticateSession: async (req) => {
          if (isNativeBearerCaptureRequest(req)) {
            return req.headers.get("authorization") === "Bearer synthetic"
              ? { userId: actor.userId }
              : null;
          }
          return req.headers.get("cookie") === `session=${actor.userId}`
            ? { userId: actor.userId }
            : null;
        },
      },
    );
    const clip = (
      orderId: string,
      total = "10.00",
      browser: Record<string, string> = {
        cookie: `session=${actor.userId}`,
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
    // Safari's extension sends its clips over the app's bearer token without cookies.
    expect(
      (
        await clip("SYN-0002", "11.00", {
          authorization: "Bearer invalid-synthetic",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await clip("SYN-0002", "11.00", {
          authorization: "Bearer synthetic",
        })
      ).status,
    ).toBe(200);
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

    const clipProductPage = (
      pageUrl: string,
      title: string,
      targetProductId?: string,
      intent?: "enrich",
    ) =>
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
            ...(targetProductId ? { targetProductId } : {}),
            ...(intent ? { intent } : {}),
          }),
        }),
      });

    // 1. Whole-cent price near UTC midnight: records cents on household local date,
    //    records seller and page link, and retry does not duplicate.
    vi.useFakeTimers({
      now: new Date("2026-07-23T02:30:00.000Z"),
      toFake: ["Date"],
    });
    const kettleUrl = `https://${SHOP_HOST}/products/synthetic-kettle`;
    extractedByUrl.set(kettleUrl, {
      title: "Synthetic Stovetop Kettle",
      price: 19.99,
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
      .select({ id: product.id })
      .from(product)
      .where(eq(product.shortcode, productCode));
    expect(kettleRow).toBeDefined();
    const kettlePrices = await repositoryQueries(db)
      .select()
      .from(price)
      .where(eq(price.productId, kettleRow!.id));
    expect(kettlePrices).toHaveLength(1);
    expect(kettlePrices[0]).toMatchObject({
      vendorId: shop.id,
      seenOn: "2026-07-22",
      price: 1999n,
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
      .select({ id: product.id })
      .from(product)
      .where(eq(product.shortcode, freeBody.entity!.shortcode));
    expect(freeRow).toBeDefined();
    expect(
      await repositoryQueries(db)
        .select({ price: price.price, estimated: price.estimated })
        .from(price)
        .where(eq(price.productId, freeRow!.id)),
    ).toEqual([]);

    // 3. Missing, fractional-cent, or invalid negative price saves no Price.
    for (const [slug, title, badPrice] of [
      ["unpriced", "Synthetic Unpriced Tray", null],
      ["subcent", "Synthetic Subcent Tray", 0.004],
      ["subcent-up", "Synthetic Subcent Up Tray", 0.009],
      ["halfcent", "Synthetic Halfcent Tray", 19.995],
      ["neg-tiny", "Synthetic Negative Tray", -0.001],
    ] as const) {
      const url = `https://${SHOP_HOST}/products/${slug}`;
      extractedByUrl.set(url, { title, price: badPrice });
      const res = await clipProductPage(url, title);
      expect(res.status).toBe(200);
      const body = (await res.json()) as BrowserClipOut;
      const [row] = await repositoryQueries(db)
        .select({ id: product.id })
        .from(product)
        .where(eq(product.shortcode, body.entity!.shortcode));
      expect(row).toBeDefined();
      expect(
        await repositoryQueries(db)
          .select({ id: price.id })
          .from(price)
          .where(eq(price.productId, row!.id)),
      ).toEqual([]);
    }

    // A later targeted clip of a Product saved without a price adds it once;
    // an automatic match never writes a price, and a foreign currency is ignored.
    const trayUrl = `https://${SHOP_HOST}/products/unpriced`;
    const trayTitle = "Synthetic Unpriced Tray";
    const [tray] = await repositoryQueries(db)
      .select({ id: product.id, shortcode: product.shortcode })
      .from(product)
      .where(eq(product.name, trayTitle));
    const clipTray = async (
      asked: number,
      currency: string,
      targetProductId?: string,
      intent: "enrich" | null = targetProductId ? "enrich" : null,
    ) => {
      extractedByUrl.set(trayUrl, { title: trayTitle, price: asked, currency });
      const res = await clipProductPage(
        trayUrl,
        trayTitle,
        targetProductId,
        intent ?? undefined,
      );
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
        .where(
          and(
            eq(price.productId, tray!.id),
            eq(price.amountValue, 1),
            eq(price.amountUnit, "each"),
            eq(price.estimated, false),
          ),
        );
    };
    const added = [{ price: 2400n, vendorId: shop.id, sourceUrl: trayUrl }];
    expect(await clipTray(24, "USD")).toEqual([]);
    // Automatic targetProductId without enrich intent (clipDirectMedia) never records a price.
    expect(await clipTray(24, "USD", tray!.shortcode, null)).toEqual([]);
    expect(await clipTray(30, "EUR", tray!.shortcode)).toEqual([]);
    // The same dollars for a three-pack, a different unit, or an estimate today
    // are different offers; dedupe distinguishes amount value, amount unit,
    // estimated flag and (for an unknown seller) host.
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
    expect(await clipTray(24, "USD", tray!.shortcode)).toEqual(added);
    expect(await clipTray(24, "USD", tray!.shortcode)).toEqual(added);

    // Unknown seller: the page's host stands in for the store, not its exact URL.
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
      const res = await clipProductPage(
        url,
        trayTitle,
        tray!.shortcode,
        "enrich",
      );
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
    expect(unknownUrls).toEqual([unknownA]);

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

describe("Store creation and seller healing", () => {
  const ctx = withTestDb();

  it("creates the store Vendor on targeted re-clip, heals same-host seller-less Prices (undoable), sets Brand, fetches logo once, and ignores other hosts", async () => {
    const { db, actor } = ctx;
    await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic Clipper",
    });
    const installationId = crypto.randomUUID();
    const resolved = await resolveBrowserInstance(
      db,
      actor.userId,
      installationId,
      { autoRegister: true, deviceLabel: "Synthetic Chrome" },
    );
    if (resolved.kind !== "active") throw new Error("Failed to register grant");

    const kettle = await insert(db, "product", {
      name: "Synthetic Cast Kettle",
    });
    const unbranded = await insert(db, "product", {
      name: "Synthetic Unbranded Pan",
    });
    // Explicit None decision on Brand must never be overridden by a clip.
    await executeEntity(
      kernelContext(db, actor),
      entityBrowserMutationCommandSchema.parse({
        action: "update",
        entity: "product",
        id: unbranded.shortcode,
        data: { brandId: null },
      }),
    );

    const today = householdLocalDate();
    const earlierPrice = await insert(db, "price", {
      productId: kettle.id,
      vendorId: null,
      seenOn: today,
      price: 4900n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      sourceUrl: "https://www.acme-works.test/products/kettle",
    });
    const estimatedPrice = await insert(db, "price", {
      productId: kettle.id,
      vendorId: null,
      seenOn: "2026-06-01",
      price: 4500n,
      amountValue: 1,
      amountUnit: "each",
      estimated: true,
      sourceUrl: "http://acme-works.test/products/kettle?ref=old",
    });
    const otherHostPrice = await insert(db, "price", {
      productId: kettle.id,
      vendorId: null,
      seenOn: today,
      price: 4900n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      sourceUrl: "https://other-works.test/products/kettle",
    });

    const fetchVendorLogo = vi.fn(async () => {
      throw new Error("Synthetic offline logo probe");
    });
    const endpoint = createCaptureHandlers(
      captureDepsForDatabase(
        db,
        {},
        {
          authenticateSession: async (req) =>
            req.headers.get("cookie") === `session=${actor.userId}`
              ? { userId: actor.userId }
              : null,
          fetchVendorLogo,
        },
      ),
    );

    const acmeJsonLd = [
      {
        "@context": "https://schema.org",
        "@type": "Product",
        name: "Synthetic Cast Kettle",
        brand: { "@type": "Brand", name: "Acme Works" },
        offers: {
          "@type": "Offer",
          price: "49.00",
          priceCurrency: "USD",
          seller: { "@type": "Organization", name: "Acme Works" },
        },
      },
    ];
    const postClip = (
      targetProductId: string,
      name: string,
      pageUrl = "https://acme-works.test/products/kettle",
    ) =>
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
          body: JSON.stringify(
            extensionClip({
              pageUrl,
              title: name,
              compactText: `${name} $49.00`,
              targetProductId,
              jsonLd: acmeJsonLd,
            }),
          ),
        }),
      });

    // First targeted re-clip creates the Vendor, heals earlier Prices, sets Brand, and triggers logo fetch once.
    const firstRes = await postClip(kettle.shortcode, "Synthetic Cast Kettle");
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as BrowserClipOut;
    expect(firstBody.stage).toBe("updated");
    expect(firstBody.preview?.summary).toContain("Added Acme Works as a store");

    const acmeVendors = await repositoryQueries(db)
      .select({
        id: vendor.id,
        shortcode: vendor.shortcode,
        name: vendor.name,
        website: vendor.website,
      })
      .from(vendor)
      .where(eq(vendor.name, "Acme Works"));
    expect(acmeVendors).toHaveLength(1);
    const acme = acmeVendors[0]!;
    expect(acme.website).toBe("https://acme-works.test");
    expect(fetchVendorLogo).toHaveBeenCalledTimes(1);
    expect(fetchVendorLogo).toHaveBeenCalledWith(
      db,
      acme.shortcode,
      expect.objectContaining({ userId: actor.userId }),
      expect.objectContaining({
        beforeWrite: expect.any(Function),
        skipIfPresent: true,
      }),
    );

    const [kettleAfter] = await repositoryQueries(db)
      .select({ brandId: product.brandId })
      .from(product)
      .where(eq(product.id, kettle.id));
    expect(kettleAfter?.brandId).toBe(acme.id);

    const todayAcmePrices = await repositoryQueries(db)
      .select({
        id: price.id,
        shortcode: price.shortcode,
        vendorId: price.vendorId,
        sourceUrl: price.sourceUrl,
      })
      .from(price)
      .where(
        and(
          eq(price.productId, kettle.id),
          eq(price.seenOn, today),
          eq(price.estimated, false),
        ),
      );
    // One healed acme-works.test Price + one untouched other-works.test Price; no duplicate added.
    expect(todayAcmePrices).toHaveLength(2);
    expect(
      todayAcmePrices.find((row) => row.id === earlierPrice.id)?.vendorId,
    ).toBe(acme.id);
    expect(
      todayAcmePrices.find((row) => row.id === otherHostPrice.id)?.vendorId,
    ).toBeNull();

    const [healedEstimated] = await repositoryQueries(db)
      .select({ vendorId: price.vendorId })
      .from(price)
      .where(eq(price.id, estimatedPrice.id));
    expect(healedEstimated?.vendorId).toBe(acme.id);

    // Clipping again duplicates nothing and does not re-fetch the logo.
    const secondRes = await postClip(kettle.shortcode, "Synthetic Cast Kettle");
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as BrowserClipOut;
    expect(secondBody.preview?.summary).not.toContain(
      "Added Acme Works as a store",
    );
    expect(fetchVendorLogo).toHaveBeenCalledTimes(1);
    expect(
      await repositoryQueries(db)
        .select({ id: vendor.id })
        .from(vendor)
        .where(eq(vendor.name, "Acme Works")),
    ).toHaveLength(1);
    expect(
      await repositoryQueries(db)
        .select({ id: price.id })
        .from(price)
        .where(
          and(
            eq(price.productId, kettle.id),
            eq(price.seenOn, today),
            eq(price.estimated, false),
          ),
        ),
    ).toHaveLength(2);

    // Explicit None decision on Brand is preserved even on an explicitly targeted clip.
    const unbrandedRes = await postClip(
      unbranded.shortcode,
      "Synthetic Unbranded Pan",
      "https://acme-works.test/products/pan",
    );
    expect(unbrandedRes.status).toBe(200);
    const [unbrandedAfter] = await repositoryQueries(db)
      .select({ brandId: product.brandId })
      .from(product)
      .where(eq(product.id, unbranded.id));
    expect(unbrandedAfter?.brandId).toBeNull();

    // Prove seller healing is audited and can be undone via the entity update path.
    const healAudits = await repositoryQueries(db)
      .select({ action: auditLog.action, changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "price"),
          eq(auditLog.entityId, earlierPrice.id),
          eq(auditLog.action, "update"),
        ),
      );
    expect(healAudits).toHaveLength(1);
    const priorVendorId = (
      healAudits[0]!.changes as {
        vendorId?: { from: string | null; to: string | null };
      }
    ).vendorId;
    expect(priorVendorId).toEqual({ from: null, to: acme.id });

    await executeEntity(
      kernelContext(db, actor),
      entityBrowserMutationCommandSchema.parse({
        action: "update",
        entity: "price",
        id: earlierPrice.shortcode,
        data: { vendorId: priorVendorId!.from },
      }),
    );
    const [revertedPrice] = await repositoryQueries(db)
      .select({ vendorId: price.vendorId })
      .from(price)
      .where(eq(price.id, earlierPrice.id));
    expect(revertedPrice?.vendorId).toBeNull();

    // Deliberate removal: once cleared to null, context does not offer Add store and re-clipping leaves it null.
    const ctxAfterClear = await endpoint.context.POST({
      params: {},
      request: new Request("https://cubby.example.test/api/capture/context", {
        method: "POST",
        headers: {
          cookie: `session=${actor.userId}`,
          [BROWSER_INSTANCE_HEADER]: installationId,
          origin: PINNED_CHROME_EXTENSION_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          url: "https://acme-works.test/products/kettle",
          title: "Synthetic Cast Kettle",
          match: "exact",
        }),
      }),
    });
    expect(ctxAfterClear.status).toBe(200);
    expect(
      ((await ctxAfterClear.json()) as BrowserContextOut).product?.lacksSeller,
    ).toBe(false);

    const thirdRes = await postClip(kettle.shortcode, "Synthetic Cast Kettle");
    expect(thirdRes.status).toBe(200);
    const [stillCleared] = await repositoryQueries(db)
      .select({ vendorId: price.vendorId })
      .from(price)
      .where(eq(price.id, earlierPrice.id));
    expect(stillCleared?.vendorId).toBeNull();
  });

  it("enforces healing scope, lacksSeller gating, single-host canonical scope, and no duplicate prices", async () => {
    const { db, actor } = ctx;
    await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic Scope Member",
    });
    const installationId = crypto.randomUUID();
    const resolved = await resolveBrowserInstance(
      db,
      actor.userId,
      installationId,
      { autoRegister: true, deviceLabel: "Synthetic Chrome" },
    );
    if (resolved.kind !== "active") throw new Error("Failed to register grant");

    const fetchVendorLogo = vi.fn(async () => ({
      output: {} as never,
      entityId: "" as never,
    }));
    const endpoint = createCaptureHandlers(
      captureDepsForDatabase(
        db,
        {},
        {
          authenticateSession: async (req) =>
            req.headers.get("cookie") === `session=${actor.userId}`
              ? { userId: actor.userId }
              : null,
          fetchVendorLogo,
        },
      ),
    );
    const headers = {
      cookie: `session=${actor.userId}`,
      [BROWSER_INSTANCE_HEADER]: installationId,
      origin: PINNED_CHROME_EXTENSION_ORIGIN,
      "content-type": "application/json",
    };
    const postContext = async (body: Record<string, unknown>) => {
      const res = await endpoint.context.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/context", {
          method: "POST",
          headers,
          body: JSON.stringify({ match: "exact", ...body }),
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as BrowserContextOut;
    };
    const postClip = async (body: Parameters<typeof extensionClip>[0]) => {
      const res = await endpoint.clip.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/clip", {
          method: "POST",
          headers,
          body: JSON.stringify(extensionClip(body)),
        }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as BrowserClipOut;
    };

    // 1. Sub-path Vendor must never heal and must not trigger lacksSeller.
    await insert(db, "vendor", {
      name: "Subpath Brand",
      website: "https://www.bigstore.example/brands/x",
    });
    const subpathProd = await insert(db, "product", {
      name: "Synthetic Subpath Item",
    });
    const subpathPrice = await insert(db, "price", {
      productId: subpathProd.id,
      vendorId: null,
      seenOn: "2026-06-01",
      price: 2500n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      sourceUrl: "https://www.bigstore.example/brands/x/item",
    });
    expect(
      (
        await postContext({
          url: "https://www.bigstore.example/brands/x/item",
          title: "Synthetic Subpath Item",
        })
      ).product?.lacksSeller,
    ).toBe(false);
    await postClip({
      pageUrl: "https://www.bigstore.example/brands/x/item",
      title: "Synthetic Subpath Item",
      targetProductId: subpathProd.shortcode,
      jsonLd: [
        {
          "@type": "Product",
          name: "Synthetic Subpath Item",
          offers: { "@type": "Offer", price: "25.00", priceCurrency: "USD" },
        },
      ],
    });
    expect(
      (
        await repositoryQueries(db)
          .select({ vendorId: price.vendorId })
          .from(price)
          .where(eq(price.id, subpathPrice.id))
      )[0]?.vendorId,
    ).toBeNull();

    // 2. Ambiguous store and marketplace never set lacksSeller or heal.
    await insert(db, "vendor", {
      name: "Tied Store A",
      website: "https://tied-store.test/",
    });
    await insert(db, "vendor", {
      name: "Tied Store B",
      website: "https://tied-store.test/",
    });
    const tiedProd = await insert(db, "product", {
      name: "Synthetic Tied Item",
    });
    await insert(db, "price", {
      productId: tiedProd.id,
      vendorId: null,
      seenOn: "2026-06-01",
      price: 1900n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      sourceUrl: "https://tied-store.test/p/1",
    });
    expect(
      (
        await postContext({
          url: "https://tied-store.test/p/1",
          title: "Synthetic Tied Item",
        })
      ).product?.lacksSeller,
    ).toBe(false);

    await insert(db, "vendor", {
      name: "Ebay UK",
      website: "https://www.ebay.co.uk/",
    });
    const marketProd = await insert(db, "product", {
      name: "Synthetic Market Item",
    });
    const marketPrice = await insert(db, "price", {
      productId: marketProd.id,
      vendorId: null,
      seenOn: "2026-06-01",
      price: 3000n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      sourceUrl: "https://www.ebay.co.uk/itm/1",
    });
    expect(
      (
        await postContext({
          url: "https://www.ebay.co.uk/itm/1",
          title: "Synthetic Market Item",
        })
      ).product?.lacksSeller,
    ).toBe(false);
    await postClip({
      pageUrl: "https://www.ebay.co.uk/itm/1",
      title: "Synthetic Market Item",
      targetProductId: marketProd.shortcode,
      jsonLd: [
        {
          "@type": "Product",
          name: "Synthetic Market Item",
          offers: { "@type": "Offer", price: "30.00", priceCurrency: "USD" },
        },
      ],
    });
    expect(
      (
        await repositoryQueries(db)
          .select({ vendorId: price.vendorId })
          .from(price)
          .where(eq(price.id, marketPrice.id))
      )[0]?.vendorId,
    ).toBeNull();

    // 3. Only the page's own host heals (not a canonical on another host), and healing an older-date identical Price adds no second Price.
    const canonProd = await insert(db, "product", {
      name: "Synthetic Canon Mug",
    });
    const pageHostPrice = await insert(db, "price", {
      productId: canonProd.id,
      vendorId: null,
      seenOn: "2026-06-01",
      price: 4900n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      sourceUrl: "https://shop.canon-works.test/products/mug",
    });
    const canonHostPrice = await insert(db, "price", {
      productId: canonProd.id,
      vendorId: null,
      seenOn: "2026-05-01",
      price: 4200n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      sourceUrl: "https://canon-works.test/products/mug",
    });
    expect(
      (
        await postContext({
          url: "https://shop.canon-works.test/products/mug",
          canonicalUrl: "https://canon-works.test/products/mug",
          title: "Synthetic Canon Mug",
        })
      ).product?.lacksSeller,
    ).toBe(true);
    await postClip({
      intent: "enrich",
      pageUrl: "https://shop.canon-works.test/products/mug",
      canonicalUrl: "https://canon-works.test/products/mug",
      title: "Synthetic Canon Mug",
      targetProductId: canonProd.shortcode,
      jsonLd: [
        {
          "@type": "Product",
          name: "Synthetic Canon Mug",
          brand: "Canon Works",
          offers: { "@type": "Offer", price: "49.00", priceCurrency: "USD" },
        },
      ],
    });
    const canonPricesAfter = await repositoryQueries(db)
      .select({ id: price.id, vendorId: price.vendorId })
      .from(price)
      .where(eq(price.productId, canonProd.id));
    // Only the page host healed; the canonical's host stays untouched, and NO third (duplicate) Price was added despite 2026-06-01 date!
    expect(canonPricesAfter).toHaveLength(2);
    expect(
      canonPricesAfter.find((row) => row.id === pageHostPrice.id)?.vendorId,
    ).not.toBeNull();
    expect(
      canonPricesAfter.find((row) => row.id === canonHostPrice.id)?.vendorId,
    ).toBeNull();
    expect(
      (
        await postContext({
          url: "https://shop.canon-works.test/products/mug",
          canonicalUrl: "https://canon-works.test/products/mug",
          title: "Synthetic Canon Mug",
        })
      ).product?.lacksSeller,
    ).toBe(false);
    expect(
      (
        await postContext({
          url: "https://canon-works.test/products/mug",
          title: "Synthetic Canon Mug",
        })
      ).product?.lacksSeller,
    ).toBe(true);

    // 4. Click that finds no store adds no duplicate seller-less Price and replies in plain words.
    const mysteryProd = await insert(db, "product", {
      name: "Synthetic Mystery Spoon",
    });
    await insert(db, "price", {
      productId: mysteryProd.id,
      vendorId: null,
      seenOn: "2026-06-01",
      price: 1500n,
      amountValue: 1,
      amountUnit: "each",
      estimated: false,
      sourceUrl: "https://mystery-shop.test/products/spoon",
    });
    const mysteryOut = await postClip({
      intent: "enrich",
      pageUrl: "https://mystery-shop.test/products/spoon",
      title: "Synthetic Mystery Spoon",
      targetProductId: mysteryProd.shortcode,
      jsonLd: [
        {
          "@type": "Product",
          name: "Synthetic Mystery Spoon",
          brand: "Unrelated Maker",
          offers: { "@type": "Offer", price: "15.00", priceCurrency: "USD" },
        },
      ],
    });
    expect(mysteryOut.preview?.summary).toContain(
      "No store added: Cubby couldn’t tell which store this is",
    );
    expect(
      await repositoryQueries(db)
        .select({ id: price.id })
        .from(price)
        .where(eq(price.productId, mysteryProd.id)),
    ).toHaveLength(1);
  });

  it("retries new-product create without brandId on collision, respects Brand vetoes, caps heals at 20, and fences logo and store lock order", async () => {
    const { db, actor } = ctx;
    await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic Edge Member",
    });
    const installationId = crypto.randomUUID();
    const resolved = await resolveBrowserInstance(
      db,
      actor.userId,
      installationId,
      { autoRegister: true, deviceLabel: "Synthetic Chrome" },
    );
    if (resolved.kind !== "active") throw new Error("Failed to register grant");

    const fetchVendorLogo = vi.fn(async () => ({
      output: {} as never,
      entityId: "" as never,
    }));
    const endpoint = createCaptureHandlers(
      captureDepsForDatabase(
        db,
        {},
        {
          authenticateSession: async (req) =>
            req.headers.get("cookie") === `session=${actor.userId}`
              ? { userId: actor.userId }
              : null,
          fetchVendorLogo,
        },
      ),
    );
    const headers = {
      cookie: `session=${actor.userId}`,
      [BROWSER_INSTANCE_HEADER]: installationId,
      origin: PINNED_CHROME_EXTENSION_ORIGIN,
      "content-type": "application/json",
    };

    // 8. Brand collision on new product retries once without brandId.
    const retryVendor = await insert(db, "vendor", {
      name: "Brand Retry",
      website: "https://brand-retry.test",
    });
    const existingBranded = await insert(db, "product", {
      name: "Synthetic Retry Mug",
      brandId: retryVendor.id,
    });
    const retryRes = await endpoint.clip.POST({
      params: {},
      request: new Request("https://cubby.example.test/api/capture/clip", {
        method: "POST",
        headers,
        body: JSON.stringify(
          extensionClip({
            forceCreate: true,
            pageUrl: "https://brand-retry.test/products/mug-2",
            title: "Synthetic Retry Mug",
            jsonLd: [
              {
                "@type": "Product",
                name: "Synthetic Retry Mug",
                brand: "Brand Retry",
                offers: {
                  "@type": "Offer",
                  price: "22.00",
                  priceCurrency: "USD",
                },
              },
            ],
          }),
        ),
      }),
    });
    expect(retryRes.status).toBe(200);
    const retryOut = (await retryRes.json()) as BrowserClipOut;
    expect(retryOut.stage).toBe("created");
    expect(retryOut.entity?.shortcode).not.toBe(existingBranded.shortcode);
    const [retriedProd] = await repositoryQueries(db)
      .select({ brandId: product.brandId })
      .from(product)
      .where(eq(product.shortcode, retryOut.entity!.shortcode));
    expect(retriedProd?.brandId).toBeNull();

    // 9. Veto decision on brandId for that Vendor blocks setProductBrand.
    const vetoedProd = await insert(db, "product", {
      name: "Synthetic Vetoed Mug",
    });
    await repositoryQueries(db)
      .insert(decision)
      .values({
        channel: "veto",
        kind: "veto",
        subject: recordScopeKey("product", vetoedProd.id),
        slot: `brandId\u001f${retryVendor.id}`,
        field: "brandId",
        value: retryVendor.id,
        actorKind: "member",
        actorId: actor.userId,
      });
    const vetoRes = await endpoint.clip.POST({
      params: {},
      request: new Request("https://cubby.example.test/api/capture/clip", {
        method: "POST",
        headers,
        body: JSON.stringify(
          extensionClip({
            pageUrl: "https://brand-retry.test/products/vetoed-mug",
            title: "Synthetic Vetoed Mug",
            targetProductId: vetoedProd.shortcode,
            jsonLd: [
              {
                "@type": "Product",
                name: "Synthetic Vetoed Mug",
                brand: "Brand Retry",
                offers: {
                  "@type": "Offer",
                  price: "22.00",
                  priceCurrency: "USD",
                },
              },
            ],
          }),
        ),
      }),
    });
    expect(vetoRes.status).toBe(200);
    const [vetoedAfter] = await repositoryQueries(db)
      .select({ brandId: product.brandId })
      .from(product)
      .where(eq(product.id, vetoedProd.id));
    expect(vetoedAfter?.brandId).toBeNull();

    // 10. Large heal is capped at 20 Prices and adds no copy of the latest one.
    const bulkProd = await insert(db, "product", {
      name: "Synthetic Bulk Widget",
    });
    for (let i = 0; i < 105; i++) {
      await insert(db, "price", {
        productId: bulkProd.id,
        vendorId: null,
        seenOn: "2026-06-01",
        price: 1000n,
        amountValue: 1,
        amountUnit: "each",
        estimated: false,
        sourceUrl: `https://bulk-heal.test/p/${i}`,
      });
    }
    const bulkRes = await endpoint.clip.POST({
      params: {},
      request: new Request("https://cubby.example.test/api/capture/clip", {
        method: "POST",
        headers,
        body: JSON.stringify(
          extensionClip({
            pageUrl: "https://bulk-heal.test/p/0",
            title: "Synthetic Bulk Widget",
            targetProductId: bulkProd.shortcode,
            jsonLd: [
              {
                "@type": "Product",
                name: "Synthetic Bulk Widget",
                brand: "Bulk Heal",
                offers: {
                  "@type": "Offer",
                  price: "10.00",
                  priceCurrency: "USD",
                },
              },
            ],
          }),
        ),
      }),
    });
    expect(bulkRes.status).toBe(200);
    const healedBulk = await repositoryQueries(db)
      .select({ id: price.id })
      .from(price)
      .where(
        and(
          eq(price.productId, bulkProd.id),
          eq(price.seenOn, "2026-06-01"),
          isNotNull(price.vendorId),
        ),
      );
    const remainingBulk = await repositoryQueries(db)
      .select({ id: price.id })
      .from(price)
      .where(
        and(
          eq(price.productId, bulkProd.id),
          eq(price.seenOn, "2026-06-01"),
          isNull(price.vendorId),
        ),
      );
    expect(healedBulk).toHaveLength(20);
    expect(remainingBulk).toHaveLength(85);
    expect(
      await repositoryQueries(db)
        .select({ id: price.id })
        .from(price)
        .where(eq(price.productId, bulkProd.id)),
    ).toHaveLength(105);

    // 7. Logo service beforeWrite skips when logo already present and refuses when grant is revoked.
    const deletedKeys: string[] = [];
    let keyCounter = 0;
    const logoService = createVendorLogoService({
      deleteDetachedObjects: async () => {},
      deleteUploadedObject: async (key) => {
        deletedKeys.push(key);
      },
      filenameForContentType: () => "synthetic.png",
      generateImageKey: () => `synthetic-logo-${++keyCounter}.png`,
      getVendor: readVendor,
      readVendorById,
      replaceVendorLogo,
      fetchResponse: async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/png" },
        }),
      inspect: async () => ({
        contentType: "image/png",
        detectedContentType: "image/png",
        width: 64,
        height: 64,
        sha256: "b".repeat(64),
        renderStatus: "verified" as const,
        storageStatus: "available" as const,
        verifiedAt: new Date("2026-09-01T19:00:00Z"),
      }),
      upload: async () => {},
    });
    const activeGrant = { grantId: resolved.grant.id, member: resolved.member };
    const logoVendor = await insert(db, "vendor", {
      name: "Logo Fence Store",
      website: "https://logo-fence.test",
    });
    const logoCode = parseShortcodeFor("vendor", logoVendor.shortcode);
    await logoService.fetchAndAttachVendorLogo(db, logoCode, actor, {
      beforeWrite: (tx) => fenceGrant(tx, activeGrant),
      skipIfPresent: true,
    });
    const firstLogoId = (
      await singularAttachmentImageIds(db, [logoVendor.id], "logo")
    ).get(logoVendor.id);
    expect(firstLogoId).toBeDefined();
    // Second call with skipIfPresent keeps the first logo and deletes its unused upload.
    await logoService.fetchAndAttachVendorLogo(db, logoCode, actor, {
      beforeWrite: (tx) => fenceGrant(tx, activeGrant),
      skipIfPresent: true,
    });
    expect(
      (await singularAttachmentImageIds(db, [logoVendor.id], "logo")).get(
        logoVendor.id,
      ),
    ).toBe(firstLogoId);
    expect(deletedKeys).toEqual(["synthetic-logo-2.png"]);

    // 6. Lock order: filling a Brand waits for the money lock before it takes the
    // grant, so a store creation holding money can still lock that grant.
    const unbranded = await insert(db, "product", {
      name: "Synthetic Unbranded Mug",
    });
    let brandClip!: Promise<Response>;
    await withMoneyLock(db, async (tx1) => {
      brandClip = Promise.resolve(
        endpoint.clip.POST({
          params: {},
          request: new Request("https://cubby.example.test/api/capture/clip", {
            method: "POST",
            headers,
            body: JSON.stringify(
              extensionClip({
                pageUrl: "https://brand-retry.test/products/unbranded-mug",
                title: "Synthetic Unbranded Mug",
                targetProductId: unbranded.shortcode,
                jsonLd: [
                  {
                    "@type": "Product",
                    name: "Synthetic Unbranded Mug",
                    brand: "Brand Retry",
                  },
                ],
              }),
            ),
          }),
        }),
      );
      await vi.waitFor(
        async () => {
          const waiting = await repositoryQueries(tx1).execute<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
          );
          expect(waiting.rows[0]?.n).toBeGreaterThan(0);
        },
        { timeout: 5_000, interval: 25 },
      );
      await fenceGrant(tx1, activeGrant);
    });
    expect((await brandClip).status).toBe(200);
    const [brandedAfter] = await repositoryQueries(db)
      .select({ brandId: product.brandId })
      .from(product)
      .where(eq(product.id, unbranded.id));
    expect(brandedAfter?.brandId).toBe(retryVendor.id);

    // 6. Lock order: createStore takes money lock before fenceGrant (no deadlock when holder revokes grant).
    let clipPromise!: Promise<Response>;
    await withMoneyLock(db, async (tx1) => {
      clipPromise = Promise.resolve(
        endpoint.clip.POST({
          params: {},
          request: new Request("https://cubby.example.test/api/capture/clip", {
            method: "POST",
            headers,
            body: JSON.stringify(
              extensionClip({
                pageUrl: "https://lock-works.test/products/clamp",
                title: "Synthetic Clamp",
                jsonLd: [
                  {
                    "@type": "Product",
                    name: "Synthetic Clamp",
                    brand: "Lock Works",
                    offers: {
                      "@type": "Offer",
                      price: "33.00",
                      priceCurrency: "USD",
                    },
                  },
                ],
              }),
            ),
          }),
        }),
      );
      // Wait until createStore is blocked on cubby:money, then revoke the grant inside tx1.
      for (let attempt = 0; attempt < 40; attempt++) {
        const waiting = await repositoryQueries(tx1).execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
        );
        if ((waiting.rows[0]?.n ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await revokeMemberGrant(tx1, actor.userId, resolved.grant.id);
    });
    const revokedClipRes = await clipPromise;
    expect(revokedClipRes.status).toBe(401);
    expect(await revokedClipRes.json()).toMatchObject({
      error: "grant_revoked",
    });
    expect(
      await repositoryQueries(db)
        .select({ id: vendor.id })
        .from(vendor)
        .where(eq(vendor.name, "Lock Works")),
    ).toHaveLength(0);

    // 7 (continued). With the grant now revoked, logo fetch rejects with GrantFenceError and leaves no logo.
    const unlogoedVendor = await insert(db, "vendor", {
      name: "Revoked Logo Store",
      website: "https://revoked-logo.test",
    });
    await expect(
      logoService.fetchAndAttachVendorLogo(
        db,
        parseShortcodeFor("vendor", unlogoedVendor.shortcode),
        actor,
        {
          beforeWrite: (tx) => fenceGrant(tx, activeGrant),
          skipIfPresent: true,
        },
      ),
    ).rejects.toBeInstanceOf(GrantFenceError);
    expect(
      (await singularAttachmentImageIds(db, [unlogoedVendor.id], "logo")).has(
        unlogoedVendor.id,
      ),
    ).toBe(false);
    expect(deletedKeys).toContain("synthetic-logo-3.png");
  });
});

describe("Seller healing, one Price at a time", () => {
  const ctx = withTestDb();

  const each = { amountValue: 1, amountUnit: "each", vendorId: null };
  const sellerOf = async (id: PriceId) =>
    (
      await repositoryQueries(ctx.db)
        .select({ vendorId: price.vendorId })
        .from(price)
        .where(eq(price.id, id))
    )[0]?.vendorId;
  const pricesOf = (productId: ProductId) =>
    repositoryQueries(ctx.db)
      .select({
        id: price.id,
        vendorId: price.vendorId,
        estimated: price.estimated,
      })
      .from(price)
      .where(eq(price.productId, productId));

  const mutate = (db: Database, command: Record<string, unknown>) =>
    executeEntity(
      kernelContext(db, ctx.actor),
      entityBrowserMutationCommandSchema.parse(command),
    );
  const editPrice = (db: Database, id: string, data: Record<string, unknown>) =>
    mutate(db, { action: "update", entity: "price", id, data });
  /** Run `body` while the database refuses every update of this Price. */
  const whileStuck = async (id: PriceId, body: () => Promise<void>) => {
    const q = repositoryQueries(ctx.db);
    await q.execute(
      sql.raw(`CREATE FUNCTION refuse_synthetic_seller() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic refusal'; END $$`),
    );
    try {
      await q.execute(
        sql.raw(`CREATE TRIGGER refuse_synthetic_seller
        BEFORE UPDATE ON "Price" FOR EACH ROW
        WHEN (NEW.id = '${id}' AND NEW."vendorId" IS NOT NULL)
        EXECUTE FUNCTION refuse_synthetic_seller()`),
      );
      await body();
    } finally {
      await q.execute(
        sql.raw(`DROP FUNCTION refuse_synthetic_seller() CASCADE`),
      );
    }
  };
  /** Until the clip is blocked on a row this transaction holds. */
  const clipWaitsFor = (tx: Database) =>
    vi.waitFor(
      async () => {
        const blocked = await repositoryQueries(tx).execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        );
        expect(blocked.rows[0]?.n).toBeGreaterThan(0);
      },
      { timeout: 5_000, interval: 25 },
    );

  /** A signed-in browser: clip a Product at a price, or ask what its page offers. */
  const browser = async () => {
    const { db, actor } = ctx;
    await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic Healing Member",
    });
    const installationId = crypto.randomUUID();
    const registered = await resolveBrowserInstance(
      db,
      actor.userId,
      installationId,
      { autoRegister: true, deviceLabel: "Synthetic Chrome" },
    );
    if (registered.kind !== "active") throw new Error("No synthetic grant");
    const endpoint = createCaptureHandlers(
      captureDepsForDatabase(
        db,
        {},
        { authenticateSession: async () => ({ userId: actor.userId }) },
      ),
    );
    const post = async (
      route: "clip" | "context",
      body: Record<string, unknown>,
    ) => {
      const response = await endpoint[route].POST({
        params: {},
        request: new Request(
          `https://cubby.example.test/api/capture/${route}`,
          {
            method: "POST",
            headers: {
              cookie: `session=${actor.userId}`,
              [BROWSER_INSTANCE_HEADER]: installationId,
              origin: PINNED_CHROME_EXTENSION_ORIGIN,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          },
        ),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    return {
      grant: { grantId: registered.grant.id, member: registered.member },
      clip: async (
        target: { shortcode: string; name: string },
        dollars: string,
        page: {
          pageUrl: string;
          canonicalUrl?: string;
          labelEvidenceComplete?: boolean;
        },
        listing: Record<string, unknown> = {},
      ) =>
        (await post(
          "clip",
          extensionClip({
            title: target.name,
            targetProductId: target.shortcode,
            jsonLd: [
              {
                "@type": "Product",
                name: target.name,
                offers: {
                  "@type": "Offer",
                  price: dollars,
                  priceCurrency: "USD",
                },
                ...listing,
              },
            ],
            ...page,
          }),
        )) as BrowserClipOut,
      clipNew: async (
        name: string,
        dollars: string,
        page: {
          pageUrl: string;
          canonicalUrl?: string;
        },
        listing: Record<string, unknown> = {},
      ) =>
        (await post(
          "clip",
          extensionClip({
            title: name,
            jsonLd: [
              {
                "@type": "Product",
                name,
                offers: {
                  "@type": "Offer",
                  price: dollars,
                  priceCurrency: "USD",
                },
                ...listing,
              },
            ],
            ...page,
          }),
        )) as BrowserClipOut,
      lacksSeller: async (
        target: { name: string },
        page: { url: string; canonicalUrl?: string },
      ) =>
        (
          (await post("context", {
            match: "exact",
            title: target.name,
            ...page,
          })) as BrowserContextOut
        ).product?.lacksSeller,
    };
  };

  it("never deadlocks with a member editing the same Prices in the other order", async () => {
    const { db } = ctx;
    const { clip } = await browser();
    const store = await insert(db, "vendor", {
      name: "Contended Works",
      website: "https://contended-works.test",
    });
    const mug = await insert(db, "product", {
      name: "Synthetic Contended Mug",
    });
    const jug = await insert(db, "product", {
      name: "Synthetic Contended Jug",
    });
    const newer = await insert(db, "price", {
      ...each,
      productId: mug.id,
      seenOn: "2026-06-02",
      price: 2000n,
      estimated: false,
      sourceUrl: "https://contended-works.test/p/mug",
    });
    const older = await insert(db, "price", {
      ...each,
      productId: jug.id,
      seenOn: "2026-06-01",
      price: 1900n,
      estimated: false,
      sourceUrl: "https://contended-works.test/p/jug",
    });
    let clipping!: Promise<unknown>;
    await withTransactionDatabase(db, async (tx) => {
      const edit = (id: string) =>
        editPrice(tx, id, { note: "Synthetic note" });
      await edit(older.shortcode);
      clipping = clip(mug, "20.00", {
        pageUrl: "https://contended-works.test/p/mug",
      });
      await clipWaitsFor(tx);
      await edit(newer.shortcode);
    });
    await clipping;
    expect(await sellerOf(newer.id)).toBe(store.id);
    expect(await sellerOf(older.id)).toBe(store.id);
    expect(await pricesOf(mug.id)).toHaveLength(1);
  });

  it("leaves a seller the member clears while the clip waits", async () => {
    const { db } = ctx;
    const { clip } = await browser();
    const store = await insert(db, "vendor", {
      name: "Cleared Works",
      website: "https://cleared-works.test",
    });
    const mug = await insert(db, "product", { name: "Synthetic Cleared Mug" });
    const cleared = await insert(db, "price", {
      ...each,
      productId: mug.id,
      seenOn: "2026-06-01",
      price: 2000n,
      estimated: false,
      sourceUrl: "https://cleared-works.test/p/mug",
    });
    let clipping!: Promise<unknown>;
    await withTransactionDatabase(db, async (tx) => {
      await editPrice(tx, cleared.shortcode, { vendorId: store.shortcode });
      clipping = clip(mug, "20.00", {
        pageUrl: "https://cleared-works.test/p/mug",
      });
      await clipWaitsFor(tx);
      await editPrice(tx, cleared.shortcode, { vendorId: null });
    });
    await clipping;
    // A cleared Price speaks for no store, so this store's price is new.
    const rows = await pricesOf(mug.id);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({
      id: cleared.id,
      vendorId: null,
      estimated: false,
    });
    expect(rows).toContainEqual(
      expect.objectContaining({ vendorId: store.id, estimated: false }),
    );
  });

  it("records a real price beside an equal estimate, with or without a known store", async () => {
    const { db } = ctx;
    const { clip } = await browser();
    const store = await insert(db, "vendor", {
      name: "Estimate Works",
      website: "https://estimate-works.test",
    });
    for (const [name, host, vendorId] of [
      ["Synthetic Estimated Mug", "estimate-works.test", store.id],
      ["Synthetic Estimated Jug", "mystery-works.test", null],
    ] as const) {
      const target = await insert(db, "product", { name });
      const estimate = await insert(db, "price", {
        ...each,
        productId: target.id,
        seenOn: "2026-06-01",
        price: 2000n,
        estimated: true,
        sourceUrl: `https://${host}/p/1`,
      });
      const out = await clip(target, "20.00", {
        pageUrl: `https://${host}/p/1`,
      });
      expect(out.preview?.summary).toContain("Price added");
      const rows = await pricesOf(target.id);
      expect(rows).toHaveLength(2);
      // The estimate may gain its seller; it never stands in for the real price.
      expect(rows).toContainEqual({
        id: estimate.id,
        vendorId,
        estimated: true,
      });
      expect(rows).toContainEqual(
        expect.objectContaining({ vendorId, estimated: false }),
      );
    }
  });

  it("leaves a canonical host to the more specific store that owns it", async () => {
    const { db } = ctx;
    const { clip, lacksSeller } = await browser();
    const parent = await insert(db, "vendor", {
      name: "Parent Works",
      website: "https://parent-works.test",
    });
    await insert(db, "vendor", {
      name: "Outlet Works",
      website: "https://outlet.parent-works.test",
    });
    const mug = await insert(db, "product", { name: "Synthetic Outlet Mug" });
    const onOutlet = await insert(db, "price", {
      ...each,
      productId: mug.id,
      seenOn: "2026-06-01",
      price: 2000n,
      estimated: false,
      sourceUrl: "https://outlet.parent-works.test/p/mug",
    });
    const page = "https://parent-works.test/p/mug";
    const canonicalUrl = "https://outlet.parent-works.test/p/mug";
    expect(await lacksSeller(mug, { url: page, canonicalUrl })).toBe(false);
    await clip(mug, "20.00", { pageUrl: page, canonicalUrl });
    expect(await sellerOf(onOutlet.id)).toBeNull();

    // A Price on the page's own host still heals, and the button said so.
    const onParent = await insert(db, "price", {
      ...each,
      productId: mug.id,
      seenOn: "2026-06-01",
      price: 1800n,
      estimated: false,
      sourceUrl: page,
    });
    expect(await lacksSeller(mug, { url: page, canonicalUrl })).toBe(true);
    await clip(mug, "18.00", { pageUrl: page, canonicalUrl });
    expect(await sellerOf(onParent.id)).toBe(parent.id);
    expect(await sellerOf(onOutlet.id)).toBeNull();
  });

  it("adds no duplicate when filling the Product's own Price fails, and still fills the rest", async () => {
    const { db } = ctx;
    const { clip } = await browser();
    const store = await insert(db, "vendor", {
      name: "Stubborn Works",
      website: "https://stubborn-works.test",
    });
    const mug = await insert(db, "product", { name: "Synthetic Stubborn Mug" });
    const jug = await insert(db, "product", { name: "Synthetic Willing Jug" });
    const stuck = await insert(db, "price", {
      ...each,
      productId: mug.id,
      seenOn: "2026-06-01",
      price: 2000n,
      estimated: false,
      sourceUrl: "https://stubborn-works.test/p/mug",
    });
    const willing = await insert(db, "price", {
      ...each,
      productId: jug.id,
      seenOn: "2026-06-02",
      price: 1900n,
      estimated: false,
      sourceUrl: "https://stubborn-works.test/p/jug",
    });
    await whileStuck(stuck.id, async () => {
      const out = await clip(mug, "20.00", {
        pageUrl: "https://stubborn-works.test/p/mug",
      });
      expect(out.stage).toBe("updated");
      expect(out.preview?.summary).not.toContain("Price added");
    });
    expect(await pricesOf(mug.id)).toEqual([
      { id: stuck.id, vendorId: null, estimated: false },
    ]);
    expect(await sellerOf(willing.id)).toBe(store.id);
  });

  it("records the clipped price when the member changes the matching Price while the clip waits", async () => {
    const { db } = ctx;
    const { clip } = await browser();
    const store = await insert(db, "vendor", {
      name: "Shifting Works",
      website: "https://shifting-works.test",
    });
    const other = await insert(db, "product", { name: "Synthetic Other Mug" });
    const cases = [
      { change: "estimated", data: { estimated: true } },
      { change: "repriced", data: { price: 25 } },
      { change: "repriced, and its fill fails", data: { price: 25 } },
      { change: "moved", data: { productId: other.shortcode } },
      {
        change: "moved to another store",
        data: { sourceUrl: "https://elsewhere-works.test/p/1" },
      },
      { change: "deleted" },
    ];
    for (const [index, { change, data }] of cases.entries()) {
      const mug = await insert(db, "product", {
        name: `Synthetic Shifting Mug ${index}`,
      });
      const pageUrl = `https://shifting-works.test/p/${index}`;
      const matching = await insert(db, "price", {
        ...each,
        productId: mug.id,
        seenOn: "2026-06-01",
        price: 2000n,
        estimated: false,
        sourceUrl: pageUrl,
      });
      const run = async () => {
        let clipping!: Promise<BrowserClipOut>;
        await withTransactionDatabase(db, async (tx) => {
          // Deleting takes the money lock, so take it before the row.
          await acquireMoneyLock(repositoryQueries(tx));
          await editPrice(tx, matching.shortcode, { note: "Synthetic note" });
          clipping = clip(mug, "20.00", { pageUrl });
          await clipWaitsFor(tx);
          await (data
            ? editPrice(tx, matching.shortcode, data)
            : mutate(tx, {
                action: "delete",
                entity: "price",
                ids: [matching.shortcode],
              }));
        });
        const out = await clipping;
        expect({ change, summary: out.preview?.summary }).toEqual({
          change,
          summary: expect.stringContaining("Price added"),
        });
      };
      await (change.endsWith("fails") ? whileStuck(matching.id, run) : run());
      const recorded = await repositoryQueries(db)
        .select({ vendorId: price.vendorId })
        .from(price)
        .where(
          and(
            eq(price.productId, mug.id),
            eq(price.vendorId, store.id),
            eq(price.price, 2000n),
            eq(price.estimated, false),
            isNull(price.deletedAt),
          ),
        );
      expect({ change, recorded }).toEqual({
        change,
        recorded: [{ vendorId: store.id }],
      });
    }
  });

  it("never deadlocks a nutrition label clip with a write that takes money before the key", async () => {
    const { db } = ctx;
    const { clip, grant } = await browser();
    const oats = await insert(db, "product", { name: "Synthetic Oats" });
    let clipping!: Promise<BrowserClipOut>;
    await withMoneyLock(db, async (tx) => {
      clipping = clip(
        oats,
        "4.00",
        {
          pageUrl: "https://label-works.test/p/oats",
          labelEvidenceComplete: true,
        },
        {
          gtin12: "012345678905",
          nutrition: { servingSize: "35 g", calories: "120 kcal" },
        },
      );
      await clipWaitsFor(tx);
      await fenceGrant(tx, grant);
    });
    expect((await clipping).stage).toBe("updated");
  });

  it("leaves a Price alone when its host moves to another store while the clip waits", async () => {
    const { db } = ctx;
    const { clip } = await browser();
    const before = await insert(db, "vendor", {
      name: "Former Works",
      website: "https://moving-works.test",
    });
    const mug = await insert(db, "product", { name: "Synthetic Moving Mug" });
    const seen = await insert(db, "price", {
      ...each,
      productId: mug.id,
      seenOn: "2026-06-01",
      price: 2000n,
      estimated: false,
      sourceUrl: "https://moving-works.test/p/mug",
    });
    let clipping!: Promise<BrowserClipOut>;
    await withMoneyLock(db, async (tx) => {
      await editPrice(tx, seen.shortcode, { note: "Synthetic note" });
      clipping = clip(mug, "20.00", {
        pageUrl: "https://moving-works.test/p/mug",
      });
      await clipWaitsFor(tx);
      await mutate(tx, {
        action: "update",
        entity: "vendor",
        id: before.shortcode,
        data: { website: "https://former-works.test" },
      });
      await insert(tx, "vendor", {
        name: "Latter Works",
        website: "https://moving-works.test",
      });
    });
    await clipping;
    expect(await sellerOf(seen.id)).toBeNull();
    // The clip's own price stays with the store it resolved when it began.
    const added = (await pricesOf(mug.id)).filter(({ id }) => id !== seen.id);
    expect(added).toEqual([
      expect.objectContaining({ vendorId: before.id, estimated: false }),
    ]);
  });

  it("adds no copy of a Price an earlier clip gave its seller, until the price changes", async () => {
    const { db } = ctx;
    const { clip } = await browser();
    const store = await insert(db, "vendor", {
      name: "Repeat Works",
      website: "https://repeat-works.test",
    });
    const page = { pageUrl: "https://repeat-works.test/p/1" };
    const real = { ...each, seenOn: "2026-06-01", estimated: false };
    const mug = await insert(db, "product", { name: "Synthetic Repeat Mug" });
    await insert(db, "price", {
      ...real,
      productId: mug.id,
      price: 2000n,
      sourceUrl: page.pageUrl,
    });
    await clip(mug, "20.00", page);
    const again = await clip(mug, "20.00", page);
    expect(again.preview?.summary).not.toContain("Price added");
    expect(await pricesOf(mug.id)).toHaveLength(1);
    // A changed price is news, and so is the old one coming back after it.
    await clip(mug, "18.00", page);
    expect(await pricesOf(mug.id)).toHaveLength(2);
    await clip(mug, "20.00", page);
    expect(await pricesOf(mug.id)).toHaveLength(3);

    // One observed with its seller on an earlier date still gains today's.
    const jug = await insert(db, "product", { name: "Synthetic Repeat Jug" });
    await insert(db, "price", {
      ...real,
      productId: jug.id,
      vendorId: store.id,
      price: 2000n,
      sourceUrl: page.pageUrl,
    });
    await clip(jug, "20.00", page);
    expect(await pricesOf(jug.id)).toHaveLength(2);
  });

  it("records a price that came back after a different one, whoever sold either", async () => {
    const { db } = ctx;
    const { clip } = await browser();
    await insert(db, "vendor", {
      name: "Returning Works",
      website: "https://returning-works.test",
    });
    // One store Cubby knows, and one it does not.
    for (const host of ["returning-works.test", "nameless-works.test"]) {
      const mug = await insert(db, "product", {
        name: `Synthetic Returning Mug ${host}`,
      });
      const page = { pageUrl: `https://${host}/p/1` };
      for (const [seenOn, cents] of [
        ["2026-06-01", 2000n],
        ["2026-06-02", 1800n],
      ] as const)
        await insert(db, "price", {
          ...each,
          productId: mug.id,
          seenOn,
          price: cents,
          estimated: false,
          sourceUrl: page.pageUrl,
        });
      const back = await clip(mug, "20.00", page);
      expect(back.preview?.summary).toContain("Price added");
      const again = await clip(mug, "20.00", page);
      expect(again.preview?.summary).not.toContain("Price added");
      expect(await pricesOf(mug.id)).toHaveLength(3);
    }
  });

  it("records a new price once a member has changed a clip-filled seller away and back", async () => {
    const { db } = ctx;
    const { clip } = await browser();
    const store = await insert(db, "vendor", {
      name: "Boomerang Works",
      website: "https://boomerang-works.test",
    });
    const other = await insert(db, "vendor", { name: "Synthetic Detour" });
    const mug = await insert(db, "product", { name: "Synthetic Boomerang" });
    const page = { pageUrl: "https://boomerang-works.test/p/1" };
    const seen = await insert(db, "price", {
      ...each,
      productId: mug.id,
      seenOn: "2026-06-01",
      price: 2000n,
      estimated: false,
      sourceUrl: page.pageUrl,
    });
    await clip(mug, "20.00", page);
    expect(await sellerOf(seen.id)).toBe(store.id);
    await editPrice(db, seen.shortcode, { vendorId: other.shortcode });
    await editPrice(db, seen.shortcode, { vendorId: store.shortcode });
    const out = await clip(mug, "20.00", page);
    expect(out.preview?.summary).toContain("Price added");
    expect(await pricesOf(mug.id)).toHaveLength(2);
  });

  it.each([
    ["a marketplace", "www.etsy.com"],
    ["a hosted storefront", "synthetic-works.myshopify.com"],
    ["a host two stores claim", "tied-works.test"],
  ])("compares a listing on %s only with itself", async (_, host) => {
    const { db } = ctx;
    const { clip, lacksSeller } = await browser();
    for (const name of ["Synthetic Tied One", "Synthetic Tied Two"])
      await insert(db, "vendor", { name, website: "https://tied-works.test" });
    const mug = await insert(db, "product", { name: "Synthetic Listed Mug" });
    const first = `https://${host}/listing/1`;
    const second = `https://${host}/listing/2`;
    const steps = [
      ["20.00", { pageUrl: first }, 1],
      ["20.00", { pageUrl: first }, 1],
      ["20.00", { pageUrl: `${first}?ref=search`, canonicalUrl: first }, 1],
      ["20.00", { pageUrl: second }, 2],
      ["20.00", { pageUrl: first }, 2],
      ["18.00", { pageUrl: first }, 3],
      ["20.00", { pageUrl: first }, 4],
    ] as const;
    const saved: number[] = [];
    for (const [dollars, page] of steps) {
      await clip(mug, dollars, page);
      saved.push((await pricesOf(mug.id)).length);
    }
    expect(saved).toEqual(steps.map(([, , count]) => count));
    // Comparing is all these URLs are for: no seller is filled or offered.
    for (const row of await pricesOf(mug.id)) expect(row.vendorId).toBeNull();
    expect(await lacksSeller(mug, { url: first })).toBe(false);
  });

  it.each(["sibling-works.test", "outlet.sibling-works.test"])(
    "leaves a same-named store on a sibling host out of a clip from %s",
    async (host) => {
      const { db } = ctx;
      const { clip } = await browser();
      await insert(db, "vendor", {
        name: "Sibling Works",
        website: "https://shop.sibling-works.test",
      });
      const mug = await insert(db, "product", { name: "Synthetic Mug" });
      const page = { pageUrl: `https://${host}/p/mug` };
      const listing = { brand: "Sibling Works" };
      const seen = await insert(db, "price", {
        ...each,
        productId: mug.id,
        seenOn: "2026-06-01",
        price: 2000n,
        estimated: false,
        sourceUrl: page.pageUrl,
      });
      await clip(mug, "20.00", page, listing);
      await clip(mug, "20.00", page, listing);
      expect(await sellerOf(seen.id)).toBeNull();
      expect(await pricesOf(mug.id)).toHaveLength(1);
      expect(
        await repositoryQueries(db)
          .select({ id: vendor.id })
          .from(vendor)
          .where(eq(vendor.name, "Sibling Works")),
      ).toHaveLength(1);
    },
  );

  it("keeps a bare-domain clip off a shop host's canonical URL and seller", async () => {
    const { db } = ctx;
    const { clip, clipNew, lacksSeller } = await browser();
    const shop = await insert(db, "vendor", {
      name: "Shop Sample Works",
      website: "https://shop.sample-works.test",
    });
    const mug = await insert(db, "product", { name: "Synthetic Sample Mug" });
    const bareUrl = "https://sample-works.test/p/mug";
    const shopUrl = "https://shop.sample-works.test/p/mug";

    await clip(mug, "20.00", { pageUrl: bareUrl, canonicalUrl: shopUrl });
    await clip(mug, "20.00", { pageUrl: bareUrl, canonicalUrl: shopUrl });
    const afterBare = await repositoryQueries(db)
      .select({
        id: price.id,
        vendorId: price.vendorId,
        sourceUrl: price.sourceUrl,
      })
      .from(price)
      .where(eq(price.productId, mug.id));
    expect(afterBare).toEqual([
      expect.objectContaining({ vendorId: null, sourceUrl: bareUrl }),
    ]);

    expect(await lacksSeller(mug, { url: shopUrl })).toBe(false);
    await clip(mug, "20.00", { pageUrl: shopUrl });
    expect(await sellerOf(afterBare[0]!.id)).toBeNull();
    const afterShop = await repositoryQueries(db)
      .select({
        id: price.id,
        vendorId: price.vendorId,
        sourceUrl: price.sourceUrl,
      })
      .from(price)
      .where(eq(price.productId, mug.id));
    expect(afterShop).toHaveLength(2);
    expect(afterShop.filter(({ id }) => id !== afterBare[0]!.id)).toEqual([
      expect.objectContaining({ vendorId: shop.id, sourceUrl: shopUrl }),
    ]);

    const created = await clipNew("Synthetic Sample Kettle", "35.00", {
      pageUrl: "https://sample-works.test/p/kettle",
      canonicalUrl: "https://shop.sample-works.test/p/kettle",
    });
    expect(created.stage).toBe("created");
    const [newProd] = await repositoryQueries(db)
      .select({ id: product.id })
      .from(product)
      .where(eq(product.shortcode, created.entity!.shortcode));
    const newPrices = await repositoryQueries(db)
      .select({ vendorId: price.vendorId, sourceUrl: price.sourceUrl })
      .from(price)
      .where(eq(price.productId, newProd!.id));
    expect(newPrices).toEqual([
      { vendorId: null, sourceUrl: "https://sample-works.test/p/kettle" },
    ]);
  });

  it("keeps a shop-host clip off a bare domain's canonical URL and seller", async () => {
    const { db } = ctx;
    const { clip, clipNew, lacksSeller } = await browser();
    const shop = await insert(db, "vendor", {
      name: "Shop Reverse Works",
      website: "https://shop.reverse-works.test",
    });
    const mug = await insert(db, "product", { name: "Synthetic Reverse Mug" });
    const shopUrl = "https://shop.reverse-works.test/p/mug";
    const bareUrl = "https://reverse-works.test/p/mug";
    const onBare = await insert(db, "price", {
      ...each,
      productId: mug.id,
      seenOn: "2026-06-01",
      price: 2000n,
      estimated: false,
      sourceUrl: bareUrl,
    });

    expect(
      await lacksSeller(mug, { url: shopUrl, canonicalUrl: bareUrl }),
    ).toBe(false);
    await clip(mug, "20.00", { pageUrl: shopUrl, canonicalUrl: bareUrl });
    await clip(mug, "20.00", { pageUrl: shopUrl, canonicalUrl: bareUrl });
    expect(await sellerOf(onBare.id)).toBeNull();
    const saved = await repositoryQueries(db)
      .select({
        id: price.id,
        vendorId: price.vendorId,
        sourceUrl: price.sourceUrl,
      })
      .from(price)
      .where(eq(price.productId, mug.id));
    expect(saved).toHaveLength(2);
    expect(saved.filter(({ id }) => id !== onBare.id)).toEqual([
      expect.objectContaining({ vendorId: shop.id, sourceUrl: shopUrl }),
    ]);

    const created = await clipNew("Synthetic Reverse Kettle", "35.00", {
      pageUrl: "https://shop.reverse-works.test/p/kettle",
      canonicalUrl: "https://reverse-works.test/p/kettle",
    });
    const [newProd] = await repositoryQueries(db)
      .select({ id: product.id })
      .from(product)
      .where(eq(product.shortcode, created.entity!.shortcode));
    const newPrices = await repositoryQueries(db)
      .select({ vendorId: price.vendorId, sourceUrl: price.sourceUrl })
      .from(price)
      .where(eq(price.productId, newProd!.id));
    expect(newPrices).toEqual([
      {
        vendorId: shop.id,
        sourceUrl: "https://shop.reverse-works.test/p/kettle",
      },
    ]);
  });

  it("treats www and non-www as one host for sourceUrl, healing, and dedup", async () => {
    const { db } = ctx;
    const { clip, clipNew, lacksSeller } = await browser();
    const store = await insert(db, "vendor", {
      name: "Www Works",
      website: "https://www-works.test",
    });
    const mug = await insert(db, "product", { name: "Synthetic Www Mug" });
    const onWww = await insert(db, "price", {
      ...each,
      productId: mug.id,
      seenOn: "2026-06-01",
      price: 2000n,
      estimated: false,
      sourceUrl: "https://www.www-works.test/p/mug",
    });

    expect(
      await lacksSeller(mug, { url: "https://www-works.test/p/mug?ref=1" }),
    ).toBe(true);
    await clip(mug, "20.00", {
      pageUrl: "https://www-works.test/p/mug?ref=1",
      canonicalUrl: "https://www.www-works.test/p/mug",
    });
    expect(await sellerOf(onWww.id)).toBe(store.id);
    expect(await pricesOf(mug.id)).toHaveLength(1);

    await clip(mug, "18.00", {
      pageUrl: "https://www-works.test/p/mug?ref=1",
      canonicalUrl: "https://www.www-works.test/p/mug",
    });
    await clip(mug, "16.00", {
      pageUrl: "https://www.www-works.test/p/mug?ref=2",
      canonicalUrl: "https://www-works.test/p/mug",
    });
    const saved = await repositoryQueries(db)
      .select({
        price: price.price,
        vendorId: price.vendorId,
        sourceUrl: price.sourceUrl,
      })
      .from(price)
      .where(eq(price.productId, mug.id));
    expect(saved).toEqual(
      expect.arrayContaining([
        {
          price: 2000n,
          vendorId: store.id,
          sourceUrl: "https://www.www-works.test/p/mug",
        },
        {
          price: 1800n,
          vendorId: store.id,
          sourceUrl: "https://www.www-works.test/p/mug",
        },
        {
          price: 1600n,
          vendorId: store.id,
          sourceUrl: "https://www-works.test/p/mug",
        },
      ]),
    );

    const created = await clipNew("Synthetic Www Kettle", "35.00", {
      pageUrl: "https://www.www-works.test/p/kettle?ref=1",
      canonicalUrl: "https://www-works.test/p/kettle",
    });
    const [newProd] = await repositoryQueries(db)
      .select({ id: product.id })
      .from(product)
      .where(eq(product.shortcode, created.entity!.shortcode));
    const newPrices = await repositoryQueries(db)
      .select({ vendorId: price.vendorId, sourceUrl: price.sourceUrl })
      .from(price)
      .where(eq(price.productId, newProd!.id));
    expect(newPrices).toEqual([
      { vendorId: store.id, sourceUrl: "https://www-works.test/p/kettle" },
    ]);
  });
});
