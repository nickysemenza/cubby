import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { ChipsInput } from "./chips-input";
import { FileDropField } from "./file-drop-field";
import { ForeignAmountInput } from "./foreign-amount-field";
import { Picker } from "./picker";
import { QuantityInput } from "./quantity-input";

describe("form control commits", () => {
  it.each(["1.234", "1000000000001", "-"])(
    "blocks an invalid foreign amount draft (%s) and submits the corrected value",
    async (draft) => {
      const save = vi.fn();
      function Form() {
        const [value, setValue] = useState<number | null>(200);
        return (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              save(value);
            }}
          >
            <ForeignAmountInput
              currency="EUR"
              minorValue={value}
              onMinorChange={setValue}
            />
            <button type="submit">Save</button>
          </form>
        );
      }
      render(<Form />);
      const input = screen.getByRole("textbox");
      const button = screen.getByRole("button", { name: "Save" });
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: draft } });
      await waitFor(() =>
        expect(input.getAttribute("aria-invalid")).toBe("true"),
      );
      fireEvent.blur(input);
      fireEvent.click(button);
      expect(save).not.toHaveBeenCalled();
      expect(input.getAttribute("aria-invalid")).toBe("true");

      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "1.50" } });
      fireEvent.blur(input);
      fireEvent.click(button);
      expect(save).toHaveBeenCalledExactlyOnceWith(150);
    },
  );

  it("clears manual submission errors when the currency changes", async () => {
    const change = vi.fn();
    const draftError = vi.fn();
    const { rerender } = render(
      <ForeignAmountInput
        currency="EUR"
        minorValue={0}
        onMinorChange={change}
        onDraftErrorChange={draftError}
      />,
    );
    const input = screen.getByRole("textbox");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "1.234" } });
    await waitFor(() =>
      expect(draftError).toHaveBeenLastCalledWith(expect.any(String)),
    );
    expect(change).not.toHaveBeenCalled();
    rerender(
      <ForeignAmountInput
        currency="JPY"
        minorValue={0}
        onMinorChange={change}
        onDraftErrorChange={draftError}
      />,
    );
    expect(draftError).toHaveBeenLastCalledWith(null);
    expect(screen.getByRole("textbox")).toHaveValue("0");
  });

  it("keeps invalid quantity text in its row until it can be committed", () => {
    const change = vi.fn();
    const advance = vi.fn();
    render(<QuantityInput value={2} onChange={change} onEnter={advance} />);
    const input = screen.getByRole("textbox");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "1/" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(change).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "1/2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith(0.5);
    expect(advance).toHaveBeenCalledTimes(1);
  });

  it("does not accept a disabled suggested choice through Enter", () => {
    const change = vi.fn();
    render(
      <Picker
        mode="search"
        label="Reference"
        value={null}
        setValue={change}
        enterPicks="blocked"
        items={[
          {
            id: "blocked",
            name: "Blocked",
            presentation: { disabledReason: "Already assigned" },
          },
          { id: "available", name: "Available" },
        ]}
      />,
    );
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(change).not.toHaveBeenCalled();
  });

  it("commits typed text after dismissing an active chip suggestion", () => {
    const change = vi.fn();
    render(
      <>
        <ChipsInput
          value={null}
          onChange={change}
          getSuggestions={() => ["Suggested"]}
        />
        <button type="button">Elsewhere</button>
      </>,
    );
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Typed" } });
    Object.defineProperty(
      screen.getByRole("option", { name: "Suggested" }),
      "scrollIntoView",
      { value: vi.fn() },
    );
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBeTruthy();

    fireEvent.mouseDown(screen.getByRole("button", { name: "Elsewhere" }));
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith(["Typed"]);
  });

  it("leaves an IME candidate in the chip draft until composition ends", () => {
    const change = vi.fn();
    render(<ChipsInput value={null} onChange={change} />);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "例" } });
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(
      true,
    );
    expect(change).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(change).toHaveBeenCalledExactlyOnceWith(["例"]);
  });

  it("applies the extension union before the dropzone counts accepted files", async () => {
    const change = vi.fn();
    const book = new File(["book"], "Book.EPUB", { type: "text/plain" });
    const binary = new File(["binary"], "sample.bin", {
      type: "application/octet-stream",
    });
    render(
      <FileDropField
        accept=".epub,application/epub+zip"
        label="Upload"
        onFilesAdded={change}
      />,
    );

    fireEvent.drop(screen.getByRole("button", { name: "Upload" }), {
      dataTransfer: {
        files: [book, binary],
        items: [book, binary].map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
        })),
        types: ["Files"],
      },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      'File "sample.bin" is not an accepted file type.',
    );
    expect(change).toHaveBeenCalledExactlyOnceWith([book]);
  });
});
