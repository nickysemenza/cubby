import { decisionChannel } from "@cubby/schemas/kernel/stage";
import { applyFieldAnswerFixture } from "~/server/ai/fields/fields.fixtures";
import { decision, scopeState } from "~/server/db/kernel-schema";
import { seedProductPrerequisite } from "./fixtures/catalog";
import { seedFieldSuggestion } from "tooling/shared-suggestion-fixtures";

import { fieldInputFingerprint } from "~/server/generic/suggestions/repo/field-input-fence";
import type { Page } from "@playwright/test";

import { parseEntityId } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";

import { product as productTable } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { machinery, reconcileNow, runWork } from "~/server/kernel/api";
import { getDb } from "~/server/db/helpers/core";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  gotoAuthenticatedPage,
  uniqueName,
  waitForAppHydration,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { dispatchesOperation, operationResult } from "./support/dispatch-wire";
import {
  suggestionReviewBatchOut,
  suggestionReviewOut,
} from "@cubby/schemas/suggestion";

import {
  createEntityFixture,
  createEvidenceHarnessContext,
  ensureMemberParty,
} from "./fixtures/core";

/** Keep a scenario's generation independent of earlier imports in its worker database. */

const needsYou = (page: Page) =>
  page.getByRole("region", { name: "Suggestions" });

test("reviews a field suggestion for a named record", async ({
  page,
}, testInfo) => {
  const { db, actor } = await createEvidenceHarnessContext(page);
  // Today's Needs you is read by a linked household member.
  await ensureMemberParty(page, uniqueName(testInfo, "Synthetic member"));
  const categoryName = uniqueName(testInfo, "Suggested category");
  const category = await createEntityFixture(page, "productCategory", {
    name: categoryName,
  });
  const currentCategory = await createEntityFixture(page, "productCategory", {
    name: uniqueName(testInfo, "Member category"),
  });
  const productName = uniqueName(testInfo, "Suggested drill");
  // A member's value Cubby disagrees with is listed; a plain guess is not.
  const item = await createEntityFixture(page, "product", {
    name: productName,
    categoryId: currentCategory.id,
  });
  const itemId = await resolveOrThrow(db, "product", item.id);
  const runId = await ensureRun(db, actor, { purpose: "ai_suggest" });

  const seedCategoryAdvice = async () =>
    seedFieldSuggestion(
      db,
      {
        runId,
        entity: "product",
        recordId: itemId,
        field: "categoryId",
        currentValue: currentCategory.id,
        suggestedValue: category.id,
        confidence: 0.91,
        runnerUpValue: null,
        runnerUpConfidence: null,
        model: "typesafe/jev",
        costMicros: 1_250_000,
        kind: "correction",
        status: "pending",
        data: {
          liveInputFingerprint: await fieldInputFingerprint(
            db,
            "product",
            itemId,
            "categoryId",
          ),
        },
      },
      true,
    );
  await seedCategoryAdvice();
  expect(
    await machinery(db, actor, { entity: "product", id: itemId }),
  ).toMatchObject({ totalCostMicros: 1_250_000 });
  expect(await runWork(db, runId)).toMatchObject({
    totalCostMicros: 1_250_000,
    asks: [expect.objectContaining({ costMicros: 1_250_000 })],
  });
  await gotoAuthenticatedPage(page, "/products");
  const productRow = page.getByRole("row").filter({ hasText: productName });
  const badge = productRow.getByRole("button", {
    name: "1 pending suggestion",
  });
  await expect(badge).toBeVisible();
  await badge.click();
  await expect(
    page.getByText("Category", { exact: true }).first(),
  ).toBeVisible();
  await gotoAuthenticatedPage(
    page,
    `/work/suggestions?record=product:${item.id}`,
  );
  // The moved review link lands on Today, scoped to the record.
  await expect(page).toHaveURL(/record=product/);
  const field = needsYou(page)
    .getByRole("list", { name: "Needs you" })
    .getByRole("listitem");
  await expect(field).toHaveCount(1);
  await page.keyboard.press("j");
  await expect(field.getByRole("button")).toHaveAttribute(
    "aria-current",
    "true",
  );
  const card = needsYou(page).getByRole("article");
  await expect(card.getByRole("link", { name: productName })).toBeVisible();
  // The proposed category retains its full-path record label.
  await expect(
    card.locator(`a[href="/product-categories/${category.id}"]`).first(),
  ).toContainText(categoryName);

  expect(
    (
      await getDb(db)
        .select({ categoryId: productTable.categoryId })
        .from(productTable)
        .where(eq(productTable.id, itemId))
    )[0]?.categoryId,
  ).toBe(await resolveOrThrow(db, "productCategory", currentCategory.id));
  const reviewed = page.waitForResponse((response) =>
    dispatchesOperation(response.request(), "suggestion.reviewBatch"),
  );
  await page.keyboard.press("y");
  expect(
    await operationResult(
      await reviewed,
      "suggestion.reviewBatch",
      suggestionReviewBatchOut,
    ),
  ).toMatchObject([{ ok: true, status: "waiting" }]);
  // The answered row leaves the list.
  await expect(field).toHaveCount(0);
  // The offline profile drops queue wakes; drive the committed decision's scope.
  await reconcileNow(db, [{ kind: "fields", key: `product:${itemId}` }]);
  await expect
    .poll(
      async () =>
        (
          await getDb(db)
            .select({ categoryId: productTable.categoryId })
            .from(productTable)
            .where(eq(productTable.id, itemId))
        )[0]?.categoryId,
    )
    .toBe(await resolveOrThrow(db, "productCategory", category.id));
  await page.reload();
  await waitForAppHydration(page);
  await expect(field).toHaveCount(0);
});

// Failure modes: a value Cubby set wears a mark a member's value does not; an
// edit of Cubby's value is lost on reload; the empty field's picker hides
// Cubby's stored guess or marks it selected, or picking it saves something else.
test("Cubby's values read as plain values, edits persist, and the picker offers Cubby's guess", async ({
  page,
}, testInfo) => {
  const { db } = await createEvidenceHarnessContext(page);
  const prefix = uniqueName(testInfo, "Plain value");
  const guessedName = `${prefix} Corner Hardware`;
  const otherName = `${prefix} Garden Supply`;
  const guessed = await createEntityFixture(page, "vendor", {
    name: guessedName,
  });
  const other = await createEntityFixture(page, "vendor", {
    name: otherName,
  });
  const names = [`${prefix} set by Cubby`, `${prefix} still open`];
  const products = await Promise.all(
    names.map((name) => createEntityFixture(page, "product", { name })),
  );
  const [setProduct, openProduct] = products;
  if (!setProduct || !openProduct)
    throw new Error("Synthetic Products are missing");
  const [setId, openId, guessedId, otherId] = await Promise.all([
    resolveOrThrow(db, "product", setProduct.id),
    resolveOrThrow(db, "product", openProduct.id),
    resolveOrThrow(db, "vendor", guessed.id),
    resolveOrThrow(db, "vendor", other.id),
  ]);
  await applyFieldAnswerFixture(db, {
    entity: "product",
    recordId: setId,
    field: "brandId",
    value: guessedId,
  });
  const brandOf = (id: string) => async () =>
    (
      await getDb(db)
        .select({ brandId: productTable.brandId })
        .from(productTable)
        .where(eq(productTable.id, parseEntityId("product", id)))
    )[0]?.brandId ?? null;

  // One saved state: Cubby's value is a plain value with no automatic mark.
  await gotoAuthenticatedPage(page, `/products/${setProduct.id}`);
  await expect(
    page.getByText(guessedName, { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByLabel("Set automatically")).toHaveCount(0);

  // Editing Cubby's value is an ordinary edit; the server records the Miss.
  await page.getByRole("button", { name: "Edit vendor", exact: true }).click();
  await page.keyboard.type(otherName);
  await page.getByRole("option", { name: new RegExp(`^${otherName}`) }).click();
  await expect.poll(brandOf(setId)).toBe(otherId);
  await page.reload();
  await waitForAppHydration(page);
  await expect(
    page.getByText(otherName, { exact: true }).first(),
  ).toBeVisible();

  await applyFieldAnswerFixture(db, {
    entity: "product",
    recordId: openId,
    field: "brandId",
    value: guessedId,
    confidence: 0.62,
    runnerUp: { value: otherId, confidence: 0.21 },
  });
  // The empty field's picker lists Cubby's guess first, never selected.
  await gotoAuthenticatedPage(page, `/products/${openProduct.id}`);
  await expect(page.getByText(guessedName, { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Edit vendor", exact: true }).click();
  const guess = page.getByRole("option", {
    name: /Cubby's guess, 62% sure/,
  });
  await expect(guess).toBeVisible();
  await expect(guess).toHaveAttribute("aria-selected", "false");
  await expect(
    page.getByRole("option", { name: /Cubby's guess, 21% sure/ }),
  ).toBeVisible();
  // With an empty search, Enter picks Cubby's guess.
  const picked = page.waitForResponse((response) =>
    dispatchesOperation(response.request(), "suggestion.review"),
  );
  await page.keyboard.press("Enter");
  expect(
    await operationResult(
      await picked,
      "suggestion.review",
      suggestionReviewOut,
    ),
  ).toMatchObject({ status: "waiting" });
  await reconcileNow(db, [{ kind: "fields", key: `product:${openId}` }]);
  await expect.poll(brandOf(openId)).toBe(guessedId);
  await page.reload();
  await waitForAppHydration(page);
  await expect(
    page.getByText(guessedName, { exact: true }).first(),
  ).toBeVisible();
});

// Prune acceptance acknowledges the remaining saved tags, not the removed token.
test("prunes real Product tags and retains the assignment Decision", async ({
  page,
}, testInfo) => {
  const { db } = await createEvidenceHarnessContext(page);
  const name = uniqueName(testInfo, "Prune decision");
  const product = await seedProductPrerequisite(page, {
    name,
    brandName: "Synthetic brand",
    tags: ["synthetic-brand", "ecosystem", "mount"],
  });
  const id = await resolveOrThrow(db, "product", product.id);
  // The brand decision changes the request the tags field is waiting for.
  await reconcileNow(db, [{ kind: "fields", key: `product:${id}` }], {
    followUp: true,
  });
  await applyFieldAnswerFixture(db, {
    entity: "product",
    recordId: id,
    field: "tags",
    value: ["ecosystem", "mount"],
  });
  // The record's Suggestions offer the stored proposal.
  await gotoAuthenticatedPage(page, `/products/${product.id}`);
  await page
    .getByRole("button", { name: "Use ecosystem, mount", exact: true })
    .click();
  await expect
    .poll(
      async () =>
        (
          await getDb(db)
            .select({ tags: productTable.tags })
            .from(productTable)
            .where(eq(productTable.id, id))
        )[0]?.tags,
    )
    .toEqual(["ecosystem", "mount"]);
  const events = await getDb(db)
    .select({ value: decision.value })
    .from(decision)
    .where(
      sql`${decision.subject}=${`product:${id}`} AND ${decision.channel}=${decisionChannel.enum.assignment} AND ${decision.field}='tags'`,
    );
  expect(events).toContainEqual({ value: ["ecosystem", "mount"] });
});

// Record diagnostics read in the machinery column; a field Sweep remains a deliberate Run.
test("shows kernel diagnostics on Image and Location and follows a field Sweep Run", async ({
  page,
  e2eRuntime,
}, testInfo) => {
  const { seedImagePrerequisite } = await import("./fixtures/photos");
  const { startSweep } = await import("~/server/domains/run/service/sweep");
  const { run } = await import("~/server/db/schema");
  const { db, actor } = await createEvidenceHarnessContext(page);
  const image = await seedImagePrerequisite(
    "synthetic-worker-facts",
    e2eRuntime.objectStorageUrl,
  );
  const location = await createEntityFixture(page, "location", {
    name: uniqueName(testInfo, "Synthetic workshop"),
    type: "room",
  });
  const locationId = await resolveOrThrow(db, "location", location.id);
  await getDb(db)
    .insert(scopeState)
    .values({
      scopeKind: "fields",
      scopeKey: `location:${locationId}`,
      version: 1,
      rules: "synthetic",
      stage: "waiting",
      nextActor: "source:the synthetic survey",
      firstGap: "the signed room survey",
      gaps: [
        {
          kind: "evidence",
          workClass: "evidence_wait",
          input: "the signed room survey",
          actor: "source:the synthetic survey",
          since: "2026-01-10T00:00:00.000Z",
          until: null,
          inputHash: null,
          actions: [],
        },
      ],
    })
    .onConflictDoUpdate({
      target: [scopeState.scopeKind, scopeState.scopeKey],
      set: {
        gaps: sql`excluded.gaps`,
        stage: sql`excluded.stage`,
        nextActor: sql`excluded."nextActor"`,
        firstGap: sql`excluded."firstGap"`,
      },
    });
  for (const path of [`/images/${image.id}`, `/locations/${location.id}`]) {
    await gotoAuthenticatedPage(page, path);
    await expect(
      page.getByRole("complementary", { name: "Machinery", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(
        path.startsWith("/images")
          ? "image-diagnostics.png"
          : "location-diagnostics.png",
      ),
      fullPage: true,
    });
  }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 950 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await gotoAuthenticatedPage(page, `/locations/${location.id}`);
      const panel = page.getByRole("region", {
        name: "Machinery",
        exact: true,
      });
      await expect(panel).toContainText("the signed room survey");
      await expect(panel).toContainText("Held by the synthetic survey");
      await expect(panel).toContainText("Declared by");
      await expect(panel).toContainText("Rechecks when");
      await panel.screenshot({
        path: testInfo.outputPath(`machinery-${width}-${colorScheme}.png`),
      });
    }
  }
  // An empty selected population exercises the Run without owing any model call.
  const runId = await startSweep(db, actor, {
    trigger: "manual",
    families: [
      {
        family: "field",
        scope: {
          targets: [
            {
              entity: "project",
              fields: ["emoji"],
              filters: { name: "Synthetic absent field sweep population" },
            },
          ],
        },
      },
    ],
  });
  const [record] = await getDb(db)
    .select({ shortcode: run.shortcode })
    .from(run)
    .where(eq(run.id, runId));
  if (!record) throw new Error("Sweep Run missing");
  await gotoAuthenticatedPage(page, `/runs/${record.shortcode}`);
  await expect(
    page.getByRole("region", { name: "Work", exact: true }),
  ).toContainText("1 passes");
  await page.screenshot({
    path: testInfo.outputPath("field-sweep-run.png"),
    fullPage: true,
  });
});
