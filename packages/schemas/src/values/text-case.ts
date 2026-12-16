/**
 * Case conversions whose result type mirrors the runtime string, so a roster
 * key derived from an entity key (`financialAccount` →
 * `FINANCIAL_ACCOUNT_NOT_FOUND`, `product` → `ProductId`) keeps its literal
 * type and still satisfies a closed `Record`.
 */

/** `camelCase` → `SCREAMING_SNAKE`; each upper-case boundary becomes `_`. */
export type ScreamingSnake<S extends string> = S extends `${infer H}${infer T}`
  ? `${H extends Lowercase<H> ? "" : "_"}${Uppercase<H>}${ScreamingSnake<T>}`
  : "";

export const screamingSnake = <S extends string>(value: S): ScreamingSnake<S> =>
  // SAFETY: an underscore before every upper-case char, then upper-case the
  // whole — the same rule the type applies char by char.
  value
    .replace(/[A-Z]/gu, (char) => `_${char}`)
    .toUpperCase() as ScreamingSnake<S>;

/** First character upper-cased; the rest untouched. */
export const capitalize = <S extends string>(value: S): Capitalize<S> =>
  // SAFETY: `Capitalize<S>` is exactly this transformation.
  `${value.charAt(0).toUpperCase()}${value.slice(1)}` as Capitalize<S>;

/**
 * `ledger-party`, `mcp_tool`, `a.b` → `LedgerParty`, `McpTool`, `AB`: splits
 * on every non-alphanumeric run and upper-cases each part's first character,
 * leaving the rest as written (`productTopLevelOut` → `ProductTopLevelOut`).
 */
export const pascalCase = (value: string): string =>
  value
    .split(/[^A-Za-z0-9]+/u)
    .map(capitalize)
    .join("");

/**
 * An identifier into a human label: splits camelCase and digit-then-letter
 * boundaries, and underscores/dashes, into spaces, then upper-cases only the
 * first character of the whole result — every other letter keeps its
 * original case, so `createdAt` → `Created At` and `data_quality` →
 * `Data quality`. Matches the table's former per-column-id humanizer
 * (`useMobileListModel.tsx`'s old `humanizeColumnId`).
 */
export const humanize = (value: string): string =>
  capitalize(
    value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " "),
  );

/**
 * A machine key into sentence case: `job_failed`, `purchaseEvent` →
 * `Job failed`, `Purchase event`. Unlike {@link humanize} every word after
 * the first is lower-cased, for a code read as a phrase rather than a title.
 */
export const sentenceCase = (value: string): string =>
  capitalize(humanize(value).toLowerCase());
