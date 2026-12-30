import type { ProductColorDrawing } from "@cubby/schemas/color";
import {
  measuredProductColorFamily,
  standardProductSwatch,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";
import { uniqBy } from "es-toolkit";

import { withoutFinish } from "./finish";

type DrawingWordKind = Exclude<ProductColorDrawing["kind"], "segments">;

export interface DrawingWords {
  readonly kind: DrawingWordKind;
  /** The name without its print words: "Navy / White" of "Navy / White stripe". */
  readonly rest: string;
  /** What directly follows a print noun: "River Blue" of "Snake River Blue". */
  readonly after: string;
}

export interface DrawingShade {
  readonly hex: string;
  readonly family: ProductColorFamily | null;
}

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
      ["check", "mix"],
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

const PRINT_FILLERS = new Set(["print", "pattern", "mix"]);
const SEE_THROUGH_WORDS = new Set(["clear", "translucent", "transparent"]);
const CONNECTOR =
  "(?:[/&+,]|(?<![\\p{L}\\p{N}])(?:w/|(?:and|with|on)(?![\\p{L}\\p{N}])))";
const DOUBLED_CONNECTOR = new RegExp(
  `${CONNECTOR}(?=[\\s-]*${CONNECTOR})`,
  "giu",
);
const DANGLING = new RegExp(
  `^(?:[\\s:-]|${CONNECTOR})+|(?:[\\s:-]|${CONNECTOR})+$`,
  "giu",
);
const SEGMENT_END = new RegExp(`${CONNECTOR}|[()[\\]]`, "iu");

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

/** The name with its print words gone, and no connector left hanging. */
function withoutPrint(
  input: string,
  tokens: readonly Token[],
  matched: readonly Span[],
): string {
  const fillers = tokens.filter(({ norm }) => PRINT_FILLERS.has(norm));
  const rest = blankSpans(input, [...matched, ...fillers])
    .replace(/[([]\s*[)\]]|:/gu, " ")
    .replace(DOUBLED_CONNECTOR, " ")
    .replace(DANGLING, "")
    .replace(/\s+/gu, " ");
  return /\p{L}/u.test(rest) ? rest : "";
}

/**
 * The words a print noun runs into, which may make it part of a maker's name.
 * "Dotted Blue" and "Snake Print Blue" can only be prints.
 */
function wordsAfter(
  input: string,
  tokens: readonly Token[],
  matched: readonly Span[],
): string {
  for (const { end } of matched) {
    const last = tokens.find((token) => token.end === end);
    const next = tokens.find((token) => token.start >= end);
    if (
      last?.norm.endsWith("ed") ||
      [last, next].some((token) => token && PRINT_FILLERS.has(token.norm))
    )
      continue;
    const [segment = ""] = input.slice(end).split(SEGMENT_END, 1);
    const fillers = tokenize(segment).filter(({ norm }) =>
      PRINT_FILLERS.has(norm),
    );
    const words = blankSpans(segment, fillers);
    if (/\p{L}/u.test(words)) return words.replace(DANGLING, "");
  }
  return "";
}

/**
 * Reads a see-through, multicolor, or print kind and any remaining color text
 * from a product's color name. Callers must try stored whole-name entries first
 * so maker names like "Snake River Blue" or "Dotted Swiss" win.
 */
export function readDrawingWords(name: string): DrawingWords | null {
  const input = name
    .trim()
    .replace(/(?:\s*\(\d+\))+\s*$/u, "")
    .trim();
  if (!input) return null;
  const tokens = tokenize(input);
  if (tokens.length === 0) return null;

  if (matchesWholeName(input, tokens, CLEAR_PHRASES)) {
    return { kind: "clear", rest: "", after: "" };
  }
  if (matchesWholeName(input, tokens, RAINBOW_PHRASES)) {
    return { kind: "rainbow", rest: "", after: "" };
  }

  for (const rule of PRINT_PHRASES) {
    const matched = findPhrases(input, tokens, rule.phrases, rule.trailing);
    if (matched.length > 0) {
      return {
        kind: rule.kind,
        rest: withoutPrint(input, tokens, matched),
        after: wordsAfter(input, tokens, matched),
      };
    }
  }
  return null;
}

/** Print, see-through or multicolor words and nothing else: "Dots & Stripes". */
export function isOnlyDrawingWords(name: string): boolean {
  const words = readDrawingWords(name);
  return words !== null && (!words.rest || isOnlyDrawingWords(words.rest));
}

function defaultSecondHex(
  hex: string,
  family: ProductColorFamily | null,
): string {
  const resolved = family ?? measuredProductColorFamily(hex);
  return resolved === "White" || resolved === "Cream" ? DARK_HEX : WHITE_HEX;
}

/**
 * Turns a drawing kind and the shades its name states into a swatch drawing.
 * Returns null if any named color could not be placed so the swatch stays unknown.
 */
export function drawingFor(
  kind: DrawingWordKind,
  shades: readonly (DrawingShade | undefined)[],
): ProductColorDrawing | null {
  if (kind === "clear" || kind === "rainbow") return { kind, hexes: [] };
  const placed = shades.flatMap((shade) => shade ?? []);
  if (placed.length < shades.length) return null;
  const [first, second] = uniqBy(placed, ({ hex }) => hex.toUpperCase());
  if (!first) {
    const defaults =
      kind === "leopard" || kind === "snake"
        ? ANIMAL_DEFAULT_HEXES
        : PRINT_DEFAULT_HEXES;
    return { kind, hexes: [...defaults] };
  }
  return {
    kind,
    hexes: [
      first.hex,
      second?.hex ?? defaultSecondHex(first.hex, first.family),
    ],
  };
}

/** A segmented swatch for three or more placed colors, first four distinct. */
export function segmentsDrawing(
  hexes: readonly string[],
): ProductColorDrawing | null {
  const unique = uniqBy(hexes, (hex) => hex.toUpperCase());
  return unique.length >= 3
    ? { kind: "segments", hexes: unique.slice(0, 4) }
    : null;
}
