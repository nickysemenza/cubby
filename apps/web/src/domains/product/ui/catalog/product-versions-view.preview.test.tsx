import type {
  ProductVersion,
  ProductVersionsOut,
} from "@cubby/schemas/product-group";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { ListViewSwitcher } from "~/entity/entity-list/list-display-sections";
import { EntityListCardDensityProvider } from "~/entity/entity-list/list-search";
import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { Page } from "~/entity/page/page";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { Button } from "~/ui/primitives/button";

import { applyListSearchPatch } from "./catalog-preview-search.fixtures";
import { productListSlots } from "./product-catalog-slot";

installFeatures();

const productDetail = getEntityDetailOutputSchema("product");
const SHOT_DIR = import.meta.env.VITE_CATALOG_SHOT_DIR as string | undefined;

const swatch = (fill: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="24" fill="${fill}"/></svg>`,
  )}`;

const version = (
  key: string,
  overrides: Partial<ProductVersion> & Pick<ProductVersion, "name" | "label">,
): ProductVersion => ({
  id: testShortcode("product", key),
  imageUrl: null,
  facts: {},
  color: null,
  onHandUnits: null,
  lastPaid: null,
  unitPrice: null,
  missing: [],
  ...overrides,
});

const paid = (price: number) => ({ date: "2026-03-14", price, quantity: 1 });
const BRAMBLE = { id: testShortcode("vendor", "bramble"), name: "Bramble" };
const TRELLIS = { id: testShortcode("vendor", "trellis"), name: "Trellis" };
const KITCHEN = {
  id: testShortcode("productCategory", "kitchen"),
  name: "Kitchenware",
};
const MUGS = { id: testShortcode("productCategory", "mugs"), name: "Mugs" };

const VERSIONS: ProductVersionsOut = {
  groups: [
    {
      id: testShortcode("product", "mug-blue"),
      title: "Bramble Stoneware Mug",
      brand: BRAMBLE,
      category: MUGS,
      versions: [
        version("mug-blue", {
          name: "Bramble Stoneware Mug, Blue",
          label: "Blue",
          color: {
            name: "Blue",
            families: ["Blue"],
            pattern: "solid",
            hexes: ["#4779AB"],
            from: "word",
          },
          facts: {
            color: { value: "Blue", from: "color" },
            count: { value: "2 pack", from: "name" },
          },
          specs: { Material: "Stoneware" },
          purchased: {
            knownUnitCount: 1,
            orderCount: 1,
            unknownQuantityCount: 0,
            lines: [
              {
                expenseId: testShortcode("expense", "blue"),
                expenseName: "Stoneware mug purchase",
                purchase: null,
                date: "2026-03-14",
                quantity: 1,
              },
            ],
          },
          imageUrl: swatch("#35689c"),
          onHandUnits: 1.5,
          onHandUnitsLabel: "1.5",
          lastPaid: paid(18),
          // Average unit price is lower than Rust even though lastPaid ($18) is higher than Rust ($16.50).
          unitPrice: { price: 7, unit: "each", label: "$7.00/ea" },
        }),
        version("mug-rust", {
          name: "Bramble Stoneware Mug, Rust",
          label: "Rust",
          color: {
            name: "Rust",
            families: ["Orange"],
            pattern: "solid",
            hexes: ["#A4492C"],
            from: "word",
          },
          facts: {
            color: { value: "Rust", from: "color" },
            count: { value: "2 pack", from: "name" },
          },
          specs: { Material: "Stoneware", Color: "Rust" },
          imageUrl: swatch("#a4492c"),
          lastPaid: paid(16.5),
          unitPrice: { price: 9, unit: "each", label: "$9.00/ea" },
        }),
      ],
    },
    {
      id: testShortcode("product", "oil-16"),
      title: "Trellis Olive Oil",
      brand: TRELLIS,
      category: null,
      versions: [
        version("oil-16", {
          name: "Trellis Olive Oil 16 oz",
          label: "16 oz",
          facts: { amount: { value: "16 oz", from: "size" } },
          onHandUnits: 2,
          onHandUnitsLabel: "2",
          lastPaid: paid(12),
          unitPrice: { price: 0.75, unit: "oz", label: "$0.75/oz" },
        }),
        version("oil-plain", {
          name: "Trellis Olive Oil",
          label: null,
          missing: ["Amount"],
        }),
      ],
    },
  ],
};

function VersionsPage({ initial }: { readonly initial: ListSearch }) {
  const [search, setSearch] = useState<ListSearch>(initial);
  const Slot = productListSlots.versions;
  return (
    <div className="min-h-screen w-full max-w-full bg-canvas text-foreground">
      <EntityListCardDensityProvider>
        <Page
          variant="list"
          listChrome="workbench"
          title="Products"
          entity="product"
          layout="full"
          bodyGutter="standard"
          status={<ListViewSwitcher entity="product" />}
          actions={
            <Button type="button" size="sm">
              New
            </Button>
          }
        >
          <Slot
            search={search}
            navigate={(patch) =>
              setSearch((current) => applyListSearchPatch(current, patch))
            }
          />
        </Page>
      </EntityListCardDensityProvider>
    </div>
  );
}

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness?.dispose();
  harness = undefined;
  document.documentElement.removeAttribute("data-theme");
});

function open(initial: ListSearch = { view: "versions" }) {
  harness = createEditorBrowserTestHarness();
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (
      operation === "entity.list" &&
      (input as { entity?: string }).entity === "productCategory"
    ) {
      return {
        ok: true,
        data: {
          items: [
            { ...KITCHEN, parentId: null, fields: {} },
            { ...MUGS, parentId: KITCHEN.id, fields: {} },
          ],
          meta: {
            hasNextPage: false,
            pageIndex: 0,
            pageSize: 500,
            totalCount: 2,
          },
          selectedFields: (input as { fields: string[] }).fields,
        },
      };
    }
    if (operation === "product.versions") return { ok: true, data: VERSIONS };
    if (operation === "product.group") {
      const { id } = input as { id: string };
      return {
        ok: true,
        data: {
          productId: id,
          title: "Versions",
          differingFacts: [],
          members: [],
        },
      };
    }
    if (operation === "entity.detail")
      return {
        ok: true,
        data: {
          ...mock(productDetail, {
            seed: 41,
            overrides: {
              id: testShortcode("product", "mug-blue"),
              name: "Bramble Stoneware Mug, Blue",
              attachments: [],
              cookbooks: [],
              externalIds: [],
              linkedArtists: [],
            },
          }),
          actions: [],
        },
      };
    if (operation === "entityReport.get")
      return { ok: true, data: { blocks: [] } };
    return { ok: true, data: [] };
  });
  return render(<VersionsPage initial={initial} />, {
    wrapper: harness.wrapper,
  });
}

it("shows every group open with stock and price, and narrows by stock, gaps and brand", async () => {
  await page.viewport(1440, 900);
  open({ view: "versions", searchQuery: "oil" });

  const mugs = await screen.findByRole("region", { name: /Mugs/u });
  expect(within(mugs).getByText("Bramble Stoneware Mug")).toBeVisible();
  expect(within(mugs).getByText("2 versions · 1.5 on hand")).toBeVisible();
  expect(within(mugs).getByText("$16.50")).toBeVisible();
  expect(within(mugs).getAllByText("Low", { exact: false })).toHaveLength(2);
  expect(within(mugs).getAllByText("High", { exact: false })).toHaveLength(2);
  // Blue is High on Last paid ($18) and Low on Unit price ($7/ea); Rust is the reverse.
  const blueRow = within(mugs).getByRole("row", {
    name: /Bramble Stoneware Mug, Blue/u,
  });
  expect(within(blueRow).getByText("$7.00/ea")).toBeVisible();
  expect(within(blueRow).getByText("Low", { exact: false })).toBeVisible();
  expect(within(blueRow).getByText("High", { exact: false })).toBeVisible();
  expect(
    within(mugs).getByRole("columnheader", { name: "Material" }),
  ).toBeVisible();
  expect(
    within(mugs).getByRole("columnheader", { name: "Per pack" }),
  ).toBeVisible();
  expect(
    within(mugs).getAllByRole("columnheader", { name: "Color" }),
  ).toHaveLength(1);
  expect(
    within(mugs).getByRole("button", { name: "1 unit · 1 order" }),
  ).toBeVisible();
  const other = screen.getByRole("region", { name: /No category/u });
  expect(within(other).getByText("$0.75/oz")).toBeVisible();
  // A version that states nothing goes by its own name.
  expect(
    within(other).getByRole("link", { name: "Trellis Olive Oil" }),
  ).toBeVisible();

  // The List's search does not narrow versions, and says so.
  expect(screen.getByText(/not by search or other filters/u)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  await waitFor(() =>
    expect(screen.queryByText(/not by search or other filters/u)).toBeNull(),
  );

  const tree = screen.getByRole("tree", { name: "Version categories" });
  const kitchen = await within(tree).findByRole("treeitem", {
    name: "Kitchenware",
  });
  expect(within(kitchen).getByText("2")).toBeVisible();
  await userEvent.click(
    within(kitchen).getByRole("button", { name: "Kitchenware" }),
  );
  expect(screen.queryByRole("region", { name: /No category/u })).toBeNull();
  expect(mugs).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "Collapse all categories" }),
  );
  expect(within(tree).queryByRole("treeitem", { name: "Mugs" })).toBeNull();
  await userEvent.click(
    screen.getByRole("button", { name: "Expand all categories" }),
  );
  expect(within(tree).getByRole("treeitem", { name: "Mugs" })).toBeVisible();
  await userEvent.click(
    within(tree).getByRole("button", { name: "All categories" }),
  );

  await userEvent.click(
    screen.getByRole("button", { name: "Collapse groups" }),
  );
  expect(within(mugs).queryByText("Blue")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Expand groups" }));

  await userEvent.click(
    screen.getByRole("combobox", { name: "Sort versions" }),
  );
  await userEvent.click(
    await screen.findByRole("option", { name: "Last paid ↑" }),
  );
  expect(
    within(mugs).getAllByRole("link", { name: /Bramble Stoneware Mug,/u })[0],
  ).toHaveTextContent("Rust");

  await userEvent.click(
    screen.getByRole("combobox", { name: "Sort versions" }),
  );
  await userEvent.click(
    await screen.findByRole("option", { name: "Unit price ↑" }),
  );
  expect(
    within(mugs).getAllByRole("link", { name: /Bramble Stoneware Mug,/u })[0],
  ).toHaveTextContent("Blue");

  const show = screen.getByRole("group", { name: "Show versions" });
  await userEvent.click(within(show).getByRole("button", { name: "On hand" }));
  await waitFor(() => expect(screen.queryByText("Rust")).toBeNull());
  expect(screen.getByText("1 of 2 versions · 1.5 on hand")).toBeVisible();
  expect(within(kitchen).getByText("1")).toBeVisible();

  await userEvent.click(
    within(show).getByRole("button", { name: "Missing details" }),
  );
  expect(await screen.findByText("No amount")).toBeVisible();
  expect(screen.queryByText("Blue")).toBeNull();

  await userEvent.click(within(show).getByRole("button", { name: "All" }));
  await userEvent.click(screen.getByRole("combobox", { name: /Brand/u }));
  await userEvent.click(await screen.findByRole("option", { name: "Bramble" }));
  await waitFor(() =>
    expect(screen.queryByText("Trellis Olive Oil")).toBeNull(),
  );

  await userEvent.click(screen.getByText("$18.00"));
  await waitFor(
    () =>
      expect(document.querySelector("[data-floating-inspector]")).toBeVisible(),
    { timeout: 10_000 },
  );
});

it.each([
  ["light", 1440],
  ["dark", 1440],
  ["light", 375],
  ["dark", 375],
] as const)("fits the page in %s at %i", async (theme, width) => {
  await page.viewport(width, 800);
  document.documentElement.setAttribute("data-theme", theme);
  open();
  await screen.findByRole("region", { name: /Mugs/u });
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
  if (SHOT_DIR)
    await page.screenshot({
      path: `${SHOT_DIR}/versions-${theme}-${width}.png`,
    });
});

it("scrolls the comparison table and filters by category on a phone", async () => {
  await page.viewport(375, 800);
  open();
  const mugSection = await screen.findByRole("region", { name: /Mugs/u });
  const tableContainer = mugSection.querySelector(
    '[data-slot="table-container"]',
  )!;
  expect(tableContainer.scrollWidth).toBeGreaterThan(
    tableContainer.clientWidth,
  );
  const category = screen.getByRole("combobox", { name: /Category/u });
  expect(category).toBeVisible();
  await userEvent.click(category);
  await userEvent.click(
    await screen.findByRole("option", { name: /Kitchenware › Mugs/u }),
  );
  expect(screen.queryByRole("region", { name: /No category/u })).toBeNull();
});

it("keeps exact category URLs when clearing unrelated filters", async () => {
  await page.viewport(1440, 800);
  open({
    view: "versions",
    category: KITCHEN.id,
    includeSubProductCategories: "false",
    searchQuery: "mug",
  });

  const tree = await screen.findByRole("tree", { name: "Version categories" });
  const kitchen = await within(tree).findByRole("treeitem", {
    name: "Kitchenware",
  });
  if (SHOT_DIR)
    await page.screenshot({ path: `${SHOT_DIR}/versions-exact.png` });
  expect(kitchen).toHaveAttribute("aria-selected", "true");
  expect(within(kitchen).getByText("0")).toBeVisible();
  const mugs = within(tree).getByRole("treeitem", { name: "Mugs" });
  expect(within(mugs).getByText("2")).toBeVisible();
  expect(screen.queryByRole("region", { name: /Mugs/u })).toBeNull();
  expect(screen.getByText("No versions match these filters.")).toBeVisible();

  const notice = screen
    .getByText(/not by search or other filters/u)
    .closest('[data-slot="catalog-other-filters-notice"]')!;
  await userEvent.click(
    within(notice as HTMLElement).getByRole("button", {
      name: "Clear filters",
    }),
  );
  expect(screen.queryByText(/not by search or other filters/u)).toBeNull();
  expect(screen.queryByRole("region", { name: /Mugs/u })).toBeNull();

  expect(within(kitchen).getByText("0")).toBeVisible();
  await userEvent.click(within(mugs).getByRole("button", { name: "Mugs" }));
  await userEvent.click(
    within(kitchen).getByRole("button", { name: "Kitchenware" }),
  );
  expect(await screen.findByRole("region", { name: /Mugs/u })).toBeVisible();
  expect(within(kitchen).getByText("2")).toBeVisible();
});

it("searches the category rail and reveals matches under collapsed branches", async () => {
  await page.viewport(1440, 800);
  open();

  const tree = await screen.findByRole("tree", { name: "Version categories" });
  await userEvent.click(
    await screen.findByRole("button", { name: "Collapse all categories" }),
  );
  const search = screen.getByRole("textbox", { name: "Search categories" });
  await userEvent.fill(search, "mug");
  expect(
    within(tree).getByRole("treeitem", { name: "Kitchenware" }),
  ).toBeVisible();
  expect(within(tree).getByRole("treeitem", { name: "Mugs" })).toBeVisible();
  expect(
    within(tree).queryByRole("treeitem", { name: "No category" }),
  ).toBeNull();
  expect(within(tree).getByText("Mug", { selector: "mark" })).toBeVisible();

  await userEvent.fill(search, "no matching category");
  expect(screen.getByText("No matching categories.")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect(within(tree).queryByRole("treeitem", { name: "Mugs" })).toBeNull();
  expect(
    within(tree).getByRole("treeitem", { name: "No category" }),
  ).toBeVisible();
});
