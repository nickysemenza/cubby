import {
  garmentSearchTerms,
  garmentTermForms,
  garmentType,
} from "@cubby/schemas/garment";
import type {
  InventoryShelfInput,
  InventoryShelfItem,
  InventoryShelfOut,
} from "@cubby/schemas/inventory-shelf";
import {
  nearbyProductColors,
  productColorFamily,
  familySwatch,
} from "@cubby/schemas/product-color";
import {
  compareSizeLabels,
  decodeSizeFacetValue,
  encodeSizeFacetValue,
  SIZE_SCALE_CHIPS,
} from "@cubby/schemas/size";
import { parseShortcode } from "@cubby/schemas/values/shortcode";

import { sumStockQuantities } from "./stock-quantity";

const UNKNOWN = "@unknown";
const ALL = "@all";

type FacetItem = Pick<
  InventoryShelfItem,
  "maker" | "type" | "size" | "quantity" | "unit"
> & {
  color: Pick<InventoryShelfItem["color"], "families">;
  categoryPath: NonNullable<InventoryShelfItem["category"]>[];
  groups: InventoryShelfItem["care"]["groups"];
};
type Choice = InventoryShelfOut["facets"]["colors"][number];
type ChoiceValue = Pick<Choice, "value" | "label">;
type Tally = Pick<Choice, "count" | "quantity"> & { unit: string };

function tally(tally: Tally, unit: string, quantity: number) {
  if (tally.count === 0) tally.unit = unit;
  tally.count++;
  // The empty unit marks an aggregate with incomparable measurements.
  if (tally.unit !== unit) {
    tally.unit = "";
    tally.quantity = 0;
  } else {
    tally.quantity = sumStockQuantities(tally.quantity, quantity);
  }
}

const facetSpecs = [
  { field: "maker", key: "makers", label: "makers", unknown: "Unknown maker" },
  { field: "color", key: "colors", label: "colors", unknown: "Unknown color" },
  { field: "type", key: "types", label: "types", unknown: "Unknown type" },
  { field: "size", key: "sizes", label: "sizes", unknown: "No size" },
  { field: "tag", key: "tags", label: "tags", unknown: null },
  { field: "category", key: "categories", label: "categories", unknown: null },
] as const;

export function selectInventoryShelfRows<Row extends FacetItem>(
  rows: readonly Row[],
  input: InventoryShelfInput,
  selectedLabels: { maker?: string; category?: string },
  shownFacets: readonly string[],
): Pick<InventoryShelfOut, "count" | "quantity" | "facets" | "choices"> & {
  rows: Row[];
} {
  const facets = facetSpecs.map((spec) => ({
    ...spec,
    selected: input[spec.field],
    shown: shownFacets.includes(spec.field),
    options: new Map<string, ChoiceValue & Tally>(),
    all: { unit: "", count: 0, quantity: 0 },
  }));
  const matching: Row[] = [];
  const total = { unit: "", count: 0, quantity: 0 };
  let selectedSizeDisplay: string | undefined;
  const colorChoices = productColorFamily.options.map((value) => ({
    value,
    matches: new Set([
      value,
      ...(input.includeNearbyColors ? nearbyProductColors(value) : []),
    ]),
  }));

  for (const row of rows) {
    const colors = colorChoices
      .filter(({ matches }) =>
        row.color.families.some((family) => matches.has(family)),
      )
      .map(({ value }) => ({ value, label: value }));
    const tags = new Map<string, number>();
    for (const group of row.groups) {
      for (const tag of new Set(group.tags))
        tags.set(tag, sumStockQuantities(tags.get(tag) ?? 0, group.quantity));
    }
    const cleanSize = row.size?.trim().replace(/\s+/gu, " ") ?? "";
    const encodedSize = encodeSizeFacetValue(cleanSize);
    if (encodedSize && input.size === encodedSize && !selectedSizeDisplay) {
      selectedSizeDisplay = cleanSize;
    }
    const options: Record<(typeof facetSpecs)[number]["field"], ChoiceValue[]> =
      {
        maker: row.maker
          ? [{ value: row.maker.id, label: row.maker.name }]
          : [{ value: UNKNOWN, label: "Unknown maker" }],
        type: row.type
          ? [{ value: row.type, label: row.type }]
          : [{ value: UNKNOWN, label: "Unknown type" }],
        size: encodedSize
          ? [{ value: encodedSize, label: cleanSize }]
          : [{ value: UNKNOWN, label: "No size" }],
        color: colors.length
          ? colors
          : [{ value: UNKNOWN, label: "Unknown color" }],
        tag: [...tags.keys()].map((tag) => ({ value: tag, label: tag })),
        category: row.categoryPath.map(({ id, name }) => ({
          value: id,
          label: name,
        })),
      };
    const misses = facets.filter(
      ({ field, selected }) =>
        selected !== undefined &&
        !options[field].some(({ value }) => value === selected),
    );
    const quantity =
      input.tag === undefined ? row.quantity : (tags.get(input.tag) ?? 0);
    if (misses.length === 0) {
      matching.push(row);
      tally(total, row.unit, quantity);
    }
    for (const facet of facets) {
      if (!facet.shown || misses.some(({ field }) => field !== facet.field))
        continue;
      const allQuantity = facet.field === "tag" ? row.quantity : quantity;
      tally(facet.all, row.unit, allQuantity);
      for (const option of options[facet.field]) {
        const choice = facet.options.get(option.value) ?? {
          ...option,
          count: 0,
          quantity: 0,
          unit: "",
        };
        tally(
          choice,
          row.unit,
          facet.field === "tag" ? (tags.get(option.value) ?? 0) : quantity,
        );
        facet.options.set(option.value, choice);
      }
    }
  }

  const choices = facets.map(
    ({ key, field, shown, selected, unknown, options, all, label }) => {
      if (!shown) return [key, []] as const;
      const selectedLabel =
        selected === UNKNOWN
          ? unknown
          : field === "maker" || field === "category"
            ? selectedLabels[field]
            : field === "size" && selected !== undefined
              ? (selectedSizeDisplay ??
                decodeSizeFacetValue(selected) ??
                selected)
              : selected;
      if (selected !== undefined && !options.has(selected)) {
        options.set(selected, {
          value: selected,
          label:
            selectedLabel ?? (field === "maker" ? "Selected maker" : selected),
          count: 0,
          quantity: 0,
          unit: "",
        });
      }
      return [
        key,
        [
          {
            value: ALL,
            label: `All ${label}`,
            count: all.count,
            quantity: all.quantity,
            hex: null,
          },
          ...[...options.values()]
            .sort((a, b) => {
              if (field === "size") {
                if (a.value === UNKNOWN && b.value !== UNKNOWN) return 1;
                if (b.value === UNKNOWN && a.value !== UNKNOWN) return -1;
                return compareSizeLabels(a.label, b.label);
              }
              return a.label.localeCompare(b.label);
            })
            .map(({ unit: _unit, ...choice }) => ({
              ...choice,
              hex: field === "color" ? familySwatch(choice.value) : null,
            })),
        ],
      ] as const;
    },
  );
  const byKey = Object.fromEntries(choices) as Record<
    (typeof facetSpecs)[number]["key"],
    Choice[]
  >;
  return {
    rows: matching,
    count: total.count,
    quantity: total.quantity,
    facets: {
      makers: byKey.makers,
      colors: byKey.colors,
      types: byKey.types,
      sizes: byKey.sizes,
      tags: byKey.tags,
      categories: byKey.categories,
    },
    choices: {
      colors: [...productColorFamily.options],
      types: [...garmentType.options],
      sizeScales: [...SIZE_SCALE_CHIPS],
    },
  };
}

const normalize = (text: string) =>
  text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "");

const canonicalName = (text: string) =>
  text.normalize("NFKC").trim().toLowerCase();

const categoryKey = (text: string) =>
  canonicalName(text).replace(/[\s\-\u2010\u2011]+/gu, " ");

const categoryTypes = garmentType.options.map((type) => ({
  type,
  keys: garmentTermForms(type).map(categoryKey),
}));

export function legacyInventoryShelfType(category: string | undefined) {
  const key = categoryKey(category ?? "");
  const matches = categoryTypes.filter(({ keys }) => keys.includes(key));
  return matches.length === 1 ? matches[0]?.type : undefined;
}

const normalizedWords = (text: string): string[] =>
  normalize(text).match(/[\p{L}\p{N}]+/gu) ?? [];

const singleLetter = /^\p{L}$/u;

function descriptorPattern(terms: readonly string[]) {
  const phrases = [
    ...new Set(
      terms.map((term) => normalizedWords(term).join("[^\\p{L}\\p{N}]*")),
    ),
  ].sort((a, b) => b.length - a.length);
  return new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${phrases.join("|")})(?![\\p{L}\\p{N}])`,
    "gu",
  );
}

const colorDescriptors = descriptorPattern([
  ...productColorFamily.options,
  "Grey",
]);
const typeTermsByGarment = garmentType.options.map(
  (type) => [type, garmentSearchTerms(type).flatMap(garmentTermForms)] as const,
);
const typeTerms = typeTermsByGarment.flatMap(([, terms]) => terms);
const typeSearchKeys = new Map(
  typeTermsByGarment.map(([type, terms]) => [
    type,
    [...terms, ...terms.map((term) => normalizedWords(term).join(""))],
  ]),
);
// The generated singular forms of Shorts and Tights are also common adjectives.
const typeDescriptors = descriptorPattern(
  typeTerms.filter((term) => !["short", "tight"].includes(normalize(term))),
);
const typesWithInitials = typeTerms.flatMap((value) => {
  const [first, ...rest] = normalizedWords(value);
  return first && singleLetter.test(first) && rest.length > 0
    ? [[first, ...rest].join("")]
    : [];
});

function indexWords(fields: readonly (string | null | undefined)[]): string[] {
  const tokens = new Set<string>();
  for (const field of fields) {
    if (!field) continue;
    for (const word of normalizedWords(field)) tokens.add(word);
    for (const chunk of field.split(/\s+/u)) {
      const words = normalizedWords(chunk);
      if (words.length > 1) tokens.add(words.join(""));
    }
  }
  return [...tokens];
}

function makerKeys(name: string | undefined) {
  const words = normalizedWords(name ?? "");
  const keys = [words.join("")];
  for (const [start, word] of words.entries()) {
    if (!singleLetter.test(word)) continue;
    let end = start + 1;
    while (end < words.length && singleLetter.test(words[end]!)) end++;
    keys.push(words.slice(start, end + 1).join(""));
  }
  return keys;
}

type SearchableItem = Pick<
  InventoryShelfItem,
  | "title"
  | "maker"
  | "type"
  | "size"
  | "colorFamily"
  | "secondaryColorFamily"
  | "colorway"
> & {
  color?: Pick<InventoryShelfItem["color"], "families">;
  categoryNames: string[];
  catalog?: {
    isApparel: boolean;
    identifiers: readonly string[];
    model: string | null;
    descriptions: readonly string[];
  };
};

export type InventoryShelfDescriptorDecisions = {
  primaryColor: boolean;
  secondaryColor: boolean;
  type: boolean;
};

export function inventoryShelfSearchIdentity(text: string | undefined) {
  const code = text ? parseShortcode(text) : null;
  return code?.type === "inventory" || code?.type === "product"
    ? code.shortcode
    : null;
}

type ShelfFallback = Partial<
  Pick<SearchableItem, "colorFamily" | "secondaryColorFamily" | "type">
>;

const decidesColor = (
  row: SearchableItem,
  decisions?: InventoryShelfDescriptorDecisions,
  fallback?: ShelfFallback,
) =>
  (row.colorFamily !== null && !fallback?.colorFamily) ||
  (row.secondaryColorFamily !== null && !fallback?.secondaryColorFamily) ||
  decisions?.primaryColor ||
  decisions?.secondaryColor;

export function inventoryShelfTextFilter(text: string | undefined) {
  const query = normalizedWords(text ?? "");
  const identity = inventoryShelfSearchIdentity(text);
  return (
    row: SearchableItem,
    decisions?: InventoryShelfDescriptorDecisions,
    /** Values the color name or category supplied, not a decision. */
    fallback?: ShelfFallback,
  ) => {
    if (query.length === 0) return true;
    if (identity) return row.catalog?.identifiers.includes(identity) ?? false;

    const isApparel = row.catalog?.isApparel ?? true;
    const hasTypeDecision =
      isApparel && ((row.type !== null && !fallback?.type) || decisions?.type);
    // Catalog text can predate a correction. Let the current structured
    // fields supply descriptors while retaining the rest of the catalog text.
    const hasColorDecision = decidesColor(row, decisions, fallback);
    const currentDescription = (text: string) => {
      const normalized = normalize(text);
      const withoutColor = hasColorDecision
        ? normalized.replace(colorDescriptors, " ")
        : normalized;
      return hasTypeDecision
        ? withoutColor.replace(typeDescriptors, " ")
        : withoutColor;
    };
    const model = row.catalog?.model;
    // A complete model code is searchable even if one segment is a garment
    // descriptor. That segment alone should follow the descriptor decision.
    if (
      model &&
      /^(?=\S*\d)\S+$/u.test(model) &&
      query.join("") === normalizedWords(model).join("")
    )
      return true;
    const identifiers = [
      ...(row.catalog?.identifiers ?? []),
      ...(model ? [currentDescription(model)] : []),
    ];
    const makers = makerKeys(row.maker?.name);
    const indexed = [
      ...indexWords([
        currentDescription(row.title),
        row.maker?.name,
        row.size,
        row.colorFamily,
        row.secondaryColorFamily,
        // The maker's own name stays searchable; only a family word in it that
        // a decision overrode does not.
        currentDescription(row.colorway ?? ""),
        ...(row.color?.families ?? []),
        ...(isApparel && row.type ? (typeSearchKeys.get(row.type) ?? []) : []),
        ...(hasTypeDecision ? [] : row.categoryNames),
        ...(row.catalog?.descriptions.map(currentDescription) ?? []),
        ...identifiers,
      ]),
      ...makers,
    ];
    if (!isApparel) {
      return query.every((term) =>
        indexed.some((token) => token.startsWith(term)),
      );
    }

    const identifierKeys = identifiers.map((identifier) =>
      normalizedWords(identifier).join(""),
    );
    const sizes = normalizedWords(row.size ?? "");

    for (let start = 0; start < query.length; start++) {
      const term = query[start]!;
      if (!singleLetter.test(term)) {
        if (!indexed.some((token) => token.startsWith(term))) return false;
        continue;
      }
      // Try joined initials before treating an isolated letter as a size.
      let end = start + 1;
      while (end < query.length && singleLetter.test(query[end]!)) end++;
      const joined = query.slice(start, end + 1).join("");
      const knownType =
        typesWithInitials.some((key) => key.startsWith(joined)) &&
        indexed.some((token) => token.startsWith(joined));
      if (
        joined.length >= 2 &&
        (knownType ||
          makers.some((key) => key.startsWith(joined)) ||
          identifierKeys.some((key) => key.startsWith(joined)))
      ) {
        start = end;
      } else if (!sizes.includes(term)) {
        return false;
      }
    }
    return true;
  };
}
