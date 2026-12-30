import { resolveProductBrandName } from "~/domains/vendor/server/repo/product-brand";

import type { EntityOverrides } from "#web/tooling/factories/build.ts";
import { taxonomyShortcode } from "#web/tooling/test/product-category-fixtures.ts";
import type { Page } from "@playwright/test";

import { createFixtureGraph, createEntityFixture } from "./core";

/** Seed a synthetic taxonomy node when a browser flow needs a stable route. */
export const seedProductCategoryPrerequisite = (
  page: Page,
  opts: {
    name: string;
    parentId?: string | null;
  },
) =>
  createEntityFixture(page, "productCategory", {
    name: opts.name,
    aliases: [],
    description: null,
    parentId: opts.parentId ?? null,
    sortOrder: 0,
    feature: null,
  });

export const seedTaskPrerequisite = (
  page: Page,
  opts: {
    name: string;
    due?: EntityOverrides<"task">["due"];
  },
) =>
  createEntityFixture(page, "task", {
    name: opts.name,
    trade: "other",
    due: opts.due,
  });

export const seedProductPrerequisite = (
  page: Page,
  opts: EntityOverrides<"product"> & { name: string; brandName?: string },
) =>
  createFixtureGraph(page, async (create, db) => {
    const { brandName, brandId, ...product } = opts;
    const reference =
      brandId !== undefined
        ? brandId
        : await resolveProductBrandName(db, brandName ?? "E2E fixture");
    return create("product", { ...product, brandId: reference });
  });

export const seedInventoryPrerequisites = (
  page: Page,
  opts: {
    locationName: string;
    products: Array<{ name: string; quantity: number; unit: string }>;
  },
) =>
  createFixtureGraph(page, async (create, db) => {
    const location = await create("location", {
      name: opts.locationName,
      type: "room",
      parentId: null,
    });
    const brandId = await resolveProductBrandName(db, "E2E fixture");
    const products = [];
    for (const product of opts.products) {
      const created = await create("product", {
        name: product.name,
        brandId,
        tags: [],
      });
      await create("inventory", {
        productId: created.id,
        locationId: location.id,
        amount: { value: product.quantity, unit: product.unit },
      });
      products.push(created);
    }
    return { products, location };
  });

/** One catalog garment, two independently owned quantities in different places. */
export async function seedWardrobePrerequisites(page: Page, name: string) {
  return createFixtureGraph(page, async (create, db) => {
    const owner = await create("ledgerParty", {
      name: `${name} owner`,
      kind: "member",
    });
    const other = await create("ledgerParty", {
      name: `${name} other`,
      kind: "guest",
    });
    const location = await create("location", {
      name: `${name} drawer`,
      type: "room",
      parentId: null,
    });
    const otherLocation = await create("location", {
      name: `${name} other drawer`,
      type: "room",
      parentId: null,
    });
    const brandId = await resolveProductBrandName(db, "Fixture");
    const product = await create("product", {
      name: `${name} shirt`,
      brandId,
      categoryId: taxonomyShortcode("apparel"),
    });
    const entry = await create("inventory", {
      productId: product.id,
      locationId: location.id,
      amount: { value: 3, unit: "each" },
      ownershipMode: "explicit",
      ownerLedgerPartyId: owner.id,
    });
    await create("inventory", {
      productId: product.id,
      locationId: otherLocation.id,
      amount: { value: 7, unit: "each" },
      ownershipMode: "explicit",
      ownerLedgerPartyId: other.id,
    });
    return { owner, location, entry };
  });
}
