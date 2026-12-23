import { inArray } from "drizzle-orm";
import { getDb } from "~/server/db/helpers/core";
import { product, productCatalogEntry } from "~/server/db/schema";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { createEntityFixture, getFixtureDb } from "./fixtures/core";

// A folded row hides its members, so losing its count or its toggle anywhere
// between the query and the table hides Products with no sign of it.
test("Products shows a group as one row that says its sizes and opens to them", async ({
  page,
}) => {
  const brand = await createEntityFixture(page, "vendor", {
    name: "Foldwell Paints",
  });
  const sizes = ["8 oz", "16 oz", "32 oz"];
  const members = await Promise.all(
    sizes.map((size) =>
      createEntityFixture(page, "product", {
        name: `Foldwell Satin Varnish ${size}`,
        brandId: brand.id,
      }),
    ),
  );
  const db = getDb(getFixtureDb());
  const rows = await db
    .select({ id: product.id, name: product.name })
    .from(product)
    .where(
      inArray(
        product.shortcode,
        members.map((member) => member.id),
      ),
    );
  const groupKey = crypto.randomUUID();
  await db.insert(productCatalogEntry).values(
    rows.map((row) => ({
      productId: row.id,
      groupKey,
      facts: {
        amount: {
          value: row.name.replace("Foldwell Satin Varnish ", ""),
          from: "name" as const,
        },
      },
      factsHash: "e2e",
    })),
  );

  await gotoAuthenticatedPage(page, "/products?searchQuery=foldwell+varnish");
  const table = page.getByRole("table", { name: "Products table" });
  const links = table.getByRole("link", { name: /Foldwell Satin Varnish/u });
  const toggle = table.getByRole("button", {
    name: /^Expand Foldwell Satin Varnish .*, 3 sizes$/u,
  });
  await expect(toggle).toBeVisible();
  await expect(links).toHaveCount(0);

  await toggle.click();
  await expect(links).toHaveCount(3);
  for (const size of sizes)
    await expect(
      table.getByRole("link", { name: `Foldwell Satin Varnish ${size}` }),
    ).toBeVisible();
});
