import {
  garmentColorFamily,
  garmentSearchTerms,
  garmentTermForms,
  garmentType,
  nearbyGarmentColors,
} from "@cubby/schemas/garment";
import type {
  WardrobeInput,
  WardrobeItem,
  WardrobeOut,
} from "@cubby/schemas/wardrobe";

const UNKNOWN = "@unknown";
const ALL = "@all";

const actionLabels = {
  tailoring: "Needs tailoring",
  discard: "To discard",
} satisfies Record<NonNullable<WardrobeInput["action"]>, string>;

type FacetItem = Pick<
  WardrobeItem,
  | "maker"
  | "type"
  | "colorFamily"
  | "secondaryColorFamily"
  | "quantity"
  | "care"
>;
type Choice = WardrobeOut["facets"]["colors"][number];

function addChoice(
  choices: Map<string, Choice>,
  value: string,
  label: string,
  quantity: number,
) {
  const current = choices.get(value);
  if (current) {
    current.count++;
    current.quantity += quantity;
  } else {
    choices.set(value, { value, label, count: 1, quantity });
  }
}

function finishChoices(
  choices: Map<string, Choice>,
  allLabel: string,
  selected: string | undefined,
  selectedLabel: string | undefined,
) {
  const emptyChoice = (value: string, label: string): Choice => ({
    value,
    label,
    count: 0,
    quantity: 0,
  });
  const all = choices.get(ALL) ?? emptyChoice(ALL, allLabel);
  choices.delete(ALL);
  if (selected && !choices.has(selected)) {
    choices.set(selected, emptyChoice(selected, selectedLabel ?? selected));
  }
  return [
    all,
    ...[...choices.values()].sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

export function selectWardrobeRows<Row extends FacetItem>(
  rows: readonly Row[],
  input: WardrobeInput,
  selectedMakerName: string | undefined,
): Pick<WardrobeOut, "count" | "quantity" | "facets" | "choices"> & {
  rows: Row[];
} {
  const makers = new Map<string, Choice>();
  const colors = new Map<string, Choice>();
  const types = new Map<string, Choice>();
  const actions = new Map<string, Choice>();
  const matching: Row[] = [];
  let quantity = 0;
  const colorChoices = garmentColorFamily.options.map((value) => ({
    value,
    matches: new Set([
      value,
      ...(input.includeNearbyColors ? nearbyGarmentColors(value) : []),
    ]),
  }));

  for (const row of rows) {
    const maker = row.maker?.id ?? UNKNOWN;
    const type = row.type ?? UNKNOWN;
    const colorFamilies = [row.colorFamily, row.secondaryColorFamily];
    const hasColor = colorFamilies.some((family) => family !== null);
    const matchingColors = colorChoices
      .filter(({ matches }) =>
        colorFamilies.some((family) => family !== null && matches.has(family)),
      )
      .map(({ value }) => value);
    const actionQuantity =
      input.action === "tailoring"
        ? row.care.tailoringCount
        : input.action === "discard"
          ? row.care.discardCount
          : row.quantity;
    const makerMatches = input.maker === undefined || input.maker === maker;
    const typeMatches = input.type === undefined || input.type === type;
    const colorMatches =
      input.color === undefined ||
      (input.color === UNKNOWN
        ? !hasColor
        : matchingColors.includes(input.color));
    const actionMatches = actionQuantity > 0;

    if (makerMatches && typeMatches && colorMatches) {
      addChoice(actions, ALL, "All actions", row.quantity);
      if (row.care.tailoringCount > 0)
        addChoice(
          actions,
          "tailoring",
          actionLabels.tailoring,
          row.care.tailoringCount,
        );
      if (row.care.discardCount > 0)
        addChoice(
          actions,
          "discard",
          actionLabels.discard,
          row.care.discardCount,
        );
      if (actionMatches) {
        matching.push(row);
        quantity += actionQuantity;
      }
    }
    if (!actionMatches) continue;

    if (typeMatches && colorMatches) {
      addChoice(makers, ALL, "All makers", actionQuantity);
      addChoice(
        makers,
        maker,
        row.maker?.name ?? "Unknown maker",
        actionQuantity,
      );
    }
    if (makerMatches && colorMatches) {
      addChoice(types, ALL, "All types", actionQuantity);
      addChoice(types, type, row.type ?? "Unknown type", actionQuantity);
    }
    if (makerMatches && typeMatches) {
      addChoice(colors, ALL, "All colors", actionQuantity);
      for (const color of matchingColors)
        addChoice(colors, color, color, actionQuantity);
      if (!hasColor)
        addChoice(colors, UNKNOWN, "Unknown color", actionQuantity);
    }
  }

  return {
    rows: matching,
    count: matching.length,
    quantity,
    facets: {
      makers: finishChoices(
        makers,
        "All makers",
        input.maker,
        input.maker === UNKNOWN
          ? "Unknown maker"
          : (selectedMakerName ?? "Selected maker"),
      ),
      colors: finishChoices(
        colors,
        "All colors",
        input.color,
        input.color === UNKNOWN ? "Unknown color" : input.color,
      ),
      types: finishChoices(
        types,
        "All types",
        input.type,
        input.type === UNKNOWN ? "Unknown type" : input.type,
      ),
      actions: finishChoices(
        actions,
        "All actions",
        input.action,
        input.action && actionLabels[input.action],
      ),
    },
    choices: {
      colors: [...garmentColorFamily.options],
      types: [...garmentType.options],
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

export function legacyWardrobeColor(colorway: string | null) {
  const name = canonicalName(colorway ?? "");
  return garmentColorFamily.options.find(
    (family) => canonicalName(family) === name,
  );
}

export function legacyWardrobeType(category: string | undefined) {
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
      terms.map((term) => normalizedWords(term).join("[^\\p{L}\\p{N}]+")),
    ),
  ].sort((a, b) => b.length - a.length);
  return new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${phrases.join("|")})(?![\\p{L}\\p{N}])`,
    "gu",
  );
}

const colorDescriptors = descriptorPattern(garmentColorFamily.options);
const termsByType = new Map(
  garmentType.options.map((type) => [
    type,
    garmentSearchTerms(type).flatMap(garmentTermForms),
  ]),
);
const typeTerms = [...termsByType.values()].flat();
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
  WardrobeItem,
  | "title"
  | "maker"
  | "type"
  | "size"
  | "colorFamily"
  | "secondaryColorFamily"
  | "colorway"
> & { categoryNames: string[] };

export type WardrobeDescriptorDecisions = {
  primaryColor: boolean;
  secondaryColor: boolean;
  type: boolean;
};

export function wardrobeTextFilter(text: string | undefined) {
  const query = normalizedWords(text ?? "");
  return (
    row: SearchableItem,
    decisions?: WardrobeDescriptorDecisions,
    fallback?: Partial<Pick<SearchableItem, "colorFamily" | "type">>,
  ) => {
    if (query.length === 0) return true;

    const hasPrimaryColorDecision =
      (row.colorFamily !== null && !fallback?.colorFamily) ||
      decisions?.primaryColor;
    const hasTypeDecision =
      (row.type !== null && !fallback?.type) || decisions?.type;
    // Catalog title, taxonomy and retailer colorway can predate a correction.
    // Keep their useful text and let current structured fields supply descriptors.
    let title = normalize(row.title);
    if (
      hasPrimaryColorDecision ||
      row.secondaryColorFamily !== null ||
      decisions?.secondaryColor
    )
      title = title.replace(colorDescriptors, " ");
    if (hasTypeDecision) title = title.replace(typeDescriptors, " ");
    const makers = makerKeys(row.maker?.name);
    const indexed = [
      ...indexWords([
        title,
        row.maker?.name,
        row.size,
        row.colorFamily,
        row.secondaryColorFamily,
        hasPrimaryColorDecision ? null : row.colorway,
        ...(row.type ? (termsByType.get(row.type) ?? []) : []),
        ...(hasTypeDecision ? [] : row.categoryNames),
      ]),
      ...makers,
    ];
    const sizes = normalizedWords(row.size ?? "");

    for (let start = 0; start < query.length; start++) {
      const term = query[start]!;
      if (!singleLetter.test(term)) {
        if (!indexed.some((token) => token.startsWith(term))) return false;
        continue;
      }
      if (sizes.includes(term)) continue;

      // An isolated letter must match a real size. Initials can also join
      // into a maker name or a garment term such as T-shirt.
      let end = start + 1;
      while (end < query.length && singleLetter.test(query[end]!)) end++;
      const joined = query.slice(start, end + 1).join("");
      const knownType =
        typesWithInitials.some((key) => key.startsWith(joined)) &&
        indexed.some((token) => token.startsWith(joined));
      if (
        joined.length < 2 ||
        (!knownType && !makers.some((key) => key.startsWith(joined)))
      )
        return false;
      start = end;
    }
    return true;
  };
}
