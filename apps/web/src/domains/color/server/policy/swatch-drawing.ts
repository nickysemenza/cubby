import type { ProductColorDrawing } from "@cubby/schemas/color";
import {
  measuredProductColorFamily,
  standardProductSwatch,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";

import { withoutFinish } from "./finish";

type DrawingWordKind = Exclude<ProductColorDrawing["kind"], "segments">;

export interface DrawingWords {
  readonly kind: DrawingWordKind;
  readonly colors: string[];
}

export type DrawingShade =
  | string
  | { readonly hex: string; readonly family?: ProductColorFamily | null };

const WHITE_HEX = standardProductSwatch("White");
const DARK_HEX = standardProductSwatch("Black");
const ANIMAL_DEFAULT_HEXES: readonly [string, string] = ["#D2A565", "#5B3A22"];
const PRINT_DEFAULT_HEXES: readonly [string, string] = [DARK_HEX, WHITE_HEX];

type Phrase = readonly string[];

interface Token {
  readonly norm: string;
  readonly start: number;
  readonly end: number;
}

interface Span {
  readonly start: number;
  readonly end: number;
}

const CLEAR_PHRASES: readonly Phrase[] = [
  ["crystal", "clear"],
  ["clear"],
  ["translucent"],
  ["transparent"],
];

const RAINBOW_PHRASES: readonly Phrase[] = [
  ["multi", "colored"],
  ["multi", "color"],
  ["multicolored"],
  ["multicolor"],
  ["tri", "colored"],
  ["tri", "color"],
  ["tricolored"],
  ["tricolor"],
  ["assorted", "color"],
  ["assorted"],
  ["color", "vary"],
  ["combo", "color"],
  ["color", "combo"],
  ["rainbow"],
  ["rgbw"],
  ["rgb"],
  ["multi"],
];

type PrintKind = Exclude<DrawingWordKind, "clear" | "rainbow">;

const PRINT_PHRASES: readonly {
  readonly kind: PrintKind;
  readonly phrases: readonly Phrase[];
  readonly trailing?: readonly Phrase[];
}[] = [
  { kind: "leopard", phrases: [["leopard"]] },
  {
    kind: "snake",
    phrases: [
      ["snake", "skin"],
      ["snakeskin"],
      ["python", "skin"],
      ["snake"],
      ["python"],
    ],
  },
  {
    kind: "plaid",
    phrases: [
      ["check", "print"],
      ["check", "pattern"],
      ["plaid"],
      ["gingham"],
      ["grid"],
      ["checkered"],
      ["checked"],
      ["checker"],
      ["checkerboard"],
    ],
    // Bare "check" is a pattern noun only at the end of a segment, never before a color like "Check Red".
    trailing: [["check"]],
  },
  {
    kind: "dots",
    phrases: [
      ["polka", "dot"],
      ["polka", "dotted"],
      ["polkadot"],
      ["polkadotted"],
      ["dot"],
      ["dotted"],
    ],
  },
  {
    kind: "stripe",
    phrases: [
      ["pin", "stripe"],
      ["pin", "striped"],
      ["pinstripe"],
      ["pinstriped"],
      ["stripe"],
      ["striped"],
    ],
  },
];

const PRINT_FILLERS = new Set(["print", "pattern"]);
const SEE_THROUGH_WORDS = new Set(["clear", "translucent", "transparent"]);
const COLOR_SEPARATOR =
  /\s*,\s*(?:and|with)\s+|\s*[/&+,]\s*|(?:\s+|-)w\/\s*|(?:\s+|-)(?:and|with|on)(?:\s+|-)/iu;

/** One normalization for case, accents, plural -s, colour/color and grey/gray. */
function normalizeWord(word: string): string {
  const base = word
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’]/gu, "")
    .replace(/^grey$/u, "gray")
    .replace(/colour/gu, "color");
  if (base === "varies") return "vary";
  return base.length > 3 && base.endsWith("s") && !base.endsWith("ss")
    ? base.slice(0, -1)
    : base;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}'’]+/gu)) {
    const start = match.index;
    const raw = match[0];
    const norm = normalizeWord(raw);
    if (norm) tokens.push({ norm, start, end: start + raw.length });
  }
  return tokens;
}

function matchesPhrase(
  input: string,
  tokens: readonly Token[],
  at: number,
  phrase: Phrase,
): boolean {
  if (at + phrase.length > tokens.length) return false;
  for (let offset = 0; offset < phrase.length; offset++) {
    if (tokens[at + offset]!.norm !== phrase[offset]) return false;
    if (
      offset > 0 &&
      !/^[\s-]+$/u.test(
        input.slice(tokens[at + offset - 1]!.end, tokens[at + offset]!.start),
      )
    ) {
      return false;
    }
  }
  return true;
}

function blankSpans(text: string, spans: readonly Span[]): string {
  if (spans.length === 0) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const span of sorted) {
    if (span.start > cursor) out += text.slice(cursor, span.start);
    out += " ";
    cursor = Math.max(cursor, span.end);
  }
  return out + text.slice(cursor);
}

/**
 * Finishes from `finish.ts` currently include clear/translucent/transparent,
 * which must not be silently dropped when checking non-clear rules.
 */
function isOnlyNonClearFinish(text: string): boolean {
  const tokens = tokenize(text);
  if (tokens.some((token) => SEE_THROUGH_WORDS.has(token.norm))) return false;
  return !/[\p{L}\p{N}]/u.test(withoutFinish(text));
}

function endsPatternSegment(rest: string): boolean {
  const trimmed = rest.trimStart();
  if (!trimmed) return true;
  if (/^[/&+,]|^(?:and|with|on|w\/)(?![\p{L}\p{N}])/iu.test(trimmed))
    return true;
  return isOnlyNonClearFinish(trimmed);
}

function findPhrases(
  input: string,
  tokens: readonly Token[],
  phrases: readonly Phrase[],
  trailing: readonly Phrase[] = [],
): Span[] {
  const spans: Span[] = [];
  for (let i = 0; i < tokens.length;) {
    const matched = phrases.find((phrase) =>
      matchesPhrase(input, tokens, i, phrase),
    );
    if (matched) {
      spans.push({
        start: tokens[i]!.start,
        end: tokens[i + matched.length - 1]!.end,
      });
      i += matched.length;
      continue;
    }
    const trailingMatch = trailing.find(
      (phrase) =>
        matchesPhrase(input, tokens, i, phrase) &&
        endsPatternSegment(input.slice(tokens[i + phrase.length - 1]!.end)),
    );
    if (trailingMatch) {
      spans.push({
        start: tokens[i]!.start,
        end: tokens[i + trailingMatch.length - 1]!.end,
      });
      i += trailingMatch.length;
      continue;
    }
    i++;
  }
  return spans;
}

function matchesWholeName(
  input: string,
  tokens: readonly Token[],
  phrases: readonly Phrase[],
): boolean {
  const spans = findPhrases(input, tokens, phrases);
  if (spans.length === 0) return false;
  let rest = blankSpans(input, spans);
  if (spans.length >= 2) {
    rest = rest.replace(
      /(?<![\p{L}\p{N}])(?:and|with)(?![\p{L}\p{N}])/giu,
      " ",
    );
  }
  return isOnlyNonClearFinish(rest);
}

function cleanColorPart(part: string): string {
  return part
    .replace(/^[\s\-/&+,:]+|[\s\-/&+,:]+$/gu, "")
    .replace(/^(?:and|with|on|w\/)(?![\p{L}\p{N}])[\s-]*/iu, "")
    .replace(/[\s-]*(?<![\p{L}\p{N}])(?:and|with|on|w\/)$/iu, "")
    .replace(/^[\s\-/&+,:]+|[\s\-/&+,:]+$/gu, "")
    .replace(/\s+/gu, " ");
}

function extractColors(
  input: string,
  tokens: readonly Token[],
  matched: readonly Span[],
): string[] {
  const fillerSpans = tokens
    .filter((token) => PRINT_FILLERS.has(token.norm))
    .map(({ start, end }) => ({ start, end }));
  const remainder = blankSpans(input, [...matched, ...fillerSpans]);
  return remainder
    .split(COLOR_SEPARATOR)
    .map(cleanColorPart)
    .filter((part) => /\p{L}/u.test(part) && !isOnlyNonClearFinish(part));
}

/**
 * Reads a see-through, multicolor, or print kind and any remaining color text
 * from a product's color name. Callers must try stored whole-name entries first
 * so maker names like "Snake River Blue" or "Dotted Swiss" win.
 */
export function readDrawingWords(name: string): DrawingWords | null {
  const input = name
    .trim()
    .replace(/\s*\(\d+\)\s*$/u, "")
    .trim();
  if (!input) return null;
  const tokens = tokenize(input);
  if (tokens.length === 0) return null;

  if (matchesWholeName(input, tokens, CLEAR_PHRASES)) {
    return { kind: "clear", colors: [] };
  }
  if (matchesWholeName(input, tokens, RAINBOW_PHRASES)) {
    return { kind: "rainbow", colors: [] };
  }

  for (const rule of PRINT_PHRASES) {
    const matched = findPhrases(input, tokens, rule.phrases, rule.trailing);
    if (matched.length > 0) {
      return {
        kind: rule.kind,
        colors: extractColors(input, tokens, matched),
      };
    }
  }
  return null;
}

function normalizeShade(shade: DrawingShade): {
  readonly hex: string;
  readonly family: ProductColorFamily | null;
} {
  return typeof shade === "string"
    ? { hex: shade, family: null }
    : { hex: shade.hex, family: shade.family ?? null };
}

function defaultSecondHex(
  hex: string,
  family: ProductColorFamily | null,
): string {
  const resolved = family ?? measuredProductColorFamily(hex);
  return resolved === "White" || resolved === "Cream" ? DARK_HEX : WHITE_HEX;
}

function distinctHexes(hexes: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const hex of hexes) {
    const key = hex.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(hex);
  }
  return unique;
}

/**
 * Turns matched drawing words and their resolved shades into a swatch drawing.
 * Returns null if any named color could not be placed so the swatch stays unknown.
 */
export function drawingFor(
  words: DrawingWords,
  shades: readonly (DrawingShade | null | undefined)[],
): ProductColorDrawing | null {
  if (words.kind === "clear" || words.kind === "rainbow") {
    return { kind: words.kind, hexes: [] };
  }
  if (shades.length < words.colors.length) return null;

  const placed: { hex: string; family: ProductColorFamily | null }[] = [];
  for (let i = 0; i < shades.length; i++) {
    const shade = shades[i];
    if (!shade) return null;
    const normalized = normalizeShade(shade);
    if (!normalized.hex) return null;
    placed.push(normalized);
  }

  if (placed.length === 0) {
    const defaults =
      words.kind === "leopard" || words.kind === "snake"
        ? ANIMAL_DEFAULT_HEXES
        : PRINT_DEFAULT_HEXES;
    return { kind: words.kind, hexes: [...defaults] };
  }

  const seen = new Set<string>();
  const unique: { hex: string; family: ProductColorFamily | null }[] = [];
  for (const shade of placed) {
    const key = shade.hex.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(shade);
  }

  if (unique.length === 1) {
    const only = unique[0]!;
    return {
      kind: words.kind,
      hexes: [only.hex, defaultSecondHex(only.hex, only.family)],
    };
  }
  return { kind: words.kind, hexes: [unique[0]!.hex, unique[1]!.hex] };
}

/** A segmented swatch for three or more placed colors, first four distinct. */
export function segmentsDrawing(
  hexes: readonly string[],
): ProductColorDrawing | null {
  const unique = distinctHexes(hexes);
  return unique.length >= 3
    ? { kind: "segments", hexes: unique.slice(0, 4) }
    : null;
}
