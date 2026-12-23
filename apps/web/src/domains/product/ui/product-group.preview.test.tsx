import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { SearchPage } from "~/domains/search/ui/search-page";
import { preloadEntityActions } from "~/entity/actions/entity-actions";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { listOverrides } from "~/entity/list-columns/list-overrides.fixtures";
import { listPage } from "~/entity/routing/list-page";
import type { ListQueryOptionsFn } from "~/entity/table/use-paginated-table-core";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { getEntityListItemSchema } from "~/server/entity-reads/list-contracts";

import { productListReadProjection } from "./list-read";
import { ProductGroupSection } from "./product-group-table";

const productListItem = getEntityListItemSchema("product");

installFeatures();
await preloadEntityActions("product");

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness?.dispose();
  harness = undefined;
  document.documentElement.removeAttribute("data-theme");
});

const SHOTS_DIR =
  (import.meta.env.VITE_PRODUCT_GROUP_SHOTS_DIR as string | undefined) ?? "";

async function maybeShot(name: string) {
  if (!SHOTS_DIR) return;
  await document.fonts.ready;
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  await page.screenshot({ path: `${SHOTS_DIR}/${name}.png` });
}

const samplePhoto = (hex: string, label: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="10" fill="${hex}"/><text x="48" y="54" text-anchor="middle" font-family="sans-serif" font-size="14" font-weight="600" fill="#ffffff">${label}</text></svg>`,
  )}`;

const brandCode = testShortcode("vendor", "VEN-BRAM");
const oil16Id = testShortcode("product", "PRD-OL16");
const oil32Id = testShortcode("product", "PRD-OL32");
const oil64Id = testShortcode("product", "PRD-OL64");
const saltId = testShortcode("product", "PRD-SALT");
const mugBlueId = testShortcode("product", "PRD-MUGB");
const mugSlateId = testShortcode("product", "PRD-MUGS");
const recipeId = testShortcode("recipe", "RCP-CAKE");

const groupMembers = [
  {
    id: oil16Id,
    name: "Bramble Cold-Pressed Olive Oil 16 oz",
    imageUrl: samplePhoto("#4a7c59", "16 oz"),
    facts: { amount: { value: "16 oz", from: "size" as const } },
    onHandUnits: 2,
    lastPaid: { date: "2026-04-12", price: 11.99, quantity: 1 },
    unitPrice: { price: 0.75, unit: "oz" as const, label: "$0.75/oz" },
  },
  {
    id: oil32Id,
    name: "Bramble Cold-Pressed Olive Oil 32 oz",
    imageUrl: samplePhoto("#3a6347", "32 oz"),
    facts: { amount: { value: "32 oz", from: "size" as const } },
    onHandUnits: 1,
    lastPaid: { date: "2026-05-03", price: 19.5, quantity: 1 },
    unitPrice: { price: 0.61, unit: "oz" as const, label: "$0.61/oz" },
  },
  {
    id: oil64Id,
    name: "Bramble Cold-Pressed Olive Oil 64 oz",
    imageUrl: samplePhoto("#2a4a35", "64 oz"),
    facts: { amount: { value: "64 oz", from: "size" as const } },
    onHandUnits: 0,
    lastPaid: { date: "2026-02-18", price: 33.99, quantity: 1 },
    unitPrice: { price: 0.53, unit: "oz" as const, label: "$0.53/oz" },
  },
];

function makeProductListRow(input: {
  id: typeof oil16Id;
  name: string;
  price: number;
  photo: string;
  brand: string;
  groupFold?: { count: number; kind: "sizes" | "versions" };
}) {
  const row = mock(productListItem, {
    overrides: {
      id: input.id,
      name: input.name,
      externalIds: [],
      displayCover: {
        image: {
          id: testShortcode("image", `IMG-${input.id}`),
          url: input.photo,
        },
        count: 1,
      },
      fields: {
        brandName: fieldValueFixture(
          entityFieldEnvelopeSchemas.product.list.shape.fields.shape.brandName,
          input.brand,
        ),
        cost: fieldValueFixture(
          entityFieldEnvelopeSchemas.product.list.shape.fields.shape.cost,
          { kind: "item", amount: input.price },
        ),
        price: fieldValueFixture(
          entityFieldEnvelopeSchemas.product.list.shape.fields.shape.price,
          input.price,
        ),
        componentCount: fieldValueFixture(
          entityFieldEnvelopeSchemas.product.list.shape.fields.shape
            .componentCount,
          0,
        ),
      },
    },
  });
  return input.groupFold
    ? Object.assign({}, row, { groupFold: input.groupFold })
    : row;
}

const oilRows = [
  makeProductListRow({
    id: oil16Id,
    name: "Bramble Cold-Pressed Olive Oil 16 oz",
    price: 11.99,
    photo: samplePhoto("#4a7c59", "16 oz"),
    brand: "Bramble & Co",
  }),
  makeProductListRow({
    id: oil32Id,
    name: "Bramble Cold-Pressed Olive Oil 32 oz",
    price: 19.5,
    photo: samplePhoto("#3a6347", "32 oz"),
    brand: "Bramble & Co",
  }),
  makeProductListRow({
    id: oil64Id,
    name: "Bramble Cold-Pressed Olive Oil 64 oz",
    price: 33.99,
    photo: samplePhoto("#2a4a35", "64 oz"),
    brand: "Bramble & Co",
  }),
];

const foldedListRows = [
  makeProductListRow({
    id: oil16Id,
    name: "Bramble Cold-Pressed Olive Oil 16 oz",
    price: 11.99,
    photo: samplePhoto("#4a7c59", "16 oz"),
    brand: "Bramble & Co",
    groupFold: { count: 3, kind: "sizes" },
  }),
  makeProductListRow({
    id: saltId,
    name: "Bramble Flaky Sea Salt 8 oz",
    price: 7.5,
    photo: samplePhoto("#6b7c85", "Salt"),
    brand: "Bramble & Co",
  }),
  makeProductListRow({
    id: mugBlueId,
    name: "Bramble Stoneware Mug Blue",
    price: 18.0,
    photo: samplePhoto("#3b6d9c", "Blue"),
    brand: "Bramble & Co",
    groupFold: { count: 2, kind: "versions" },
  }),
];

const mugRows = [
  makeProductListRow({
    id: mugBlueId,
    name: "Bramble Stoneware Mug Blue",
    price: 18.0,
    photo: samplePhoto("#3b6d9c", "Blue"),
    brand: "Bramble & Co",
  }),
  makeProductListRow({
    id: mugSlateId,
    name: "Bramble Stoneware Mug Slate",
    price: 16.0,
    photo: samplePhoto("#556270", "Slate"),
    brand: "Bramble & Co",
  }),
];

for (const theme of ["light", "dark"] as const) {
  for (const width of [1280, 390] as const) {
    it(`renders Product Sizes table cleanly at ${width}px in ${theme} theme`, async () => {
      await page.viewport(width, width === 390 ? 780 : 720);
      document.documentElement.setAttribute("data-theme", theme);
      harness = createEditorBrowserTestHarness();
      restoreDispatch = overrideOperationDispatch(async (operation) => {
        if (operation === "product.group") {
          return {
            ok: true,
            data: { productId: oil32Id, members: groupMembers },
          };
        }
        throw new Error(`Unexpected operation ${operation}`);
      });

      const { container } = render(
        <div
          data-theme={theme}
          className="min-h-screen bg-background p-4 text-foreground"
        >
          <div className="mx-auto max-w-4xl space-y-4">
            <h1 className="text-lg font-semibold">
              Bramble Cold-Pressed Olive Oil 32 oz
            </h1>
            <ProductGroupSection productId={oil32Id} brandId={brandCode} />
          </div>
        </div>,
        { wrapper: harness.wrapper },
      );

      await screen.findByRole("heading", { name: "Sizes" });
      expect(screen.getAllByText("Current").length).toBeGreaterThan(0);
      expect(screen.getByRole("button", { name: /Add a size/i })).toBeTruthy();
      expect(container.scrollWidth).toBeLessThanOrEqual(width + 1);
      await maybeShot(`product-page-${width}-${theme}`);
    });

    it(`renders folded and opened Products list cleanly at ${width}px in ${theme} theme`, async () => {
      await page.viewport(width, width === 390 ? 780 : 720);
      document.documentElement.setAttribute("data-theme", theme);

      const operation: ListQueryOptionsFn<
        object,
        (typeof foldedListRows)[number]
      > = (params) => ({
        queryKey: ["folded-list-preview", params],
        execute: async () => {
          if (params.foldGroupLeaderId === oil16Id) {
            return {
              items: oilRows,
              meta: {
                hasNextPage: false,
                pageIndex: 0,
                pageSize: 100,
                totalCount: oilRows.length,
              },
            };
          }
          if (params.foldGroupLeaderId === mugBlueId) {
            return {
              items: mugRows,
              meta: {
                hasNextPage: false,
                pageIndex: 0,
                pageSize: 100,
                totalCount: mugRows.length,
              },
            };
          }
          return {
            items: foldedListRows,
            meta: {
              hasNextPage: false,
              pageIndex: 0,
              pageSize: 100,
              totalCount: foldedListRows.length,
            },
          };
        },
      });

      const Page = listPage({
        entity: "product",
        override: listOverrides.product,
        readProjection: productListReadProjection,
        operations: { list: operation },
      });
      harness = createEditorBrowserTestHarness({
        initialPath: "/products",
        route: { path: "/products", component: Page },
      });
      restoreDispatch = overrideOperationDispatch(async (operationName) => {
        if (operationName === "product.paidPrices")
          return { ok: true, data: [] };
        if (operationName === "entity.filterOptions")
          return { ok: true, data: { items: [], nextCursor: null } };
        return { ok: true, data: [] };
      });

      await harness.loadRouter();
      render(<div />, { wrapper: harness.routerWrapper });

      const table = await screen.findByRole("table");
      const expandBtn = await within(table).findByRole("button", {
        name: /Expand Bramble Cold-Pressed Olive Oil 16 oz, 3 sizes/i,
      });
      // Folded row must not be bulk-selectable (no checkbox inside it)
      const foldedTr = expandBtn.closest("tr");
      expect(
        foldedTr?.querySelector('input[type="checkbox"], [role="checkbox"]'),
      ).toBeNull();
      await maybeShot(`products-list-folded-${width}-${theme}`);

      // Open the folded row in place
      await userEvent.click(expandBtn);
      await within(table).findByText("Bramble Cold-Pressed Olive Oil 64 oz");
      await waitFor(() =>
        expect(
          within(table).getByRole("button", {
            name: /Collapse Bramble Cold-Pressed Olive Oil 16 oz, 3 sizes/i,
          }),
        ).toBeTruthy(),
      );
      await maybeShot(`products-list-opened-${width}-${theme}`);
    });

    it(`renders folded Search results cleanly at ${width}px in ${theme} theme`, async () => {
      await page.viewport(width, width === 390 ? 780 : 720);
      document.documentElement.setAttribute("data-theme", theme);
      harness = createEditorBrowserTestHarness({
        initialPath: "/search?q=Bramble+Olive+Oil",
        route: {
          path: "/search",
          component: () => (
            <div
              data-theme={theme}
              className="min-h-screen bg-background text-foreground"
            >
              <SearchPage query="Bramble Olive Oil" type="all" />
            </div>
          ),
        },
      });
      const leaderHit = {
        id: oil32Id,
        entityKind: "product" as const,
        title: "Bramble Cold-Pressed Olive Oil 32 oz",
        subtitle: "Bramble & Co",
        typeHint: "Pantry",
        imageUrl: samplePhoto("#3a6347", "32 oz"),
        facts: ["$19.50"],
        matchKind: "text" as const,
        matchField: "title" as const,
        matchReason: "Title text match",
        matchTerms: ["Bramble", "Olive", "Oil"],
      };
      const sibling16Hit = {
        ...leaderHit,
        id: oil16Id,
        title: "Bramble Cold-Pressed Olive Oil 16 oz",
        imageUrl: samplePhoto("#4a7c59", "16 oz"),
        facts: ["$11.99"],
      };
      const sibling64Hit = {
        ...leaderHit,
        id: oil64Id,
        title: "Bramble Cold-Pressed Olive Oil 64 oz",
        imageUrl: samplePhoto("#2a4a35", "64 oz"),
        facts: ["$33.99"],
      };
      const recipeHit = {
        id: recipeId,
        entityKind: "recipe" as const,
        title: "Bramble Olive Oil Citrus Cake",
        subtitle: null,
        typeHint: "Dessert",
        imageUrl: null,
        facts: [],
        matchKind: "text" as const,
        matchField: "title" as const,
        matchReason: "Title text match",
        matchTerms: ["Bramble", "Olive", "Oil"],
      };
      restoreDispatch = overrideOperationDispatch(async (operationName) => {
        if (operationName === "search.grouped") {
          return {
            ok: true,
            data: {
              groups: [
                {
                  kind: "product",
                  key: `product:${oil32Id}`,
                  primary: leaderHit,
                  bestMatch: leaderHit,
                  placementCount: 0,
                  componentPlacementCount: 0,
                  locationPaths: [],
                  placements: [],
                  componentPlacements: [],
                  matchedActivity: [],
                  foldedKind: "sizes",
                  foldedSiblings: [
                    {
                      primary: sibling16Hit,
                      bestMatch: sibling16Hit,
                      facts: { amount: { value: "16 oz", from: "size" } },
                    },
                    {
                      primary: sibling64Hit,
                      bestMatch: sibling64Hit,
                      facts: { amount: { value: "64 oz", from: "size" } },
                    },
                  ],
                },
                {
                  kind: "entity",
                  key: `recipe:${recipeId}`,
                  primary: recipeHit,
                  linkedProduct: null,
                },
              ],
              countsByKind: { product: 3, recipe: 1 },
              diagnostics: {
                totalMs: 12,
                readPolicy: "cached",
                returnedCount: 2,
                stages: [],
              },
            },
          };
        }
        if (operationName === "search.relatedGrouped") {
          return { ok: true, data: { status: "ready", groups: [] } };
        }
        if (
          operationName === "search.photos" ||
          operationName === "search.documents"
        ) {
          return { ok: true, data: { status: "ready", results: [] } };
        }
        return { ok: true, data: null };
      });

      await harness.loadRouter();
      render(<div />, { wrapper: harness.routerWrapper });

      const sizesPill = await screen.findByRole("button", { name: "3 sizes" });
      await userEvent.click(sizesPill);
      expect(
        await screen.findByRole("link", {
          name: /Bramble Cold-Pressed Olive Oil 64 oz/,
        }),
      ).toBeVisible();
      await maybeShot(`search-folded-${width}-${theme}`);
    });
  }
}
