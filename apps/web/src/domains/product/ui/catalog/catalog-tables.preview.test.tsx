import type {
  CatalogHomeCategory,
  CatalogRowOut,
  ProductCatalogHomeOut,
  ProductCatalogOut,
} from "@cubby/schemas/catalog-table";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import {
  finalizeCatalogTableSection,
  type RawCatalogRow,
} from "~/domains/product/server/repo/catalog-table-finalize";
import { installFeatures } from "~/domains/registry";
import {
  ListDisplaySections,
  ListViewSwitcher,
} from "~/entity/entity-list/list-display-sections";
import { EntityListCardDensityProvider } from "~/entity/entity-list/list-search";
import type { ListSearch } from "~/entity/entity-list/list-slot-types";
import { resolveListView } from "~/entity/entity-list/resolve-list-view";
import { Page } from "~/entity/page/page";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { getEntityDetailOutputSchema } from "~/server/entity-reads/detail-contracts";
import { Button } from "~/ui/primitives/button";

import { CatalogHomePage } from "./catalog-home-page";
import { ProductCategoryCatalogSlot } from "./category-catalog-view";
import { productListSlots } from "./product-catalog-slot";

installFeatures();

const productCategoryDetail = getEntityDetailOutputSchema("productCategory");
const productDetail = getEntityDetailOutputSchema("product");

function syntheticSwatch(label: string, fill: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="16" fill="${fill}"/><circle cx="64" cy="52" r="24" fill="${accent}"/><text x="64" y="104" font-family="system-ui,sans-serif" font-size="14" font-weight="600" text-anchor="middle" fill="#1f2421">${label}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const PHOTO = {
  elbow: syntheticSwatch("90°", "#f5e6d8", "#b86b35"),
  tee: syntheticSwatch("TEE", "#f5e6d8", "#9c5628"),
  valve: syntheticSwatch("VALVE", "#f3e9cc", "#c79a2b"),
  cap: syntheticSwatch("CAP", "#efe6d8", "#8f6537"),
  screw: syntheticSwatch("BOLT", "#e5e8eb", "#5b6670"),
  mug: syntheticSwatch("MUG", "#dfe5ea", "#4e6070"),
};

const CAT_WORKSHOP = testShortcode("productCategory", "cat-workshop");
const CAT_PLUMBING = testShortcode("productCategory", "cat-plumbing");
const CAT_FITTINGS = testShortcode("productCategory", "cat-fittings");
const CAT_FASTENERS = testShortcode("productCategory", "cat-fasteners");
const CAT_EMPTY = testShortcode("productCategory", "cat-empty");
const CAT_KITCHEN = testShortcode("productCategory", "cat-kitchen");
const CAT_MUGS = testShortcode("productCategory", "cat-mugs");
const CAT_MIXED = testShortcode("productCategory", "cat-mixed");
const CAT_MIXED_CHILD = testShortcode("productCategory", "cat-mixed-child");
const CAT_PLAIN_OTHER = testShortcode("productCategory", "cat-plain-other");

const PRD_ELBOW_HALF = testShortcode("product", "fit-elbow-half");
const PRD_ELBOW_TQ = testShortcode("product", "fit-elbow-tq");
const PRD_TEE_HALF = testShortcode("product", "fit-tee-half");
const PRD_TEE_TQ = testShortcode("product", "fit-tee-tq");
const PRD_VALVE_HALF = testShortcode("product", "fit-valve-half");
const PRD_VALVE_TQ = testShortcode("product", "fit-valve-tq");
const PRD_CAP_HALF = testShortcode("product", "fit-cap-half");
const PRD_CAP_TQ = testShortcode("product", "fit-cap-tq");
const PRD_NIPPLE_1 = testShortcode("product", "nipple-half-2");
const PRD_NIPPLE_2 = testShortcode("product", "nipple-tq-3");

const VEN_ALDER = testShortcode("vendor", "ven-alder");

function makeCatalogRow(
  id: RawCatalogRow["id"],
  overrides: Partial<RawCatalogRow> & Pick<RawCatalogRow, "name">,
): RawCatalogRow {
  return {
    id,
    brand: "Alder Brass",
    size: null,
    sizeSortValue: null,
    lastPrice: 5.5,
    lastPriceDate: "2026-05-01",
    onHandUnits: 2,
    photoUrl: PHOTO.elbow,
    specs: {},
    group: null,
    ...overrides,
  };
}

const FITTINGS_CATALOG: ProductCatalogOut = {
  categoryId: CAT_FITTINGS,
  categoryName: "Copper fittings",
  productCount: 10,
  tables: [
    finalizeCatalogTableSection({
      id: "t-0-copper-press-fittings",
      title: "Copper press fittings",
      specColumns: [
        { key: "shape", label: "Shape", kind: "text", align: "start" },
        { key: "pipeSize", label: "Pipe size", kind: "length", align: "end" },
        {
          key: "connection",
          label: "Connection",
          kind: "text",
          align: "start",
        },
      ],
      rows: [
        makeCatalogRow(PRD_ELBOW_HALF, {
          name: "1/2 in. Copper 90-Degree Press Elbow",
          size: "1/2 in.",
          sizeSortValue: 0.5,
          lastPrice: 3.4,
          photoUrl: PHOTO.elbow,
          group: { id: "grp-elbow", title: "Copper 90-Degree Press Elbow" },
          specs: {
            shape: { text: "90° elbow", sortValue: null },
            pipeSize: { text: "1/2 in.", sortValue: 0.5 },
            connection: { text: "Press", sortValue: null },
          },
        }),
        makeCatalogRow(PRD_ELBOW_TQ, {
          name: "3/4 in. Copper 90-Degree Press Elbow",
          size: "3/4 in.",
          sizeSortValue: 0.75,
          lastPrice: 6.15,
          photoUrl: PHOTO.elbow,
          group: { id: "grp-elbow", title: "Copper 90-Degree Press Elbow" },
          specs: {
            shape: { text: "90° elbow", sortValue: null },
            pipeSize: { text: "3/4 in.", sortValue: 0.75 },
            connection: { text: "Press", sortValue: null },
          },
        }),
        makeCatalogRow(PRD_TEE_HALF, {
          name: "1/2 in. Copper Equal Press Tee",
          brand: "Northline Plumbing",
          size: "1/2 in.",
          sizeSortValue: 0.5,
          lastPrice: 5.2,
          photoUrl: PHOTO.tee,
          specs: {
            shape: { text: "Tee", sortValue: null },
            pipeSize: { text: "1/2 in.", sortValue: 0.5 },
            connection: { text: "Press", sortValue: null },
          },
        }),
        makeCatalogRow(PRD_TEE_TQ, {
          name: "3/4 in. Copper Equal Press Tee",
          brand: "Northline Plumbing",
          size: "3/4 in.",
          sizeSortValue: 0.75,
          lastPrice: 8.9,
          photoUrl: PHOTO.tee,
          specs: {
            shape: { text: "Tee", sortValue: null },
            pipeSize: { text: "3/4 in.", sortValue: 0.75 },
            connection: { text: "Press", sortValue: null },
          },
        }),
        makeCatalogRow(PRD_VALVE_HALF, {
          name: "1/2 in. Full-Port Brass Press Ball Valve",
          brand: "Northline Plumbing",
          size: "1/2 in.",
          sizeSortValue: 0.5,
          lastPrice: 12.5,
          photoUrl: PHOTO.valve,
          specs: {
            shape: { text: "Ball valve", sortValue: null },
            pipeSize: { text: "1/2 in.", sortValue: 0.5 },
            connection: { text: "Press × NPT", sortValue: null },
          },
        }),
        makeCatalogRow(PRD_VALVE_TQ, {
          name: "3/4 in. Full-Port Brass Press Ball Valve",
          brand: "Northline Plumbing",
          size: "3/4 in.",
          sizeSortValue: 0.75,
          lastPrice: 16.8,
          photoUrl: PHOTO.valve,
          specs: {
            shape: { text: "Ball valve", sortValue: null },
            pipeSize: { text: "3/4 in.", sortValue: 0.75 },
            connection: { text: "Press × NPT", sortValue: null },
          },
        }),
        makeCatalogRow(PRD_CAP_HALF, {
          name: "1/2 in. Copper Press End Cap",
          size: "1/2 in.",
          sizeSortValue: 0.5,
          lastPrice: 2.25,
          photoUrl: null,
          specs: {
            shape: { text: "Cap", sortValue: null },
            pipeSize: { text: "1/2 in.", sortValue: 0.5 },
            connection: { text: "Press", sortValue: null },
          },
        }),
        makeCatalogRow(PRD_CAP_TQ, {
          name: "3/4 in. Copper Press End Cap",
          size: "3/4 in.",
          sizeSortValue: 0.75,
          lastPrice: 3.1,
          photoUrl: PHOTO.cap,
          specs: {
            shape: { text: "Cap", sortValue: null },
            pipeSize: { text: "3/4 in.", sortValue: 0.75 },
            connection: { text: "Press", sortValue: null },
          },
        }),
      ],
    }),
    finalizeCatalogTableSection({
      id: "t-1-galvanized-nipples",
      title: "Galvanized pipe nipples",
      specColumns: [
        { key: "length", label: "Length", kind: "length", align: "end" },
      ],
      rows: [
        makeCatalogRow(PRD_NIPPLE_1, {
          name: "1/2 in. x 2 in. Galvanized Pipe Nipple",
          brand: null,
          size: "1/2 in.",
          sizeSortValue: 0.5,
          lastPrice: 1.4,
          photoUrl: PHOTO.cap,
          specs: { length: { text: "2 in.", sortValue: 2 } },
        }),
        makeCatalogRow(PRD_NIPPLE_2, {
          name: "3/4 in. x 3 in. Galvanized Pipe Nipple",
          brand: "Alder Brass",
          size: "3/4 in.",
          sizeSortValue: 0.75,
          lastPrice: null,
          photoUrl: null,
          specs: { length: { text: "3 in.", sortValue: 3 } },
        }),
      ],
    }),
  ],
};

const HOME_CATEGORIES: readonly CatalogHomeCategory[] = [
  {
    id: CAT_WORKSHOP,
    name: "Workshop",
    emoji: "🔧",
    parentId: null,
    groupOnly: true,
    directProductCount: 0,
    productCount: 16,
    tableTitles: [],
    coverUrls: [PHOTO.elbow, PHOTO.tee, PHOTO.valve, PHOTO.screw],
    children: [
      {
        id: CAT_PLUMBING,
        name: "Plumbing",
        emoji: "🚰",
        parentId: CAT_WORKSHOP,
        groupOnly: true,
        directProductCount: 0,
        productCount: 10,
        tableTitles: [],
        coverUrls: [PHOTO.elbow, PHOTO.tee, PHOTO.valve],
        children: [
          {
            id: CAT_FITTINGS,
            name: "Copper fittings",
            emoji: null,
            parentId: CAT_PLUMBING,
            groupOnly: false,
            directProductCount: 10,
            productCount: 10,
            tableTitles: ["Copper press fittings", "Galvanized pipe nipples"],
            coverUrls: [PHOTO.elbow, PHOTO.tee, PHOTO.valve, PHOTO.cap],
            children: [],
          },
        ],
      },
      {
        id: CAT_FASTENERS,
        name: "Machine screws",
        emoji: null,
        parentId: CAT_WORKSHOP,
        groupOnly: false,
        directProductCount: 6,
        productCount: 6,
        tableTitles: ["Flat head screws", "Hex nuts"],
        coverUrls: [PHOTO.screw],
        children: [],
      },
      {
        id: CAT_EMPTY,
        name: "Archived hardware",
        emoji: null,
        parentId: CAT_WORKSHOP,
        groupOnly: false,
        directProductCount: 0,
        productCount: 0,
        tableTitles: [],
        coverUrls: [],
        children: [],
      },
    ],
  },
  {
    id: CAT_KITCHEN,
    name: "Kitchen",
    emoji: "☕",
    parentId: null,
    groupOnly: true,
    directProductCount: 0,
    productCount: 4,
    tableTitles: [],
    coverUrls: [PHOTO.mug],
    children: [
      {
        id: CAT_MUGS,
        name: "Drinkware",
        emoji: null,
        parentId: CAT_KITCHEN,
        groupOnly: false,
        directProductCount: 4,
        productCount: 4,
        tableTitles: ["Stoneware mugs"],
        coverUrls: [PHOTO.mug],
        children: [],
      },
    ],
  },
  {
    id: CAT_MIXED,
    name: "Shop supplies",
    emoji: "🧰",
    parentId: null,
    groupOnly: false,
    directProductCount: 2,
    productCount: 6,
    tableTitles: ["Galvanized pipe nipples"],
    coverUrls: [PHOTO.cap, PHOTO.screw],
    children: [
      {
        id: CAT_MIXED_CHILD,
        name: "Anchors",
        emoji: null,
        parentId: CAT_MIXED,
        groupOnly: false,
        directProductCount: 4,
        productCount: 4,
        tableTitles: ["Wall anchors"],
        coverUrls: [PHOTO.screw],
        children: [],
      },
    ],
  },
];

const MIXED_CATALOG: ProductCatalogOut = {
  categoryId: CAT_MIXED,
  categoryName: "Shop supplies",
  productCount: 2,
  tables: [FITTINGS_CATALOG.tables[1]!],
};

const PLAIN_OTHER_CATALOG: ProductCatalogOut = {
  categoryId: CAT_PLAIN_OTHER,
  categoryName: "Unorganized hardware",
  productCount: 2,
  tables: [
    finalizeCatalogTableSection({
      id: "other",
      title: "Other",
      specColumns: [],
      rows: FITTINGS_CATALOG.tables[1]!.rows,
    }),
  ],
};

const CATALOG_HOME: ProductCatalogHomeOut = {
  categories: [...HOME_CATEGORIES],
};

const SHOT_DIR = import.meta.env.VITE_CATALOG_SHOT_DIR as string | undefined;

async function captureShot(name: string) {
  if (!SHOT_DIR) return;
  await waitFor(() => {
    const pending = [...document.querySelectorAll("img")].filter(
      (img) => !img.complete || img.classList.contains("opacity-0"),
    );
    expect(pending).toHaveLength(0);
  });
  await page.screenshot({ path: `${SHOT_DIR}/${name}.png` });
}

function makeCategoryRecord(
  id: typeof CAT_FITTINGS,
  name: string,
  groupOnly: boolean,
  productCount: number,
) {
  return mock(productCategoryDetail, {
    overrides: {
      id,
      name,
      groupOnly,
      fields: {
        productCount: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "value", value: productCount },
              provenance: null,
            },
          },
        },
      },
    },
  });
}

function ProductsHeaderHarness({
  initialView,
  showDisplayProbe = false,
}: {
  readonly initialView?: string;
  readonly showDisplayProbe?: boolean;
}) {
  const Slot = productListSlots.catalog;
  const [search, setSearch] = useState<ListSearch>({
    view: initialView,
  });
  return (
    <div
      data-theme="light"
      className="min-h-screen w-full max-w-full bg-canvas text-foreground"
    >
      <EntityListCardDensityProvider>
        <Page
          variant="list"
          listChrome="workbench"
          title="Products"
          entity="product"
          layout="full"
          bodyGutter={initialView === "catalog" ? "standard" : "none"}
          status={<ListViewSwitcher entity="product" />}
          actions={
            <Button type="button" size="sm">
              Add Product
            </Button>
          }
        >
          <Slot
            search={search}
            navigate={(patch) => {
              setSearch((current) => {
                const next: ListSearch = { ...current, ...patch };
                for (const [key, value] of Object.entries(next)) {
                  if (value === undefined) delete next[key];
                }
                return next;
              });
            }}
          />
          {showDisplayProbe ? (
            <>
              <div data-testid="product-display-sections">
                <ListDisplaySections entity="product" />
              </div>
              <div data-testid="vendor-display-sections">
                <ListDisplaySections entity="vendor" />
              </div>
            </>
          ) : null}
        </Page>
      </EntityListCardDensityProvider>
    </div>
  );
}

function ProductsCatalogSlotHarness({
  initialSearch,
}: {
  readonly initialSearch: ListSearch;
}) {
  const [search, setSearch] = useState<ListSearch>(initialSearch);
  const Slot = productListSlots.catalog;
  return (
    <div
      data-theme="light"
      className="min-h-screen w-full max-w-full bg-canvas p-4 text-foreground"
    >
      <div className="mx-auto max-w-6xl">
        <Slot
          search={search}
          navigate={(patch) => {
            setSearch((current) => {
              const next: ListSearch = { ...current, ...patch };
              for (const [key, value] of Object.entries(next)) {
                if (value === undefined) delete next[key];
              }
              return next;
            });
          }}
        />
      </div>
    </div>
  );
}

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.setAttribute("data-theme", "light");
});

afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness?.dispose();
  harness = undefined;
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

it("wires Catalog home, Category page (tables + subcategory tiles), and Products Catalog view with filter notice and row vs name clicks", async () => {
  await page.viewport(1280, 900);
  harness = createEditorBrowserTestHarness();
  let catalogHomeCalls = 0;
  let releaseMixedHome: (() => void) | undefined;
  let holdNextCatalogHome = false;

  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "product.catalogHome") {
      catalogHomeCalls += 1;
      if (holdNextCatalogHome) {
        holdNextCatalogHome = false;
        await new Promise<void>((resolve) => {
          releaseMixedHome = resolve;
        });
      }
      return { ok: true, data: CATALOG_HOME };
    }
    if (operation === "product.catalog") {
      const categoryId = (input as { categoryId?: string })?.categoryId;
      if (categoryId === CAT_FITTINGS) {
        return { ok: true, data: FITTINGS_CATALOG };
      }
      if (categoryId === CAT_MIXED) {
        return { ok: true, data: MIXED_CATALOG };
      }
      if (categoryId === CAT_PLAIN_OTHER) {
        return { ok: true, data: PLAIN_OTHER_CATALOG };
      }
      if (categoryId === CAT_WORKSHOP) {
        return {
          ok: true,
          data: {
            categoryId: CAT_WORKSHOP,
            categoryName: "Workshop",
            productCount: 0,
            tables: [],
          } satisfies ProductCatalogOut,
        };
      }
      if (categoryId === CAT_PLUMBING) {
        return {
          ok: true,
          data: {
            categoryId: CAT_PLUMBING,
            categoryName: "Plumbing",
            productCount: 0,
            tables: [],
          } satisfies ProductCatalogOut,
        };
      }
    }
    if (operation === "entity.detail") {
      const payload = input as {
        id?: string;
        productId?: string;
        shortcode?: string;
      };
      const targetId = payload.id ?? payload.productId ?? payload.shortcode;
      if (targetId) {
        const row = FITTINGS_CATALOG.tables
          .flatMap((table) => table.rows)
          .find((candidate) => candidate.id === targetId);
        return {
          ok: true,
          data: mock(productDetail, {
            overrides: {
              id: row?.id ?? PRD_ELBOW_HALF,
              name: row?.name ?? "Copper Fitting",
              attachments: [],
              cookbooks: [],
              externalIds: [],
              linkedArtists: [],
            },
          }),
        };
      }
    }
    if (operation === "product.group") {
      const id = (input as { id?: CatalogRowOut["id"] })?.id ?? PRD_ELBOW_HALF;
      return { ok: true, data: { productId: id, members: [] } };
    }
    if (operation === "entityReport.get") {
      return { ok: true, data: { blocks: [] } };
    }
    if (operation === "entity.list") {
      const { entity } = input as { entity?: string };
      if (entity === "productCategory") {
        return {
          ok: true,
          data: {
            items: [{ id: CAT_FITTINGS, name: "Copper fittings" }],
            meta: {
              hasNextPage: false,
              pageIndex: 0,
              pageSize: 50,
              totalCount: 1,
            },
          },
        };
      }
      return {
        ok: true,
        data: {
          items: [],
          meta: {
            hasNextPage: false,
            pageIndex: 0,
            pageSize: 50,
            totalCount: 0,
          },
        },
      };
    }
    return { ok: true, data: [] };
  });

  // Verify default Products list view stays table while ?view=catalog resolves to the slot view.
  expect(resolveListView(harness.queryClient, "product", {}).view).toBe(
    "table",
  );
  expect(
    resolveListView(harness.queryClient, "product", { view: "catalog" }).view,
  ).toEqual({
    kind: "slot",
    id: "catalog",
    label: "Catalog",
    searchKeys: [],
  });

  // 1) Catalog home (/categories/catalog): sections with photo tiles, counts, table titles; skips empty categories.
  const homeRender = render(<CatalogHomePage />, { wrapper: harness.wrapper });
  await screen.findByRole("region", { name: /Workshop/i });
  const fittingsTile = screen.getByRole("link", { name: /Copper fittings/i });
  expect(fittingsTile).toHaveAttribute(
    "href",
    `/product-categories/${CAT_FITTINGS}`,
  );
  expect(within(fittingsTile).getByText("10 products")).toBeVisible();
  expect(
    within(fittingsTile).getByText(
      "Copper press fittings · Galvanized pipe nipples",
    ),
  ).toBeVisible();
  expect(screen.queryByText("Archived hardware")).toBeNull();
  await captureShot("01-catalog-home-desktop");

  await page.viewport(390, 844);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
  await captureShot("02-catalog-home-phone");
  homeRender.unmount();

  // 2) Category page (/product-categories/<code>):
  //    a) Parent category with no direct Products shows its subcategories as catalog tiles.
  await page.viewport(1280, 900);
  const parentRender = render(
    <div
      data-theme="light"
      className="min-h-screen w-full max-w-full bg-canvas p-4 text-foreground"
    >
      <div className="mx-auto max-w-6xl">
        <ProductCategoryCatalogSlot
          record={makeCategoryRecord(CAT_WORKSHOP, "Workshop", true, 16)}
        />
      </div>
    </div>,
    { wrapper: harness.wrapper },
  );
  await screen.findByText("Machine screws");
  expect(screen.getByRole("link", { name: /Plumbing/i })).toHaveAttribute(
    "href",
    `/product-categories/${CAT_PLUMBING}`,
  );
  expect(screen.queryByText("Archived hardware")).toBeNull();
  await captureShot("03-category-parent-tiles-desktop");
  parentRender.unmount();

  //    b) Leaf category shows its tables with chips (>=8 rows, 2..12 values), hides Size when Pipe size repeats it,
  //       marks group members + end boundary, and skips catalogHome completely when subtree count matches direct count.
  harness.queryClient.removeQueries({
    queryKey: productOperations.catalogHome.queryKey(),
  });
  const homeCallsBeforeLeaf = catalogHomeCalls;
  const leafRender = render(
    <div
      data-theme="light"
      className="min-h-screen w-full max-w-full bg-canvas p-4 text-foreground"
    >
      <div className="mx-auto max-w-6xl">
        <ProductCategoryCatalogSlot
          record={makeCategoryRecord(
            CAT_FITTINGS,
            "Copper fittings",
            false,
            10,
          )}
        />
      </div>
    </div>,
    { wrapper: harness.wrapper },
  );
  const fittingsSection = await screen.findByRole("region", {
    name: /Copper press fittings/i,
  });
  const nipplesSection = screen.getByRole("region", {
    name: /Galvanized pipe nipples/i,
  });
  // Pipe size repeats Size on every row -> generic Size column is hidden on fittings table.
  expect(
    within(fittingsSection).queryByRole("button", { name: "Size" }),
  ).toBeNull();
  expect(
    within(fittingsSection).getByRole("button", { name: "Pipe size" }),
  ).toBeVisible();
  // Fittings has 8 rows -> filter chips appear; Nipples has 2 rows (< 8) -> no filter chips.
  expect(
    within(fittingsSection).getByRole("button", { name: "90° elbow" }),
  ).toBeVisible();
  expect(
    within(nipplesSection).queryByRole("button", { name: "2 in." }),
  ).toBeNull();
  // Group band renders for the 2-row elbow group and marks only the 2 elbow rows as members.
  expect(
    within(fittingsSection).getByText("Copper 90-Degree Press Elbow"),
  ).toBeVisible();
  expect(
    fittingsSection.querySelectorAll('[data-catalog-group-member="true"]'),
  ).toHaveLength(2);
  expect(
    fittingsSection.querySelectorAll('[data-catalog-group-end="true"]'),
  ).toHaveLength(1);
  // Pure leaf category did not trigger catalogHome.
  expect(catalogHomeCalls).toBe(homeCallsBeforeLeaf);
  await captureShot("04-category-tables-desktop");
  leafRender.unmount();

  //    c) Mixed category shows its tables immediately without waiting for catalogHome,
  //       then renders non-empty subcategories underneath under "Subcategories".
  holdNextCatalogHome = true;
  const mixedRender = render(
    <div
      data-theme="light"
      className="min-h-screen w-full max-w-full bg-canvas p-4 text-foreground"
    >
      <div className="mx-auto max-w-6xl">
        <ProductCategoryCatalogSlot
          record={makeCategoryRecord(CAT_MIXED, "Shop supplies", false, 6)}
        />
      </div>
    </div>,
    { wrapper: harness.wrapper },
  );
  await screen.findByRole("region", { name: /Galvanized pipe nipples/i });
  expect(screen.queryByRole("heading", { name: "Subcategories" })).toBeNull();
  releaseMixedHome?.();
  const subSection = await screen.findByRole("region", {
    name: "Subcategories",
  });
  expect(
    within(subSection).getByRole("link", { name: /Anchors/i }),
  ).toBeVisible();
  await captureShot("08-category-mixed-desktop");
  mixedRender.unmount();

  //    d) Category whose only section is "Other" omits the "Other" heading and shows a plain table.
  const otherRender = render(
    <div
      data-theme="light"
      className="min-h-screen w-full max-w-full bg-canvas p-4 text-foreground"
    >
      <div className="mx-auto max-w-6xl">
        <ProductCategoryCatalogSlot
          record={makeCategoryRecord(
            CAT_PLAIN_OTHER,
            "Unorganized hardware",
            false,
            2,
          )}
        />
      </div>
    </div>,
    { wrapper: harness.wrapper },
  );
  await screen.findByRole("table", { name: "Catalog" });
  expect(screen.queryByRole("heading", { name: "Other" })).toBeNull();
  await captureShot("09-category-unlaid-out-other-desktop");
  otherRender.unmount();

  //    e) Products header visible segmented switch: renders List / Catalog in the header,
  //       leaves Catalog out of the Display menu's Layout choices, and fits on one row at 390px.
  const headerRender = render(<ProductsHeaderHarness initialView="catalog" />, {
    wrapper: harness.wrapper,
  });
  const viewSwitch = await screen.findByRole("group", {
    name: "Products view",
  });
  await screen.findByRole("region", { name: /Workshop/i });
  expect(
    within(viewSwitch).getByRole("button", { name: "List" }),
  ).toBeVisible();
  expect(
    within(viewSwitch).getByRole("button", { name: "Catalog" }),
  ).toBeVisible();
  await captureShot("10-products-header-switch-desktop");

  await page.viewport(390, 844);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
  const titleRect = screen
    .getByRole("heading", { name: "Products" })
    .getBoundingClientRect();
  const switchRect = viewSwitch.getBoundingClientRect();
  const addRect = screen
    .getByRole("button", { name: "Add Product" })
    .getBoundingClientRect();
  expect(Math.abs(titleRect.top - switchRect.top)).toBeLessThan(24);
  expect(Math.abs(addRect.top - switchRect.top)).toBeLessThan(24);
  await captureShot("11-products-header-switch-phone");
  headerRender.unmount();

  const displayProbeRender = render(
    <ProductsHeaderHarness initialView="catalog" showDisplayProbe />,
    { wrapper: harness.wrapper },
  );
  await userEvent.click(
    within(screen.getByTestId("product-display-sections")).getByRole("button", {
      name: /^Products view:/u,
    }),
  );
  await screen.findByRole("menuitem", { name: "Contact sheet view" });
  expect(screen.queryByRole("menuitem", { name: "Catalog view" })).toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(
    within(screen.getByTestId("vendor-display-sections")).getByText("Layout"),
  ).toBeVisible();
  displayProbeRender.unmount();
  await page.viewport(1280, 900);

  // 3) Products list Catalog view (/products?view=catalog):
  //    Starts on tiles with an active search + brand filter -> shows one-line notice -> click tile sets category ->
  //    stays in Catalog -> clear other filters -> click name vs click row!
  const listRender = render(
    <ProductsCatalogSlotHarness
      initialSearch={{
        view: "catalog",
        searchQuery: "brass",
        brandId: VEN_ALDER,
      }}
    />,
    { wrapper: harness.wrapper },
  );
  await screen.findByText(/Catalog shows whole categories/i);
  await userEvent.click(
    screen.getByRole("button", { name: /Copper fittings/i }),
  );
  const catalogFittings = await screen.findByRole("region", {
    name: /Copper press fittings/i,
  });
  expect(screen.getByText(/Catalog shows the whole category/i)).toBeVisible();
  await captureShot("05-products-catalog-other-filters-desktop");

  await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  await waitFor(() =>
    expect(screen.queryByText(/Catalog shows the whole category/i)).toBeNull(),
  );

  // Clicking the product name link has the Product href and does NOT open the side detail panel.
  const productLink = within(catalogFittings).getByRole("link", {
    name: "1/2 in. Copper 90-Degree Press Elbow",
  });
  expect(productLink).toHaveAttribute("href", `/products/${PRD_ELBOW_HALF}`);
  productLink.addEventListener("click", (event) => event.preventDefault(), {
    once: true,
  });
  await userEvent.click(productLink);
  expect(document.querySelector("[data-floating-inspector]")).toBeNull();

  // Clicking elsewhere on the row opens the side detail panel.
  const fittingsTable = within(catalogFittings).getByRole("table");
  await userEvent.click(within(fittingsTable).getAllByText("Ball valve")[0]!);
  await waitFor(
    () => {
      expect(document.querySelector("[data-floating-inspector]")).toBeVisible();
      expect(screen.queryByText("Loading inspector…")).toBeNull();
      expect(screen.queryByText("Loading record…")).toBeNull();
    },
    { timeout: 10_000 },
  );
  await captureShot("06-products-catalog-inspector-desktop");

  // Close panel and check phone viewport: zero page overflow while table scrolls horizontally.
  await userEvent.keyboard("{Escape}");
  await page.viewport(390, 844);
  await waitFor(() =>
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    ),
  );
  const scrollContainer = catalogFittings.querySelector<HTMLElement>(
    '[data-slot="table-container"]',
  );
  if (!scrollContainer) throw new Error("Missing table scroll container");
  expect(scrollContainer.scrollWidth).toBeGreaterThan(
    scrollContainer.clientWidth,
  );
  await captureShot("07-products-catalog-tables-phone");
  listRender.unmount();
});
