import type { ProductColorOut } from "@cubby/schemas/color";
import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { EntityRecordFields } from "~/entity/entity-detail/entity-record-fields";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { Toaster } from "~/ui/primitives/sonner";

import { BRANDS, colorRecordFixture, PALETTE } from "./color.fixtures";

const productDetailOut = productFieldEnvelopeSchemas.detail;

installFeatures();
await ensureAllEntityWebPlugins();

const SHOTS = import.meta.env.VITE_COLOR_SHOT_DIR as string | undefined;
const productId = testShortcode("product", "PRD-WOOL");

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  toast.dismiss();
  document.documentElement.removeAttribute("data-theme");
});

const branded: ProductColorOut = {
  productId,
  brand: BRANDS.bramble,
  color: {
    name: "burgundy",
    families: ["Red"],
    pattern: "solid",
    hexes: ["#82263A"],
    from: "brand",
  },
  own: null,
  unset: [],
  record: colorRecordFixture(
    "burgundy",
    "Red",
    "#82263A",
    "photo",
    BRANDS.bramble,
  ),
  productCount: 9,
  families: PALETTE,
};
const word = colorRecordFixture("burgundy", "Red", "#6D2233", "ai");
const typical: ProductColorOut = {
  ...branded,
  color: { ...branded.color, hexes: ["#6D2233"], from: "word" },
  record: word,
};
const overridden: ProductColorOut = {
  ...branded,
  color: { ...branded.color, hexes: ["#A2505F"], from: "product" },
  own: { family: "Red", secondaryFamily: null, hex: "#A2505F" },
};

/** The product's Color row, answered by `products` in turn. */
function show(...products: (ProductColorOut | Error)[]) {
  const harness = createEditorBrowserTestHarness();
  const writes: { operation: string; input: unknown }[] = [];
  let turn = 0;
  const restoreDispatch = overrideOperationDispatch(
    async (operation, input) => {
      if (operation === "color.productColor") {
        const answer = products[Math.min(turn, products.length - 1)];
        turn += 1;
        if (answer instanceof Error) throw answer;
        return { ok: true, data: answer };
      }
      if (!operation.startsWith("color.")) return { ok: true, data: [] };
      writes.push({ operation, input });
      return {
        ok: true,
        data:
          operation === "color.setColor"
            ? { ...branded.record, changed: true }
            : branded,
      };
    },
  );
  restore = () => {
    restoreDispatch();
    harness.dispose();
  };
  const record = mock(productDetailOut, {
    seed: 1,
    overrides: {
      id: productId,
      name: "Wool cardigan",
      color: "burgundy",
      size: "M",
    },
  });
  render(
    <div className="min-h-screen bg-sheet p-4 text-foreground md:p-6">
      <EntityRecordFields
        entity="product"
        record={record}
        fields={["size", "color"]}
      />
      <Toaster />
    </div>,
    { wrapper: harness.wrapper },
  );
  return writes;
}

async function capture(name: string) {
  if (!SHOTS) return;
  await new Promise((resolve) => setTimeout(resolve, 350));
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function openEditor() {
  await userEvent.click(
    await screen.findByRole("button", { name: "Edit shade" }),
  );
  return within(await screen.findByRole("dialog"));
}

it.each([
  [1280, "light"],
  [1280, "dark"],
  [768, "light"],
  [768, "dark"],
  [390, "light"],
  [390, "dark"],
] as const)("shows and edits a shade at %i px in %s", async (width, theme) => {
  await page.viewport(width, 900);
  document.documentElement.setAttribute("data-theme", theme);
  show(overridden);
  expect(await screen.findByText("Red · This product only")).toBeVisible();
  expect(document.documentElement.scrollWidth).toBe(width);
  await capture(`product-${width}-${theme}`);
  const dialog = await openEditor();
  expect(
    dialog.getByRole("radio", { name: /^Only this product/u }),
  ).toBeChecked();
  expect(dialog.getByRole("button", { name: "Use brand color" })).toBeVisible();
  await capture(`product-editor-${width}-${theme}`);
});

it.each([
  ["Red · Bramble & Co burgundy, from a photo", branded],
  ["Red · Typical burgundy", typical],
  [
    "Red · Uses the family’s standard shade",
    {
      ...branded,
      record: null,
      color: { ...branded.color, hexes: ["#B8323B"], from: "family" },
    },
  ],
  [
    "No family · No shade yet",
    {
      ...branded,
      record: null,
      color: {
        ...branded.color,
        families: [],
        hexes: [],
        pattern: "unknown",
        from: null,
      },
    },
  ],
] satisfies [string, ProductColorOut][])("says %s", async (text, product) => {
  show(product);
  expect(await screen.findByText(text)).toBeVisible();
});

it("keeps the color name when the shade fails to load", async () => {
  show(new Error("offline"), branded);
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByText("burgundy")).toBeVisible();
  await userEvent.click(retry);
  expect(
    await screen.findByRole("button", { name: "Edit shade" }),
  ).toBeVisible();
});

const shade = { family: "Red", hex: "#112233" };
const ownShade = { ...shade, secondaryFamily: null };

it.each([
  [
    "the brand's color",
    branded,
    null,
    [
      {
        operation: "color.setColor",
        input: { ...shade, name: "burgundy", brandId: BRANDS.bramble.id },
      },
    ],
  ],
  [
    "a new brand color over the shared word",
    typical,
    null,
    [
      {
        operation: "color.setColor",
        input: { ...shade, name: "burgundy", brandId: BRANDS.bramble.id },
      },
    ],
  ],
  [
    "the shared word without a brand",
    { ...typical, brand: null },
    null,
    [
      {
        operation: "color.setColor",
        input: { ...shade, name: "burgundy", brandId: null },
      },
    ],
  ],
  [
    "one product",
    branded,
    /^Only this product/u,
    [
      {
        operation: "color.setProductColor",
        input: { productId, own: ownShade },
      },
    ],
  ],
  [
    "the brand's color and drops this product's own",
    overridden,
    /^Bramble & Co burgundy/u,
    [
      {
        operation: "color.setColor",
        input: { ...shade, name: "burgundy", brandId: BRANDS.bramble.id },
      },
      { operation: "color.setProductColor", input: { productId, own: null } },
    ],
  ],
] satisfies [string, ProductColorOut, RegExp | null, unknown[]][])(
  "saves %s",
  async (_, product, scope, expected) => {
    const writes = show(product);
    const dialog = await openEditor();
    if (scope)
      await userEvent.click(dialog.getByRole("radio", { name: scope }));
    await userEvent.fill(
      dialog.getByRole("textbox", { name: "Shade" }),
      "#112233",
    );
    await userEvent.click(dialog.getByRole("button", { name: "Save color" }));
    await waitFor(() => expect(writes).toMatchObject(expected));
    expect(writes).toHaveLength(expected.length);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  },
);

it("returns a product to its brand's color", async () => {
  const writes = show(overridden);
  const dialog = await openEditor();
  await userEvent.click(
    dialog.getByRole("button", { name: "Use brand color" }),
  );
  await waitFor(() =>
    expect(writes).toEqual([
      { operation: "color.setProductColor", input: { productId, own: null } },
    ]),
  );
});

it("undoes a save, putting the product's own shade back", async () => {
  const writes = show(overridden);
  const dialog = await openEditor();
  await userEvent.click(
    dialog.getByRole("button", { name: "Use brand color" }),
  );
  await userEvent.click(
    (await screen.findAllByRole("button", { name: "Undo" }))[0]!,
  );
  await waitFor(() =>
    expect(writes.at(-1)).toEqual({
      operation: "color.setProductColor",
      input: { productId, own: overridden.own },
    }),
  );
});

it("offers a second color only for this product", async () => {
  const mixed: ProductColorOut = {
    ...branded,
    record: null,
    color: {
      name: "Black / Gold",
      families: ["Black", "Gold"],
      pattern: "split",
      hexes: ["#242428", "#B69542"],
      from: "family",
    },
  };
  const writes = show(mixed);
  const dialog = await openEditor();
  // One shade would replace the pair, so nothing saves until it is chosen.
  expect(dialog.getByText(/^Each color in this name/u)).toBeVisible();
  expect(dialog.getByRole("button", { name: "Save color" })).toBeDisabled();
  expect(dialog.queryByText("Second color")).toBeNull();
  await userEvent.click(
    dialog.getByRole("radio", { name: /^Only this product/u }),
  );
  expect(dialog.getByText("Second color")).toBeVisible();
  await capture("product-editor-second");
  await userEvent.click(dialog.getByRole("button", { name: "Save color" }));
  await waitFor(() =>
    expect(writes).toEqual([
      {
        operation: "color.setProductColor",
        input: {
          productId,
          own: { family: "Black", secondaryFamily: "Gold", hex: null },
        },
      },
    ]),
  );
});
