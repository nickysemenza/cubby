import { resolveDatabaseRuntime } from "~/server/db/database-runtime";
import { testUserId } from "@cubby/schemas/testing";
import type { Pool } from "pg";

import { seedBaseWorld } from "../factories/base-world";
import { taxonomyShortcode } from "../test/product-category-fixtures";
import { createEntity } from "../factories/create";
import { buildKernelContext, buildScenarioDatabase } from "./context";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { attachPurchaseProducts } from "~/domains/purchase/server/repo/purchase-products";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { SIM_PRODUCT_NAME } from "./simulator-product-fixture";
import { drainDerivedRefreshFrontier } from "~/server/testing/derived-refresh";

export async function seedSimulatorPhotoActor(pool: Pool, userId: string) {
  const existing = await pool.query(
    'SELECT 1 FROM "LedgerParty" WHERE "userId" = $1 AND kind = $2 AND "deletedAt" IS NULL LIMIT 1',
    [userId, "member"],
  );
  if (existing.rowCount) return;
  await insertWithShortcode(buildScenarioDatabase(pool), "ledgerParty", {
    name: "Synthetic Simulator Member",
    kind: "member",
    userId: testUserId(userId),
  });
}

/** One named product makes the native read/write contract unambiguous. */
export async function seedSimulatorScenario(
  pool: Pool,
  userId: string,
  name = SIM_PRODUCT_NAME,
  price: number | null = null,
  siblings: readonly string[] = [],
): Promise<string> {
  const db = buildScenarioDatabase(pool);
  await seedBaseWorld(resolveDatabaseRuntime(db).client);
  const context = buildKernelContext(db, testUserId(userId));
  const brand = await createEntity(context, "vendor", {
    name: "Synthetic Works",
  });
  const makeProduct = async (name: string) => {
    const created = await createEntity(context, "product", {
      name,
      brandId: brand.id,
      model: null,
      categoryId: taxonomyShortcode("household"),
    });
    if (price !== null) {
      await createEntity(context, "price", {
        productId: created.id,
        vendorId: null,
        seenOn: "2026-01-01",
        price,
        amount: { value: 1, unit: "each" },
      });
    }
    return created;
  };
  const product = await makeProduct(name);
  for (const sibling of siblings) await makeProduct(sibling);
  await drainDerivedRefreshFrontier(db);
  return product.id;
}

/** Mixed evidence exercises both inverse relation presentations without client classification. */
export async function seedSimulatorProductClarity(
  pool: Pool,
  userId: string,
  siblings: readonly string[] = [],
): Promise<{ productId: string; purchaseId: string }> {
  const productId = await seedSimulatorScenario(
    pool,
    userId,
    SIM_PRODUCT_NAME,
    40,
    siblings,
  );
  const db = buildScenarioDatabase(pool);
  const context = buildKernelContext(db, testUserId(userId));
  const vendor = await createEntity(context, "vendor", {
    name: "Synthetic Evidence Vendor",
  });
  const purchase = await createEntity(context, "purchase", {
    vendorId: vendor.id,
    orderId: "Synthetic Evidence Order",
    date: "2026-01-05",
  });
  for (const line of [
    { name: "Synthetic acquisition", cost: 25, productQuantity: 1 },
    { name: "Synthetic price adjustment", cost: -5, productQuantity: 0 },
    {
      name: "Synthetic planned acquisition",
      cost: 30,
      productQuantity: 1,
      future: true,
    },
  ]) {
    await createEntity(context, "expense", {
      date: "2026-01-05",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
      productId,
      purchaseId: purchase.id,
      ...line,
    });
  }
  const internalPurchase = await resolveLiveShortcode(
    db,
    purchase.id,
    "purchase",
  );
  const internalProduct = await resolveLiveShortcode(db, productId, "product");
  if (internalPurchase === null || internalProduct === null)
    throw new Error("Synthetic product evidence fixture is missing");
  await attachPurchaseProducts(
    db,
    internalPurchase,
    [internalProduct],
    context.actorContext,
  );
  return { productId, purchaseId: purchase.id };
}
