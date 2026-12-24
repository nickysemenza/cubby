import type { WScrapedRecipe } from "@cubby/recipebridge/html";
import { sanitizeSectionName } from "@cubby/schemas/codec";
import type { ImportRecipe } from "@cubby/schemas/import-recipe";
import type {
  ProductFetchPageMarkdownOut,
  ProductFetchPageMarkdownUnavailableReason,
} from "@cubby/schemas/product";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { WebFetchCaller } from "@cubby/schemas/web-fetch";

import { wRecipeYieldToRecipeYield } from "~/lib/import-recipe-normalizer";
import {
  ExternalFetchError,
  type fetchExternalResponse,
  sanitizeExternalUrl,
  validateExternalHttpUrl,
} from "~/server/external-fetch";
import type { BrowserRunBinding } from "~/server/generic/web-fetch/service/browser-run";
import {
  BROWSER_ESCALATION_STATUSES,
  fetchWebResource,
  type WebFetchResult,
} from "~/server/generic/web-fetch/service/gateway";
import {
  CHALLENGE_SHELL_PATTERNS,
  hasStructuredMetadata,
} from "~/server/generic/web-fetch/service/readable-markdown";
import { htmlWasm } from "~/server/wasm-html";

export type { BrowserRunBinding } from "~/server/generic/web-fetch/service/browser-run";

const MAX_PAGE_MARKDOWN_CHARS = 80_000;
const DEFAULT_PAGE_MARKDOWN_DIRECT_TIMEOUT_MS = 5_000;
/**
 * Shared wall-clock budget for non-enrichment callers (e.g. `receipt_page`).
 * `product_enrichment` keeps its tighter 9s gateway wall budget so direct HTTP
 * and Browser Run finish well inside the 18s MCP read deadline.
 */
const DEFAULT_PAGE_MARKDOWN_WALL_TIMEOUT_MS = 14_000;

/** Who asked for a page, threaded into the web-fetch attempt log. */
interface WebFetchAttribution {
  caller?: WebFetchCaller;
  entityType?: string | null;
  entityId?: string | null;
  runId?: string | null;
}

export interface ScraperFetchOptions extends WebFetchAttribution {
  fetchResponse?: typeof fetchExternalResponse;
  browser?: BrowserRunBinding | null;
  parseRecipe?: typeof htmlWasm.parse_scraped_recipe;
  directTimeoutMs?: number;
  browserTimeoutMs?: number;
}

export interface PageMarkdownFetchOptions extends WebFetchAttribution {
  fetchResponse?: typeof fetchExternalResponse;
  browser?: BrowserRunBinding | null;
  useBrowserFallback?: boolean;
  directTimeoutMs?: number;
  browserTimeoutMs?: number;
  wallTimeoutMs?: number;
  maxChars?: number;
  signal?: AbortSignal;
}

const isChefStepsHost = (url: URL): boolean =>
  url.hostname === "chefsteps.com" || url.hostname === "www.chefsteps.com";

export const hasUsableRecipeContent = (scraped: WScrapedRecipe): boolean =>
  scraped.sections.some(
    (section) =>
      section.ingredients.length > 0 || section.instructions.length > 0,
  );

const isTimeoutMessage = (message: string): boolean =>
  /\b(?:timed?\s*out|timeout|aborted)\b/iu.test(message);

/** A direct ExternalFetchError (body limit, content type) stays fatal for recipes. */
const directFetchError = (result: WebFetchResult): ExternalFetchError | null =>
  result.direct.error instanceof ExternalFetchError
    ? result.direct.error
    : null;

export type RecipePageFetchOutcome =
  | {
      kind: "scraped";
      recipe: ImportRecipe;
      finalUrl: string;
    }
  | {
      kind: "unstructured";
      html?: string;
      markdown?: string;
      title?: string | null;
      finalUrl: string;
      directFailureReason: string | null;
    };

/**
 * Fetch a recipe URL through the web-fetch gateway: the fast $0 structured
 * scraper on the direct page first, escalating to Browser Run `/content` (and
 * retrying the structured parse) when the page carries no usable recipe,
 * before returning any captured HTML or Browser Run `/markdown` for
 * downstream page-gating and LLM extraction.
 */
export const fetchRecipePageOrScrape = async (
  url: string,
  options?: ScraperFetchOptions,
): Promise<RecipePageFetchOutcome> => {
  const validatedUrl = validateExternalHttpUrl(url);
  const parseRecipe = options?.parseRecipe ?? htmlWasm.parse_scraped_recipe;

  let directUrl: string | undefined;
  if (isChefStepsHost(validatedUrl)) {
    const activityId = validatedUrl.pathname.split("/").filter(Boolean).pop();
    if (activityId)
      directUrl = `https://www.chefsteps.com/api/v0/activities/${activityId}`;
  }

  const scraped: { value: { recipe: ImportRecipe; finalUrl: string } | null } =
    { value: null };
  const result = await fetchWebResource(
    {
      url: validatedUrl,
      caller: options?.caller ?? "recipe_import",
      entityType: options?.entityType,
      entityId: options?.entityId,
      runId: options?.runId,
      directUrl,
      browserAction: "content",
      contentTypes: [
        "text/html",
        "text/plain",
        "application/xhtml+xml",
        "application/json",
      ],
      directTimeoutMs: options?.directTimeoutMs,
      browserTimeoutMs: options?.browserTimeoutMs,
      accept: (document) => {
        const direct = document.tier === "direct_http";
        try {
          const parsed = parseRecipe(
            document.body,
            direct ? (directUrl ?? validatedUrl.toString()) : document.finalUrl,
          );
          if (hasUsableRecipeContent(parsed)) {
            scraped.value = {
              recipe: scrapedToImportRecipe(parsed),
              finalUrl: document.finalUrl,
            };
            return { accepted: true };
          }
          return {
            accepted: false,
            reason: `${direct ? "direct fetch" : "Browser Run"} returned HTML without usable recipe content`,
          };
        } catch (error) {
          return { accepted: false, reason: getErrorMessage(error) };
        }
      },
    },
    { fetchResponse: options?.fetchResponse, browser: options?.browser },
  );
  if (scraped.value) return { kind: "scraped", ...scraped.value };

  const fatal = directFetchError(result);
  if (fatal) throw fatal;
  const directStatus = result.direct.status;
  if (
    directStatus !== null &&
    directStatus >= 400 &&
    !BROWSER_ESCALATION_STATUSES.has(directStatus)
  )
    throw new ExternalFetchError(
      `Recipe source returned ${directStatus}`,
      "upstream-refused",
      { status: directStatus },
    );

  const directFailureReason = result.direct.failure;
  const directDocument = result.direct.document;
  const directHtml =
    directDocument &&
    directDocument.format !== "json" &&
    directDocument.body.trim().length > 0
      ? directDocument
      : null;
  const rendered = result.browser.document;
  if (rendered && rendered.body.trim().length > 0)
    return {
      kind: "unstructured",
      html: rendered.body,
      title: rendered.title ?? directHtml?.title ?? null,
      finalUrl: rendered.finalUrl,
      directFailureReason,
    };

  if (result.browser.attempted && !directHtml) {
    // Rendered HTML failed: Browser Run /markdown can still read the page.
    const markdown = await fetchWebResource(
      {
        url: validatedUrl,
        caller: options?.caller ?? "recipe_import",
        entityType: options?.entityType,
        entityId: options?.entityId,
        runId: options?.runId,
        tier: "browser_run",
        browserAction: "markdown",
        browserTimeoutMs: options?.browserTimeoutMs,
      },
      { browser: options?.browser },
    );
    const md = markdown.browser.document;
    if (md && md.body.trim().length > 0)
      return {
        kind: "unstructured",
        markdown: md.body,
        title: md.title,
        finalUrl: md.finalUrl,
        directFailureReason,
      };
    throw new ExternalFetchError(
      `Failed to scrape recipe from ${sanitizeExternalUrl(validatedUrl)}: direct fetch failed (${directFailureReason}); Browser Run fallback failed (${result.browser.failure}). Paste the page HTML manually.`,
      "upstream-refused",
      { cause: result.browser.error ?? undefined },
    );
  }

  if (directHtml)
    return {
      kind: "unstructured",
      html: directHtml.body,
      title: directHtml.title,
      finalUrl: result.finalUrl,
      directFailureReason,
    };

  throw new ExternalFetchError(
    `Failed to scrape recipe from ${sanitizeExternalUrl(validatedUrl)}: ${directFailureReason ?? result.errorDetail}. Browser Run fallback is unavailable (${result.browser.failure ?? "not attempted"}); paste the page HTML manually.`,
    "upstream-refused",
  );
};

/**
 * Fetch a public web page (e.g. a product listing during enrichment) as readable
 * Markdown through the web-fetch gateway: a fast direct HTTP fetch first,
 * escalating to Cloudflare Browser Run `/markdown` only when the origin blocks
 * plain HTTP or serves a JS-only/challenge shell. Expected external retailer
 * failures (HTTP 403/bot blocks, JS shells, timeouts, 404s) return typed
 * `{ outcome: "unavailable" }` workflow outcomes instead of throwing; SSRF URL
 * policy refusals still throw.
 */
export const fetchPageMarkdownWithBrowserFallback = async (
  url: string,
  options?: PageMarkdownFetchOptions,
): Promise<ProductFetchPageMarkdownOut> => {
  const validatedUrl = validateExternalHttpUrl(url);
  const allowBrowserFallback = options?.useBrowserFallback ?? true;
  const maxChars = options?.maxChars ?? MAX_PAGE_MARKDOWN_CHARS;
  const pageUrl = validatedUrl.toString();
  const sanitized = sanitizeExternalUrl(validatedUrl);

  const caller = options?.caller ?? "product_enrichment";
  const result = await fetchWebResource(
    {
      url: validatedUrl,
      caller,
      entityType: options?.entityType,
      entityId: options?.entityId,
      runId: options?.runId,
      headers: {
        Accept: "text/markdown, text/html, text/plain;q=0.9, */*;q=0.1",
      },
      browserAction: "markdown",
      useBrowser: allowBrowserFallback,
      directTimeoutMs:
        options?.directTimeoutMs ?? DEFAULT_PAGE_MARKDOWN_DIRECT_TIMEOUT_MS,
      browserTimeoutMs: options?.browserTimeoutMs,
      wallTimeoutMs:
        options?.wallTimeoutMs ??
        (caller === "product_enrichment"
          ? undefined
          : DEFAULT_PAGE_MARKDOWN_WALL_TIMEOUT_MS),
      signal: options?.signal,
    },
    { fetchResponse: options?.fetchResponse, browser: options?.browser },
  );

  const unavailable = (params: {
    reason: ProductFetchPageMarkdownUnavailableReason;
    status: number | null;
    detail: string;
    browserFallbackAttempted: boolean;
  }): ProductFetchPageMarkdownOut => ({
    outcome: "unavailable",
    reason: params.reason,
    url: pageUrl,
    finalUrl: result.finalUrl,
    status: params.status,
    detail: params.detail,
    nextAction:
      params.reason === "timeout" ||
      params.reason === "network_error" ||
      (params.reason === "http_error" && (params.status ?? 0) >= 500)
        ? "retry_later"
        : params.reason === "http_error" ||
            params.reason === "unsupported_content_type"
          ? "verify_url"
          : "use_signed_in_chrome",
    browserFallbackAttempted: params.browserFallbackAttempted,
  });

  if (result.outcome === "ok" && result.document) {
    const document = result.document;
    const trimmed = document.markdown.trim();
    const truncated = trimmed.length > maxChars;
    // Browser Run returns Markdown, so a rendered page keeps the structured
    // metadata its direct HTML published.
    const structured = [document.structured, result.direct.document?.structured]
      .filter(hasStructuredMetadata)
      .at(0);
    return {
      outcome: "ok",
      url: pageUrl,
      finalUrl: document.finalUrl,
      title: document.title,
      markdown: truncated ? trimmed.slice(0, maxChars) : trimmed,
      source: document.tier === "browser_run" ? "browser_run" : "fetch",
      status: document.status,
      truncated,
      browserMsUsed: document.browserMsUsed,
      ...(structured ? { structured } : {}),
    };
  }

  const direct = result.direct;
  const directStatus = direct.status;
  if (direct.error instanceof ExternalFetchError)
    return unavailable({
      reason:
        direct.error.code === "unexpected-content-type"
          ? "unsupported_content_type"
          : "network_error",
      status: directStatus,
      detail: direct.error.message,
      browserFallbackAttempted: false,
    });
  if (
    directStatus !== null &&
    directStatus >= 400 &&
    !BROWSER_ESCALATION_STATUSES.has(directStatus)
  )
    return unavailable({
      reason: "http_error",
      status: directStatus,
      detail: `Page source returned HTTP ${directStatus} for ${sanitized}.`,
      browserFallbackAttempted: false,
    });

  const directReasonKind: ProductFetchPageMarkdownUnavailableReason =
    direct.failureKind === "timeout"
      ? "timeout"
      : direct.failureKind === "bot_blocked" ||
          direct.failureKind === "cooldown"
        ? "bot_blocked"
        : direct.failureKind === "rejected"
          ? direct.document &&
            CHALLENGE_SHELL_PATTERNS.some((pattern) =>
              pattern.test(direct.document?.markdown ?? ""),
            )
            ? "bot_blocked"
            : "js_shell_or_empty"
          : "network_error";

  const browser = result.browser;
  if (!browser.attempted)
    return unavailable({
      reason: directReasonKind,
      status: directStatus,
      detail: `Failed to fetch page markdown from ${sanitized}: ${direct.failure}. Browser Run fallback is ${allowBrowserFallback ? `unavailable (${browser.failure ?? "not attempted"})` : "disabled"}.`,
      browserFallbackAttempted: false,
    });

  if (browser.document)
    return unavailable({
      reason: "js_shell_or_empty",
      status: browser.document.status,
      detail: `Failed to fetch page markdown from ${sanitized}: direct fetch failed (${direct.failure}); Browser Run returned empty markdown.`,
      browserFallbackAttempted: true,
    });

  const browserMessage = browser.failure ?? "Browser Run failed";
  const renderedStatusMatch = /rendered page returned HTTP (\d{3})/u.exec(
    browserMessage,
  );
  const renderedStatus = renderedStatusMatch
    ? Number.parseInt(renderedStatusMatch[1]!, 10)
    : null;
  return unavailable({
    reason: isTimeoutMessage(browserMessage)
      ? "timeout"
      : renderedStatus !== null &&
          BROWSER_ESCALATION_STATUSES.has(renderedStatus)
        ? "bot_blocked"
        : renderedStatus !== null && renderedStatus >= 400
          ? "http_error"
          : directReasonKind,
    status: renderedStatus ?? directStatus,
    detail: `Failed to fetch page markdown from ${sanitized}: direct fetch failed (${direct.failure}); Browser Run fallback failed (${browserMessage}).`,
    browserFallbackAttempted: true,
  });
};

// The scraper's WASM output → the shared `ImportRecipe` carrier. Yield arrives
// already structured (`WRecipeYield`) and is projected to the v2 `RecipeYield`
// schema (preserving singular count nouns, `equivalents[]`, `raw`, and `servings`).
export const scrapedToImportRecipe = (w: WScrapedRecipe): ImportRecipe => {
  const recipeYield = wRecipeYieldToRecipeYield(w.recipe_yield) ?? undefined;
  return {
    meta: {
      title: w.name,
      description: w.description,
      recipe_yield: recipeYield,
      // JSON-LD durations are ISO-8601, so the scraper always fills a count
      // alongside each prose string — unlike the EPUB path, where a count can
      // legitimately be absent while the string is present.
      times: w.times,
      equipment: w.equipment?.length ? w.equipment : undefined,
      notes: w.notes?.length ? w.notes : undefined,
      category: w.category,
      cuisine: w.cuisine,
      keywords: w.keywords?.length ? w.keywords : undefined,
      author: w.author,
    },
    sections: w.sections.map((section) => ({
      name: sanitizeSectionName(section.name) ?? undefined,
      ingredients: section.ingredients,
      instructions: section.instructions,
    })),
    servings:
      recipeYield?.servings?.max != null &&
      recipeYield.servings.max > recipeYield.servings.min
        ? undefined
        : (w.servings ?? recipeYield?.servings?.min),
    image: w.image ? { kind: "url", url: w.image } : undefined,
    // Carried for provenance; the converter doesn't store it yet (see docs/todos).
    url: w.url,
  };
};
