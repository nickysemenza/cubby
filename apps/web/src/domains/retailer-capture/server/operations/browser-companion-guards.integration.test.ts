import {
  type BrowserClipOut,
  type BrowserContextOut,
  type BrowserEvidenceDocument,
  type BrowserMediaUploadInput,
  type BrowserMediaUploadOut,
} from "@cubby/schemas/browser-companion";
import { financialTransactionCreateInput } from "@cubby/schemas/financial-transaction";
import {
  parseEntityId,
  parseShortcodeFor,
  type FinancialTransactionId,
  type PurchaseId,
  type UserId,
} from "@cubby/schemas/identifiers";
import { browserHoldReasons } from "@cubby/schemas/purchase-import";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createFinancialTransactions } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  createUploadedImageRecord,
  recipeHasImages,
} from "~/domains/image/server/repo/image";
import { importRecipeImageFromUrl } from "~/domains/image/server/repo/image-import";
import { attachFileToEntity } from "~/domains/image/server/repo/image-storage";
import { resolveIngredientLinesBatch } from "~/domains/ingredient/server/service/ingredient-resolver.service";
import { readRecordTrace } from "~/domains/observability/server/repo/record-trace";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { convergeFinancialEvidence } from "~/domains/purchase-money/server/repo/financial-convergence";
import {
  BROWSER_REVIEW_HOLD,
  reconcilePurchaseOrder,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { fencedRecipeImagePort } from "~/domains/recipe/server/operations/recipe-import.server";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { wasm } from "~/lib/wasm";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import {
  browserMediaReservation,
  browserOrderLocator,
  browserProductEvidence,
} from "~/server/db/browser-companion-schema";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  dataExceptionRecord,
  entityAttachment,
  entityExternalId,
  externalSource,
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  qualitySnapshot,
  shipment,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { image } from "~/server/generated/entity-table-definitions.gen";
import { ingredient } from "~/server/generated/identity-storage-tables.gen";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { buildEntityReport } from "~/server/generic/entity-report/repo";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { verifyR2Grant } from "~/server/http/r2-grants";
import {
  deleteThroughKernel,
  updateThroughKernel,
} from "~/server/testing/entity-kernel";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { orderFromJsonLd } from "../policy/ai-receipt-extraction";
import {
  fenceGrant,
  GrantFenceError,
  resolveBrowserInstance,
  revokeMemberGrant,
  withGrantFence,
  type CaptureMember,
} from "../repo/grants";
import { findUnreleasedHold, releaseHeldReceipt } from "../repo/held-receipts";
import { readMemberPurchase } from "../repo/order-memory";
import { printedCounts } from "../repo/printed-counts";
import {
  productsByEvidence,
  recordProductEvidence,
} from "../repo/product-evidence";
import { readPurchaseStates } from "../repo/purchase-state";
import { readUndoableWrites } from "../repo/repair-writes";
import { resolveStoreVendor } from "../repo/store-resolver";
import {
  BROWSER_INSTANCE_HEADER,
  createCaptureHandlers,
  PINNED_CHROME_EXTENSION_ORIGIN,
} from "./capture-endpoint";
import { captureDepsForDatabase, captureForDatabase } from "./capture-routes";
import { replayAliases } from "./clip-handler";
import { ledgerCorroborates } from "./clip-vendor";
import { matchProduct } from "./context-lookup";
import { itemizePurchaseFixture } from "./itemize-purchase.fixtures";
import { addRecipeCover } from "./recipe-cover";
import { undoRepairWrite } from "./save-order-page";

const ORIGIN = "https://cubby.example.test";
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
function memoryBucket(beforeGet?: () => Promise<void>) {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  setCfEnv(
    fromPartial<Env>({
      BETTER_AUTH_SECRET: "synthetic-signing-secret-for-browser-guards",
      MEDIA_BUCKET: {
        get: async (key: string) => {
          await beforeGet?.();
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
      captureDepsForDatabase(
        db,
        { extractOrder: printedReceiptReader },
        {
          authenticateSession: async (req) => {
            const m = /^session=(.+)$/u.exec(req.headers.get("cookie") ?? "");
            return m?.[1] ? { userId: m[1] as UserId } : null;
          },
        },
      ),
    );

    /** One member with a login, a shop account, a card and a browser instance. */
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
      const installationId = crypto.randomUUID();
      const resolved = await resolveBrowserInstance(
        db,
        userId,
        installationId,
        { autoRegister: true, deviceLabel: `${name} laptop` },
      );
      if (resolved.kind !== "active")
        throw new Error("Could not register browser instance");
      const grant = resolved.grant;
      const headers = {
        cookie: `session=${userId}`,
        [BROWSER_INSTANCE_HEADER]: installationId,
        origin: PINNED_CHROME_EXTENSION_ORIGIN,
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

  it("requires current member-visible posting proof before reporting a settled order", async () => {
    const { db, first, second, endpoint } = await setup();
    const order = await first.ownPurchase("SYN-9410");
    await createPurchaseEventRecord(db, "expense", {
      lineKind: "principal",
      name: "Synthetic booked item",
      cost: 3100n,
      date: "2026-03-10",
      costType: "materials",
      purchaseId: order.id,
    });
    const stage = async () => {
      const response = await first.post(
        endpoint.context,
        "/api/capture/context",
        {
          url: `https://${SHOP_HOST}/account/orders`,
          orderId: "SYN-9410",
        },
      );
      expect(response.status).toBe(200);
      const purchase = (response.body as BrowserContextOut).purchase;
      expect(purchase?.shortcode).toBe(order.shortcode);
      return purchase?.stage;
    };
    const post = async (buyer: typeof first, amount: number) => {
      const charge = await buyer.charge(amount, "2026-03-10", "Synthetic shop");
      await repositoryQueries(db)
        .insert(financialTransactionAllocation)
        .values({
          transactionId: charge.id,
          purchaseId: order.id as never,
          amountMinor: moneyToMinor(amount),
        });
      return charge;
    };
    const own = await post(first, 31);
    await publishQualityFixtures(db, "purchase");
    expect(await stage()).toBe("settled");
    // Leave the published checks unchanged while the live payments change.
    await repositoryQueries(db)
      .update(financialTransactionAllocation)
      .set({ deletedAt: new Date() })
      .where(eq(financialTransactionAllocation.transactionId, own.id));
    expect(await stage()).toBe("itemized");
    await post(first, 12);
    expect(await stage()).toBe("itemized");
    // A matching projected total is still pending until every part posts.
    const pending = await seedBankTransaction(db, {
      accountId: first.card.id,
      kind: "purchase",
      status: "pending",
      amount: 1900n,
      transactionDate: "2026-03-10",
      merchant: "Synthetic shop",
    });
    await repositoryQueries(db)
      .insert(financialTransactionAllocation)
      .values({
        transactionId: pending.id,
        purchaseId: order.id as never,
        amountMinor: 1900n,
      });
    expect(await stage()).toBe("itemized");
    await repositoryQueries(db)
      .update(financialTransactionAllocation)
      .set({ deletedAt: new Date() })
      .where(eq(financialTransactionAllocation.transactionId, pending.id));
    await post(second, 19);
    expect(await stage()).toBe("itemized");
    expect(await readMemberPurchase(db, second.key, order.id)).toBeNull();
  });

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
  const extractedOverrides = new Map<string, BrowserExtractedOrder>();

  const mockOrder = (
    orderId: string,
    lines: BrowserExtractedOrder["lines"],
  ): BrowserExtractedOrder => ({
    orderId,
    orderedAt: "2026-04-02",
    merchantName: "Synthetic shop",
    currency: "USD",
    subtotal: lines.reduce((sum, line) => sum + (line.amount ?? 0), 0),
    total: lines.reduce((sum, line) => sum + (line.amount ?? 0), 0),
    lines,
    charges: [],
    payments: [],
    refunds: [],
    tenderNotes: [],
    tender: "not_printed",
    confidence: "high",
    warnings: [],
  });

  async function printedReceiptReader(bundle: { pageUrl: string }) {
    const override = extractedOverrides.get(bundle.pageUrl);
    if (override) return override;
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

    // SYN-1102 arrives before its bank charge (held as uncorroborated);
    // the others have matching charges so only their gate holds stand between
    // them and the ledger.
    const uncorroborated = await clipOrder(t.endpoint, a, {
      orderId: "SYN-1102",
      total: "11.00",
    });
    const charges = {
      "SYN-1102": await a.charge(11, "2026-02-01", "Synthetic shop"),
      "SYN-1103": await a.charge(12, "2026-02-01", "Synthetic shop"),
      "SYN-1104": await a.charge(13, "2026-02-01", "Synthetic shop"),
      "SYN-1105": await a.charge(14, "2026-02-01", "Synthetic shop"),
    };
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
    expect(uncorroborated.reviewReasons).toEqual(["uncorroborated"]);
    expect(tender.reviewReasons).toEqual(["ambiguous_tender"]);
    expect(unpriced.reviewReasons).toContain("unpriced_line");
    expect(foreign.reviewReasons).toContain("foreign_currency");
    for (const out of [uncorroborated, tender, unpriced, foreign])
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
    const attach = (who: Member, productShortcode: string, key: string) =>
      who.post(t.endpoint.clip, "/api/capture/clip", {
        destination: "product",
        pageUrl: `https://${SHOP_HOST}/products/widget`,
        title: "Synthetic widget",
        jsonLd: [
          {
            "@type": "Product",
            name: "Synthetic widget",
            sku: "SYN-W1",
          },
        ],
        targetProductId: productShortcode,
        stagedMediaKeys: [key],
      });

    const prod = await insert(db, "product", { name: "Synthetic widget" });
    const key = await upload(a, ONE_PIXEL_PNG.length);
    expect(
      await repositoryQueries(db)
        .select({ grantId: browserMediaReservation.grantId })
        .from(browserMediaReservation),
    ).toEqual([{ grantId: a.grant.grantId }]);

    // Another member never attaches this member's staged file.
    expect(await attach(b, prod.shortcode, key)).toMatchObject({
      status: 404,
      body: { error: "not_found" },
    });
    // A declared size the bytes do not match is refused.
    const lying = await upload(a, ONE_PIXEL_PNG.length + 5);
    const lyingKey = await stagedKey(lying);
    const refused = await attach(a, prod.shortcode, lying);
    expect(refused).toMatchObject({
      status: 422,
      body: { error: "invalid_payload" },
    });
    expect(refused.headers.get("access-control-allow-origin")).toBe(
      PINNED_CHROME_EXTENSION_ORIGIN,
    );
    // Unconsumed staged uploads belonging to this grant are released after the
    // clip finishes, while another member's earlier failed clip never touched `key`.
    expect(
      await repositoryQueries(db)
        .select({ shortcode: image.shortcode })
        .from(image)
        .where(eq(image.shortcode, lying)),
    ).toEqual([]);
    expect(objects.has(lyingKey)).toBe(false);
    expect(
      await repositoryQueries(db)
        .select({ grantId: browserMediaReservation.grantId })
        .from(browserMediaReservation),
    ).toEqual([{ grantId: a.grant.grantId }]);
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
    expect(await attach(a, prod.shortcode, key)).toMatchObject({
      status: 200,
      body: { attachedMedia: [expect.any(String)] },
    });
    expect([404, 409]).toContain((await attach(a, prod.shortcode, key)).status);
    expect(
      await repositoryQueries(db)
        .select({ id: entityAttachment.id })
        .from(entityAttachment)
        .where(eq(entityAttachment.entityId, prod.id)),
    ).toHaveLength(1);
  });

  it("scopes Purchase history and context to the purchasing member", async () => {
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
    });
    expect(
      await matchProduct(db, b.key, {
        url: `https://${SHOP_HOST}/p/gadget`,
        title: "Synthetic shared gadget",
      }),
    ).toMatchObject({ purchaseCount: 1, lastPurchasedAt: "2026-04-01" });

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
    // Popups older than 2026-12-22 read these lists without checking.
    const page = await b.post(t.endpoint.context, "/api/capture/context", {
      url: `https://${SHOP_HOST}/p/gadget`,
      title: "Synthetic shared gadget",
    });
    expect(page.body).toMatchObject({
      product: {
        purchaseCount: 1,
        lastPrice: null,
        stockLocations: [],
        maintenanceHistory: [],
        projectTools: [],
      },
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

  it("answers a page lookup only for a live browser of the account that asked", async () => {
    const { db, endpoint, first, second } = await setup();
    const lookup = (as: typeof first, more: object = {}) =>
      as.post(endpoint.context, "/api/capture/context", {
        url: `https://${SHOP_HOST}/lamp`,
        title: "Synthetic lamp",
        match: "exact",
        ...more,
      });
    expect((await lookup(first)).status).toBe(200);
    expect(
      await revokeMemberGrant(db, first.key.userId, first.grant.grantId),
    ).toBe(true);
    // The popup asks before it knows, so the refusal comes before the page
    // is even parsed.
    for (const more of [{}, { url: 1 }])
      expect(await lookup(first, more)).toMatchObject({
        status: 401,
        body: { error: "grant_revoked" },
      });
    expect((await lookup(second)).status).toBe(200);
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

  describe("a page of an order Cubby already has, with no paid amount", () => {
    const item = (title: string, amount: number) => ({
      title,
      quantity: 1,
      unit: null,
      unitPrice: null,
      amount,
      sku: null,
      sourceBlockIds: [],
      productLinkId: null,
      imageId: null,
    });
    const page = (orderId: string, patch: Partial<BrowserExtractedOrder>) => ({
      ...mockOrder(orderId, [item(`Synthetic gadget ${orderId}`, 23)]),
      orderedAt: "2026-02-01",
      charges: [
        { kind: "shipping" as const, label: "Synthetic delivery", amount: 0 },
      ],
      ...patch,
    });

    /** Saves the order with its card, then its page again as `patch` reads. */
    async function saveAgain(
      orderId: string,
      patch: Partial<BrowserExtractedOrder> = {},
      change?: (
        t: Awaited<ReturnType<typeof setup>>,
        ids: { purchaseId: PurchaseId; chargeId: FinancialTransactionId },
      ) => Promise<unknown>,
    ) {
      const t = await setup();
      const { db, first: a } = t;
      const charge = await a.charge(23, "2026-02-01", "Synthetic shop");
      const order = { orderId, total: "23.00" };
      expect(await clipOrder(t.endpoint, a, order)).toMatchObject({
        reviewReasons: [],
      });
      const [saved] = await repositoryQueries(db)
        .select()
        .from(purchase)
        .where(eq(purchase.orderId, orderId));
      await change?.(t, { purchaseId: saved!.id, chargeId: charge.id });
      const recorded = async () => ({
        purchases: await repositoryQueries(db).select().from(purchase),
        expenses: await repositoryQueries(db)
          .select()
          .from(expense)
          .orderBy(expense.id),
        allocations: await repositoryQueries(db)
          .select()
          .from(financialTransactionAllocation),
        observations: await repositoryQueries(db)
          .select()
          .from(sourceOrderObservation)
          .orderBy(sourceOrderObservation.id),
      });
      const before = await recorded();
      const pageUrl = `https://${SHOP_HOST}/orders/${orderId}`;
      extractedOverrides.set(pageUrl, page(orderId, patch));
      const out = await clipOrder(t.endpoint, a, order);
      extractedOverrides.delete(pageUrl);
      return { out, saved: saved!, before, after: await recorded() };
    }

    it.each([
      ["no card", []],
      [
        "a card without its amount",
        [
          {
            tender: "card" as const,
            label: "Synthetic card",
            amount: null,
            cardLastFour: "0000",
          },
        ],
      ],
    ])("answers with the purchase when it prints %s", async (_, payments) => {
      const { out, saved, before, after } = await saveAgain("SYN-1301", {
        payments,
      });
      expect(out).toMatchObject({
        deduped: true,
        entity: { kind: "purchase", shortcode: saved.shortcode },
        reviewReasons: [],
      });
      expect(out.stage).not.toBe("needs_review");
      expect(after).toEqual(before);
    });

    it.each<[string, ...Parameters<typeof saveAgain>]>([
      [
        "another total",
        "SYN-1302",
        {
          total: 24,
          charges: [{ kind: "tax", label: "Synthetic tax", amount: 1 }],
        },
        ({ first }) => first.charge(24, "2026-02-01", "Synthetic shop"),
      ],
      [
        "another item",
        "SYN-1303",
        { lines: [item("Synthetic other thing", 23)] },
      ],
      [
        "another item price",
        "SYN-1304",
        {
          subtotal: 22,
          lines: [item("Synthetic gadget SYN-1304", 22)],
          charges: [{ kind: "tax", label: "Synthetic tax", amount: 1 }],
        },
      ],
      [
        "one more item",
        "SYN-1305",
        {
          lines: [
            item("Synthetic gadget SYN-1305", 23),
            item("Synthetic free sample", 0),
          ],
        },
      ],
      ["a gift card", "SYN-1306", { tenderNotes: ["Gift card applied"] }],
      ["a split payment", "SYN-1307", { tender: "split_or_stored_value" }],
      [
        "a charge that has not posted",
        "SYN-1308",
        {},
        ({ db }, { chargeId }) =>
          repositoryQueries(db)
            .update(financialTransaction)
            .set({ status: "pending", postedDate: null })
            .where(eq(financialTransaction.id, chargeId)),
      ],
      [
        "a charge of another amount",
        "SYN-1309",
        {},
        async ({ db, first }, { chargeId }) => {
          await repositoryQueries(db)
            .update(financialTransaction)
            .set({ amount: 2500n })
            .where(eq(financialTransaction.id, chargeId));
          await first.charge(23, "2026-02-01", "Synthetic shop");
        },
      ],
      [
        "a refund since",
        "SYN-1312",
        {},
        async ({ db, first }, { purchaseId }) => {
          const refund = await seedBankTransaction(db, {
            accountId: first.card.id,
            kind: "refund",
            status: "posted",
            amount: -500n,
            transactionDate: "2026-02-03",
            postedDate: "2026-02-03",
            merchant: "Synthetic shop",
          });
          await repositoryQueries(db)
            .insert(financialTransactionAllocation)
            .values({
              transactionId: refund.id,
              purchaseId,
              amountMinor: -500n,
            });
        },
      ],
      [
        "another card",
        "SYN-1313",
        {
          payments: [
            {
              tender: "card",
              label: "Synthetic card",
              amount: null,
              cardLastFour: "0000",
            },
          ],
        },
        ({ db, first }) =>
          repositoryQueries(db)
            .update(financialAccount)
            .set({
              cardNumbers: [
                {
                  last4: "1111",
                  kind: "primary",
                  note: null,
                  validFrom: null,
                  validTo: null,
                },
              ],
            })
            .where(eq(financialAccount.id, first.card.id)),
      ],
      [
        "no charge",
        "SYN-1310",
        {},
        ({ db }, { purchaseId }) =>
          repositoryQueries(db)
            .update(financialTransactionAllocation)
            .set({ deletedAt: new Date() })
            .where(eq(financialTransactionAllocation.purchaseId, purchaseId)),
      ],
      [
        "no itemized lines",
        "SYN-1311",
        {},
        ({ db }, { purchaseId }) =>
          repositoryQueries(db)
            .update(expense)
            .set({ lineKind: "unclassified" })
            .where(eq(expense.purchaseId, purchaseId)),
      ],
    ])("still holds it with %s", async (_, ...again) => {
      const { out } = await saveAgain(...again);
      expect(out).toMatchObject({
        stage: "needs_review",
        reviewReasons: ["ambiguous_tender"],
      });
      expect(out.deduped).not.toBe(true);
    });
  });

  describe("a receipt held while its order is complete in Cubby", () => {
    const card = (amount: number | null) => ({
      tender: "card" as const,
      label: "Synthetic card",
      amount,
      cardLastFour: null,
    });
    const doubt = { warnings: ["Synthetic doubt"] };
    type Hold = typeof sourceOrderObservation.$inferSelect;

    /** Saves the order, then its page again while the charge is pending, so
     * that the second reading is held. Then the charge posts. */
    async function holdComplete(
      orderId: string,
      patch: Partial<BrowserExtractedOrder> = {},
    ) {
      const t = await setup();
      const { db, first: a } = t;
      const q = repositoryQueries(db);
      const charge = await a.charge(23, "2026-02-01", "Synthetic shop");
      const order = { orderId, total: "23.00" };
      const pageUrl = `https://${SHOP_HOST}/orders/${orderId}`;
      const save = async (read: Partial<BrowserExtractedOrder> = patch) => {
        extractedOverrides.set(pageUrl, {
          ...mockOrder(orderId, [
            {
              title: `Synthetic gadget ${orderId}`,
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 23,
              sku: null,
              sourceBlockIds: [],
              productLinkId: null,
              imageId: null,
            },
          ]),
          orderedAt: "2026-02-01",
          ...read,
        });
        const out = await clipOrder(t.endpoint, a, order);
        extractedOverrides.delete(pageUrl);
        return out;
      };
      const settle = (status: "pending" | "posted") =>
        q
          .update(financialTransaction)
          .set({
            status,
            postedDate: status === "posted" ? "2026-02-02" : null,
          })
          .where(eq(financialTransaction.id, charge.id));
      expect(await clipOrder(t.endpoint, a, order)).toMatchObject({
        reviewReasons: [],
      });
      const [saved] = await q
        .select()
        .from(purchase)
        .where(eq(purchase.orderId, orderId));
      await settle("pending");
      const { reviewReasons } = await save();
      const holds = async () =>
        (await q.select().from(sourceOrderObservation)).filter(
          ({ extraction }) => extraction.browserReviewHold,
        );
      expect(await holds()).toMatchObject([{ purchaseId: null }]);
      await settle("posted");
      const look = async (body: object) =>
        (await a.post(t.endpoint.context, "/api/capture/context", body))
          .body as BrowserContextOut;
      return {
        db,
        saved: saved!,
        reviewReasons,
        holds,
        save,
        seen: () => look({ url: pageUrl, orderId }),
        listed: () =>
          look({
            url: `https://${SHOP_HOST}/orders`,
            visibleOrderIds: [orderId],
          }),
      };
    }

    it.each<[string, string, Partial<BrowserExtractedOrder>, string[]]>([
      ["no paid amount", "SYN-1321", {}, ["ambiguous_tender"]],
      [
        "a doubt",
        "SYN-1322",
        { ...doubt, payments: [card(23)], tender: "single_payment" },
        ["extraction_warnings"],
      ],
      ["both", "SYN-1323", doubt, ["ambiguous_tender", "extraction_warnings"]],
    ])(
      "answers with the purchase when held for %s, until the purchase changes",
      async (_, orderId, patch, reasons) => {
        const t = await holdComplete(orderId, patch);
        expect(t.reviewReasons).toEqual(reasons);
        const held = await t.holds();
        const answer = {
          deduped: true,
          entity: { kind: "purchase", shortcode: t.saved.shortcode },
          reviewReasons: [],
        };
        expect(await t.seen()).toMatchObject({
          orderStatus: expect.not.stringMatching("held"),
          purchase: { shortcode: t.saved.shortcode, hasHeldEvidence: false },
        });
        expect((await t.listed()).orderListDiff).toMatchObject({
          recordedCount: 1,
          heldCount: 0,
        });
        expect(await t.save()).toMatchObject(answer);
        // A page that leaves nothing open does not wait for that hold either.
        expect(
          await t.save({ payments: [card(23)], tender: "single_payment" }),
        ).toMatchObject(answer);
        expect(await t.holds()).toEqual(held);

        await repositoryQueries(t.db)
          .update(expense)
          .set({ name: "Synthetic other thing" })
          .where(eq(expense.purchaseId, t.saved.id));
        expect(await t.seen()).toMatchObject({ orderStatus: "held" });
        expect((await t.listed()).orderListDiff).toMatchObject({
          heldCount: 1,
        });
        expect(await t.save()).toMatchObject({
          stage: "needs_review",
          reviewReasons: ["existing_browser_hold"],
        });
      },
    );

    const detail = (reasons: string) => (hold: Hold) => ({
      ...hold.extraction,
      detail: `Held by the Browser Companion: ${reasons}.`,
      browserReviewHold: {
        ...hold.extraction.browserReviewHold,
        detail: `Held by the Browser Companion: ${reasons}.`,
      },
    });
    const candidate = (change: object) => (hold: Hold) => ({
      ...hold.extraction,
      candidate: { ...hold.extraction.candidate, ...change },
    });
    const line = { title: "Synthetic gadget", amount: 23, quantity: 1 };
    const paid = { tender: "card", description: "Synthetic card" };

    it.each<[string, (hold: Hold) => object]>([
      ["another reason", detail("ambiguous_tender, page_conflict_cue")],
      ["a refund", detail("ambiguous_tender, refund_present")],
      [
        "a refund it only records",
        candidate({
          storedValueRefunds: [
            { reference: "SYNREF1", amount: 5, creditedAt: "2026-02-03" },
          ],
        }),
      ],
      [
        "an undone itemization",
        (hold) => ({
          ...hold.extraction,
          browserReviewHold: {
            detail: "Held because its itemization was undone.",
          },
        }),
      ],
      ["another total", candidate({ printedGrandTotal: 24 })],
      ["no total", candidate({ printedGrandTotal: null })],
      [
        "another item",
        candidate({
          lines: [{ ...line, title: "Other thing", lineKind: "principal" }],
        }),
      ],
      [
        "another paid amount",
        candidate({ payments: [{ ...paid, amount: 20 }] }),
      ],
      [
        "a gift card",
        candidate({
          payments: [{ ...paid, tender: "stored_value", amount: 23 }],
        }),
      ],
    ])("stays held with %s", async (_, change) => {
      const t = await holdComplete("SYN-1324");
      const [hold] = await t.holds();
      await repositoryQueries(t.db)
        .update(sourceOrderObservation)
        .set({ extraction: change(hold!) as Hold["extraction"] })
        .where(eq(sourceOrderObservation.id, hold!.id));
      expect(await t.seen()).toMatchObject({ orderStatus: "held" });
      expect(await t.save()).toMatchObject({
        stage: "needs_review",
        reviewReasons: ["existing_browser_hold"],
      });
    });

    it("stays held while the purchase states another total", async () => {
      const t = await holdComplete("SYN-1326");
      await repositoryQueries(t.db)
        .update(purchase)
        .set({ statedTotal: 2400n })
        .where(eq(purchase.id, t.saved.id));
      expect(await t.seen()).toMatchObject({ orderStatus: "held" });
      expect(await t.save()).toMatchObject({
        reviewReasons: ["existing_browser_hold"],
      });
    });

    it("stays held while another copy of the order needs its member", async () => {
      const t = await holdComplete("SYN-1325");
      const [{ id: _, ...hold }] = (await t.holds()) as [Hold];
      await repositoryQueries(t.db)
        .insert(sourceOrderObservation)
        .values({
          ...hold,
          sourceExternalKey: "clip:synthetic-copy",
          checksum: "c".repeat(64),
          extraction: detail("refund_present")(
            hold as Hold,
          ) as Hold["extraction"],
        });
      expect(await t.seen()).toMatchObject({ orderStatus: "held" });
      expect(await t.save()).toMatchObject({
        reviewReasons: ["existing_browser_hold"],
      });
    });
  });

  it("keeps a re-clipped held receipt held until its member releases it", async () => {
    const t = await setup();
    const { db, actor, shop, first: a } = t;
    const order = { orderId: "SYN-1201", total: "21.00" };

    expect(await clipOrder(t.endpoint, a, order)).toMatchObject({
      stage: "needs_review",
      reviewReasons: expect.arrayContaining(["uncorroborated"]),
    });

    // Every gate passes now: a bank charge vouches.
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

  it("keeps an order one member holds from being clipped by another", async () => {
    const t = await setup();
    const order = { orderId: "SYN-1202", total: "21.00" };
    await clipOrder(t.endpoint, t.first, order);
    await t.second.charge(21, "2026-02-01", "Synthetic shop");
    const { body } = await t.second.post(t.endpoint.clip, "/api/capture/clip", {
      destination: "order",
      pageUrl: `https://${SHOP_HOST}/orders/${order.orderId}`,
      title: "Order",
      orderId: order.orderId,
      compactText: `Order ${order.orderId} Total $${order.total}`,
    });
    expect(JSON.stringify(body)).toContain("another member");
    expect(await purchasesFor(t.db, [order.orderId])).toEqual([]);
  });

  it("adds what a later reading finds to a hold's reasons", async () => {
    const t = await setup();
    const { db, first: a } = t;
    const order = { orderId: "SYN-1203", total: "21.00" };
    const detail = async () =>
      (await observationFor(db, order.orderId))!.extraction.browserReviewHold!
        .detail;
    await clipOrder(t.endpoint, a, order);
    expect(await detail()).toBe(
      "Held by the Browser Companion: uncorroborated.",
    );
    const known = `https://${SHOP_HOST}/orders/${order.orderId}`;
    const reclip = async (pageUrl: string, page: object) =>
      expect(
        (
          await a.post(t.endpoint.clip, "/api/capture/clip", {
            destination: "order",
            pageUrl,
            title: "Order",
            ...page,
          })
        ).body,
      ).toMatchObject({ reviewReasons: ["existing_browser_hold"] });

    // The model reads a refund at an address Cubby has not seen yet. A refund
    // also leaves unclear what paid.
    const opaque = `https://${SHOP_HOST}/view/opaque`;
    const read = await printedReceiptReader({ pageUrl: known });
    extractedOverrides.set(opaque, {
      ...read!,
      refunds: [
        {
          label: "Refund",
          amount: 5,
          toStoredValue: false,
          reference: null,
          creditedAt: null,
        },
      ],
    });
    await reclip(opaque, { compactText: "Synthetic receipt" });
    expect(await detail()).toBe(
      "Held by the Browser Companion: uncorroborated, ambiguous_tender, refund_present.",
    );

    // The page itself contradicts the receipt before any model reads it.
    const twoMethods = {
      ...jsonLdOrder(order),
      paymentMethod: [
        "https://schema.org/CreditCard",
        "https://schema.org/PayPal",
      ],
    };
    await reclip(known, { orderId: order.orderId, jsonLd: [twoMethods] });
    const all = await detail();
    expect(all).toMatch(
      /: uncorroborated, ambiguous_tender, refund_present, .*split_payment/u,
    );
    await reclip(known, { orderId: order.orderId });
    expect(await detail()).toBe(all);
    expect(await observationsFor(db, order.orderId)).toHaveLength(1);
  });

  it("adds a refund a known page prints, and no other conflict as one", async () => {
    const { db, endpoint, first: a } = await setup();
    const orderId = "SYN-1204";
    await clipOrder(endpoint, a, { orderId, total: "21.00" });
    for (const [compactText, reasons] of [
      ["Gift card", "page_conflict_cue"],
      ["Refund issued $5.00 to gift card", "page_conflict_cue, refund_present"],
    ]) {
      await a.post(endpoint.clip, "/api/capture/clip", {
        destination: "order",
        pageUrl: `https://${SHOP_HOST}/orders/${orderId}`,
        title: "Order",
        orderId,
        compactText,
      });
      expect(
        (await observationFor(db, orderId))!.extraction.browserReviewHold!
          .detail,
      ).toBe(`Held by the Browser Companion: uncorroborated, ${reasons}.`);
    }
  });

  it("never lets a held clip decide ownership for independent evidence of the order", async () => {
    const t = await setup();
    const { db, actor, shop, first: a, second: b } = t;
    const orderId = "SYN-1301";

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

  it("settles an eligible clip into an existing unowned empty Purchase and stays idempotent on replay", async () => {
    const t = await setup();
    const { db, shop, first: a } = t;
    const orderId = "SYN-1501";
    const charge = await a.charge(27, "2026-02-01", "Synthetic shop");

    // Shipping notice arrives before the receipt: an empty, unowned Purchase
    // with the order number at the same Vendor and its linked Shipment.
    const initialPurchase = await insert(db, "purchase", {
      vendorId: shop.id,
      orderId,
      vendorAccountId: null,
      purchaserOverrideId: null,
    });
    const tracking = {
      carrierId: null,
      carrierName: "Synthetic carrier",
      trackingNumber: "SYN-TRACK-1501",
    };
    const observedAt = "2026-02-02T12:00:00Z";
    await recordShipmentEvidence(
      db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/package",
          externalKey: orderId,
          capturedAt: observedAt,
          content: "Synthetic pickup",
        },
        purchaseId: initialPurchase.shortcode,
        shipments: [
          {
            ...tracking,
            shipmentId: null,
            sourceShipmentKey: orderId,
            distinctPackageEvidence: null,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                ...tracking,
                sourceEventKey: "scan",
                kind: "carrier_possession",
                timeBasis: "stated_event",
                time: { kind: "instant", value: observedAt },
                rawStatus: "Synthetic pickup",
                location: null,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [initialShipment] = await repositoryQueries(db)
      .select()
      .from(shipment)
      .where(eq(shipment.purchaseId, initialPurchase.id));
    if (!initialShipment) throw Error("Missing initial shipment");
    expect(initialPurchase.vendorAccountId).toBeNull();
    expect(initialPurchase.purchaserOverrideId).toBeNull();
    expect(initialShipment.purchaseId).toBe(initialPurchase.id);

    const readSettledState = async () => ({
      purchases: await repositoryQueries(db)
        .select({
          id: purchase.id,
          shortcode: purchase.shortcode,
          vendorId: purchase.vendorId,
          vendorAccountId: purchase.vendorAccountId,
          purchaserOverrideId: purchase.purchaserOverrideId,
          orderId: purchase.orderId,
          date: purchase.date,
          statedTotal: purchase.statedTotal,
        })
        .from(purchase)
        .where(and(eq(purchase.vendorId, shop.id), isNull(purchase.deletedAt))),
      expenses: await repositoryQueries(db)
        .select({
          id: expense.id,
          purchaseId: expense.purchaseId,
          name: expense.name,
          cost: expense.cost,
          lineKind: expense.lineKind,
          lineBasis: expense.lineBasis,
          date: expense.date,
        })
        .from(expense)
        .where(isNull(expense.deletedAt)),
      allocations: await repositoryQueries(db)
        .select({
          transactionId: financialTransactionAllocation.transactionId,
          purchaseId: financialTransactionAllocation.purchaseId,
          amountMinor: financialTransactionAllocation.amountMinor,
        })
        .from(financialTransactionAllocation)
        .where(isNull(financialTransactionAllocation.deletedAt)),
      observations: (await observationsFor(db, orderId)).map((row) => ({
        id: row.id,
        purchaseId: row.purchaseId,
        status: row.extraction.status,
        held: "browserReviewHold" in row.extraction,
      })),
      shipments: await repositoryQueries(db)
        .select({
          id: shipment.id,
          purchaseId: shipment.purchaseId,
          trackingNumber: shipment.trackingNumber,
        })
        .from(shipment)
        .where(isNull(shipment.deletedAt)),
    });

    const order = { orderId, total: "27.00" };
    const firstClip = await clipOrder(t.endpoint, a, order);
    expect(firstClip).toMatchObject({
      reviewReasons: [],
      entity: { kind: "purchase", shortcode: initialPurchase.shortcode },
    });
    expect(["itemized", "settled"]).toContain(firstClip.stage);

    const afterFirstClip = await readSettledState();
    expect(afterFirstClip).toEqual({
      purchases: [
        {
          id: initialPurchase.id,
          shortcode: initialPurchase.shortcode,
          vendorId: shop.id,
          vendorAccountId: a.account.id,
          purchaserOverrideId: null,
          orderId,
          date: "2026-02-01",
          statedTotal: 2700n,
        },
      ],
      expenses: [
        {
          id: expect.any(String),
          purchaseId: initialPurchase.id,
          name: `Synthetic gadget ${orderId}`,
          cost: 2700n,
          lineKind: "principal",
          lineBasis: "item_line",
          date: "2026-02-01",
        },
      ],
      allocations: [
        {
          transactionId: charge.id,
          purchaseId: initialPurchase.id,
          amountMinor: 2700n,
        },
      ],
      observations: [
        {
          id: expect.any(String),
          purchaseId: initialPurchase.id,
          status: "ready",
          held: false,
        },
      ],
      shipments: [
        {
          id: initialShipment.id,
          purchaseId: initialPurchase.id,
          trackingNumber: "SYN-TRACK-1501",
        },
      ],
    });

    // Identical replay settles cleanly against the same Purchase with no duplicate rows.
    const replayClip = await clipOrder(t.endpoint, a, order);
    expect(replayClip).toMatchObject({
      stage: firstClip.stage,
      reviewReasons: [],
      entity: { kind: "purchase", shortcode: initialPurchase.shortcode },
    });
    expect(await readSettledState()).toEqual(afterFirstClip);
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

  it("reserves images in one batch and keeps signed uploads in file order", async () => {
    const { db, first, endpoint } = await setup();
    memoryBucket();
    const stage = async (files: BrowserMediaUploadInput["files"]) => {
      const { uploads, queries } = await withDatabaseOperationMetrics(
        async (metrics) => {
          const response = await first.post(
            endpoint.mediaUpload,
            "/api/capture/media-upload",
            { files },
          );
          expect(response.status).toBe(200);
          return {
            uploads: (response.body as BrowserMediaUploadOut).uploads,
            queries: metrics.queryCount,
          };
        },
      );
      expect(uploads).toHaveLength(files.length);
      const reservation = browserMediaReservation;
      const rows = await repositoryQueries(db)
        .select({ file: image, reservation })
        .from(image)
        .innerJoin(reservation, eq(reservation.imageId, image.id))
        .where(
          inArray(
            image.shortcode,
            uploads.map((u) => u.stagedMediaKey),
          ),
        );
      expect(new Set(rows.map((row) => row.file.key)).size).toBe(files.length);
      for (const [index, upload] of uploads.entries()) {
        const { filename, contentType, byteLength } = files[index]!;
        const row = rows.find(
          (r) => r.file.shortcode === upload.stagedMediaKey,
        )!;
        expect(row.file).toMatchObject({
          filename,
          contentType,
          size: byteLength,
          status: "PENDING",
        });
        expect(row.reservation).toMatchObject({
          userId: first.key.userId,
          ledgerPartyId: first.key.ledgerPartyId,
          grantId: first.grant.grantId,
          contentType,
          byteLength,
          consumedAt: null,
        });
        expect(upload.contentType).toBe(contentType);
        const token = new URL(upload.uploadUrl).searchParams.get("token") ?? "";
        expect(await verifyR2Grant(token, "upload")).toMatchObject({
          ok: true,
          payload: { key: row.file.key, contentType },
        });
      }
      return queries;
    };
    const photos = [111, 222, 333, 444].map((byteLength) => ({
      filename: "item.jpg",
      contentType: "image/jpeg" as const,
      byteLength,
    }));
    const one = await stage(photos.slice(0, 1));
    expect(one).toBeGreaterThan(0);
    expect(await stage(photos)).toBe(one);
    await stage([
      { filename: "scan.png", contentType: "image/png", byteLength: 640 },
      { filename: "scan.webp", contentType: "image/webp", byteLength: 1280 },
      {
        filename: "receipt.pdf",
        contentType: "application/pdf",
        byteLength: 4096,
      },
      {
        filename: "receipt.pdf",
        contentType: "application/pdf",
        byteLength: 8192,
      },
    ]);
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
    const liveResolved = await resolveBrowserInstance(
      db,
      a.key.userId,
      crypto.randomUUID(),
      { autoRegister: true, deviceLabel: "Synthetic member desktop" },
    );
    if (liveResolved.kind !== "active")
      throw new Error("Could not register second browser instance");
    const live = liveResolved.grant;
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

    it("fetches a saved recipe's photo without the browser, and one delete removes both", async () => {
      const t = await setup();
      const { db, first: a } = t;
      memoryBucket();
      const asked: string[] = [];
      let meanwhile: (() => Promise<unknown>) | null = null;
      onTestFinished(() => void vi.unstubAllGlobals());
      vi.stubGlobal("fetch", async (url: URL | string) => {
        const { href, pathname } = new URL(url);
        asked.push(href);
        const other = meanwhile;
        meanwhile = null;
        await other?.();
        if (pathname === "/moved.png")
          return new Response(null, {
            status: 302,
            headers: { location: "https://192.168.1.20/soup.png" },
          });
        return pathname === "/soup.png"
          ? new Response(ONE_PIXEL_PNG, {
              headers: { "content-type": "image/png" },
            })
          : new Response(null, { status: 403 });
      });
      let soups = 0;
      const soup = async () => {
        const recipe = await insertWithShortcode(db, "recipe", {
          name: `Synthetic Soup ${(soups += 1)}`,
        });
        const add = (path: string) =>
          addRecipeCover(
            db,
            a.grant,
            { recipeShortcode: recipe.shortcode, coverUrls: [path] },
            "job",
          );
        return { ...recipe, id: parseEntityId("recipe", recipe.id), add };
      };
      const photo = "https://recipes.example.com/soup.png";

      const recipe = await soup();
      // No local address is ever asked, not even one a photo moved to.
      for (const url of [
        "https://photos.internal/soup.png",
        "https://127.0.0.1/soup.png",
        "https://recipes.example.com/moved.png",
        "https://recipes.example.com/forbidden.png",
      ])
        expect(await recipe.add(url)).toEqual({ outcome: "unfetched" });
      expect(new Set(asked.map((url) => new URL(url).hostname))).toEqual(
        new Set(["recipes.example.com"]),
      );
      expect(await recipeHasImages(db, recipe.id)).toBe(false);

      const added = await recipe.add(photo);
      expect(added).toMatchObject({ outcome: "saved" });
      expect(await recipeHasImages(db, recipe.id)).toBe(true);
      // A second photo is never stacked on the first.
      expect(await recipe.add(photo)).toEqual({ outcome: "present" });

      await deleteThroughKernel(db, ctx.actor, "recipe", [recipe.shortcode]);
      expect(
        await resolveLiveShortcode(db, added.imageId!, "image"),
      ).toBeNull();
      // A photo still on its way brings nothing back.
      expect(await recipe.add(photo)).toEqual({ outcome: "gone" });
      expect(await recipeHasImages(db, recipe.id)).toBe(false);

      // The popup and the job race: the slower one finds the photo there, or
      // the recipe gone, and never says the photo failed.
      const raced = await soup();
      meanwhile = () => raced.add(photo);
      expect(await raced.add(photo)).toEqual({ outcome: "present" });
      const dropped = await soup();
      meanwhile = () =>
        deleteThroughKernel(db, ctx.actor, "recipe", [dropped.shortcode]);
      expect(await dropped.add(photo)).toEqual({ outcome: "gone" });

      const other = await soup();
      await revokeMemberGrant(db, a.key.userId, a.grant.grantId);
      expect(await other.add(photo)).toEqual({ outcome: "unfetched" });
      expect(await recipeHasImages(db, other.id)).toBe(false);
    });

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
      // A new page answers at once and leaves the slow look to a second ask;
      // a page that names an order is never compared with similar Products.
      const page = { url: `https://${SHOP_HOST}/p/9`, title: "Synthetic item" };
      expect((await context({ ...page, match: "exact" })).body).toMatchObject({
        product: null,
        similar: "pending",
      });
      expect(
        (await context({ ...page, orderId: "777001", match: "exact" })).body,
      ).not.toHaveProperty("similar");
      expect((await context({ ...page, match: "similar" })).body).toMatchObject(
        { fuzzyProduct: null, similar: "checked" },
      );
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
      const again = await clip("passive");
      expect(again.body).toMatchObject({
        deduped: true,
        entity: { kind: "purchase", shortcode },
      });
      expect(await observations()).toHaveLength(before);
    });

    it.each(["manual", "passive"])(
      "holds a conflicting linked variant before saving a listing or cover (%s)",
      async (trigger) => {
        const t = await setup();
        const { db, first: a } = t;
        const objects = memoryBucket();
        const jar = await insert(db, "product", {
          name: "Synthetic blend half cup jar",
        });
        const order = await a.ownPurchase("SYN-7222");
        const title = "Synthetic blend half cup bag";
        await createPurchaseEventRecord(db, "expense", {
          lineKind: "principal",
          name: title,
          cost: 1200n,
          date: "2026-04-02",
          costType: "materials",
          purchaseId: order.id,
          productId: jar.id,
        });
        const staged = await stagedUpload(t, a, objects);
        const pageUrl = `https://${SHOP_HOST}/account/orders/5550007222`;
        const evidenceDoc: BrowserEvidenceDocument = {
          blocks: [
            {
              id: "b1",
              text: `${title} $12.00 BAG-1`,
              groupId: "g1",
              linkIds: ["L1"],
              imageIds: ["I1"],
            },
          ],
          links: [
            {
              id: "L1",
              href: `https://${SHOP_HOST}/products/blend`,
              text: title,
              groupId: "g1",
            },
          ],
          images: [
            {
              id: "I1",
              url: `https://${SHOP_HOST}/img/bag.png`,
              groupId: "g1",
              stagedMediaKey: staged,
            },
          ],
        };
        extractedOverrides.set(
          pageUrl,
          mockOrder("SYN-7222", [
            {
              title,
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 12,
              sku: "BAG-1",
              sourceBlockIds: ["b1"],
              productLinkId: "L1",
              imageId: "I1",
            },
          ]),
        );
        const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          intent: "enrich",
          trigger,
          orderId: "SYN-7222",
          pageUrl,
          title: "Order SYN-7222",
          evidenceDoc,
        });
        expect(out.status).toBe(200);
        expect((out.body as BrowserClipOut).enrichment).toMatchObject({
          matchedLineCount: 0,
          ambiguousLineCount: 1,
          enrichedProductsCount: 0,
          attachedCoversCount: 0,
          queuedEnrichmentCount: 0,
        });
        const q = repositoryQueries(db);
        expect(
          await q
            .select()
            .from(browserProductEvidence)
            .where(eq(browserProductEvidence.productId, jar.id as never)),
        ).toEqual([]);
        expect(
          await q
            .select({ productId: expense.productId, cost: expense.cost })
            .from(expense)
            .where(eq(expense.purchaseId, order.id as never)),
        ).toEqual([{ productId: jar.id, cost: 1200n }]);
        expect(
          await q
            .select()
            .from(entityAttachment)
            .where(
              eq(entityAttachment.entityId, parseEntityId("product", jar.id)),
            ),
        ).toHaveLength(0);
      },
    );

    it("rolls back a cover when the Expense changes while reading the staged upload", async () => {
      const t = await setup();
      const { db, first: a } = t;
      const name = "Synthetic blue bowl";
      const bowl = await insert(db, "product", { name });
      const order = await a.ownPurchase("SYN-7223");
      const q = repositoryQueries(db);
      await createPurchaseEventRecord(db, "expense", {
        lineKind: "principal",
        name,
        cost: 1200n,
        date: "2026-04-02",
        costType: "materials",
        purchaseId: order.id,
        productId: bowl.id,
      });
      const objects = memoryBucket(async () => {
        await q
          .update(expense)
          .set({ name: "Synthetic red bowl" })
          .where(eq(expense.purchaseId, order.id as never));
      });
      const staged = await stagedUpload(t, a, objects);
      const pageUrl = `https://${SHOP_HOST}/account/orders/5550007223`;
      const evidenceDoc: BrowserEvidenceDocument = {
        blocks: [
          {
            id: "b1",
            text: `${name} $12.00`,
            groupId: "g1",
            imageIds: ["I1"],
          },
        ],
        links: [],
        images: [
          {
            id: "I1",
            url: `https://${SHOP_HOST}/img/bowl.png`,
            groupId: "g1",
            stagedMediaKey: staged,
          },
        ],
      };
      extractedOverrides.set(
        pageUrl,
        mockOrder("SYN-7223", [
          {
            title: name,
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 12,
            sku: null,
            sourceBlockIds: ["b1"],
            productLinkId: null,
            imageId: "I1",
          },
        ]),
      );
      const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
        destination: "order",
        intent: "enrich",
        trigger: "manual",
        orderId: "SYN-7223",
        pageUrl,
        title: "Order SYN-7223",
        evidenceDoc,
      });
      expect(out.status).toBe(409);
      expect(
        await q
          .select({ name: expense.name })
          .from(expense)
          .where(eq(expense.purchaseId, order.id as never)),
      ).toEqual([{ name: "Synthetic red bowl" }]);
      expect(
        await q
          .select()
          .from(entityAttachment)
          .where(eq(entityAttachment.entityId, bowl.id)),
      ).toHaveLength(0);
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
      const evidenceDoc: BrowserEvidenceDocument = {
        blocks: [
          {
            id: "b1",
            text: "Synthetic gadget $12.00",
            groupId: "g1",
            linkIds: ["L1"],
            imageIds: ["I1"],
          },
          {
            id: "b2",
            text: "Synthetic widget $8.00",
            groupId: "g2",
            linkIds: ["L2"],
          },
          { id: "b3", text: "Synthetic unknown $3.00", groupId: "g3" },
        ],
        links: [
          {
            id: "L1",
            href: `https://${SHOP_HOST}/products/synthetic-gadget`,
            text: "Synthetic gadget",
            groupId: "g1",
          },
          {
            id: "L2",
            href: `https://${SHOP_HOST}/products/synthetic-widget?utm_source=mail`,
            text: "Synthetic widget",
            groupId: "g2",
          },
        ],
        images: [
          {
            id: "I1",
            url: `https://${SHOP_HOST}/img/synthetic-gadget.png`,
            groupId: "g1",
            stagedMediaKey: staged,
          },
        ],
      };
      extractedOverrides.set(
        locator,
        mockOrder("SYN-7001", [
          {
            title: "Synthetic gadget",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 12,
            sku: null,
            sourceBlockIds: ["b1"],
            productLinkId: "L1",
            imageId: "I1",
          },
          {
            title: "Synthetic widget",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 8,
            sku: null,
            sourceBlockIds: ["b2"],
            productLinkId: "L2",
            imageId: null,
          },
          {
            title: "Synthetic unknown",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 3,
            sku: null,
            sourceBlockIds: ["b3"],
            productLinkId: null,
            imageId: null,
          },
        ]),
      );
      const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
        destination: "order",
        intent: "enrich",
        orderId: "SYN-7001",
        pageUrl: locator,
        orderLocatorUrl: locator,
        title: "Order SYN-7001",
        evidenceDoc,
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
          evidenceDoc: {
            blocks: [
              { id: "b1", text: "Synthetic gadget $12.00", groupId: "g1" },
            ],
            links: [],
            images: [],
          },
        }),
      ).toMatchObject({ status: 404, body: { error: "not_found" } });
    });

    describe("cross-check review blockers", () => {
      it("never lets a re-clip spelled differently, elsewhere or at a sibling bypass a hold", async () => {
        const t = await setup();
        const { db, shop, first: a, second: b } = t;
        expect(
          (await clipOrder(t.endpoint, a, { orderId: "AB123", total: "21.00" }))
            .stage,
        ).toBe("needs_review");
        // Every gate would pass now.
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

      it("reports a settlement that did not settle as review", async () => {
        const t = await setup();
        const { db, first: a } = t;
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
        printedReceipts.set(url, { orderId: "SYN-1401", total: "21.00" });
        const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          trigger: "manual",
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
        const before = await money();
        const shared = await stagedUpload(t, a, objects);
        const pageUrl = `https://${SHOP_HOST}/account/orders/5550007101`;
        const evidenceDoc: BrowserEvidenceDocument = {
          blocks: [
            {
              id: "b1",
              text: "Synthetic gadget $12.00",
              groupId: "g1",
              imageIds: ["I1"],
            },
            {
              id: "b2",
              text: "Synthetic widget $8.00",
              groupId: "g2",
              imageIds: ["I2"],
            },
            {
              id: "b3",
              text: "Synthetic loose item $3.00 LOOSE-1",
              groupId: "g3",
              linkIds: ["L3"],
            },
          ],
          links: [
            {
              id: "L3",
              href: `https://${SHOP_HOST}/products/loose-item`,
              text: "Synthetic loose item",
              groupId: "g3",
            },
          ],
          images: [
            {
              id: "I1",
              url: `https://${SHOP_HOST}/img/shared.png`,
              groupId: "g1",
              stagedMediaKey: shared,
            },
            {
              id: "I2",
              url: `https://${SHOP_HOST}/img/shared.png`,
              groupId: "g2",
              stagedMediaKey: shared,
            },
          ],
        };
        extractedOverrides.set(
          pageUrl,
          mockOrder("SYN-7101", [
            {
              title: "Synthetic gadget",
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 12,
              sku: null,
              sourceBlockIds: ["b1"],
              productLinkId: null,
              imageId: "I1",
            },
            {
              title: "Synthetic widget",
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 8,
              sku: null,
              sourceBlockIds: ["b2"],
              productLinkId: null,
              imageId: "I2",
            },
            {
              title: "Synthetic loose item",
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 3,
              sku: "LOOSE-1",
              sourceBlockIds: ["b3"],
              productLinkId: "L3",
              imageId: null,
            },
          ]),
        );
        const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          intent: "enrich",
          trigger: "passive",
          orderId: "SYN-7101",
          pageUrl,
          title: "Order SYN-7101",
          evidenceDoc,
        });
        expect(out.status).toBe(200);
        const enrichment = (out.body as BrowserClipOut).enrichment!;
        expect(enrichment).toMatchObject({
          matchedLineCount: 2,
          unmatchedLineCount: 1,
          attachedCoversCount: 1,
        });
        expect(await money()).toEqual(before);
      });
    });
  });

  describe("round 2 containment", () => {
    it("catches a numberless hold when the receipt returns numbered at its canonical URL", async () => {
      const t = await setup();
      const { db, first: a } = t;
      const pageUrl = `https://${SHOP_HOST}/orders/view?id=5551777`;
      const canonicalUrl = `https://${SHOP_HOST}/orders/receipt-5551777`;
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

    it("keeps automatic passive enrichment proposal-only and skips bare unlinked lines", async () => {
      const t = await setup();
      const { db, first: a } = t;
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
      const pageUrl = `https://${SHOP_HOST}/account/orders/5550007201`;
      const evidenceDoc: BrowserEvidenceDocument = {
        blocks: [
          { id: "b1", text: "Synthetic gadget $12.00", groupId: "g1" },
          {
            id: "b2",
            text: "Synthetic sku item $4.00 SKU-7201",
            groupId: "g2",
          },
          {
            id: "b3",
            text: "Synthetic bare item $3.00",
            groupId: "g3",
            linkIds: ["L3"],
          },
        ],
        links: [
          {
            id: "L3",
            href: "https://elsewhere-shop.test/products/bare",
            text: "Synthetic bare item",
            groupId: "g3",
          },
        ],
        images: [],
      };
      extractedOverrides.set(
        pageUrl,
        mockOrder("SYN-7201", [
          {
            title: "Synthetic gadget",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 12,
            sku: null,
            sourceBlockIds: ["b1"],
            productLinkId: null,
            imageId: null,
          },
          {
            title: "Synthetic sku item",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 4,
            sku: "SKU-7201",
            sourceBlockIds: ["b2"],
            productLinkId: null,
            imageId: null,
          },
          {
            title: "Synthetic bare item",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 3,
            sku: null,
            sourceBlockIds: ["b3"],
            productLinkId: "L3",
            imageId: null,
          },
        ]),
      );
      const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
        destination: "order",
        intent: "enrich",
        trigger: "passive",
        orderId: "SYN-7201",
        pageUrl,
        title: "Order SYN-7201",
        evidenceDoc,
      });
      expect(out.status).toBe(200);
      expect((out.body as BrowserClipOut).enrichment).toMatchObject({
        matchedLineCount: 1,
        ambiguousLineCount: 0,
        unmatchedLineCount: 2,
        linkedProductsCount: 0,
      });
    });

    it.each(["service", "waiver", "member decline"])(
      "manual Enrich keeps the line itemized without creating a Product (%s)",
      async (scenario) => {
        const t = await setup();
        const { db, first: a } = t;
        const order = await a.ownPurchase("SYN-7203");
        const name = "Synthetic workshop admission";
        await createPurchaseEventRecord(db, "expense", {
          lineKind: "principal",
          name,
          cost: 1200n,
          date: "2026-04-02",
          costType: scenario === "service" ? "services" : "materials",
          purchaseId: order.id,
        });
        const [saved] = await repositoryQueries(db)
          .select({ id: expense.id })
          .from(expense)
          .where(eq(expense.purchaseId, order.id as never));
        if (scenario === "waiver")
          await getDb(db).insert(dataExceptionRecord).values({
            entityKind: "expense",
            entityId: saved!.id,
            check: "expense_product_resolution",
            reason: "insufficient_detail",
            note: "The receipt has no model number.",
          });
        if (scenario === "member decline")
          await getDb(db)
            .insert(decision)
            .values({
              subject: "expense:" + saved!.id,
              channel: "assignment",
              slot: "productId",
              field: "productId",
              kind: "none",
              value: null,
              actorKind: "member",
            });
        const before = (await readPurchaseStates(db, [order.id])).get(order.id);
        const pageUrl = `https://${SHOP_HOST}/account/orders/5550007203`;
        extractedOverrides.set(
          pageUrl,
          mockOrder("SYN-7203", [
            {
              title: name,
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 12,
              sku: null,
              sourceBlockIds: ["b1"],
              productLinkId: null,
              imageId: null,
            },
          ]),
        );
        const response = await a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          intent: "enrich",
          trigger: "manual",
          orderId: "SYN-7203",
          pageUrl,
          title: "Order SYN-7203",
          evidenceDoc: {
            blocks: [{ id: "b1", text: `${name} $12.00`, groupId: "g1" }],
            links: [],
            images: [],
          },
        });
        expect(response.status).toBe(200);
        const [line] = await repositoryQueries(db)
          .select({ productId: expense.productId, cost: expense.cost })
          .from(expense)
          .where(eq(expense.purchaseId, order.id as never));
        expect({
          itemized: before?.itemized,
          unlinked: before?.unlinkedItemCount,
          line,
        }).toEqual({
          itemized: true,
          unlinked: 0,
          line: { productId: null, cost: 1200n },
        });
      },
    );

    it.each([
      ["bag", "BAG-123", false, "catalog"],
      ["jar", "JAR-456", false, "catalog"],
      ["jar", "JAR-123", true, "catalog"],
      ["bag", "BAG-123", false, "browser"],
      ["bag", undefined, false, "browser"],
      ["jar", "JAR-456", false, "browser"],
      ["jar", "JAR-123", true, "browser"],
      ["jar", undefined, true, "browser"],
    ] as const)(
      "manual Enrich order checks a shared listing against the purchased variant (%s, %s, accepted=%s, %s)",
      async (pack, sku, accepted, source) => {
        const t = await setup();
        const { db, shop, first: a } = t;
        const listed = await insert(db, "product", {
          name: "Synthetic blend half cup jar",
        });
        const productUrl = `https://${SHOP_HOST}/products/blend`;
        if (source === "catalog") {
          const q = repositoryQueries(db);
          const slug = "vendor-" + shop.id;
          await q.insert(externalSource).values({
            slug,
            label: "Synthetic issuer",
            vendorId: parseEntityId("vendor", shop.id),
          });
          await q.insert(entityExternalId).values({
            entityKind: "product",
            entityId: parseEntityId("product", listed.id),
            source: slug,
            kind: "retailer_sku",
            externalId: "JAR-123",
            url: productUrl,
            isPrimary: true,
          });
        } else
          await recordProductEvidence(db, a.key, {
            vendorId: parseEntityId("vendor", shop.id),
            productId: parseEntityId("product", listed.id),
            url: productUrl,
            sku: "JAR-123",
          });
        const order = await a.ownPurchase("SYN-7221");
        const title = "Synthetic blend half cup " + pack;
        await createPurchaseEventRecord(db, "expense", {
          lineKind: "principal",
          name: title,
          cost: 1200n,
          date: "2026-04-02",
          costType: "materials",
          purchaseId: order.id,
        });
        const pageUrl = `https://${SHOP_HOST}/account/orders/5550007221`;
        extractedOverrides.set(
          pageUrl,
          mockOrder("SYN-7221", [
            {
              title,
              quantity: 1,
              unit: null,
              unitPrice: null,
              amount: 12,
              sku: sku ?? null,
              sourceBlockIds: ["b1"],
              productLinkId: "L1",
              imageId: null,
            },
          ]),
        );
        const out = await a.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          intent: "enrich",
          trigger: "manual",
          orderId: "SYN-7221",
          pageUrl,
          title: "Order SYN-7221",
          evidenceDoc: {
            blocks: [
              {
                id: "b1",
                text: `${title} $12.00${sku ? ` ${sku}` : ""}`,
                groupId: "g1",
                linkIds: ["L1"],
              },
            ],
            links: [{ id: "L1", href: productUrl, text: title, groupId: "g1" }],
            images: [],
          },
        });
        expect(out.status).toBe(200);
        const [line] = await repositoryQueries(db)
          .select({ productId: expense.productId, cost: expense.cost })
          .from(expense)
          .where(eq(expense.purchaseId, order.id as never));
        expect(line).toEqual({
          productId: accepted ? listed.id : null,
          cost: 1200n,
        });
        expect((out.body as BrowserClipOut).enrichment).toMatchObject({
          ambiguousLineCount: accepted ? 0 : 1,
          linkedProductsCount: accepted ? 1 : 0,
        });
      },
    );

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
      const pageUrl = `https://${SHOP_HOST}/account/orders/5550007202`;
      extractedOverrides.set(
        pageUrl,
        mockOrder("SYN-7202", [
          {
            title: "Synthetic matched widget",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 15,
            sku: null,
            sourceBlockIds: ["b1"],
            productLinkId: null,
            imageId: null,
          },
          {
            title: "Synthetic fresh carafe",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 25,
            sku: null,
            sourceBlockIds: ["b2"],
            productLinkId: null,
            imageId: null,
          },
          {
            title: "Synthetic ambiguous kettle",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 9,
            sku: null,
            sourceBlockIds: ["b3"],
            productLinkId: null,
            imageId: null,
          },
          {
            title: "Synthetic unclassified fee",
            quantity: 1,
            unit: null,
            unitPrice: null,
            amount: 5,
            sku: null,
            sourceBlockIds: ["b4"],
            productLinkId: null,
            imageId: null,
          },
        ]),
      );
      const payload = {
        destination: "order",
        intent: "enrich",
        trigger: "manual",
        orderId: "SYN-7202",
        pageUrl,
        title: "Order SYN-7202",
        evidenceDoc: {
          blocks: [
            {
              id: "b1",
              text: "Synthetic matched widget $15.00",
              groupId: "g1",
            },
            { id: "b2", text: "Synthetic fresh carafe $25.00", groupId: "g2" },
            {
              id: "b3",
              text: "Synthetic ambiguous kettle $9.00",
              groupId: "g3",
            },
            {
              id: "b4",
              text: "Synthetic unclassified fee $5.00",
              groupId: "g4",
            },
          ],
          links: [],
          images: [],
        },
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

    it("readPurchaseStates halves completenessScore for waiting unavailable waivers and leaves permanent waivers unhalved", async () => {
      const { db, first: a } = await setup();
      const waitingOrder = await a.ownPurchase("SYN-WAIT-ITEM");
      const permanentOrder = await a.ownPurchase("SYN-PERM-WAIVE");
      const rulesVersion = storedEntryFor("purchase").rulesVersion;

      await getDb(db)
        .insert(qualitySnapshot)
        .values([
          {
            entityId: waitingOrder.id,
            kind: "purchase",
            rulesVersion,
            checks: {
              purchase_vendor_account: "pass",
              purchase_date: "pass",
              order_id: "pass",
              stated_total: "pass",
              purchase_itemization: "waived",
            },
          },
          {
            entityId: permanentOrder.id,
            kind: "purchase",
            rulesVersion,
            checks: {
              purchase_vendor_account: "pass",
              purchase_date: "pass",
              order_id: "pass",
              stated_total: "pass",
              purchase_itemization: "pass",
              settlement_reference: "waived",
            },
          },
        ]);

      await getDb(db)
        .insert(dataExceptionRecord)
        .values([
          {
            entityKind: "purchase",
            entityId: waitingOrder.id,
            check: "purchase_itemization",
            reason: "unavailable",
            note: "Synthetic receipt detail unavailable.",
          },
          {
            entityKind: "purchase",
            entityId: permanentOrder.id,
            check: "settlement_reference",
            reason: "not_applicable",
            note: "Synthetic permanent waiver.",
          },
        ]);

      const states = await readPurchaseStates(db, [
        waitingOrder.id,
        permanentOrder.id,
      ]);

      expect(states.get(waitingOrder.id)).toMatchObject({
        completenessScore: 0.31,
        openGapCount: 1,
        repairableGapCount: 0,
        openGaps: ["purchase_itemization"],
      });
      expect(states.get(permanentOrder.id)).toMatchObject({
        completenessScore: 0.99,
        openGapCount: 0,
        repairableGapCount: 0,
        openGaps: [],
      });
    });
  });

  describe("an order that stored value helped to pay", () => {
    const ORDER = "SYN-8101";
    const DAY = "2026-04-02";
    const PAGE = `https://${SHOP_HOST}/orders/${ORDER}`;
    const PRICES = "Synthetic item 12 $12.00\nSynthetic item 8 $8.00";
    const PRINTED = `${PRICES}\nOrder total $20.00\nGift card -$5.00\nSynthetic card $15.00`;
    const paid = (
      tender: BrowserExtractedOrder["payments"][number]["tender"],
      amount: number | null,
      label = "Synthetic card",
    ) => ({ tender, label, amount, cardLastFour: null });
    const GIFT = paid("gift_card", 5, "Gift card");
    const { bankPurchase, verifiedByBank } = itemizePurchaseFixture(ctx);

    const line = (title: string, amount: number) => ({
      title,
      quantity: 1,
      unit: null,
      unitPrice: null,
      amount,
      sku: null,
      sourceBlockIds: [],
      productLinkId: null,
      imageId: null,
    });

    type Mail = {
      printedGrandTotal?: number;
      lines?: { amount: number | null }[];
    } | null;
    async function start({
      accounts = 1,
      numbered = true,
      mailed = true,
      mail: candidate = { printedGrandTotal: 20 },
    }: {
      accounts?: number;
      numbered?: boolean;
      mailed?: boolean;
      mail?: Mail;
    } = {}) {
      const t = await setup();
      const { db, first, shop } = t;
      const q = repositoryQueries(db);
      for (let each = 0; each < accounts; each++)
        await insert(db, "financialAccount", {
          name: `Synthetic balance ${each}`,
          identity: { kind: "stored_value" },
          ledgerPartyId: first.party.id,
          providerVendorId: shop.id,
        });
      await q
        .update(financialAccount)
        .set({ identity: { kind: "bank_account" } as never })
        .where(eq(financialAccount.id, first.card.id));
      const own = numbered
        ? await insert(db, "purchase", {
            vendorId: shop.id,
            vendorAccountId: first.account.id,
            orderId: ORDER,
            date: DAY,
          })
        : null;
      if (numbered && mailed) {
        const mail = await insert(db, "email", {
          ledgerPartyId: first.party.id,
          mailboxId: "synthetic",
          messageId: "synthetic-order-mail",
          checksum: "synthetic-order-mail",
          status: "completed",
        });
        await q.insert(sourceOrderObservation).values({
          ledgerPartyId: first.party.id,
          vendorId: shop.id,
          emailId: mail.id,
          orderKey: `${shop.id}/order/${ORDER}`,
          sourceKind: "mail_message",
          sourceExternalKey: "synthetic-mail",
          checksum: "d".repeat(64),
          contentFingerprint: "b".repeat(64),
          productBindings: [],
          extraction: {
            status: "needs_review",
            reason: "no items",
            candidate,
          } as never,
        });
      }
      const press = async (
        read: Partial<BrowserExtractedOrder> = {},
        page: Record<string, unknown> = {},
        who = first,
      ) => {
        extractedOverrides.set(String(page.pageUrl ?? PAGE), {
          ...mockOrder(
            ORDER,
            [12, 8].map((amount) => line(`Synthetic item ${amount}`, amount)),
          ),
          payments: [GIFT, paid("card", 15)],
          tenderNotes: ["Gift card"],
          tender: "split_or_stored_value",
          ...read,
        });
        const response = await who.post(t.endpoint.clip, "/api/capture/clip", {
          destination: "order",
          trigger: "manual",
          pageUrl: PAGE,
          title: `Order ${ORDER}`,
          orderId: ORDER,
          compactText: `Order ${ORDER}\n${PRINTED}`,
          ...page,
        });
        expect(response.status).toBe(200);
        return response.body as BrowserClipOut;
      };
      const ownCode = own?.shortcode ?? "";
      const report = async (code = ownCode) => {
        const { blocks } = await buildEntityReport(
          db,
          {
            slot: "purchase.financial-settlement",
            scope: { kind: "record", id: code },
          },
          async () => fromPartial({ id: first.party.id }),
          t.actor,
        );
        const [status] = blocks.flatMap((block) =>
          block.kind === "stats" ? block.figures : [],
        );
        return {
          status: status?.text,
          note: blocks.flatMap((block) =>
            block.kind === "note" && block.text.startsWith("The page says")
              ? [block.text]
              : [],
          ),
          starts: blocks.flatMap((block) =>
            block.kind === "records" ? [block.newTransaction] : [],
          )[0],
        };
      };
      /** A card charge that the bank reports later, on this purchase. */
      const pay = async (amount: number, accountId = first.card.id) => {
        const charge = await seedBankTransaction(db, {
          accountId,
          kind: "purchase",
          status: "posted",
          amount: moneyToMinor(amount),
          transactionDate: DAY,
          postedDate: DAY,
          merchant: "Synthetic shop",
        });
        await verifiedByBank(first, charge.id, { amount, date: DAY });
        await convergeFinancialEvidence(
          db,
          {
            transactionId: parseShortcodeFor(
              "financialTransaction",
              charge.shortcode,
            ),
          },
          t.actor,
        );
        return charge;
      };
      const add = async (change: Record<string, unknown> = {}) => {
        const { starts } = await report();
        const [made] = await withTransaction(db, (tx) =>
          createFinancialTransactions(
            tx,
            [
              financialTransactionCreateInput.parse({
                kind: "purchase",
                merchant: "Synthetic shop",
                purchaseId: ownCode,
                ...starts,
                ...change,
              }),
            ],
            t.actor,
          ),
        );
        const [row] = await q
          .select({ shortcode: financialTransaction.shortcode })
          .from(financialTransaction)
          .where(eq(financialTransaction.id, made!));
        return row!.shortcode;
      };
      const undo = async (code = ownCode) => {
        const [write] = await readUndoableWrites(
          db,
          first.party.id,
          parseShortcodeFor("purchase", code),
        );
        return undoRepairWrite(db, t.actor, first.party.id, {
          purchaseShortcode: code,
          receiptRef: write!.receiptRef,
        });
      };
      const money = async () => ({
        lines: (
          await q
            .select({ name: expense.name, cost: expense.cost })
            .from(expense)
            .where(isNull(expense.deletedAt))
        )
          .map(({ name, cost }) => `${name} ${cost}`)
          .toSorted(),
        paid: (
          await q
            .select({ cents: financialTransactionAllocation.amountMinor })
            .from(financialTransactionAllocation)
            .where(isNull(financialTransactionAllocation.deletedAt))
        ).map(({ cents }) => Number(cents)),
      });
      return { ...t, code: ownCode, press, report, pay, add, undo, money };
    }
    const ITEMS = ["Synthetic item 12 1200", "Synthetic item 8 800"];
    const HALF = {
      payments: [paid("gift_card", 10, "Gift card"), paid("card", 10)],
    };
    const HALF_PAGE = {
      compactText: `Order ${ORDER}\n${PRICES}\nOrder total $20.00\nGift card -$10.00\nSynthetic card $10.00`,
    };
    const NOTE =
      "The page says $5.00 was paid with “Gift card”. Add that payment, or undo if it was a discount.";

    it("books the items, asks for the payment, settles and undoes", async () => {
      const t = await start();
      const out = await t.press();
      expect(out).toMatchObject({
        reviewReasons: [],
        entity: { shortcode: t.code },
      });
      expect(await t.money()).toEqual({ lines: ITEMS, paid: [] });
      const [account] = await repositoryQueries(t.db)
        .select()
        .from(financialAccount)
        .where(eq(financialAccount.name, "Synthetic balance 0"));
      const starts = {
        amount: 5,
        status: "posted",
        transactionDate: DAY,
        accountId: account!.shortcode,
      };
      expect(await t.report()).toMatchObject({ note: [NOTE], starts });

      await t.pay(15);
      expect(await t.money()).toEqual({ lines: ITEMS, paid: [1500] });
      expect(await t.report()).toMatchObject({ note: [NOTE], starts });

      const added = await t.add();
      expect(new Set((await t.money()).paid)).toEqual(new Set([1500, 500]));
      expect(await t.report()).toMatchObject({
        note: [],
        status: "Settled · 2",
      });
      expect(await t.press()).toMatchObject({
        deduped: true,
        reviewReasons: [],
      });

      await expect(t.undo()).rejects.toThrow(
        "Remove the payment of $5.00 first, then undo.",
      );
      await deleteThroughKernel(t.db, t.actor, "financialTransaction", [added]);
      expect(await t.report()).toMatchObject({ note: [NOTE] });
      await t.undo();
      expect(await t.money()).toEqual({ lines: [], paid: [1500] });
      expect(await t.report()).toMatchObject({ note: [] });
      expect(await t.press()).toMatchObject({
        reviewReasons: ["existing_browser_hold"],
      });
    });

    const ALL = { payments: [paid("points", 20, "Points")], total: 0 };
    const ALL_PAGE = {
      compactText: `Order ${ORDER}\n${PRICES}\nPoints -$20.00\nOrder total $0.00`,
    };
    it("books an order that the card did not pay, and undoes it", async () => {
      const t = await start({ accounts: 2 });
      expect(await t.press(ALL, ALL_PAGE)).toMatchObject({
        reviewReasons: [],
      });
      const { note, starts } = await t.report();
      expect(note).toEqual([
        NOTE.replace("5.00", "20.00").replace("Gift card", "Points"),
      ]);
      expect(starts).toEqual({
        amount: 20,
        status: "posted",
        transactionDate: DAY,
      });
      await t.undo();
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });

    it("replaces the bank's own line for the card's part, and undoes it", async () => {
      const t = await start({ numbered: false });
      const { first, shop: vendor } = t;
      const { shortcode: code } = await bankPurchase(
        { ...first, vendor },
        { orderId: ORDER, amount: 15, date: DAY },
      );
      const was = await t.money();
      expect((await t.press()).reviewReasons).toEqual([]);
      expect(await t.money()).toEqual({ lines: ITEMS, paid: [1500] });
      expect((await t.report(code)).note).toEqual([NOTE]);
      await t.undo(code);
      expect(await t.money()).toEqual(was);
    });

    it("refuses to undo beside either of two payments of one amount", async () => {
      const t = await start();
      expect((await t.press(HALF, HALF_PAGE)).reviewReasons).toEqual([]);
      const first = "Remove the payment of $10.00 first, then undo.";
      const added = await t.add();
      await expect(t.undo()).rejects.toThrow(first);
      expect((await t.report()).note).toEqual([]);
      await deleteThroughKernel(t.db, t.actor, "financialTransaction", [added]);
      const charge = await t.pay(10);
      await expect(t.undo()).rejects.toThrow(first);
      expect(await t.money()).toEqual({ lines: ITEMS, paid: [1000] });
      await deleteThroughKernel(t.db, t.actor, "financialTransaction", [
        charge.shortcode,
      ]);
      await t.undo();
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });

    it("leaves lines and a history that can be read without a run", async () => {
      const t = await start();
      await t.press();
      const lines = await repositoryQueries(t.db)
        .select({ id: expense.id })
        .from(expense);
      expect(lines).toHaveLength(2);
      const counts = await printedCounts(
        t.db,
        lines.map(({ id }) => id),
      );
      expect(counts.size).toBe(0);
      const { hops } = await readRecordTrace(t.db, t.code, t.first.party.id);
      expect(hops.map(({ label }) => label)).toContain("Added items");
    });

    it("holds while the card's charge is on no purchase yet", async () => {
      const t = await start();
      const charge = await t.first.charge(15, DAY, "Synthetic shop");
      await verifiedByBank(t.first, charge.id, { amount: 15, date: DAY });
      expect((await t.press()).reviewReasons).toContain("ambiguous_tender");
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });

    it.each([
      ["two of the card's part", 15, 2, true],
      ["one of the full price", 20, 1, true],
      ["one that the bank has not verified", 15, 1, false],
      ["one of another merchant", 15, 1, true, "Synthetic diner"],
    ])(
      "holds beside loose charges: %s",
      async (_, amount, count, isVerified, merchant = "Synthetic shop") => {
        const t = await start();
        for (let each = 0; each < count; each++) {
          const charge = await t.first.charge(amount, DAY, merchant);
          if (isVerified)
            await verifiedByBank(t.first, charge.id, { amount, date: DAY });
        }
        expect((await t.press()).reviewReasons).toContain("ambiguous_tender");
        expect(await t.money()).toEqual({ lines: [], paid: [] });
      },
    );

    it("holds beside another member's charge of the same amount", async () => {
      const t = await start();
      await t.second.charge(15, DAY, "Synthetic shop");
      expect((await t.press()).reviewReasons).toContain("ambiguous_tender");
    });

    it("holds beside a bank purchase without a date", async () => {
      const t = await start();
      const bank = await bankPurchase(
        { ...t.first, vendor: t.shop },
        { amount: 15, date: DAY },
      );
      const q = repositoryQueries(t.db);
      await q
        .update(purchase)
        .set({ date: null })
        .where(eq(purchase.id, bank.id));
      const was = await t.money();
      expect((await t.press()).reviewReasons).toContain("ambiguous_tender");
      await q
        .update(financialTransaction)
        .set({ status: "pending", transactionDate: null, postedDate: null });
      expect(
        (await t.press({}, { pageUrl: `${PAGE}?again=1` })).reviewReasons,
      ).not.toEqual([]);
      expect(await t.money()).toEqual(was);
    });

    it("offers the payment once when both paid the same", async () => {
      const t = await start();
      await t.press(HALF, HALF_PAGE);
      await t.add();
      const { note, starts } = await t.report();
      expect({ note, starts }).toEqual({ note: [], starts: undefined });
      await t.pay(10);
      expect(await t.report()).toMatchObject({
        note: [],
        status: "Settled · 2",
      });
    });

    it("keeps asking, with an empty form, when a card paid that amount", async () => {
      const t = await start();
      await t.press();
      await t.add({ accountId: t.first.card.shortcode });
      const { note, starts } = await t.report();
      expect({ note, starts }).toEqual({ note: [NOTE], starts: undefined });
    });

    it("does not leave a payment from a balance behind", async () => {
      const t = await start();
      await t.press();
      const added = await t.add({ amount: 15 });
      await expect(t.undo()).rejects.toThrow(
        "Remove the payment of $15.00 first, then undo.",
      );
      await deleteThroughKernel(t.db, t.actor, "financialTransaction", [added]);
      await t.undo();
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });

    it.each([
      ["a void one from a balance", "void", false],
      ["a void one from a card", "void", true],
      ["a pending one from a card", "pending", true],
    ])("does not undo beside %s", async (_, status, isCard) => {
      const t = await start();
      await t.press();
      const accountId = isCard ? t.first.card.shortcode : undefined;
      const added = await t.add({
        amount: 15,
        ...(accountId && { accountId }),
      });
      await repositoryQueries(t.db)
        .update(financialTransaction)
        .set({ status: status as "void" })
        .where(eq(financialTransaction.shortcode, added as never));
      await expect(t.undo()).rejects.toThrow(
        "Remove the payment of $15.00 first, then undo.",
      );
      expect((await t.money()).lines).toEqual(ITEMS);
    });

    it.each<[string, Mail, boolean, isAll?: boolean]>([
      ["the full price", { printedGrandTotal: 20 }, true],
      ["what the card paid", { printedGrandTotal: 15 }, false],
      ["no price", null, false],
      ["items, but no total", { lines: [{ amount: 20 }] }, false],
      [
        "$0 and the full price of the items",
        { printedGrandTotal: 0, lines: [{ amount: 12 }, { amount: 8 }] },
        true,
        true,
      ],
      [
        "$0 and another price of the items",
        { printedGrandTotal: 0, lines: [{ amount: 12 }, { amount: 9 }] },
        false,
        true,
      ],
      [
        "$0 and an item without a price",
        { printedGrandTotal: 0, lines: [{ amount: 20 }, { amount: null }] },
        false,
        true,
      ],
      ["$0 alone", { printedGrandTotal: 0 }, false, true],
      ["no price of an order without a card", null, false, true],
    ])("asks the mail for the price: %s", async (_, mail, books, isAll) => {
      const t = await start({ mail });
      const { reviewReasons } = await (isAll
        ? t.press(ALL, ALL_PAGE)
        : t.press());
      expect(reviewReasons.length === 0).toBe(books);
      expect((await t.money()).lines).toEqual(books ? ITEMS : []);
    });

    it("books with a mail without a price once the card's charge is there", async () => {
      const t = await start({ mail: null });
      await t.pay(15);
      expect((await t.press()).reviewReasons).toEqual([]);
      expect(await t.money()).toEqual({ lines: ITEMS, paid: [1500] });
    });

    it.each([
      [
        "the amount alone on the next line",
        {
          compactText: `Order ${ORDER}\n${PRICES}\nOrder total\n$20.00\nGift card\n-$5.00\nSynthetic card\n$15.00`,
        },
      ],
      [
        "a table that repeats the text",
        {
          tables: [
            {
              rows: [
                ["Order total", "$20.00"],
                ["Gift card", "-$5.00"],
              ],
            },
          ],
        },
      ],
    ])("books a page with %s", async (_, page) => {
      const t = await start();
      expect((await t.press({}, page)).reviewReasons).toEqual([]);
      expect((await t.money()).lines).toEqual(ITEMS);
    });

    it("undoes a press that brought its photo, but not once a line has one", async () => {
      const t = await start();
      const objects = memoryBucket();
      const staged = async () => {
        const out = await t.first.post(
          t.endpoint.mediaUpload,
          "/api/capture/media-upload",
          {
            files: [
              { contentType: "image/png", byteLength: ONE_PIXEL_PNG.length },
            ],
          },
        );
        const [file] = (out.body as BrowserMediaUploadOut).uploads;
        const [row] = await repositoryQueries(t.db)
          .select({ id: image.id, key: image.key })
          .from(image)
          .where(eq(image.shortcode, file!.stagedMediaKey));
        objects.set(row!.key, new Uint8Array(ONE_PIXEL_PNG));
        return { id: row!.id, key: file!.stagedMediaKey };
      };
      const photo = await staged();
      const out = await t.press({}, { stagedMediaKeys: [photo.key] });
      expect(out.reviewReasons).toEqual([]);
      expect(out.attachedMedia).toHaveLength(1);
      const q = repositoryQueries(t.db);
      const [booked] = await q
        .select({ id: expense.id })
        .from(expense)
        .where(isNull(expense.deletedAt))
        .limit(1);
      const [other] = await q
        .insert(entityAttachment)
        .values({
          entityKind: "expense",
          entityId: booked!.id,
          imageId: (await staged()).id,
        })
        .returning({ id: entityAttachment.id });
      await expect(t.undo()).rejects.toThrow("changed after the itemization");
      await q
        .update(entityAttachment)
        .set({ deletedAt: new Date() })
        .where(eq(entityAttachment.id, other!.id));
      await t.undo();
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });

    it.each([
      ["amount", HALF, HALF_PAGE],
      [
        "name",
        { payments: [paid("gift_card", 5, "Store gift"), paid("card", 15)] },
        { compactText: `Order ${ORDER}\n${PRINTED}\nStore gift` },
      ],
    ])(
      "holds the booked order when the page changes the payment's %s",
      async (_, read, page) => {
        const t = await start();
        await t.press();
        const changed = await t.press(read, {
          ...page,
          pageUrl: `${PAGE}?again=1`,
        });
        expect(changed.deduped).toBeFalsy();
        expect(changed.reviewReasons).not.toEqual([]);
        expect(await t.money()).toEqual({ lines: ITEMS, paid: [] });
        expect((await t.report()).note).toEqual([NOTE]);
        await t.undo();
        expect(await t.money()).toEqual({ lines: [], paid: [] });
      },
    );

    it("keeps why a press after an undo is held", async () => {
      const t = await start();
      await t.press();
      await t.undo();
      expect((await t.press()).reviewReasons).toEqual([
        "existing_browser_hold",
      ]);
      const held = await observationFor(t.db, ORDER);
      expect(browserHoldReasons(held!.extraction)).toContain(
        "Held because its itemization was undone.",
      );
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });

    const off = (label: string) => ({
      total: 15,
      charges: [{ kind: "discount" as const, label, amount: -5 }],
      payments: [paid("card", 15)],
    });
    // What main answered for each before stored value could be noted.
    const CARD_ONLY: [
      name: string,
      held: string,
      read?: Partial<BrowserExtractedOrder>,
      text?: string,
    ][] = [
      ["a card", ""],
      ["a wallet", "", { payments: [paid("wallet", 20, "Synthetic Pay")] }],
      [
        "a bank transfer",
        "",
        { payments: [paid("bank", 20, "Synthetic bank")] },
      ],
      [
        "a card without its amount",
        "ambiguous_tender",
        { payments: [paid("card", null)] },
      ],
      [
        "a card a cent off",
        "payment_mismatch ambiguous_tender uncorroborated",
        { payments: [paid("card", 19.99)] },
      ],
      [
        "no payment",
        "ambiguous_tender",
        { payments: [], tender: "not_printed" },
      ],
      [
        "two cards",
        "ambiguous_tender",
        {
          payments: [paid("card", 5), paid("card", 15)],
          tender: "split_or_stored_value",
        },
      ],
      [
        "a rewards card",
        "ambiguous_tender",
        { payments: [paid("card", 20, "Rewards Card")] },
      ],
      ["a miles card", "", { payments: [paid("card", 20, "Miles Card")] }],
      [
        "cash as a card",
        "ambiguous_tender",
        { payments: [paid("card", 20, "Cash")] },
      ],
      ["a member discount", "", off("Member discount")],
      ["a rewards discount", "ambiguous_tender", off("Rewards discount")],
      ["a gift card discount", "ambiguous_tender", off("Gift card discount")],
      [
        "a note of earned points",
        "ambiguous_tender",
        { tenderNotes: ["Earned 20 points"] },
      ],
      [
        "points to earn",
        "page_conflict_cue",
        {},
        "Earn 40 reward points with this order",
      ],
      [
        "a gift card balance",
        "page_conflict_cue",
        {},
        "Gift card balance $5.00",
      ],
      ["a refund", "page_conflict_cue", {}, "Refunded $5.00"],
      ["a cancellation", "page_conflict_cue", {}, "Order cancelled"],
      [
        "a gift card that was bought",
        "ambiguous_tender",
        { lines: [line("Synthetic gift card", 20)] },
      ],
      [
        "an item named after points",
        "",
        { lines: [line("Synthetic Points Game", 20)] },
      ],
    ];
    it.each(CARD_ONLY)(
      "treats an order with %s as before",
      async (_, held, read = {}, text = "") => {
        const t = await start({ mailed: false });
        const total = read.total ?? 20;
        await t.first.charge(total, DAY, "Synthetic shop");
        const { reviewReasons } = await t.press(
          {
            payments: [paid("card", 20)],
            tenderNotes: [],
            tender: "single_payment",
            ...read,
          },
          { compactText: `Order ${ORDER}\nOrder total $${total}.00\n${text}` },
        );
        expect(reviewReasons.join(" ")).toBe(held);
        const { lines, paid: charged } = await t.money();
        expect(charged).toEqual(held ? [] : [total * 100]);
        expect(lines.length > 0).toBe(!held);
      },
    );

    const HELD: [
      string,
      Partial<BrowserExtractedOrder>,
      Record<string, unknown>?,
      Mail?,
    ][] = [
      ...[{ printedGrandTotal: 20 }, null].map(
        (mail): (typeof HELD)[number] => [
          `shipping that the reader also put in the item, mail ${JSON.stringify(mail)}`,
          {
            lines: [line("Synthetic mug", 20)],
            charges: [{ kind: "shipping", label: "Shipping", amount: 5 }],
            payments: [GIFT, paid("card", null)],
          },
          {
            compactText: `Order ${ORDER}\nSynthetic mug $15.00\nShipping $5.00\nOrder total $20.00\nGift card -$5.00\nSynthetic card $15.00`,
          },
          mail,
        ],
      ),
      [
        "a total that is only the rest",
        { total: 15 },
        {
          compactText: `Order ${ORDER}\n${PRICES}\nGift card -$5.00\nOrder total $15.00\nSynthetic card $15.00`,
        },
      ],
      ...[
        "Gift card -$3.00\nSynthetic card $17.00",
        "Gift card -$2.00\nGift card -$3.00\nSynthetic card $15.00",
        "Gift card -$5.00\nGift card balance $15.00\nSynthetic card $15.00",
        "Gift card -$5.00\nSynthetic card $17.00",
        "Gift card\nSynthetic item 5 -$5.00\nSynthetic card $15.00",
      ].map((printed): (typeof HELD)[number] => [
        `items priced like the payments beside ${printed.replaceAll("\n", ", ")}`,
        { lines: [line("Synthetic item 15", 15), line("Synthetic item 5", 5)] },
        {
          compactText: `Order ${ORDER}\nSynthetic item 15 $15.00\nSynthetic item 5 $5.00\nOrder total $20.00\n${printed}`,
        },
      ]),
      [
        "a $0 total that the page does not print",
        ALL,
        {
          compactText: `Order ${ORDER}\n${PRICES}\nOrder total $20.00\nPoints -$20.00`,
        },
      ],
      [
        "payments with parts of a cent",
        {
          payments: [
            paid("gift_card", 4.999, "Gift card"),
            paid("card", 15.001),
          ],
        },
      ],
      [
        "two stored payments",
        { payments: [GIFT, paid("points", 3, "Points"), paid("card", 12)] },
      ],
      ["a card payment a cent off", { payments: [GIFT, paid("card", 14.99)] }],
      [
        "a total a cent off",
        { total: 14.99, payments: [GIFT, paid("card", null)] },
      ],
      ["no card payment beside the full total", { payments: [GIFT] }],
      [
        "a stored payment without its amount",
        { payments: [paid("gift_card", null, "Gift card"), paid("card", 15)] },
      ],
      [
        "a charge named like another tender",
        {
          payments: [GIFT, paid("card", 12)],
          total: 17,
          charges: [{ kind: "discount", label: "Rewards applied", amount: -3 }],
        },
      ],
      ["a doubt of the reader", { warnings: ["Synthetic doubt"] }],
      [
        "items the page prices otherwise",
        {
          total: 25,
          subtotal: 25,
          lines: [line("Synthetic item 12", 17), line("Synthetic item 8", 8)],
          payments: [GIFT, paid("card", 20)],
        },
      ],
      ...[
        "Synthetic card $20.00",
        "Gift card -$3.00\nSynthetic card $17.00",
        "Gift card -$2.00\nGift card -$3.00\nSynthetic card $15.00",
        "Voucher -$5.00\nSynthetic card $15.00",
      ].map((printed): (typeof HELD)[number] => [
        `a payment the page prints as ${printed.replaceAll("\n", ", ")}`,
        {},
        {
          compactText: `Order ${ORDER}\n${PRICES}\nOrder total $20.00\n${printed}`,
        },
      ]),
      [
        "a count whose price can be for one or for all",
        {
          total: 5,
          subtotal: null,
          lines: [
            {
              ...line("Synthetic item", 5),
              amount: null,
              unitPrice: 5,
              quantity: 2,
            },
          ],
          payments: [GIFT],
        },
        {
          compactText: `Order ${ORDER}\nSynthetic item Qty 2 @ $5.00 each\nGift card -$5.00\nOrder total $5.00`,
        },
        { printedGrandTotal: 5 },
      ],
      ...[
        "Refunded",
        "Order cancelled",
        "Returned",
        "Voided",
        "Split payment",
        "Promotional credit -$2.00",
        "Price adjustment",
      ].map((mark): (typeof HELD)[number] => [
        mark,
        {},
        { compactText: `Order ${ORDER}\n${PRINTED}\n${mark}` },
      ]),
    ];
    it.each(HELD)("still holds %s", async (_, read, page, mail) => {
      const t = await start({ mail });
      const { reviewReasons, entity } = await t.press(read, page);
      expect(reviewReasons).not.toEqual([]);
      expect(entity).toBeNull();
      expect(await t.money()).toEqual({ lines: [], paid: [] });
      expect(await t.report()).toMatchObject({ note: [] });
    });

    it.each([
      ["the card's part", 15],
      ["the full price", 20],
    ])(
      "holds beside a bank purchase of %s without a number",
      async (_, amount) => {
        const t = await start();
        const { db, first, shop } = t;
        const charge = await first.charge(amount, DAY, "Synthetic shop");
        const bank = await insert(db, "purchase", {
          vendorId: shop.id,
          date: "2026-04-05",
        });
        await repositoryQueries(db)
          .insert(financialTransactionAllocation)
          .values({
            transactionId: charge.id,
            purchaseId: bank.id as never,
            amountMinor: moneyToMinor(amount),
          });
        expect((await t.press()).reviewReasons).toContain("ambiguous_tender");
        expect((await t.money()).lines).toEqual([]);
      },
    );

    it("books a count whose price is for one", async () => {
      const t = await start();
      const { reviewReasons } = await t.press(
        {
          subtotal: null,
          lines: [
            {
              ...line("Synthetic item 5", 5),
              amount: null,
              unitPrice: 5,
              quantity: 2,
            },
            line("Synthetic item 10", 10),
          ],
        },
        {
          compactText: `Order ${ORDER}\nSynthetic item 5 Qty 2 @ $5.00 each\nSynthetic item 10 $10.00\nOrder total $20.00\nGift card -$5.00\nSynthetic card $15.00`,
        },
      );
      expect(reviewReasons).toEqual([]);
      expect((await t.money()).lines).toEqual([
        "Synthetic item 10 1000",
        "Synthetic item 5 1000",
      ]);
    });

    it("holds when no mail and no charge vouches for the order", async () => {
      const t = await start({ mailed: false });
      expect((await t.press()).reviewReasons).toContain("uncorroborated");
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });

    it("holds a page that nobody pressed for", async () => {
      const t = await start();
      const { reviewReasons } = await t.press({}, { trigger: "passive" });
      expect(reviewReasons).toContain("ambiguous_tender");
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });

    it("leaves another member's purchase alone", async () => {
      const t = await start();
      await expect(t.press({}, {}, t.second)).rejects.toThrow("409");
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });

    it("holds when the member has no purchase with the number", async () => {
      const t = await start({ numbered: false });
      expect((await t.press()).reviewReasons).toContain("ambiguous_tender");
      expect(await t.money()).toEqual({ lines: [], paid: [] });
    });
  });
});
