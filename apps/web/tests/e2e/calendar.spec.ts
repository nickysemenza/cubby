import { waitForDndMutation } from "./support/dnd-helpers";
import { seedTaskPrerequisite } from "./fixtures/catalog";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("calendar events open the floating inspector, edit through the dialog, and close on Escape", async ({
  page,
}, testInfo) => {
  const name = `e2e inline calendar task ${Date.now()}-${testInfo.workerIndex}-${testInfo.repeatEachIndex}`;
  const updatedName = `${name} edited`;
  await seedTaskPrerequisite(page, {
    name,
    due: { start: "2026-07-16", end: null },
  });
  await gotoAuthenticatedPage(page, "/calendar?date=2026-07-01");

  const event = page.getByRole("button", { name: `${name}, All day` }).first();
  await event.click();
  const inspector = page.getByRole("complementary", { name: "Task inspector" });
  await expect(inspector).toBeVisible();
  await inspector.getByRole("button", { name: "Edit record" }).click();

  const editor = page.getByRole("dialog", { name: "Edit Task" });
  await editor.getByLabel("Name").fill(updatedName);
  const committed = waitForDndMutation(page, "task");
  await editor.getByRole("button", { name: "Save changes" }).click();
  await committed;
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const updatedEvent = page
    .getByRole("button", { name: `${updatedName}, All day` })
    .first();
  await expect(updatedEvent).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(inspector).toHaveCount(0);
});
