import { eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { withTestDb } from "tooling/test-setup";
import { expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { purchase as purchaseTable } from "~/server/db/schema";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";

import { readPurchaseById, updatePurchase } from "./purchase";

const ctx = withTestDb();
it("records an accepted source category through the ordinary Purchase writer", async () => {
  const category = await insertWithShortcode(ctx.db, "spendingCategory", {
    name: "Synthetic supported service purpose",
  });
  const vendor = await insertWithShortcode(ctx.db, "vendor", {
    name: "Synthetic supported service seller",
  });
  const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
    date: "2026-09-20",
    vendorId: vendor.id,
  });
  const { output } = await updatePurchase(
    ctx.db,
    purchase.shortcode,
    { spendingCategoryId: category.shortcode },
    ctx.actor,
    { spendingCategoryOrigin: "source" },
  );
  expect(output.spendingCategoryOrigin).toBe("source");
  expect(output.spendingCategoryId).toBe(category.shortcode);
});
it("keeps legacy fallback provenance pending review until an explicit category save", async () => {
  const category = await insertWithShortcode(ctx.db, "spendingCategory", {
    name: "Synthetic fallback purpose",
  });
  const vendor = await insertWithShortcode(ctx.db, "vendor", {
    name: "Synthetic fallback vendor",
  });
  const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
    date: "2026-09-20",
    vendorId: vendor.id,
    spendingCategoryId: category.id,
  });
  const legacy = await readPurchaseById(ctx.db, purchase.id);
  expect(legacy.spendingCategoryOrigin).toBe("legacy");
  expect(legacy.dataQuality.gaps.map((gap) => gap.check)).toContain(
    "purchase_spending_category_origin",
  );
  const { output: reviewed } = await updatePurchase(
    ctx.db,
    purchase.shortcode,
    { spendingCategoryId: category.shortcode },
    ctx.actor,
  );
  expect(reviewed.spendingCategoryOrigin).toBe("manual");
  expect(reviewed.dataQuality.gaps.map((gap) => gap.check)).not.toContain(
    "purchase_spending_category_origin",
  );
  const stored = await getDb(ctx.db).query.purchase.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(table, eq(purchaseTable.id, purchase.id)),
    },
  });
  expect(stored?.spendingCategoryId).toBe(category.id);
});
