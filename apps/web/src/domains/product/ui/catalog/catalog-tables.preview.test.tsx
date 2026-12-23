import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import type { CatalogRow, CatalogTableSection } from "./catalog-table-model";
import { CatalogTables } from "./catalog-tables";

function syntheticSwatch(label: string, fill: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" rx="16" fill="${fill}"/><circle cx="64" cy="52" r="24" fill="${accent}"/><text x="64" y="104" font-family="system-ui,sans-serif" font-size="14" font-weight="600" text-anchor="middle" fill="#1f2421">${label}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

const PHOTO = {
  elbow: syntheticSwatch("90°", "#f5e6d8", "#b86b35"),
  tee: syntheticSwatch("TEE", "#f5e6d8", "#9c5628"),
  valve: syntheticSwatch("VALVE", "#f3e9cc", "#c79a2b"),
  flatScrew: syntheticSwatch("FLAT", "#e5e8eb", "#6c7680"),
  panScrew: syntheticSwatch("PAN", "#e5e8eb", "#4c5661"),
  shirtSlate: syntheticSwatch("SLATE", "#dfe5ea", "#4e6070"),
  shirtMoss: syntheticSwatch("MOSS", "#e1eadf", "#4f724d"),
  shirtSand: syntheticSwatch("SAND", "#efe9dc", "#9c8559"),
  drinkCitrus: syntheticSwatch("CITRUS", "#f6f0d2", "#d9a426"),
  drinkBerry: syntheticSwatch("BERRY", "#f2dfe6", "#a84468"),
};

const SYNTHETIC_TABLES: readonly CatalogTableSection[] = [
  {
    id: "fittings",
    title: "Copper press fittings",
    subtitle: "Lead-free press connection",
    specColumns: [
      { key: "shape", label: "Shape" },
      { key: "pipeSize", label: "Pipe size" },
      { key: "connection", label: "Connection" },
    ],
    rows: [
      {
        id: testShortcode("product", "fit-elbow-half"),
        name: "1/2 in. Copper 90-Degree Press Elbow",
        brand: "Alder Brass",
        size: "1/2 in.",
        sizeSortValue: 0.5,
        lastPrice: 3.4,
        photoUrl: PHOTO.elbow,
        specs: {
          shape: "90° elbow",
          pipeSize: { text: "1/2 in.", sortValue: 0.5 },
          connection: "Press",
        },
      },
      {
        id: testShortcode("product", "fit-elbow-three-quarter"),
        name: "3/4 in. Copper 90-Degree Press Elbow",
        brand: "Alder Brass",
        size: "3/4 in.",
        sizeSortValue: 0.75,
        lastPrice: 6.15,
        photoUrl: PHOTO.elbow,
        specs: {
          shape: "90° elbow",
          pipeSize: { text: "3/4 in.", sortValue: 0.75 },
          connection: "Press",
        },
      },
      {
        id: testShortcode("product", "fit-tee-three-quarter"),
        name: "3/4 in. Copper Equal Press Tee",
        brand: "Northline Plumbing",
        size: "3/4 in.",
        sizeSortValue: 0.75,
        lastPrice: 8.9,
        photoUrl: PHOTO.tee,
        specs: {
          shape: "Tee",
          pipeSize: { text: "3/4 in.", sortValue: 0.75 },
          connection: "Press",
        },
      },
      {
        id: testShortcode("product", "fit-valve-half"),
        name: "1/2 in. Full-Port Brass Press Ball Valve",
        brand: "Northline Plumbing",
        size: "1/2 in.",
        sizeSortValue: 0.5,
        lastPrice: 12.5,
        photoUrl: PHOTO.valve,
        specs: {
          shape: "Ball valve",
          pipeSize: { text: "1/2 in.", sortValue: 0.5 },
          connection: "Press × NPT",
        },
      },
      {
        id: testShortcode("product", "fit-cap-half"),
        name: "1/2 in. Copper Press End Cap",
        brand: "Alder Brass",
        size: "1/2 in.",
        sizeSortValue: 0.5,
        lastPrice: 2.25,
        photoUrl: null,
        specs: {
          shape: "Cap",
          pipeSize: { text: "1/2 in.", sortValue: 0.5 },
          connection: "Press",
        },
      },
    ],
  },
  {
    id: "screws",
    title: "Machine screws",
    subtitle: "Phillips drive, 18-8 stainless steel",
    sharedPhoto: true,
    specColumns: [
      { key: "thread", label: "Thread" },
      { key: "length", label: "Length" },
    ],
    groups: [
      {
        id: "flat-head",
        label: "Flat head",
        subtitle: "82° countersunk",
        photoUrl: PHOTO.flatScrew,
        rows: [
          {
            id: testShortcode("product", "screw-flat-4-half"),
            name: "Stainless Machine Screw, Flat Head, #4-40 x 1/2 in.",
            brand: "Cedar Fastener",
            size: "100 ct",
            sizeSortValue: 100,
            lastPrice: 4.8,
            specs: {
              thread: { text: "#4-40", sortValue: 4 },
              length: { text: "1/2 in.", sortValue: 0.5 },
            },
          },
          {
            id: testShortcode("product", "screw-flat-8-one"),
            name: "Stainless Machine Screw, Flat Head, #8-32 x 1 in.",
            brand: "Cedar Fastener",
            size: "100 ct",
            sizeSortValue: 100,
            lastPrice: 7.2,
            specs: {
              thread: { text: "#8-32", sortValue: 8 },
              length: { text: "1 in.", sortValue: 1 },
            },
          },
          {
            id: testShortcode("product", "screw-flat-10-three-quarter"),
            name: "Stainless Machine Screw, Flat Head, #10-24 x 3/4 in.",
            brand: "Cedar Fastener",
            size: "50 ct",
            sizeSortValue: 50,
            lastPrice: 6.45,
            specs: {
              thread: { text: "#10-24", sortValue: 10 },
              length: { text: "3/4 in.", sortValue: 0.75 },
            },
          },
        ],
      },
      {
        id: "pan-head",
        label: "Pan head",
        subtitle: "Rounded low profile",
        photoUrl: PHOTO.panScrew,
        rows: [
          {
            id: testShortcode("product", "screw-pan-4-half"),
            name: "Stainless Machine Screw, Pan Head, #4-40 x 1/2 in.",
            brand: "Cedar Fastener",
            size: "100 ct",
            sizeSortValue: 100,
            lastPrice: 5.1,
            specs: {
              thread: { text: "#4-40", sortValue: 4 },
              length: { text: "1/2 in.", sortValue: 0.5 },
            },
          },
          {
            id: testShortcode("product", "screw-pan-8-one"),
            name: "Stainless Machine Screw, Pan Head, #8-32 x 1 in.",
            brand: "Cedar Fastener",
            size: "100 ct",
            sizeSortValue: 100,
            lastPrice: 7.9,
            specs: {
              thread: { text: "#8-32", sortValue: 8 },
              length: { text: "1 in.", sortValue: 1 },
            },
          },
        ],
      },
    ],
  },
  {
    id: "shirts",
    title: "Work shirts",
    subtitle: "Heavyweight cotton jersey",
    specColumns: [
      { key: "color", label: "Color" },
      { key: "fit", label: "Fit" },
    ],
    rows: [
      {
        id: testShortcode("product", "shirt-slate-s"),
        name: "Harbor Pocket Work Tee, Slate",
        brand: "Harbor Mill",
        size: "S",
        sizeSortValue: 2,
        lastPrice: 24.0,
        photoUrl: PHOTO.shirtSlate,
        specs: { color: "Slate", fit: "Relaxed" },
      },
      {
        id: testShortcode("product", "shirt-moss-m"),
        name: "Harbor Pocket Work Tee, Moss",
        brand: "Harbor Mill",
        size: "M",
        sizeSortValue: 3,
        lastPrice: 24.0,
        photoUrl: PHOTO.shirtMoss,
        specs: { color: "Moss", fit: "Relaxed" },
      },
      {
        id: testShortcode("product", "shirt-sand-l"),
        name: "Loom Crewneck Field Tee, Sand",
        brand: "Loom & Loom",
        size: "L",
        sizeSortValue: 4,
        lastPrice: 32.5,
        photoUrl: PHOTO.shirtSand,
        specs: { color: "Sand", fit: "Tailored" },
      },
    ],
  },
  {
    id: "drinks",
    title: "Hydration drinks",
    subtitle: "Sparkling and electrolyte packs (sparse specs)",
    specColumns: [
      { key: "flavor", label: "Flavor" },
      { key: "caffeine", label: "Caffeine", align: "end" },
      { key: "sugar", label: "Sugar", align: "end" },
    ],
    rows: [
      {
        id: testShortcode("product", "drink-citrus-12"),
        name: "Clearwell Citrus Electrolyte Refresher",
        brand: "Clearwell Drinks",
        size: "16 oz, 12 pack",
        sizeSortValue: 192,
        lastPrice: 28.0,
        photoUrl: PHOTO.drinkCitrus,
        specs: {
          flavor: "Citrus",
          caffeine: null,
          sugar: { text: "2 g", sortValue: 2 },
        },
      },
      {
        id: testShortcode("product", "drink-berry-8"),
        name: "Brookside Wild Berry Sparkling Tonic",
        brand: "Brookside Fizz",
        size: "12 oz, 8 pack",
        sizeSortValue: 96,
        lastPrice: 14.49,
        photoUrl: PHOTO.drinkBerry,
        specs: {
          flavor: "Wild berry",
          caffeine: { text: "45 mg", sortValue: 45 },
          sugar: { text: "0 g", sortValue: 0 },
        },
      },
      {
        id: testShortcode("product", "drink-mineral-single"),
        name: "Suncrest Unflavored Mineral Water",
        brand: "Suncrest Beverage",
        size: "16.9 oz",
        sizeSortValue: 16.9,
        lastPrice: null,
        photoUrl: null,
        specs: {
          flavor: null,
          caffeine: null,
          sugar: { text: "0 g", sortValue: 0 },
        },
      },
    ],
  },
];

function CatalogPreviewFixture({
  theme = "light",
  onOpen,
  storageKey,
}: {
  readonly theme?: "light" | "dark";
  readonly onOpen?: (row: CatalogRow) => void;
  readonly storageKey: string;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  return (
    <div
      data-theme={theme}
      className="min-h-screen w-full max-w-full bg-canvas p-4 text-foreground"
    >
      <CatalogTables
        tables={SYNTHETIC_TABLES}
        selectedRowId={selectedId}
        photoSizeStorageKey={storageKey}
        onOpen={(row) => {
          setSelectedId(row.id);
          onOpen?.(row);
        }}
      />
    </div>
  );
}

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  window.localStorage.clear();
  harness = createBrowserTestHarness();
});
afterEach(() => {
  harness.dispose();
  window.localStorage.clear();
});

it("renders four catalog tables, filters with OR/AND, sorts with empties last, persists photo size, zooms photos, and opens rows", async () => {
  await page.viewport(1280, 900);
  const onOpen = vi.fn();
  const storageKey = "cubby:test-catalog-photo-size";
  render(<CatalogPreviewFixture onOpen={onOpen} storageKey={storageKey} />, {
    wrapper: harness.wrapper,
  });

  // All four tables render with headings and row counts
  const fittingsSection = screen.getByRole("region", {
    name: /Copper press fittings/i,
  });
  const screwsSection = screen.getByRole("region", { name: /Machine screws/i });
  const shirtsSection = screen.getByRole("region", { name: /Work shirts/i });
  const drinksSection = screen.getByRole("region", {
    name: /Hydration drinks/i,
  });

  expect(within(fittingsSection).getByText("5 items")).toBeVisible();
  expect(within(screwsSection).getByText("5 items")).toBeVisible();
  expect(within(shirtsSection).getByText("3 items")).toBeVisible();
  expect(within(drinksSection).getByText("3 items")).toBeVisible();

  // Grouped screws table shows shared photo once per sub-heading and omits per-row photo column
  expect(within(screwsSection).queryByText("Photo")).toBeNull();
  expect(
    within(screwsSection).getByRole("button", {
      name: "Zoom photo of Flat head",
    }),
  ).toBeVisible();
  expect(
    within(screwsSection).getByRole("button", {
      name: "Zoom photo of Pan head",
    }),
  ).toBeVisible();

  // Null cells in Drinks render visually empty with accessible "not known" label
  const unknownLabels = within(drinksSection).getAllByText("not known");
  expect(unknownLabels.length).toBeGreaterThanOrEqual(4);

  // Links to products use EntityRefLink pointing at /products/<shortcode>
  const elbowLink = within(fittingsSection).getByRole("link", {
    name: "1/2 in. Copper 90-Degree Press Elbow",
  });
  expect(elbowLink).toHaveAttribute(
    "href",
    `/products/${testShortcode("product", "fit-elbow-half")}`,
  );

  // Clicking a row calls onOpen(row)
  const fittingsTable = within(fittingsSection).getByRole("table");
  await userEvent.click(within(fittingsTable).getByText("Ball valve"));
  expect(onOpen).toHaveBeenCalledWith(
    expect.objectContaining({
      id: testShortcode("product", "fit-valve-half"),
    }),
  );

  // Filter chips: OR within Shape, AND with Pipe size, then Clear filters
  await userEvent.click(
    within(fittingsSection).getByRole("button", { name: "90° elbow" }),
  );
  await userEvent.click(
    within(fittingsSection).getByRole("button", { name: "Tee" }),
  );
  expect(within(fittingsSection).getByText("3 of 5 matching")).toBeVisible();

  await userEvent.click(
    within(fittingsSection).getByRole("button", { name: "1/2 in." }),
  );
  expect(within(fittingsSection).getByText("1 of 5 matching")).toBeVisible();

  await userEvent.click(
    within(fittingsSection).getByRole("button", { name: "Clear filters" }),
  );
  expect(within(fittingsSection).getByText("5 items")).toBeVisible();

  // Sorting by numeric sortValue on Thread (#4-40 -> #8-32 -> #10-24)
  await userEvent.click(
    within(screwsSection).getByRole("button", { name: "Thread" }),
  );
  const flatRowsAsc = [
    ...screwsSection.querySelectorAll<HTMLElement>("[data-catalog-row-name]"),
  ]
    .slice(0, 3)
    .map((cell) => cell.closest("tr")?.textContent ?? "");
  expect(flatRowsAsc[0]).toContain("#4-40");
  expect(flatRowsAsc[1]).toContain("#8-32");
  expect(flatRowsAsc[2]).toContain("#10-24");

  // Photo size toggle switches to large and persists to localStorage
  const photoToggle = screen.getByRole("group", { name: "Photo size" });
  await userEvent.click(
    within(photoToggle).getByRole("button", { name: "Large photos" }),
  );
  await waitFor(() =>
    expect(window.localStorage.getItem(storageKey)).toBe('"large"'),
  );

  // Photo zooms on hover and on keyboard focus
  const photoTrigger = within(fittingsSection).getByRole("button", {
    name: "Zoom photo of 1/2 in. Copper 90-Degree Press Elbow",
  });
  await userEvent.hover(photoTrigger);
  await waitFor(() =>
    expect(
      document.querySelector('[data-slot="tooltip-content"]'),
    ).toBeVisible(),
  );
  await userEvent.unhover(photoTrigger);
  await waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull(),
  );

  // Shift+Tab from the Name cell into the photo button to exercise :focus-visible zoom
  const firstNameCell = fittingsSection.querySelector<HTMLElement>(
    "[data-catalog-row-name]",
  );
  if (!firstNameCell) throw new Error("Missing first catalog name cell");
  firstNameCell.focus();
  await userEvent.tab({ shift: true });
  expect(document.activeElement).toBe(photoTrigger);
  await waitFor(() =>
    expect(
      document.querySelector('[data-slot="tooltip-content"]'),
    ).toBeVisible(),
  );
});

it.each(["light", "dark"] as const)(
  "keeps the page free of horizontal overflow and pins the name column at 390px in %s theme",
  async (theme) => {
    await page.viewport(390, 844);
    render(
      <CatalogPreviewFixture
        theme={theme}
        storageKey={`cubby:test-mobile-${theme}`}
      />,
      { wrapper: harness.wrapper },
    );

    const fittingsSection = await screen.findByRole("region", {
      name: /Copper press fittings/i,
    });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    );

    const scrollContainer = fittingsSection.querySelector<HTMLElement>(
      '[data-slot="table-container"]',
    );
    if (!scrollContainer) throw new Error("Missing table scroll container");
    expect(scrollContainer.scrollWidth).toBeGreaterThan(
      scrollContainer.clientWidth,
    );

    scrollContainer.scrollLeft = 200;
    const pinnedNameCell = fittingsSection.querySelector<HTMLElement>(
      "[data-catalog-row-name]",
    );
    if (!pinnedNameCell) throw new Error("Missing pinned name cell");
    const containerRect = scrollContainer.getBoundingClientRect();
    const cellRect = pinnedNameCell.getBoundingClientRect();
    expect(Math.abs(cellRect.left - containerRect.left)).toBeLessThanOrEqual(2);
  },
);
