import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { deferredImport } from "./support/deferred-import";

const catalogFixtures = await deferredImport(
  () => import("./fixtures/catalog"),
);

// Wardrobe is the generic Inventory list narrowed to an owner and the apparel
// category family; the same list answers for any member.
const wardrobeUrl = (owner: string) =>
  `/inventory?owner=${owner}&categoryFeature=apparel&view=shelf`;

test("wardrobe lists only the owner's entries and follows explicit ownership edits", async ({
  page,
}) => {
  const name = `Wardrobe ${Date.now()}`;
  const { seedWardrobePrerequisites } = await catalogFixtures();
  const { owner, entry, location } = await seedWardrobePrerequisites(
    page,
    name,
  );
  await gotoAuthenticatedPage(
    page,
    `/locations/${location.id}#inventory`,
    page.locator("#inventory"),
  );
  await page.locator("#inventory").scrollIntoViewIfNeeded();
  await expect(
    page.getByRole("columnheader", { name: /Reorder Owner column/ }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("row")
      .filter({ hasText: `${name} shirt` })
      .getByText(`${name} owner`, { exact: true }),
  ).toBeVisible();
  const ownCard = page.getByRole("link", {
    name: `${name} shirt`,
    exact: true,
  });
  await gotoAuthenticatedPage(page, wardrobeUrl(owner.id), ownCard);
  await expect(
    page.getByRole("link", {
      name: `${name} drawer`,
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", {
      name: `${name} other drawer`,
      exact: true,
    }),
  ).toHaveCount(0);

  await gotoAuthenticatedPage(
    page,
    `/inventory/${entry.id}`,
    page.locator("[data-facts-group]").first(),
  );
  await page
    .getByRole("button", { name: "How owner is determined", exact: true })
    .click();
  // Reset saves inheritance intent immediately; the published ownership result
  // can remain missing until the bulk pass. Household is an explicit decision.
  await page
    .getByRole("button", { name: "Let Cubby decide", exact: true })
    .click();
  // The fact row stays mounted, so the explanation stays open on its result.
  await expect(
    page.getByText("Cubby decides this", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Set to Household", exact: true })
    .click();
  await expect(
    page.getByText("Household", { exact: true }).first(),
  ).toBeVisible();

  await gotoAuthenticatedPage(
    page,
    wardrobeUrl(owner.id),
    page.getByRole("heading", { name: "Inventory", exact: true }),
  );
  await expect(ownCard).toHaveCount(0);
});
