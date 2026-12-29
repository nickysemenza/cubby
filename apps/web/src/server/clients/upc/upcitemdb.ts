import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import { ExternalFetchError } from "~/server/external-fetch";
import { createLogger } from "~/server/observability/log";

import { extractBestPrice } from "./price";
import { type ExternalLookupResult, upcitemdbResponseSchema } from "./types";

const log = createLogger("UPCitemdb");

const UPCITEMDB_API_URL = "https://api.upcitemdb.com/prod/trial/lookup";
const TIMEOUT_MS = 5000;

/** The UPC source's only environmental dependencies. */
export interface UPCitemdbRuntime {
  fetch: typeof fetch;
  timeoutSignal: (milliseconds: number) => AbortSignal;
  decideOfferComparability?: Parameters<typeof extractBestPrice>[2];
}

const productionUPCitemdbRuntime: UPCitemdbRuntime = {
  fetch,
  timeoutSignal: AbortSignal.timeout,
};

/**
 * Look up product data from UPCitemdb.
 * Free trial tier: ~100 requests/day (cached results don't count against it).
 *
 * Returns `not_found` only for a definitive empty result (HTTP 200 with no
 * items, or a 404). A non-OK status (notably 429 rate-limit / 5xx) or a
 * timeout is `error` — transient, so callers must not cache it as a miss.
 */
export async function lookupUPCitemdb(
  upc: string,
  runtime: UPCitemdbRuntime = productionUPCitemdbRuntime,
): Promise<ExternalLookupResult> {
  try {
    const response = await runtime.fetch(`${UPCITEMDB_API_URL}?upc=${upc}`, {
      headers: {
        Accept: "application/json",
      },
      signal: runtime.timeoutSignal(TIMEOUT_MS),
    });

    if (!response.ok) {
      // 404 = definitively absent; anything else (429/5xx) = transient.
      if (response.status === 404) return { status: "not_found" };
      const error = new ExternalFetchError(
        `UPCitemdb request failed (HTTP ${response.status}): ${await response.text()}`,
        "upstream-refused",
        { status: response.status },
      );
      log.warn("API error", { error });
      return { status: "error", error };
    }

    const parsed = upcitemdbResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
      // A changed/malformed upstream shape is transient from our side — do NOT
      // cache it as a miss; surface as an error so the UPC is retried later.
      log.warn("Malformed response", { error: parsed.error });
      return { status: "error", error: parsed.error };
    }
    const data = parsed.data;

    if (data.items.length === 0) {
      return { status: "not_found" };
    }

    const item = data.items[0]!;

    // Extract best price from offers (API returns dollars)
    let priceDollars: number | null = null;
    if (item.offers && item.offers.length > 0) {
      if (!runtime.decideOfferComparability)
        throw new Error("UPC offer comparison decision is unavailable");
      priceDollars = await extractBestPrice(
        item.offers,
        item.title,
        runtime.decideOfferComparability,
        item.currency,
      );
    }

    return {
      status: "found",
      data: {
        name: item.title,
        manufacturer: null, // UPCitemdb doesn't have manufacturer
        brand: item.brand || null,
        category: item.category || null,
        description: item.description || null,
        priceDollars,
        imageUrl: item.images?.[0] ?? null,
        source: "upcitemdb",
        sourceData: JSON.stringify(data),
      },
    };
  } catch (error) {
    log.warn("API error", { error });
    // Transient (timeout / network) — not a definitive miss.
    return {
      status: "error",
      error:
        error instanceof Error
          ? error
          : new Error(getErrorMessage(error), { cause: error }),
    };
  }
}
