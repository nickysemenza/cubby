import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect } from "react";
import {
  type FieldValues,
  FormProvider,
  useForm,
  type UseFormReturn,
} from "react-hook-form";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import {
  collectionDraft,
  collectionEditSchema,
} from "~/entity/editing/collection-edit";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import type { EntityMutationPort } from "~/entity/editing/types";
import { ensureEntityWebPlugin } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";

import { ProductIdentifierEditor } from "./product-identifier-editor";

installFeatures();
await ensureEntityWebPlugin("product");

const UPC = "012345678905";
const GTIN = "00012345678905";
const OTHER_GTIN = "00036000291452";
const providerMatch = {
  upc: UPC,
  name: "Provider bracket",
  manufacturer: null,
  brand: null,
  category: null,
  description: null,
  priceDollars: 4,
  imageUrl: null,
  source: "manual",
  cached: true,
};
const saved = [
  { source: "gtin", kind: "gtin_14", externalId: GTIN, isPrimary: true },
  { source: "gtin", kind: "gtin_14", externalId: OTHER_GTIN, isPrimary: false },
  {
    source: "oak-supply",
    kind: "retailer_sku",
    externalId: "OS-229",
    isPrimary: true,
  },
].map((row) => ({ ...row, url: null }));

let harness: ReturnType<typeof createEditorBrowserTestHarness>;
const lookup = vi.fn(async (): Promise<OperationWireValue> => null);
let restore: () => void;
beforeEach(() => {
  harness = createEditorBrowserTestHarness();
  lookup.mockReset().mockResolvedValue(null);
  restore = overrideOperationDispatch(async (operation) => {
    if (operation === "upc.lookup") return { ok: true, data: await lookup() };
    if (operation === "entity.list")
      return { ok: true, data: { items: [], total: 0, nextCursor: null } };
    throw new Error(`${operation} is not available in this test`);
  });
});
afterEach(() => {
  restore();
  harness.dispose();
});

function Harness({
  creating = false,
  values = {},
  onSubmit = () => undefined,
}: {
  creating?: boolean;
  values?: FieldValues;
  onSubmit?: (values: FieldValues, form: UseFormReturn<FieldValues>) => void;
}) {
  const defaults = () => ({
    externalIds: collectionDraft(creating ? [] : saved, creating),
    ...values,
  });
  const form = useForm<FieldValues>({ defaultValues: defaults() });
  // The edit session resets its form from a parent effect, after the fields'
  // own mount effects have run.
  useEffect(() => {
    form.reset(defaults());
    // oxlint-disable-next-line react/exhaustive-deps -- one mount-time reset
  }, [form]);
  return (
    <FormProvider {...form}>
      <form
        aria-label="Product"
        data-dirty={Object.keys(form.formState.dirtyFields).length > 0}
        onSubmit={form.handleSubmit((submitted) => onSubmit(submitted, form))}
      >
        <ProductIdentifierEditor
          form={form}
          name="externalIds"
          creating={creating}
          productName={null}
          brandName={null}
        />
        <button
          type="button"
          onClick={() => form.reset(defaults(), { keepDirtyValues: true })}
        >
          Refresh
        </button>
        <button type="submit">Save</button>
      </form>
    </FormProvider>
  );
}
const mount = (props: Parameters<typeof Harness>[0] = {}) =>
  render(<Harness {...props} />, { wrapper: harness.wrapper });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const barcodes = () => screen.getByRole("group", { name: "Barcodes" });
const stores = () => screen.getByRole("group", { name: "Store and maker IDs" });
const entry = () => screen.getByRole("textbox", { name: "Barcode or ISBN" });
const rowsOf = (values: FieldValues | undefined) =>
  collectionEditSchema.parse(values?.externalIds).collectionEdit.rows;

describe("ProductIdentifierEditor", () => {
  it("splits one saved collection into barcodes, each with Lookup, and store IDs", () => {
    mount();
    expect(within(barcodes()).getByText(GTIN)).toBeVisible();
    expect(
      within(barcodes()).getByRole("button", { name: `Lookup GTIN ${GTIN}` }),
    ).toBeVisible();
    expect(within(stores()).getByText("OS-229")).toBeVisible();
    expect(
      within(stores()).queryByRole("button", { name: /Lookup/u }),
    ).toBeNull();
  });

  it("keeps a removal across a refresh and undoes it in place with focus", async () => {
    const onSubmit = vi.fn();
    mount({ onSubmit });
    fireEvent.click(button(`Remove GTIN ${GTIN}`));
    const undo = button(`Undo removing GTIN ${GTIN}`);
    await waitFor(() => expect(undo).toHaveFocus());
    fireEvent.click(button("Refresh"));
    expect(screen.getByText("Removed on save")).toBeVisible();

    fireEvent.click(button(`Undo removing GTIN ${GTIN}`));
    await waitFor(() => expect(button(`Remove GTIN ${GTIN}`)).toHaveFocus());
    fireEvent.click(button("Save"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(rowsOf(onSubmit.mock.calls[0]?.[0])[0]).toMatchObject({
      value: { externalId: GTIN },
      primaryIntent: false,
    });
  });

  it("moves primary within one source and kind, and back without an intent", async () => {
    const onSubmit = vi.fn();
    mount({ onSubmit });
    fireEvent.click(button(`Make GTIN ${OTHER_GTIN} primary`));
    expect(within(barcodes()).getByText("Primary on save")).toBeVisible();
    expect(within(stores()).getByText("Primary")).toBeVisible();
    fireEvent.click(button(`Make GTIN ${GTIN} primary`));
    fireEvent.click(button("Save"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(
      rowsOf(onSubmit.mock.calls[0]?.[0]).some((row) => row.primaryIntent),
    ).toBe(false);
  });

  it("refuses an invalid or repeated barcode and keeps the typed text", () => {
    mount();
    fireEvent.change(entry(), { target: { value: "012345678900" } });
    fireEvent.keyDown(entry(), { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent("valid UPC");
    expect(entry()).toHaveValue("012345678900");
    // The 12-digit print of a saved GTIN-14 is the same barcode.
    fireEvent.change(entry(), { target: { value: UPC } });
    fireEvent.keyDown(entry(), { key: "Enter" });
    expect(entry()).toBeInvalid();
    expect(screen.getByRole("alert")).toHaveTextContent("Already listed");
  });

  it("clears a duplicate entry refusal after removing or editing its barcode", () => {
    mount();
    fireEvent.change(entry(), { target: { value: UPC } });
    fireEvent.keyDown(entry(), { key: "Enter" });
    expect(entry()).toBeInvalid();
    fireEvent.click(button(`Remove GTIN ${GTIN}`));
    expect(entry()).toBeValid();
    fireEvent.keyDown(entry(), { key: "Enter" });
    expect(entry()).toHaveValue("");

    fireEvent.change(entry(), { target: { value: UPC } });
    fireEvent.keyDown(entry(), { key: "Enter" });
    expect(entry()).toBeInvalid();
    fireEvent.change(entry(), { target: { value: "" } });
    fireEvent.change(entry(), { target: { value: UPC } });
    expect(entry()).toBeValid();
  });

  it("shows a replacement's problem in its row and cancels back to the saved value", async () => {
    const onSubmit = vi.fn();
    mount({ onSubmit });
    fireEvent.click(button(`Replace GTIN ${GTIN}`));
    const replacement = screen.getByRole("textbox", {
      name: "Replacement barcode",
    });
    await waitFor(() => expect(replacement).toHaveFocus());
    fireEvent.change(replacement, { target: { value: "036000291452" } });
    fireEvent.blur(replacement);
    expect(replacement).toBeInvalid();
    fireEvent.click(button("Save"));
    // Save repeats the row's problem at the top of the editor.
    await waitFor(() =>
      expect(screen.getAllByText(/Already listed/u)).toHaveLength(2),
    );
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.click(button(`Cancel replacing GTIN ${GTIN}`));
    fireEvent.click(button("Save"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(rowsOf(onSubmit.mock.calls[0]?.[0])[0]).toMatchObject({
      replacing: false,
      value: { externalId: GTIN },
    });
  });

  it("shows a rejected save and lets a correction be submitted", async () => {
    const onSubmit = vi.fn(
      (_values: FieldValues, form: UseFormReturn<FieldValues>) => {
        if (onSubmit.mock.calls.length === 1)
          form.setError("externalIds", { message: "Used by another product" });
      },
    );
    mount({ onSubmit });
    fireEvent.click(button("Save"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Used by another product",
    );
    fireEvent.click(button(`Remove GTIN ${OTHER_GTIN}`));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    fireEvent.click(button("Save"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
  });

  it("restores a removed identifier that is added again", () => {
    mount();
    fireEvent.click(button(`Remove GTIN ${GTIN}`));
    fireEvent.change(entry(), { target: { value: UPC } });
    fireEvent.click(button("Add barcode"));
    expect(button(`Remove GTIN ${GTIN}`)).toBeVisible();
    expect(screen.queryByText("Removed on save")).toBeNull();
  });

  it("blocks Save on unadded text, then saves once it is added", async () => {
    const onSubmit = vi.fn();
    mount({ creating: true, values: { barcode: null }, onSubmit });
    fireEvent.change(entry(), { target: { value: UPC } });
    fireEvent.click(button("Save"));
    await waitFor(() => expect(entry()).toBeInvalid());
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.keyDown(entry(), { key: "Enter" });
    expect(entry()).toHaveValue("");
    expect(entry()).toBeValid();
    fireEvent.click(button("Save"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    // The create input's scalar follows the draft's primary barcode.
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ barcode: UPC });
  });

  it("adopts a seeded barcode after the session reset and clears it on removal", async () => {
    const onSubmit = vi.fn();
    mount({ creating: true, values: { barcode: UPC }, onSubmit });
    expect(await screen.findAllByText(UPC)).toHaveLength(1);
    const product = screen.getByRole("form", { name: "Product" });
    expect(product).toHaveAttribute("data-dirty", "false");
    fireEvent.click(button(`Remove GTIN ${UPC}`));
    fireEvent.click(button("Save"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ barcode: null });
  });

  it("reports a missing store kind beside its field and adds on Enter", () => {
    mount();
    fireEvent.click(button("Add store or maker ID"));
    fireEvent.change(screen.getByRole("textbox", { name: "Source" }), {
      target: { value: "Field Tools" },
    });
    const code = screen.getByRole("textbox", { name: "Identifier" });
    fireEvent.change(code, { target: { value: "F" } });
    fireEvent.keyDown(code, { key: "Enter" });
    expect(screen.getByRole("textbox", { name: "Source" })).toBeInvalid();
    fireEvent.change(screen.getByRole("textbox", { name: "Source" }), {
      target: { value: "field-tools" },
    });
    fireEvent.keyDown(code, { key: "Enter" });
    expect(screen.getByText("Choose a kind.")).toBeVisible();
    const kind = screen.getByRole("combobox", { name: "Kind" });
    kind.focus();
    fireEvent.keyDown(kind, { key: "ArrowDown" });
    const option = screen.getByRole("option", { name: "Manufacturer part" });
    expect(screen.queryByRole("option", { name: "GTIN" })).toBeNull();
    fireEvent.mouseMove(option);
    fireEvent.click(option);
    fireEvent.keyDown(code, { key: "Enter" });
    expect(button("Remove field-tools · Manufacturer part F")).toBeVisible();
    expect(code).toHaveValue("");
  });

  it("fills a blank name but never a price, and keeps the barcode when a lookup fails", async () => {
    const onSubmit = vi.fn();
    lookup.mockResolvedValueOnce(providerMatch);
    mount({ values: { name: "", price: null }, onSubmit });
    fireEvent.click(button(`Lookup GTIN ${GTIN}`));
    expect(await screen.findByText(/Filled name\./u)).toBeVisible();

    lookup.mockRejectedValueOnce(new Error("provider unavailable"));
    fireEvent.click(button(`Lookup GTIN ${GTIN}`));
    expect(
      await screen.findByText(/Lookup failed.*provider unavailable/u),
    ).toBeVisible();
    fireEvent.click(button("Save"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      name: "Provider bracket",
      price: null,
    });
    expect(rowsOf(onSubmit.mock.calls[0]?.[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          value: expect.objectContaining({ externalId: GTIN }),
        }),
      ]),
    );
  });

  it("discards a lookup after the entry changes and clears the next result on edit", async () => {
    const first = Promise.withResolvers<OperationWireValue>();
    lookup.mockReturnValueOnce(first.promise).mockResolvedValueOnce({
      ...providerMatch,
      upc: "036000291452",
      name: "Current bracket",
    });
    mount({ creating: true });
    const lookupButton = () =>
      within(barcodes()).getByRole("button", { name: "Lookup" });
    fireEvent.change(entry(), { target: { value: UPC } });
    fireEvent.click(lookupButton());
    fireEvent.change(entry(), { target: { value: "036000291452" } });
    // Editing the barcode cancels the in-flight lookup immediately so Lookup is usable right away.
    expect(lookupButton()).not.toHaveAttribute("aria-disabled", "true");
    await act(async () => first.resolve(providerMatch));
    expect(screen.queryByText(/Provider bracket/u)).toBeNull();

    fireEvent.click(lookupButton());
    expect(await screen.findByText(/Current bracket/u)).toBeVisible();
    fireEvent.change(entry(), { target: { value: UPC } });
    fireEvent.change(entry(), { target: { value: "036000291452" } });
    expect(screen.queryByText(/Current bracket/u)).toBeNull();
  });

  it("keeps a removed barcode's pending lookup out of the saved draft", async () => {
    const response = Promise.withResolvers<OperationWireValue>();
    lookup.mockReturnValueOnce(response.promise);
    const onSubmit = vi.fn();
    mount({ values: { name: "", price: null }, onSubmit });
    fireEvent.click(button(`Lookup GTIN ${GTIN}`));
    fireEvent.click(button(`Remove GTIN ${GTIN}`));
    // Restoring the same row must not revive its canceled request.
    fireEvent.click(button(`Undo removing GTIN ${GTIN}`));
    await act(async () => response.resolve(providerMatch));
    expect(screen.queryByText(/Provider bracket/u)).toBeNull();
    fireEvent.click(button("Save"));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      name: "",
      price: null,
    });
  });
});

describe("Product editor dialog", () => {
  it("creates from a seeded barcode through one control and the existing wire", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("stop after build"));
    await act(async () => {
      render(
        <EntityEditDialog
          open
          onOpenChange={() => undefined}
          mutationPort={
            { execute, executeBulk: execute } satisfies EntityMutationPort
          }
          request={{
            entity: "product",
            operation: "create",
            intent: "full",
            seed: { name: "Synthetic bracket", barcode: UPC },
          }}
        />,
        { wrapper: harness.wrapper },
      );
    });
    await screen.findByRole(
      "button",
      { name: `Remove GTIN ${UPC}` },
      { timeout: 10_000 },
    );
    expect(screen.queryByPlaceholderText("12-digit UPC code")).toBeNull();
    expect(screen.getAllByRole("textbox", { name: /barcode/iu })).toHaveLength(
      1,
    );
    fireEvent.click(button("Create"));
    await waitFor(() => expect(execute).toHaveBeenCalled());
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      data: {
        barcode: UPC,
        externalIds: [
          {
            source: "gtin",
            kind: "gtin_14",
            externalId: GTIN,
            isPrimary: true,
          },
        ],
      },
    });
  }, 20_000);
});
