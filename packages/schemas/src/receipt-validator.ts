/**
 * Whether a read retailer receipt may be recorded, and the printed amounts it
 * is read from.
 *
 * One plain module for both hosts: the Chrome extension's service worker
 * copies this file into its unbundled build (`apps/chrome/scripts/build.ts`),
 * and the Worker imports it as `@cubby/schemas/receipt-validator`. It imports
 * nothing, so the extension never loads `zod`.
 *
 * Money is exact whole cents throughout. A payload carries dollars as JSON
 * numbers; an amount is accepted only when its exact decimal spelling resolves
 * to whole cents within the ledger's wire range (`±10^14` cents, matching
 * `moneyToMinor`), and every sum is a `bigint` sum of those exact cents.
 *
 * Shared vectors live in `__fixtures__/receipt-vectors.json` and run in both
 * hosts (`receipt-engine.unit.test.ts`, `apps/chrome/tests/receipt-engine.spec.ts`).
 */

/**
 * Why a receipt is held back. The codes are the extension's capture reasons,
 * so a refusal here reads the same as one from the page.
 *
 * - `invalid_receipt`: not the payload a page function produces: a missing or
 *   extra field, an amount that is not whole cents, or an address in another
 *   spelling.
 * - `unsupported_currency`: a receipt that must balance is not in US dollars.
 * - `unsupported_payment`: tender that cannot be reconciled exactly against
 *   the printed total.
 * - `incomplete_receipt`: a store receipt whose lines and charges do not add
 *   up to its total.
 */
export type ReceiptRefusal =
  | "invalid_receipt"
  | "unsupported_currency"
  | "unsupported_payment"
  | "incomplete_receipt";

const RETAILER = "https://www.amazon.com";
const IMAGE_ORIGINS = [
  "https://m.media-amazon.com",
  "https://images-na.ssl-images-amazon.com",
] as const;
const IMAGE_PATH = "/images/I/";
/** The intake schema's cap; a longer image address is not sent. */
const MAX_IMAGE_URL = 1000;
/** JavaScript's largest exactly representable integer, 2^53 − 1. */
const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
/** Ledger dollar-number wire range in cents (`±$1T`), matching `moneyToMinor`. */
const MAX_MONEY_MINOR = 100_000_000_000_000n;
/** The most a single line, charge, tender or refund may be, in dollars. */
const MAX_AMOUNT = 1_000_000;
/** The most an order with tender may total, in cents. */
const MAX_GROSS_CENTS = 100_000_000n;

type OrderPage = "standard" | "fresh" | "whole_foods";

const ORDER_PAGES: readonly (readonly [path: string, page: OrderPage])[] = [
  ["/uff/your-account/order-details", "fresh"],
  ["/fopo/order-details", "whole_foods"],
  ["/gp/your-account/order-details", "standard"],
  ["/your-orders/order-details", "standard"],
  ["/gp/css/summary/edit.html", "standard"],
];

const CHARGE_KINDS = ["shipping", "tax", "discount", "fee", "tip"];
/** Tender and refunds are never order charges, however a page labels them. */
const TENDER_LABELS = [
  "giftcard",
  "gift card",
  "gift-card",
  "refund",
  "payment applied",
  "reward points",
  "shop with points",
  "balance applied",
];

/** A run of ASCII digits whose length is within `[min, max]`, exactly. */
function digits(text: string, min: number, max: number): bigint | null {
  if (text.length < min || text.length > max || !/^[0-9]+$/u.test(text))
    return null;
  return BigInt(text);
}

/**
 * Signed whole cents of one printed USD amount, or `NaN`.
 *
 * The text is a single token, apart from surrounding whitespace:
 * `$1,234.56`, `$0.99`, `-$5.99` or `$-5.99`. The dollar sign and exactly two
 * decimals are required. The dollars are written either without separators or
 * with every thousands separator in place. Anything else is refused rather
 * than guessed at: a bare number, a second sign, parentheses, a currency code,
 * a range, or an amount too large to hold as an exact integer.
 */
export function parsePrintedUsd(text: string): number {
  let token = text.trim();
  const leading = token.startsWith("-");
  if (leading) token = token.slice(1);
  if (!token.startsWith("$")) return NaN;
  token = token.slice(1);
  const trailing = token.startsWith("-");
  if (trailing) token = token.slice(1);
  if (leading && trailing) return NaN;
  const point = token.indexOf(".");
  if (point < 0) return NaN;
  const [head, ...groups] = token.slice(0, point).split(",");
  let dollars = digits(head!, 1, groups.length ? 3 : Infinity);
  for (const group of groups) {
    const value = digits(group, 3, 3);
    if (dollars === null || value === null) return NaN;
    dollars = dollars * 1000n + value;
  }
  const cents = digits(token.slice(point + 1), 2, 2);
  if (dollars === null || cents === null) return NaN;
  const amount = dollars * 100n + cents;
  if (amount > MAX_SAFE_CENTS) return NaN;
  // `0n` has no sign, so `-$0.00` is 0, never −0.
  return Number(leading || trailing ? -amount : amount);
}

/** Whether `text` is a real Gregorian day written as `YYYY-MM-DD`. */
function isCalendarDay(text: string): boolean {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/u.exec(text);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number) as [
    number,
    number,
    number,
  ];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
    month - 1
  ];
  return days !== undefined && day >= 1 && day <= days;
}

const isOrderNumber = (text: string) =>
  /^[0-9]{3}-[0-9]{7}-[0-9]{7}$/u.test(text);

/**
 * The receipt a canonical order page address names: the order details path
 * and its order number, with no other parameter.
 */
function orderPage(pageUrl: string, orderId: string): OrderPage | null {
  const suffix = "?orderID=" + orderId;
  if (!pageUrl.startsWith(RETAILER) || !pageUrl.endsWith(suffix)) return null;
  const path = pageUrl.slice(RETAILER.length, pageUrl.length - suffix.length);
  if (path.length + RETAILER.length + suffix.length !== pageUrl.length)
    return null;
  for (const [page, kind] of ORDER_PAGES) {
    // Only `edit.html` is a file; the others may end in a slash.
    if (path === page || (!page.endsWith(".html") && path === page + "/"))
      return kind;
  }
  return null;
}

/**
 * The path of `url` on `origin`, without query or fragment. `null` when the
 * address has another host, a port or credentials.
 */
function pathOn(url: string, origin: string): string | null {
  if (!url.startsWith(origin)) return null;
  const rest = url.slice(origin.length);
  return rest.startsWith("/") ? rest.split(/[?#]/u, 1)[0]! : null;
}

/**
 * The canonical product page, `https://www.amazon.com/dp/<ASIN>`, for a
 * product link on the retailer: `/dp/<ASIN>` or `/gp/product/<ASIN>` anywhere
 * in the path. Titles, tracking segments, query and fragment are dropped.
 * Takes an address as a browser serializes it; any other spelling is refused.
 */
export function canonicalProductUrl(url: string): string | null {
  const path = pathOn(url, RETAILER);
  if (path === null) return null;
  for (let start = 0; start < path.length; start++)
    for (const marker of ["/dp/", "/gp/product/"]) {
      if (!path.startsWith(marker, start)) continue;
      const asin = /^([A-Z0-9]{10})(?:\/|$)/u.exec(
        path.slice(start + marker.length),
      )?.[1];
      if (asin) return `${RETAILER}/dp/${asin}`;
    }
  return null;
}

/**
 * A byte the URL parser leaves alone in a path. It percent-encodes controls,
 * space, non-ASCII and `"#<>?`{}`, and turns `\` into `/`. `^` is refused too:
 * runtimes disagree on whether it is encoded.
 */
const STABLE_PATH = /^[\x21\x24-\x3b\x3d\x40-\x5b\x5d\x5f\x61-\x7a\x7c\x7e]*$/u;

/** `.` and `..`, which the URL parser resolves, in any percent-encoded form. */
const isDotSegment = (segment: string) => {
  const plain = segment.toLowerCase().replaceAll("%2e", ".");
  return plain === "." || plain === "..";
};

/**
 * The canonical first-party product image: an allowlisted image host and an
 * `/images/I/` path, with the regional proxy prefix (`/images/W/<x>`)
 * removed. Signed query values, credentials and fragments never survive.
 */
export function canonicalImageUrl(url: string): string | null {
  for (const origin of IMAGE_ORIGINS) {
    let path = pathOn(url, origin);
    if (path === null) continue;
    const proxied = /^\/images\/W\/[^/]+\/images\/I\/(.*)$/su.exec(path);
    if (proxied) path = IMAGE_PATH + proxied[1]!;
    const stable =
      path.startsWith(IMAGE_PATH) &&
      STABLE_PATH.test(path) &&
      !path.split("/").some(isDotSegment);
    return stable && origin.length + path.length <= MAX_IMAGE_URL
      ? origin + path
      : null;
  }
  return null;
}

/**
 * How an `/iu` pattern of ASCII letters sees a label: ASCII case folds, and
 * so do the two non-ASCII characters whose simple case folding is an ASCII
 * letter (long s and the Kelvin sign).
 */
function folded(label: string): string {
  return label
    .replace(/[A-Z]/gu, (c) => c.toLowerCase())
    .replaceAll("ſ", "s")
    .replaceAll("K", "k");
}

/** Whether `text` holds `word` between `\b` boundaries. */
function hasWord(text: string, word: string): boolean {
  const isWord = (c: string | undefined) => !!c && /^[A-Za-z0-9_]$/u.test(c);
  for (
    let at = text.indexOf(word);
    at >= 0;
    at = text.indexOf(word, at + word.length)
  )
    if (!isWord(text[at - 1]) && !isWord(text[at + word.length])) return true;
  return false;
}

/** A payload amount in dollars, with its exact integer cents. */
type Money = { dollars: number; cents: bigint };

class Refused extends Error {
  readonly code: ReceiptRefusal;
  constructor(code: ReceiptRefusal) {
    super(code);
    this.code = code;
  }
}

function hold(refuse: boolean, code: ReceiptRefusal): void {
  if (refuse) throw new Refused(code);
}

function money(dollars: unknown): Money {
  if (typeof dollars !== "number" || !Number.isFinite(dollars))
    throw new Refused("invalid_receipt");
  const [coefficient, exponentText = "0"] = String(dollars)
    .toLowerCase()
    .split("e");
  const [whole, fraction = ""] = coefficient!.split(".");
  const rawDigits = BigInt(`${whole}${fraction}`);
  if (rawDigits === 0n) return { dollars: 0, cents: 0n };
  const scale = Number(exponentText) - fraction.length + 2;
  if (scale > 15 || scale < -350) throw new Refused("invalid_receipt");
  let cents: bigint;
  if (scale < 0) {
    const divisor = 10n ** BigInt(-scale);
    if (rawDigits % divisor !== 0n) throw new Refused("invalid_receipt");
    cents = rawDigits / divisor;
  } else {
    cents = rawDigits * 10n ** BigInt(scale);
  }
  hold(cents < -MAX_MONEY_MINOR || cents > MAX_MONEY_MINOR, "invalid_receipt");
  return { dollars, cents };
}

type Json = Record<string, unknown>;

/**
 * The fields of a JSON object, refusing any key outside `required` and
 * `optional`, and any `required` key that is missing.
 */
function fields(value: unknown, required: string[], optional: string[]): Json {
  hold(
    typeof value !== "object" || value === null || Array.isArray(value),
    "invalid_receipt",
  );
  const object = value as Json;
  const keys = Object.keys(object);
  hold(
    keys.some((key) => !required.includes(key) && !optional.includes(key)) ||
      required.some((key) => !keys.includes(key)),
    "invalid_receipt",
  );
  return object;
}

function text(value: unknown): string {
  hold(typeof value !== "string", "invalid_receipt");
  return value as string;
}

function list(value: unknown): unknown[] {
  hold(!Array.isArray(value), "invalid_receipt");
  return value as unknown[];
}

/** An optional key: absent is `undefined`; present, it may not be `null`. */
function present<T>(object: Json, key: string, read: (value: unknown) => T) {
  return Object.hasOwn(object, key) ? read(object[key]) : undefined;
}

/** A key that must be present and may be `null`. */
const nullable = <T>(value: unknown, read: (value: unknown) => T) =>
  value === null ? null : read(value);

function verdictOf(payload: unknown): void {
  const order = fields(
    payload,
    [
      "retailer",
      "orderId",
      "pageUrl",
      "orderedAt",
      "currency",
      "grandTotal",
      "lines",
      "extractorVersion",
    ],
    ["giftCardApplied", "giftCardRefunds", "charges", "cardLastFour"],
  );
  const orderId = text(order.orderId);
  hold(
    text(order.retailer) !== "amazon" || !isOrderNumber(orderId),
    "invalid_receipt",
  );
  const page = orderPage(text(order.pageUrl), orderId);
  hold(page === null, "invalid_receipt");
  const orderedAt = nullable(order.orderedAt, text);
  hold(orderedAt !== null && !isCalendarDay(orderedAt), "invalid_receipt");
  const currency = text(order.currency);
  const total = nullable(order.grandTotal, money);

  const lineRows = list(order.lines).map((value) =>
    fields(
      value,
      ["title", "quantity", "amount"],
      ["unit", "productUrl", "imageUrl", "seller"],
    ),
  );
  hold(lineRows.length === 0, "invalid_receipt");
  const lines = lineRows.map((line) => {
    const quantity = line.quantity;
    hold(
      typeof quantity !== "number" ||
        !(quantity > 0 && Number.isFinite(quantity)),
      "invalid_receipt",
    );
    const unit = present(line, "unit", text);
    const product = present(line, "productUrl", text);
    const image = present(line, "imageUrl", text);
    hold(
      (unit !== undefined && unit !== "lb") ||
        (product !== undefined && canonicalProductUrl(product) !== product) ||
        (image !== undefined && canonicalImageUrl(image) !== image),
      "invalid_receipt",
    );
    return {
      quantity: quantity as number,
      unit,
      amount: nullable(line.amount, money),
    };
  });
  const charges = list(present(order, "charges", list) ?? []).map((value) => {
    const charge = fields(value, ["kind", "label", "amount"], []);
    const kind = text(charge.kind);
    hold(!CHARGE_KINDS.includes(kind), "invalid_receipt");
    const label = text(charge.label);
    return { kind, amount: money(charge.amount), label: folded(label) };
  });
  const tender = (dollars: unknown) => {
    const amount = money(dollars);
    hold(
      !(amount.dollars > 0 && amount.dollars <= MAX_AMOUNT),
      "invalid_receipt",
    );
    return amount;
  };
  const applied = present(order, "giftCardApplied", tender);
  const refunds = present(order, "giftCardRefunds", (value) => {
    const rows = list(value);
    hold(rows.length === 0, "invalid_receipt");
    return rows.map((row) => {
      const refund = fields(row, ["reference", "amount", "creditedAt"], []);
      const reference = text(refund.reference);
      const creditedAt = text(refund.creditedAt);
      hold(!isCalendarDay(creditedAt), "invalid_receipt");
      return { reference, creditedAt, amount: tender(refund.amount) };
    });
  });

  // Lines then charges, in order: a bigint sum of integer cents is exact.
  const net = [
    ...lines.map((line) => line.amount?.cents ?? 0n),
    ...charges.map((charge) => charge.amount.cents),
  ].reduce((sum, cents) => sum + cents, 0n);
  const usd = currency === "USD";

  hold(
    charges.some((charge) =>
      TENDER_LABELS.some((label) => charge.label.includes(label)),
    ),
    "unsupported_payment",
  );

  // The printed total is what remains due after stored value. With gift card
  // tender or refunds in play, the goods must reconcile exactly at gross.
  if (applied !== undefined || refunds !== undefined) {
    hold(!usd, "unsupported_currency");
    const gross = (total?.cents ?? 0n) + (applied?.cents ?? 0n);
    const credits = refunds ?? [];
    const references = new Set(credits.map((refund) => refund.reference));
    const refunded = credits.reduce(
      (sum, refund) => sum + refund.amount.cents,
      0n,
    );
    hold(
      page !== "standard" ||
        orderedAt === null ||
        !(total !== null && total.dollars >= 0) ||
        gross <= 0n ||
        gross > MAX_GROSS_CENTS ||
        lines.some(
          ({ amount }) =>
            !(
              amount !== null &&
              amount.dollars >= 0 &&
              amount.dollars <= MAX_AMOUNT
            ),
        ) ||
        charges.some(
          ({ kind, amount, label }) =>
            Math.abs(amount.dollars) > MAX_AMOUNT ||
            (kind === "discount" ? amount.dollars > 0 : amount.dollars < 0) ||
            hasWord(label, "payment"),
        ) ||
        net !== gross ||
        references.size !== credits.length ||
        credits.some(
          (refund) => orderedAt !== null && refund.creditedAt < orderedAt,
        ) ||
        refunded > gross,
      "unsupported_payment",
    );
  }

  // A weight is a store receipt's; anything else is counted in whole units.
  hold(
    lines.some((line) =>
      line.unit !== undefined
        ? page === "standard"
        : !Number.isInteger(line.quantity),
    ),
    "incomplete_receipt",
  );

  // Promotions are already inside a store receipt's printed line totals, so
  // its lines and its few known charges are the whole of the total.
  if (page !== "standard") {
    hold(!usd, "unsupported_currency");
    const kinds =
      page === "fresh" ? ["tax", "shipping", "tip", "fee"] : ["tax"];
    hold(
      orderedAt === null ||
        lines.some(({ amount }) => !(amount !== null && amount.dollars >= 0)) ||
        charges.some(
          ({ kind, amount }) => !kinds.includes(kind) || amount.dollars < 0,
        ) ||
        total === null ||
        net !== total.cents,
      "incomplete_receipt",
    );
  }
}

/**
 * Decides whether an order payload may be recorded: `null` when it may, or
 * the {@link ReceiptRefusal} that holds it back.
 *
 * The payload is the intake's order, judged as its JSON text: the object a
 * page function returns and the server receives. A marketplace order page may
 * leave a total or a line amount unknown (`null`) and need not balance. A
 * Fresh or Whole Foods receipt, and any order that carries gift card tender
 * or refunds, must be complete and add up to the cent.
 */
export function receiptRefusal(order: unknown): ReceiptRefusal | null {
  let payload: unknown;
  try {
    // Judge exactly what is sent: keys holding `undefined` vanish and
    // non-finite numbers become `null`, as they do on the wire.
    payload = JSON.parse(JSON.stringify(order) ?? "null");
  } catch {
    return "invalid_receipt";
  }
  try {
    verdictOf(payload);
    return null;
  } catch (error) {
    if (error instanceof Refused) return error.code;
    throw error;
  }
}
