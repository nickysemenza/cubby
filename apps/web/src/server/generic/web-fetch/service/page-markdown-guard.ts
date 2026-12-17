import type { ProductFetchPageMarkdownOut } from "@cubby/schemas/product";

import { getExecutionCtx } from "~/server/cf-env";
import {
  ExternalFetchError,
  sanitizeExternalUrl,
  validateExternalHttpUrl,
} from "~/server/external-fetch";
import { MIN_BROWSER_BUDGET_MS } from "~/server/generic/web-fetch/service/gateway";
import { isUntokenizedUrl } from "~/server/generic/web-fetch/service/redact";
import {
  createSingleFlightCache,
  type SingleFlightCache,
} from "~/server/generic/web-fetch/service/single-flight-cache";

/**
 * One member-facing page read (`product.fetchPageMarkdown`) as a bounded
 * operation: every candidate URL's direct fetch and Browser Run fallback
 * share one wall-clock budget, concurrent reads of the same page share one
 * fetch, and a readable public page is served from a short in-memory cache.
 *
 * The first fetch relies on the gateway's own shared budget, which gives
 * Browser Run whatever the direct tier leaves. Later candidates split what
 * remains between the tiers, and none starts once too little is left.
 */

const PAGE_MARKDOWN_WALL_MS = 9_500;
const PAGE_MARKDOWN_CACHE_TTL_MS = 10 * 60_000;
/** Markdown is capped at 80k chars, so 64 entries stay within a few MB. */
const PAGE_MARKDOWN_CACHE_ENTRIES = 64;
const MIN_ATTEMPT_MS = 1_500;

type PageMarkdownOptions = {
  useBrowserFallback?: boolean;
  directTimeoutMs?: number;
  browserTimeoutMs?: number;
  maxChars?: number;
  signal?: AbortSignal;
};

type PageMarkdownFetch<Options> = (
  url: string,
  options?: Options,
) => Promise<ProductFetchPageMarkdownOut>;

/** Only a readable page at an un-tokenized address is worth keeping. */
const cacheablePage = (page: ProductFetchPageMarkdownOut) =>
  page.outcome === "ok" && isUntokenizedUrl(page.finalUrl);

export const createPageMarkdownCache = (now?: () => number) =>
  createSingleFlightCache<ProductFetchPageMarkdownOut>({
    ttlMs: PAGE_MARKDOWN_CACHE_TTL_MS,
    maxEntries: PAGE_MARKDOWN_CACHE_ENTRIES,
    cacheable: cacheablePage,
    now,
    flightScope: getExecutionCtx,
  });

const sharedPageMarkdownCache = createPageMarkdownCache();

function timedOut(
  url: string,
  wallMs: number,
): Extract<ProductFetchPageMarkdownOut, { outcome: "unavailable" }> {
  return {
    outcome: "unavailable",
    reason: "timeout",
    url,
    finalUrl: null,
    status: null,
    detail: `Skipped ${sanitizeExternalUrl(url)}: the ${wallMs}ms page-read budget was spent.`,
    nextAction: "retry_later",
    browserFallbackAttempted: false,
  };
}

/**
 * Wraps a page-markdown fetcher for one operation. Create one per request:
 * the wall budget starts when it is created.
 */
export function boundedPageMarkdownFetch<Options extends PageMarkdownOptions>(
  fetchMarkdown: PageMarkdownFetch<Options>,
  config: {
    wallMs?: number;
    cache?: SingleFlightCache<ProductFetchPageMarkdownOut>;
    now?: () => number;
  } = {},
): PageMarkdownFetch<Options> {
  const now = config.now ?? Date.now;
  const wallMs = config.wallMs ?? PAGE_MARKDOWN_WALL_MS;
  const cache = config.cache ?? sharedPageMarkdownCache;
  const deadline = now() + wallMs;
  let loads = 0;

  /** Later candidates get a fixed split of what is left, so the sum stays inside it. */
  const budgeted = (options: Options | undefined, left: number): Options => {
    if (loads++ === 0) return options ?? ({} as Options);
    const directTimeoutMs = Math.max(
      MIN_ATTEMPT_MS,
      Math.min(
        options?.directTimeoutMs ?? Number.POSITIVE_INFINITY,
        left - MIN_BROWSER_BUDGET_MS,
      ),
    );
    return {
      ...options,
      directTimeoutMs,
      browserTimeoutMs: Math.min(
        options?.browserTimeoutMs ?? Number.POSITIVE_INFINITY,
        Math.max(0, left - directTimeoutMs),
      ),
    } as Options;
  };

  return async (url, options) => {
    const validated = validateExternalHttpUrl(url);
    validated.hash = "";
    const pageUrl = validated.toString();
    const key = JSON.stringify([
      pageUrl,
      options?.useBrowserFallback ?? true,
      options?.maxChars ?? null,
    ]);
    const left = deadline - now();
    // A waiter stops at its own deadline; the shared fetch carries on for others.
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("page-read budget spent")),
      Math.max(0, left),
    );
    if (left <= 0) controller.abort(new Error("page-read budget spent"));
    try {
      return await cache.run(
        key,
        async (flightSignal) =>
          left < MIN_ATTEMPT_MS
            ? timedOut(pageUrl, wallMs)
            : fetchMarkdown(url, {
                ...budgeted(options, left),
                signal: flightSignal,
              }),
        { signal: controller.signal, cache: isUntokenizedUrl(pageUrl) },
      );
    } catch (error) {
      if (
        controller.signal.aborted &&
        !(error instanceof ExternalFetchError && error.code === "blocked-url")
      )
        return timedOut(pageUrl, wallMs);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}
