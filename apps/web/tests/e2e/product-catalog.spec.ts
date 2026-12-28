import { eq, inArray, sql } from "drizzle-orm";
import { getDb } from "~/server/db/helpers/core";
import {
  catalogTable,
  product,
  productCatalogEntry,
  productCategory,
} from "~/server/db/schema";
import { seedProductCategoryPrerequisite } from "./fixtures/catalog";
import { createEntityFixture, getFixtureDb } from "./fixtures/core";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

// Exercises the real Products -> Catalog switch -> Category tile -> Catalog tables
// -> real Product side panel -> Category page flow with live cellsHash validation.
test("Products Catalog switch opens seeded tables with specs, group band, real side panel, and category page", async ({
  page,
}) => {
  const tag = crypto.randomUUID().slice(0, 6);
  const brand = await createEntityFixture(page, "vendor", {
    name: `Alder Brass ${tag}`,
  });
  const parentCat = await seedProductCategoryPrerequisite(page, {
    name: `Press fittings ${tag}`,
  });
  const subCat = await seedProductCategoryPrerequisite(page, {
    name: `Pipe adapters ${tag}`,
    parentId: parentCat.id,
  });

  const elbowHalf = await createEntityFixture(page, "product", {
    name: `1/2 in. Copper Press Elbow ${tag}`,
    brandId: brand.id,
    categoryId: parentCat.id,
    size: "1/2 in.",
  });
  const elbowThreeQuarter = await createEntityFixture(page, "product", {
    name: `3/4 in. Copper Press Elbow ${tag}`,
    brandId: brand.id,
    categoryId: parentCat.id,
    size: "3/4 in.",
  });
  const teeHalf = await createEntityFixture(page, "product", {
    name: `1/2 in. Copper Press Tee ${tag}`,
    brandId: brand.id,
    categoryId: parentCat.id,
    size: "1/2 in.",
  });
  const nippleHalf = await createEntityFixture(page, "product", {
    name: `1/2 in. x 2 in. Brass Pipe Nipple ${tag}`,
    brandId: brand.id,
    categoryId: parentCat.id,
    size: "2 in.",
  });
  await createEntityFixture(page, "product", {
    name: `1/2 in. Press to Sweat Adapter ${tag}`,
    brandId: brand.id,
    categoryId: subCat.id,
    size: "1/2 in.",
  });

  const db = getDb(getFixtureDb());
  const [catRow] = await db
    .select({ id: productCategory.id })
    .from(productCategory)
    .where(eq(productCategory.shortcode, parentCat.id));
  if (!catRow) throw new Error("Seeded parent category row not found");

  const [fittingsTable, nipplesTable] = await db
    .insert(catalogTable)
    .values([
      {
        categoryId: catRow.id,
        title: "Copper press fittings",
        position: 0,
        columns: [
          { key: "shape", label: "Shape", kind: "text" },
          { key: "connection", label: "Connection", kind: "text" },
        ],
      },
      {
        categoryId: catRow.id,
        title: "Brass pipe nipples",
        position: 1,
        columns: [{ key: "material", label: "Material", kind: "text" }],
      },
    ])
    .returning({ id: catalogTable.id });
  if (!fittingsTable || !nipplesTable) {
    throw new Error("Failed to seed CatalogTable rows");
  }

  // Compute each seeded Product's inputsHash identically to `inputsHashSql`.
  const seededShortcodes = [
    elbowHalf.id,
    elbowThreeQuarter.id,
    teeHalf.id,
    nippleHalf.id,
  ];
  const productRows = await db
    .select({
      id: product.id,
      shortcode: product.shortcode,
      inputsHash: sql<string>`md5(jsonb_build_array(${product.name}, ${product.brandId}, ${product.categoryId}, ${product.size}, ${product.color})::text)`,
    })
    .from(product)
    .where(inArray(product.shortcode, seededShortcodes));

  const byShortcode = new Map(productRows.map((row) => [row.shortcode, row]));
  const rowFor = (shortcode: string) => {
    const found = byShortcode.get(shortcode);
    if (!found) throw new Error(`Missing product row for ${shortcode}`);
    return found;
  };

  const groupKey = crypto.randomUUID();
  const elbowHalfRow = rowFor(elbowHalf.id);
  const elbowThreeQuarterRow = rowFor(elbowThreeQuarter.id);
  const teeHalfRow = rowFor(teeHalf.id);
  const nippleHalfRow = rowFor(nippleHalf.id);

  await db.insert(productCatalogEntry).values([
    {
      productId: elbowHalfRow.id,
      groupKey,
      facts: { size: { value: "1/2 in.", from: "size" } },
      factsHash: elbowHalfRow.inputsHash,
      tableId: fittingsTable.id,
      cells: {
        shape: { value: "90° elbow", from: "name" },
        connection: { value: "Press", from: "name" },
      },
      cellsHash: elbowHalfRow.inputsHash,
    },
    {
      productId: elbowThreeQuarterRow.id,
      groupKey,
      facts: { size: { value: "3/4 in.", from: "size" } },
      factsHash: elbowThreeQuarterRow.inputsHash,
      tableId: fittingsTable.id,
      cells: {
        shape: { value: "90° elbow", from: "name" },
        connection: { value: "Press", from: "name" },
      },
      cellsHash: elbowThreeQuarterRow.inputsHash,
    },
    {
      productId: teeHalfRow.id,
      groupKey: null,
      facts: {},
      factsHash: teeHalfRow.inputsHash,
      tableId: fittingsTable.id,
      cells: {
        shape: { value: "Equal tee", from: "name" },
        connection: { value: "Press", from: "name" },
      },
      cellsHash: teeHalfRow.inputsHash,
    },
    {
      productId: nippleHalfRow.id,
      groupKey: null,
      facts: {},
      factsHash: nippleHalfRow.inputsHash,
      tableId: nipplesTable.id,
      cells: {
        material: { value: "Red brass", from: "name" },
      },
      cellsHash: nippleHalfRow.inputsHash,
    },
  ]);

  // 1) Open /products and switch to Catalog using the visible header segmented control.
  await gotoAuthenticatedPage(page, "/products");
  const viewSwitch = page.getByRole("group", { name: "Products view" });
  await expect(viewSwitch).toBeVisible();
  await viewSwitch.getByRole("button", { name: "Catalog" }).click();
  await expect(page).toHaveURL(/view=catalog/u);
  await expect(
    viewSwitch.getByRole("button", { name: "Catalog" }),
  ).toHaveAttribute("aria-pressed", "true");

  // 2) Open the seeded category tile and see both tables, live spec cells, group band, and subcategory tile.
  await page
    .getByRole("button", { name: new RegExp(`Press fittings ${tag}`) })
    .click();
  const fittingsSection = page.getByRole("region", {
    name: /Copper press fittings/u,
  });
  const nipplesSection = page.getByRole("region", {
    name: /Brass pipe nipples/u,
  });
  await expect(fittingsSection).toBeVisible();
  await expect(nipplesSection).toBeVisible();
  await expect(fittingsSection.getByText("Equal tee")).toBeVisible();
  await expect(nipplesSection.getByText("Red brass")).toBeVisible();
  await expect(fittingsSection.locator("[data-catalog-group]")).toContainText(
    `Copper Press Elbow ${tag}`,
  );
  await expect(
    page.getByRole("region", { name: "Subcategories" }).getByRole("button", {
      name: new RegExp(`Pipe adapters ${tag}`),
    }),
  ).toBeVisible();

  // 3) Click a non-link cell on a row and verify the side detail panel loads the real Product.
  await fittingsSection.getByText("Equal tee").click();
  const inspector = page.locator("[data-floating-inspector]");
  await expect(inspector).toBeVisible();
  await expect(
    inspector.getByText(`1/2 in. Copper Press Tee ${tag}`),
  ).toBeVisible();
  await expect(inspector.getByText(`Alder Brass ${tag}`)).toBeVisible();

  // 4) Open the Category page directly and see the same tables, specs, group band, and subcategories.
  await gotoAuthenticatedPage(page, `/product-categories/${parentCat.id}`);
  const categoryFittings = page.getByRole("region", {
    name: /Copper press fittings/u,
  });
  await expect(categoryFittings).toBeVisible();
  await expect(categoryFittings.getByText("Equal tee")).toBeVisible();
  // The category's own facts sit beside its tables.
  const about = page.getByRole("region", { name: "About", exact: true });
  await expect(about).toBeVisible();
  const [tablesBox, aboutBox] = await Promise.all([
    categoryFittings.boundingBox(),
    about.boundingBox(),
  ]);
  expect(tablesBox!.x + tablesBox!.width).toBeLessThan(aboutBox!.x);
  await expect(
    page
      .getByRole("region", { name: /Brass pipe nipples/u })
      .getByText("Red brass"),
  ).toBeVisible();
  await expect(categoryFittings.locator("[data-catalog-group]")).toContainText(
    `Copper Press Elbow ${tag}`,
  );
  await expect(
    page.getByRole("region", { name: "Subcategories" }).getByRole("link", {
      name: new RegExp(`Pipe adapters ${tag}`),
    }),
  ).toBeVisible();
});
