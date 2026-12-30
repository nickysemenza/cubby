import { render } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { InspectableValue } from "./inspectable-value";

it("keeps keyboard focus when the lazy raw-value preview opens and closes", async () => {
  render(
    <>
      <button type="button">Before raw value</button>
      <InspectableValue value="Raw fixture">Readable fixture</InspectableValue>
      <button type="button">After raw value</button>
    </>,
  );

  await page.getByRole("button", { name: "Before raw value" }).click();
  await userEvent.tab();
  const trigger = page.getByRole("button", { name: /Readable fixture/ });
  await expect.element(trigger).toHaveFocus();
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await expect.element(page.getByText("Raw fixture")).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});
