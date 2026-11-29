import {
  sourceObservationColumns,
  sourceObservationFrom,
} from "~/server/domains/transaction-import/repo/source-observation-state";
import { createPostgresPool } from "../postgres-pool";
import { makeMcpCaller } from "./mcp-caller";
import { attachRecorder } from "playwright-recorder-plus";
import { buildActorContext } from "@cubby/schemas/context";
import { inventoryCreatePayloadData } from "@cubby/schemas/inventory";
import {
  commitPurchaseImportOut,
  preparePurchaseImportOut,
} from "@cubby/schemas/purchase-import";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { testUserId } from "@cubby/schemas/testing";
import { chromium, expect as baseExpect, request } from "@playwright/test";
import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type Pool } from "pg";
import { z } from "zod";

import type { Database } from "~/server/db";

import { publishProductPair } from "~/server/domains/product/repo/match/product-match-candidate";
import { financialAccount, sourceTransactionRecord } from "~/server/db/schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { recordSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-transaction-record";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  buildKernelContext,
  type KernelContext,
  buildScenarioDatabase,
  createFixtureWithContext,
} from "./context";
import { buildEntity } from "../factories/build";

// Recorded browser steps use the same assertion budget as HD Playwright runs.
const expect = baseExpect.configure({ timeout: 15_000 });
const photoName = "Synthetic Gray Crew Shirt";
const purchaseName = "Synthetic Heather Crew Tee";
const orderId = "111-2222222-3333333";
const matchEvidence =
  "The synthetic order's gray crew tee matches the photographed shirt and its label; the vendor Product has the purchase history.";

type ScenarioInput = {
  databaseURL: string;
  origin: string;
  artifacts: string;
  userId: string;
};

const syntheticOrder = z.object({
  orderNumber: z.string(),
  orderDate: z.iso.datetime(),
  seller: z.object({ name: z.string() }),
  priceCurrency: z.literal("USD"),
  price: z.number(),
  paymentMethodId: z.string(),
  orderStatus: z.string(),
});
const syntheticProduct = z.object({
  name: z.string(),
  url: z.url(),
  offers: z.object({ price: z.number(), priceCurrency: z.literal("USD") }),
});

async function readSyntheticRetailerEvidence() {
  const fixture = (name: string) =>
    new URL(`../../tests/e2e/fixtures/${name}`, import.meta.url);
  const orderPage = fixture("synthetic-retailer-order.html");
  const productPage = fixture("synthetic-retailer-product.html");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(orderPage.href);
    const order = syntheticOrder.parse(
      JSON.parse(
        (await page
          .locator('script[type="application/ld+json"]')
          .textContent()) ?? "",
      ),
    );
    const orderUrl = await page
      .locator('link[rel="canonical"]')
      .getAttribute("href");
    await page.goto(productPage.href);
    const product = syntheticProduct.parse(
      JSON.parse(
        (await page
          .locator('script[type="application/ld+json"]')
          .textContent()) ?? "",
      ),
    );
    if (
      !orderUrl ||
      order.orderNumber !== orderId ||
      product.name !== purchaseName ||
      order.price !== product.offers.price
    )
      throw new Error("Synthetic retailer pages disagree about the order");
    const sourceChecksum = createHash("sha256")
      .update(readFileSync(orderPage))
      .digest("hex");
    const evidenceChecksum = createHash("sha256")
      .update(readFileSync(orderPage))
      .update(readFileSync(productPage))
      .digest("hex");
    return { order, product, orderUrl, sourceChecksum, evidenceChecksum };
  } finally {
    await browser.close();
  }
}

async function readConvergenceFacts(
  pool: Pool,
  photoProductId: string,
  purchaseProductId: string,
) {
  const [products, inventory, expenses, attachments, purchases, settlements] =
    await Promise.all([
      pool.query<{ id: string; shortcode: string; deletedAt: Date | null }>(
        `SELECT id, shortcode, "deletedAt" FROM "Product" WHERE shortcode = ANY($1::text[])`,
        [[photoProductId, purchaseProductId]],
      ),
      pool.query<{
        productId: string;
        amount: { value: number; unit: string };
      }>(
        `SELECT "productId", jsonb_build_object('value', "amountValue", 'unit', "amountUnit") AS amount FROM "InventoryEntry"
       WHERE "productId" IN (SELECT id FROM "Product" WHERE shortcode = ANY($1::text[]))
         AND "deletedAt" IS NULL`,
        [[photoProductId, purchaseProductId]],
      ),
      pool.query<{ productId: string; cost: string; purchaseId: string }>(
        `SELECT e."productId", (e."costMinor"::float8 / 100)::text AS cost, p.shortcode AS "purchaseId"
       FROM "Expense" e JOIN "Purchase" p ON p.id = e."purchaseId"
       WHERE p."orderId" = $1 AND e."deletedAt" IS NULL`,
        [orderId],
      ),
      pool.query<{
        imageId: string;
        entityId: string;
        purpose: string | null;
      }>(
        `SELECT i.shortcode AS "imageId", a."entityId", a.purpose
       FROM "EntityAttachment" a JOIN "Image" i ON i.id = a."imageId"
       WHERE a."entityId" IN (SELECT id FROM "Product" WHERE shortcode = ANY($1::text[]))
         AND a."deletedAt" IS NULL`,
        [[photoProductId, purchaseProductId]],
      ),
      pool.query<{ id: string; shortcode: string; statedTotal: string }>(
        `SELECT id, shortcode, "statedTotal"::text AS "statedTotal" FROM "Purchase"
       WHERE "orderId" = $1 AND "deletedAt" IS NULL`,
        [orderId],
      ),
      pool.query<{
        shortcode: string;
        purchaseId: string;
        amount: string;
        allocatedAmount: string;
        postedDate: string;
        transactionDate: string | null;
        sourceRefs: { source: string; externalId: string }[];
      }>(
        `SELECT t.shortcode, a."purchaseId", (t."amountMinor"::float8 / 100)::text AS amount,
              (a."amountMinor"::float8 / 100)::text AS "allocatedAmount", t."postedDate",
              t."transactionDate",
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object('source', x.source, 'externalId', x.value)
                  ORDER BY x.source, x.value)
                FROM "FinancialEvidenceAlias" x
                WHERE x."historicalTransactionId" = t.id AND x."deletedAt" IS NULL
              ), '[]'::jsonb) AS "sourceRefs"
       FROM "FinancialTransaction" t
       JOIN "FinancialTransactionAllocation" a ON a."transactionId" = t.id
       JOIN "Purchase" p ON p.id = a."purchaseId"
       WHERE p."orderId" = $1 AND t."deletedAt" IS NULL AND a."deletedAt" IS NULL`,
        [orderId],
      ),
    ]);
  return {
    products: products.rows,
    inventory: inventory.rows,
    expenses: expenses.rows,
    attachments: attachments.rows,
    purchases: purchases.rows,
    settlements: settlements.rows,
  };
}

type ConvergenceFacts = Awaited<ReturnType<typeof readConvergenceFacts>>;

function assertStatementSettlement(facts: ConvergenceFacts): void {
  if (
    facts.purchases.length !== 1 ||
    Number(facts.purchases[0]?.statedTotal) !== 29.99 ||
    facts.expenses[0]?.purchaseId !== facts.purchases[0]?.shortcode ||
    facts.settlements.length !== 1 ||
    facts.settlements[0]?.purchaseId !== facts.purchases[0]?.id ||
    Number(facts.settlements[0]?.amount) !== 29.99 ||
    Number(facts.settlements[0]?.allocatedAmount) !== 29.99 ||
    facts.settlements[0]?.transactionDate !== null ||
    facts.settlements[0]?.sourceRefs[0]?.source !== "monarch"
  )
    throw new Error(
      `Synthetic statement did not settle the Purchase: ${JSON.stringify(facts)}`,
    );
}

function assertBeforeMerge(
  facts: ConvergenceFacts,
  photoProductId: string,
  purchaseProductId: string,
): void {
  if (
    facts.products.length !== 2 ||
    facts.inventory.length !== 1 ||
    facts.inventory[0]?.productId !== photoProductId ||
    facts.expenses.length !== 1 ||
    facts.expenses[0]?.productId !== purchaseProductId ||
    Number(facts.expenses[0]?.cost) !== 29.99
  )
    throw new Error(
      `Purchase changed stock or spend unexpectedly: ${JSON.stringify(facts)}`,
    );
}

function assertAfterMerge(
  facts: ConvergenceFacts,
  purchaseProduct: { id: string; shortcode: string },
): void {
  const live = facts.products.filter((item) => item.deletedAt === null);
  const ownPhotos = facts.attachments.filter(
    (item) => item.entityId === purchaseProduct.id,
  );
  if (
    live.length !== 1 ||
    live[0]?.shortcode !== purchaseProduct.shortcode ||
    facts.inventory.length !== 1 ||
    facts.inventory[0]?.productId !== purchaseProduct.id ||
    facts.inventory[0]?.amount.value !== 1 ||
    facts.expenses.length !== 1 ||
    facts.expenses[0]?.productId !== purchaseProduct.id ||
    Number(facts.expenses[0]?.cost) !== 29.99 ||
    ownPhotos.length !== 2 ||
    !ownPhotos.some((item) => item.purpose === "label") ||
    !ownPhotos.some((item) => item.purpose === "item")
  )
    throw new Error(
      `Product merge lost photo, stock, or spend: ${JSON.stringify(facts)}`,
    );
  assertStatementSettlement(facts);
}

async function reviewMatchInBrowser(input: {
  origin: string;
  artifacts: string;
  photoProductId: string;
}): Promise<void> {
  const { origin, artifacts, photoProductId } = input;
  const api = await request.newContext({
    baseURL: origin,
    extraHTTPHeaders: { Origin: origin },
  });
  try {
    const login = await api.post("/api/auth/sign-in/email", {
      data: {
        email: "sim@cubby.localhost",
        password: "cubby-sim-local-only",
      },
    });
    if (!login.ok())
      throw new Error(`Match review sign-in failed: ${await login.text()}`);
    const state = await api.storageState();
    state.cookies = state.cookies.filter(
      (cookie) => !cookie.name.endsWith("session_data"),
    );
    const browser = await chromium.launch();
    try {
      const browserContext = await browser.newContext({
        storageState: state,
        viewport: { width: 1280, height: 900 },
      });
      const page = await browserContext.newPage();
      const videoPath = `${artifacts}/match-review.mp4`;
      const recorder = await attachRecorder(page, { path: videoPath });
      try {
        await page.goto(
          `${origin}/suggestions?family=product_pair&record=product:${photoProductId}`,
        );
        const card = page.getByRole("row").filter({
          has: page.getByRole("button", { name: "Review merge", exact: true }),
        });
        await expect(card).toBeVisible();
        await card
          .getByRole("button", { name: "Show evidence", exact: true })
          .click();
        await expect(
          page.getByRole("paragraph").filter({ hasText: matchEvidence }),
        ).toBeVisible();
        await card.getByRole("button", { name: "Review merge" }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toContainText(purchaseName);
        await expect(dialog).toContainText(photoName);
        await dialog
          .getByRole("button", { name: "Merge", exact: true })
          .click();
        await expect(card).toHaveCount(0);
        await expect(
          page.getByText(
            "No pending suggestions here. Find suggestions to look again.",
          ),
        ).toBeVisible();
      } finally {
        try {
          await recorder.stop();
          await recorder.finalized;
          console.log(
            `[headless-wardrobe-e2e] Match review video: ${videoPath}`,
          );
        } finally {
          await browserContext.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await api.dispose();
  }
}

async function verifyJoinedProductInBrowser(input: {
  origin: string;
  artifacts: string;
  productId: string;
}) {
  const api = await request.newContext({
    baseURL: input.origin,
    extraHTTPHeaders: { Origin: input.origin },
  });
  try {
    const login = await api.post("/api/auth/sign-in/email", {
      data: { email: "sim@cubby.localhost", password: "cubby-sim-local-only" },
    });
    if (!login.ok())
      throw new Error(`Joined item sign-in failed: ${await login.text()}`);
    const state = await api.storageState();
    state.cookies = state.cookies.filter(
      (cookie) => !cookie.name.endsWith("session_data"),
    );
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({
        storageState: state,
        viewport: { width: 1280, height: 900 },
      });
      const page = await context.newPage();
      const videoPath = `${input.artifacts}/joined-product.mp4`;
      const recorder = await attachRecorder(page, { path: videoPath });
      try {
        await page.goto(`${input.origin}/products/${input.productId}`);
        await expect(
          page.getByRole("heading", { name: purchaseName, level: 1 }),
        ).toBeVisible();
        await expect(
          page.getByText("2 own photos", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Inventory recorded", { exact: true }),
        ).toBeVisible();
        await expect(
          page.locator('[data-ledger-slot="secondary"]').filter({
            hasText: /^Statement matched$/,
          }),
        ).toBeVisible();
        await page.screenshot({
          path: `${input.artifacts}/joined-product.png`,
          fullPage: true,
        });
      } finally {
        try {
          await recorder.stop();
          await recorder.finalized;
          console.log(
            `[headless-wardrobe-e2e] Joined item video: ${videoPath}`,
          );
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await api.dispose();
  }
}

async function reviewLateChargeInBrowser(input: {
  origin: string;
  artifacts: string;
  purchaseId: string;
}) {
  const api = await request.newContext({
    baseURL: input.origin,
    extraHTTPHeaders: { Origin: input.origin },
  });
  try {
    const login = await api.post("/api/auth/sign-in/email", {
      data: { email: "sim@cubby.localhost", password: "cubby-sim-local-only" },
    });
    if (!login.ok())
      throw new Error(`Late charge sign-in failed: ${await login.text()}`);
    const state = await api.storageState();
    state.cookies = state.cookies.filter(
      (cookie) => !cookie.name.endsWith("session_data"),
    );
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({
        storageState: state,
        viewport: { width: 1280, height: 900 },
      });
      const page = await context.newPage();
      const videoPath = `${input.artifacts}/late-charge-review.mp4`;
      const recorder = await attachRecorder(page, { path: videoPath });
      try {
        await page.goto(`${input.origin}/purchases/${input.purchaseId}`);
        await page
          .getByRole("button", { name: "More actions", exact: true })
          .click();
        await page
          .getByRole("button", { name: "Match statement activity" })
          .click();
        const dialog = page.getByRole("dialog", {
          name: "Match statement activity",
        });
        const charge = dialog.getByRole("button", {
          name: /Synthetic Outfitters/i,
        });
        await expect(charge).toBeVisible({ timeout: 30_000 });
        await charge.click();
        await dialog.getByRole("button", { name: "Save allocation" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: "Match statement activity" }),
        ).toBeVisible();
      } finally {
        try {
          await recorder.stop();
          await recorder.finalized;
          console.log(
            `[headless-wardrobe-e2e] Late charge review video: ${videoPath}`,
          );
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await api.dispose();
  }
}

async function recordSyntheticStatement(
  pool: Pool,
  db: Database,
  kernel: KernelContext,
  userId: string,
): Promise<string> {
  const member = await pool.query<{ shortcode: string }>(
    `SELECT shortcode FROM "LedgerParty" WHERE "userId" = $1 AND kind = 'member' AND "deletedAt" IS NULL`,
    [userId],
  );
  const memberId = member.rows[0]?.shortcode;
  if (member.rows.length !== 1 || !memberId)
    throw new Error("Synthetic member is unavailable for statement import");
  const account = await createFixtureWithContext(kernel, "financialAccount", {
    name: "Fixture Visa",
    ledgerPartyId: memberId,
    identity: { kind: "credit_card", network: "visa" },
    cardNumbers: [
      {
        last4: "4242",
        kind: "primary",
        validFrom: null,
        validTo: null,
        note: null,
      },
    ],
    sourceAliases: [
      {
        source: "monarch",
        alias: "Fixture Visa (...4242)",
        externalAccountId: null,
      },
    ],
  });
  const input = recordSourceTransactionRecordsInput.parse({
    import: {
      source: "monarch",
      label: "Synthetic wardrobe statement",
      fingerprint: "synthetic-wardrobe-statement-1",
      dateKind: "unknown",
      rowCountDeclared: 2,
    },
    rows: [
      {
        providerTransactionId: "synthetic-statement-1",
        providerAccountId: "synthetic-wardrobe-visa",
        providerData: {
          id: "synthetic-statement-1",
          account_id: "synthetic-wardrobe-visa",
        },
        accountDescriptor: "Fixture Visa (...4242)",
        statementDate: "2026-09-21",
        providerAmount: -29.99,
        merchant: "Synthetic Outfitters",
        rawDescription: "SYNTHETIC OUTFITTERS ORDER 1",
        sourceCategory: "Clothing",
      },
      {
        providerTransactionId: "synthetic-statement-2",
        providerAccountId: "synthetic-wardrobe-visa",
        providerData: {
          id: "synthetic-statement-2",
          account_id: "synthetic-wardrobe-visa",
        },
        accountDescriptor: "Fixture Visa (...4242)",
        statementDate: "2026-09-22",
        providerAmount: 50,
        merchant: "Fixture Bank",
        rawDescription: "SYNTHETIC CARD PAYMENT",
        sourceCategory: "Credit Card Payment",
      },
    ],
    complete: false,
  });
  const actor = buildActorContext(testUserId(userId), "mcp");
  const recorded = await recordSourceTransactionRecords(db, input, actor);
  if (recorded.inserted !== 2 || !recorded.batchId)
    throw new Error("Synthetic normalized statement evidence missing");
  const [evidence] = await getDb(db)
    .select(sourceObservationColumns)
    .from(sourceObservationFrom)
    .where(
      and(
        eq(sourceTransactionRecord.source, "monarch"),
        eq(sourceTransactionRecord.batchId, recorded.batchId),
        eq(
          sourceTransactionRecord.providerTransactionId,
          "synthetic-statement-1",
        ),
        notDeleted(sourceTransactionRecord),
      ),
    );
  if (!evidence) throw new Error("Synthetic charge evidence missing");
  // This reviewed fixture approves only the purchase; the card payment stays evidence.
  const transaction = await createFixtureWithContext(
    kernel,
    "financialTransaction",
    {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: -evidence.providerAmount,
      postedDate: evidence.statementDate,
      merchant: evidence.merchant,
      rawDescription: evidence.rawDescription,
      sourceCategory: evidence.sourceCategory,
      sourceRefs: [{ source: evidence.source, externalId: evidence.chargeKey }],
    },
  );
  const replay = await recordSourceTransactionRecords(db, input, actor);
  const transactions = await pool.query<{ shortcode: string }>(
    `SELECT t.shortcode FROM "FinancialTransaction" t
     JOIN "FinancialAccount" a ON a.id = t."accountId"
     WHERE a.shortcode = $1 AND t."deletedAt" IS NULL`,
    [account.id],
  );
  if (
    replay.inserted !== 0 ||
    replay.alreadyInThisBatch !== 2 ||
    transactions.rows.length !== 1
  )
    throw new Error(
      "Replaying normalized statement evidence duplicated rows or transactions",
    );
  console.log(
    "[headless-wardrobe-e2e] Normalized statement evidence, explicit reviewed transaction, and replay verified",
  );
  return transaction.id;
}

async function importSyntheticPurchase(
  pool: Pool,
  kernel: KernelContext,
  userId: string,
  photoProduct: { id: string; shortcode: string },
): Promise<{ id: string; shortcode: string }> {
  const evidence = await readSyntheticRetailerEvidence();
  const member = await pool.query<{ id: string }>(
    `SELECT id FROM "LedgerParty" WHERE "userId" = $1 AND kind = 'member' AND "deletedAt" IS NULL`,
    [userId],
  );
  const memberId = member.rows[0]?.id;
  if (member.rows.length !== 1 || !memberId)
    throw new Error("Synthetic member is unavailable for purchase import");
  const callPurchase = makeMcpCaller(kernel);
  const prepareOperationId = "prepare:synthetic-wardrobe-order";
  const prepared = preparePurchaseImportOut.parse(
    await callPurchase("purchase_import.prepare", {
      _runExecution: {
        operationId: prepareOperationId,
        itemOperationIds: ["prepare-item:synthetic-wardrobe-order"],
      },
      orders: [
        {
          stableOrderId: "synthetic-wardrobe-order",
          itemOperationId: "prepare-item:synthetic-wardrobe-order",
          vendor: { name: evidence.order.seller.name },
          source: {
            kind: "vendor_export",
            externalKey: evidence.orderUrl,
            checksum: evidence.sourceChecksum,
          },
          evidenceChecksum: evidence.evidenceChecksum,
          extractionRevision: "synthetic-html@1",
          extraction: {
            status: "ready",
            candidate: {
              orderId: evidence.order.orderNumber,
              orderedAt: evidence.order.orderDate,
              merchant: evidence.order.seller.name,
              currency: evidence.order.priceCurrency,
              printedGrandTotal: evidence.order.price,
              lines: [
                {
                  title: evidence.product.name,
                  amount: evidence.product.offers.price,
                  lineKind: "principal",
                  productUrl: evidence.product.url,
                },
              ],
              payments: [
                {
                  amount: evidence.order.price,
                  chargedAt: evidence.order.orderDate,
                  cardLastFour: evidence.order.paymentMethodId,
                },
              ],
              allShipmentsDelivered:
                evidence.order.orderStatus.endsWith("OrderDelivered"),
            },
          },
          lineIds: ["synthetic-wardrobe-order:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    }),
  );
  if (prepared.orders.length !== 1)
    throw new Error("Purchase preparation did not return the synthetic order");
  const beforeCommit = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM "Purchase" WHERE "orderId" = $1 AND "deletedAt" IS NULL`,
    [orderId],
  );
  if (beforeCommit.rows[0]?.count !== "0")
    throw new Error("Purchase preparation wrote an order before commit");
  const committed = commitPurchaseImportOut.parse(
    await callPurchase("purchase_import.commit", {
      _runExecution: {
        run: prepared.runId,
        operationId: "commit:synthetic-wardrobe-order",
      },
      prepareOperationId,
      defaultTrade: "other",
      resolutions: [
        {
          stableOrderId: "synthetic-wardrobe-order",
          stableLineId: "synthetic-wardrobe-order:line-1",
          resolution: { kind: "new" },
        },
      ],
    }),
  );
  if (
    !["created", "updated", "replayed"].includes(
      committed.items[0]?.outcome ?? "",
    )
  )
    throw new Error(
      `Purchase commit did not settle the order: ${JSON.stringify(committed.items)}`,
    );
  const bought = await pool.query<{ id: string; shortcode: string }>(
    `SELECT p.id, p.shortcode FROM "Product" p
     JOIN "Expense" e ON e."productId" = p.id
     JOIN "Purchase" pu ON pu.id = e."purchaseId"
     WHERE pu."orderId" = $1 AND e."deletedAt" IS NULL AND p."deletedAt" IS NULL`,
    [orderId],
  );
  const purchaseProduct = bought.rows[0];
  if (bought.rows.length !== 1 || !purchaseProduct)
    throw new Error("Purchase commit did not create one separate Product");
  const beforeMerge = await readConvergenceFacts(
    pool,
    photoProduct.shortcode,
    purchaseProduct.shortcode,
  );
  assertBeforeMerge(beforeMerge, photoProduct.id, purchaseProduct.id);
  return purchaseProduct;
}

/**
 * Re-import the identical order in a fresh run. A second run replaying the
 * exact same source evidence must be a true no-op — inventory never
 * auto-decrements/increments on re-import (README tenet), and re-running an
 * import must not mint a second Purchase or Expense for one order.
 */
async function reimportInNewRunAndAssertNoOp(
  pool: Pool,
  kernel: KernelContext,
  photoProduct: { id: string; shortcode: string },
  purchaseProduct: { id: string; shortcode: string },
): Promise<void> {
  const evidence = await readSyntheticRetailerEvidence();
  const before = await readConvergenceFacts(
    pool,
    photoProduct.shortcode,
    purchaseProduct.shortcode,
  );
  const callPurchase = makeMcpCaller(kernel);
  const prepareOperationId = "prepare:synthetic-wardrobe-order-reimport";
  const prepared = preparePurchaseImportOut.parse(
    await callPurchase("purchase_import.prepare", {
      _runExecution: {
        operationId: prepareOperationId,
        itemOperationIds: ["prepare-item:synthetic-wardrobe-order-reimport"],
      },
      orders: [
        {
          stableOrderId: "synthetic-wardrobe-order-reimport",
          itemOperationId: "prepare-item:synthetic-wardrobe-order-reimport",
          vendor: { name: evidence.order.seller.name },
          source: {
            kind: "vendor_export",
            externalKey: evidence.orderUrl,
            checksum: evidence.sourceChecksum,
          },
          evidenceChecksum: evidence.evidenceChecksum,
          extractionRevision: "synthetic-html@1",
          extraction: {
            status: "ready",
            candidate: {
              orderId: evidence.order.orderNumber,
              orderedAt: evidence.order.orderDate,
              merchant: evidence.order.seller.name,
              currency: evidence.order.priceCurrency,
              printedGrandTotal: evidence.order.price,
              lines: [
                {
                  title: evidence.product.name,
                  amount: evidence.product.offers.price,
                  lineKind: "principal",
                  productUrl: evidence.product.url,
                },
              ],
              payments: [
                {
                  amount: evidence.order.price,
                  chargedAt: evidence.order.orderDate,
                  cardLastFour: evidence.order.paymentMethodId,
                },
              ],
              allShipmentsDelivered:
                evidence.order.orderStatus.endsWith("OrderDelivered"),
            },
          },
          lineIds: ["synthetic-wardrobe-order-reimport:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    }),
  );
  if (prepared.orders.length !== 1)
    throw new Error("Re-import preparation did not return the synthetic order");
  const committed = commitPurchaseImportOut.parse(
    await callPurchase("purchase_import.commit", {
      _runExecution: {
        run: prepared.runId,
        operationId: "commit:synthetic-wardrobe-order-reimport",
      },
      prepareOperationId,
      defaultTrade: "other",
      resolutions: [
        {
          stableOrderId: "synthetic-wardrobe-order-reimport",
          stableLineId: "synthetic-wardrobe-order-reimport:line-1",
          resolution: {
            kind: "existing",
            productId: purchaseProduct.shortcode,
          },
        },
      ],
    }),
  );
  if (committed.items[0]?.outcome !== "replayed")
    throw new Error(
      `Re-importing identical evidence was not a pure replay: ${JSON.stringify(committed.items)}`,
    );
  const after = await readConvergenceFacts(
    pool,
    photoProduct.shortcode,
    purchaseProduct.shortcode,
  );
  if (
    after.purchases.length !== 1 ||
    after.expenses.length !== 1 ||
    JSON.stringify(before.purchases) !== JSON.stringify(after.purchases) ||
    JSON.stringify(before.expenses) !== JSON.stringify(after.expenses) ||
    JSON.stringify(before.inventory) !== JSON.stringify(after.inventory) ||
    JSON.stringify(before.settlements) !== JSON.stringify(after.settlements)
  )
    throw new Error(
      `Re-import in a new run changed converged state: ${JSON.stringify({ before, after })}`,
    );
  console.log(
    "[headless-wardrobe-e2e] Re-import in a new run replayed as a no-op: one Purchase, one Expense, inventory and allocations unchanged",
  );
}

/**
 * Trap 1 + 2: an overlapping normalized statement batch whose rows were already imported,
 * alongside a decoy charge sharing the purchase's exact amount on a different
 * day/merchant. Only the decoy row may be recorded; the overlap must not
 * mint a second SourceTransactionRecord under a new batch. Returns the decoy
 * FinancialTransaction so the duplicate-order-history trap can confirm it
 * stays unmatched.
 */
async function recordOverlappingStatementAndDecoy(
  db: Database,
  kernel: KernelContext,
  userId: string,
): Promise<{ id: string }> {
  const actor = buildActorContext(testUserId(userId), "mcp");
  const overlapAndDecoyRows = [
    {
      providerTransactionId: "synthetic-statement-1",
      providerAccountId: "synthetic-wardrobe-visa",
      providerData: {
        id: "synthetic-statement-1",
        account_id: "synthetic-wardrobe-visa",
      },
      sourceCategory: "Clothing",
      accountDescriptor: "Fixture Visa (...4242)",
      statementDate: "2026-09-21",
      providerAmount: -29.99,
      merchant: "Synthetic Outfitters",
      rawDescription: "SYNTHETIC OUTFITTERS ORDER 1",
    },
    {
      accountDescriptor: "Fixture Visa (...4242)",
      providerTransactionId: "synthetic-statement-2",
      providerAccountId: "synthetic-wardrobe-visa",
      providerData: {
        id: "synthetic-statement-2",
        account_id: "synthetic-wardrobe-visa",
      },
      sourceCategory: "Credit Card Payment",
      statementDate: "2026-09-22",
      providerAmount: 50,
      merchant: "Fixture Bank",
      rawDescription: "SYNTHETIC CARD PAYMENT",
    },
    {
      accountDescriptor: "Fixture Visa (...4242)",
      providerTransactionId: "synthetic-statement-decoy",
      providerAccountId: "synthetic-wardrobe-visa",
      providerData: {
        id: "synthetic-statement-decoy",
        account_id: "synthetic-wardrobe-visa",
      },
      sourceCategory: "Clothing",
      statementDate: "2026-08-05",
      providerAmount: -29.99,
      merchant: "Synthetic Deceptive Retail",
      rawDescription: "SYNTHETIC DECEPTIVE RETAIL CHARGE 1",
    },
  ] as const;
  const recorded = await recordSourceTransactionRecords(
    db,
    recordSourceTransactionRecordsInput.parse({
      import: {
        source: "monarch",
        label: "Synthetic wardrobe followup",
        fingerprint: "synthetic-wardrobe-followup-1",
        dateKind: "unknown",
        rowCountDeclared: overlapAndDecoyRows.length,
        notes: null,
      },
      rows: overlapAndDecoyRows,
      dryRun: false,
    }),
    actor,
  );
  if (
    recorded.inserted !== 1 ||
    recorded.alreadyInAnotherBatch !== 2 ||
    recorded.alreadyInThisBatch !== 0
  )
    throw new Error(
      `Overlapping normalized statement batch did not dedupe against already-imported rows: ${JSON.stringify(recorded)}`,
    );

  const fixtureVisa = await getDb(db)
    .select({ shortcode: financialAccount.shortcode })
    .from(financialAccount)
    .where(
      and(
        eq(financialAccount.name, "Fixture Visa"),
        notDeleted(financialAccount),
      ),
    );
  const fixtureVisaId = fixtureVisa[0]?.shortcode;
  if (fixtureVisa.length !== 1 || !fixtureVisaId)
    throw new Error("Fixture Visa account is unavailable for the decoy charge");
  const [evidence] = await getDb(db)
    .select(sourceObservationColumns)
    .from(sourceObservationFrom)
    .where(
      and(
        eq(sourceTransactionRecord.source, "monarch"),
        eq(
          sourceTransactionRecord.providerTransactionId,
          "synthetic-statement-decoy",
        ),
        notDeleted(sourceTransactionRecord),
      ),
    );
  if (!evidence) throw new Error("Synthetic decoy evidence missing");
  const created = await createFixtureWithContext(
    kernel,
    "financialTransaction",
    {
      accountId: fixtureVisaId,
      kind: "purchase",
      status: "posted",
      amount: 29.99,
      transactionDate: null,
      postedDate: "2026-08-05",
      merchant: "Synthetic Deceptive Retail",
      rawDescription: "SYNTHETIC DECEPTIVE RETAIL CHARGE 1",
      sourceCategory: "Clothing",
      sourceRefs: [{ source: evidence.source, externalId: evidence.chargeKey }],
    },
  );
  const transaction = await resolveOrThrow(
    db,
    "financialTransaction",
    created.id,
  );
  return { id: transaction };
}

/**
 * Trap 3: a duplicate order-history capture of the same order, under a
 * different source key (as a second discovery surface would produce). It
 * must attach to the existing Purchase rather than duplicate it, and its
 * conflicting line must be filed as a finding instead of a second Expense.
 */
async function commitDuplicateOrderHistoryCapture(
  kernel: KernelContext,
  purchaseProduct: { shortcode: string },
) {
  const evidence = await readSyntheticRetailerEvidence();
  const callPurchase = makeMcpCaller(kernel);
  const conflictingAmount = evidence.product.offers.price + 1;
  const duplicateExternalKey = `${evidence.orderUrl}#duplicate-order-history-capture`;
  const duplicateChecksum = createHash("sha256")
    .update(duplicateExternalKey)
    .digest("hex");
  const prepareOperationId = "prepare:synthetic-wardrobe-order-duplicate";
  const prepared = preparePurchaseImportOut.parse(
    await callPurchase("purchase_import.prepare", {
      _runExecution: {
        operationId: prepareOperationId,
        itemOperationIds: ["prepare-item:synthetic-wardrobe-order-duplicate"],
      },
      orders: [
        {
          stableOrderId: "synthetic-wardrobe-order-duplicate",
          itemOperationId: "prepare-item:synthetic-wardrobe-order-duplicate",
          vendor: { name: evidence.order.seller.name },
          source: {
            kind: "vendor_export",
            externalKey: duplicateExternalKey,
            checksum: duplicateChecksum,
          },
          evidenceChecksum: duplicateChecksum,
          extractionRevision: "synthetic-html@1",
          extraction: {
            status: "ready",
            candidate: {
              orderId: evidence.order.orderNumber,
              orderedAt: evidence.order.orderDate,
              merchant: evidence.order.seller.name,
              currency: evidence.order.priceCurrency,
              printedGrandTotal: conflictingAmount,
              lines: [
                {
                  title: evidence.product.name,
                  amount: conflictingAmount,
                  lineKind: "principal",
                  productUrl: evidence.product.url,
                },
              ],
              payments: [
                {
                  amount: conflictingAmount,
                  chargedAt: evidence.order.orderDate,
                  cardLastFour: evidence.order.paymentMethodId,
                },
              ],
              allShipmentsDelivered:
                evidence.order.orderStatus.endsWith("OrderDelivered"),
            },
          },
          lineIds: ["synthetic-wardrobe-order-duplicate:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    }),
  );
  if (prepared.orders.length !== 1)
    throw new Error(
      "Duplicate order-history preparation did not return the synthetic order",
    );
  const committed = commitPurchaseImportOut.parse(
    await callPurchase("purchase_import.commit", {
      _runExecution: {
        run: prepared.runId,
        operationId: "commit:synthetic-wardrobe-order-duplicate",
      },
      prepareOperationId,
      defaultTrade: "other",
      resolutions: [
        {
          stableOrderId: "synthetic-wardrobe-order-duplicate",
          stableLineId: "synthetic-wardrobe-order-duplicate:line-1",
          resolution: {
            kind: "existing",
            productId: purchaseProduct.shortcode,
          },
        },
      ],
    }),
  );
  if (
    committed.items[0]?.outcome !== "conflict" ||
    (committed.items[0]?.findingCount ?? 0) < 1
  )
    throw new Error(
      `Duplicate order-history capture did not file a conflict finding: ${JSON.stringify(committed.items)}`,
    );
}

/**
 * ForgeWear traps: an overlapping normalized statement batch whose rows were already
 * imported, a decoy charge sharing the purchase's exact amount on a different
 * day/merchant, and a duplicate order-history capture of the same order under
 * a different source key. None may mint a duplicate Expense/Purchase or match
 * the decoy.
 */
async function runForgeWearTraps(
  pool: Pool,
  db: Database,
  kernel: KernelContext,
  userId: string,
  photoProduct: { id: string; shortcode: string },
  purchaseProduct: { id: string; shortcode: string },
): Promise<void> {
  const decoyTransaction = await recordOverlappingStatementAndDecoy(
    db,
    kernel,
    userId,
  );
  await commitDuplicateOrderHistoryCapture(kernel, purchaseProduct);
  const facts = await readConvergenceFacts(
    pool,
    photoProduct.shortcode,
    purchaseProduct.shortcode,
  );
  const duplicateFinding = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM "RunFinding"
     WHERE "entityKind" = 'purchase' AND "entityId" = $1
       AND "proposedFix"->>'kind' = 'reconcile_source_order'`,
    [facts.purchases[0]?.id ?? null],
  );
  const decoyAllocations = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM "FinancialTransactionAllocation"
     WHERE "transactionId" = $1 AND "deletedAt" IS NULL`,
    [decoyTransaction.id],
  );
  if (
    facts.purchases.length !== 1 ||
    facts.expenses.length !== 1 ||
    Number(facts.expenses[0]?.cost) !== 29.99 ||
    duplicateFinding.rows[0]?.count !== "1" ||
    decoyAllocations.rows[0]?.count !== "0"
  )
    throw new Error(
      `ForgeWear traps left inconsistent state: ${JSON.stringify({ facts, duplicateFinding: duplicateFinding.rows, decoyAllocations: decoyAllocations.rows })}`,
    );
  console.log(
    "[headless-wardrobe-e2e] ForgeWear traps held: overlapping statement rows deduped, the decoy charge stayed unmatched, and the duplicate order-history capture filed a conflict instead of a duplicate",
  );
}

export async function runWardrobeConvergenceScenario({
  databaseURL,
  origin,
  artifacts,
  userId,
}: ScenarioInput): Promise<void> {
  const pool = createPostgresPool({ connectionString: databaseURL });
  try {
    const db = buildScenarioDatabase(pool);
    const kernel = buildKernelContext(db, testUserId(userId));
    const photo = await pool.query<{ id: string; shortcode: string }>(
      `SELECT id, shortcode FROM "Product" WHERE name = $1 AND "deletedAt" IS NULL`,
      [photoName],
    );
    const photoProduct = photo.rows[0];
    if (photo.rows.length !== 1 || !photoProduct)
      throw new Error("Photo review did not leave one synthetic shirt Product");

    await insertWithShortcode(db, "location", {
      name: "Home",
      aliases: [],
      tags: [],
      type: "house",
      parentId: null,
    });
    const wardrobe = await createFixtureWithContext(
      kernel,
      "location",
      buildEntity("location", {
        name: "Synthetic Wardrobe Room",
        aliases: [],
        tags: [],
        type: "room",
      }),
    );
    await createFixtureWithContext(
      kernel,
      "inventory",
      inventoryCreatePayloadData.parse({
        productId: photoProduct.shortcode,
        locationId: wardrobe.id,
        amount: { value: 1, unit: "each" },
      }),
    );
    const purchaseProduct = await importSyntheticPurchase(
      pool,
      kernel,
      userId,
      photoProduct,
    );
    const beforeStatement = await readConvergenceFacts(
      pool,
      photoProduct.shortcode,
      purchaseProduct.shortcode,
    );
    if (beforeStatement.settlements.length)
      throw new Error(
        "Purchase import invented a statement settlement before normalized statement recording",
      );
    const statementTransactionId = await recordSyntheticStatement(
      pool,
      db,
      kernel,
      userId,
    );
    const afterStatement = await readConvergenceFacts(
      pool,
      photoProduct.shortcode,
      purchaseProduct.shortcode,
    );
    if (afterStatement.settlements.length)
      throw new Error("A late statement charge was allocated without review");
    await reviewLateChargeInBrowser({
      origin,
      artifacts,
      purchaseId: afterStatement.purchases[0]!.shortcode,
    });
    assertStatementSettlement(
      await readConvergenceFacts(
        pool,
        photoProduct.shortcode,
        purchaseProduct.shortcode,
      ),
    );

    // Script identity judgment at the same seam as photo-group-review.spec.ts;
    // name-only MCP proposals are informational, not reviewable merge decisions.
    await publishProductPair(db, {
      productIds: [
        parseEntityId("product", photoProduct.id),
        parseEntityId("product", purchaseProduct.id),
      ],
      source: "agent",
      evidence: matchEvidence,
      sourceUrls: ["https://shop.example.test/products/crew-tee"],
      actionable: true,
    });

    await reviewMatchInBrowser({
      origin,
      artifacts,
      photoProductId: photoProduct.shortcode,
    });

    const afterMerge = await readConvergenceFacts(
      pool,
      photoProduct.shortcode,
      purchaseProduct.shortcode,
    );
    assertAfterMerge(afterMerge, purchaseProduct);
    if (afterMerge.settlements[0]?.shortcode !== statementTransactionId)
      throw new Error(
        "Purchase settled against the wrong statement transaction",
      );
    await verifyJoinedProductInBrowser({
      origin,
      artifacts,
      productId: purchaseProduct.shortcode,
    });
    console.log(
      "[headless-wardrobe-e2e] Product, inventory, purchase, expense, Monarch transaction, and photos linked",
    );

    await reimportInNewRunAndAssertNoOp(
      pool,
      kernel,
      photoProduct,
      purchaseProduct,
    );
    await runForgeWearTraps(
      pool,
      db,
      kernel,
      userId,
      photoProduct,
      purchaseProduct,
    );
  } finally {
    await pool.end();
  }
}
