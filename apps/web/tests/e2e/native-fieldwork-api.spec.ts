import { inventoryFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/inventory";
import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { entityApi } from "./support/entity-api";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { initiateUploadWithoutEntityResponseSchema } from "@cubby/schemas/image";

import { productCreateWithInventoryOut } from "@cubby/schemas/product-capture";
import { scanAtLocationOut } from "@cubby/schemas/scan";
import type { APIResponse, Page } from "@playwright/test";
import { z } from "zod";

import { toWire } from "~/lib/operation-wire";
import { browserOperationPath } from "~/lib/browser-operation-path";

import { expect, test } from "./support/e2e-test";
import { uniqueName } from "./support/e2e-helpers";
import { createEntityFixture } from "./fixtures/core";
import { deferredImport } from "./support/deferred-import";

const inventoryWithLocationAndProductOut = inventoryFieldEnvelopeSchemas.detail;
const productWithFoodOut = productFieldEnvelopeSchemas.detail;

const catalogFixtures = await deferredImport(
  () => import("./fixtures/catalog"),
);

// The native app owns scan, recount, sweep, and the location photo pass; the
// web screens that used to exercise these endpoints are gone. These tests keep
// the operation contracts the app calls observable at the HTTP boundary.
// Transaction rollback and refused-placement retries stay in the real-PG
// command regressions.

const itemPhoto = fileURLToPath(
  new URL("./fixtures/synthetic-wardrobe-shirt.png", import.meta.url),
);

const jsonBody = z.json();
type JsonBody = z.infer<typeof jsonBody>;

async function post(
  page: Page,
  baseURL: string | undefined,
  path: string,
  data: JsonBody,
) {
  const operation = path.replace("/", ".");
  return page.request.post(browserOperationPath(operation), {
    headers: { Origin: baseURL ?? "" },
    data: { operation, input: data },
  });
}

async function json(response: APIResponse) {
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  // Raw envelope: entityApi's json() is already unwrapped.
  return JSON.parse(text).data;
}

test("a staged photo and reviewed placement commit one Product with one each", async ({
  page,
  baseURL,
}, testInfo) => {
  const location = await createEntityFixture(page, "location", {
    name: uniqueName(testInfo, "Synthetic capture shelf"),
    type: "shelf",
    parentId: null,
  });
  const name = uniqueName(testInfo, "Synthetic capture clamp");

  const staged = toWire(
    initiateUploadWithoutEntityResponseSchema,
    "output",
  ).parse(
    await json(
      await post(page, baseURL, "image/uploadImage", {
        filename: "synthetic-wardrobe-shirt.png",
        contentType: "image/png",
        size: statSync(itemPhoto).size,
        entityKind: "PRODUCT",
      }),
    ),
  );
  const uploaded = await page.request.put(staged.uploadUrl, {
    data: readFileSync(itemPhoto),
    headers: { "content-type": "image/png" },
  });
  expect(uploaded.ok()).toBe(true);

  const committed = toWire(productCreateWithInventoryOut, "output").parse(
    await json(
      await post(page, baseURL, "product/createWithInventory", {
        product: {
          name: `misc: ${name}`,
          brandId: null,
          pendingImageIds: [staged.imageId],
        },
        inventory: {
          locationId: location.id,
          placement: "stock",
          amount: { value: 1, unit: "each" },
        },
      }),
    ),
  );
  expect(
    (fieldValueOf(committed.product.fields.images) ?? []).map(
      (image) => image.id,
    ),
  ).toEqual([staged.imageId]);
  expect(fieldValueOf(committed.inventory.fields.amount)).toEqual({
    value: 1,
    unit: "each",
  });

  const product = toWire(productWithFoodOut, "output").parse(
    await json(
      await entityApi(page.request).get("product", committed.product.id, {}),
    ),
  );
  const inventory = toWire(inventoryWithLocationAndProductOut, "output").parse(
    await json(
      await entityApi(page.request).get(
        "inventory",
        committed.inventory.id,
        {},
      ),
    ),
  );
  expect(product.inventoryEntry.map((entry) => entry.id)).toEqual([
    inventory.id,
  ]);
  expect(fieldValueOf(inventory.fields.amount)).toEqual({
    value: 1,
    unit: "each",
  });
  expect(inventory).toMatchObject({
    product: { id: product.id },
    location: { id: location.id },
    placement: "stock",
  });
});

// Regression: a re-sweep of a correct shelf must confirm, never increment.
test("scanning a product already on the shelf confirms it without changing its amount", async ({
  page,
  baseURL,
}, testInfo) => {
  const location = await createEntityFixture(page, "location", {
    name: uniqueName(testInfo, "Synthetic sweep shelf"),
    type: "shelf",
    parentId: null,
  });
  const { seedProductPrerequisite } = await catalogFixtures();
  const product = await seedProductPrerequisite(page, {
    name: uniqueName(testInfo, "Synthetic sweep level"),
  });
  const entry = await createEntityFixture(page, "inventory", {
    productId: product.id,
    locationId: location.id,
    amount: { value: 2, unit: "each" },
    placement: "stock",
  });

  for (const _ of [1, 2]) {
    const result = toWire(scanAtLocationOut, "output").parse(
      await json(
        await post(page, baseURL, "inventory/scanAtLocation", {
          locationId: location.id,
          code: { kind: "product", value: product.id },
        }),
      ),
    );
    expect(result.outcome).toBe("confirmed");
    expect(result.strays).toEqual([]);
  }

  const after = toWire(inventoryWithLocationAndProductOut, "output").parse(
    await json(await entityApi(page.request).get("inventory", entry.id, {})),
  );
  expect(fieldValueOf(after.fields.amount)).toEqual({ value: 2, unit: "each" });
});

test("a recount commits its resolutions against the loaded snapshot and refuses a stale one", async ({
  page,
  baseURL,
}, testInfo) => {
  const location = await createEntityFixture(page, "location", {
    name: uniqueName(testInfo, "Synthetic recount bin"),
    type: "shelf",
    parentId: null,
  });
  const { seedProductPrerequisite } = await catalogFixtures();
  const product = await seedProductPrerequisite(page, {
    name: uniqueName(testInfo, "Synthetic recount wrench"),
  });
  const entry = await createEntityFixture(page, "inventory", {
    productId: product.id,
    locationId: location.id,
    placement: "stock",
  });

  const snapshot = await json(
    await post(page, baseURL, "inventory/locationSnapshot", {
      locationId: location.id,
    }),
  );
  const payload = {
    locationId: location.id,
    expectedInventoryEntryIds: [entry.id],
    snapshotToken: snapshot.snapshotToken,
    resolutions: [{ inventoryEntryId: entry.id, kind: "verify" }],
  };

  const committed = await post(
    page,
    baseURL,
    "inventory/reconcileSession",
    payload,
  );
  expect(committed.status(), await committed.text()).toBe(200);

  // Another device stocked this bin after the snapshot was taken.
  await createEntityFixture(page, "inventory", {
    productId: (
      await seedProductPrerequisite(page, {
        name: uniqueName(testInfo, "Synthetic recount late arrival"),
      })
    ).id,
    locationId: location.id,
    placement: "stock",
  });
  const stale = await post(
    page,
    baseURL,
    "inventory/reconcileSession",
    payload,
  );
  expect(stale.ok()).toBe(false);
});
