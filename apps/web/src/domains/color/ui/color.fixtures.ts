import type {
  ColorRecord,
  ColorSource,
  ColorTreeOut,
  ProductColorFact,
} from "@cubby/schemas/color";
import {
  productColorFamily,
  type ProductColorFamily,
  standardProductSwatch,
} from "@cubby/schemas/product-color";
import { testShortcode } from "@cubby/schemas/testing";

const svg = (width: number, height: number, body: string) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`,
  )}`;

const squareLogo = svg(
  64,
  64,
  '<rect width="64" height="64" rx="12" fill="#14532d"/><circle cx="32" cy="32" r="16" fill="#fff"/>',
);
const wordmark = svg(
  320,
  48,
  '<text x="0" y="38" font-family="serif" font-size="42" letter-spacing="8" fill="#111">HOLLOW ELM</text>',
);
export const shirtPhoto = (hex: string) =>
  svg(
    96,
    96,
    `<rect width="96" height="96" fill="#fff"/><path d="M34 16 12 28l8 18 10-4v38h36V42l10 4 8-18-22-12c-4 8-24 8-28 0Z" fill="${hex}" stroke="#0003"/>`,
  );

const brand = (code: string, name: string, logo: string | null) => ({
  id: testShortcode("vendor", code),
  name,
  displayImage: logo ? { url: logo } : null,
});
export const BRANDS = {
  bramble: brand("VEN-BRAM", "Bramble & Co", squareLogo),
  elm: brand("VEN-HELM", "Hollow Elm", wordmark),
  tidewater: brand("VEN-TIDE", "Tidewater Supply", null),
  long: brand("VEN-LONG", "Northern Lantern Paint Company", null),
};
type Brand = (typeof BRANDS)[keyof typeof BRANDS];

const code = (index: number) =>
  `CLR-${index.toString(36).toUpperCase().padStart(4, "0")}`;
let serial = 0;

export function colorRecordFixture(
  name: string,
  family: ProductColorFamily,
  hexes: string[],
  source: ColorSource,
  owner: Brand | null = null,
  secondaryFamily: ProductColorFamily | null = null,
): ColorRecord {
  serial += 1;
  return {
    id: code(serial),
    name,
    brand: owner && { id: owner.id, name: owner.name },
    family,
    secondaryFamily,
    hexes,
    source,
    updatedAt: "2026-05-01T00:00:00.000Z",
  };
}

const fact = (
  name: string,
  families: ProductColorFamily[],
  hexes: string[],
  from: ProductColorFact["from"],
): ProductColorFact => ({
  name,
  families,
  hexes,
  from,
  pattern:
    hexes.length > 1 ? "split" : hexes.length === 1 ? "solid" : "unknown",
});

type TreeColor = ColorTreeOut["colors"][number];
function treeColor(
  name: string,
  owner: Brand | null,
  record: ColorRecord | null,
  word: ColorTreeOut["words"][number] | null,
  shade: ProductColorFact,
  productCount: number,
  owns: Record<number, string> = {},
): TreeColor {
  serial += 1;
  const key = `${owner?.id ?? ""}:${name}:${serial}`;
  return {
    record,
    key,
    name,
    brand: owner,
    wordId: word?.id ?? null,
    shade,
    productCount,
    ownCount: Object.keys(owns).length,
    products: Array.from({ length: Math.min(productCount, 6) }, (_, index) => {
      const own = owns[index];
      return {
        id: testShortcode("product", `${key}-${index}`),
        name: ["Wool cardigan", "Crew tee", "Canvas tote", "Rib tank"][
          index % 4
        ]!,
        photoUrl:
          index === 2 ? null : shirtPhoto(own ?? shade.hexes[0] ?? "#ddd"),
        own: own !== undefined,
        color: own ? fact(name, shade.families, [own], "product") : shade,
      };
    }),
  };
}

function word(
  name: string,
  family: ProductColorFamily,
  hex: string,
): ColorTreeOut["words"][number] {
  return {
    ...colorRecordFixture(name, family, [hex], "ai"),
    shade: fact(name, [family], [hex], "word"),
  };
}

const burgundy = word("burgundy", "Red", "#6D2233");
const cherry = word("cherry", "Red", "#A51C30");
const alabaster = word("alabaster", "White", "#EDEAE0");

const exact = (
  name: string,
  owner: Brand,
  family: ProductColorFamily,
  hex: string,
  source: ColorSource,
  under: ColorTreeOut["words"][number] | null,
  count: number,
  owns?: Record<number, string>,
) =>
  treeColor(
    name,
    owner,
    colorRecordFixture(name, family, [hex], source, owner),
    under,
    fact(name, [family], [hex], "brand"),
    count,
    owns,
  );

const colors: TreeColor[] = [
  exact("burgundy", BRANDS.bramble, "Red", "#82263A", "photo", burgundy, 9, {
    1: "#A2505F",
  }),
  treeColor("Burgundy", BRANDS.elm, null, burgundy, burgundy.shade, 1),
  treeColor("burgundy", null, burgundy, burgundy, burgundy.shade, 2),
  exact("Cherry", BRANDS.tidewater, "Red", "#B3122B", "member", cherry, 3),
  exact("Ember", BRANDS.elm, "Red", "#C8402F", "photo", null, 2),
  exact(
    "Lantern Festival Vermilion No. 214",
    BRANDS.long,
    "Red",
    "#D2452D",
    "manufacturer",
    null,
    1,
  ),
  exact("Harbor", BRANDS.tidewater, "Blue", "#58A9C2", "photo", null, 4),
  exact(
    "Alabaster",
    BRANDS.long,
    "White",
    "#EDEAE0",
    "manufacturer",
    alabaster,
    2,
  ),
  treeColor(
    "Black / Gold",
    BRANDS.tidewater,
    null,
    null,
    fact("Black / Gold", ["Black", "Gold"], ["#242428", "#B69542"], "family"),
    1,
  ),
  treeColor(
    "Driftwood",
    BRANDS.elm,
    null,
    null,
    fact("Driftwood", [], [], null),
    3,
  ),
];

export const PALETTE = productColorFamily.options.map((family) => ({
  family,
  hex: standardProductSwatch(family),
}));

const withCounts = (tree: Omit<ColorTreeOut, "families">): ColorTreeOut => ({
  ...tree,
  families: PALETTE.map((entry) => ({
    ...entry,
    count: tree.colors
      .filter(({ shade }) => shade.families[0] === entry.family)
      .reduce((sum, { productCount }) => sum + productCount, 0),
  })),
});

export const COLOR_TREE = withCounts({
  words: [burgundy, cherry, alabaster],
  colors,
});

/** A household-sized chart: `size` names over every family. */
export function largeColorTree(size: number): ColorTreeOut {
  const words = productColorFamily.options.map((family) =>
    word(family.toLowerCase(), family, standardProductSwatch(family)),
  );
  const owners = Object.values(BRANDS);
  return withCounts({
    words,
    colors: Array.from({ length: size }, (_, index) => {
      const under = words[index % words.length]!;
      const owner = owners[index % owners.length]!;
      return exact(
        index % 3 ? under.name : `Shade ${index}`,
        owner,
        under.family,
        under.shade.hexes[0]!,
        "photo",
        index % 3 ? under : null,
        1 + (index % 7),
      );
    }),
  });
}
