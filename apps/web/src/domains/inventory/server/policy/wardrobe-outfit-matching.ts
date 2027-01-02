import {
  classifyGarmentSlot,
  GARMENT_KNOWN_TERMS,
  garmentTermsForType,
  singularizeGarmentWord,
} from "@cubby/schemas/garment";
import { productColorFamily } from "@cubby/schemas/product-color";
import type {
  WardrobeOutfit,
  WardrobeOutfitPiece,
  WardrobeOutfitSlot,
} from "@cubby/schemas/wardrobe";

const COLORS = [
  ...productColorFamily.options.map((c) => c.toLowerCase()),
  "grey",
];
const NEUTRAL_COLORS = new Set(
  "black white gray grey cream beige brown navy".split(" "),
);
const CANDIDATE_LIMIT = 80;
const ALL_SLOTS: readonly WardrobeOutfitSlot[] = [
  "top",
  "bottom",
  "onePiece",
  "shoes",
  "outerwear",
  "accessory",
];
const SLOT_TERMS: Partial<Record<WardrobeOutfitSlot, readonly string[]>> = {
  top: ["top"],
  bottom: ["bottom"],
  shoes: ["shoe", "footwear"],
  outerwear: ["outerwear"],
  accessory: ["accessory"],
};
const NEGATIONS = new Set(["no", "without", "exclude", "avoid", "skip"]);
const MODIFIERS = new Set(["any", "high"]);
const CONJUNCTIONS = new Set(["and", "or", "nor"]);
const KNOWN_TERMS = new Set<string>([...GARMENT_KNOWN_TERMS, ...COLORS]);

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
const FLAT_SHOE_TERMS = [
  "flat",
  "sneaker",
  "trainer",
  "loafer",
  "sandal",
  "flip-flop",
] as const;

const TITLE_COLLATOR = new Intl.Collator("en", {
  sensitivity: "base",
  numeric: true,
});

const normalizeKind = (type: string | null | undefined): string =>
  (type ?? "").trim().toLowerCase().replaceAll("_", "-");

export const classifyWardrobeSlot: (
  type: string | null | undefined,
) => WardrobeOutfitSlot | null = classifyGarmentSlot;

const slotOf = (
  piece: Pick<WardrobeOutfitPiece, "slot" | "type">,
): WardrobeOutfitSlot | null => piece.slot ?? classifyWardrobeSlot(piece.type);

const tokenizeWords = (text: string): string[] =>
  (text.toLowerCase().match(/[\p{L}-]+/gu) ?? [])
    .map((word) => word.replace(/^-+|-+$/g, ""))
    .filter(Boolean)
    .map(singularizeGarmentWord);

const hasAny = (a: ReadonlySet<string>, b: readonly string[]): boolean =>
  b.some((item) => a.has(item));

const overlapCount = (a: ReadonlySet<string>, b: readonly string[]): number =>
  new Set(b.filter((item) => a.has(item))).size;

interface PromptCues {
  tokens: Set<string>;
  exclusions: Set<string>;
  requestedColors: Set<string>;
  flatOnly: boolean;
  casual: boolean;
  dressy: boolean;
  warm: boolean;
}

interface OutfitQuery {
  pieces: readonly WardrobeOutfitPiece[];
  prompt?: string;
  photoColor?: string | null;
  anchorProductId?: string | null;
  excludedProductIds?: readonly string[];
}

function parseClauseFragment(
  fragment: string,
  afterExclusion: boolean,
  excluded: Set<string>,
  positive: Set<string>,
): boolean {
  const words = tokenizeWords(fragment);
  const bare = words.filter((w) => !MODIFIERS.has(w) && !CONJUNCTIONS.has(w));
  if (afterExclusion && bare.length === 1 && KNOWN_TERMS.has(bare[0]!)) {
    excluded.add(bare[0]!);
    return true;
  }
  let taking = false;
  let trailing = false;
  for (let index = 0; index < words.length; index++) {
    const token = words[index]!;
    if (NEGATIONS.has(token)) {
      taking = true;
      trailing = false;
    } else if (taking && MODIFIERS.has(token)) {
      continue;
    } else if (taking) {
      excluded.add(token);
      taking = false;
      trailing = true;
    } else if (trailing && CONJUNCTIONS.has(token)) {
      const next = words.slice(index + 1).find((w) => !MODIFIERS.has(w));
      taking = Boolean(next && KNOWN_TERMS.has(next));
      trailing = false;
    } else {
      positive.add(token);
      trailing = false;
    }
  }
  return trailing;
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
  const tokens = new Set([...positive].filter((t) => !excluded.has(t)));
  const requestedColors = new Set(COLORS.filter((c) => tokens.has(c)));
  const normalizedPhoto = photoColor?.trim().toLowerCase();
  if (normalizedPhoto) requestedColors.add(normalizedPhoto);

  return {
    tokens,
    exclusions: excluded,
    requestedColors,
    flatOnly: tokens.has("flat"),
    casual: hasAny(tokens, ["casual", "relaxed"]),
    dressy: hasAny(tokens, ["dressy", "formal", "dinner"]),
    warm: hasAny(tokens, ["warm", "summer", "hot"]),
  };
}

function pieceTerms(piece: WardrobeOutfitPiece): Set<string> {
  const raw = `${piece.title} ${normalizeKind(piece.type)} ${garmentTermsForType(piece.type).join(" ")} ${piece.color ?? ""} ${piece.secondaryColor ?? ""}`;
  const terms = new Set([
    ...tokenizeWords(raw),
    ...tokenizeWords(raw.replaceAll("-", " ")),
  ]);
  const slot = slotOf(piece);
  for (const t of (slot && SLOT_TERMS[slot]) || []) terms.add(t);
  if (hasAny(terms, ["heel", "wedge", "stiletto", "pump"])) terms.add("heel");
  if (hasAny(terms, ["sneaker", "trainer"])) {
    terms.add("sneaker");
    terms.add("trainer");
  }
  if (terms.has("flip-flop")) terms.add("sandal");
  return terms;
}

function cueAllowsPiece(cues: PromptCues, piece: WardrobeOutfitPiece): boolean {
  const terms = pieceTerms(piece);
  for (const ex of cues.exclusions) if (terms.has(ex)) return false;
  if (!cues.flatOnly || slotOf(piece) !== "shoes") return true;
  return hasAny(terms, FLAT_SHOE_TERMS) && !terms.has("heel");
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
  const kind = normalizeKind(piece.type);
  return (
    overlapCount(cues.tokens, tokenizeWords(piece.title)) +
    2 * overlapCount(cues.tokens, tokenizeWords(kind)) +
    (matchingPieceColor(cues, piece) !== null ? 3 : 0) +
    (cues.casual && CASUAL_KINDS.has(kind) ? 2 : 0) +
    (cues.dressy && DRESSY_KINDS.has(kind) ? 2 : 0) +
    (cues.warm && WARM_KINDS.has(kind) ? 2 : 0)
  );
}

function buildOutfitExplanation(
  cues: PromptCues,
  pieces: readonly WardrobeOutfitPiece[],
): string {
  for (const piece of pieces) {
    const color = matchingPieceColor(cues, piece);
    if (color) return `${piece.title} matches the ${color} color cue.`;
  }
  if (cues.dressy)
    return "Chosen from garment types that may suit dinner or a dressier occasion.";
  if (cues.casual)
    return "Chosen from garment types that may suit a casual occasion.";
  if (cues.warm) return "Chosen from garment types that may suit warm weather.";
  if (cues.flatOnly && pieces.some((p) => slotOf(p) === "shoes"))
    return "The footwear is labeled or described as a flat style.";
  return "";
}

function outfitGapsForPieces(pieces: readonly WardrobeOutfitPiece[]): string[] {
  const slots = new Set(pieces.map(slotOf));
  const gaps: string[] = [];
  if (!slots.has("onePiece")) {
    if (!slots.has("top")) gaps.push("No top in this pairing.");
    if (!slots.has("bottom"))
      gaps.push("Choose pants, shorts or a skirt to go with this.");
  }
  if (!slots.has("shoes")) gaps.push("No footwear in this pairing.");
  return gaps;
}

const compareByTitle = (
  left: WardrobeOutfitPiece,
  right: WardrobeOutfitPiece,
): number =>
  TITLE_COLLATOR.compare(left.title, right.title) ||
  left.productId.localeCompare(right.productId);

function eligiblePiecesFor(
  pieces: readonly WardrobeOutfitPiece[],
  cues: PromptCues,
  excludedIds: ReadonlySet<string>,
): WardrobeOutfitPiece[] {
  const seen = new Set<string>();
  return pieces.filter((piece) => {
    if (
      piece.availableQuantity < 1 ||
      slotOf(piece) === null ||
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
  const ranked = pieces
    .flatMap((piece) => {
      const slot = slotOf(piece);
      return slot ? [{ piece, slot, score: scorePiece(cues, piece) }] : [];
    })
    .toSorted((a, b) => b.score - a.score || compareByTitle(a.piece, b.piece));
  const groups = new Map<WardrobeOutfitSlot, WardrobeOutfitPiece[]>();
  for (const entry of ranked) {
    const existing = groups.get(entry.slot);
    if (existing) existing.push(entry.piece);
    else groups.set(entry.slot, [entry.piece]);
  }
  return groups;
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
      .map((p) => p.color?.trim().toLowerCase())
      .filter((c): c is string => Boolean(c) && !NEUTRAL_COLORS.has(c!)),
  );
  const base = ordered.reduce(
    (sum, p) => sum + (scores.get(p.productId) ?? 0),
    0,
  );
  return base + (accents.size <= 1 ? 1 : 0);
}

function collectShapeCombinations(
  shape: readonly WardrobeOutfitSlot[],
  anchor: WardrobeOutfitPiece | undefined,
  ranks: ReadonlyMap<WardrobeOutfitSlot, WardrobeOutfitPiece[]>,
  scores: ReadonlyMap<string, number>,
): OutfitCombination[] {
  const anchorSlot = anchor ? slotOf(anchor) : null;
  const anchorAdds = anchorSlot === "outerwear" || anchorSlot === "accessory";
  if (anchorSlot && !shape.includes(anchorSlot) && !anchorAdds) return [];

  const groups: WardrobeOutfitPiece[][] = [];
  for (const slot of shape) {
    if (anchor && anchorSlot === slot) groups.push([anchor]);
    else {
      const ranked = ranks.get(slot);
      if (ranked?.length) groups.push(ranked.slice(0, 12));
    }
  }
  if (groups.length + (anchorAdds ? 1 : 0) < 2) return [];

  let sets: WardrobeOutfitPiece[][] = [[]];
  for (const group of groups) {
    sets = sets.flatMap((prefix) => group.map((item) => [...prefix, item]));
  }
  const missingCount = shape.length - groups.length;
  return sets.map((set) => {
    const ordered = anchor
      ? [anchor, ...set.filter((p) => p.productId !== anchor.productId)]
      : set;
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
  const ranked = [...combinations].sort(
    (a, b) => a.missingCount - b.missingCount || b.score - a.score,
  );
  const best = ranked[0];
  if (!best) return [];

  const seen = new Set<string>();
  const outfits: WardrobeOutfit[] = [];
  for (const combo of ranked) {
    if (combo.missingCount !== best.missingCount) continue;
    const id = combo.pieces
      .map((p) => p.productId)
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

function prepareOutfitContext(params: OutfitQuery) {
  const cues = parsePromptCues(params.prompt ?? "", params.photoColor);
  const excludedIds = new Set(params.excludedProductIds ?? []);
  const availableSlotted = new Set(
    params.pieces
      .filter(
        (p) =>
          p.availableQuantity >= 1 &&
          slotOf(p) !== null &&
          !excludedIds.has(p.productId),
      )
      .map((p) => p.productId),
  );
  const eligible = eligiblePiecesFor(params.pieces, cues, excludedIds);
  const anchor = params.anchorProductId
    ? eligible.find((p) => p.productId === params.anchorProductId)
    : undefined;
  return {
    cues,
    eligible,
    anchor,
    excludedByPromptCount: Math.max(0, availableSlotted.size - eligible.length),
  };
}

/** Deterministic outfit matcher replacing Swift's `WardrobeOutfitMatching.make`. */
export function matchWardrobeOutfits(params: OutfitQuery): {
  outfits: WardrobeOutfit[];
  eligible: WardrobeOutfitPiece[];
  excludedByPromptCount: number;
} {
  const { cues, eligible, anchor, excludedByPromptCount } =
    prepareOutfitContext(params);
  if (params.anchorProductId && !anchor) {
    return { outfits: [], eligible, excludedByPromptCount };
  }
  const ranks = rankedBySlot(eligible, cues);
  const scores = new Map(
    eligible.map((p) => [p.productId, scorePiece(cues, p)]),
  );
  const shapes: ReadonlyArray<readonly WardrobeOutfitSlot[]> = [
    ["top", "bottom", "shoes"],
    ["onePiece", "shoes"],
  ];
  const combinations = shapes.flatMap((shape) =>
    collectShapeCombinations(shape, anchor, ranks, scores),
  );
  return {
    outfits: pickTopOutfits(combinations, cues),
    eligible,
    excludedByPromptCount,
  };
}

export function outfitAlternativesFor(
  params: Omit<OutfitQuery, "photoColor"> & {
    replaceProductId: string;
    outfitProductIds: readonly string[];
  },
): WardrobeOutfitPiece[] {
  if (params.replaceProductId === params.anchorProductId) return [];
  const target = params.pieces.find(
    (p) => p.productId === params.replaceProductId,
  );
  const targetSlot = target ? slotOf(target) : null;
  if (!targetSlot) return [];
  const cues = parsePromptCues(params.prompt ?? "");
  const excluded = new Set([
    ...params.outfitProductIds,
    ...(params.excludedProductIds ?? []),
  ]);
  return eligiblePiecesFor(params.pieces, cues, excluded)
    .filter((p) => slotOf(p) === targetSlot)
    .toSorted(compareByTitle);
}

/** Slot-cycled candidate list capped at 80 for hosted AI styling. */
export function selectHostedOutfitCandidates(
  params: OutfitQuery,
): WardrobeOutfitPiece[] {
  const { cues, eligible, anchor } = prepareOutfitContext(params);
  if (params.anchorProductId && !anchor) return [];
  const nonAnchor = eligible.filter(
    (p) => p.productId !== params.anchorProductId,
  );
  const ranks = rankedBySlot(nonAnchor, cues);
  const maxDepth = Math.max(0, ...[...ranks.values()].map((g) => g.length));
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
