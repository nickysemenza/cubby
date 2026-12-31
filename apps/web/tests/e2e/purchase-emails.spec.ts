/**
 * Failure modes: a matching total on a Purchase without an order number must
 * show as Suggested (and a same-total order with a different order number must
 * not); a dismissal must survive a reload; Link must replace it; the Email page
 * must keep the Gmail original. Exact order numbers link automatically.
 */
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { deferredImport } from "./support/deferred-import";

const mailFixtures = await deferredImport(() => import("./fixtures/mail"));

test("reviews an Email's Purchase link from the Purchase's Emails section", async ({
  page,
  e2eRuntime,
}) => {
  const { seedVendorMailReviewPrerequisite } = await mailFixtures();
  const seed = await seedVendorMailReviewPrerequisite(
    page,
    `Synthetic Outfitters ${Date.now()}`,
    e2eRuntime.objectStorageUrl,
  );
  await gotoAuthenticatedPage(
    page,
    `/purchases/${seed.purchase.shortcode}#emails`,
    page.locator("#emails"),
  );
  const emails = page.locator("#emails");
  await emails.scrollIntoViewIfNeeded();
  const row = emails
    .getByRole("row")
    .filter({ has: page.getByText("Synthetic order receipt") });
  // Import can read "Linked" too, so the link's own state is read from its column.
  const link = row.locator('[data-column-id="linkState"]');
  await expect(link.getByText("Suggested", { exact: true })).toBeVisible();
  const choose = async (action: string) => {
    await row.getByRole("button", { name: "Row actions" }).click();
    await page.getByRole("menuitem", { name: action }).click();
  };

  await choose("Dismiss for this Purchase");
  await expect(link.getByText("Dismissed", { exact: true })).toBeVisible();
  await page.reload();
  await expect(link.getByText("Dismissed", { exact: true })).toBeVisible();
  await choose("Link to this Purchase");
  await expect(link.getByText("Linked", { exact: true })).toBeVisible();

  await row.getByRole("link", { name: "Synthetic order receipt" }).click();
  await expect(
    page.getByRole("link", { name: "Open in Gmail" }),
  ).toHaveAttribute(
    "href",
    /^https:\/\/mail\.google\.com\/mail\/u\/0\/#all\/synthetic-thread-/u,
  );
  // Linking is the member's relevance evidence.
  await expect(page.getByText("Related").first()).toBeVisible();
});
