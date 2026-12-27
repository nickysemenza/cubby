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
import { Page } from "~/entity/page/page";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { getEntityDetailOutputSchema } from "~/server/entity-reads/detail-contracts";
import { Button } from "~/ui/primitives/button";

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
  onHandUnits: null,
  lastPaid: null,
  unitPrice: null,
  missing: [],
  ...overrides,
});

const paid = (price: number) => ({ date: "2026-03-14", price, quantity: 1 });
const BRAMBLE = { id: testShortcode("vendor", "bramble"), name: "Bramble" };
const TRELLIS = { id: testShortcode("vendor", "trellis"), name: "Trellis" };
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
          imageUrl: swatch("#35689c"),
          onHandUnits: 1.5,
          lastPaid: paid(18),
        }),
        version("mug-rust", {
          name: "Bramble Stoneware Mug, Rust",
          label: "Rust",
          imageUrl: swatch("#a4492c"),
          lastPaid: paid(16.5),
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
          onHandUnits: 2,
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
              setSearch((current) => {
                const next: ListSearch = { ...current, ...patch };
                for (const [key, value] of Object.entries(next))
                  if (value === undefined) delete next[key];
                return next;
              })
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

function open(initial: ListSearch = {}) {
  harness = createEditorBrowserTestHarness();
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "product.versions") return { ok: true, data: VERSIONS };
    if (operation === "product.group") {
      const { id } = input as { id: string };
      return { ok: true, data: { productId: id, members: [] } };
    }
    if (operation === "entity.detail")
      return {
        ok: true,
        data: mock(productDetail, {
          overrides: {
            id: testShortcode("product", "mug-blue"),
            name: "Bramble Stoneware Mug, Blue",
            attachments: [],
            cookbooks: [],
            externalIds: [],
            linkedArtists: [],
          },
        }),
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
  open({ searchQuery: "oil" });

  const mugs = await screen.findByRole("region", { name: /Mugs/u });
  expect(within(mugs).getByText("Bramble Stoneware Mug")).toBeVisible();
  expect(within(mugs).getByText("2 versions · 1.5 on hand")).toBeVisible();
  expect(within(mugs).getByText("$16.50")).toBeVisible();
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

  const show = screen.getByRole("group", { name: "Show versions" });
  await userEvent.click(within(show).getByRole("button", { name: "On hand" }));
  await waitFor(() => expect(screen.queryByText("Rust")).toBeNull());
  expect(screen.getByText("1 of 2 versions · 1.5 on hand")).toBeVisible();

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
  for (const container of document.querySelectorAll(
    '[data-slot="table-container"]',
  ))
    expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  if (SHOT_DIR)
    await page.screenshot({
      path: `${SHOT_DIR}/versions-${theme}-${width}.png`,
    });
});
