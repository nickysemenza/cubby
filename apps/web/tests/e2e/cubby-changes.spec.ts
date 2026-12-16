import { fieldWriteRevision } from "~/server/generic/audit-log/repo/field-write";
import { eq } from "drizzle-orm";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  decision,
  product as productTable,
} from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  createEntityFixture,
  createEvidenceHarnessContext,
} from "./fixtures/core";
import { gotoAuthenticatedPage, uniqueName } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

// Kernel field applies retain their exact scope, rule version and inputs in the audit feed.
test("Changes by Cubby lists a reconciled field and its provenance", async ({
  page,
}, testInfo) => {
  const { db, actor } = await createEvidenceHarnessContext(page);
  const categoryName = uniqueName(testInfo, "Synthetic category");
  const category = await createEntityFixture(page, "productCategory", {
    name: categoryName,
  });
  const productName = uniqueName(testInfo, "Synthetic drill");
  const item = await createEntityFixture(page, "product", {
    name: productName,
  });
  const itemId = await resolveOrThrow(db, "product", item.id);
  // Replay a pre-existing automatic change. New guesses wait for calibration.
  const categoryId = await resolveOrThrow(db, "productCategory", category.id);
  async function recordCategoryChange(recordId: typeof itemId) {
    const revision = await fieldWriteRevision(
      db,
      "product",
      recordId,
      "categoryId",
    );
    await getDb(db)
      .update(productTable)
      .set({ categoryId })
      .where(eq(productTable.id, recordId));
    await getDb(db)
      .insert(auditLog)
      .values({
        entityKind: "product",
        entityId: recordId,
        action: "update",
        channel: "system",
        userId: actor.userId,
        changes: { categoryId: { from: null, to: categoryId } },
        provenance: {
          scope: { kind: "fields", key: "product:" + recordId },
          version: 8,
          inputs: [
            {
              kind: "field_write_revision",
              revision: String(BigInt(revision ?? "0") + 1n),
            },
          ],
        },
      });
  }
  await recordCategoryChange(itemId);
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
    `/work/handled?status=automatic&record=product:${item.id}`,
  );
  const feed = page.getByRole("list", {
    name: "Activity",
    exact: true,
  });
  await expect(feed.getByRole("link", { name: productName })).toBeVisible();
  await feed
    .getByRole("button", { name: "Technical details", exact: true })
    .first()
    .click();
  await expect(feed.getByText(/^Stored fields/)).toContainText("categoryId");
  const provenance = feed.locator("pre");
  await expect(provenance).toContainText("fields");
  await expect(provenance).toContainText("version");
  await feed.getByRole("button", { name: "Keep", exact: true }).first().click();
  await expect(feed).toContainText("Value kept.");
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
  await recordCategoryChange(rejectedId);
  await gotoAuthenticatedPage(
    page,
    `/work/handled?status=automatic&record=product:${rejected.id}`,
  );
  await feed.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(feed).toContainText("Change undone.");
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
