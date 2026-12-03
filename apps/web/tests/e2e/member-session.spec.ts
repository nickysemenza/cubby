import { createEntityFixture, ensureMemberParty } from "./fixtures/core";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("a member claims and ends a session for Vendor research", async ({
  page,
}) => {
  await ensureMemberParty(page, "Synthetic session member");
  const name = `Synthetic session vendor ${Date.now()}`;
  await createEntityFixture(page, "vendor", { name, website: null });
  await gotoAuthenticatedPage(
    page,
    `/work/queue?view=external&entity=vendor&reason=vendor_website&query=${encodeURIComponent(name)}`,
  );
  await page.getByRole("button", { name: "Open in Records" }).click();
  const row = page.getByRole("row").filter({
    has: page.getByRole("link", { name, exact: true }),
  });
  await expect(row).toBeVisible();
  await row.getByRole("checkbox", { name: "Select row" }).click();
  await page.getByRole("button", { name: "Start Member session" }).click();
  await expect(page.getByText(/: claimed/)).toBeVisible();
  await page.getByRole("button", { name: "Renew assignments" }).click();
  await page.getByRole("button", { name: "Check completion" }).click();
  await expect(page.getByRole("alert")).toContainText(/receipt/);
  await page.getByRole("button", { name: "End session" }).click();
  await expect(page.getByText(/: released/)).toBeVisible();
});
