import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";

const FRANKFURTER_BASE_URL = "https://api.frankfurter.dev/v1";
const FETCH_TIMEOUT_MS = 5_000;

const frankfurterResponseSchema = z.object({
  base: z.string().regex(/^[A-Z]{3}$/),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  rates: z.record(z.string(), z.number().finite().positive()),
});

export interface FrankfurterRateResult {
  /** Calendar date the ECB published this reference rate (prior business day on weekends/holidays). */
  rateDate: string;
  baseCurrency: string;
  quoteCurrency: string;
  /** Units of `quoteCurrency` per 1 unit of `baseCurrency` (e.g. USD per 1 EUR). */
  rate: number;
  source: "frankfurter_ecb";
}

export interface FetchFrankfurterOptions {
  /** Override `today` (YYYY-MM-DD) for deterministic tests. */
  today?: string;
  /** Override `fetch` for deterministic tests. */
  fetchFn?: typeof fetch;
  /** Base URL override for tests. */
  baseUrl?: string;
  /** Timeout in ms (default 5000). */
  timeoutMs?: number;
}

const ISO_CURRENCY = /^[A-Z]{3}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Known ECB-supported currencies on Frankfurter. Non-fiat loyalty codes like
 * United's `"UGC"` (PlusPoints) are filtered out without hitting the network.
 */
export const FRANKFURTER_ECB_CURRENCIES = new Set([
  "AUD",
  "BGN",
  "BRL",
  "CAD",
  "CHF",
  "CNY",
  "CZK",
  "DKK",
  "EUR",
  "GBP",
  "HKD",
  "HUF",
  "IDR",
  "ILS",
  "INR",
  "ISK",
  "JPY",
  "KRW",
  "MXN",
  "MYR",
  "NOK",
  "NZD",
  "PHP",
  "PLN",
  "RON",
  "SEK",
  "SGD",
  "THB",
  "TRY",
  "USD",
  "ZAR",
]);

function currentPlainDate(): string {
  return householdLocalDate(new Date());
}

/**
 * Fetch an ECB daily reference rate from Frankfurter.
 * - For dates in the future (planned expenses) or `null`, requests `/latest`.
 * - For weekends/holidays, Frankfurter automatically returns the prior ECB business day.
 * - Returns `null` on unsupported/non-fiat currencies (e.g. `UGC`), HTTP errors, or timeouts.
 */
export async function fetchFrankfurterRate(
  params: {
    baseCurrency: string;
    quoteCurrency?: string;
    date?: string | null;
  },
  options: FetchFrankfurterOptions = {},
): Promise<FrankfurterRateResult | null> {
  const baseCurrency = params.baseCurrency.trim().toUpperCase();
  const quoteCurrency = (params.quoteCurrency ?? "USD").trim().toUpperCase();

  if (
    !ISO_CURRENCY.test(baseCurrency) ||
    !ISO_CURRENCY.test(quoteCurrency) ||
    baseCurrency === quoteCurrency
  ) {
    return null;
  }

  if (
    !FRANKFURTER_ECB_CURRENCIES.has(baseCurrency) ||
    !FRANKFURTER_ECB_CURRENCIES.has(quoteCurrency)
  ) {
    return null;
  }

  // Never hit the live Frankfurter API from Vitest unless a test supplies fetchFn.
  if (
    !options.fetchFn &&
    typeof process !== "undefined" &&
    Boolean(process.env.VITEST)
  ) {
    return null;
  }

  const today = options.today ?? currentPlainDate();
  const requestedDate = params.date ?? null;
  const endpointDate =
    requestedDate && ISO_DATE.test(requestedDate) && requestedDate <= today
      ? requestedDate
      : "latest";

  const baseUrl = options.baseUrl ?? FRANKFURTER_BASE_URL;
  const url = `${baseUrl}/${endpointDate}?base=${encodeURIComponent(baseCurrency)}&symbols=${encodeURIComponent(quoteCurrency)}`;
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;

  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;

    const parsed = frankfurterResponseSchema.safeParse(await response.json());
    if (!parsed.success || parsed.data.base !== baseCurrency) return null;

    const rate = parsed.data.rates[quoteCurrency];
    if (rate === undefined || !Number.isFinite(rate) || rate <= 0) {
      return null;
    }

    return {
      rateDate: parsed.data.date,
      baseCurrency,
      quoteCurrency,
      rate,
      source: "frankfurter_ecb",
    };
  } catch {
    return null;
  }
}
