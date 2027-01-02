import { and, desc, eq, gte, lte } from "drizzle-orm";

import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import {
  type FetchFrankfurterOptions,
  FRANKFURTER_ECB_CURRENCIES,
  fetchFrankfurterRate,
} from "~/server/clients/frankfurter";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { exchangeRate } from "~/server/db/schema";

export interface CachedExchangeRate {
  rateDate: string;
  rate: number;
  source: string;
}

const ISO_CURRENCY = /^[A-Z]{3}$/u;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;
/** A `/latest` rate this recent is still today's reference (weekends, holidays). */
const LATEST_CACHE_DAYS = 3;
/** Offline, a historical date falls back to the nearest prior cached rate this close. */
const HISTORICAL_FALLBACK_DAYS = 10;
/** Offline, a current or future date falls back to a cached rate this close to today. */
const LATEST_FALLBACK_DAYS = 7;
/** A Monday, so whole weeks from it put Saturday and Sunday at offsets 5 and 6. */
const MONDAY = "1970-01-05";

/** ECB publishes no weekend rate: a Saturday or Sunday reads Friday's (or earlier). */
const isWeekend = (date: string) =>
  ((plainDateDaysBetween(MONDAY, date) % 7) + 7) % 7 >= 5;

/** The newest cached rate for the pair on a day in `[from, to]`. */
async function cachedRate(
  db: Database,
  pair: { baseCurrency: string; quoteCurrency: string },
  from: string,
  to: string,
): Promise<CachedExchangeRate | null> {
  const [row] = await getDb(db)
    .select({
      rateDate: exchangeRate.rateDate,
      rate: exchangeRate.rate,
      source: exchangeRate.source,
    })
    .from(exchangeRate)
    .where(
      and(
        eq(exchangeRate.baseCurrency, pair.baseCurrency),
        eq(exchangeRate.quoteCurrency, pair.quoteCurrency),
        gte(exchangeRate.rateDate, from),
        lte(exchangeRate.rateDate, to),
      ),
    )
    .orderBy(desc(exchangeRate.rateDate))
    .limit(1);
  return row ?? null;
}

/**
 * DB-only cached exchange rate lookup (never performs network I/O, safe under
 * `withMoneyLock`). Reads the exact date (or prior business day on weekends)
 * and falls back to the nearest prior cached rate within `HISTORICAL_FALLBACK_DAYS`.
 */
function normalizeRateRequest(
  params: {
    baseCurrency: string;
    quoteCurrency?: string;
    date?: string | null;
  },
  today: string,
  requireFrankfurterSupport: boolean,
) {
  const baseCurrency = params.baseCurrency.trim().toUpperCase();
  const quoteCurrency = (params.quoteCurrency ?? "USD").trim().toUpperCase();
  if (
    baseCurrency === quoteCurrency ||
    !ISO_CURRENCY.test(baseCurrency) ||
    !ISO_CURRENCY.test(quoteCurrency) ||
    (requireFrankfurterSupport &&
      (!FRANKFURTER_ECB_CURRENCIES.has(baseCurrency) ||
        !FRANKFURTER_ECB_CURRENCIES.has(quoteCurrency)))
  )
    return null;
  const historical =
    params.date && ISO_DATE.test(params.date) && params.date <= today
      ? params.date
      : null;
  return { pair: { baseCurrency, quoteCurrency }, historical };
}

function cachedRateWithFallback(
  db: Database,
  pair: { baseCurrency: string; quoteCurrency: string },
  historical: string | null,
  today: string,
) {
  const anchor = historical ?? today;
  return cachedRate(
    db,
    pair,
    shiftPlainDate(
      anchor,
      -(historical ? HISTORICAL_FALLBACK_DAYS : LATEST_FALLBACK_DAYS),
    ),
    anchor,
  );
}

export async function getCachedExchangeRate(
  db: Database,
  params: {
    baseCurrency: string;
    quoteCurrency?: string;
    date?: string | null;
  },
  today = householdLocalDate(new Date()),
): Promise<CachedExchangeRate | null> {
  const request = normalizeRateRequest(params, today, false);
  if (!request) return null;
  return cachedRateWithFallback(db, request.pair, request.historical, today);
}

/**
 * The ECB reference rate (`quoteCurrency` per one `baseCurrency`) for `date`,
 * read through the `ExchangeRate` cache. A past date reads its own day; a
 * missing, current or future date reads the latest published rate. Frankfurter
 * fills a cache miss, and when it cannot be reached the nearest prior cached
 * rate stands in. Null for unsupported or non-fiat codes, or with no rate at all.
 */
export async function getOrFetchExchangeRate(
  db: Database,
  params: {
    baseCurrency: string;
    quoteCurrency?: string;
    date?: string | null;
  },
  options: FetchFrankfurterOptions = {},
): Promise<CachedExchangeRate | null> {
  const today = options.today ?? householdLocalDate(new Date());
  const request = normalizeRateRequest(params, today, true);
  if (!request) return null;
  const { pair, historical } = request;

  const cached = historical
    ? await cachedRate(
        db,
        pair,
        isWeekend(historical) ? shiftPlainDate(historical, -4) : historical,
        historical,
      )
    : await cachedRate(
        db,
        pair,
        shiftPlainDate(today, -LATEST_CACHE_DAYS),
        today,
      );
  if (cached) return cached;

  const fetched = await fetchFrankfurterRate(
    { baseCurrency, quoteCurrency, date: historical },
    { ...options, today },
  );
  if (fetched) {
    // A weekend or holiday answers with the prior business day; that day keys it.
    await getDb(db)
      .insert(exchangeRate)
      .values({
        rateDate: fetched.rateDate,
        baseCurrency,
        quoteCurrency,
        rate: fetched.rate,
        source: fetched.source,
      })
      .onConflictDoNothing({
        target: [
          exchangeRate.rateDate,
          exchangeRate.baseCurrency,
          exchangeRate.quoteCurrency,
        ],
      });
    return {
      rateDate: fetched.rateDate,
      rate: fetched.rate,
      source: fetched.source,
    };
  }

  return cachedRateWithFallback(db, pair, historical, today);
}
