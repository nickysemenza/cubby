import type {
  WardrobeOutfit,
  WardrobeOutfitPiece,
  WardrobeOutfitSlot,
} from "@cubby/schemas/wardrobe";

const COLORS = [
  "black",
  "white",
  "gray",
  "grey",
  "cream",
  "gold",
  "silver",
  "brown",
  "beige",
  "blue",
  "navy",
  "green",
  "red",
  "pink",
  "purple",
  "yellow",
  "orange",
] as const;

const NEUTRAL_COLORS = new Set<string>([
  "black",
  "white",
  "gray",
  "grey",
  "cream",
  "beige",
  "brown",
  "navy",
]);

const CANDIDATE_LIMIT = 80;

const ALL_SLOTS: readonly WardrobeOutfitSlot[] = [
  "top",
  "bottom",
  "onePiece",
  "shoes",
  "outerwear",
  "accessory",
];

const TOP_KINDS = new Set([
  "shirt",
  "t-shirt",
  "tee",
  "blouse",
  "tank",
  "camisole",
  "sweater",
  "sweatshirt",
  "top",
  "polo",
  "polo shirt",
  "tank top",
  "spaghetti-strap tank",
  "crop top",
  "cardigan",
  "hoodie",
  "vest",
]);

const BOTTOM_KINDS = new Set([
  "pants",
  "trousers",
  "jeans",
  "shorts",
  "skirt",
  "leggings",
  "bottom",
  "skort",
]);

const ONE_PIECE_KINDS = new Set(["dress", "jumpsuit", "romper"]);

const SHOE_KINDS = new Set([
  "shoes",
  "shoe",
  "sneakers",
  "sneaker",
  "sandals",
  "sandal",
  "boots",
  "boot",
  "flats",
  "flat",
  "heels",
  "heel",
  "loafers",
  "loafer",
  "flip-flop",
  "slipper",
  "pump",
  "pumps",
  "clog",
  "clogs",
  "mule",
  "mules",
  "dress shoe",
  "dress shoes",
  "dress-shoe",
  "dress-shoes",
]);

const OUTERWEAR_KINDS = new Set(["blazer", "jacket", "coat", "raincoat"]);

const ACCESSORY_KINDS = new Set([
  "hat",
  "scarf",
  "belt",
  "gloves",
  "socks",
  "tights",
]);

const SINGULAR_GARMENTS = new Set([
  "blazer",
  "blouse",
  "boot",
  "bottom",
  "camisole",
  "cardigan",
  "clog",
  "coat",
  "dress",
  "flat",
  "flip-flop",
  "heel",
  "hoodie",
  "jacket",
  "jumpsuit",
  "loafer",
  "mule",
  "polo",
  "pump",
  "romper",
  "sandal",
  "shirt",
  "shoe",
  "skirt",
  "skort",
  "slipper",
  "sneaker",
  "stiletto",
  "sweater",
  "sweatshirt",
  "tank",
  "tee",
  "top",
  "trainer",
  "t-shirt",
  "vest",
  "wedge",
]);

const NEGATIONS = new Set(["no", "without", "exclude", "avoid", "skip"]);
const MODIFIERS = new Set(["any", "high"]);
const CONJUNCTIONS = new Set(["and", "or", "nor"]);
const KNOWN_TERMS = new Set<string>([
  ...SINGULAR_GARMENTS,
  ...COLORS,
  "footwear",
  "jeans",
  "pants",
  "shorts",
]);

const CASUAL_KINDS = new Set([
  "t-shirt",
  "tank top",
  "jeans",
  "shorts",
  "sneaker",
]);
const DRESSY_KINDS = new Set([
  "blouse",
  "shirt",
  "dress",
  "jumpsuit",
  "skirt",
  "pants",
  "loafer",
  "flat",
  "heel",
]);
const WARM_KINDS = new Set([
  "tank top",
  "spaghetti-strap tank",
  "shorts",
  "skirt",
  "skort",
  "dress",
  "sandal",
  "flip-flop",
]);

const TITLE_COLLATOR = new Intl.Collator("en", {
  sensitivity: "base",
  numeric: true,
});

function normalizeGarmentKind(type: string | null | undefined): string {
  return (type ?? "").trim().toLowerCase().replaceAll("_", "-");
}

export function classifyWardrobeSlot(
  type: string | null | undefined,
): WardrobeOutfitSlot | null {
  const kind = normalizeGarmentKind(type);
  if (TOP_KINDS.has(kind)) return "top";
  if (BOTTOM_KINDS.has(kind)) return "bottom";
  if (ONE_PIECE_KINDS.has(kind)) return "onePiece";
  if (SHOE_KINDS.has(kind)) return "shoes";
  if (OUTERWEAR_KINDS.has(kind)) return "outerwear";
  if (ACCESSORY_KINDS.has(kind)) return "accessory";
  return null;
}

export function computeAvailableWardrobeQuantity(
  stock: number,
  groups: ReadonlyArray<{ quantity: number; tags: readonly string[] }>,
): number {
  const unavailable = groups.reduce((total, group) => {
    const excluded = group.tags.some((tag) => {
      const normalized = tag.trim().replace(/\s+/g, " ").toLowerCase();
      return normalized === "needs tailoring" || normalized === "to discard";
    });
    return total + (excluded ? group.quantity : 0);
  }, 0);
  return Math.max(0, stock - unavailable);
}

function tokenizeWords(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}-]+/gu) ?? [])
    .map((word) => word.replace(/^-+|-+$/g, ""))
    .filter(Boolean)
    .map((word) => {
      if (word === "dresses") return "dress";
      if (
        word === "high-heel" ||
        word === "high-heels" ||
        word === "high-heeled" ||
        word === "heeled"
      ) {
        return "heel";
      }
      const singular = word.slice(0, -1);
      return word.endsWith("s") && SINGULAR_GARMENTS.has(singular)
        ? singular
        : word;
    });
}

function hasIntersection(
  a: ReadonlySet<string>,
  b: readonly string[],
): boolean {
  return b.some((item) => a.has(item));
}

function intersectionCount(
  a: ReadonlySet<string>,
  b: readonly string[],
): number {
  const seen = new Set<string>();
  let count = 0;
  for (const item of b) {
    if (a.has(item) && !seen.has(item)) {
      seen.add(item);
      count += 1;
    }
  }
  return count;
}

interface PromptCues {
  tokens: Set<string>;
  exclusions: Set<string>;
  requestedColors: Set<string>;
  flatOnly: boolean;
  casual: boolean;
  dressy: boolean;
  warm: boolean;
}

function parseClauseFragment(
  fragment: string,
  afterExclusion: boolean,
  excluded: Set<string>,
  positive: Set<string>,
): boolean {
  const fragmentWords = tokenizeWords(fragment);
  const bareTerms = fragmentWords.filter(
    (word) => !MODIFIERS.has(word) && !CONJUNCTIONS.has(word),
  );
  if (
    afterExclusion &&
    bareTerms.length === 1 &&
    KNOWN_TERMS.has(bareTerms[0]!)
  ) {
    excluded.add(bareTerms[0]!);
    return true;
  }
  let takingExclusion = false;
  let trailingExclusion = false;
  for (let index = 0; index < fragmentWords.length; index++) {
    const token = fragmentWords[index]!;
    if (NEGATIONS.has(token)) {
      takingExclusion = true;
      trailingExclusion = false;
    } else if (takingExclusion && MODIFIERS.has(token)) {
      continue;
    } else if (takingExclusion) {
      excluded.add(token);
      takingExclusion = false;
      trailingExclusion = true;
    } else if (trailingExclusion && CONJUNCTIONS.has(token)) {
      const next = fragmentWords
        .slice(index + 1)
        .find((word) => !MODIFIERS.has(word));
      takingExclusion = next ? KNOWN_TERMS.has(next) : false;
      trailingExclusion = false;
    } else {
      positive.add(token);
      trailingExclusion = false;
    }
  }
  return trailingExclusion;
}

function parsePromptCues(
  prompt: string,
  photoColor?: string | null,
): PromptCues {
  const excluded = new Set<string>();
  const positive = new Set<string>();
  for (const clause of prompt.split(/[.;!?\n]+/)) {
    let afterExclusion = false;
    for (const fragment of clause.split(",")) {
      afterExclusion = parseClauseFragment(
        fragment,
        afterExclusion,
        excluded,
        positive,
      );
    }
  }

  const tokens = new Set([...positive].filter((token) => !excluded.has(token)));
  const requestedColors = new Set<string>(
    COLORS.filter((color) => tokens.has(color)),
  );
  const normalizedPhotoColor = photoColor?.trim().toLowerCase();
  if (normalizedPhotoColor) requestedColors.add(normalizedPhotoColor);

  return {
    tokens,
    exclusions: excluded,
    requestedColors,
    flatOnly: tokens.has("flat"),
    casual: tokens.has("casual") || tokens.has("relaxed"),
    dressy:
      tokens.has("dressy") || tokens.has("formal") || tokens.has("dinner"),
    warm: tokens.has("warm") || tokens.has("summer") || tokens.has("hot"),
  };
}

function pieceTerms(piece: WardrobeOutfitPiece): Set<string> {
  const kind = normalizeGarmentKind(piece.type);
  const attributes = `${piece.title} ${kind} ${piece.color ?? ""} ${piece.secondaryColor ?? ""}`;
  const terms = new Set<string>([
    ...tokenizeWords(attributes),
    ...tokenizeWords(attributes.replaceAll("-", " ")),
  ]);
  const slot = piece.slot ?? classifyWardrobeSlot(piece.type);
  if (slot === "top") terms.add("top");
  else if (slot === "bottom") terms.add("bottom");
  else if (slot === "shoes") {
    terms.add("shoe");
    terms.add("footwear");
  } else if (slot === "outerwear") terms.add("outerwear");
  else if (slot === "accessory") terms.add("accessory");

  if (hasIntersection(terms, ["heel", "wedge", "stiletto", "pump"])) {
    terms.add("heel");
  }
  if (hasIntersection(terms, ["sneaker", "trainer"])) {
    terms.add("sneaker");
    terms.add("trainer");
  }
  if (terms.has("flip-flop")) terms.add("sandal");
  return terms;
}

function cueAllowsPiece(cues: PromptCues, piece: WardrobeOutfitPiece): boolean {
  const terms = pieceTerms(piece);
  for (const exclusion of cues.exclusions) {
    if (terms.has(exclusion)) return false;
  }
  const slot = piece.slot ?? classifyWardrobeSlot(piece.type);
  if (!cues.flatOnly || slot !== "shoes") return true;
  return (
    hasIntersection(terms, [
      "flat",
      "sneaker",
      "trainer",
      "loafer",
      "sandal",
      "flip-flop",
    ]) && !terms.has("heel")
  );
}

function matchingPieceColor(
  cues: PromptCues,
  piece: WardrobeOutfitPiece,
): string | null {
  for (const raw of [piece.color, piece.secondaryColor]) {
    const lower = raw?.trim().toLowerCase();
    if (lower && cues.requestedColors.has(lower)) return lower;
  }
  return null;
}

function scorePiece(cues: PromptCues, piece: WardrobeOutfitPiece): number {
  const kind = normalizeGarmentKind(piece.type);
  let score =
    intersectionCount(cues.tokens, tokenizeWords(piece.title)) +
    2 * intersectionCount(cues.tokens, tokenizeWords(kind));
  if (matchingPieceColor(cues, piece) !== null) score += 3;
  if (cues.casual && CASUAL_KINDS.has(kind)) score += 2;
  if (cues.dressy && DRESSY_KINDS.has(kind)) score += 2;
  if (cues.warm && WARM_KINDS.has(kind)) score += 2;
  return score;
}

function buildOutfitExplanation(
  cues: PromptCues,
  pieces: readonly WardrobeOutfitPiece[],
): string {
  for (const piece of pieces) {
    const color = matchingPieceColor(cues, piece);
    if (color) return `${piece.title} matches the ${color} color cue.`;
  }
  if (cues.dressy) {
    return "Chosen from garment types that may suit dinner or a dressier occasion.";
  }
  if (cues.casual) {
    return "Chosen from garment types that may suit a casual occasion.";
  }
  if (cues.warm) {
    return "Chosen from garment types that may suit warm weather.";
  }
  if (cues.flatOnly && pieces.some((piece) => piece.slot === "shoes")) {
    return "The footwear is labeled or described as a flat style.";
  }
  return "";
}

function outfitGapsForPieces(pieces: readonly WardrobeOutfitPiece[]): string[] {
  const slots = new Set(
    pieces
      .map((piece) => piece.slot ?? classifyWardrobeSlot(piece.type))
      .filter((slot): slot is WardrobeOutfitSlot => slot !== null),
  );
  const gaps: string[] = [];
  if (!slots.has("onePiece")) {
    if (!slots.has("top")) gaps.push("No top in this pairing.");
    if (!slots.has("bottom")) {
      gaps.push("Choose pants, shorts or a skirt to go with this.");
    }
  }
  if (!slots.has("shoes")) gaps.push("No footwear in this pairing.");
  return gaps;
}

function compareByTitle(
  left: WardrobeOutfitPiece,
  right: WardrobeOutfitPiece,
): number {
  const order = TITLE_COLLATOR.compare(left.title, right.title);
  return order !== 0 ? order : left.productId.localeCompare(right.productId);
}

function anchorFirst(
  pieces: readonly WardrobeOutfitPiece[],
  anchor: WardrobeOutfitPiece | undefined,
): WardrobeOutfitPiece[] {
  if (!anchor) return [...pieces];
  return [
    anchor,
    ...pieces.filter((piece) => piece.productId !== anchor.productId),
  ];
}

function eligiblePiecesFor(
  pieces: readonly WardrobeOutfitPiece[],
  cues: PromptCues,
  excludedIds: ReadonlySet<string>,
): WardrobeOutfitPiece[] {
  const seen = new Set<string>();
  return pieces.filter((piece) => {
    const slot = piece.slot ?? classifyWardrobeSlot(piece.type);
    if (
      piece.availableQuantity < 1 ||
      slot === null ||
      excludedIds.has(piece.productId) ||
      !cueAllowsPiece(cues, piece) ||
      seen.has(piece.productId)
    ) {
      return false;
    }
    seen.add(piece.productId);
    return true;
  });
}

function rankedBySlot(
  pieces: readonly WardrobeOutfitPiece[],
  cues: PromptCues,
): Map<WardrobeOutfitSlot, WardrobeOutfitPiece[]> {
  const sorted = pieces
    .map((piece) => ({ piece, score: scorePiece(cues, piece) }))
    .toSorted((a, b) =>
      a.score === b.score
        ? compareByTitle(a.piece, b.piece)
        : b.score - a.score,
    );
  const groups = new Map<WardrobeOutfitSlot, WardrobeOutfitPiece[]>();
  for (const entry of sorted) {
    const slot = entry.piece.slot ?? classifyWardrobeSlot(entry.piece.type);
    if (!slot) continue;
    const list = groups.get(slot) ?? [];
    list.push(entry.piece);
    groups.set(slot, list);
  }
  return groups;
}

export function isPieceExcludedByPrompt(
  piece: WardrobeOutfitPiece,
  prompt: string,
): boolean {
  return !cueAllowsPiece(parsePromptCues(prompt), piece);
}

interface OutfitCombination {
  pieces: WardrobeOutfitPiece[];
  missingCount: number;
  score: number;
}

function scoreCombination(
  ordered: readonly WardrobeOutfitPiece[],
  scores: ReadonlyMap<string, number>,
): number {
  const accents = new Set(
    ordered
      .map((piece) => piece.color?.trim().toLowerCase())
      .filter(
        (color): color is string =>
          Boolean(color) && !NEUTRAL_COLORS.has(color!),
      ),
  );
  const base = ordered.reduce(
    (sum, piece) => sum + (scores.get(piece.productId) ?? 0),
    0,
  );
  return base + (accents.size <= 1 ? 1 : 0);
}

function collectShapeCombinations(params: {
  shape: readonly WardrobeOutfitSlot[];
  anchor: WardrobeOutfitPiece | undefined;
  ranks: ReadonlyMap<WardrobeOutfitSlot, WardrobeOutfitPiece[]>;
  scores: ReadonlyMap<string, number>;
}): OutfitCombination[] {
  const { shape, anchor, ranks, scores } = params;
  const anchorSlot = anchor
    ? (anchor.slot ?? classifyWardrobeSlot(anchor.type))
    : null;
  const anchorAddsPiece =
    anchorSlot === "outerwear" || anchorSlot === "accessory";
  if (anchorSlot && !shape.includes(anchorSlot) && !anchorAddsPiece) return [];

  const groups: WardrobeOutfitPiece[][] = [];
  for (const slot of shape) {
    if (anchor && anchorSlot === slot) {
      groups.push([anchor]);
    } else {
      const ranked = ranks.get(slot);
      if (ranked && ranked.length > 0) groups.push(ranked.slice(0, 12));
    }
  }
  if (groups.length + (anchorAddsPiece ? 1 : 0) < 2) return [];

  let sets: WardrobeOutfitPiece[][] = [[]];
  for (const group of groups) {
    sets = sets.flatMap((prefix) => group.map((item) => [...prefix, item]));
  }
  const missingCount = shape.length - groups.length;
  return sets.map((set) => {
    const ordered = anchorFirst(set, anchor);
    return {
      pieces: ordered,
      missingCount,
      score: scoreCombination(ordered, scores),
    };
  });
}

function pickTopOutfits(
  combinations: readonly OutfitCombination[],
  cues: PromptCues,
): WardrobeOutfit[] {
  const ranked = [...combinations].sort((a, b) =>
    a.missingCount !== b.missingCount
      ? a.missingCount - b.missingCount
      : b.score - a.score,
  );
  const best = ranked[0];
  if (!best) return [];

  const seen = new Set<string>();
  const outfits: WardrobeOutfit[] = [];
  for (const combo of ranked) {
    if (combo.missingCount !== best.missingCount) continue;
    const id = combo.pieces
      .map((piece) => piece.productId)
      .toSorted()
      .join("|");
    if (seen.has(id)) continue;
    seen.add(id);
    outfits.push({
      id,
      pieces: combo.pieces,
      explanation: buildOutfitExplanation(cues, combo.pieces),
      gaps: outfitGapsForPieces(combo.pieces),
    });
    if (outfits.length === 2) break;
  }
  return outfits;
}

/** Deterministic outfit matcher replacing Swift's `WardrobeOutfitMatching.make`. */
export function matchWardrobeOutfits(params: {
  pieces: readonly WardrobeOutfitPiece[];
  prompt?: string;
  photoColor?: string | null;
  anchorProductId?: string | null;
  excludedProductIds?: readonly string[];
}): {
  outfits: WardrobeOutfit[];
  eligible: WardrobeOutfitPiece[];
  excludedByPromptCount: number;
} {
  const cues = parsePromptCues(params.prompt ?? "", params.photoColor);
  const excludedIds = new Set(params.excludedProductIds ?? []);
  const availableSlotted = params.pieces.filter(
    (piece) =>
      piece.availableQuantity >= 1 &&
      (piece.slot ?? classifyWardrobeSlot(piece.type)) !== null &&
      !excludedIds.has(piece.productId),
  );
  const eligible = eligiblePiecesFor(params.pieces, cues, excludedIds);
  const excludedByPromptCount = Math.max(
    0,
    new Set(availableSlotted.map((p) => p.productId)).size - eligible.length,
  );

  const anchor = params.anchorProductId
    ? eligible.find((piece) => piece.productId === params.anchorProductId)
    : undefined;
  if (params.anchorProductId && !anchor) {
    return { outfits: [], eligible, excludedByPromptCount };
  }

  const ranks = rankedBySlot(eligible, cues);
  const scores = new Map(
    eligible.map((piece) => [piece.productId, scorePiece(cues, piece)]),
  );
  const shapes: ReadonlyArray<readonly WardrobeOutfitSlot[]> = [
    ["top", "bottom", "shoes"],
    ["onePiece", "shoes"],
  ];
  const combinations = shapes.flatMap((shape) =>
    collectShapeCombinations({ shape, anchor, ranks, scores }),
  );
  return {
    outfits: pickTopOutfits(combinations, cues),
    eligible,
    excludedByPromptCount,
  };
}

export function outfitAlternativesFor(params: {
  replaceProductId: string;
  outfitProductIds: readonly string[];
  pieces: readonly WardrobeOutfitPiece[];
  prompt?: string;
  anchorProductId?: string | null;
  excludedProductIds?: readonly string[];
}): WardrobeOutfitPiece[] {
  if (params.replaceProductId === params.anchorProductId) return [];
  const target = params.pieces.find(
    (piece) => piece.productId === params.replaceProductId,
  );
  const targetSlot = target
    ? (target.slot ?? classifyWardrobeSlot(target.type))
    : null;
  if (!targetSlot) return [];
  const cues = parsePromptCues(params.prompt ?? "");
  const excluded = new Set([
    ...params.outfitProductIds,
    ...(params.excludedProductIds ?? []),
  ]);
  return eligiblePiecesFor(params.pieces, cues, excluded)
    .filter(
      (piece) =>
        (piece.slot ?? classifyWardrobeSlot(piece.type)) === targetSlot,
    )
    .toSorted(compareByTitle);
}

/** Slot-cycled candidate list capped at 80 for hosted AI styling. */
export function selectHostedOutfitCandidates(params: {
  pieces: readonly WardrobeOutfitPiece[];
  prompt?: string;
  photoColor?: string | null;
  anchorProductId?: string | null;
  excludedProductIds?: readonly string[];
}): WardrobeOutfitPiece[] {
  const cues = parsePromptCues(params.prompt ?? "", params.photoColor);
  const excludedIds = new Set(params.excludedProductIds ?? []);
  const eligible = eligiblePiecesFor(params.pieces, cues, excludedIds);
  const anchor = params.anchorProductId
    ? eligible.find((piece) => piece.productId === params.anchorProductId)
    : undefined;
  if (params.anchorProductId && !anchor) return [];

  const nonAnchor = eligible.filter(
    (piece) => piece.productId !== params.anchorProductId,
  );
  const ranks = rankedBySlot(nonAnchor, cues);
  const maxDepth = Math.max(
    0,
    ...[...ranks.values()].map((group) => group.length),
  );
  const result: WardrobeOutfitPiece[] = anchor ? [anchor] : [];
  for (let index = 0; index < maxDepth; index++) {
    for (const slot of ALL_SLOTS) {
      if (result.length >= CANDIDATE_LIMIT) return result;
      const candidate = ranks.get(slot)?.[index];
      if (candidate) result.push(candidate);
    }
  }
  return result;
}
