import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { EditableCell, EditableDateRangeCell } from "./editable-cell";

describe("EditableCell component", () => {
  it("enters edit mode on click", async () => {
    render(
      <EditableCell
        value="Test Value"
        onSave={vi.fn()}
        config={{ type: "text" }}
        renderValue={(v) => <span>{v}</span>}
      />,
    );

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeInTheDocument();
    });
  });

  it("opens when a contextual host directs focus to the cell", async () => {
    render(
      <EditableCell
        value={null}
        onSave={vi.fn()}
        config={{ type: "number", step: "1", placeholder: "Unknown" }}
        renderValue={(v) => <span>{v ?? "Unknown"}</span>}
        autoOpen
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("spinbutton")).toBeInTheDocument();
    });
  });

  it("saves on check button click", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <EditableCell
        value="Old"
        onSave={onSave}
        config={{ type: "text" }}
        renderValue={(v) => <span>{v}</span>}
      />,
    );

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeInTheDocument();
    });

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "New" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save value" }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith("New");
    });
  });

  it("cancels on X button click", async () => {
    const onSave = vi.fn();
    render(
      <EditableCell
        value="Original"
        onSave={onSave}
        config={{ type: "text" }}
        renderValue={(v) => <span data-testid="display">{v}</span>}
      />,
    );

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel editing" }));

    await waitFor(() => {
      expect(screen.getByTestId("display")).toHaveTextContent("Original");
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it("preserves the draft and recovers input focus when a text save rejects", async () => {
    const onSave = vi
      .fn()
      .mockRejectedValueOnce(new Error("Temporary save error"))
      .mockResolvedValueOnce(undefined);
    render(
      <EditableCell
        value="Original"
        onSave={onSave}
        config={{ type: "text" }}
        renderValue={(v) => <span data-testid="display">{v}</span>}
      />,
    );

    fireEvent.click(screen.getByRole("button"));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Failed draft" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Temporary save error",
    );
    expect(input).toHaveValue("Failed draft");
    await waitFor(() => {
      expect(input).toHaveFocus();
    });

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(2);
      expect(onSave).toHaveBeenLastCalledWith("Failed draft");
    });
  });
});

describe("EditableCell currency editor (clearable)", () => {
  // `clearable` lets a currency field with a fallback (Product.price reverting
  // to an Expense-derived price) be returned to null with one click, instead
  // of requiring "select all, delete, Save" — and its `label` names what
  // clearing lands on, since an emptied box and a value that happens to equal
  // the fallback look identical otherwise.
  it("saves null through the clear affordance when clearable, without touching the input", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <EditableCell
        value={20}
        onSave={onSave}
        config={{
          type: "currency",
          clearable: { label: "Revert to $12.00 (derived)" },
        }}
        renderValue={(v) => <span data-testid="display">{String(v)}</span>}
      />,
    );

    fireEvent.click(screen.getByRole("button"));
    const input = await screen.findByRole("spinbutton");
    // The clear button commits null directly — the input is left untouched.
    expect(input).toHaveValue(20);

    fireEvent.click(
      screen.getByRole("button", { name: "Revert to $12.00 (derived)" }),
    );

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(null);
    });
  });
});

describe("EditableCell select editor (commit-on-pick)", () => {
  const OPTIONS = [
    { value: "a", label: "Apple" },
    { value: "b", label: "Banana" },
  ];

  // The select editor reads Cubby's stored guess through React Query.
  const queryClient = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const renderSelect = (value: string | null, onSave: () => Promise<void>) =>
    render(
      <EditableCell
        value={value}
        onSave={onSave}
        config={{ type: "select", options: OPTIONS }}
        renderValue={(v) => <span data-testid="display">{String(v)}</span>}
      />,
      { wrapper },
    );

  /** Enter edit mode; the shared picker auto-opens ready for selection. */
  const openDropdown = async () => {
    fireEvent.click(screen.getByRole("button"));
    await screen.findByRole("option", { name: "Apple" });
  };

  it("saves on pick and closes — no ✓ confirm step", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderSelect("a", onSave);

    await openDropdown();
    fireEvent.click(await screen.findByRole("option", { name: "Banana" }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith("b");
    });
    await waitFor(() => {
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("display")).toHaveTextContent("a");
  });

  it("picking the current value closes without saving", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    renderSelect("a", onSave);

    await openDropdown();
    fireEvent.click(await screen.findByRole("option", { name: "Apple" }));

    await waitFor(() => {
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it("saves null through the clear affordance when clearable", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <EditableCell
        value="a"
        onSave={onSave}
        config={{ type: "select", options: OPTIONS, clearable: true }}
        renderValue={(v) => <span data-testid="display">{String(v)}</span>}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByRole("button"));
    await screen.findByRole("combobox");
    fireEvent.click(
      screen.getByRole("button", { name: /Clear/i, hidden: true }),
    );

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(null);
    });
  });

  it("shows an inline error and stays open when onSave rejects", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("Save failed"));
    render(
      <EditableCell
        value="a"
        onSave={onSave}
        config={{ type: "select", options: OPTIONS }}
        renderValue={(value) => <span data-testid="display">{value}</span>}
      />,
      { wrapper },
    );

    await openDropdown();
    fireEvent.click(await screen.findByRole("option", { name: "Banana" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Save failed");
    expect(screen.getByRole("combobox")).toBeInTheDocument();
    expect(screen.getByTestId("display")).toHaveTextContent("a");
    onSave.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument(),
    );
    expect(onSave).toHaveBeenLastCalledWith("b");
  });
});

describe("overlay behavior", () => {
  it("clears a failed retry when calendar controls change the draft", async () => {
    const onSave = vi
      .fn()
      .mockRejectedValueOnce(new Error("Save failed"))
      .mockResolvedValue(undefined);
    render(
      <EditableDateRangeCell
        value={{ start: "2026-01-01", end: "2026-01-05" }}
        onSave={onSave}
        renderValue={() => "Jan 1–5"}
        semantics="period"
      />,
    );

    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(await screen.findByRole("button", { name: "Save value" }));
    expect(await screen.findByRole("button", { name: "Retry" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^Dates\b/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Clear dates" }));
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.click(screen.getByRole("button", { name: "Save value" }));

    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(null));
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("cancels edit mode on Escape without calling onSave", async () => {
    const onSave = vi.fn();
    render(
      <EditableCell
        value="Test Value"
        onSave={onSave}
        config={{ type: "text" }}
        renderValue={(v) => <span>{v}</span>}
      />,
    );

    fireEvent.click(screen.getByRole("button"));
    const input = await screen.findByRole("textbox");

    fireEvent.keyDown(input, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it("cancels on an outside mousedown, but not on a mousedown inside the editor overlay", async () => {
    render(
      <EditableCell
        value="Test Value"
        onSave={vi.fn()}
        config={{ type: "text" }}
        renderValue={(v) => <span>{v}</span>}
      />,
    );

    fireEvent.click(screen.getByRole("button"));
    const input = await screen.findByRole("textbox");

    fireEvent.mouseDown(input);
    expect(screen.getByRole("textbox")).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    await waitFor(() => {
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    });
  });

  it("does not cancel on a mousedown inside a [data-combobox-popup] element", async () => {
    render(
      <EditableCell
        value="Test Value"
        onSave={vi.fn()}
        config={{ type: "text" }}
        renderValue={(v) => <span>{v}</span>}
      />,
    );

    fireEvent.click(screen.getByRole("button"));
    await screen.findByRole("textbox");

    const popup = document.createElement("div");
    popup.setAttribute("data-combobox-popup", "");
    document.body.append(popup);

    fireEvent.mouseDown(popup);
    expect(screen.getByRole("textbox")).toBeInTheDocument();

    popup.remove();
  });

  it("stops Enter inside the editor from reaching an ancestor's onKeyDown, while typing still works", async () => {
    const wrapperKeyDown = vi.fn();
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- This fixture deliberately mirrors the interaction target for event propagation coverage.
      <div onKeyDown={wrapperKeyDown}>
        <EditableCell
          value="Test Value"
          onSave={onSave}
          config={{ type: "text" }}
          renderValue={(v) => <span>{v}</span>}
        />
      </div>,
    );

    fireEvent.click(screen.getByRole("button"));
    const input = await screen.findByRole("textbox");

    fireEvent.change(input, { target: { value: "New Value" } });
    expect(input).toHaveValue("New Value");

    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith("New Value");
    });
    expect(wrapperKeyDown).not.toHaveBeenCalled();
  });
});

describe("EditableCell date editing", () => {
  it("commits a typed date on Enter exactly once", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <EditableCell
        value="2026-08-18"
        onSave={onSave}
        config={{ type: "date" }}
        renderValue={(value) => <span>{value}</span>}
      />,
    );

    fireEvent.click(screen.getByRole("button"));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "Aug 20, 2026" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledWith("2026-08-20");
    });
  });

  it("commits a valid date on outside blur", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <div>
        <EditableCell
          value="2026-08-18"
          onSave={onSave}
          config={{ type: "date" }}
          renderValue={(value) => <span>{value}</span>}
        />
        <button type="button">Outside</button>
      </div>,
    );

    fireEvent.click(screen.getAllByRole("button")[0]!);
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "8/20/2026" } });
    input.focus();
    const outside = screen.getByRole("button", { name: "Outside" });
    fireEvent.mouseDown(outside);
    outside.focus();

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith("2026-08-20");
    });
  });

  it("keeps an invalid outside-blurred editor open until Escape", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <div>
        <EditableCell
          value="2026-08-18"
          onSave={onSave}
          config={{ type: "date" }}
          renderValue={(value) => <span>{value}</span>}
        />
        <button type="button">Outside</button>
      </div>,
    );

    fireEvent.click(screen.getAllByRole("button")[0]!);
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "February 30, 2026" } });
    input.focus();
    const outside = screen.getByRole("button", { name: "Outside" });
    fireEvent.mouseDown(outside);
    outside.focus();

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("February 30, 2026");
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it("closes an invalid date editor before another cell starts editing", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <div>
        <EditableCell
          value="2026-08-18"
          onSave={onSave}
          config={{ type: "date" }}
          renderValue={(value) => <span>{value}</span>}
        />
        <EditableCell
          value="2026-08-19"
          onSave={onSave}
          config={{ type: "date" }}
          renderValue={(value) => <span>{value}</span>}
        />
      </div>,
    );

    fireEvent.click(screen.getByRole("button", { name: /2026-08-18/ }));
    const input = await screen.findByRole("textbox");
    fireEvent.change(input, { target: { value: "February 30, 2026" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    const secondTrigger = screen.getByRole("button", { name: /2026-08-19/ });
    fireEvent.mouseDown(secondTrigger);
    fireEvent.click(secondTrigger);

    await waitFor(() => {
      expect(screen.getAllByRole("textbox")).toHaveLength(1);
      expect(screen.getByRole("textbox")).toHaveValue("Aug 19, 2026");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(onSave).not.toHaveBeenCalled();
  });
});
