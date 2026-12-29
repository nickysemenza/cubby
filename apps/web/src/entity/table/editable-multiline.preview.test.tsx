import { render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { EditableCell } from "./editable-cell";

it.each(["button", "escape"])(
  "discards a dirty multiline draft through %s",
  async (method) => {
    const save = vi.fn(async () => {});
    render(
      <EditableCell
        value="Original note"
        onSave={save}
        config={{ type: "text", multiline: true }}
        renderValue={(value) => value}
      />,
    );

    await page.getByRole("button", { name: "Original note" }).click();
    const textarea = page.getByRole("textbox");
    await textarea.fill("Unsaved note");
    if (method === "button") {
      await page.getByRole("button", { name: "Cancel editing" }).click();
    } else {
      await userEvent.keyboard("{Escape}");
    }

    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    expect(save).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Original note" }),
    ).toBeInTheDocument();
    const capturePath = import.meta.env.VITE_MULTILINE_CANCEL_CAPTURE_PATH as
      | string
      | undefined;
    if (capturePath && method === "button") {
      await page.screenshot({ path: capturePath });
    }
  },
);
