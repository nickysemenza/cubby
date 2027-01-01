import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";

import { lineProductName } from "~/domains/purchase-import/server/policy/receipt-product";

import {
  extractTitleEvidenceTokens,
  isCut,
  titleEvidenceTokenSet,
  tokenSetCorroboratesTitle,
} from "./repair-title-proof";

export const foldTitle = (text: string) =>
  extractTitleEvidenceTokens(text).join(" ");
const names = (text: string, title: string) =>
  title !== "" && ` ${text} `.includes(` ${title} `);

/** The items a text names, by their folded titles. "Pine mug rack" does not
 * name a "Pine mug" as well, unless the text prints both. */
export function itemsNamed(text: string, titles: Iterable<string>) {
  let rest = ` ${foldTitle(text)} `;
  return [...new Set(titles)]
    .sort((one, other) => other.length - one.length)
    .filter((title) => {
      if (!title || !rest.includes(` ${title} `)) return false;
      // One at a time, as two in a row share the space between them.
      while (rest.includes(` ${title} `))
        rest = rest.replace(` ${title} `, " | ");
      return true;
    });
}

const BARCODES = ["upc", "ean", "gtin", "barcode"];
const CODE_LABEL =
  /\b(?:sku|asin|upc|ean|gtin|barcode)\b|\b(?:item|style|model|part|product|article|catalog)\s*(?:#|(?:no|number|code|id)\b)/giu;
/** Ends each cell of a table whose header labels a code. */
const CELL = "\u001F";

/** What a text prints after each label of a store's code, or of a barcode,
 * to the end of its cell or line as whole words, and the first of it. */
export const labelledCodes = (text: string) => {
  const printed = text.split(CODE_LABEL);
  return [...text.matchAll(CODE_LABEL)].flatMap(([label], at) => {
    const [cell = ""] = printed[at + 1]!.split(CELL);
    const [code = ""] = cell.trimStart().split("\n");
    const [first = ""] = /[\p{L}\p{N}]\S*/u.exec(code) ?? [];
    // "Item #" and "Item no" are one kind, and so are all barcodes.
    const [word = ""] = label.toLowerCase().split(/[^a-z]/u);
    const isBarcode = BARCODES.includes(word);
    const { words, digits } = codeText(code);
    const [number = first] = isBarcode ? (/[1-9]\d+/u.exec(digits) ?? []) : [];
    return first
      ? [
          {
            kind: isBarcode ? "barcode" : word,
            code: words,
            first: codeText(isBarcode ? number : first).words,
          },
        ]
      : [];
  });
};
type LabelledCode = ReturnType<typeof labelledCodes>[number];

/** Whether two codes of one kind differ. A line may go on after its code, so
 * one that only says more is the same. */
export const codesDiffer = (one: LabelledCode, other: LabelledCode) =>
  one.kind === other.kind &&
  (one.first !== other.first ||
    (one.kind !== "barcode" &&
      !one.code.startsWith(other.code) &&
      !other.code.startsWith(one.code)));

/** What a text says in separate lines, cells or parts, as in "S / Blue". A
 * label at the end of one belongs to the next. */
export const partsOf = (text: string) =>
  text
    .replaceAll(CELL, "\n")
    .replaceAll("  ", "\n")
    .replace(
      /\b(size|colou?r|flavou?r|scent|pack|model|style)\s*:?\s*\n\s*/giu,
      "$1: ",
    )
    .split(/\s*(?:[\n|·]|[/,](?!\d)|(?<!\d)[/,])\s*/u);

/** An item table's rows as text. Under a header that labels a code each cell
 * is labelled too, so that an empty one states no code. */
function rowTexts(rows: readonly (readonly string[])[]) {
  const labels = rows[0]!.map((cell) =>
    cell.search(CODE_LABEL) < 0 || labelledCodes(cell).length ? "" : cell,
  );
  const end = labels.some(Boolean) ? CELL : " ";
  return rows.map((row, at) =>
    row.map((cell, to) => `${at ? labels[to] : ""} ${cell}${end}`).join(""),
  );
}

/** Whether a mail cut this name short of the title, as in "Pine mug r...". */
const isCutOf = (name: string, title: string) =>
  isCut(name) &&
  tokenSetCorroboratesTitle(titleEvidenceTokenSet(name), name) &&
  foldTitle(title).startsWith(foldTitle(name));

/**
 * The title an order page links for an item whose saved name was cut short: the
 * one thing the page prints that starts with it. Any other name stays, also one
 * the page prints with its dots, and one that could be another item's.
 */
export function uncutTitle(
  { links, text, tables }: BrowserCommandObservation,
  name: string,
  otherNames: readonly string[],
) {
  const labels = links.map(({ label }) => label);
  const cells = tables.flatMap(({ rows }) => rows.flat());
  const found = [...labels, ...[text, ...cells].flatMap((it) => it.split("\n"))]
    .filter((line) => isCutOf(name, line))
    .map(foldTitle);
  const label = labels.find((one) => foldTitle(one) === found[0]);
  return !label ||
    new Set(found).size > 1 ||
    found[0] === foldTitle(name) ||
    otherNames.some(
      (other) => foldTitle(other) === found[0] || isCutOf(other, label),
    )
    ? name
    : label.replace(/\s+/gu, " ").trim();
}

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Replace printed occurrences of known multi-word item titles with a neutral
 * separator so product names like "Sugar Substitute" or "Replacement Filter"
 * do not masquerade as surrounding status text. */
export function stripNamedTitles(
  text: string,
  names: readonly string[],
): string {
  const candidates = [
    ...new Set(
      names.flatMap((name) => {
        const trimmed = name.trim();
        const base = lineProductName(trimmed);
        return base && base !== trimmed ? [trimmed, base] : [trimmed];
      }),
    ),
  ]
    .map((candidate) => extractTitleEvidenceTokens(candidate))
    .filter((tokens) => tokens.length >= 2)
    .sort(
      (one, other) =>
        other.length - one.length ||
        other.join(" ").length - one.join(" ").length,
    );
  let scrubbed = text.normalize("NFC");
  for (const tokens of candidates) {
    const pattern = tokens
      .map((token) =>
        escapeRegExp(token).replace(/(?<=\p{L})s$/u, "['\u2019]?s"),
      )
      .join("[^\\p{L}\\p{N}\\n\\u001F]+");
    scrubbed = scrubbed.replace(
      new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, "giu"),
      " | ",
    );
  }
  return scrubbed;
}

/**
 * What a Run's pages say about one item of the order page it cites. The one
 * destination of the item's exact label can prove a Product. The text around
 * the item never does: it can only contradict one.
 */
export function orderItemEvidence(
  page: BrowserCommandObservation,
  /** Every page the Run read, before any link was withheld. */
  pages: readonly BrowserCommandObservation[],
  name: string,
  otherNames: readonly string[],
) {
  const title = foldTitle(name);
  const others = new Set(otherNames.map(foldTitle));
  const titles = new Set([title, ...others]);
  const destination = ({ href }: { href: string }) =>
    verifiedPageUrl(href) ?? href;
  const destinations = new Set(
    pages.flatMap(({ links }) =>
      links.filter(({ label }) => foldTitle(label) === title).map(destination),
    ),
  );
  const link =
    tokenSetCorroboratesTitle(titleEvidenceTokenSet(name), name) &&
    page.links.find(
      ({ label, kind }) =>
        // Order pages seldom mark an item's link as a product's.
        (kind === "product" || kind === "other") && foldTitle(label) === title,
    );

  const listing = link ? verifiedPageUrl(link.href) : null;
  const alsoLinks = pages.some(({ links }) =>
    links.some(
      (one) => destination(one) === listing && others.has(foldTitle(one.label)),
    ),
  );

  const named = (line: string) => itemsNamed(line, titles);
  /** The item's own lines, and those with the lines below each. */
  const own = [name];
  const lines = [name];
  /** Text around the item, and text that may as well be another item's: some
   * stores print a code above its title, and some below. */
  const mine: string[] = [];
  const shared: string[] = [];
  /** Contiguous observed page text around the item (preserving multi-line
   * phrases across the item line without seeding the bare title). */
  const context: string[] = [];
  for (const read of pages) {
    const isCited = read.finalUrl === page.finalUrl;
    const sections = [
      read.text.split("\n"),
      ...read.tables.map(({ rows }) =>
        rows.slice(1).some((row) => named(row.join(" ")).length)
          ? rowTexts(rows)
          : rows.map((row) => row.join("  ")),
      ),
    ].map((rows) => rows.map((line) => ({ line, items: named(line) })));
    const isNamed = sections.flat().some(({ items }) => items.includes(title));
    for (const rows of sections) {
      if (isCited && (!isNamed || rows.every(({ items }) => !items.length))) {
        const joined = rows.map(({ line }) => line).join("\n");
        (titles.size > 1 ? shared : mine).push(joined);
        if (joined) context.push(joined);
      }
      let above: string[] = [];
      let between: string[] = [];
      let block: string[] = [];
      for (const row of [...rows, null]) {
        if (row && !row.items.length) {
          between.push(row.line);
          continue;
        }
        const items = row?.items ?? [];
        const around = new Set([...above, ...items]);
        if (around.has(title)) {
          (around.size > 1 ? shared : mine).push(between.join("\n"));
          block.push(...between);
        }
        if (above.includes(title)) lines.push(...between);
        if (row && items.includes(title)) {
          block.push(row.line);
          if (items.length > 1) shared.push(row.line);
          else {
            own.push(row.line);
            lines.push(row.line);
          }
        } else if (above.includes(title)) {
          context.push(block.join("\n"));
          block = [];
        }
        above = items;
        between = [];
      }
    }
  }
  const product = foldTitle(lineProductName(name));
  return {
    destinations: destinations.size,
    listing,
    /** The cited page prints the name by itself, not inside other words. */
    standsAlone: [
      ...page.links.map(({ label }) => label),
      ...page.text.split("\n"),
      ...page.tables.flatMap(({ rows }) => rows.flat()),
    ].some(
      (text) => !isCut(text) && [title, product].includes(foldTitle(text)),
    ),
    /** The pages link the same address from another item too. */
    alsoLinks,
    /** The listing when it is the item's one link and no other item's. */
    ownListing: destinations.size === 1 && !alsoLinks ? listing : null,
    own,
    lines,
    mine,
    shared,
    context,
  };
}
export type OrderItemEvidence = ReturnType<typeof orderItemEvidence>;

/** Text as whole words, to look a stored code up in, and its digit runs. */
export const codeText = (text: string) => ({
  words: ` ${text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `,
  digits: text.replace(/(?<=\d)[\s-]+(?=\d)/gu, ""),
});

export const printsName = (text: string, name: string) =>
  names(foldTitle(text), foldTitle(name));
