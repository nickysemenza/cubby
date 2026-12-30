import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { preloadEntityActions } from "~/entity/actions/entity-actions";
import { sectionPlace } from "~/entity/entity-detail/section-place.fixtures";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { listOverrides } from "~/entity/list-columns/list-overrides.fixtures";
import { getEntityListItemSchema } from "~/entity/model/read-schemas/list-contracts";
import { listPage } from "~/entity/routing/list-page";
import type { ListQueryOptionsFn } from "~/entity/table/use-paginated-table-core";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import { productListReadProjection } from "./list-read";
import { ProductGroupSection } from "./product-group-table";

const productListItem = getEntityListItemSchema("product");
const fieldsSchema = entityFieldEnvelopeSchemas.product.list.shape.fields.shape;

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

const groupMembers = [
  {
    id: oil16Id,
    name: "Bramble Cold-Pressed Olive Oil 16 oz",
    imageUrl: samplePhoto("#4a7c59", "16 oz"),
    facts: { amount: { value: "16 oz", from: "size" as const } },
    color: null,
    onHandUnits: 2,
    purchased: {
      knownUnitCount: 2,
      orderCount: 1,
      unknownQuantityCount: 0,
      lines: [
        {
          expenseId: testShortcode("expense", "oil16"),
          expenseName: "Olive oil purchase",
          purchase: null,
          date: "2026-04-12",
          quantity: 2,
        },
      ],
    },
    lastPaid: { date: "2026-04-12", price: 11.99, quantity: 1 },
    unitPrice: { price: 0.75, unit: "oz" as const, label: "$0.75/oz" },
  },
  {
    id: oil32Id,
    name: "Bramble Cold-Pressed Olive Oil 32 oz",
    imageUrl: samplePhoto("#3a6347", "32 oz"),
    facts: { amount: { value: "32 oz", from: "size" as const } },
    color: null,
    onHandUnits: 1,
    lastPaid: { date: "2026-05-03", price: 19.5, quantity: 1 },
    unitPrice: { price: 0.61, unit: "oz" as const, label: "$0.61/oz" },
  },
  {
    id: oil64Id,
    name: "Bramble Cold-Pressed Olive Oil 64 oz",
    imageUrl: samplePhoto("#2a4a35", "64 oz"),
    facts: { amount: { value: "64 oz", from: "size" as const } },
    color: null,
    onHandUnits: 0,
    lastPaid: { date: "2026-02-18", price: 33.99, quantity: 1 },
    unitPrice: { price: 0.53, unit: "oz" as const, label: "$0.53/oz" },
  },
];

function makeRow(
  id: typeof oil16Id,
  name: string,
  price: number,
  photo: string,
  extra?: {
    groupFold?: { count: number; kind: "sizes" | "versions" };
    groupDiff?: string;
  },
) {
  const row = mock(productListItem, {
    overrides: {
      id,
      name,
      externalIds: [],
      displayCover: {
        image: { id: testShortcode("image", `IMG-${id}`), url: photo },
        count: 1,
      },
      fields: {
        brandName: fieldValueFixture(fieldsSchema.brandName, "Bramble & Co"),
        cost: fieldValueFixture(fieldsSchema.cost, {
          kind: "item",
          amount: price,
        }),
        price: fieldValueFixture(fieldsSchema.price, price),
        componentCount: fieldValueFixture(fieldsSchema.componentCount, 0),
      },
    },
  });
  return extra ? Object.assign({}, row, extra) : row;
}

const oilRows = [
  makeRow(
    oil16Id,
    "Bramble Cold-Pressed Olive Oil 16 oz",
    11.99,
    samplePhoto("#4a7c59", "16 oz"),
    { groupDiff: "16 oz" },
  ),
  makeRow(
    oil32Id,
    "Bramble Cold-Pressed Olive Oil 32 oz",
    19.5,
    samplePhoto("#3a6347", "32 oz"),
    { groupDiff: "32 oz" },
  ),
  makeRow(
    oil64Id,
    "Bramble Cold-Pressed Olive Oil 64 oz",
    33.99,
    samplePhoto("#2a4a35", "64 oz"),
    { groupDiff: "64 oz" },
  ),
];

const mugRows = [
  makeRow(
    mugBlueId,
    "Bramble Stoneware Mug Blue",
    18,
    samplePhoto("#3b6d9c", "Blue"),
    { groupDiff: "Blue" },
  ),
  makeRow(
    mugSlateId,
    "Bramble Stoneware Mug Slate",
    16,
    samplePhoto("#556270", "Slate"),
    { groupDiff: "Slate" },
  ),
];

const foldedListRows = [
  makeRow(
    oil16Id,
    "Bramble Cold-Pressed Olive Oil 16 oz",
    11.99,
    samplePhoto("#4a7c59", "16 oz"),
    { groupFold: { count: 3, kind: "sizes" } },
  ),
  makeRow(
    saltId,
    "Bramble Flaky Sea Salt 8 oz",
    7.5,
    samplePhoto("#6b7c85", "Salt"),
  ),
  makeRow(
    mugBlueId,
    "Bramble Stoneware Mug Blue",
    18,
    samplePhoto("#3b6d9c", "Blue"),
    { groupFold: { count: 2, kind: "versions" } },
  ),
];

it("renders Product Sizes table cleanly", async () => {
  await page.viewport(1280, 720);
  document.documentElement.setAttribute("data-theme", "light");
  harness = createEditorBrowserTestHarness();
  restoreDispatch = overrideOperationDispatch(async (operation) => {
    if (operation === "product.group") {
      return {
        ok: true,
        data: {
          productId: oil32Id,
          title: "Sizes",
          differingFacts: [{ key: "amount", label: "Amount" }],
          members: groupMembers,
        },
      };
    }
    throw new Error(`Unexpected operation ${operation}`);
  });

  render(
    <div
      data-theme="light"
      className="min-h-screen bg-background p-4 text-foreground"
    >
      <div className="mx-auto max-w-4xl space-y-4">
        <h1 className="text-lg font-semibold">
          Bramble Cold-Pressed Olive Oil 32 oz
        </h1>
        <ProductGroupSection
          productId={oil32Id}
          brandId={brandCode}
          place={sectionPlace()}
        />
      </div>
    </div>,
    { wrapper: harness.wrapper },
  );

  await screen.findByRole("heading", { name: "Sizes" });
  expect(screen.getAllByText("Current").length).toBeGreaterThan(0);
  expect(screen.getByRole("button", { name: /Add a size/i })).toBeTruthy();
  expect(screen.getByRole("columnheader", { name: "Purchased" })).toBeVisible();
  expect(
    screen.getByRole("button", { name: "2 units · 1 order" }),
  ).toBeVisible();
  const first = screen.getByRole("row", {
    name: /Bramble Cold-Pressed Olive Oil 16 oz/u,
  });
  expect(within(first).getByText("Low", { exact: false })).toBeVisible();
  expect(within(first).getByText("High", { exact: false })).toBeVisible();
});

it("renders folded and opened Products list with leading diffs and selection state", async () => {
  await page.viewport(1280, 720);
  document.documentElement.setAttribute("data-theme", "light");

  const operation: ListQueryOptionsFn<
    object,
    (typeof foldedListRows)[number]
  > = (params) => ({
    queryKey: ["folded-list-preview", params],
    execute: async () => {
      const items =
        params.foldGroupLeaderId === oil16Id
          ? oilRows
          : params.foldGroupLeaderId === mugBlueId
            ? mugRows
            : foldedListRows;
      return {
        items,
        meta: {
          hasNextPage: false,
          pageIndex: 0,
          pageSize: 100,
          totalCount: items.length,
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
    if (operationName === "entity.filterOptions")
      return { ok: true, data: { items: [], nextCursor: null } };
    return { ok: true, data: [] };
  });

  await harness.loadRouter();
  render(
    <div
      data-theme="light"
      className="min-h-screen bg-background text-foreground"
    />,
    { wrapper: harness.routerWrapper },
  );

  const table = await screen.findByRole("table");
  const expandButton = await within(table).findByRole("button", {
    name: /Expand Bramble Cold-Pressed Olive Oil 16 oz, 3 sizes/i,
  });
  expect(within(table).getByText("3 sizes")).toBeVisible();
  expect(within(table).getByText("2 versions")).toBeVisible();

  const selectAll = within(table).getByRole("checkbox", {
    name: /Select all/i,
  });
  await userEvent.click(selectAll);
  await screen.findByText(/5 in closed groups not selected/i);
  expect(selectAll).toHaveAttribute("data-indeterminate");
  await userEvent.click(
    screen.getByRole("button", { name: /Clear selection/i }),
  );

  await userEvent.click(expandButton);
  await within(table).findByText("64 oz");
  await waitFor(() =>
    expect(
      within(table).getByRole("button", {
        name: /Collapse Bramble Cold-Pressed Olive Oil 16 oz, 3 sizes/i,
      }),
    ).toBeTruthy(),
  );
});
