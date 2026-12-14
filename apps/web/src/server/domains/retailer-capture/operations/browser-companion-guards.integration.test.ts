import {
  DEFAULT_BROWSER_COMPANION_SETTINGS,
  type BrowserClipOut,
  type BrowserContextOut,
  type BrowserMediaUploadOut,
  type BrowserMissingOrdersOut,
} from "@cubby/schemas/browser-companion";
import {
  parseEntityId,
  parseShortcodeFor,
  type UserId,
} from "@cubby/schemas/identifiers";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/shared";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { wasm } from "~/lib/wasm";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import {
  browserCaptureCoordination,
  memberBrowserCompanionSettings,
  browserMediaReservation,
  browserOrderLocator,
  browserProductEvidence,
} from "~/server/db/browser-companion-schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityAttachment,
  expense,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import {
  createUploadedImageRecord,
  recipeHasImages,
} from "~/server/domains/image/repo/image";
import { importRecipeImageFromUrl } from "~/server/domains/image/repo/image-import";
import { attachFileToEntity } from "~/server/domains/image/repo/image-storage";
import { resolveIngredientLinesBatch } from "~/server/domains/ingredient/service/ingredient-resolver.service";
import { ingestRetailerCapture } from "~/server/domains/purchase-import/operations/ingest-retailer-capture";
import { convergeFinancialEvidence } from "~/server/domains/purchase-money/repo/financial-convergence";
import {
  BROWSER_REVIEW_HOLD,
  reconcilePurchaseOrder,
} from "~/server/domains/purchase-money/repo/reconcile-purchase-order";
import { settleOrderEvidence } from "~/server/domains/purchase-money/repo/settle-order-evidence";
import { fencedRecipeImagePort } from "~/server/domains/recipe/operations/recipe-import.server";
import { image } from "~/server/generated/entity-table-definitions.gen";
import { ingredient } from "~/server/generated/identity-storage-tables.gen";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { updateThroughKernel } from "~/server/testing/entity-kernel";

import { orderFromJsonLd } from "../policy/ai-receipt-extraction";
import { captureTokenHash, mintCaptureToken } from "../policy/capture-token";
import {
  claimNextTask,
  domainPauseScope,
  listHandoffs,
  readHeldClaim,
  resumeHandoff,
  settleClaim,
  type TaskCandidate,
} from "../repo/coordination";
import {
  fenceGrant,
  GrantFenceError,
  insertMemberGrant,
  revokeMemberGrant,
  withGrantFence,
  type CaptureMember,
} from "../repo/grants";
import { findUnreleasedHold, releaseHeldReceipt } from "../repo/held-receipts";
import {
  productEvidenceUrls,
  productsByEvidence,
  recordProductEvidence,
} from "../repo/product-evidence";
import {
  approveBrowserDomain,
  readMemberSettings,
  updateMemberSettings,
} from "../repo/settings";
import { resolveStoreVendor } from "../repo/store-resolver";
import {
  deriveTaskCandidates,
  orderFetchEnabled,
  targetHeldForReview,
} from "./background-tasks";
import { createCaptureHandlers } from "./capture-endpoint";
import { captureDepsForDatabase, captureForDatabase } from "./capture-routes";
import { replayAliases } from "./clip-handler";
import { ledgerCorroborates } from "./clip-vendor";
import { matchProduct } from "./context-lookup";
import { findMissingOrders } from "./missing-orders";

const ORIGIN = "https://cubby.example.test";
const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const SHOP_HOST = "shop.example.test";

/** A real 1x1 PNG: image storage inspects the bytes it binds. */
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

type Handler<P> = {
  POST: (ctx: { request: Request; params: P }) => Response | Promise<Response>;
};

/** An in-memory R2 bucket: the extension's PUT is the test writing bytes. */
function memoryBucket() {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  setCfEnv(
    fromPartial<Env>({
      BETTER_AUTH_SECRET: "synthetic-signing-secret-for-browser-guards",
      MEDIA_BUCKET: {
        get: async (key: string) => {
          const bytes = objects.get(key);
          return bytes
            ? {
                body: new Blob([bytes]).stream(),
                size: bytes.byteLength,
                httpEtag: '"synthetic"',
                httpMetadata: {},
              }
            : null;
        },
        put: async (key: string, bytes: Uint8Array) => {
          objects.set(key, new Uint8Array(bytes));
        },
        delete: async (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys])
            objects.delete(key);
        },
      },
      BACKGROUND_QUEUE: {
        send: async () => undefined,
        sendBatch: async () => undefined,
      },
    }),
  );
  return objects;
}

// Every member, Vendor, order number, item, card and amount here is synthetic.
describe("Browser Companion guards", () => {
  const ctx = withTestDb();

  afterEach(() => {
    setCfEnv(undefined);
  });

  async function setup() {
    const { db, actor } = ctx;
    const shop = await insert(db, "vendor", {
      name: "Synthetic shop",
      browserDomains: [SHOP_HOST],
    });
    const endpoint = createCaptureHandlers(
      captureDepsForDatabase(db, { extractOrder: printedReceiptReader }),
    );

    /** One member with a login, a shop account, a card and a browser key. */
    async function member(userId: UserId, name: string) {
      const party = await insert(db, "ledgerParty", {
        kind: "member",
        userId,
        name,
      });
      const account = await insert(db, "vendorAccount", {
        ledgerPartyId: party.id,
        vendorId: shop.id,
      });
      const card = await insert(db, "financialAccount", {
        name: `${name} card`,
        identity: { kind: "cash" },
        ledgerPartyId: party.id,
      });
      const key: CaptureMember = { userId, ledgerPartyId: party.id };
      const token = mintCaptureToken();
      const grant = await insertMemberGrant(
        db,
        key,
        `${name} laptop`,
        await captureTokenHash(token),
      );
      const headers = {
        authorization: `CubbyCapture ${token}`,
        origin: EXTENSION,
        "content-type": "application/json",
      };
      const post = async <P extends Record<string, string>>(
        handler: Handler<P>,
        path: string,
        body: unknown,
        params = {} as P,
      ) => {
        const response = await handler.POST({
          params,
          request: new Request(`${ORIGIN}${path}`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          }),
        });
        const text = await response.text();
        return {
          status: response.status,
          headers: response.headers,
          body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
        };
      };
      const charge = (amount: number, orderedAt: string, merchant: string) =>
        seedBankTransaction(db, {
          accountId: card.id,
          kind: "purchase",
          status: "posted",
          amount: moneyToMinor(amount),
          transactionDate: orderedAt,
          postedDate: orderedAt,
          merchant,
        });
      const ownPurchase = (orderId: string) =>
        insert(db, "purchase", {
          vendorId: shop.id,
          vendorAccountId: account.id,
          orderId,
        });
      return {
        party,
        account,
        card,
        key,
        grant: { grantId: grant.id, member: key },
        post,
        charge,
        ownPurchase,
      };
    }

    const first = await member(actor.userId, "Synthetic member");
    const otherUser = testUserId("synthetic-guards-other");
    await getDb(db).insert(user).values({
      id: otherUser,
      name: "Synthetic second member",
      email: "browser-guards-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const second = await member(otherUser, "Synthetic second member");
    return { db, actor, shop, endpoint, first, second };
  }

  type Member = Awaited<ReturnType<typeof setup>>["first"];

  const jsonLdOrder = (input: {
    orderId: string;
    total: string;
    currency?: string;
    paid?: boolean;
    priced?: boolean;
    lines?: boolean;
  }) => ({
    "@context": "https://schema.org",
    "@type": "Order",
    orderNumber: input.orderId,
    orderDate: "2026-02-01",
    seller: { "@type": "Organization", name: "Synthetic shop" },
    ...(input.paid === false
      ? {}
      : { paymentMethod: "https://schema.org/CreditCard" }),
    totalPaymentDue: {
      price: input.total,
      ...(input.currency === undefined
        ? { priceCurrency: "USD" }
        : input.currency
          ? { priceCurrency: input.currency }
          : {}),
    },
    acceptedOffer:
      input.lines === false
        ? []
        : [
            {
              "@type": "Offer",
              ...(input.priced === false ? {} : { price: input.total }),
              itemOffered: {
                "@type": "Product",
                name: `Synthetic gadget ${input.orderId}`,
              },
            },
          ],
  });

  /**
   * Receipts a clip's page prints, by page URL: what the synthetic model
   * reads. A page's `paymentMethod` alone never pays its total, so a receipt
   * that settles prints its one card payment with an amount; `paid: false`
   * prints none.
   */
  const printedReceipts = new Map<string, Parameters<typeof jsonLdOrder>[0]>();

  async function printedReceiptReader(bundle: { pageUrl: string }) {
    const order = printedReceipts.get(bundle.pageUrl);
    if (!order) return null;
    const read = orderFromJsonLd([jsonLdOrder(order)]);
    if (!read || order.paid === false || read.total === null) return read;
    return {
      ...read,
      tender: "single_payment" as const,
      tenderNotes: [],
      payments: [
        {
          tender: "card" as const,
          label: "https://schema.org/CreditCard",
          amount: read.total,
          cardLastFour: null,
        },
      ],
    };
  }

  /** Clip an order page that prints its receipt as text, read by the model. */
  const clipOrder = async (
    endpoint: ReturnType<typeof captureForDatabase>,
    who: Member,
    order: Parameters<typeof jsonLdOrder>[0],
  ) => {
    const pageUrl = `https://${SHOP_HOST}/orders/${order.orderId}`;
    printedReceipts.set(pageUrl, order);
    const response = await who.post(endpoint.clip, "/api/capture/clip", {
      destination: "order",
      pageUrl,
      title: `Order ${order.orderId}`,
      orderId: order.orderId,
      compactText: `Order ${order.orderId} Synthetic gadget ${order.orderId} Total $${order.total}`,
    });
    expect(response.status).toBe(200);
    return response.body as BrowserClipOut;
  };

  const observationFor = async (
    db: Awaited<ReturnType<typeof setup>>["db"],
    orderId: string,
  ) => {
    const [row] = await repositoryQueries(db)
      .select()
      .from(sourceOrderObservation)
      .where(
        eq(
          sourceOrderObservation.sourceExternalKey,
          `clip:${SHOP_HOST}:${orderId}`,
        ),
      );
    return row ?? null;
  };

  const purchasesFor = (
    db: Awaited<ReturnType<typeof setup>>["db"],
    orderIds: string[],
  ) =>
    repositoryQueries(db)
      .select({ id: purchase.id, orderId: purchase.orderId })
      .from(purchase)
      .where(
        and(inArray(purchase.orderId, orderIds), isNull(purchase.deletedAt)),
      );

  it("holds risky clips through later bank convergence and books one only on release", async () => {
    const t = await setup();
    const { db, actor, first: a, second: b } = t;

    // Corroborated, single-tender and conserved: the only clip that books.
    await a.charge(10, "2026-02-01", "Synthetic shop");
    expect(
      await clipOrder(t.endpoint, a, { orderId: "SYN-1101", total: "10.00" }),
    ).toMatchObject({ stage: expect.any(String), reviewReasons: [] });
    expect(await purchasesFor(db, ["SYN-1101"])).toHaveLength(1);

    // Every other clip has its own matching bank charge, so only the hold
    // stands between it and the ledger.
    const charges = {
      "SYN-1102": await a.charge(11, "2026-02-01", "Synthetic shop"),
      "SYN-1103": await a.charge(12, "2026-02-01", "Synthetic shop"),
      "SYN-1104": await a.charge(13, "2026-02-01", "Synthetic shop"),
      "SYN-1105": await a.charge(14, "2026-02-01", "Synthetic shop"),
    };
    await updateMemberSettings(db, a.key, { aiReceiptAutoSettle: false });
    const disabled = await clipOrder(t.endpoint, a, {
      orderId: "SYN-1102",
      total: "11.00",
    });
    await updateMemberSettings(db, a.key, { aiReceiptAutoSettle: true });
    const tender = await clipOrder(t.endpoint, a, {
      orderId: "SYN-1103",
      total: "12.00",
      paid: false,
    });
    const unpriced = await clipOrder(t.endpoint, a, {
      orderId: "SYN-1104",
      total: "13.00",
      priced: false,
    });
    const foreign = await clipOrder(t.endpoint, a, {
      orderId: "SYN-1105",
      total: "14.00",
      currency: "EUR",
    });
    expect(disabled.reviewReasons).toEqual(["auto_settle_disabled"]);
    expect(tender.reviewReasons).toEqual(["ambiguous_tender"]);
    expect(unpriced.reviewReasons).toContain("unpriced_line");
    expect(foreign.reviewReasons).toContain("foreign_currency");
    for (const out of [disabled, tender, unpriced, foreign])
      expect(out).toMatchObject({ stage: "needs_review", entity: null });

    // No currency stated, or no lines: a preview only, nothing ingested.
    const unstated = await clipOrder(t.endpoint, a, {
      orderId: "SYN-1106",
      total: "15.00",
      currency: "",
    });
    expect(unstated.reviewReasons).toEqual(["missing_currency"]);
    const empty = await clipOrder(t.endpoint, a, {
      orderId: "SYN-1107",
      total: "16.00",
      lines: false,
    });
    expect(empty.reviewReasons).toEqual(["no_lines"]);
    expect(await observationFor(db, "SYN-1106")).toBeNull();
    expect(await observationFor(db, "SYN-1107")).toBeNull();

    const heldIds = ["SYN-1102", "SYN-1103", "SYN-1104", "SYN-1105"];
    const held = await Promise.all(heldIds.map((id) => observationFor(db, id)));
    for (const row of held) {
      expect(row?.extraction).toHaveProperty("browserReviewHold");
      expect(row?.purchaseId).toBeNull();
    }

    // Later bank convergence, a direct settle and a direct reconcile of each
    // held observation all leave the ledger untouched.
    for (const charge of Object.values(charges))
      await convergeFinancialEvidence(
        db,
        {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            charge.shortcode,
          ),
        },
        actor,
      );
    const settled = await settleOrderEvidence(
      db,
      held.map((row) => row!),
      {
        actor,
      },
    );
    expect(settled.every((outcome) => outcome.status === "waiting")).toBe(true);
    for (const row of held)
      expect(
        await withTransactionDatabase(db, (tx) =>
          reconcilePurchaseOrder(
            tx,
            { kind: "order", observationId: row!.id },
            { actor },
          ),
        ),
      ).toEqual({ kind: "noop", reason: BROWSER_REVIEW_HOLD });

    expect(await purchasesFor(db, heldIds)).toEqual([]);
    expect(
      await repositoryQueries(db)
        .select({ id: expense.id })
        .from(expense)
        .where(
          inArray(
            expense.name,
            heldIds.map((id) => `Synthetic gadget ${id}`),
          ),
        ),
    ).toEqual([]);
    expect(
      await repositoryQueries(db)
        .select({ id: financialTransactionAllocation.id })
        .from(financialTransactionAllocation)
        .innerJoin(
          purchase,
          eq(purchase.id, financialTransactionAllocation.purchaseId),
        )
        .where(
          and(
            inArray(
              financialTransactionAllocation.transactionId,
              Object.values(charges).map((charge) => charge.id),
            ),
            inArray(purchase.orderId, heldIds),
          ),
        ),
    ).toEqual([]);
    for (const id of heldIds)
      expect((await observationFor(db, id))?.purchaseId).toBeNull();

    // Only the member releases; then it books like any other capture.
    const disabledRow = held[0]!;
    expect(await releaseHeldReceipt(db, actor, b.key, disabledRow.id)).toEqual({
      released: false,
    });
    expect(
      await releaseHeldReceipt(db, actor, a.key, disabledRow.id),
    ).toMatchObject({ released: true });
    expect(await purchasesFor(db, ["SYN-1102"])).toHaveLength(1);
    expect(await releaseHeldReceipt(db, actor, a.key, disabledRow.id)).toEqual({
      released: false,
    });
    expect(
      await purchasesFor(db, ["SYN-1103", "SYN-1104", "SYN-1105"]),
    ).toEqual([]);
  });

  it("corroborates only with one live spending charge of the member's at the vendor", async () => {
    const t = await setup();
    const { db, shop, first: a, second: b } = t;
    const ask = (total: number, orderedAt = "2026-03-01") =>
      ledgerCorroborates(db, a.key, {
        vendorId: shop.id,
        orderId: "SYN-2001",
        orderedAt,
        total,
      });

    // Another member's charge, a refund and a charge elsewhere never vouch.
    await b.charge(20, "2026-03-01", "Synthetic shop");
    expect(await ask(20)).toBe(false);
    await seedBankTransaction(db, {
      accountId: a.card.id,
      kind: "refund",
      status: "posted",
      amount: moneyToMinor(-21),
      transactionDate: "2026-03-01",
      postedDate: "2026-03-01",
      merchant: "Synthetic shop",
    });
    expect(await ask(21)).toBe(false);
    await a.charge(22, "2026-03-01", "Unrelated synthetic diner");
    expect(await ask(22)).toBe(false);

    // One matching charge vouches; two identical ones are ambiguous.
    await a.charge(23, "2026-03-02", "SYNTHETIC SHOP");
    expect(await ask(23)).toBe(true);
    expect(await ask(23, "2026-04-01")).toBe(false);
    await a.charge(23, "2026-03-03", "Synthetic shop");
    expect(await ask(23)).toBe(false);
  });

  it("binds staged media to its member and key, checks the bytes and consumes it once", async () => {
    const t = await setup();
    const { db, first: a, second: b } = t;
    const objects = memoryBucket();
    const stagedKey = async (shortcode: string) => {
      const [row] = await repositoryQueries(db)
        .select({ key: image.key })
        .from(image)
        .where(eq(image.shortcode, shortcode));
      return row!.key;
    };

    const upload = async (who: Member, byteLength: number) => {
      const out = await who.post(
        t.endpoint.mediaUpload,
        "/api/capture/media-upload",
        { files: [{ contentType: "image/png", byteLength }] },
      );
      expect(out.status).toBe(200);
      const [file] = (out.body as BrowserMediaUploadOut).uploads;
      // The extension's PUT lands the real bytes at the staged key.
      objects.set(
        await stagedKey(file!.stagedMediaKey),
        new Uint8Array(ONE_PIXEL_PNG),
      );
      return file!.stagedMediaKey;
    };
    const attach = (who: Member, purchaseShortcode: string, key: string) =>
      who.post(t.endpoint.clip, "/api/capture/clip", {
        destination: "document",
        pageUrl: `https://${SHOP_HOST}/orders/receipt`,
        title: "Synthetic receipt",
        targetPurchaseId: purchaseShortcode,
        stagedMediaKeys: [key],
      });

    const mine = await a.ownPurchase("SYN-3001");
    const theirs = await b.ownPurchase("SYN-3002");
    const key = await upload(a, ONE_PIXEL_PNG.length);
    expect(
      await repositoryQueries(db)
        .select({ grantId: browserMediaReservation.grantId })
        .from(browserMediaReservation),
    ).toEqual([{ grantId: a.grant.grantId }]);

    // Another member never attaches this member's staged file, and this
    // member never attaches to another member's Purchase.
    expect(await attach(b, theirs.shortcode, key)).toMatchObject({
      status: 404,
      body: { error: "not_found" },
    });
    expect(await attach(a, theirs.shortcode, key)).toMatchObject({
      status: 404,
      body: { error: "not_found" },
    });
    // A declared size the bytes do not match is refused.
    const lying = await upload(a, ONE_PIXEL_PNG.length + 5);
    const refused = await attach(a, mine.shortcode, lying);
    expect(refused).toMatchObject({
      status: 422,
      body: { error: "invalid_payload" },
    });
    expect(refused.headers.get("access-control-allow-origin")).toBe(EXTENSION);
    // Oversized files never get a presigned PUT.
    expect(
      (
        await a.post(t.endpoint.mediaUpload, "/api/capture/media-upload", {
          files: [
            { contentType: "image/png", byteLength: 25 * 1024 * 1024 + 1 },
          ],
        })
      ).status,
    ).toBe(422);

    // The member's own key attaches once; a replay is refused.
    expect(await attach(a, mine.shortcode, key)).toMatchObject({
      status: 200,
      body: { stage: "attached", attachedMedia: [expect.any(String)] },
    });
    expect([404, 409]).toContain((await attach(a, mine.shortcode, key)).status);
    expect(
      await repositoryQueries(db)
        .select({ id: entityAttachment.id })
        .from(entityAttachment)
        .where(eq(entityAttachment.entityId, mine.id)),
    ).toHaveLength(1);
    expect(
      await repositoryQueries(db)
        .select({ id: entityAttachment.id })
        .from(entityAttachment)
        .where(eq(entityAttachment.entityId, theirs.id)),
    ).toEqual([]);
  });

  it("scopes Purchase history, missing orders and context to the purchasing member", async () => {
    const t = await setup();
    const { db, first: a, second: b } = t;
    const gadget = await insert(db, "product", {
      name: "Synthetic shared gadget",
    });
    const theirs = await b.ownPurchase("SYN-4001");
    await createPurchaseEventRecord(db, "expense", {
      lineKind: "principal",
      name: "Synthetic shared gadget",
      cost: 4200n,
      date: "2026-04-01",
      costType: "materials",
      productId: gadget.id,
      purchaseId: theirs.id,
    });

    // Member A sees the Product, never member B's purchase of it.
    expect(
      await matchProduct(db, a.key, {
        url: `https://${SHOP_HOST}/p/gadget`,
        title: "Synthetic shared gadget",
      }),
    ).toMatchObject({
      purchaseCount: 0,
      lastPurchasedAt: null,
      lastPrice: null,
    });
    expect(
      await matchProduct(db, b.key, {
        url: `https://${SHOP_HOST}/p/gadget`,
        title: "Synthetic shared gadget",
      }),
    ).toMatchObject({ purchaseCount: 1, lastPrice: 42 });

    // Member B's itemized order at a store is still missing for member A,
    // who never bought it.
    const marketplace = await insert(db, "vendor", {
      name: "Synthetic marketplace",
      website: "https://www.market.example.test",
    });
    const accountAt = (who: Member) =>
      insert(db, "vendorAccount", {
        ledgerPartyId: who.party.id,
        vendorId: marketplace.id,
      });
    await accountAt(a);
    const theirMarketplace = await accountAt(b);
    const marketOrder = "MKT-0000401";
    const theirOrder = await insert(db, "purchase", {
      vendorId: marketplace.id,
      vendorAccountId: theirMarketplace.id,
      orderId: marketOrder,
    });
    await createPurchaseEventRecord(db, "expense", {
      lineKind: "principal",
      name: "Synthetic marketplace gadget",
      cost: 1500n,
      date: "2026-04-01",
      costType: "materials",
      purchaseId: theirOrder.id,
    });
    const missing = async (who: Member) =>
      (
        await findMissingOrders(db, who.key, {
          hostname: "orders.market.example.test",
          orderIds: [marketOrder],
        })
      ).missingOrderIds;
    expect(await missing(a)).toEqual([marketOrder]);
    expect(await missing(b)).toEqual([]);

    // The popup never names member B's Purchase to member A.
    const context = (who: Member) =>
      who.post(t.endpoint.context, "/api/capture/context", {
        url: `https://${SHOP_HOST}/orders/SYN-4001`,
        orderId: "SYN-4001",
      });
    expect((await context(a)).body).toMatchObject({ purchase: null });
    expect((await context(b)).body).toMatchObject({
      purchase: { shortcode: theirs.shortcode },
    });

    // An explicit purchaser override moves ownership with it.
    await updateThroughKernel(db, t.actor, "purchase", theirs.shortcode, {
      purchaserOverrideId: a.party.shortcode,
    });
    expect((await context(a)).body).toMatchObject({
      purchase: { shortcode: theirs.shortcode },
    });
    expect((await context(b)).body).toMatchObject({ purchase: null });
  });

  it("counts every page load in a rolling day, re-issued targets included", async () => {
    const t = await setup();
    const { db, first: a } = t;
    const candidate: TaskCandidate = {
      kind: "order_detail",
      targetEntityId: "00000000-0000-4000-8000-000000000501",
      targetKey: "synthetic-target",
      targetShortcode: "PUR-SYN5",
      url: `https://${SHOP_HOST}/orders/SYN-0005`,
      vendorAccountId: parseEntityId("vendorAccount", a.account.id),
      pauseScopeKey: `account:${a.account.id}`,
      expectedHost: SHOP_HOST,
      expectedOrderId: "SYN-0005",
    };
    const start = new Date("2026-05-01T08:00:00Z");
    const at = (minutes: number) =>
      new Date(start.getTime() + minutes * 60_000);
    const claim = (when: Date, cap = 3) =>
      withTransactionDatabase(db, (tx) =>
        claimNextTask(tx, a.key, a.grant.grantId, [candidate], cap, when),
      );
    // The same target, abandoned and re-issued, counts on every load.
    expect((await claim(at(0))).kind).toBe("claimed");
    expect((await claim(at(6))).kind).toBe("claimed");
    expect((await claim(at(12))).kind).toBe("claimed");
    expect(await claim(at(18))).toMatchObject({
      kind: "daily_cap",
      claimsToday: 3,
    });
    // Loads age out one by one as the window rolls past them.
    expect((await claim(at(24 * 60 + 1))).kind).toBe("claimed");
    expect(await claim(at(24 * 60 + 2))).toMatchObject({
      kind: "daily_cap",
      claimsToday: 3,
    });
  });

  it("pauses an accountless retailer domain once and resumes it", async () => {
    const t = await setup();
    const { db, first: a } = t;
    const product = (n: number): TaskCandidate => ({
      kind: "product_enrichment",
      targetEntityId: `00000000-0000-4000-8000-00000000060${n}`,
      targetKey: `00000000-0000-4000-8000-00000000060${n}`,
      targetShortcode: `PRD-SYN${n}`,
      url: `https://www.example-retailer.test/item/${n}`,
      vendorAccountId: null,
      pauseScopeKey: domainPauseScope("example-retailer.test"),
      expectedHost: "www.example-retailer.test",
      expectedOrderId: null,
    });
    const other: TaskCandidate = {
      ...product(9),
      url: "https://www.other-retailer.test/item/9",
      pauseScopeKey: domainPauseScope("other-retailer.test"),
      expectedHost: "www.other-retailer.test",
    };
    const now = new Date("2026-06-01T08:00:00Z");
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
    const claim = (candidates: TaskCandidate[], when: Date) =>
      withTransactionDatabase(db, (tx) =>
        claimNextTask(tx, a.key, a.grant.grantId, candidates, 50, when),
      );
    const holdOn = async (when: Date) => {
      const claimed = await claim([product(1), product(2)], when);
      if (claimed.kind !== "claimed") throw new Error("expected a claim");
      await withTransactionDatabase(db, async (tx) => {
        const row = await readHeldClaim(
          tx,
          a.key,
          a.grant.grantId,
          claimed.row.id,
          when,
        );
        await settleClaim(
          tx,
          a.key,
          row!,
          { outcome: "needs_human", reason: "captcha" },
          true,
          when,
        );
      });
    };
    await holdOn(at(0));
    // The hold pauses every product page on the domain, not just its own.
    const paused = await claim([product(2)], at(1));
    expect(paused.kind).toBe("paused");
    await holdOn(at(2)).catch(() => undefined);
    const rows = await repositoryQueries(db)
      .select({ notifiedAt: browserCaptureCoordination.notifiedAt })
      .from(browserCaptureCoordination)
      .where(eq(browserCaptureCoordination.status, "needs_human"));
    expect(rows.filter((row) => row.notifiedAt !== null)).toHaveLength(1);
    // Another domain keeps running.
    expect((await claim([product(2), other], at(3))).kind).toBe("claimed");

    const handoffs = await listHandoffs(db, a.key);
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.resumeUrl).toContain("example-retailer.test");
    expect(await resumeHandoff(db, a.key, handoffs[0]!.id)).toBe(true);
    expect(await listHandoffs(db, a.key)).toEqual([]);
    expect((await claim([product(2)], at(10))).kind).toBe("claimed");
  });

  it("lets an account override turn order fetch on when the member default is off", async () => {
    const t = await setup();
    const { db, actor, first: a } = t;
    await updateMemberSettings(db, a.key, { backgroundOrderFetch: false });
    const settings = await readMemberSettings(db, a.key);
    expect(await orderFetchEnabled(db, a.key, settings)).toBe(false);
    await updateThroughKernel(db, actor, "vendorAccount", a.account.shortcode, {
      browserBackgroundFetchOverride: true,
    });
    expect(await orderFetchEnabled(db, a.key, settings)).toBe(true);
    const next = await a.post(t.endpoint.tasksNext, "/api/capture/tasks/next", {
      kinds: ["order_detail"],
    });
    expect(next.status).toBe(200);
    expect(next.body).not.toMatchObject({ idleReason: "disabled" });
  });

  it("applies concurrent partial settings patches and domain approvals atomically", async () => {
    const t = await setup();
    const { db, first: a } = t;
    await Promise.all([
      updateMemberSettings(db, a.key, { backgroundOrderFetch: false }),
      updateMemberSettings(db, a.key, { aiReceiptAutoSettle: false }),
      approveBrowserDomain(db, a.key, "https://www.alpha-shop.test/item"),
      approveBrowserDomain(db, a.key, "https://www.beta-shop.test/item"),
    ]);
    const settings = await readMemberSettings(db, a.key);
    expect(settings).toMatchObject({
      backgroundOrderFetch: false,
      aiReceiptAutoSettle: false,
    });
    expect(settings.approvedDomains).toEqual(
      expect.arrayContaining(["alpha-shop.test", "beta-shop.test"]),
    );
    await updateMemberSettings(db, a.key, {
      deniedDomains: ["gamma-shop.test"],
    });
    expect(
      await approveBrowserDomain(db, a.key, "https://gamma-shop.test/item"),
    ).toBe(false);
    expect((await readMemberSettings(db, a.key)).approvedDomains).not.toContain(
      "gamma-shop.test",
    );
  });

  it("fences every key-driven write on a live key and a live member", async () => {
    const t = await setup();
    const { db, first: a } = t;
    let wrote = false;
    await withGrantFence(db, a.grant, async () => {
      wrote = true;
    });
    expect(wrote).toBe(true);
    expect(await revokeMemberGrant(db, a.key.userId, a.grant.grantId)).toBe(
      true,
    );
    wrote = false;
    await expect(
      withGrantFence(db, a.grant, async () => {
        wrote = true;
      }),
    ).rejects.toMatchObject({ code: "grant_revoked" });
    expect(wrote).toBe(false);
    // A key presented for a member the user no longer is.
    await expect(
      withGrantFence(
        db,
        { grantId: t.second.grant.grantId, member: a.key },
        async () => undefined,
      ),
    ).rejects.toBeInstanceOf(GrantFenceError);
    // The endpoint answers a revoked key's writes with a typed refusal.
    const heartbeat = await a.post(
      t.endpoint.heartbeat,
      "/api/capture/heartbeat",
      {
        extensionVersion: "1.0.0",
        grantedOrigins: [],
      },
    );
    expect(heartbeat.status).toBe(401);
    expect(heartbeat.body).toMatchObject({ error: "grant_revoked" });
  });

  const observationsFor = (
    db: Awaited<ReturnType<typeof setup>>["db"],
    orderId: string,
  ) =>
    repositoryQueries(db)
      .select()
      .from(sourceOrderObservation)
      .where(
        eq(
          sourceOrderObservation.sourceExternalKey,
          `clip:${SHOP_HOST}:${orderId}`,
        ),
      );

  const accountDecisions = async (
    db: Awaited<ReturnType<typeof setup>>["db"],
    accountId: string,
  ) =>
    (
      await repositoryQueries(db)
        .select({ subject: decision.subject, value: decision.value })
        .from(decision)
        .where(eq(decision.field, "vendorAccountId"))
    )
      .filter((row) => row.value === accountId)
      .map((row) => row.subject);

  it("keeps a re-clipped held receipt held until its member releases it", async () => {
    const t = await setup();
    const { db, actor, shop, first: a } = t;
    const order = { orderId: "SYN-1201", total: "21.00" };

    await updateMemberSettings(db, a.key, { aiReceiptAutoSettle: false });
    expect(await clipOrder(t.endpoint, a, order)).toMatchObject({
      stage: "needs_review",
      reviewReasons: expect.arrayContaining(["auto_settle_disabled"]),
    });

    // Every gate passes now: auto-settle is on and a bank charge vouches.
    await updateMemberSettings(db, a.key, { aiReceiptAutoSettle: true });
    await a.charge(21, "2026-02-01", "Synthetic shop");
    expect(await clipOrder(t.endpoint, a, order)).toMatchObject({
      stage: "needs_review",
      entity: null,
      reviewReasons: ["existing_browser_hold"],
    });
    const held = await observationsFor(db, order.orderId);
    expect(held).toHaveLength(1);
    expect(held[0]!.extraction).toHaveProperty("browserReviewHold");
    expect(await purchasesFor(db, [order.orderId])).toEqual([]);
    expect(
      await repositoryQueries(db)
        .select({ id: expense.id })
        .from(expense)
        .where(eq(expense.name, `Synthetic gadget ${order.orderId}`)),
    ).toEqual([]);

    // The hold is no part of the receipt's identity: the same receipt
    // ingested without it is the held observation, never a second one.
    const same = ingestRetailerCaptureInput.parse({
      orders: [
        {
          vendorId: shop.shortcode,
          vendorAccountId: a.account.shortcode,
          source: { externalKey: `clip:${SHOP_HOST}:${order.orderId}` },
          orderId: order.orderId,
          orderedAt: "2026-02-01",
          merchant: "Synthetic shop",
          currency: "USD",
          printedGrandTotal: 21,
          lines: [
            {
              title: `Synthetic gadget ${order.orderId}`,
              amount: 21,
              lineKind: "principal",
              quantity: 1,
            },
          ],
          // The page's one plain paymentMethod, for the whole total.
          payments: [
            {
              amount: 21,
              tender: "card",
              description: "https://schema.org/CreditCard",
            },
          ],
        },
      ],
    });
    const replay = await ingestRetailerCapture(db, actor, a.party.id, same);
    expect(replay.items[0]).toMatchObject({
      status: "replayed",
      checksum: held[0]!.checksum,
      extractionStatus: "needs_review",
    });
    expect(await observationsFor(db, order.orderId)).toHaveLength(1);
    expect(await purchasesFor(db, [order.orderId])).toEqual([]);

    // Only the explicit release books it, and only then does its account
    // decide the order's ownership.
    expect(
      (await accountDecisions(db, a.account.id)).filter((subject) =>
        subject.startsWith("purchaseEvent:"),
      ),
    ).toEqual([]);
    expect(
      await releaseHeldReceipt(db, actor, a.key, held[0]!.id),
    ).toMatchObject({ released: true });
    expect(await purchasesFor(db, [order.orderId])).toHaveLength(1);
    expect(
      (await accountDecisions(db, a.account.id)).filter((subject) =>
        subject.startsWith("purchaseEvent:"),
      ),
    ).toHaveLength(1);
  });

  it("never lets a held clip decide ownership for independent evidence of the order", async () => {
    const t = await setup();
    const { db, actor, shop, first: a, second: b } = t;
    const orderId = "SYN-1301";

    await updateMemberSettings(db, a.key, { aiReceiptAutoSettle: false });
    await clipOrder(t.endpoint, a, { orderId, total: "31.00" });
    const [held] = await observationsFor(db, orderId);
    expect(held?.extraction).toHaveProperty("browserReviewHold");
    // The held clip's account waits under the observation alone.
    expect(await accountDecisions(db, a.account.id)).toEqual([
      `browserReviewHold:${held!.id}`,
    ]);

    // An independent capture of the same order (another member's order
    // mail), naming no account, books under its own member.
    await b.charge(31, "2026-02-01", "Synthetic shop");
    await ingestRetailerCapture(
      db,
      actor,
      b.party.id,
      ingestRetailerCaptureInput.parse({
        orders: [
          {
            vendorId: shop.shortcode,
            source: { externalKey: `mail:synthetic:${orderId}` },
            orderId,
            orderedAt: "2026-02-01",
            merchant: "Synthetic shop",
            currency: "USD",
            printedGrandTotal: 31,
            lines: [
              {
                title: `Synthetic gadget ${orderId}`,
                amount: 31,
                lineKind: "principal",
                quantity: 1,
              },
            ],
            payments: [],
          },
        ],
      }),
    );
    const [independent] = await repositoryQueries(db)
      .select()
      .from(sourceOrderObservation)
      .where(
        eq(
          sourceOrderObservation.sourceExternalKey,
          `mail:synthetic:${orderId}`,
        ),
      );
    await settleOrderEvidence(db, [independent!], { actor });
    const booked = await repositoryQueries(db)
      .select({
        vendorAccountId: purchase.vendorAccountId,
        purchaserOverrideId: purchase.purchaserOverrideId,
      })
      .from(purchase)
      .where(and(eq(purchase.orderId, orderId), isNull(purchase.deletedAt)));
    expect(booked).toHaveLength(1);
    expect(booked[0]!.vendorAccountId).not.toBe(a.account.id);
    expect(booked[0]!.purchaserOverrideId).not.toBe(a.party.id);
    expect(
      (await accountDecisions(db, a.account.id)).filter((subject) =>
        subject.startsWith("purchaseEvent:"),
      ),
    ).toEqual([]);
  });

  it("never lets one browser's completion lift another browser's CAPTCHA hold", async () => {
    const t = await setup();
    const { db, first: a } = t;
    const laptop = a.grant.grantId;
    const tablet = (
      await insertMemberGrant(
        db,
        a.key,
        "Synthetic tablet",
        await captureTokenHash(mintCaptureToken()),
      )
    ).id;
    const product = (n: number): TaskCandidate => ({
      kind: "product_enrichment",
      targetEntityId: `00000000-0000-4000-8000-00000000070${n}`,
      targetKey: `00000000-0000-4000-8000-00000000070${n}`,
      targetShortcode: `PRD-SYN${n}`,
      url: `https://www.example-retailer.test/item/${n}`,
      vendorAccountId: null,
      pauseScopeKey: domainPauseScope("example-retailer.test"),
      expectedHost: "www.example-retailer.test",
      expectedOrderId: null,
    });
    const now = new Date("2026-07-01T08:00:00Z");
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
    const claim = async (grantId: string, n: number, when: Date) => {
      const claimed = await withTransactionDatabase(db, (tx) =>
        claimNextTask(tx, a.key, grantId, [product(n)], 50, when),
      );
      if (claimed.kind !== "claimed") throw new Error("expected a claim");
      return claimed.row.id;
    };
    const report = (
      grantId: string,
      taskId: string,
      outcome: Parameters<typeof settleClaim>[3],
      when: Date,
    ) =>
      withTransactionDatabase(db, async (tx) => {
        const row = await readHeldClaim(tx, a.key, grantId, taskId, when);
        return settleClaim(tx, a.key, row!, outcome, false, when);
      });

    // Both browsers hold a product page on the domain; the laptop hits a
    // CAPTCHA while the tablet's page is still loading.
    const laptopTask = await claim(laptop, 1, at(0));
    const tabletTask = await claim(tablet, 2, at(0));
    await report(
      laptop,
      laptopTask,
      { outcome: "needs_human", reason: "captcha" },
      at(1),
    );
    expect(
      await report(tablet, tabletTask, { outcome: "completed" }, at(2)),
    ).toMatchObject({ accepted: true, status: "closed" });

    // The hold stands: the domain stays paused until the member resumes it.
    const handoffs = await listHandoffs(db, a.key);
    expect(handoffs).toHaveLength(1);
    expect(
      (
        await withTransactionDatabase(db, (tx) =>
          claimNextTask(tx, a.key, tablet, [product(3)], 50, at(3)),
        )
      ).kind,
    ).toBe("paused");
    expect(await resumeHandoff(db, a.key, handoffs[0]!.id)).toBe(true);
    expect(await claim(tablet, 3, at(4))).toEqual(expect.any(String));
  });

  it("keeps browser uploads out of generic attaches and stages each at its own key", async () => {
    const t = await setup();
    const { db, actor, first: a } = t;
    const objects = memoryBucket();
    const mine = await a.ownPurchase("SYN-3101");
    const stage = async () => {
      const out = await a.post(
        t.endpoint.mediaUpload,
        "/api/capture/media-upload",
        {
          files: [
            {
              contentType: "application/pdf",
              byteLength: 64,
              filename: "receipt.pdf",
            },
          ],
        },
      );
      expect(out.status).toBe(200);
      return (out.body as BrowserMediaUploadOut).uploads[0]!.stagedMediaKey;
    };
    const keyOf = async (shortcode: string) =>
      (
        await repositoryQueries(db)
          .select({ key: image.key })
          .from(image)
          .where(eq(image.shortcode, shortcode))
      )[0]!.key;

    // Two same-named PDFs never share an object key.
    const first = await stage();
    const second = await stage();
    const [firstKey, secondKey] = [await keyOf(first), await keyOf(second)];
    expect(firstKey).not.toBe(secondKey);
    expect(firstKey).toMatch(/\/documents\/browser-companion\/receipt-/u);

    // A generic attach (`image.attach_file`) never promotes a reserved upload,
    // whoever asks.
    objects.set(firstKey, new Uint8Array(Buffer.from("%PDF-1.7\n%%EOF")));
    await expect(
      attachFileToEntity(
        db,
        { entityKind: "purchase", entityId: mine.shortcode, uploadId: first },
        actor,
      ),
    ).rejects.toMatchObject({ reason: "IMAGE_UPLOAD_RESERVED" });
    expect(
      await repositoryQueries(db)
        .select({ id: entityAttachment.id })
        .from(entityAttachment)
        .where(eq(entityAttachment.entityId, mine.id)),
    ).toEqual([]);
    expect(
      await repositoryQueries(db)
        .select({ consumedAt: browserMediaReservation.consumedAt })
        .from(browserMediaReservation),
    ).toEqual([{ consumedAt: null }, { consumedAt: null }]);
  });

  it("writes nothing for a revoked key: no pending upload, Ingredient or recipe image", async () => {
    const t = await setup();
    const { db, first: a } = t;
    const deps = captureDepsForDatabase(db);
    const grant = {
      ...a.grant,
      deviceLabel: "Synthetic member laptop",
      memberName: "Synthetic member",
    };
    const pending = () =>
      repositoryQueries(db)
        .select({ id: image.id })
        .from(image)
        .where(eq(image.status, "PENDING"));
    const before = (await pending()).length;
    const recipe = await insertWithShortcode(db, "recipe", {
      name: "Synthetic zorbleberry tart",
    });
    expect(await revokeMemberGrant(db, a.key.userId, a.grant.grantId)).toBe(
      true,
    );
    const fence = (tx: typeof db) => fenceGrant(tx, a.grant);

    // Media: the staged row and its reservation are fenced together.
    await expect(
      deps.mediaUpload(grant, {
        files: [{ contentType: "image/png", byteLength: ONE_PIXEL_PNG.length }],
      }),
    ).rejects.toBeInstanceOf(GrantFenceError);
    expect(await pending()).toHaveLength(before);
    expect(
      await repositoryQueries(db)
        .select({ id: browserMediaReservation.id })
        .from(browserMediaReservation),
    ).toEqual([]);

    // Ingredients: a new name is never created behind a revoked key.
    const raw = "1 cup synthetic zorbleberries";
    await expect(
      resolveIngredientLinesBatch(
        [{ raw, parsed: wasm.parse_ingredient(raw) }],
        { db, enableAi: false, beforeWrite: fence },
      ),
    ).rejects.toBeInstanceOf(GrantFenceError);
    expect(
      (
        await repositoryQueries(db)
          .select({ name: ingredient.name })
          .from(ingredient)
      ).filter((row) => row.name.toLowerCase().includes("zorbleberr")),
    ).toEqual([]);

    // Recipe image: nothing is fetched behind a revoked key.
    const fetchImage = vi.fn(async () => null);
    expect(
      await importRecipeImageFromUrl(
        db,
        parseEntityId("recipe", recipe.id),
        "https://images.example.test/tart.jpg",
        fencedRecipeImagePort(
          {
            hasImages: recipeHasImages,
            importFromUrl: fetchImage,
            associate: vi.fn(async () => undefined),
          },
          fence,
        ),
      ),
    ).toBeNull();
    expect(fetchImage).not.toHaveBeenCalled();

    // A key revoked while the image was fetched: the fetched image is never
    // attached, and is deleted again.
    const live = await insertMemberGrant(
      db,
      a.key,
      "Synthetic member desktop",
      await captureTokenHash(mintCaptureToken()),
    );
    const liveKey = { member: a.key, grantId: live.id };
    let fetched: { id: string; shortcode: string } | null = null;
    expect(
      await importRecipeImageFromUrl(
        db,
        parseEntityId("recipe", recipe.id),
        "https://images.example.test/tart.jpg",
        fencedRecipeImagePort(
          {
            hasImages: recipeHasImages,
            importFromUrl: async (database) => {
              fetched = await createUploadedImageRecord(database, {
                key: "synthetic/recipe-tart.jpg",
                filename: "recipe-tart.jpg",
                contentType: "image/jpeg",
                size: 10,
              });
              await revokeMemberGrant(db, a.key.userId, live.id);
              return {
                imageId: parseShortcodeFor("image", fetched.shortcode),
                key: "synthetic/recipe-tart.jpg",
                url: "https://images.example.test/synthetic/recipe-tart.jpg",
                created: true,
              };
            },
            associate: vi.fn(async () => undefined),
          },
          (tx) => fenceGrant(tx, liveKey),
        ),
      ),
    ).toBeNull();
    expect(fetched).not.toBeNull();
    expect(await recipeHasImages(db, parseEntityId("recipe", recipe.id))).toBe(
      false,
    );
    expect(
      await repositoryQueries(db)
        .select({ id: image.id })
        .from(image)
        .where(eq(image.id, fetched!.id as never)),
    ).toEqual([]);
  });

  describe("store-agnostic capture", () => {
    const stagedUpload = async (
      t: Awaited<ReturnType<typeof setup>>,
      who: Member,
      objects: Map<string, Uint8Array<ArrayBuffer>>,
    ) => {
      const out = await who.post(
        t.endpoint.mediaUpload,
        "/api/capture/media-upload",
        {
          files: [
            { contentType: "image/png", byteLength: ONE_PIXEL_PNG.length },
          ],
        },
      );
      expect(out.status).toBe(200);
      const [file] = (out.body as BrowserMediaUploadOut).uploads;
      const [row] = await repositoryQueries(t.db)
        .select({ key: image.key })
        .from(image)
        .where(eq(image.shortcode, file!.stagedMediaKey));
      objects.set(row!.key, new Uint8Array(ONE_PIXEL_PNG));
      return file!.stagedMediaKey;
    };

    it("finds an order by its opaque locator and answers an unchanged revisit before reading it", async () => {
      const t = await setup();
      const { db, first: a } = t;
      await a.charge(10, "2026-02-01", "Synthetic shop");
      const locator = `https://${SHOP_HOST}/account/orders/5550001234567`;
      printedReceipts.set(locator, { orderId: "#501234", total: "10.00" });
      const clip = (trigger: "manual" | "passive") =>
        a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          trigger,
          pageUrl: locator,
          orderLocatorUrl: locator,
          title: "Order #501234",
          compactText: "Order #501234 Synthetic gadget Total $10.00",
        });
      const first = await clip("manual");
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        deduped: false,
        entity: { kind: "purchase" },
      });
      const shortcode = (first.body as BrowserClipOut).entity!.shortcode;
      expect(
        await repositoryQueries(db)
          .select({
            orderKey: browserOrderLocator.orderKey,
            detailUrl: browserOrderLocator.detailUrl,
          })
          .from(browserOrderLocator),
      ).toEqual([{ orderKey: "order:501234", detailUrl: locator }]);

      // The locator page names no order number; the recorded locator does.
      const context = (body: Record<string, unknown>) =>
        a.post(t.endpoint.context, "/api/capture/context", body);
      const byLocator = (await context({ url: locator }))
        .body as BrowserContextOut;
      expect(byLocator.purchase?.shortcode).toBe(shortcode);
      expect(byLocator.vendor?.vendorName).toBe("Synthetic shop");
      expect(byLocator.orderStatus).not.toBeNull();
      const byNumber = (
        await context({
          url: `https://${SHOP_HOST}/account/orders`,
          orderId: "501234",
        })
      ).body as BrowserContextOut;
      expect(byNumber.purchase?.shortcode).toBe(shortcode);
      // Another member's browser never sees this member's order.
      expect(
        (
          await t.second.post(t.endpoint.context, "/api/capture/context", {
            url: locator,
          })
        ).body,
      ).toMatchObject({ purchase: null });

      const observations = () =>
        repositoryQueries(db)
          .select({ id: sourceOrderObservation.id })
          .from(sourceOrderObservation);
      const before = (await observations()).length;
      // A passive visit reads only a store the member approved.
      expect((await clip("passive")).body).toMatchObject({
        error: "domain_denied",
      });
      await updateMemberSettings(db, a.key, { approvedDomains: [SHOP_HOST] });
      const again = await clip("passive");
      expect(again.body).toMatchObject({
        deduped: true,
        entity: { kind: "purchase", shortcode },
      });
      expect(await observations()).toHaveLength(before);
    });

    it("classifies visible order numbers at any store", async () => {
      const t = await setup();
      const { db, first: a } = t;
      const unitemized = await a.ownPurchase("SYN-8001");
      const enrichable = await a.ownPurchase("SYN-8002");
      for (const name of ["Synthetic gadget", "Synthetic widget"])
        await createPurchaseEventRecord(db, "expense", {
          lineKind: "principal",
          name,
          cost: 500n,
          date: "2026-04-01",
          costType: "materials",
          purchaseId: enrichable.id,
        });
      expect(
        (
          await clipOrder(t.endpoint, a, {
            orderId: "SYN-8003",
            total: "99.00",
          })
        ).stage,
      ).toBe("needs_review");
      const out = await a.post(
        t.endpoint.missingOrders,
        "/api/capture/missing-orders",
        {
          url: `https://${SHOP_HOST}/account/orders?page=2`,
          orderIds: ["syn-8001", "#SYN-8002", "SYN-8003", "SYN-8004"],
        },
      );
      expect(out.status).toBe(200);
      const body = out.body as BrowserMissingOrdersOut;
      expect(body).toMatchObject({
        vendor: { vendorName: "Synthetic shop" },
        missingOrderIds: ["SYN-8004"],
        unitemizedOrderIds: ["syn-8001"],
        enrichableOrderIds: ["#SYN-8002"],
        heldOrderIds: ["SYN-8003"],
      });
      expect(body.items).toContainEqual({
        orderId: "#SYN-8002",
        status: "needs_enrichment",
        purchaseShortcode: enrichable.shortcode,
        unlinkedItemCount: 2,
        missingCoverCount: 0,
      });
      expect(
        body.items.find((item) => item.orderId === "syn-8001"),
      ).toMatchObject({ purchaseShortcode: unitemized.shortcode });
      // The second member holds none of these orders.
      expect(
        (
          await t.second.post(
            t.endpoint.missingOrders,
            "/api/capture/missing-orders",
            { hostname: SHOP_HOST, orderIds: ["SYN-8001", "SYN-8003"] },
          )
        ).body,
      ).toMatchObject({ missingOrderIds: ["SYN-8001", "SYN-8003"] });
      // An unknown store answers nothing.
      expect(
        (
          await a.post(
            t.endpoint.missingOrders,
            "/api/capture/missing-orders",
            {
              hostname: "unknown.example.org",
              orderIds: ["SYN-8004"],
            },
          )
        ).body,
      ).toMatchObject({ vendor: null, items: [], missingOrderIds: [] });
    });

    it("enriches an itemized order's lines and covers without touching money", async () => {
      const t = await setup();
      const { db, first: a } = t;
      const objects = memoryBucket();
      const gadget = await insert(db, "product", { name: "Synthetic gadget" });
      const widget = await insert(db, "product", { name: "Synthetic widget" });
      const order = await a.ownPurchase("SYN-7001");
      for (const [name, cost, productId] of [
        ["Synthetic gadget", 1200n, gadget.id],
        ["Synthetic widget", 800n, widget.id],
      ] as const)
        await createPurchaseEventRecord(db, "expense", {
          lineKind: "principal",
          name,
          cost,
          date: "2026-04-01",
          costType: "materials",
          purchaseId: order.id,
          productId,
        });
      const money = async () => ({
        purchase: await repositoryQueries(db)
          .select()
          .from(purchase)
          .where(eq(purchase.id, order.id)),
        expenses: await repositoryQueries(db)
          .select()
          .from(expense)
          .where(eq(expense.purchaseId, order.id))
          .orderBy(expense.id),
        allocations: await repositoryQueries(db)
          .select({ id: financialTransactionAllocation.id })
          .from(financialTransactionAllocation),
      });
      const before = await money();
      const staged = await stagedUpload(t, a, objects);
      const locator = `https://${SHOP_HOST}/account/orders/5550007001`;
      const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
        destination: "order",
        intent: "enrich",
        orderId: "SYN-7001",
        pageUrl: locator,
        orderLocatorUrl: locator,
        title: "Order SYN-7001",
        lineEvidence: [
          {
            title: "Synthetic gadget",
            amount: 12,
            productUrl: `https://${SHOP_HOST}/products/synthetic-gadget`,
            // The thumbnail's own image link, on the store: a staged cover is
            // promoted only beside one.
            imageUrl: `https://${SHOP_HOST}/img/synthetic-gadget.png`,
            stagedMediaKey: staged,
          },
          {
            title: "Synthetic widget",
            amount: 8,
            productUrl: `https://${SHOP_HOST}/products/synthetic-widget?utm_source=mail`,
          },
          { title: "Synthetic unknown", amount: 3 },
        ],
      });
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({
        intent: "enrich",
        stage: "updated",
        entity: { kind: "purchase", shortcode: order.shortcode },
        enrichment: {
          matchedLineCount: 2,
          ambiguousLineCount: 0,
          unmatchedLineCount: 1,
          attachedCoversCount: 1,
        },
      });
      expect((out.body as BrowserClipOut).attachedMedia).toHaveLength(1);
      expect(await money()).toEqual(before);
      // Only the literal, untracked listing URL is kept.
      expect(
        await repositoryQueries(db)
          .select({
            productId: browserProductEvidence.productId,
            url: browserProductEvidence.url,
          })
          .from(browserProductEvidence),
      ).toEqual([
        {
          productId: gadget.id,
          url: `https://${SHOP_HOST}/products/synthetic-gadget`,
        },
      ]);
      expect(
        await repositoryQueries(db)
          .select({ id: entityAttachment.id })
          .from(entityAttachment)
          .where(eq(entityAttachment.entityId, gadget.id)),
      ).toHaveLength(1);
      // A Purchase Cubby has not itemized cannot be enriched.
      await a.ownPurchase("SYN-7002");
      expect(
        await a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          intent: "enrich",
          orderId: "SYN-7002",
          pageUrl: `https://${SHOP_HOST}/account/orders/5550007002`,
          title: "Order SYN-7002",
          lineEvidence: [{ title: "Synthetic gadget", amount: 12 }],
        }),
      ).toMatchObject({ status: 404, body: { error: "not_found" } });
    });

    it("derives product tasks from approved listing URLs and parks a held order", async () => {
      const t = await setup();
      const { db, shop, first: a } = t;
      const settings = {
        ...DEFAULT_BROWSER_COMPANION_SETTINGS,
        approvedDomains: [SHOP_HOST],
        backgroundProductEnrichment: true,
      };
      const listed = await insert(db, "product", { name: "Synthetic listed" });
      const elsewhere = await insert(db, "product", {
        name: "Synthetic elsewhere",
      });
      const record = (productId: string, url: string) =>
        recordProductEvidence(db, a.key, {
          vendorId: parseEntityId("vendor", shop.id),
          productId: parseEntityId("product", productId),
          url,
          sku: null,
        });
      await record(listed.id, `https://${SHOP_HOST}/products/synthetic-listed`);
      await record(
        elsewhere.id,
        "https://www.unapproved.example.org/products/elsewhere",
      );
      const tasks = await deriveTaskCandidates(db, a.key, settings, [
        "product_enrichment",
      ]);
      expect(tasks).toContainEqual(
        expect.objectContaining({
          kind: "product_enrichment",
          targetEntityId: listed.id,
          url: `https://${SHOP_HOST}/products/synthetic-listed`,
          expectedHost: SHOP_HOST,
          expectedOrderId: null,
        }),
      );
      expect(
        tasks.find((task) => task.targetEntityId === elsewhere.id),
      ).toBeUndefined();
      expect(
        await deriveTaskCandidates(
          db,
          a.key,
          { ...settings, approvedDomains: [] },
          ["product_enrichment"],
        ),
      ).toEqual([]);

      // A completed fetch whose receipt was held never reads as done.
      const order = await a.ownPurchase("SYN-9001");
      expect(
        (
          await clipOrder(t.endpoint, a, {
            orderId: "SYN-9001",
            total: "99.00",
          })
        ).stage,
      ).toBe("needs_review");
      const target = {
        targetKind: "order_detail" as const,
        targetEntityId: order.id,
      };
      expect(await targetHeldForReview(db, a.key, target)).toBe(true);
      const when = new Date("2026-08-01T08:00:00Z");
      const candidate: TaskCandidate = {
        kind: "order_detail",
        targetEntityId: order.id,
        targetKey: order.id,
        targetShortcode: order.shortcode,
        url: `https://${SHOP_HOST}/account/orders/SYN-9001`,
        expectedHost: SHOP_HOST,
        expectedOrderId: "SYN-9001",
        vendorAccountId: parseEntityId("vendorAccount", a.account.id),
        pauseScopeKey: `account:${a.account.id}`,
      };
      const report = await withTransactionDatabase(db, async (tx) => {
        const claimed = await claimNextTask(
          tx,
          a.key,
          a.grant.grantId,
          [candidate],
          50,
          when,
        );
        if (claimed.kind !== "claimed") throw new Error("expected a claim");
        return settleClaim(
          tx,
          a.key,
          claimed.row,
          { outcome: "completed" },
          true,
          when,
          { heldForReview: true },
        );
      });
      expect(report.heldForReview).toBe(true);
      expect(
        await repositoryQueries(db)
          .select({
            status: browserCaptureCoordination.status,
            reason: browserCaptureCoordination.reason,
          })
          .from(browserCaptureCoordination),
      ).toEqual([{ status: "cooldown", reason: "held_for_review" }]);
    });

    describe("cross-check review blockers", () => {
      it("never lets a re-clip spelled differently, elsewhere or at a sibling bypass a hold", async () => {
        const t = await setup();
        const { db, shop, first: a, second: b } = t;
        await updateMemberSettings(db, a.key, { aiReceiptAutoSettle: false });
        expect(
          (await clipOrder(t.endpoint, a, { orderId: "AB123", total: "21.00" }))
            .stage,
        ).toBe("needs_review");
        // Every gate would pass now.
        await updateMemberSettings(db, a.key, { aiReceiptAutoSettle: true });
        await a.charge(21, "2026-02-01", "Synthetic shop");
        const reclip = await a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          pageUrl: `https://${SHOP_HOST}/account/history/opaque-777`,
          title: "Order",
          orderId: "#ab123",
          jsonLd: [jsonLdOrder({ orderId: "#ab123", total: "21.00" })],
        });
        expect(reclip.body).toMatchObject({
          stage: "needs_review",
          entity: null,
          reviewReasons: ["existing_browser_hold"],
        });
        expect(await observationsFor(db, "AB123")).toHaveLength(1);
        expect(await purchasesFor(db, ["AB123", "#ab123", "ab123"])).toEqual(
          [],
        );

        // Under the money lock: the normalized number at any Vendor of the
        // sibling set, under any clip key, finds the hold; only the member's.
        const sibling = await insert(db, "vendor", {
          name: "Synthetic shop sibling",
        });
        const hold = (who: Member, vendorIds: string[], orderId: string) =>
          findUnreleasedHold(db, who.key, {
            vendorIds,
            externalKey: "clip:sibling.example.test:elsewhere",
            orderId,
          });
        expect(await hold(a, [sibling.id, shop.id], "ab123")).not.toBeNull();
        expect(await hold(a, [sibling.id], "ab123")).toBeNull();
        expect(await hold(b, [shop.id], "AB123")).toBeNull();
      });

      it("never corroborates with a charge committed to another Purchase", async () => {
        const t = await setup();
        const { db, shop, first: a } = t;
        const ask = (orderId: string) =>
          ledgerCorroborates(db, a.key, {
            vendorId: shop.id,
            orderId,
            orderedAt: "2026-03-10",
            total: 31,
          });
        const charge = await a.charge(31, "2026-03-10", "Synthetic shop");
        expect(await ask("SYN-3101")).toBe(true);
        const other = await a.ownPurchase("SYN-3999");
        await repositoryQueries(db)
          .insert(financialTransactionAllocation)
          .values({
            transactionId: charge.id,
            purchaseId: other.id as never,
            amountMinor: 3100n,
          });
        expect(await ask("SYN-3101")).toBe(false);
        // It still vouches for the very order it is allocated to.
        expect(await ask("SYN-3999")).toBe(true);
      });

      it("reports a settlement that did not settle as review, and parks its task", async () => {
        const t = await setup();
        const { db, first: a } = t;
        await updateMemberSettings(db, a.key, { approvedDomains: [SHOP_HOST] });
        // The member's Purchase for the order already books other lines for
        // another total: settlement cannot converge, so the clip must never
        // read as captured.
        const target = await a.ownPurchase("SYN-1401");
        await createPurchaseEventRecord(db, "expense", {
          lineKind: "principal",
          name: "Synthetic booked line",
          cost: 5000n,
          date: "2026-02-01",
          costType: "materials",
          purchaseId: target.id,
        });
        await a.charge(21, "2026-02-01", "Synthetic shop");
        const url = `https://${SHOP_HOST}/orders/SYN-1401`;
        const claimed = await withTransactionDatabase(db, (tx) =>
          claimNextTask(
            tx,
            a.key,
            a.grant.grantId,
            [
              {
                kind: "order_detail",
                targetEntityId: target.id,
                targetKey: target.id,
                targetShortcode: target.shortcode,
                url,
                expectedHost: SHOP_HOST,
                expectedOrderId: "SYN-1401",
                vendorAccountId: parseEntityId("vendorAccount", a.account.id),
                pauseScopeKey: `account:${a.account.id}`,
              },
            ],
            50,
          ),
        );
        if (claimed.kind !== "claimed") throw new Error("expected a claim");
        expect(claimed.row).toMatchObject({
          expectedHost: SHOP_HOST,
          expectedUrl: url,
          expectedOrderId: "SYN-1401",
        });
        printedReceipts.set(url, { orderId: "SYN-1401", total: "21.00" });
        const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          trigger: "background",
          taskId: claimed.row.id,
          pageUrl: url,
          title: "Order SYN-1401",
          orderId: "SYN-1401",
          compactText: "Order SYN-1401 Synthetic gadget Total $21.00",
        });
        expect(out.status).toBe(200);
        const body = out.body as BrowserClipOut;
        expect(body.stage).toBe("needs_review");
        expect(body.reviewReasons).toEqual([
          expect.stringMatching(/^settlement_/u),
        ]);
        const report = await a.post(
          t.endpoint.taskReport,
          `/api/capture/tasks/${claimed.row.id}/report`,
          { outcome: "completed" },
          { taskId: claimed.row.id },
        );
        expect(report.body).toMatchObject({ heldForReview: true });
      });

      it("keeps a member's observed listing URLs to that member", async () => {
        const t = await setup();
        const { db, shop, first: a, second: b } = t;
        const listed = await insert(db, "product", {
          name: "Synthetic private listing",
        });
        const url = `https://${SHOP_HOST}/products/private-listing`;
        const record = (who: Member) =>
          recordProductEvidence(db, who.key, {
            vendorId: parseEntityId("vendor", shop.id),
            productId: parseEntityId("product", listed.id),
            url,
            sku: "SKU-PRIVATE",
          });
        expect(await record(a)).toBe(true);
        expect(await productEvidenceUrls(db, b.key, [listed.id])).toEqual(
          new Map(),
        );
        const vendorIds = [parseEntityId("vendor", shop.id)];
        const scope = { vendorIds, exactVendorIds: vendorIds };
        expect(
          await productsByEvidence(db, b.key, scope, {
            urls: [url],
            skus: ["SKU-PRIVATE"],
          }),
        ).toEqual([]);
        expect(
          await productsByEvidence(db, a.key, scope, {
            urls: [url],
            skus: [],
          }),
        ).toEqual([listed.id]);
        const settings = {
          ...DEFAULT_BROWSER_COMPANION_SETTINGS,
          approvedDomains: [SHOP_HOST],
          backgroundProductEnrichment: true,
        };
        const taskFor = async (who: Member) =>
          (
            await deriveTaskCandidates(db, who.key, settings, [
              "product_enrichment",
            ])
          ).find((task) => task.targetEntityId === listed.id);
        expect(await taskFor(b)).toBeUndefined();
        expect(await taskFor(a)).toMatchObject({ url });
        // B's own observation is B's row, never a collision with A's.
        expect(await record(b)).toBe(true);
      });

      it("stages unlinked lines as proposals and shares no spent thumbnail, writing no money", async () => {
        const t = await setup();
        const { db, first: a } = t;
        const objects = memoryBucket();
        const gadget = await insert(db, "product", {
          name: "Synthetic gadget",
        });
        const widget = await insert(db, "product", {
          name: "Synthetic widget",
        });
        const order = await a.ownPurchase("SYN-7101");
        const lines = new Map<string, string>();
        for (const [name, cost, productId] of [
          ["Synthetic gadget", 1200n, gadget.id],
          ["Synthetic widget", 800n, widget.id],
          ["Synthetic loose item", 300n, null],
        ] as const) {
          const row = await createPurchaseEventRecord(db, "expense", {
            lineKind: "principal",
            name,
            cost,
            date: "2026-04-01",
            costType: "materials",
            purchaseId: order.id,
            ...(productId ? { productId } : {}),
          });
          lines.set(name, (row as { id: string }).id);
        }
        const money = async () => ({
          purchase: await repositoryQueries(db)
            .select()
            .from(purchase)
            .where(eq(purchase.id, order.id)),
          expenses: await repositoryQueries(db)
            .select()
            .from(expense)
            .where(eq(expense.purchaseId, order.id))
            .orderBy(expense.id),
          allocations: await repositoryQueries(db)
            .select({ id: financialTransactionAllocation.id })
            .from(financialTransactionAllocation),
        });
        await updateMemberSettings(db, a.key, {
          approvedDomains: [SHOP_HOST],
          quietOrderListBackfill: true,
        });
        const before = await money();
        const shared = await stagedUpload(t, a, objects);
        const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          intent: "enrich",
          trigger: "backfill",
          orderId: "SYN-7101",
          pageUrl: `https://${SHOP_HOST}/account/orders/5550007101`,
          title: "Order SYN-7101",
          lineEvidence: [
            {
              title: "Synthetic gadget",
              amount: 12,
              imageUrl: `https://${SHOP_HOST}/img/shared.png`,
              stagedMediaKey: shared,
            },
            {
              title: "Synthetic widget",
              amount: 8,
              imageUrl: `https://${SHOP_HOST}/img/shared.png`,
              stagedMediaKey: shared,
            },
            {
              title: "Synthetic loose item",
              amount: 3,
              sku: "LOOSE-1",
              productUrl: `https://${SHOP_HOST}/products/loose-item`,
            },
          ],
        });
        expect(out.status).toBe(200);
        const enrichment = (out.body as BrowserClipOut).enrichment!;
        expect(enrichment).toMatchObject({
          matchedLineCount: 3,
          attachedCoversCount: 1,
        });
        expect(enrichment.queuedEnrichmentCount).toBeGreaterThanOrEqual(1);
        expect(await money()).toEqual(before);
        const [memory] = await repositoryQueries(db)
          .select({ proposals: browserOrderLocator.lineLinkProposals })
          .from(browserOrderLocator)
          .where(eq(browserOrderLocator.orderKey, "order:SYN-7101"));
        expect(memory?.proposals).toEqual([
          expect.objectContaining({
            expenseId: lines.get("Synthetic loose item"),
            productUrl: `https://${SHOP_HOST}/products/loose-item`,
            sku: "LOOSE-1",
          }),
        ]);
      });
    });
  });

  describe("round 2 containment", () => {
    it("catches a numberless hold when the receipt returns numbered at its canonical URL", async () => {
      const t = await setup();
      const { db, first: a } = t;
      const pageUrl = `https://${SHOP_HOST}/orders/view?id=5551777`;
      const canonicalUrl = `https://${SHOP_HOST}/orders/receipt-5551777`;
      await updateMemberSettings(db, a.key, { aiReceiptAutoSettle: false });
      // The page names no order number: the read has none either.
      printedReceipts.set(canonicalUrl, { orderId: "", total: "17.00" });
      const numberless = await a.post(t.endpoint.clip, "/api/capture/clip", {
        destination: "order",
        pageUrl,
        canonicalUrl,
        title: "Your order",
        compactText: "Your order Synthetic gadget Total $17.00",
      });
      expect(numberless.status).toBe(200);
      expect(numberless.body).toMatchObject({ stage: "needs_review" });
      const [held] = await repositoryQueries(db)
        .select({ extraction: sourceOrderObservation.extraction })
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.ledgerPartyId, a.party.id));
      const canonicalAlias = (await replayAliases([canonicalUrl], []))[0]!;
      expect(held?.extraction).toMatchObject({
        browserReviewHold: {
          aliases: expect.arrayContaining([canonicalAlias]),
        },
      });

      // Every gate would pass now, and the receipt prints its number at the
      // canonical URL: the durable alias still finds the hold.
      await updateMemberSettings(db, a.key, { aiReceiptAutoSettle: true });
      await a.charge(17, "2026-02-01", "Synthetic shop");
      printedReceipts.set(canonicalUrl, {
        orderId: "SYN-1777",
        total: "17.00",
      });
      const numbered = await a.post(t.endpoint.clip, "/api/capture/clip", {
        destination: "order",
        pageUrl: canonicalUrl,
        orderId: "SYN-1777",
        title: "Order SYN-1777",
        compactText: "Order SYN-1777 Synthetic gadget Total $17.00",
      });
      expect(numbered.body).toMatchObject({
        stage: "needs_review",
        entity: null,
        reviewReasons: ["existing_browser_hold"],
      });
      expect(await purchasesFor(db, ["SYN-1777"])).toEqual([]);
      // Another member's identical aliases never match this member's hold.
      expect(
        await findUnreleasedHold(db, t.second.key, {
          vendorIds: [t.shop.id],
          externalKey: null,
          orderId: null,
          aliases: [canonicalAlias],
        }),
      ).toBeNull();
    });

    it("parks a task on the browser's failed held_for_review report", async () => {
      const t = await setup();
      const { db, first: a } = t;
      const claimFor = async (orderId: string) => {
        const target = await a.ownPurchase(orderId);
        const claimed = await withTransactionDatabase(db, (tx) =>
          claimNextTask(
            tx,
            a.key,
            a.grant.grantId,
            [
              {
                kind: "order_detail",
                targetEntityId: target.id,
                targetKey: target.id,
                targetShortcode: target.shortcode,
                url: `https://${SHOP_HOST}/orders/${orderId}`,
                expectedHost: SHOP_HOST,
                expectedOrderId: orderId,
                vendorAccountId: parseEntityId("vendorAccount", a.account.id),
                pauseScopeKey: `account:${a.account.id}`,
              },
            ],
            50,
          ),
        );
        if (claimed.kind !== "claimed") throw new Error("expected a claim");
        return claimed.row.id;
      };
      const report = (taskId: string, body: Record<string, unknown>) =>
        a.post(
          t.endpoint.taskReport,
          `/api/capture/tasks/${taskId}/report`,
          body,
          { taskId },
        );
      const statusOf = async (taskId: string) => {
        const [row] = await repositoryQueries(db)
          .select({
            status: browserCaptureCoordination.status,
            reason: browserCaptureCoordination.reason,
          })
          .from(browserCaptureCoordination)
          .where(eq(browserCaptureCoordination.id, taskId));
        return row;
      };

      // The extension's actual payload for a page held for review.
      const failed = await claimFor("SYN-1801");
      expect(
        (await report(failed, { outcome: "failed", reason: "held_for_review" }))
          .body,
      ).toEqual({
        accepted: true,
        stillEligible: false,
        status: "cooldown",
        heldForReview: true,
      });
      expect(await statusOf(failed)).toEqual({
        status: "cooldown",
        reason: "held_for_review",
      });

      // Defense in depth: a `completed` report carrying the hold reason
      // parks the task too, never completing it.
      const completed = await claimFor("SYN-1802");
      expect(
        (
          await report(completed, {
            outcome: "completed",
            reason: "held_for_review",
          })
        ).body,
      ).toMatchObject({ heldForReview: true, status: "cooldown" });
      expect(await statusOf(completed)).toEqual({
        status: "cooldown",
        reason: "held_for_review",
      });

      // An ordinary failure is still just a failure.
      const network = await claimFor("SYN-1803");
      expect(
        (await report(network, { outcome: "failed", reason: "network" })).body,
      ).toMatchObject({ heldForReview: false, status: "cooldown" });
      expect(await statusOf(network)).toMatchObject({ reason: "network" });
    });

    it("ignores and strips stored unsafe approvals, and never approves one", async () => {
      const t = await setup();
      const { db, first: a } = t;
      await updateMemberSettings(db, a.key, { approvedDomains: [SHOP_HOST] });
      // Entries stored before the rule tightened, written past validation.
      await repositoryQueries(db)
        .update(memberBrowserCompanionSettings)
        .set({
          approvedDomains: [
            "cloudfront.net",
            "myshopify.com",
            "com",
            SHOP_HOST,
          ],
        })
        .where(eq(memberBrowserCompanionSettings.userId, a.key.userId));
      expect((await readMemberSettings(db, a.key)).approvedDomains).toEqual([
        SHOP_HOST,
      ]);
      await updateMemberSettings(db, a.key, { passiveOrderCapture: true });
      const [stored] = await repositoryQueries(db)
        .select({
          approvedDomains: memberBrowserCompanionSettings.approvedDomains,
        })
        .from(memberBrowserCompanionSettings)
        .where(eq(memberBrowserCompanionSettings.userId, a.key.userId));
      expect(stored?.approvedDomains).toEqual([SHOP_HOST]);
      expect(await approveBrowserDomain(db, a.key, "cloudfront.net")).toBe(
        false,
      );
    });

    it("refuses a remembered store without its exact scope, or with a widened one", async () => {
      const t = await setup();
      const { db, first: a } = t;
      const clip = (extra: Record<string, unknown>) =>
        a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "product",
          pageUrl: `https://www.${SHOP_HOST}/products/widget`,
          title: "Synthetic widget",
          approveDomain: true,
          ...extra,
        });
      expect((await clip({})).status).toBe(422);
      expect(
        (await clip({ approveDomainScope: `www.${SHOP_HOST}` })).status,
      ).toBe(422);
      expect((await readMemberSettings(db, a.key)).approvedDomains).toEqual([]);
    });

    it("keeps automatic backfill proposal-only and skips bare unlinked lines", async () => {
      const t = await setup();
      const { db, first: a } = t;
      await updateMemberSettings(db, a.key, {
        approvedDomains: [SHOP_HOST],
        quietOrderListBackfill: true,
      });
      const gadget = await insert(db, "product", { name: "Synthetic gadget" });
      const order = await a.ownPurchase("SYN-7201");
      const lines = new Map<string, string>();
      for (const [name, cost, productId] of [
        ["Synthetic gadget", 1200n, gadget.id],
        ["Synthetic sku item", 400n, null],
        ["Synthetic bare item", 300n, null],
      ] as const) {
        const row = await createPurchaseEventRecord(db, "expense", {
          lineKind: "principal",
          name,
          cost,
          date: "2026-04-01",
          costType: "materials",
          purchaseId: order.id,
          ...(productId ? { productId } : {}),
        });
        lines.set(name, (row as { id: string }).id);
      }
      const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
        destination: "order",
        intent: "enrich",
        trigger: "backfill",
        orderId: "SYN-7201",
        pageUrl: `https://${SHOP_HOST}/account/orders/5550007201`,
        title: "Order SYN-7201",
        lineEvidence: [
          { title: "Synthetic gadget", amount: 12 },
          { title: "Synthetic sku item", amount: 4, sku: "SKU-7201" },
          {
            title: "Synthetic bare item",
            amount: 3,
            productUrl: "https://elsewhere-shop.test/products/bare",
          },
        ],
      });
      expect(out.status).toBe(200);
      expect((out.body as BrowserClipOut).enrichment).toMatchObject({
        matchedLineCount: 2,
        ambiguousLineCount: 0,
        unmatchedLineCount: 1,
        linkedProductsCount: 0,
      });
      const [memory] = await repositoryQueries(db)
        .select({ proposals: browserOrderLocator.lineLinkProposals })
        .from(browserOrderLocator)
        .where(eq(browserOrderLocator.orderKey, "order:SYN-7201"));
      expect(memory?.proposals).toEqual([
        expect.objectContaining({
          expenseId: lines.get("Synthetic sku item"),
          productUrl: null,
          sku: "SKU-7201",
        }),
      ]);
    });

    it("manual Enrich order links existing Products, creates net-new ones, skips ambiguous duplicates and is idempotent", async () => {
      const t = await setup();
      const { db, first: a } = t;
      const existing = await insert(db, "product", {
        name: "Synthetic matched widget",
      });
      await insert(db, "product", { name: "Synthetic ambiguous kettle" });
      await insert(db, "product", { name: "Synthetic ambiguous kettle" });
      const order = await a.ownPurchase("SYN-7202");
      const lines = new Map<string, string>();
      for (const [name, cost] of [
        ["Synthetic matched widget", 1500n],
        ["Synthetic fresh carafe", 2500n],
        ["Synthetic ambiguous kettle", 900n],
      ] as const) {
        const row = await createPurchaseEventRecord(db, "expense", {
          lineKind: "principal",
          name,
          cost,
          date: "2026-04-02",
          costType: "materials",
          purchaseId: order.id,
        });
        lines.set(name, (row as { id: string }).id);
      }
      await createPurchaseEventRecord(db, "expense", {
        lineKind: "unclassified",
        name: "Synthetic unclassified fee",
        cost: 500n,
        date: "2026-04-02",
        costType: "materials",
        purchaseId: order.id,
      });
      const payload = {
        destination: "order",
        intent: "enrich",
        trigger: "manual",
        orderId: "SYN-7202",
        pageUrl: `https://${SHOP_HOST}/account/orders/5550007202`,
        title: "Order SYN-7202",
        lineEvidence: [
          { title: "Synthetic matched widget", amount: 15 },
          { title: "Synthetic fresh carafe", amount: 25 },
          { title: "Synthetic ambiguous kettle", amount: 9 },
          { title: "Synthetic unclassified fee", amount: 5 },
        ],
      };
      const firstRun = await a.post(
        t.endpoint.clip,
        "/api/capture/clip",
        payload,
      );
      expect(firstRun.status).toBe(200);
      expect((firstRun.body as BrowserClipOut).enrichment).toMatchObject({
        matchedLineCount: 2,
        ambiguousLineCount: 1,
        unmatchedLineCount: 1,
        linkedProductsCount: 2,
      });
      const updated = await repositoryQueries(db)
        .select({
          id: expense.id,
          name: expense.name,
          cost: expense.cost,
          productId: expense.productId,
        })
        .from(expense)
        .where(eq(expense.purchaseId, order.id as never));
      const byName = new Map(updated.map((row) => [row.name, row]));
      expect(byName.get("Synthetic matched widget")?.productId).toBe(
        existing.id,
      );
      expect(byName.get("Synthetic matched widget")?.cost).toBe(1500n);
      const createdProductId = byName.get("Synthetic fresh carafe")?.productId;
      expect(createdProductId).toBeTruthy();
      expect(byName.get("Synthetic fresh carafe")?.cost).toBe(2500n);
      // Ambiguous name never created a third duplicate Product.
      expect(byName.get("Synthetic ambiguous kettle")?.productId).toBeNull();

      // Re-running manual Enrich is idempotent and does not re-link or duplicate.
      const secondRun = await a.post(
        t.endpoint.clip,
        "/api/capture/clip",
        payload,
      );
      expect(secondRun.status).toBe(200);
      expect((secondRun.body as BrowserClipOut).enrichment).toMatchObject({
        matchedLineCount: 2,
        ambiguousLineCount: 1,
        linkedProductsCount: 0,
      });
    });

    it("resolves retailer root websites over private-label sub-paths and breaks root ties via the member's sole VendorAccount", async () => {
      const { db, first: a, second: b } = await setup();

      // 1. Root homepage Vendor beats private-label brand Vendors with sub-path URLs.
      const retailer = await insert(db, "vendor", {
        name: "Synthetic Department Store",
        website: "https://www.deptstore.example.test/",
      });
      await insert(db, "vendor", {
        name: "Synthetic House Label",
        website: "https://www.deptstore.example.test/stores/house-label",
      });
      await insert(db, "vendor", {
        name: "Synthetic Pantry Label",
        website: "https://www.deptstore.example.test/b/pantry-label?ref=nav",
      });
      const rootWin = await resolveStoreVendor(
        db,
        a.key,
        "www.deptstore.example.test",
      );
      expect(rootWin).toMatchObject({
        kind: "resolved",
        vendor: { vendorId: retailer.id },
      });

      // 2. When two primary root Vendors tie, 0 accounts -> ambiguous, 1 account -> resolved (for that member only), 2 accounts -> ambiguous.
      const hardware = await insert(db, "vendor", {
        name: "Synthetic Hardware",
        website: "https://www.hardware.example.test/",
      });
      const toolBrand = await insert(db, "vendor", {
        name: "Synthetic Tool Line",
        website: "https://www.hardware.example.test",
      });
      expect(
        (await resolveStoreVendor(db, a.key, "www.hardware.example.test")).kind,
      ).toBe("ambiguous");

      await insert(db, "vendorAccount", {
        vendorId: hardware.id,
        ledgerPartyId: a.party.id,
      });
      const accountWin = await resolveStoreVendor(
        db,
        a.key,
        "www.hardware.example.test",
      );
      expect(accountWin).toMatchObject({
        kind: "resolved",
        vendor: { vendorId: hardware.id },
      });
      // Another member without an account still sees ambiguous (no cross-member leak).
      expect(
        (await resolveStoreVendor(db, b.key, "www.hardware.example.test")).kind,
      ).toBe("ambiguous");

      await insert(db, "vendorAccount", {
        vendorId: toolBrand.id,
        ledgerPartyId: a.party.id,
      });
      expect(
        (await resolveStoreVendor(db, a.key, "www.hardware.example.test")).kind,
      ).toBe("ambiguous");

      // 3. Sub-path-only ties (e.g. two marketplace sellers with no root Vendor)
      // never disambiguate via a VendorAccount.
      const sellerA = await insert(db, "vendor", {
        name: "Synthetic Seller A",
        website: "https://www.bazaar.example.test/shop/seller-a",
      });
      await insert(db, "vendor", {
        name: "Synthetic Seller B",
        website: "https://www.bazaar.example.test/shop/seller-b",
      });
      await insert(db, "vendorAccount", {
        vendorId: sellerA.id,
        ledgerPartyId: a.party.id,
      });
      expect(
        (await resolveStoreVendor(db, a.key, "www.bazaar.example.test")).kind,
      ).toBe("ambiguous");
    });
  });
});
