import type { DecisionStep } from "@cubby/schemas/decision-step";
import type { ProductImagePurpose } from "@cubby/schemas/image-summary";
import type { PhotoFieldCrossCheck } from "@cubby/schemas/photo-import-run";
import type { ProductVariantComparison } from "@cubby/schemas/product-variant-comparison";

import {
  compareNormalizedSize,
  extractSizeFromText,
  normalizeColorValue,
  normalizeSizeValue,
} from "~/domains/product/server/repo/proven-identity";

/** Correctness preserves width letters, size numerals and fractions unlike retrieval. */
export function correctnessTokens(value: string): string[] {
  return [
    ...new Set(
      value.toLowerCase().match(/[\p{L}\p{N}]+(?:[./-][\p{L}\p{N}]+)*/gu) ?? [],
    ),
  ];
}

type Mark = PhotoFieldCrossCheck["mark"];
type PrintedTerm = {
  kind: "number" | "apparel" | "width" | "color" | "identifier";
  key: string;
  printed: string;
};

// Only these structural label terms may propose a correction. Arbitrary OCR words,
// materials, gender, provenance and label boilerplate are never name additions.
const colors = new Set(
  "black white beige blue red green yellow orange purple pink brown gray grey navy tan cream ivory gold silver maroon burgundy olive teal turquoise violet indigo magenta cyan khaki coral lavender charcoal camel peach".split(
    " ",
  ),
);

function comparisonKey(value: string): string {
  return value
    .toLowerCase()
    .replaceAll("½", ".5")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

const CARE_WORD =
  /\b(?:(?:hand|machine|cold|warm)?[ -]?wash(?:able)?|iron|bleach|tumble|dry|rinse|spin)\b/i;

/** Percentages, wash temperatures and short style numbers are never sizes. */
export function withoutLabelNumbers(value: string): string {
  return value
    .replace(/\b\d+(?:\.\d+)?\s*%/g, " ")
    .replace(
      /\b\d+(?:\.\d+)?\s*(?:[°º˚]|deg(?:rees?)?)\s*[CF]?(?![a-z])/gi,
      " ",
    )
    .replace(
      /\b(?:RN|CA|style|art(?:icle)?|lot)\b[ \t]*(?:no\.?|number)?[ \t]*[:#.-]?[ \t]*\d{1,3}(?![\w.-])/gi,
      " ",
    )
    .split(/(\n|[,;|·•])/)
    .map((part) =>
      CARE_WORD.test(part) && !/\b(?:size|sz)\b/i.test(part)
        ? part.replace(/\b\d{1,3}\s*[CF]?\b/gi, " ")
        : part,
    )
    .join("");
}

export type SizeReading = ReturnType<typeof normalizeSizeValue>;
const ALPHA_SIZE = /^(?:x{0,3}[sl]|m|os)$/;
const ALPHA_TOKEN =
  "(?:extra[ -]){0,2}(?:small|large)|x{1,3}-?(?:small|large)|medium|one[ -]size|osfa|[2-3]x[sl]|x{0,3}[sl]|med|sm|lg|m|os";
const NUMBER_TOKEN = "\\d{1,3}(?:\\.\\d+)?";

const WIDTH_TOKEN =
  "(?:extra\\s+wide|x[-\\s]?wide|wide|narrow|regular|2e|4e|eeee|ee|[mdbwnc]|e)";

/** A size approval can compare: letter, number (with optional width), or waist by length. */
function comparableSize(raw: string, system?: string | null) {
  const reading = normalizeSizeValue(
    raw
      .trim()
      // "X-Large" is XL; the hyphens left join words, as in "one-size".
      .replace(/^(x{1,3})-?(s|l)(?:mall|arge)$/i, "$1$2")
      .replace(/^3xs$/i, "xxxs")
      .replace(/-/g, " "),
    system,
  );
  if (
    !reading.size ||
    !(
      ALPHA_SIZE.test(reading.size) ||
      /^[\d.]+(?:x\d+)?(?:\s+(?:wide|narrow|ee|4e|[bce]))?$/.test(reading.size)
    )
  )
    return [];
  // Waist by length is inches whatever region was saved with it, and
  // "numeric" names no region that a printed one could disagree with.
  const sizeSystem = /^\d+x\d+$/.test(reading.size)
    ? "waist"
    : reading.sizeSystem === "numeric"
      ? null
      : reading.sizeSystem;
  return [{ size: reading.size, sizeSystem }];
}

export function savedSizes(
  size: string,
  system?: string | null,
): SizeReading[] {
  const parts = size.split("/").flatMap((part) => comparableSize(part.trim()));
  // "M/L" is one dual size; "32/30" is a waist and length.
  return parts.length > 1 && parts.every((part) => ALPHA_SIZE.test(part.size))
    ? parts
    : comparableSize(size, system);
}

/**
 * Sizes printed clearly enough to contradict a saved one: "size M", "US 9",
 * "W32 L30", or a letter size standing alone. `explicitOnly` skips the last
 * form, since a graphic on the item itself can be a lone letter.
 */
export function readPrintedSizes(
  text: string,
  explicitOnly = false,
): SizeReading[] {
  const cleaned = withoutLabelNumbers(
    text.replace(/(\d)(?:\s*½|\s+1\/2(?!\d))/g, "$1.5"),
  );
  const raw = [
    ...cleaned.matchAll(
      new RegExp(
        `\\b(?:size|sz)\\s*[:#-]?\\s*(?:(?:us\\s+[wm]|us|eu|it|fr|au|de|uk|jp)\\s+(?=[a-z]))?((?:(?:us\\s+[wm]|us|eu|it|fr|au|de|uk|jp)\\s*)?${NUMBER_TOKEN}(?:\\s*[x×/]\\s*\\d{2})?(?:\\s*${WIDTH_TOKEN})?|${ALPHA_TOKEN})(?![\\w/-]|\\.\\d|['’]\\w)(?!\\s*\\b(?:extra\\s+wide|x[-\\s]?wide|wide|narrow|regular|2e|4e|eeee|ee)\\b)`,
        "gi",
      ),
    ),
    ...cleaned.matchAll(
      new RegExp(
        `\\b((?:us\\s+[wm]|us|eu|it|fr|au|de|uk|jp)\\s*[:#-]?\\s*${NUMBER_TOKEN}(?:\\s*${WIDTH_TOKEN})?)(?![\\w/-]|\\.\\d)(?!\\s*\\b(?:extra\\s+wide|x[-\\s]?wide|wide|narrow|regular|2e|4e|eeee|ee)\\b)`,
        "gi",
      ),
    ),
    ...cleaned.matchAll(/\b(w\s?\d{2}\s*[x×/ ]\s*l\s?\d{2})\b/gi),
  ].map((match) => match[1]!);
  if (!explicitOnly)
    // L/S, S/S, S/N and M/N abbreviate sleeves and numbers, not dual sizes.
    for (const line of cleaned
      .replace(/(?<![\w/])[lms]\/[ns](?![\w/])/gi, " ")
      .split(/[\n,;|·•]/)) {
      const whole = line.trim();
      if (/^\d{2}\s*[x×/]\s*\d{2}$/.test(whole)) raw.push(whole);
      for (const part of whole.split("/")) {
        const label = part.trim().replace(/^(?:us|eu|uk|jp)\s+(?=[a-z])/i, "");
        if (
          new RegExp(
            `^(?:${ALPHA_TOKEN}|\\d{1,2}(?:\\.5)?\\s*(?:[mdw]|e{1,3}))$`,
            "i",
          ).test(label)
        )
          raw.push(label);
      }
    }
  const readings = raw.flatMap((value) =>
    comparableSize(value.replace(/([wl])\s(?=\d)/gi, "$1")),
  );
  return readings.filter(
    (reading, index) =>
      readings.findIndex(
        (other) =>
          other.size === reading.size &&
          other.sizeSystem === reading.sizeSystem,
      ) === index,
  );
}

type SizeRelation = "same" | "different" | "unknown";

/** Letter and number sizes never contradict each other; neither do a waist and its own waist-by-length. */
export function relateSizes(
  first: readonly SizeReading[],
  second: readonly SizeReading[],
): SizeRelation {
  const relations = first.flatMap((a) =>
    second.map((b): SizeRelation => {
      const [left, right] = [a.size!, b.size!];
      if (ALPHA_SIZE.test(left) !== ALPHA_SIZE.test(right)) return "unknown";
      // US trousers are numbered by waist inches, so "US 32" is a 32 waist.
      if (
        left === right &&
        [a, b].some((size) => size.sizeSystem === "waist") &&
        [a, b].some((size) => size.sizeSystem === "us")
      )
        return "same";
      if (left.includes("x") !== right.includes("x"))
        return !ALPHA_SIZE.test(left) &&
          left.split("x")[0] === right.split("x")[0]
          ? "unknown"
          : compareNormalizedSize(a, b);
      return compareNormalizedSize(a, b);
    }),
  );
  return relations.includes("same")
    ? "same"
    : relations.includes("different")
      ? "different"
      : "unknown";
}

function sizeText({ size, sizeSystem }: SizeReading): string {
  if (ALPHA_SIZE.test(size!)) return size!.toUpperCase();
  if (sizeSystem === "us_w") return `US W ${size}`;
  if (sizeSystem === "us_m") return `US M ${size}`;
  return sizeSystem &&
    ["us", "eu", "it", "fr", "au", "de", "uk", "jp", "cm"].includes(sizeSystem)
    ? `${sizeSystem.toUpperCase()} ${size}`
    : size!;
}
const sizeList = (sizes: readonly SizeReading[]) =>
  [...new Set(sizes.map(sizeText))].sort().join(", ");

export type SavedSize = {
  name: string;
  size?: string | null;
  sizeSystem?: string | null;
};
export type PrintedPhoto = { purpose: ProductImagePurpose; text: string };

/**
 * Why the size approval would save cannot be right, or null. Reads the saved
 * field; the name stands in only when that field is empty, so a rename never
 * clears a contradiction. Photos are compared one by one, so two garments'
 * labels in one group conflict even when one of them matches.
 */
export function photoSizeConflict(
  saved: SavedSize,
  photos: readonly PrintedPhoto[],
): string | null {
  const nameSize = saved.size?.trim()
    ? null
    : extractSizeFromText(withoutLabelNumbers(saved.name));
  const expected = saved.size?.trim()
    ? savedSizes(saved.size, saved.sizeSystem)
    : nameSize?.size
      ? comparableSize(nameSize.size, nameSize.sizeSystem)
      : [];
  const printed = photos
    .map((photo) => readPrintedSizes(photo.text, photo.purpose !== "label"))
    .filter((sizes) => sizes.length > 0);
  if (expected.length) {
    const wrong = printed.filter(
      (sizes) => relateSizes(sizes, expected) === "different",
    );
    return wrong.length
      ? `Size ${sizeList(expected)} conflicts with the label (${sizeList(wrong.flat())})`
      : null;
  }
  return printed.some((sizes) =>
    printed.some((other) => relateSizes(sizes, other) === "different"),
  )
    ? `Labels show different sizes (${sizeList(printed.flat())})`
    : null;
}

/** A member settled this exact contradiction for this group. */
export const sizeConflictSettled = (
  conflict: string,
  groupKey: string,
  resolved:
    | readonly { reason: string; groupKey?: string | undefined }[]
    | undefined,
): boolean =>
  Boolean(
    resolved?.some(
      (entry) => entry.groupKey === groupKey && entry.reason === conflict,
    ),
  );

/** Text legible on a photo: device OCR plus label readings from its description. */
export function printedPhotoText(photo: {
  recognizedText: string | null;
  descriptionEvidence?:
    | { claims: readonly { text: string; evidenceKind: string }[] }
    | null
    | undefined;
}): string {
  return [
    photo.recognizedText ?? "",
    ...(photo.descriptionEvidence?.claims ?? []).flatMap((claim) =>
      claim.evidenceKind === "visual" ? [] : [claim.text],
    ),
  ]
    .filter(Boolean)
    .join("\n");
}

function printedTerms(value: string): PrintedTerm[] {
  const text = withoutLabelNumbers(value)
    .replace(/\b(?:men['’]?s|women['’]?s|male|female|unisex)\b/gi, " ")
    .replace(/made[ \t]+in[ \t]+[\p{L} \t]+/giu, " ")
    .replace(/\b\d+(?:\.\d+)?\s*%/g, " ");
  const terms: PrintedTerm[] = [];
  const numericSpans: { start: number; end: number }[] = [];
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}.-])(?:(?:US|EU|UK|SIZE)\s*[:.-]?\s*)?(\d{1,3}(?:\.\d+|½)?(?:\s*[x×]\s*\d{1,3})?)(?:\s*([MWD]))?(?![\p{L}\p{N}]|\.\d)/giu,
  )) {
    const width = match[2]?.toUpperCase();
    terms.push({
      kind: "number",
      key: match[1]!
        .replaceAll("½", ".5")
        .replace(/[\s×]/g, (part) => (part === "×" ? "x" : ""))
        .toLowerCase(),
      printed:
        width && width !== "M" ? match[0].slice(0, -1).trim() : match[0].trim(),
    });
    if (width && width !== "M")
      terms.push({
        kind: "width",
        key: width.toLowerCase(),
        printed: match[2]!,
      });
    numericSpans.push({
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  for (const match of text.matchAll(
    /(?<![\p{L}\p{N}])[\p{L}\p{N}]+(?:[./-][\p{L}\p{N}]+)*(?![\p{L}\p{N}])/gu,
  )) {
    if (
      numericSpans.some(
        (span) =>
          match.index < span.end && match.index + match[0].length > span.start,
      )
    )
      continue;
    const printed = match[0];
    const key = printed.toLowerCase();
    if (/^(?:xxs|xs|s|m|l|xl|xxl|xxxl)$/.test(key))
      terms.push({ kind: "apparel", key, printed });
    else if (/^[wd]$/.test(key)) terms.push({ kind: "width", key, printed });
    else if (
      comparisonKey(printed).length >= 5 &&
      /\p{L}/u.test(printed) &&
      /\d/.test(printed)
    )
      terms.push({ kind: "identifier", key: comparisonKey(printed), printed });
    else
      for (const word of printed.match(/[\p{L}]+/gu) ?? []) {
        const color = word.toLowerCase();
        if (colors.has(color))
          terms.push({
            kind: "color",
            key: color === "grey" ? "gray" : color,
            printed: word,
          });
      }
  }
  return terms.filter(
    (term, index) =>
      terms.findIndex(
        (other) => other.kind === term.kind && other.key === term.key,
      ) === index,
  );
}

function sameTerm(first: PrintedTerm, second: PrintedTerm): boolean {
  return first.kind === second.kind && first.key === second.key;
}

function aggregateMark(tokens: PhotoFieldCrossCheck["tokens"]): Mark {
  if (tokens.some((token) => token.mark === "disagree-or-missing"))
    return "disagree-or-missing";
  return tokens.length && tokens.every((token) => token.mark === "agree")
    ? "agree"
    : "unknown";
}

/** Literal OCR can prove agreement; absent catalog prose is unknown. Model
 * relations remain unverified. Size contradictions never propose a name append. */
export function photoFieldCrossCheck(
  product: {
    name: string;
    brandName?: string | null;
    model?: string | null;
    size?: string | null;
    sizeSystem?: string | null;
    color?: string | null;
    identifiers: readonly string[];
  },
  printedEvidence: readonly string[],
  variant?: ProductVariantComparison,
): PhotoFieldCrossCheck[] {
  const observed = correctnessTokens(printedEvidence.join("\n"));
  const tokenKeys = (text: string) =>
    [text, ...text.split(/[./-]/)].map(comparisonKey);
  const observedKeys = new Set(observed.flatMap(tokenKeys));
  const literalAgrees = (text: string) =>
    observedKeys.has(comparisonKey(text)) ||
    text.split(/[./-]/).every((part) => observedKeys.has(comparisonKey(part)));
  const labelTerms = printedTerms(printedEvidence.join("\n"));
  const productTerms = printedTerms(product.name);
  const sizeKinds = new Set<PrintedTerm["kind"]>([
    "number",
    "apparel",
    "width",
  ]);
  const missingTerms = labelTerms.filter(
    (term) =>
      (sizeKinds.has(term.kind) || term.kind === "color") &&
      !productTerms.some((other) => sameTerm(term, other)),
  );
  // A structured field is what approval saves, so its name needs no copy.
  const structured = {
    size: Boolean(product.size?.trim()),
    color: Boolean(product.color?.trim()),
  };
  const conflictingSize = missingTerms.some(
    (term) =>
      sizeKinds.has(term.kind) &&
      productTerms.some((other) => other.kind === term.kind),
  );
  const missingNameTerms = missingTerms.filter((term) =>
    term.kind === "color"
      ? !structured.color
      : !structured.size && !conflictingSize,
  );
  const nameTokens = correctnessTokens(product.name).map(
    (text): PhotoFieldCrossCheck["tokens"][number] => {
      // A possessive suffix split from a gender word is not a standalone size.
      const terms = printedTerms(text).filter(
        (term) =>
          term.kind !== "identifier" &&
          productTerms.some((other) => sameTerm(term, other)),
      );
      let mark: Mark = literalAgrees(text) ? "agree" : "unknown";
      if (terms.length) {
        if (
          terms.every((term) =>
            labelTerms.some((other) => sameTerm(term, other)),
          )
        )
          mark = "agree";
        else if (
          terms.some(
            (term) =>
              sizeKinds.has(term.kind) &&
              labelTerms.some(
                (other) => other.kind === term.kind && !sameTerm(term, other),
              ),
          )
        )
          mark = "disagree-or-missing";
      }
      return { text, mark };
    },
  );
  for (const term of missingNameTerms) {
    if (!nameTokens.some((token) => token.text === term.key))
      nameTokens.push({ text: term.key, mark: "disagree-or-missing" });
  }
  const result: PhotoFieldCrossCheck[] = [
    {
      field: "name",
      source: "deterministic",
      mark: aggregateMark(nameTokens),
      tokens: nameTokens,
      labelValue:
        [
          // Size and colour words have their own rows; repeating them here
          // makes a lone "9" look like name evidence.
          ...nameTokens
            .filter(
              (token) =>
                token.mark === "agree" &&
                !printedTerms(token.text).some(
                  (term) => sizeKinds.has(term.kind) || term.kind === "color",
                ),
            )
            .map((token) => token.text),
          ...missingNameTerms.map((term) => term.printed),
        ].join(" ") || null,
      productValue: product.name,
      suggestion: missingNameTerms[0]
        ? { kind: "add_to_name", value: missingNameTerms[0].printed }
        : null,
    },
  ];
  for (const field of ["brandName", "model"] as const) {
    const value = product[field] ?? null;
    const tokens = correctnessTokens(value ?? "").map((text) => ({
      text,
      mark: literalAgrees(text) ? ("agree" as const) : ("unknown" as const),
    }));
    result.push({
      field,
      source: "deterministic",
      mark: aggregateMark(tokens),
      tokens,
      labelValue:
        observed
          .filter((text) =>
            tokens.some(
              (token) =>
                token.mark === "agree" &&
                tokenKeys(text).some((key) =>
                  tokenKeys(token.text).includes(key),
                ),
            ),
          )
          .join(" ") || null,
      productValue: value,
      suggestion: null,
    });
  }
  const knownCodes = new Set(
    [product.model ?? "", ...product.identifiers].map(comparisonKey),
  );
  const missingCodes = labelTerms.filter(
    (term) => term.kind === "identifier" && !knownCodes.has(term.key),
  );
  const identifierTokens: PhotoFieldCrossCheck["tokens"] =
    product.identifiers.map((text) => ({
      text,
      mark: observedKeys.has(comparisonKey(text)) ? "agree" : "unknown",
    }));
  for (const term of missingCodes)
    identifierTokens.push({ text: term.printed, mark: "disagree-or-missing" });
  result.push({
    field: "identifiers",
    source: "deterministic",
    mark: aggregateMark(identifierTokens),
    tokens: identifierTokens,
    labelValue:
      labelTerms
        .filter(
          (term) =>
            term.kind === "identifier" &&
            (missingCodes.includes(term) ||
              product.identifiers.some(
                (identifier) => comparisonKey(identifier) === term.key,
              )),
        )
        .map((term) => term.printed)
        .join(" / ") || null,
    productValue: product.identifiers.join(" / ") || null,
    // OCR establishes the code, not its issuer or whether it is a model,
    // style, or exact-variant identifier. Keep it as evidence until classified.
    suggestion: null,
  });
  for (const field of ["color", "size"] as const) {
    const applies = (term: PrintedTerm) =>
      field === "color" ? term.kind === "color" : sizeKinds.has(term.kind);
    const label = labelTerms.filter(applies);
    if (structured[field]) {
      result.push(
        field === "size"
          ? structuredSizeCheck(product, printedEvidence, label, variant)
          : structuredColorCheck(product.color!, printedEvidence, variant),
      );
      continue;
    }
    const catalog = productTerms.filter(applies);
    const missing = label.filter(
      (term) => !catalog.some((other) => sameTerm(term, other)),
    );
    result.push({
      field,
      source: label.length ? "deterministic" : "model",
      mark: label.length
        ? missing.length
          ? "disagree-or-missing"
          : "agree"
        : variant?.[field].relation === "different"
          ? "disagree-or-missing"
          : "unknown",
      tokens: label.map((term) => ({
        text: term.printed,
        mark: catalog.some((other) => sameTerm(term, other))
          ? "agree"
          : "disagree-or-missing",
      })),
      labelValue: label.map((term) => term.printed).join(" / ") || null,
      productValue:
        catalog
          .map((term) => (sizeKinds.has(term.kind) ? term.key : term.printed))
          .join(" / ") || null,
      suggestion:
        missing[0] && !(field === "size" && conflictingSize)
          ? { kind: "add_to_name", value: missing[0].printed }
          : null,
    });
  }
  return result;
}

function structuredCheck(
  field: "size" | "color",
  relation: SizeRelation,
  printed: readonly { text: string; relation: SizeRelation }[],
  productValue: string,
  variant: ProductVariantComparison | undefined,
): PhotoFieldCrossCheck {
  const markOf = (value: SizeRelation): Mark =>
    value === "same"
      ? "agree"
      : value === "different"
        ? "disagree-or-missing"
        : "unknown";
  return {
    field,
    source: printed.length ? "deterministic" : "model",
    mark: markOf(
      printed.length
        ? relation
        : variant?.[field].relation === "different"
          ? "different"
          : "unknown",
    ),
    tokens: printed.map((entry) => ({
      text: entry.text,
      mark: markOf(entry.relation),
    })),
    labelValue: printed.map((entry) => entry.text).join(" / ") || null,
    productValue,
    suggestion: null,
  };
}

function structuredSizeCheck(
  product: { size?: string | null; sizeSystem?: string | null },
  printedEvidence: readonly string[],
  looseTerms: readonly PrintedTerm[],
  variant: ProductVariantComparison | undefined,
): PhotoFieldCrossCheck {
  const size = product.size!.trim();
  const system = product.sizeSystem?.trim();
  const saved = savedSizes(size, system);
  const photos = printedEvidence
    .map((text) => readPrintedSizes(text))
    .filter((sizes) => sizes.length > 0);
  const relations = photos.map((sizes) => relateSizes(sizes, saved));
  const readings = photos.flat().map((reading) => ({
    text: sizeText(reading),
    relation: relateSizes([reading], saved),
  }));
  // A bare number can confirm the saved size, never contradict it.
  const loose = readings.length
    ? []
    : looseTerms
        .filter(
          (term) => relateSizes(comparableSize(term.printed), saved) === "same",
        )
        .map((term) => ({ text: term.printed, relation: "same" as const }));
  const printed = [...readings, ...loose];
  return structuredCheck(
    "size",
    relations.includes("different")
      ? "different"
      : printed.some((entry) => entry.relation === "same")
        ? "same"
        : "unknown",
    printed.filter(
      (entry, index) =>
        printed.findIndex((other) => other.text === entry.text) === index,
    ),
    system ? `${system} ${size}` : size,
    variant,
  );
}

function structuredColorCheck(
  color: string,
  printedEvidence: readonly string[],
  variant: ProductVariantComparison | undefined,
): PhotoFieldCrossCheck {
  const text = printedEvidence.join("\n");
  // A retailer colorway ("Midnight") agrees when the label prints it.
  const phraseKey = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const phrase = phraseKey(color);
  const colorway =
    phrase.length > 0 &&
    printedEvidence.some((entry) =>
      ` ${phraseKey(entry)} `.includes(` ${phrase} `),
    );
  const saved = normalizeColorValue(color).tokens;
  const comparable = [...saved].some((token) => colors.has(token));
  const printed = colorway
    ? [{ text: color.trim(), relation: "same" as const }]
    : printedTerms(text)
        .filter((term) => term.kind === "color")
        .map((term) => ({
          text: term.printed,
          relation: saved.has(term.key)
            ? ("same" as const)
            : comparable
              ? ("different" as const)
              : ("unknown" as const),
        }));
  return structuredCheck(
    "color",
    printed.some((entry) => entry.relation === "same")
      ? "same"
      : printed.some((entry) => entry.relation === "different")
        ? "different"
        : "unknown",
    printed,
    color.trim(),
    variant,
  );
}

type StockOwner = { ownershipMode: string; ownerLedgerPartyId: string | null };
type StagedStock = {
  locationId: string;
  quantity: number;
  mode?: "create" | "add" | "move" | undefined;
  existingEntryId?: string | undefined;
  anotherCopy?: boolean | undefined;
  /** The owner the reviewer named; absent keeps a chosen entry's owner. */
  owner?: StockOwner | null | undefined;
};
export type CountedStock = StockOwner & {
  id: string;
  locationId: string;
  locationName: string;
  /** Null when the entry is not a whole `each` count. */
  quantity: number | null;
  /** The Product is expected to exist once, so stock can only move. */
  oneOfAKind: boolean;
};

/**
 * Why a staged receive or move cannot be applied to the Product's live stock,
 * or null. The review page and the locked commit both use this rule.
 */
export function photoStockBlock(
  inventory: StagedStock,
  stock: readonly CountedStock[],
): string | null {
  const targeted = inventory.mode === "add" || inventory.mode === "move";
  const entry = targeted
    ? stock.find((row) => row.id === inventory.existingEntryId)
    : undefined;
  if (targeted && !entry)
    return "The chosen inventory entry is no longer in stock for this Product; choose again";
  if (entry && entry.quantity === null)
    return "The chosen inventory entry must be counted in whole items";
  if (
    entry &&
    inventory.owner &&
    (entry.ownershipMode !== inventory.owner.ownershipMode ||
      entry.ownerLedgerPartyId !== inventory.owner.ownerLedgerPartyId)
  )
    return `The chosen inventory entry in ${entry.locationName} has a different owner; choose that entry again to keep its owner`;
  const here = stock.find((row) => row.locationId === inventory.locationId);
  if (inventory.mode === "move") {
    if (entry!.locationId === inventory.locationId)
      return `Already stored in ${entry!.locationName}; mark it already counted`;
    if (here)
      return `This Product already has stock in ${here.locationName}; combine those entries in Inventory first`;
    return entry!.quantity === inventory.quantity
      ? null
      : `The entry being moved counts ${entry!.quantity}, not ${inventory.quantity}; review the move`;
  }
  if (entry && entry.locationId !== inventory.locationId)
    return `The chosen inventory entry is now in ${entry.locationName}; choose where to add this copy again`;
  if (!stock.length) return null;
  if (stock.some((row) => row.oneOfAKind))
    return `This one-of-a-kind Product is already stocked in ${stock[0]!.locationName}. Choose already counted or moved`;
  if (!inventory.anotherCopy)
    return `This Product is already stocked in ${[...new Set(stock.map((row) => row.locationName))].join(", ")}. Choose already counted, moved, or another copy`;
  if (inventory.mode !== "add" && here)
    return `This Product is already stocked in ${here.locationName}; add to that entry instead`;
  return null;
}

/** The retired UI default was never an agent-raised concern. */
export function effectivePhotoGroupConcern(
  reason: string | null | undefined,
): string | null {
  return reason === "Confirm the observed identity before applying this group"
    ? null
    : (reason ?? null);
}

type StockDestination = {
  locationName: string;
  quantity: number;
  mode?: "create" | "add" | "move" | undefined;
};

/** A loose label cannot become a new Product. */
export const LABEL_ONLY =
  "Only label photos here; add a photo of the item or move the label to its item";

/** Server policy: model inference never gates apply; retained image processing does. */
export function photoGroupSteps(input: {
  state: "proposed" | "committed" | "discarded";
  runStatus: string;
  kind: "create" | "existing";
  productName: string | null;
  productMissing: boolean;
  imageCount: number;
  skipCount: number;
  concern: string | null;
  sizeConflict: string | null;
  /** Every attached photo is a label, so nothing shows the item itself. */
  labelOnly: boolean;
  /** `photoStockBlock` for the staged inventory. */
  stockBlock: string | null;
  stockIntent: string;
  inventoryMissing: boolean;
  /** Receive destination, so the folded step says where stock lands. */
  destination?: StockDestination | null;
  descriptionBlocked: boolean;
}) {
  const settled = input.state !== "proposed";
  const skipOnly = input.imageCount === 0 && input.skipCount > 0;
  const productBlock = input.productMissing ? "Choose a live Product" : null;
  const identityBlock = input.descriptionBlocked
    ? "AI description is still processing or needs retry"
    : (input.concern ??
      input.sizeConflict ??
      (input.labelOnly && input.kind === "create" ? LABEL_ONLY : null));
  const inventoryBlock =
    input.stockIntent === "receive" && input.inventoryMissing
      ? "Choose a storage location before adding this item to inventory"
      : input.stockIntent === "receive"
        ? input.stockBlock
        : null;
  const blockedReason = settled
    ? null
    : !["running", "needs_review"].includes(input.runStatus)
      ? `Run is ${input.runStatus}`
      : !input.imageCount && !input.skipCount
        ? "Every photo was deleted; remove this group"
        : skipOnly
          ? null
          : (productBlock ?? identityBlock ?? inventoryBlock);
  const action = input.kind === "create" ? "create" : "link";
  const steps: DecisionStep[] = [
    {
      key: "product",
      label: "Product",
      status: productBlock ? "needs_input" : "done",
      summary: input.productName,
      action,
      blockedReason: null,
    },
    {
      key: "identity",
      label: input.kind === "existing" ? "Right one?" : "Details",
      status: productBlock ? "blocked" : identityBlock ? "needs_input" : "done",
      summary: identityBlock,
      action: input.kind === "create" ? "create" : "change",
      blockedReason: productBlock,
    },
    {
      key: "ownership",
      label: "Inventory",
      status:
        productBlock || identityBlock
          ? "blocked"
          : inventoryBlock
            ? "needs_input"
            : "done",
      summary: stockSummary(input.stockIntent, input.destination ?? null),
      action: input.stockIntent === "receive" ? "create" : null,
      blockedReason: productBlock ?? identityBlock,
    },
  ];
  if (settled)
    for (const step of steps) {
      step.status = "done";
      step.blockedReason = null;
    }
  else if (skipOnly)
    for (const step of steps.slice(0, 3)) {
      step.status = "not_needed";
      step.blockedReason = null;
    }
  return { steps, blockedReason };
}

function stockSummary(
  stockIntent: string,
  destination: StockDestination | null,
): string {
  if (stockIntent === "receive")
    return destination
      ? `${destination.mode === "move" ? "Move" : "Add"} ${destination.quantity} to ${destination.locationName}`
      : "Add to inventory · choose a location";
  return "Reference photo only · no stock change";
}
