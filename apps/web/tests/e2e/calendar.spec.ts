import { waitForDndMutation } from "./support/dnd-helpers";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { deferredImport } from "./support/deferred-import";

const catalogFixtures = await deferredImport(
  () => import("./fixtures/catalog"),
);

test("calendar events open under their day in the floating inspector, edit in place, and step back on Escape", async ({
  page,
}, testInfo) => {
  const name = `e2e inline calendar task ${Date.now()}-${testInfo.workerIndex}-${testInfo.repeatEachIndex}`;
  const updatedName = `${name} edited`;
  const { seedTaskPrerequisite } = await catalogFixtures();
  await seedTaskPrerequisite(page, {
    name,
    due: { start: "2026-07-16", end: null },
  });
  await gotoAuthenticatedPage(page, "/calendar?date=2026-07-01");

  const event = page.getByRole("button", { name, exact: true }).first();
  await expect(event).toHaveAttribute("data-all-day", "true");
  await event.click();
  // The record opens as a level under its day: `Thursday, July 16 › task`.
  const inspector = page.getByRole("complementary", {
    name: "Thursday, July 16",
  });
  await expect(inspector).toBeVisible();
  await expect(
    inspector.getByRole("navigation", { name: "Panel path" }),
  ).toContainText(name);
  await expect(page).toHaveURL(/day=2026-07-16/);
  await expect(page).toHaveURL(/record=task(:|%3A)/);
  await inspector.getByRole("button", { name: "Edit record" }).click();

  const editor = inspector.getByRole("region", { name: "Edit Task" });
  await expect(editor).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await editor.getByLabel("Name").fill(updatedName);
  const committed = waitForDndMutation(page, "task");
  await editor.getByRole("button", { name: "Save changes" }).click();
  await committed;
  await expect(editor).toHaveCount(0);

  const updatedEvent = page
    .getByRole("button", { name: updatedName, exact: true })
    .first();
  await expect(updatedEvent).toBeVisible();
  // Esc steps back one level to the day, then closes.
  await page.keyboard.press("Escape");
  await expect(
    inspector.getByRole("navigation", { name: "Panel path" }),
  ).toHaveCount(0);
  await expect(page).not.toHaveURL(/record=/);
  await expect(inspector).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(inspector).toHaveCount(0);
});
