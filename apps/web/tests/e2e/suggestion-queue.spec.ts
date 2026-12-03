import { applyFieldAnswerFixture } from "~/server/ai/fields/fields.fixtures";
import { eq, inArray } from "drizzle-orm";
import { getDb } from "~/server/db/helpers/core";
import { decision } from "~/server/db/kernel-schema";
import { product as productTable } from "~/server/db/schema";
import { publishProductPair } from "~/server/domains/product/repo/match/product-match-candidate";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  createEntityFixture,
  createFixtureGraph,
  createEvidenceHarnessContext,
  ensureMemberParty,
} from "./fixtures/core";
import { gotoAuthenticatedPage, uniqueName } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

// Kernel field applies retain their exact scope, rule version and inputs in the audit feed.
test("Changes by Cubby lists a reconciled field and its provenance", async ({
  page,
}, testInfo) => {
  const { db } = await createEvidenceHarnessContext(page);
  const categoryName = uniqueName(testInfo, "Synthetic category");
  const category = await createEntityFixture(page, "productCategory", {
    name: categoryName,
  });
  const productName = uniqueName(testInfo, "Synthetic drill");
  const item = await createEntityFixture(page, "product", {
    name: productName,
  });
  const itemId = await resolveOrThrow(db, "product", item.id);
  await applyFieldAnswerFixture(db, {
    entity: "product",
    recordId: itemId,
    field: "categoryId",
    value: await resolveOrThrow(db, "productCategory", category.id),
  });
  expect(
    (
      await getDb(db)
        .select({ categoryId: productTable.categoryId })
        .from(productTable)
        .where(eq(productTable.id, itemId))
    )[0]?.categoryId,
  ).toBe(await resolveOrThrow(db, "productCategory", category.id));
  await gotoAuthenticatedPage(
    page,
    `/work/suggestions?status=automatic&record=product:${item.id}`,
  );
  const feed = page.getByRole("list", {
    name: "Activity",
    exact: true,
  });
  await expect(feed.getByRole("link", { name: productName })).toBeVisible();
  await feed
    .getByRole("button", { name: "How Cubby changed this", exact: true })
    .first()
    .click();
  await expect(feed).toContainText("fields");
  await expect(feed).toContainText("version");
  await expect(
    page.getByRole("combobox", { name: "Change family" }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("changes-by-cubby.png"),
    fullPage: true,
  });
  await feed.getByRole("button", { name: "Keep", exact: true }).first().click();
  await expect(feed).toContainText("Decision recorded.");
  const kept = await getDb(db)
    .select()
    .from(decision)
    .where(eq(decision.subject, `product:${itemId}`));
  expect(kept).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        channel: "assignment",
        kind: "set",
        field: "categoryId",
      }),
    ]),
  );
  const rejected = await createEntityFixture(page, "product", {
    name: uniqueName(testInfo, "Synthetic incorrect category"),
  });
  const rejectedId = await resolveOrThrow(db, "product", rejected.id);
  await applyFieldAnswerFixture(db, {
    entity: "product",
    recordId: rejectedId,
    field: "categoryId",
    value: await resolveOrThrow(db, "productCategory", category.id),
  });
  await gotoAuthenticatedPage(
    page,
    `/work/suggestions?status=automatic&record=product:${rejected.id}`,
  );
  await feed
    .getByRole("button", { name: "Wrong, clear it", exact: true })
    .click();
  await expect(feed).toContainText("Decision recorded.");
  expect(
    (
      await getDb(db)
        .select({ categoryId: productTable.categoryId })
        .from(productTable)
        .where(eq(productTable.id, rejectedId))
    )[0]?.categoryId,
  ).toBeNull();
  expect(
    await getDb(db)
      .select({ channel: decision.channel, kind: decision.kind })
      .from(decision)
      .where(eq(decision.subject, `product:${rejectedId}`)),
  ).toContainEqual({ channel: "veto", kind: "veto" });
});

// Identity conflicts cannot merge; matching pairs still require survivor and impact confirmation.
test("new proposal families require explicit review and preserve merge confirmation", async ({
  page,
}, testInfo) => {
  test.slow();
  const { db } = await createEvidenceHarnessContext(page);
  await ensureMemberParty(page, uniqueName(testInfo, "Synthetic member"));
  const { first, second, conflicted } = await createFixtureGraph(
    page,
    async (create) => {
      const brand = await create("vendor", {
        name: uniqueName(testInfo, "Example Tools"),
      });
      const first = await create("product", {
        name: uniqueName(testInfo, "Synthetic matching drill"),
        brandId: brand.id,
        model: "SYN-DRILL-17",
      });
      const second = await create("product", {
        name: uniqueName(testInfo, "Synthetic matching drill duplicate"),
        brandId: brand.id,
        model: "SYN-DRILL-17",
      });
      const conflicted = await create("product", {
        name: uniqueName(testInfo, "Synthetic conflicting drill"),
        brandId: brand.id,
        model: "SYN-DRILL-29",
      });
      return { first, second, conflicted };
    },
  );
  const firstId = await resolveOrThrow(db, "product", first.id);
  const secondId = await resolveOrThrow(db, "product", second.id);
  await publishProductPair(db, {
    productIds: [firstId, secondId],
    source: "agent",
    evidence: "Synthetic identical-model evidence",
    sourceUrls: [],
    actionable: true,
  });
  await publishProductPair(db, {
    productIds: [firstId, await resolveOrThrow(db, "product", conflicted.id)],
    source: "agent",
    evidence: "Synthetic conflicting-model evidence",
    sourceUrls: [],
    actionable: true,
    conflict: true,
  });
  await gotoAuthenticatedPage(
    page,
    `/work/suggestions?family=product_pair&record=product:${conflicted.id}`,
  );
  await expect(
    page.getByRole("heading", { name: "Pending suggestions", exact: true }),
  ).toBeVisible();
  const conflict = page
    .getByRole("list", { name: "Pending suggestions" })
    .getByRole("listitem")
    .filter({ hasText: "Synthetic conflicting-model evidence" });
  await expect(conflict).toBeVisible();
  await expect(
    conflict.getByRole("button", { name: "Review merge", exact: true }),
  ).toHaveCount(0);
  await gotoAuthenticatedPage(
    page,
    `/connections?source=product&id=${second.id}`,
  );
  await page.getByRole("button", { name: "Inspector", exact: true }).click();
  await page.getByRole("button", { name: "Review suggestions" }).click();
  await page
    .getByRole("region", { name: "Pending suggestions" })
    .getByRole("button", { name: "Review merge", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByText("Keep (target):", { exact: true }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Merge", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (
          await getDb(db)
            .select({ deletedAt: productTable.deletedAt })
            .from(productTable)
            .where(
              eq(
                productTable.id,
                await resolveOrThrow(db, "product", conflicted.id),
              ),
            )
        )[0]?.deletedAt,
    )
    .toBeNull();
  const merged = await getDb(db)
    .select({ deletedAt: productTable.deletedAt })
    .from(productTable)
    .where(inArray(productTable.id, [firstId, secondId]));
  expect(merged.filter((row) => row.deletedAt !== null)).toHaveLength(1);
  expect(merged.filter((row) => row.deletedAt === null)).toHaveLength(1);
});
