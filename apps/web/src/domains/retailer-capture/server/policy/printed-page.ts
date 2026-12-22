/**
 * A stored page as labelled rows: what each printed amount is called, where
 * the order's own summary stands, and which card the page says paid. It reads
 * wording every receipt shares and knows no store.
 */

export const cleanText = (value: string) =>
  value
    .normalize("NFKC")
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/[\u201C\u201D]/gu, '"')
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .toLowerCase();

const MONEY =
  /(\()?(-)?(?:us\s?|usd\s*)?(?:\$\s?(-)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?|(?<![\d.,#])(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2}))(?![\d%]|[.,]\d|\s?%)\)?(?:\s?usd)?/gu;

type Printed = { cents: number; start: number; end: number };

/** Every amount in one line, in cents and with its printed sign. */
export function amountsIn(line: string): Printed[] {
  return [...line.matchAll(MONEY)].map((match) => {
    const whole = (match[4] ?? match[6])!.replaceAll(",", "");
    const fraction = (match[5] ?? match[7] ?? "").padEnd(2, "0");
    const cents = Number(whole) * 100 + Number(fraction);
    const closed = match[1] !== undefined && match[0].includes(")");
    const negative = match[2] || match[3] || closed;
    return {
      cents: negative && cents ? -cents : cents,
      start: match.index,
      end: match.index + match[0].length,
    };
  });
}

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
/** Words that only dress an amount: `USD`, a struck price, its paid date. */
const VALUE_WORDS = new RegExp(
  [
    "usd",
    "paid",
    `${MONTH}\\s+\\d{1,2}(?:,?\\s+\\d{4})?`,
    "\\b(?:original|discounted|regular|current|sale|now|was|price|free|on|each|ea)\\b",
    "\\(\\s*\\d+\\s+items?\\s*\\)",
    "[\\s|,.()+*/·-]",
  ].join("|"),
  "gu",
);

const without = (line: string, amounts: readonly Printed[]) =>
  amounts.reduceRight(
    (rest, { start, end }) => `${rest.slice(0, start)} ${rest.slice(end)}`,
    line,
  );

/** The amounts of a line that prints nothing but an amount, or null. */
function valueLine(line: string): Printed[] | null {
  const amounts = amountsIn(line);
  if (without(line, amounts).replace(VALUE_WORDS, "")) return null;
  const free = line.lastIndexOf("free");
  if (free >= 0 && free > (amounts.at(-1)?.start ?? -1))
    amounts.push({ cents: 0, start: free, end: free + 4 });
  return amounts.length ? amounts : null;
}

export type ChargeKind = "shipping" | "tax" | "discount" | "fee" | "tip";
export type RowRole =
  | { role: "total"; rank: 1 | 2 }
  | { role: "subtotal" }
  /** A sum the page carries down, or a note such as a list price. */
  | { role: "running" }
  | { role: "note" }
  | { role: "charge"; kinds: readonly ChargeKind[] };

const CHARGE_WORDS: readonly (readonly [ChargeKind, RegExp])[] = [
  ["shipping", /shipping|delivery|freight|postage|handling|courier/u],
  ["tax", /\b(?:tax|taxes|vat|gst|hst|pst|qst)\b/u],
  ["tip", /\b(?:tip|gratuity)\b/u],
  [
    "fee",
    /\bfees?\b|surcharge|deposit|\bcrv\b|\bdut(?:y|ies)\b|donation|insurance|protection|handling|gift ?wrap/u,
  ],
];

/** What a label says its amount is, or null when it is an item or unknown. */
export function labelRole(label: string): RowRole | null {
  const text = label
    .replace(/\([^)]*\)?/gu, "")
    .replace(/\busd?\b|[:*]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text || text.length > 80) return null;
  if (/^incl(?:\.|udes?|uding)?\b|\b(?:balance|amount|total) due$/u.test(text))
    return { role: "note" };
  if (
    /^(?:(?:order|grand|final|invoice|receipt|purchase) total(?: paid)?|total (?:paid|charged|amount|order|payment|(?:amount )?(?:paid|charged)|for (?:this|your) order)|amount (?:paid|charged))$/u.test(
      text,
    )
  )
    return { role: "total", rank: 1 };
  if (text === "total") return { role: "total", rank: 2 };
  if (/\b(?:before|after|pre-?)\s*(?:tax|discount|shipping)/u.test(text))
    return { role: "running" };
  if (
    /^(?:[a-z]+ ){0,2}sub-? ?total(?:\s*[^a-z\d]?\s*\d+ items?)?$|^\d+ (?:items?|products?|units?)$|^(?:items?|merchandise|products?)(?: total)?$/u.test(
      text,
    )
  )
    return { role: "subtotal" };
  if (
    /discount|promo|coupon|\bsav(?:e|ed|ing|ings)\b|rebate|markdown|% off/u.test(
      text,
    )
  )
    return { role: "charge", kinds: ["discount"] };
  const kinds = CHARGE_WORDS.flatMap(([kind, words]) =>
    words.test(text) ? [kind] : [],
  );
  if (kinds.length) return { role: "charge", kinds };
  if (
    /^(?:list|was|msrp|regular|original|retail|compare at|unit|item|sale|each|your)?\s?(?:price|cost|value)$|^(?:list|was|msrp|each|unit)$/u.test(
      text,
    )
  )
    return { role: "note" };
  return null;
}

/** One printed amount and the label it stands beside. */
export type PageRow = {
  label: string | null;
  role: RowRole | null;
  /** The last amount wins: a struck price prints before the one charged. */
  cents: number;
  start: number;
  end: number;
};

/** A count beside its price names nothing. */
const COUNT_ONLY =
  /^(?:(?:qty|quantity)\.?\s*[:x\u00D7]?\s*)?[x\u00D7]?\s?\d{1,4}(?:\s*[x\u00D7@])?$/u;

function pageRows(lines: readonly string[]): PageRow[] {
  const rows: PageRow[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const start = index;
    let values = valueLine(line);
    let label: string | null = null;
    if (values === null) {
      const amounts = amountsIn(line);
      const [first] = amounts;
      if (first) {
        label = line.slice(0, first.start).trim();
        const rest = without(
          line.slice(first.start),
          amounts.map((amount) => ({
            ...amount,
            start: amount.start - first.start,
            end: amount.end - first.start,
          })),
        );
        // `$50 off your next order` is prose. A row ends with its amount.
        if (!label || rest.replace(VALUE_WORDS, "")) continue;
        values = amounts;
      } else {
        const free = /^(.*[a-z)])[\s:]+free$/u.exec(line);
        if (free && labelRole(free[1]!)?.role === "charge") {
          label = free[1]!;
          values = [{ cents: 0, start: 0, end: 0 }];
        } else {
          label = line;
          values = [];
          let next = index + 1;
          for (; next < lines.length; next++) {
            const more = valueLine(lines[next]!);
            if (!more) break;
            values.push(...more);
          }
          if (!values.length) continue;
          index = next - 1;
        }
      }
    }
    if (label !== null && COUNT_ONLY.test(label)) label = null;
    rows.push({
      label,
      role: label === null ? null : labelRole(label),
      cents: values.at(-1)!.cents,
      start,
      end: index,
    });
  }
  return rows;
}

const RECOMMENDATIONS =
  /^(?:you (?:may|might|also|could)\b.*|(?:recommended|suggested|related|similar|sponsored|featured|trending|popular|inspired)\b.*|(?:customers|people|shoppers|others) (?:also|who)\b.*|frequently bought\b.*|recently viewed\b.*|(?:pick up|continue|keep) (?:where|shopping)\b.*|(?:these are|just|picked|selected|chosen) for you\b.*|items? from your (?:list|wish ?list)\b.*|best ?sellers?|compare with\b.*|because you\b.*|complete (?:the|your) (?:look|set)\b.*|(?:shop|discover|explore) more\b.*|more (?:to|like|from|for you|you)\b.*)$/u;
const ORDER_LANDMARK =
  /^(?:your )?order\b(?!s\b)|^order (?:details|summary|info|items|totals?|receipt)\b/u;

const CARD_ENDING =
  /(?:ending(?:\s*(?:in|with))?|last\s+(?:4|four)(?:\s+digits)?|(?<![a-wyz])[*\u2022x]+(?:[\s-]*[*\u2022x]+)*|visa|master ?card|amex|american express|discover)\s*[:-]?\s*(\d{4})(?![\d/])/gu;
const TENDER_WORDS =
  /visa|master ?card|amex|american express|discover|diners|\bjcb\b|\bcard\b|credit|debit|apple ?pay|google ?pay|shop ?pay|pay ?pal|venmo|klarna|affirm|\bach\b|\bbank\b|checking/u;
const PAYMENT_HEADING =
  /^(?:payments?\b.{0,24}|paid (?:with|by|using)\b.*|(?:billed|charged) to\b.*)$/u;

export type PagePayment = {
  line: number;
  end: number;
  endings: readonly string[];
  cents: number | null;
};

export type PrintedPage = {
  lines: readonly string[];
  headings: ReadonlySet<string>;
  rows: readonly PageRow[];
  /** Outside every recommendation section. */
  inOrder: (line: number) => boolean;
};

export function readPrintedPage(page: {
  headings: readonly string[];
  text: string;
  tables: readonly { rows: readonly (readonly string[])[] }[];
  collapsedItems?: readonly string[] | undefined;
}): PrintedPage {
  const split = (value: string) =>
    cleanText(value)
      .split("\n")
      .map((line) => line.replace(/\s+/gu, " ").trim())
      .filter((line) => line && line !== "---");
  const text = split(page.text);
  const printed = new Set(text);
  // Chrome prints a table's cells in the text too. Add only one it left out.
  const rowsLeftOut = page.tables.flatMap((table) => {
    const cells = table.rows.map((row) => row.flatMap(split));
    return cells.some((row) => row.some((cell) => printed.has(cell)))
      ? []
      : cells.flat();
  });
  const lines = [
    ...rowsLeftOut,
    ...(page.collapsedItems ?? []).flatMap(split),
    ...text,
  ];
  const rows = pageRows(lines);
  const sections = lines.flatMap((line, index) =>
    line.length <= 60 && RECOMMENDATIONS.test(line)
      ? [{ index, order: false }]
      : ORDER_LANDMARK.test(line)
        ? [{ index, order: true }]
        : [],
  );
  return {
    lines,
    headings: new Set(page.headings.flatMap(split)),
    rows,
    inOrder: (line) =>
      sections.findLast(({ index }) => index <= line)?.order ?? true,
  };
}

/**
 * The summary that ends in `total`: the labelled rows standing directly above
 * it, or below it when the page prints its total first. An unknown label
 * joins only between known ones, and an item never does.
 */
export function summaryAbove(
  page: PrintedPage,
  total: PageRow,
  isItem: (row: PageRow) => boolean,
): PageRow[] {
  const at = page.rows.indexOf(total);
  const walk = (step: 1 | -1) => {
    const taken: PageRow[] = [];
    let pending: PageRow[] = [];
    let last = total;
    for (let index = at + step; page.rows[index]; index += step) {
      const row = page.rows[index]!;
      const gap = step < 0 ? last.start - row.end : row.start - last.end;
      if (gap > 3 || row.label === null || isItem(row)) break;
      if (row.role?.role === "total") break;
      last = row;
      if (row.role && row.role.role !== "note") {
        taken.push(...pending, row);
        pending = [];
      } else pending.push(row);
    }
    return taken;
  };
  const above = walk(-1).toReversed();
  return above.length ? above : walk(1);
}

/** Each payment the page prints, with its card and the amount beside it. */
export function pagePayments(
  { lines, rows }: Pick<PrintedPage, "lines" | "rows">,
  isItem: (row: PageRow) => boolean = () => false,
): PagePayment[] {
  const labelled = (index: number) =>
    lines
      .slice(Math.max(0, index - 3), index)
      .some((line) => PAYMENT_HEADING.test(line));
  const isPayment = (line: string, index: number) =>
    !/\b(?:sku|tracking|phone)\b/u.test(line) &&
    !labelRole(line.replace(MONEY, "")) &&
    (new RegExp(CARD_ENDING.source, "u").test(line)
      ? TENDER_WORDS.test(line) || labelled(index)
      : TENDER_WORDS.test(line) && line.length <= 60 && labelled(index));
  // Whatever its label, an amount right under a payment heading is a payment.
  const listed = new Set<number>();
  for (const [index, line] of lines.entries()) {
    if (!PAYMENT_HEADING.test(line)) continue;
    let last = index;
    for (const row of rows) {
      if (row.start < index || row.end === index) continue;
      if (row.start - last > 3 || row.role || isItem(row)) break;
      // Unless the card's own line stands above it, as with a holder's name.
      if (
        row.start > index &&
        ![row.start - 3, row.start - 2, row.start - 1].some(
          (above) => above > last && isPayment(lines[above]!, above),
        )
      )
        listed.add(row.start);
      last = row.end;
    }
  }
  const starts = lines.flatMap((line, index) =>
    isPayment(line, index) || listed.has(index) ? [index] : [],
  );
  return starts.map((line, position) => {
    // A cardholder's name can stand between the card and its amount.
    const limit = Math.min(line + 4, starts[position + 1] ?? lines.length);
    const row = rows.find((entry) => entry.end >= line);
    const own =
      row && row.start < limit && !row.role && !isItem(row) ? row : null;
    return {
      line,
      end: own?.end ?? line,
      endings: [...lines[line]!.matchAll(CARD_ENDING)].map(
        (match) => match[1]!,
      ),
      cents: own?.cents ?? null,
    };
  });
}
