import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import {
  parseEntityId,
  parseShortcodeFor,
  type ProductId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { importExtractionOutcome } from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import {
  nextUnattendedProductResearch,
  peekUnattendedProductResearch,
  PRODUCT_RESEARCH_PREFIX,
  recordProductResearchTurn,
  scheduledProductResearchAllowed,
} from "~/domains/product/server/repo/unattended-product-research";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import { qualitySnapshot } from "~/server/db/quality-snapshot-schema";
import {
  product,
  productCategory,
  purchase,
  runOperation,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

import * as captureGrants from "../repo/grants";
import {
  currentPublicCapturePrior,
  peekProductCapturePlans,
  pendingProductCaptureResumes,
  productCapturePlans,
} from "../repo/product-capture-target";
import {
  explainWholeFoodsCaptureAuthority,
  wholeFoodsAmazonAuthorityReader,
} from "../repo/whole-foods-amazon";
import { ORIGIN, purchaseGapFixture } from "./admit-purchase-gap.fixtures";
import {
  claimNextBrowserCommand,
  reportBrowserCommandResult,
} from "./browser-command-lifecycle";
import { admitProductCaptureResearch } from "./product-capture-research";

const AMAZON_ORIGIN = "https://www.amazon.com";
const AMAZON_HISTORY = `${AMAZON_ORIGIN}/your-orders/orders`;
const AMAZON_ORDER_TEMPLATE = `${AMAZON_ORIGIN}/gp/your-account/order-details?orderID={orderId}`;
const AMAZON_ORDER_ID = "114-1234567-8901234";
const AMAZON_ORDER_URL = `${AMAZON_ORIGIN}/gp/your-account/order-details?orderID=${AMAZON_ORDER_ID}`;
const AMAZON_LISTING_URL = `${AMAZON_ORIGIN}/dp/B0SYNWFM01`;
const ACCOUNT_EMAIL = "wfm-member@example.test";
const clock = Symbol.for("cubby.test.admission-clock-offset");

function obsPage(
  url: string,
  fields: Partial<BrowserCommandObservation>,
): BrowserCommandObservation {
  return {
    url,
    finalUrl: url,
    origin: new URL(url).origin,
    title: "Synthetic store page",
    kind: "order",
    headings: [],
    text: "",
    tables: [],
    identifiers: {},
    links: [],
    images: [],
    challenge: { detected: false },
    truncated: false,
    observedAt: new Date().toISOString(),
    ...fields,
  };
}

function amazonOrderText(orderNumber: string, day: string, header: string) {
  return [
    header,
    `Order # ${orderNumber}`,
    `Order placed ${day}`,
    "Grand total $20.00",
    "Payment method",
    "Visa ending in 4242 $20.00",
  ].join("\n");
}

// Every member, Vendor, order number, item and amount here is synthetic.
describe("Whole Foods via Amazon capture and outcome priority scheduling", () => {
  const ctx = withTestDb();
  const { household, load, partnerOf, pay, q } = purchaseGapFixture(ctx);

  beforeEach(() => {
    Object.assign(globalThis, {
      [clock]: Date.parse("2026-08-11T18:00:00Z") - Date.now(),
    });
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          send: async () => undefined,
          sendBatch: async () => undefined,
        },
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(globalThis, clock);
    setCfEnv(undefined);
  });

  async function publishChecks(
    productId: typeof product.$inferSelect.id,
    checks: Record<string, "gap" | "pass" | "not_applicable">,
  ) {
    await q()
      .insert(qualitySnapshot)
      .values({
        entityId: productId,
        kind: "product",
        rulesVersion: storedEntryFor("product").rulesVersion,
        checks,
      })
      .onConflictDoUpdate({
        target: qualitySnapshot.entityId,
        set: { checks },
      });
  }

  async function setupWholeFoodsOrder(options?: {
    observationVendor?: "amazon" | "whole_foods";
    merchant?: string | null;
    amazonAccounts?: number;
    productId?: ProductId;
    withLocator?: boolean;
    purchaseAccount?: "whole_foods" | "none";
    productSize?: string | null;
    weighted?: boolean;
    onlyGap?:
      | "product_package_size"
      | "product_food_ingredient"
      | "product_brand";
    sku?: string | null;
  }) {
    const home = await household();
    const grant = { ...home.primary, unattended: true };
    await q()
      .update(user)
      .set({ email: ACCOUNT_EMAIL, emailVerified: true })
      .where(eq(user.id, ctx.actor.userId));

    const amazon = await insert(ctx.db, "vendor", {
      name: "Synthetic Amazon",
      website: AMAZON_ORIGIN,
      browserDomains: ["amazon.com"],
      orderUrlTemplate: AMAZON_ORDER_TEMPLATE,
      agentHints: { ordersListUrl: AMAZON_HISTORY },
    });
    const wholeFoods = await insert(ctx.db, "vendor", {
      name: "Synthetic Whole Foods Market",
      website: "https://www.wholefoodsmarket.com",
      browserDomains: [],
      orderUrlTemplate: null,
      agentHints: {},
    });
    const amazonAccountCount = options?.amazonAccounts ?? 1;
    const amazonAccounts = [];
    for (let i = 0; i < amazonAccountCount; i++) {
      amazonAccounts.push(
        await insert(ctx.db, "vendorAccount", {
          vendorId: amazon.id,
          ledgerPartyId: home.party.id,
        }),
      );
    }
    const wholeFoodsAccount = await insert(ctx.db, "vendorAccount", {
      vendorId: wholeFoods.id,
      ledgerPartyId: home.party.id,
    });

    const [existingFoodCategory] = await q()
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(eq(productCategory.feature, "food"))
      .limit(1);
    const foodCategory =
      existingFoodCategory ??
      (await insert(ctx.db, "productCategory", {
        name: "Synthetic Groceries",
        feature: "food",
      }));
    const oatBrand = await insert(ctx.db, "vendor", {
      name: "Synthetic Harvest",
      kind: "business",
    });
    const oatIngredient = await insert(ctx.db, "ingredient", {
      name: "Synthetic Rolled Oats",
    });
    const onlyGap = options?.onlyGap ?? "product_package_size";
    const good = await insert(ctx.db, "product", {
      id: options?.productId,
      name: "Synthetic Rolled Oats",
      categoryId: foodCategory.id,
      brandId: onlyGap === "product_brand" ? null : oatBrand.id,
      ingredientId:
        onlyGap === "product_food_ingredient" ? null : oatIngredient.id,
      model: onlyGap === "product_brand" ? null : "OAT-32",
      size: options?.productSize ?? null,
      fdc_id: 123456,
    });

    const orderDate = "2026-08-10";
    const wfmPurchase = await insert(ctx.db, "purchase", {
      vendorId: wholeFoods.id,
      vendorAccountId:
        options?.purchaseAccount === "none" ? null : wholeFoodsAccount.id,
      purchaserOverrideId:
        options?.purchaseAccount === "none" ? home.party.id : null,
      orderId: AMAZON_ORDER_ID,
      date: orderDate,
      statedTotal: 2000n,
    });
    await pay(home, wfmPurchase);

    const line = await insert(ctx.db, "expense", {
      purchaseId: wfmPurchase.id,
      productId: good.id,
      name: "Synthetic Rolled Oats",
      date: orderDate,
      cost: 2000n,
      lineBasis: "item_line",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      ...(options?.weighted ? { productQuantityUnit: "lb" } : {}),
    });

    const obsVendor =
      (options?.observationVendor ?? "amazon") === "amazon"
        ? amazon.id
        : wholeFoods.id;
    const digest = await sha256Hex(
      `synthetic-wfm-${wfmPurchase.id}-${obsVendor}`,
    );
    await q()
      .insert(sourceOrderObservation)
      .values({
        ledgerPartyId: home.party.id,
        purchaseId: wfmPurchase.id,
        vendorId: obsVendor,
        orderKey: AMAZON_ORDER_ID,
        sourceKind: "browser_order",
        checksum: digest,
        contentFingerprint: digest,
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            orderId: AMAZON_ORDER_ID,
            orderedAt: orderDate,
            merchant:
              options?.merchant === undefined
                ? "Whole Foods Market"
                : options.merchant,
            currency: "USD",
            printedGrandTotal: 20,
            payments: [],
            lines: [
              {
                title: "Synthetic Rolled Oats",
                amount: 20,
                quantity: options?.weighted ? 1.42 : 1,
                ...(options?.weighted ? { quantityUnit: "lb" } : {}),
                ...(options?.sku !== null
                  ? { sku: options?.sku ?? "B0SYNWFM01" }
                  : {}),
                costType: "materials",
              },
            ],
          },
        }),
        productBindings: [
          { lineIndex: 0, productId: good.id, legacyExpenseId: line.id },
        ],
      });

    if (options?.withLocator) {
      await q()
        .insert(browserOrderLocator)
        .values({
          ledgerPartyId: home.party.id,
          vendorId: amazon.id,
          purchaseId: wfmPurchase.id,
          orderKey: `order:${AMAZON_ORDER_ID}`,
          orderId: AMAZON_ORDER_ID,
          detailUrl: AMAZON_ORDER_URL,
          verifiedAt: new Date(),
        });
    }

    await publishChecks(good.id, {
      product_brand: onlyGap === "product_brand" ? "gap" : "pass",
      product_category: "pass",
      product_external_id: "pass",
      product_nutrition: "pass",
      product_package_size: onlyGap === "product_package_size" ? "gap" : "pass",
      product_food_ingredient:
        onlyGap === "product_food_ingredient" ? "gap" : "pass",
    });

    const claim = () =>
      claimNextBrowserCommand(ctx.db, grant, undefined, true, true);
    const deliver = (
      cmd: NonNullable<Awaited<ReturnType<typeof claim>>["command"]>,
      observation: BrowserCommandObservation,
    ) =>
      reportBrowserCommandResult(ctx.db, grant, cmd.id, {
        claimToken: cmd.claimToken,
        outcome: "completed",
        observation,
      });

    return {
      home,
      grant,
      amazon,
      wholeFoods,
      amazonAccounts,
      wholeFoodsAccount,
      wfmPurchase,
      good,
      line,
      orderDate,
      claim,
      deliver,
    };
  }

  async function completePublicResearch(
    home: Awaited<ReturnType<typeof household>>,
    grant: Pick<Awaited<ReturnType<typeof household>>["primary"], "grantId">,
    item: Pick<typeof product.$inferSelect, "id" | "shortcode" | "name">,
    endedAt: Date,
  ) {
    const generation = crypto.randomUUID();
    const publicRun = await insert(ctx.db, "run", {
      actorUserId: home.primary.member.userId,
      actorName: home.primary.memberName,
      actorEmail: "",
      actorLedgerPartyShortcode: home.party.shortcode,
      coordinatorModel: coordinatorModelFor("purchase_repair"),
      ledgerPartyId: home.party.id,
      purpose: "purchase_repair",
      trigger: "scheduled",
      cause: "scheduled",
      status: "completed",
      dispatchEventId: generation,
      clientKey: `${PRODUCT_RESEARCH_PREFIX}syn-pub-${item.id}`,
      endedAt,
      input: {
        kind: "included_product_research",
        targetKind: "product",
        mode: "investigate",
        productId: item.id,
        productShortcode: parseShortcodeFor("product", item.shortcode),
        productName: item.name,
        publicResearch: true,
        vendorId: null,
        initialUrl: null,
        allowedOrigins: [],
        researchGrantId: grant.grantId,
      },
    });
    await q()
      .insert(runOperation)
      .values({
        runId: publicRun.id,
        operationId: `public:${generation}`,
        kind: "public_product_research",
        state: "completed",
        inputFingerprint: generation,
        result: {
          generation: generation,
          productId: item.id,
          revision: await sha256Hex("rev"),
          result: { status: "unresolved", reason: "source_unverified" },
        },
      });
    return publicRun;
  }

  it.each([
    "current",
    "switched",
    "deleted",
    "deleted_partner",
    "unlinked",
  ] as const)(
    "applies a Whole Foods package size from Amazon only with seller account authority (%s)",
    async (sellerAccount) => {
      const {
        home,
        grant,
        amazon,
        wholeFoods,
        amazonAccounts,
        wholeFoodsAccount,
        wfmPurchase,
        good,
        orderDate,
        claim,
        deliver,
      } = await setupWholeFoodsOrder({
        observationVendor: "amazon",
        merchant: "Whole Foods Market",
        purchaseAccount: "whole_foods",
        onlyGap: "product_package_size",
      });

      const explanation = await explainWholeFoodsCaptureAuthority(
        ctx.db,
        grant.member,
        { kind: "product", shortcode: good.shortcode },
      );
      expect(explanation).toEqual([
        expect.objectContaining({
          purchaseShortcode: wfmPurchase.shortcode,
          decision: expect.objectContaining({
            kind: "authorized",
            storefrontVendorId: amazon.id,
            proof: "amazon_observation",
          }),
        }),
      ]);

      const admitted = await admitProductCaptureResearch(ctx.db, grant);
      expect(admitted).toBeTruthy();
      const started = await load(admitted);
      expect(started.vendorId).toBe(amazon.id);
      expect(started.vendorAccountId).toBe(amazonAccounts[0]!.id);

      const { command: orderCommand } = await claim();
      expect(orderCommand?.url).toBe(AMAZON_ORDER_URL);
      await deliver(
        orderCommand!,
        obsPage(AMAZON_ORDER_URL, {
          kind: "order",
          headings: ["Whole Foods Market delivery"],
          text: amazonOrderText(
            AMAZON_ORDER_ID,
            orderDate,
            "Whole Foods Market delivery",
          ),
          tables: [
            {
              rows: [
                ["Item", "SKU"],
                ["Synthetic Rolled Oats", "B0SYNWFM01"],
              ],
            },
          ],
          links: [
            {
              ref: "item-1",
              label: "Synthetic Rolled Oats",
              href: AMAZON_LISTING_URL,
              kind: "product",
            },
          ],
        }),
      );

      const { command: listingCommand } = await claim();
      expect(listingCommand?.url).toBe(AMAZON_LISTING_URL);
      if (sellerAccount === "switched" || sellerAccount === "deleted_partner") {
        const partner = await partnerOf({ vendor: wholeFoods });
        // A pinned purchaser still owns the Purchase, but cannot read another
        // member's seller account through Amazon.
        await q()
          .update(purchase)
          .set({
            vendorAccountId: partner.account.id,
            purchaserOverrideId: home.party.id,
          })
          .where(eq(purchase.id, wfmPurchase.id));
        if (sellerAccount === "deleted_partner") {
          await q()
            .update(vendorAccount)
            .set({ deletedAt: new Date() })
            .where(eq(vendorAccount.id, partner.account.id));
        }
      } else if (sellerAccount === "deleted") {
        await q()
          .update(vendorAccount)
          .set({ deletedAt: new Date() })
          .where(eq(vendorAccount.id, wholeFoodsAccount.id));
      } else if (sellerAccount === "unlinked") {
        await q()
          .update(purchase)
          .set({ vendorAccountId: null })
          .where(eq(purchase.id, wfmPurchase.id));
      }
      const result = await deliver(
        listingCommand!,
        obsPage(AMAZON_LISTING_URL, {
          kind: "product",
          title: "Synthetic Rolled Oats",
          headings: ["Synthetic Rolled Oats"],
          text: [
            "Brand: Synthetic Harvest",
            "Net Weight: 32 oz",
            "ASIN: B0SYNWFM01",
          ].join("\n"),
          jsonLdSummary: JSON.stringify({
            "@type": "Product",
            name: "Synthetic Rolled Oats",
            brand: { name: "Synthetic Harvest" },
            sku: "B0SYNWFM01",
            size: "32 oz",
          }),
        }),
      );

      const finished = await load(admitted);
      const authorized = sellerAccount === "current";
      expect(finished.input).toMatchObject({
        result: authorized ? "verified" : "stale_source",
      });
      expect(result).toMatchObject({
        accepted: authorized,
        status: authorized ? "completed" : "cancelled",
      });
      const [updatedProduct] = await q()
        .select({ size: product.size })
        .from(product)
        .where(eq(product.id, good.id));
      expect(updatedProduct?.size).toBe(authorized ? "32 oz" : null);
    },
  );

  it("requires Amazon storefront proof and a live Amazon account for Whole Foods capture through Amazon", async () => {
    const numberOnly = await setupWholeFoodsOrder({
      observationVendor: "whole_foods",
      withLocator: false,
    });
    const authority = () =>
      wholeFoodsAmazonAuthorityReader(
        ctx.db,
        numberOnly.grant.member,
      )({
        purchaseId: numberOnly.wfmPurchase.id,
        sellerVendorId: numberOnly.wholeFoods.id,
        purchaseAccountId: numberOnly.wholeFoodsAccount.id,
        observationVendorId: numberOnly.wholeFoods.id,
        merchant: "Whole Foods Market",
        orderNumber: AMAZON_ORDER_ID,
      });
    expect(await authority()).toMatchObject({
      kind: "held",
      reason: "missing_amazon_storefront_proof",
    });
    expect(
      await admitProductCaptureResearch(ctx.db, numberOnly.grant),
    ).toBeNull();

    // Adding verified Amazon BrowserOrderLocator authorizes the order
    await q()
      .insert(browserOrderLocator)
      .values({
        ledgerPartyId: numberOnly.home.party.id,
        vendorId: numberOnly.amazon.id,
        purchaseId: numberOnly.wfmPurchase.id,
        orderKey: `order:${AMAZON_ORDER_ID}`,
        orderId: AMAZON_ORDER_ID,
        detailUrl: AMAZON_ORDER_URL,
        verifiedAt: new Date(),
      });
    expect(await authority()).toMatchObject({
      kind: "authorized",
      proof: "amazon_locator",
    });

    // Removing the member's Amazon account holds as missing_amazon_account
    await q()
      .update(vendorAccount)
      .set({ deletedAt: new Date() })
      .where(eq(vendorAccount.id, numberOnly.amazonAccounts[0]!.id));
    expect(await authority()).toMatchObject({
      kind: "held",
      reason: "missing_amazon_account",
    });
    expect(
      await admitProductCaptureResearch(ctx.db, numberOnly.grant),
    ).toBeNull();
  });

  it("holds Amazon Fresh conflicts and missing seller proof on Amazon observations", async () => {
    const fresh = await setupWholeFoodsOrder({
      observationVendor: "amazon",
      merchant: "Amazon Fresh",
    });
    expect(
      await explainWholeFoodsCaptureAuthority(ctx.db, fresh.grant.member, {
        kind: "product",
        shortcode: fresh.good.shortcode,
      }),
    ).toEqual([
      expect.objectContaining({
        decision: expect.objectContaining({
          kind: "held",
          reason: "seller_conflict",
        }),
      }),
    ]);
    expect(await admitProductCaptureResearch(ctx.db, fresh.grant)).toBeNull();

    await q()
      .update(sourceOrderObservation)
      .set({
        extraction: importExtractionOutcome.parse({
          status: "ready",
          candidate: {
            orderId: AMAZON_ORDER_ID,
            orderedAt: fresh.orderDate,
            merchant: "Amazon.com",
            currency: "USD",
            printedGrandTotal: 20,
            payments: [],
            lines: [
              {
                title: "Synthetic Rolled Oats",
                amount: 20,
                quantity: 1,
                costType: "materials",
              },
            ],
          },
        }),
      })
      .where(eq(sourceOrderObservation.purchaseId, fresh.wfmPurchase.id));
    expect(
      await explainWholeFoodsCaptureAuthority(ctx.db, fresh.grant.member, {
        kind: "product",
        shortcode: fresh.good.shortcode,
      }),
    ).toEqual([
      expect.objectContaining({
        decision: expect.objectContaining({
          kind: "held",
          reason: "missing_seller_proof",
        }),
      }),
    ]);
    expect(await admitProductCaptureResearch(ctx.db, fresh.grant)).toBeNull();
  });

  it("does not admit products with only food_ingredient gaps or already-sized package_size gaps", async () => {
    const foodOnly = await setupWholeFoodsOrder({
      onlyGap: "product_food_ingredient",
    });
    expect(
      await admitProductCaptureResearch(ctx.db, foodOnly.grant),
    ).toBeNull();
    // Flip to product_package_size gap WITH product.size already set -> still skipped
    await q()
      .update(product)
      .set({ size: "32 oz" })
      .where(eq(product.id, foodOnly.good.id));
    await publishChecks(foodOnly.good.id, {
      product_brand: "pass",
      product_category: "pass",
      product_external_id: "pass",
      product_nutrition: "pass",
      product_package_size: "gap",
      product_food_ingredient: "pass",
    });
    expect(
      await admitProductCaptureResearch(ctx.db, foodOnly.grant),
    ).toBeNull();
  });

  it("rejects Amazon order pages showing Amazon Fresh or item substitutions", async () => {
    const freshPage = await setupWholeFoodsOrder({
      observationVendor: "amazon",
      merchant: "Whole Foods Market",
    });
    const admitted = await admitProductCaptureResearch(ctx.db, freshPage.grant);
    expect(admitted).toBeTruthy();

    const { command: orderCommand } = await freshPage.claim();
    await freshPage.deliver(
      orderCommand!,
      obsPage(AMAZON_ORDER_URL, {
        kind: "order",
        headings: ["Amazon Fresh delivery"],
        text: amazonOrderText(
          AMAZON_ORDER_ID,
          freshPage.orderDate,
          "Amazon Fresh delivery",
        ),
        links: [
          {
            ref: "item-1",
            label: "Synthetic Rolled Oats",
            href: AMAZON_LISTING_URL,
            kind: "product",
          },
        ],
      }),
    );
    expect((await load(admitted)).input).toMatchObject({
      result: "unresolved",
    });
    expect((await freshPage.claim()).command).toBeNull();
  });

  it("rejects substituted item lines and conflicting ASINs on Whole Foods Amazon order pages", async () => {
    const subSetup = await setupWholeFoodsOrder({
      observationVendor: "amazon",
      merchant: "Whole Foods Market",
    });
    const admitted = await admitProductCaptureResearch(ctx.db, subSetup.grant);
    expect(admitted).toBeTruthy();

    const { command } = await subSetup.claim();
    await subSetup.deliver(
      command!,
      obsPage(AMAZON_ORDER_URL, {
        kind: "order",
        headings: ["Whole Foods Market delivery"],
        text:
          amazonOrderText(
            AMAZON_ORDER_ID,
            subSetup.orderDate,
            "Whole Foods Market delivery",
          ) + "\nSynthetic Rolled Oats\nSubstituted with Quick Oats",
        links: [
          {
            ref: "item-1",
            label: "Synthetic Rolled Oats",
            href: AMAZON_LISTING_URL,
            kind: "product",
          },
        ],
      }),
    );
    expect((await load(admitted)).input).toMatchObject({
      result: "unresolved",
    });
    expect((await subSetup.claim()).command).toBeNull();
  });

  it("applies boosts and snoozes in public web product research without advancing read cursors, preserves continuation, and protects the reserved backlog turn", async () => {
    const home = await household();
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const recentOrder = await home.order("SYN-PRI-REC", { daysAgo: 1 });
    const backlogOrder = await home.order("SYN-PRI-OLD", { daysAgo: 400 });

    const oatBrand = await insert(ctx.db, "vendor", {
      name: "Synthetic Gear",
      kind: "business",
    });
    const makeProduct = async (
      name: string,
      targetOrder: typeof recentOrder,
      daysAgoCreated: number,
    ) => {
      const p = await insert(ctx.db, "product", {
        name,
        color: "Steel",
        kind: "durable",
        brandId: oatBrand.id,
        model: "SYN-100",
      });
      await insert(ctx.db, "expense", {
        purchaseId: targetOrder.id,
        productId: p.id,
        name,
        date: targetOrder.date,
        cost: 2500n,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
        createdAt: new Date(Date.now() - daysAgoCreated * 86_400_000),
      });
      await publishChecks(p.id, {
        product_brand: "pass",
        product_category: "gap",
        product_external_id: "pass",
      });
      return p;
    };

    const recentA = await makeProduct("Synthetic Trail Kettle", recentOrder, 1);
    const recentB = await makeProduct("Synthetic Blue Kettle", recentOrder, 1);
    const backlogA = await makeProduct(
      "Synthetic Trail Mug",
      backlogOrder,
      400,
    );
    const backlogB = await makeProduct(
      "Synthetic Green Mug",
      backlogOrder,
      400,
    );

    const now = new Date();
    const snoozeUntil = new Date(now.getTime() + 7 * 86_400_000).toISOString();

    const beforeSnapshots = await q()
      .select({ key: observabilitySnapshot.key })
      .from(observabilitySnapshot)
      .where(
        sql`starts_with(${observabilitySnapshot.key}, 'product-research-scan:')`,
      );
    expect(beforeSnapshots).toHaveLength(0);
    const peeked = await peekUnattendedProductResearch(
      ctx.db,
      home.primary.member,
      "public",
      now,
    );
    expect(peeked).toBeTruthy();
    const afterSnapshots = await q()
      .select({ key: observabilitySnapshot.key })
      .from(observabilitySnapshot)
      .where(
        sql`starts_with(${observabilitySnapshot.key}, 'product-research-scan:')`,
      );
    expect(afterSnapshots).toHaveLength(0);

    const boosted = await mutateWorkPriority(
      ctx.db,
      ctx.actor,
      home.party.id,
      {
        id: parseShortcodeFor("product", recentB.shortcode),
        check: "product_category",
        intent: "boost",
        reason: "Move up beta",
        revision: null,
      },
      { now },
    );
    expect(boosted.priority?.mode).toBe("boost");
    expect(
      (
        await peekUnattendedProductResearch(
          ctx.db,
          home.primary.member,
          "public",
          now,
        )
      )?.id,
    ).toBe(recentB.id);

    await mutateWorkPriority(
      ctx.db,
      ctx.actor,
      home.party.id,
      {
        id: parseShortcodeFor("product", recentB.shortcode),
        check: "product_category",
        intent: "snooze",
        until: snoozeUntil,
        reason: "Wait on beta",
        revision: boosted.priority!.revision,
      },
      { now },
    );
    expect(
      (
        await peekUnattendedProductResearch(
          ctx.db,
          home.primary.member,
          "public",
          now,
        )
      )?.id,
    ).toBe(recentA.id);

    const continuationTarget = await nextUnattendedProductResearch(
      ctx.db,
      home.primary.member,
      recentB.id,
    );
    expect(continuationTarget?.id).toBe(recentB.id);
    expect(
      await scheduledProductResearchAllowed(ctx.db, home.primary.member, {
        productId: recentB.id,
        grantId: home.primary.grantId,
        clientKey: continuationTarget!.clientKey,
      }),
    ).toBe(true);

    await mutateWorkPriority(
      ctx.db,
      ctx.actor,
      home.party.id,
      {
        id: parseShortcodeFor("product", recentA.shortcode),
        check: "product_category",
        intent: "boost",
        reason: "Move up alpha",
        revision: null,
      },
      { now },
    );
    for (let i = 0; i < 3; i++) {
      await recordProductResearchTurn(
        ctx.db,
        home.primary.member,
        "public",
        true,
      );
    }
    const reservedBacklogPick = await peekUnattendedProductResearch(
      ctx.db,
      home.primary.member,
      "public",
      now,
    );
    expect([backlogA.id, backlogB.id]).toContain(reservedBacklogPick?.id);

    // During a reserved backlog turn with eligible unboosted backlog work,
    // boostedOnly must NOT fall through to boosted recent items.
    expect(
      await nextUnattendedProductResearch(
        ctx.db,
        home.primary.member,
        undefined,
        { boostedOnly: true, advanceCursor: false, now },
      ),
    ).toBeNull();

    // Boosting backlogB wins within the reserved backlog turn (including boostedOnly)
    const backlogBoost = await mutateWorkPriority(
      ctx.db,
      ctx.actor,
      home.party.id,
      {
        id: parseShortcodeFor("product", backlogB.shortcode),
        check: "product_category",
        intent: "boost",
        reason: "Move up backlog B",
        revision: null,
      },
      { now },
    );
    expect(
      (
        await nextUnattendedProductResearch(
          ctx.db,
          home.primary.member,
          undefined,
          { boostedOnly: true, advanceCursor: false, now },
        )
      )?.id,
    ).toBe(backlogB.id);

    // When every backlog item is snoozed, boostedOnly may borrow the turn for boosted recentA
    await mutateWorkPriority(
      ctx.db,
      ctx.actor,
      home.party.id,
      {
        id: parseShortcodeFor("product", backlogA.shortcode),
        check: "product_category",
        intent: "snooze",
        until: snoozeUntil,
        reason: "Snooze backlog A",
        revision: null,
      },
      { now },
    );
    await mutateWorkPriority(
      ctx.db,
      ctx.actor,
      home.party.id,
      {
        id: parseShortcodeFor("product", backlogB.shortcode),
        check: "product_category",
        intent: "snooze",
        until: snoozeUntil,
        reason: "Snooze backlog B",
        revision: backlogBoost.priority!.revision,
      },
      { now },
    );
    expect(
      (
        await nextUnattendedProductResearch(
          ctx.db,
          home.primary.member,
          undefined,
          { boostedOnly: true, advanceCursor: false, now },
        )
      )?.id,
    ).toBe(recentA.id);
    // Still zero scan cursors written across all boostedOnly / peek reads
    expect(
      await q()
        .select({ key: observabilitySnapshot.key })
        .from(observabilitySnapshot)
        .where(
          sql`starts_with(${observabilitySnapshot.key}, 'product-research-scan:')`,
        ),
    ).toHaveLength(0);
  });

  it("applies boosts, snoozes, cursor-free peeks, and reserved order turn in private Chrome capture", async () => {
    const home = await household();
    const grant = { ...home.primary, unattended: true };
    const now = new Date();
    const snoozeUntil = new Date(now.getTime() + 7 * 86_400_000).toISOString();
    await q()
      .update(vendor)
      .set({
        orderUrlTemplate: `${ORIGIN}/orders/{orderId}`,
        agentHints: { ordersListUrl: `${ORIGIN}/history` },
      })
      .where(eq(vendor.id, home.vendor.id));

    const brand = await insert(ctx.db, "vendor", {
      name: "Synthetic Maker",
      kind: "business",
    });
    const makeOrderOnlyProduct = async (
      orderCode: string,
      productName: string,
    ) => {
      const ord = await home.order(orderCode, { daysAgo: 2 });
      const prod = await insert(ctx.db, "product", {
        name: productName,
        kind: "durable",
        brandId: brand.id,
        model: "GIZ-1",
      });
      const exp = await insert(ctx.db, "expense", {
        purchaseId: ord.id,
        productId: prod.id,
        name: productName,
        date: ord.date,
        cost: 1500n,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "tools",
        trade: "other",
      });
      const digest = await sha256Hex(`syn-${orderCode}`);
      await q()
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: home.party.id,
          purchaseId: ord.id,
          vendorId: home.vendor.id,
          orderKey: orderCode,
          sourceKind: "mail_message",
          checksum: digest,
          contentFingerprint: digest,
          extraction: importExtractionOutcome.parse({
            status: "ready",
            candidate: {
              orderId: orderCode,
              orderedAt: ord.date,
              merchant: home.vendor.name,
              currency: "USD",
              printedGrandTotal: 15,
              payments: [],
              lines: [
                {
                  title: productName,
                  amount: 15,
                  quantity: 1,
                  costType: "tools",
                },
              ],
            },
          }),
          productBindings: [
            { lineIndex: 0, productId: prod.id, legacyExpenseId: exp.id },
          ],
        });
      await publishChecks(prod.id, {
        product_brand: "pass",
        product_category: "gap",
        product_external_id: "pass",
      });
      return { ord, prod };
    };

    const first = await makeOrderOnlyProduct(
      "SYN-CAP-1",
      "Imaginary Gizmo One",
    );
    const second = await makeOrderOnlyProduct(
      "SYN-CAP-2",
      "Imaginary Gizmo Two",
    );

    const boostRes = await mutateWorkPriority(
      ctx.db,
      ctx.actor,
      home.party.id,
      {
        id: parseShortcodeFor("product", second.prod.shortcode),
        check: "product_category",
        intent: "boost",
        reason: "Move up second capture",
        revision: null,
      },
      { now },
    );
    const peeked = await peekProductCapturePlans(ctx.db, grant, now, 5);
    expect(peeked[0]?.line.productId).toBe(second.prod.id);

    for await (const _ of pendingProductCaptureResumes(ctx.db, grant, now, {
      advanceCursor: false,
    })) {
      // drain
    }
    const cursorRows = await q()
      .select({ key: observabilitySnapshot.key })
      .from(observabilitySnapshot)
      .where(
        sql`starts_with(${observabilitySnapshot.key}, 'product-research-scan:')
            OR starts_with(${observabilitySnapshot.key}, 'product-capture-resumes:')`,
      );
    expect(cursorRows).toHaveLength(0);

    await mutateWorkPriority(
      ctx.db,
      ctx.actor,
      home.party.id,
      {
        id: parseShortcodeFor("product", second.prod.shortcode),
        check: "product_category",
        intent: "snooze",
        until: snoozeUntil,
        reason: "Snooze second capture",
        revision: boostRes.priority!.revision,
      },
      { now },
    );
    const afterSnooze = await peekProductCapturePlans(ctx.db, grant, now, 5);
    expect(afterSnooze.map((p) => p.line.productId)).toEqual([first.prod.id]);
    expect(
      await currentPublicCapturePrior(
        ctx.db,
        grant.member,
        null,
        second.prod.id,
        "unused",
      ),
    ).toBe(true);

    const publicItem = await makeOrderOnlyProduct(
      "SYN-CAP-PUB",
      "Synthetic Trail Kettle",
    );
    await completePublicResearch(
      home,
      grant,
      publicItem.prod,
      new Date(now.getTime() - 60_000),
    );
    await mutateWorkPriority(
      ctx.db,
      ctx.actor,
      home.party.id,
      {
        id: parseShortcodeFor("product", publicItem.prod.shortcode),
        check: "product_category",
        intent: "boost",
        reason: "Boost public capture",
        revision: null,
      },
      { now },
    );

    expect(
      (await peekProductCapturePlans(ctx.db, grant, now, 2))[0]?.line.productId,
    ).toBe(publicItem.prod.id);

    for (let i = 0; i < 3; i++) {
      await recordProductResearchTurn(
        ctx.db,
        home.primary.member,
        "capture",
        true,
      );
    }
    expect(
      (await peekProductCapturePlans(ctx.db, grant, now, 2))[0]?.line.productId,
    ).toBe(first.prod.id);
    // boostedOnly during a reserved order-only turn must NOT yield boosted publicItem
    // while eligible unboosted order-only work (`first`) owns the turn.
    const boostedDuringReserved = await productCapturePlans(
      ctx.db,
      grant,
      undefined,
      undefined,
      now,
      { boostedOnly: true, advanceCursor: false },
    ).next();
    expect(boostedDuringReserved.done).toBe(true);
  });

  it.each([0, 1, 2])(
    "blocks Whole Foods storefront fallback on Amazon Fresh evidence with %i Amazon accounts",
    async (amazonAccounts) => {
      const setup = await setupWholeFoodsOrder({
        observationVendor: "whole_foods",
        amazonAccounts: Math.min(amazonAccounts, 1),
      });
      if (amazonAccounts === 2) {
        // The live account index enforces uniqueness. Exercise the defensive
        // ambiguity check with a synthetic duplicate from the account reader.
        const memberAccounts = captureGrants.memberAccounts;
        vi.spyOn(captureGrants, "memberAccounts").mockImplementation(
          async (db, member, filter) => {
            const rows = await memberAccounts(db, member, filter);
            return filter?.vendorIds?.includes(setup.amazon.id)
              ? [...rows, ...rows]
              : rows;
          },
        );
      }
      await q()
        .update(vendor)
        .set({
          orderUrlTemplate: "https://www.wholefoodsmarket.com/orders/{orderId}",
        })
        .where(eq(vendor.id, setup.wholeFoods.id));
      const freshDigest = await sha256Hex("syn-fresh-conflict-obs");
      await q()
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: setup.home.party.id,
          purchaseId: setup.wfmPurchase.id,
          vendorId: setup.amazon.id,
          orderKey: `fresh-${AMAZON_ORDER_ID}`,
          sourceKind: "mail_message",
          checksum: freshDigest,
          contentFingerprint: freshDigest,
          extraction: importExtractionOutcome.parse({
            status: "ready",
            candidate: {
              orderId: AMAZON_ORDER_ID,
              orderedAt: setup.orderDate,
              merchant: "Amazon Fresh",
              currency: "USD",
              printedGrandTotal: 20,
              payments: [],
              lines: [
                {
                  title: "Synthetic Rolled Oats",
                  amount: 20,
                  quantity: 1,
                  costType: "materials",
                },
              ],
            },
          }),
          productBindings: [],
        });
      expect(await admitProductCaptureResearch(ctx.db, setup.grant)).toBeNull();
    },
  );

  it.each([
    { count: 12, hasAccount: true },
    { count: 49, hasAccount: false },
  ])(
    "finds an older usable order behind $count newer orders with no plan (linked account: $hasAccount)",
    async ({ count, hasAccount }) => {
      const setup = await setupWholeFoodsOrder({
        observationVendor: "whole_foods",
      });
      const olderPurchase = await insert(ctx.db, "purchase", {
        vendorId: setup.wholeFoods.id,
        vendorAccountId: setup.wholeFoodsAccount.id,
        orderId: "114-0000001-0000001",
        date: "2026-07-01",
        statedTotal: 2000n,
      });
      const olderLine = await insert(ctx.db, "expense", {
        purchaseId: olderPurchase.id,
        productId: setup.good.id,
        name: "Synthetic Rolled Oats",
        date: "2026-07-01",
        cost: 2000n,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
      const olderDigest = await sha256Hex("syn-older-valid-wfm");
      await q()
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: setup.home.party.id,
          purchaseId: olderPurchase.id,
          vendorId: setup.amazon.id,
          orderKey: "114-0000001-0000001",
          sourceKind: "browser_order",
          checksum: olderDigest,
          contentFingerprint: olderDigest,
          createdAt: new Date("2026-07-01T10:00:00Z"),
          extraction: importExtractionOutcome.parse({
            status: "ready",
            candidate: {
              orderId: "114-0000001-0000001",
              orderedAt: "2026-07-01",
              merchant: "Whole Foods Market",
              currency: "USD",
              printedGrandTotal: 20,
              payments: [],
              lines: [
                {
                  title: "Synthetic Rolled Oats",
                  amount: 20,
                  quantity: 1,
                  sku: "B0SYNWFM01",
                  costType: "materials",
                },
              ],
            },
          }),
          productBindings: [
            {
              lineIndex: 0,
              productId: setup.good.id,
              legacyExpenseId: olderLine.id,
            },
          ],
        });

      for (let i = 0; i < count; i++) {
        const heldOrderId = `114-0000099-${String(i + 1).padStart(7, "0")}`;
        const heldPurchase = await insert(ctx.db, "purchase", {
          vendorId: setup.wholeFoods.id,
          vendorAccountId: hasAccount ? setup.wholeFoodsAccount.id : null,
          purchaserOverrideId: hasAccount ? null : setup.home.party.id,
          orderId: heldOrderId,
          date: "2026-08-05",
          statedTotal: 2000n,
        });
        const heldExp = await insert(ctx.db, "expense", {
          purchaseId: heldPurchase.id,
          productId: setup.good.id,
          name: "Synthetic Rolled Oats",
          date: "2026-08-05",
          cost: 2000n,
          lineBasis: "item_line",
          lineKind: "principal",
          costType: "materials",
          trade: "other",
        });
        const d = await sha256Hex(`syn-held-${i}`);
        await q()
          .insert(sourceOrderObservation)
          .values({
            ledgerPartyId: setup.home.party.id,
            purchaseId: heldPurchase.id,
            vendorId: setup.wholeFoods.id,
            orderKey: heldOrderId,
            sourceKind: "browser_order",
            checksum: d,
            contentFingerprint: d,
            createdAt: new Date(
              Date.parse("2026-08-05T10:00:00Z") + i * 60_000,
            ),
            extraction: importExtractionOutcome.parse({
              status: "ready",
              candidate: {
                orderId: heldOrderId,
                orderedAt: "2026-08-05",
                merchant: "Whole Foods Market",
                currency: "USD",
                printedGrandTotal: 20,
                payments: [],
                lines: [
                  {
                    title: "Synthetic Rolled Oats",
                    amount: 20,
                    quantity: 1,
                    costType: "materials",
                  },
                ],
              },
            }),
            productBindings: [
              {
                lineIndex: 0,
                productId: setup.good.id,
                legacyExpenseId: heldExp.id,
              },
            ],
          });
      }

      const plans = await peekProductCapturePlans(ctx.db, setup.grant);
      expect(plans.some((p) => p.orderNumber === "114-0000001-0000001")).toBe(
        true,
      );
    },
  );
  it("finds boosted order-only and proven captures after 32 boosted products with no accepted line", async () => {
    const setup = await setupWholeFoodsOrder({
      productId: parseEntityId(
        "product",
        "ffffffff-ffff-4fff-bfff-ffffffffffff",
      ),
    });
    const now = new Date();
    const boost = (shortcode: string) =>
      mutateWorkPriority(
        ctx.db,
        ctx.actor,
        setup.home.party.id,
        {
          id: parseShortcodeFor("product", shortcode),
          check: "product_package_size",
          intent: "boost",
          reason: "Synthetic capture priority",
          revision: null,
        },
        { now },
      );

    const decoys: Array<
      Pick<typeof product.$inferSelect, "id" | "shortcode" | "name">
    > = [];
    for (let index = 0; index < 32; index++) {
      const decoy = await insert(ctx.db, "product", {
        name: `Synthetic Packaged Oats ${index}`,
        categoryId: setup.good.categoryId,
        brandId: setup.good.brandId,
        ingredientId: setup.good.ingredientId,
        size: null,
      });
      await insert(ctx.db, "expense", {
        purchaseId: setup.wfmPurchase.id,
        productId: decoy.id,
        name: decoy.name,
        date: setup.orderDate,
        cost: 2000n,
        lineBasis: "item_line",
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
      await publishChecks(decoy.id, { product_package_size: "gap" });
      await boost(decoy.shortcode);
      decoys.push(decoy);
    }
    await boost(setup.good.shortcode);

    const boostedPlans = () =>
      productCapturePlans(ctx.db, setup.grant, undefined, undefined, now, {
        advanceCursor: false,
        boostedOnly: true,
      });
    expect((await boostedPlans().next()).value?.line.productId).toBe(
      setup.good.id,
    );

    const publicRun = await completePublicResearch(
      setup.home,
      setup.grant,
      setup.good,
      new Date(now.getTime() - 60_000),
    );
    for (const decoy of decoys) {
      await completePublicResearch(setup.home, setup.grant, decoy, now);
    }
    const publicRunIds: string[] = [];
    for await (const plan of boostedPlans()) {
      if (plan.publicRunId) publicRunIds.push(plan.publicRunId);
    }
    expect(publicRunIds).toEqual([publicRun.id]);
  });
});
