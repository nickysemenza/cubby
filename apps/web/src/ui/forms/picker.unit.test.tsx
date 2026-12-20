import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render as renderUi,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ReactElement, type ReactNode, useEffect, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { Picker } from "~/entity/picker/picker";

import type { ComboboxItem } from "./combobox-types";
import { Picker as OptionPicker } from "./picker";

// Record pickers read stored codes' records through React Query.
function render(ui: ReactElement, client = new QueryClient()) {
  return renderUi(ui, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

const ITEMS: ComboboxItem[] = [
  {
    id: "product-uuid",
    shortcode: "PRD-2ABC",
    name: "Cordless Drill",
    aliases: ["driver"],
    secondary: "Makita",
  },
  {
    id: "saw-uuid",
    shortcode: "PRD-3ABC",
    name: "Track Saw",
    secondary: "Festool",
  },
];

function Harness({ clearable = false }: { clearable?: boolean }) {
  const [value, setValue] = useState<ComboboxItem | null>(ITEMS[0] ?? null);
  return (
    <Picker
      entity="product"
      label="product"
      items={ITEMS}
      value={value}
      setValue={setValue}
      clearable={clearable}
    />
  );
}

// Both creation and keyboard selection wait for a paint. Drive that frame
// explicitly so these tests don't depend on the shared jsdom rendering loop.
function controlPickerFrames() {
  vi.useFakeTimers({
    toFake: ["requestAnimationFrame", "cancelAnimationFrame"],
  });
  return () =>
    act(() => {
      vi.advanceTimersToNextFrame();
    });
}

function openPicker(input: HTMLElement) {
  input.focus();
  fireEvent.keyDown(input, { key: "ArrowDown" });
}

function PlantingHarness() {
  const [value, setValue] = useState<ComboboxItem | null>({
    id: "PLT-4K7M",
    shortcode: "PLT-4K7M",
    name: "Example crop · current",
  });
  return (
    <Picker
      entity="planting"
      label="Planting"
      items={[
        {
          id: "PLT-8K7M",
          shortcode: "PLT-8K7M",
          name: "Example crop · replacement",
        },
      ]}
      value={value}
      setValue={setValue}
      clearable
    />
  );
}

describe("Picker records", () => {
  it("compares without replacing the current record", async () => {
    render(<PlantingHarness />);
    const input = screen.getByRole("combobox", { name: "Planting" });
    openPicker(input);
    fireEvent.click(
      await screen.findByRole("button", { name: "Compare records" }),
    );
    expect(screen.getByText("Current")).toBeVisible();
    expect(screen.getByText("Candidate")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Pin candidate" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset pair" }));
    expect(screen.getByRole("option", { name: /replacement/ })).toBeVisible();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(input).toHaveValue("Example crop · current"));
  });
  it("selects a replacement planting and can clear it", async () => {
    render(<PlantingHarness />);
    const input = screen.getByRole("combobox", { name: "Planting" });
    expect(input).toHaveValue("Example crop · current");
    openPicker(input);
    fireEvent.click(
      screen.getByRole("option", { name: /Example crop · replacement/ }),
    );
    await waitFor(() =>
      expect(input).toHaveValue("Example crop · replacement"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear Planting" }));
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("uses one direct-focus input and renders the selected item as a checked result", async () => {
    render(<Harness />);
    expect(screen.queryByText("PRD")).not.toBeInTheDocument();

    const input = screen.getByRole("combobox", { name: "product" });
    openPicker(input);
    await waitFor(() => expect(input).toHaveFocus());

    const popup = document.querySelector("[data-combobox-popup]");
    expect(popup).toBeInstanceOf(HTMLElement);
    if (!(popup instanceof HTMLElement)) return;
    expect(within(popup).queryByText("PRD-2ABC")).not.toBeInTheDocument();
    const selected = within(popup).getByRole("option", {
      name: "Cordless Drill Makita",
    });
    expect(selected).toHaveAttribute("aria-selected", "true");
  });

  it("offers creation without an exact name match and suppresses it for exact names", () => {
    const create = vi.fn(async (name: string) => ({ id: name, name }));
    render(
      <Picker
        entity="product"
        label="product"
        items={ITEMS}
        value={null}
        setValue={vi.fn()}
        onCreateNew={create}
      />,
    );
    const input = screen.getByRole("combobox", { name: "product" });
    openPicker(input);
    fireEvent.change(input, { target: { value: "Cordless" } });
    expect(
      screen.getByRole("option", { name: "Create product: Cordless" }),
    ).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "CORDLESS DRILL" } });
    expect(
      screen.queryByRole("option", { name: /Create product/ }),
    ).not.toBeInTheDocument();
  });

  it("closes the picker before starting creation and selects the created item", async () => {
    const paint = controlPickerFrames();
    let popupWasOpenWhenCreateStarted = true;
    const setValue = vi.fn();
    const create = vi.fn(async (name: string) => {
      popupWasOpenWhenCreateStarted =
        document.querySelector("[data-combobox-popup]") != null;
      return { id: "created-product", name };
    });
    render(
      <Picker
        entity="product"
        label="product"
        items={ITEMS}
        value={null}
        setValue={setValue}
        onCreateNew={create}
      />,
    );

    const input = screen.getByRole("combobox", { name: "product" });
    openPicker(input);
    fireEvent.change(input, { target: { value: "New Drill" } });
    fireEvent.click(
      screen.getByRole("option", { name: "Create product: New Drill" }),
    );

    paint();
    await waitFor(() => expect(create).toHaveBeenCalledWith("New Drill"));
    expect(popupWasOpenWhenCreateStarted).toBe(false);
    await waitFor(() =>
      expect(setValue).toHaveBeenCalledWith({
        id: "created-product",
        name: "New Drill",
      }),
    );
  });

  it("shows wrong-prefix shortcodes as not found and never offers creation", () => {
    render(
      <Picker
        entity="product"
        label="product"
        items={ITEMS}
        value={null}
        setValue={vi.fn()}
        onCreateNew={vi.fn(async (name) => ({ id: name, name }))}
      />,
    );
    const input = screen.getByRole("combobox", { name: "product" });
    openPicker(input);
    fireEvent.change(input, { target: { value: "loc-2abc" } });
    expect(screen.getByText("LOC-2ABC is not a PRD code.")).toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /Create product/ }),
    ).not.toBeInTheDocument();
  });

  it.each(["H-E-B", "Co-op", "A-1", "Q-tips"])(
    "offers creation for a hyphenated name: %s",
    (name) => {
      render(
        <Picker
          entity="vendor"
          label="vendor"
          items={[]}
          value={null}
          setValue={vi.fn()}
          onCreateNew={vi.fn(async (createdName) => ({
            id: createdName,
            name: createdName,
          }))}
        />,
      );
      const input = screen.getByRole("combobox", { name: "vendor" });
      openPicker(input);
      fireEvent.change(input, { target: { value: name } });
      expect(
        screen.getByRole("option", { name: `Create vendor: ${name}` }),
      ).toBeInTheDocument();
    },
  );

  it("does not offer creation for a malformed code using the entity prefix", () => {
    render(
      <Picker
        entity="vendor"
        label="vendor"
        items={[]}
        value={null}
        setValue={vi.fn()}
        onCreateNew={vi.fn(async (name) => ({ id: name, name }))}
      />,
    );
    const input = screen.getByRole("combobox", { name: "vendor" });
    openPicker(input);
    fireEvent.change(input, { target: { value: "VEN-not-a-code" } });
    expect(
      screen.queryByRole("option", { name: /Create vendor/ }),
    ).not.toBeInTheDocument();
  });

  it("renders ordered evidence groups and leaves invalid choices disabled", () => {
    const setValue = vi.fn();
    render(
      <Picker
        entity="product"
        label="product"
        items={[
          {
            id: "returned",
            name: "Returned brace",
            presentation: {
              group: { id: "other", label: "Other products", order: 2 },
              trailing: [
                { text: "Returned" },
                { text: "0 on hand / 0 expected" },
              ],
            },
          },
          {
            id: "needed",
            name: "Needed brace",
            presentation: {
              group: {
                id: "needs-stock",
                label: "Needs stocking",
                order: 0,
              },
              trailing: [
                { text: "Need 1", tone: "positive" },
                { text: "0 on hand / 1 expected" },
              ],
            },
          },
          {
            id: "invalid",
            name: "Current product",
            presentation: {
              group: { id: "unavailable", label: "Unavailable", order: 99 },
              disabledReason: "Already selected",
            },
          },
        ]}
        value={null}
        setValue={setValue}
      />,
    );

    openPicker(screen.getByRole("combobox", { name: "product" }));
    const headers = screen.getAllByText(
      /Needs stocking|Other products|Unavailable/,
    );
    expect(headers.map((header) => header.textContent)).toEqual([
      "Needs stocking",
      "Other products",
      "Unavailable",
    ]);
    expect(screen.getByText("0 on hand / 1 expected")).toBeInTheDocument();
    const invalid = screen.getByRole("option", {
      name: /Current product Already selected/,
    });
    expect(invalid).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(invalid);
    expect(setValue).not.toHaveBeenCalled();
  });
});

const OPTIONS = [
  { value: "materials", label: "Materials", color: "rgb(1, 2, 3)" },
  { value: "services", label: "Services" },
  {
    value: "food",
    label: "Food",
    color: "rgb(4, 5, 6)",
    icon: <span data-testid="food-icon">food glyph</span>,
  },
];

function OptionHarness({
  initial,
  mode,
}: {
  initial: string | null;
  mode?: "search" | "choose";
}) {
  const [value, setValue] = useState<string | null>(initial);
  return (
    <Picker
      mode={mode}
      label="cost type"
      options={OPTIONS}
      value={value}
      onValueChange={setValue}
    />
  );
}

describe("Picker options", () => {
  it("filters and writes the selected string value", () => {
    const onValueChange = vi.fn();
    render(
      <Picker
        label="cost type"
        options={OPTIONS}
        value={null}
        onValueChange={onValueChange}
      />,
    );
    const input = screen.getByRole("combobox", { name: "cost type" });
    openPicker(input);
    fireEvent.change(input, { target: { value: "serv" } });
    expect(screen.queryByRole("option", { name: "Materials" })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "Services" }));
    expect(onValueChange).toHaveBeenCalledWith("services");
  });

  it("chooses without a text input in choose mode", async () => {
    const paint = controlPickerFrames();
    render(<OptionHarness initial="materials" mode="choose" />);
    const trigger = screen.getByRole("combobox", { name: "cost type" });
    expect(trigger.tagName).not.toBe("INPUT");
    expect(trigger).toHaveTextContent("Materials");
    // Keyboard, as with a native select: open, letter typeahead, Enter.
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await screen.findByRole("option", { name: "Food" });
    fireEvent.keyDown(document.activeElement ?? trigger, { key: "f" });
    await waitFor(() =>
      expect(screen.getByRole("option", { name: "Food" })).toHaveAttribute(
        "data-highlighted",
      ),
    );
    paint();
    fireEvent.keyDown(document.activeElement ?? trigger, { key: "Enter" });
    await waitFor(() => expect(trigger).toHaveTextContent("Food"));
    expect(trigger.querySelector("[data-testid=food-icon]")).not.toBeNull();
  });
});

describe("Picker segmented and multiple", () => {
  it("shows every option inline in segmented mode and selects by press", () => {
    const onValueChange = vi.fn();
    render(
      <Picker
        mode="segmented"
        label="View"
        options={[
          { value: "list", label: "List" },
          { value: "board", label: "Board" },
        ]}
        value="list"
        onValueChange={onValueChange}
      />,
    );
    const group = screen.getByRole("group", { name: "View" });
    const board = within(group).getByRole("button", { name: "Board" });
    expect(within(group).getByRole("button", { name: "List" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(board);
    expect(onValueChange).toHaveBeenCalledWith("board");
  });

  it("starts unselected and keeps a disabled segment visible but unpickable", () => {
    const onValueChange = vi.fn();
    render(
      <Picker
        mode="segmented"
        label="Order fold"
        options={[
          { value: "same", label: "Same", disabledReason: "Cannot fold" },
          { value: "distinct", label: "Separate" },
        ]}
        value={null}
        onValueChange={onValueChange}
      />,
    );
    const group = screen.getByRole("group", { name: "Order fold" });
    const same = within(group).getByRole("button", { name: /^Same/ });
    const separate = within(group).getByRole("button", { name: "Separate" });
    expect(same).toBeDisabled();
    expect(separate).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(same);
    expect(onValueChange).not.toHaveBeenCalled();
    fireEvent.click(separate);
    expect(onValueChange).toHaveBeenCalledWith("distinct");
  });

  // Regression: the open-on-mount effect re-ran whenever the caller's
  // search callback changed identity (as its results loaded), wiping the
  // typed query.
  it("keeps the typed query when the search callback changes identity", () => {
    function Harness({ version }: { version: number }) {
      const onSearchChange = (_query: string) => {
        // Read `version` so each render creates a distinct closure identity.
        if (version < 0) throw new Error("unreachable");
      };
      return (
        <Picker
          multiple
          openOnMount
          label="tags"
          options={OPTIONS}
          values={[]}
          onValuesChange={vi.fn()}
          onSearchChange={onSearchChange}
        />
      );
    }
    const { rerender } = render(<Harness version={1} />);
    const input = screen.getByRole("combobox", { name: "tags" });
    fireEvent.change(input, { target: { value: "serv" } });
    rerender(<Harness version={2} />);
    expect(input).toHaveValue("serv");
  });
});

describe("Picker stored codes", () => {
  // Regression: a string option list built from records (cookbooks) showed
  // the stored code until its roster loaded.
  it("waits for a loading option roster instead of showing a stored code", () => {
    const { rerender, container } = render(
      <Picker
        mode="choose"
        label="cookbook"
        options={[]}
        isLoading
        value="CKB-4K7M"
        onValueChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "cookbook" });
    expect(trigger).toHaveTextContent("Loading…");
    rerender(
      <Picker
        mode="choose"
        label="cookbook"
        options={[]}
        value="CKB-4K7M"
        onValueChange={vi.fn()}
      />,
    );
    expect(trigger).toHaveTextContent("Unavailable record");
    expect(container).not.toHaveTextContent("CKB-4K7M");
  });
});

describe("paged option picker", () => {
  it.each(["inline", "field"] as const)(
    "%s browses another page and recovers a failed read without losing picks",
    async (presentation) => {
      const load = vi.fn();
      const retry = vi.fn();
      let failPage = () => {};
      function PagedHarness() {
        const [phase, setPhase] = useState<
          "ready" | "loading" | "failed" | "complete"
        >("ready");
        const [values, setValues] = useState<string[]>(["first"]);
        useEffect(() => {
          failPage = () => setPhase("failed");
        }, []);
        return (
          <OptionPicker
            presentation={presentation}
            multiple
            checklist
            label="Tools"
            options={
              phase === "complete"
                ? [
                    { value: "first", label: "Drill" },
                    { value: "second", label: "Saw" },
                  ]
                : [{ value: "first", label: "Drill" }]
            }
            values={values}
            onValuesChange={setValues}
            hasNextPage={phase !== "complete"}
            isFetchingNextPage={phase === "loading"}
            error={
              phase === "failed"
                ? "Roster read failed: synthetic gateway error"
                : null
            }
            onLoadMore={() => {
              load();
              setPhase("loading");
            }}
            onRetry={() => {
              retry();
              setPhase("complete");
            }}
          />
        );
      }
      render(<PagedHarness />);
      if (presentation === "field")
        openPicker(screen.getByRole("combobox", { name: "Tools" }));
      const list = await screen.findByRole("listbox");
      expect(load).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Load more" })).toBeVisible();
      // jsdom has no layout; supply the scroll container's measured geometry.
      Object.defineProperties(list, {
        clientHeight: { configurable: true, value: 200 },
        scrollHeight: { configurable: true, value: 500 },
        scrollTop: { configurable: true, writable: true, value: 280 },
      });
      fireEvent.scroll(list);
      fireEvent.scroll(list);
      expect(load).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Loading more…")).toBeVisible();
      expect(screen.getByRole("option", { name: "Drill" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await act(async () => failPage());
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Roster read failed: synthetic gateway error",
      );
      expect(screen.getByRole("option", { name: "Drill" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(retry).toHaveBeenCalledTimes(1);
      fireEvent.click(await screen.findByRole("option", { name: "Saw" }));
      await waitFor(() =>
        expect(screen.getByRole("option", { name: "Saw" })).toHaveAttribute(
          "aria-selected",
          "true",
        ),
      );
      expect(screen.getByRole("option", { name: "Drill" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    },
  );
});

it("keeps freeform text and fills a suggestion", async () => {
  function SuggestHarness() {
    const [value, setValue] = useState("");
    return (
      <OptionPicker
        mode="suggest"
        label="Unit"
        value={value}
        onValueChange={setValue}
        options={[{ value: "cup", label: "cup" }]}
      />
    );
  }
  render(<SuggestHarness />);
  const input = screen.getByRole("combobox", { name: "Unit" });
  input.focus();
  fireEvent.change(input, { target: { value: "cu" } });
  expect(input).toHaveValue("cu");
  openPicker(input);
  const suggestion = await screen.findByRole("option", { name: "cup" });
  fireEvent.click(suggestion);
  expect(input).toHaveValue("cup");
  fireEvent.change(input, { target: { value: "custom" } });
  expect(input).toHaveValue("custom");
});
