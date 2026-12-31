import type { ProductColorFact } from "@cubby/schemas/color";
import {
  standardProductSwatch,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { finalizeCatalogTableSection } from "~/domains/product/server/repo/catalog-table-finalize";
import { installFeatures } from "~/domains/registry";

import { CatalogTables } from "./catalog-tables";

installFeatures();

const SHOT_DIR = import.meta.env.VITE_CATALOG_SHOT_DIR as string | undefined;

const named = (
  name: string,
  families: ProductColorFamily[],
  hexes: string[],
  pattern: ProductColorFact["pattern"],
  from: ProductColorFact["from"] = null,
): ProductColorFact => ({ name, families, hexes, pattern, from });
const word = (name: string, family: ProductColorFamily, hex: string) =>
  named(name, [family], [hex], "solid", "word");
const plain = (name: string, ...families: ProductColorFamily[]) =>
  named(
    name,
    families,
    families.map(standardProductSwatch),
    families.length === 1 ? "solid" : "split",
    "family",
  );
/** What the server answers for each color name below. */
const colors = new Map(
  [
    word("Slate", "Gray", "#8A9299"),
    word("Harbor Blue", "Blue", "#1F7AB8"),
    word("Brick", "Red", "#C8453B"),
    word("Bone", "White", "#D2CCBC"),
    plain("Black", "Black"),
    plain("White", "White"),
    plain("Black / Gold", "Black", "Gold"),
    named("Playa", [], [], "unknown"),
    named(
      "Red, Yellow, Green, Blue",
      ["Red", "Yellow", "Green", "Blue"],
      [],
      "many",
    ),
  ].map((color) => [color.name, color]),
);

const filaments: readonly [
  name: string,
  color: string | null,
  finish: string | null,
  material: string,
  group?: string,
][] = [
  ["PLA Matte, Slate", "Slate", "Matte", "PLA", "PLA Matte"],
  ["PLA Matte, Harbor Blue", "Harbor Blue", "Matte", "PLA", "PLA Matte"],
  ["PLA Matte, Brick", "Brick", "Matte", "PLA", "PLA Matte"],
  ["PLA Matte, Bone", "Bone", "Matte", "PLA", "PLA Matte"],
  ["PLA-CF, Black", "Black", null, "PLA-CF"],
  ["Two-color PLA, Black / Gold", "Black / Gold", "Metallic", "PLA"],
  ["PETG, White", "White", null, "PETG"],
  ["PETG, Playa", "Playa", null, "PETG"],
  ["Rainbow PLA", "Red, Yellow, Green, Blue", null, "PLA"],
  ["Support filament", null, null, "PVA"],
];

const table = finalizeCatalogTableSection({
  id: "t-0-filament",
  title: "Filament",
  specColumns: [
    { key: "material", label: "Material", kind: "text", align: "start" },
    { key: "color", label: "Color", kind: "text", align: "start" },
  ],
  rows: filaments.map(([name, color, finish, material, group]) => ({
    id: testShortcode("product", name),
    name,
    brand: "Alder Print",
    color: colors.get(color) ?? null,
    finish,
    size: null,
    sizeSortValue: null,
    lastPrice: 20,
    lastPriceDate: "2026-05-01",
    onHandUnits: 1,
    onHandUnitsLabel: "1",
    photoUrl: null,
    specs: {
      material: { text: material, sortValue: null },
      color: { text: color, sortValue: null },
    },
    group: group ? { id: `group-${group}`, title: group } : null,
  })),
});

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
});

async function open(width: number, theme = "light") {
  await page.viewport(width, 900);
  document.documentElement.setAttribute("data-theme", theme);
  harness = createEditorBrowserTestHarness();
  render(
    <div className="min-h-screen w-full max-w-full bg-canvas p-4 text-foreground">
      <CatalogTables tables={[table]} />
    </div>,
    { wrapper: harness.wrapper },
  );
  return screen.findByRole("region", { name: /Filament/u });
}

const capture = async (name: string) => {
  if (SHOT_DIR) await page.screenshot({ path: `${SHOT_DIR}/${name}.png` });
};

it.each([
  ["light", 1280],
  ["dark", 1280],
  ["light", 390],
  ["dark", 390],
] as const)("fits the color table in %s at %i", async (theme, width) => {
  await open(width, theme);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
  await capture(`color-${theme}-${width}`);
});

it.each([1280, 390])(
  "filters by family and groups by color at %i",
  async (width) => {
    const region = await open(width);
    const chip = within(region).getByRole("button", { name: "Black" });
    await userEvent.click(chip);
    expect(within(region).getByText("2 of 10 matching")).toBeVisible();
    // A two-color product matches both of its families.
    expect(
      within(region).getByText("Two-color PLA, Black / Gold"),
    ).toBeVisible();
    await userEvent.click(chip);

    const group = within(region).getByRole("button", {
      name: "Group by color",
    });
    await userEvent.click(group);
    expect(group).toHaveAttribute("aria-pressed", "true");
    expect(within(region).queryByText("PLA Matte")).toBeNull();
    expect(within(region).getByText("Other")).toBeVisible();
    await capture(`color-grouped-light-${width}`);

    if (width === 390)
      await userEvent.click(
        within(region).getByRole("button", { name: "Show as table" }),
      );
    const table = within(region).getByRole("table");
    expect(
      within(table).getAllByRole("columnheader", { name: "Color" }),
    ).toHaveLength(1);
    expect(
      within(table).getByRole("columnheader", { name: "Finish" }),
    ).toBeInTheDocument();
    await userEvent.click(group);
    expect(within(region).getByText("PLA Matte")).toBeInTheDocument();
  },
);
