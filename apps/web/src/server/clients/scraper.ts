import type {
  BrowserRun,
  BrowserRunResourceType,
} from "@cloudflare/workers-types";
import type { WScrapedRecipe } from "@cubby/recipebridge/worker";
import { sanitizeSectionName } from "@cubby/schemas/codec";
import type { ImportRecipe } from "@cubby/schemas/import-recipe";
import type {
  ProductFetchPageMarkdownOut,
  ProductFetchPageMarkdownUnavailableReason,
} from "@cubby/schemas/product";
import { getErrorMessage } from "@cubby/shared";
import {
  assertResponseContentType,
  ExternalFetchError,
  fetchExternalResponse,
  MAX_EXTERNAL_HTML_BYTES,
  readResponseWithLimit,
  sanitizeExternalUrl,
  validateExternalHttpUrl,
} from "@cubby/shared/external-fetch";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import { wRecipeYieldToRecipeYield } from "~/lib/import-recipe-normalizer";
import { getBrowser } from "~/server/cf-env";
import { wasm } from "~/server/wasm";

const log = createLogger("scraper");

/** HTTP statuses that indicate a bot block or challenge worth retrying via Browser Run. */
const BROWSER_FALLBACK_STATUSES = new Set([402, 403, 406, 429, 503]);
const DEFAULT_DIRECT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_BROWSER_TIMEOUT_MS = 25_000;
const BROWSER_GOTO_TIMEOUT_MAX_MS = 15_000;
const BROWSER_ACTION_TIMEOUT_MAX_MS = 10_000;
const MAX_PAGE_MARKDOWN_CHARS = 80_000;
const MIN_DIRECT_HTML_TEXT_CHARS = 120;
const CHALLENGE_CHECK_MAX_CHARS = 1_500;
const BROWSER_REJECT_RESOURCE_TYPES: BrowserRunResourceType[] = [
  "image",
  "media",
  "font",
  "stylesheet",
];

const CHALLENGE_SHELL_PATTERNS = [
  /\b(?:enable|turn on)\s+javascript\b/iu,
  /\bjavascript\s+(?:is\s+required|must\s+be\s+enabled)\b/iu,
  /\b(?:checking your browser|just a moment|verify you are human|are you a robot|robot or human|pardon our interruption|access denied|attention required)\b/iu,
  /\bplease\s+enable\s+cookies\b/iu,
];

const browserRunMetaSchema = z.object({
  status: z.number().int(),
  title: z.string().optional(),
  finalUrl: z.string().optional(),
});

const browserRunSuccessSchema = z.object({
  success: z.literal(true),
  result: z.string(),
  meta: browserRunMetaSchema.optional(),
});

const browserRunErrorSchema = z.object({
  success: z.literal(false),
  errors: z.array(
    z.object({
      message: z.string(),
      code: z.number().optional(),
      detail: z.string().optional(),
    }),
  ),
});

export type BrowserRunBinding = Pick<BrowserRun, "quickAction">;

export interface ScraperFetchOptions {
  fetchResponse?: typeof fetchExternalResponse;
  browser?: BrowserRunBinding | null;
  parseRecipe?: typeof wasm.parse_scraped_recipe;
  directTimeoutMs?: number;
  browserTimeoutMs?: number;
}

export interface PageMarkdownFetchOptions {
  fetchResponse?: typeof fetchExternalResponse;
  browser?: BrowserRunBinding | null;
  useBrowserFallback?: boolean;
  directTimeoutMs?: number;
  browserTimeoutMs?: number;
  maxChars?: number;
}

interface BrowserQuickActionResult {
  content: string;
  finalUrl: string;
  title: string | null;
  status: number;
  browserMsUsed: number | null;
}

const isChefStepsHost = (url: URL): boolean =>
  url.hostname === "chefsteps.com" || url.hostname === "www.chefsteps.com";

export const hasUsableRecipeContent = (scraped: WScrapedRecipe): boolean =>
  scraped.sections.some(
    (section) =>
      section.ingredients.length > 0 || section.instructions.length > 0,
  );

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = promise.catch((error) => {
    throw error;
  });
  // SILENT: prevent unhandled rejection if the deadline fires before the underlying call settles.
  void settled.catch(() => undefined);
  try {
    return await Promise.race([
      settled,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function parseBrowserMsUsed(response: Response): number | null {
  const raw = response.headers.get("X-Browser-Ms-Used");
  if (!raw || raw.trim() === "") return null;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function formatBrowserRunErrorBody(bodyText: string, status: number): string {
  try {
    const parsed = browserRunErrorSchema.safeParse(JSON.parse(bodyText));
    if (parsed.success && parsed.data.errors.length > 0) {
      return parsed.data.errors
        .map((error) =>
          error.detail ? `${error.message} (${error.detail})` : error.message,
        )
        .join("; ");
    }
  } catch {
    // SILENT: non-JSON Browser Run error bodies fall back to the raw status/snippet below.
  }
  const snippet = bodyText.trim().slice(0, 200);
  return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

async function runBrowserQuickAction(
  browser: BrowserRunBinding,
  action: "content" | "markdown",
  url: string | URL,
  timeoutMs: number,
): Promise<BrowserQuickActionResult> {
  // Always enforce SSRF validation right at the Browser Run boundary.
  const validatedUrl = validateExternalHttpUrl(url);
  const gotoTimeout = Math.max(
    1_000,
    Math.min(timeoutMs, BROWSER_GOTO_TIMEOUT_MAX_MS),
  );
  const actionTimeout = Math.max(
    1_000,
    Math.min(timeoutMs, BROWSER_ACTION_TIMEOUT_MAX_MS),
  );

  const execute = async (): Promise<BrowserQuickActionResult> => {
    const quickActionOptions = {
      url: validatedUrl.toString(),
      gotoOptions: {
        waitUntil: "networkidle2" as const,
        timeout: gotoTimeout,
      },
      actionTimeout,
      rejectResourceTypes: BROWSER_REJECT_RESOURCE_TYPES,
    };
    const rawResponse =
      action === "content"
        ? await browser.quickAction("content", quickActionOptions)
        : await browser.quickAction("markdown", quickActionOptions);
    // SAFETY: workerd's BrowserRun returns the Fetch API Response, which differs
    // from DOM's Response only in HeadersIterator[Symbol.dispose].
    const response = rawResponse as unknown as Response;
    const browserMsUsed = parseBrowserMsUsed(response);
    const bodyText = new TextDecoder().decode(
      await readResponseWithLimit(response, MAX_EXTERNAL_HTML_BYTES),
    );
    if (!response.ok) {
      throw new Error(
        `Browser Run ${action} failed (${formatBrowserRunErrorBody(bodyText, response.status)})`,
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(bodyText);
    } catch {
      throw new Error(`Browser Run ${action} returned non-JSON response`);
    }

    const parsed = browserRunSuccessSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error(
        `Browser Run ${action} failed (${formatBrowserRunErrorBody(bodyText, response.status)})`,
      );
    }

    const finalUrl = parsed.data.meta?.finalUrl
      ? validateExternalHttpUrl(parsed.data.meta.finalUrl).toString()
      : validatedUrl.toString();
    const pageStatus = parsed.data.meta?.status ?? 200;
    if (pageStatus >= 400) {
      throw new Error(`rendered page returned HTTP ${pageStatus}`);
    }

    return {
      content: parsed.data.result,
      finalUrl,
      title: parsed.data.meta?.title?.trim() || null,
      status: pageStatus,
      browserMsUsed,
    };
  };

  return withTimeout(
    execute(),
    timeoutMs,
    `Browser Run ${action} timed out after ${timeoutMs}ms`,
  );
}

const decodeHtmlEntities = (text: string): string =>
  text
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&apos;/giu, "'");

function htmlToReadableMarkdown(html: string): {
  title: string | null;
  markdown: string;
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html);
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/gu, ""))
        .replace(/\s+/gu, " ")
        .trim() || null
    : null;

  let text = html
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(
      /<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/giu,
      " ",
    )
    .replace(
      /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/giu,
      (_, level: string, inner: string) => {
        const heading = decodeHtmlEntities(inner.replace(/<[^>]+>/gu, ""))
          .replace(/\s+/gu, " ")
          .trim();
        return heading ? `\n\n${"#".repeat(Number(level))} ${heading}\n\n` : "";
      },
    )
    .replace(
      /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu,
      (_, href: string, inner: string) => {
        const label = decodeHtmlEntities(inner.replace(/<[^>]+>/gu, ""))
          .replace(/\s+/gu, " ")
          .trim();
        if (!label) return "";
        const safeHref = href.trim();
        if (
          (safeHref.startsWith("https://") ||
            safeHref.startsWith("http://") ||
            safeHref.startsWith("/")) &&
          safeHref !== label
        ) {
          return `[${label}](${safeHref})`;
        }
        return label;
      },
    )
    .replace(/<li\b[^>]*>/giu, "\n- ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:td|th)>/giu, " | ")
    .replace(
      /<\/(?:p|div|section|article|main|header|footer|aside|nav|ul|ol|li|tr|table|blockquote|pre|dl|dt|dd)>/giu,
      "\n",
    )
    .replace(/<[^>]+>/gu, " ");

  text = decodeHtmlEntities(text)
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

  return { title, markdown: text };
}

function detectJsShellOrChallenge(
  markdown: string,
  rawHtml: string,
): string | null {
  const nonWhitespaceLength = markdown.replace(/\s+/gu, "").length;
  if (nonWhitespaceLength === 0) {
    return "direct fetch returned empty HTML content";
  }
  if (
    nonWhitespaceLength < CHALLENGE_CHECK_MAX_CHARS &&
    CHALLENGE_SHELL_PATTERNS.some((pattern) => pattern.test(markdown))
  ) {
    return "direct fetch returned a JavaScript or bot-challenge shell";
  }
  if (
    nonWhitespaceLength < MIN_DIRECT_HTML_TEXT_CHARS &&
    /<script\b/iu.test(rawHtml)
  ) {
    return `direct fetch returned a minimal JS shell (${nonWhitespaceLength} chars)`;
  }
  return null;
}

/**
 * Run the direct fetch, mapping transport failures (bot-tarpit timeouts,
 * HTTP/2 resets, TLS and DNS errors) to a Browser Run fallback reason. URL
 * policy and body-limit refusals stay fatal.
 */
async function directFetchOrFailureReason(
  fetch: () => Promise<Response>,
): Promise<Response | string> {
  try {
    return await fetch();
  } catch (error) {
    if (error instanceof ExternalFetchError) throw error;
    return `direct fetch failed: ${getErrorMessage(error)}`;
  }
}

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
 * Fetch a recipe URL with the fast $0 structured scraper first, falling back to
 * Browser Run `/content` (and retrying structured parse) before returning any
 * captured HTML or Browser Run `/markdown` for downstream page-gating and LLM
 * extraction.
 */
export const fetchRecipePageOrScrape = async (
  url: string,
  options?: ScraperFetchOptions,
): Promise<RecipePageFetchOutcome> => {
  const validatedUrl = validateExternalHttpUrl(url);
  const fetchResponse = options?.fetchResponse ?? fetchExternalResponse;
  const parseRecipe = options?.parseRecipe ?? wasm.parse_scraped_recipe;
  const directTimeoutMs =
    options?.directTimeoutMs ?? DEFAULT_DIRECT_FETCH_TIMEOUT_MS;
  const browserTimeoutMs =
    options?.browserTimeoutMs ?? DEFAULT_BROWSER_TIMEOUT_MS;

  let fetchUrl = validatedUrl.toString();
  let finalUrl = fetchUrl;
  if (isChefStepsHost(validatedUrl)) {
    const activityId = validatedUrl.pathname.split("/").filter(Boolean).pop();
    if (activityId) {
      fetchUrl = `https://www.chefsteps.com/api/v0/activities/${activityId}`;
    }
  }

  let directFailureReason: string | null = null;
  let directHtml: string | undefined;
  let directTitle: string | null = null;

  const response = await directFetchOrFailureReason(() =>
    fetchResponse(fetchUrl, {
      method: "GET",
      timeoutMs: directTimeoutMs,
      onRedirect: (target) => {
        finalUrl = target.toString();
      },
    }),
  );

  if (typeof response === "string") {
    directFailureReason = response;
  } else if (!response.ok) {
    if (!BROWSER_FALLBACK_STATUSES.has(response.status)) {
      throw new ExternalFetchError(
        `Recipe source returned ${response.status}`,
        "upstream-refused",
        { status: response.status },
      );
    }
    directFailureReason = `HTTP ${response.status}`;
  } else {
    const contentType = assertResponseContentType(response, [
      "text/html",
      "text/plain",
      "application/xhtml+xml",
      "application/json",
    ]);
    const html = new TextDecoder().decode(
      await readResponseWithLimit(response, MAX_EXTERNAL_HTML_BYTES),
    );
    try {
      const parsed = parseRecipe(html, fetchUrl);
      if (hasUsableRecipeContent(parsed)) {
        return {
          kind: "scraped",
          recipe: scrapedToImportRecipe(parsed),
          finalUrl,
        };
      }
      directFailureReason =
        "direct fetch returned HTML without usable recipe content";
    } catch (error) {
      directFailureReason = getErrorMessage(error);
    }
    if (contentType !== "application/json" && html.trim().length > 0) {
      directHtml = html;
      directTitle = htmlToReadableMarkdown(html).title;
    }
  }

  const browser =
    options?.browser !== undefined ? options.browser : getBrowser();

  if (browser) {
    log.info("Falling back to Browser Run for recipe fetch", {
      url: sanitizeExternalUrl(validatedUrl),
      reason: directFailureReason,
    });
    try {
      const rendered = await runBrowserQuickAction(
        browser,
        "content",
        validatedUrl,
        browserTimeoutMs,
      );
      try {
        const parsed = parseRecipe(rendered.content, rendered.finalUrl);
        if (hasUsableRecipeContent(parsed)) {
          return {
            kind: "scraped",
            recipe: scrapedToImportRecipe(parsed),
            finalUrl: rendered.finalUrl,
          };
        }
      } catch {
        // SILENT: unstructured rendered page continues to readable Markdown + LLM path.
      }
      if (rendered.content.trim().length > 0) {
        return {
          kind: "unstructured",
          html: rendered.content,
          title: rendered.title ?? directTitle,
          finalUrl: rendered.finalUrl,
          directFailureReason,
        };
      }
    } catch (browserError) {
      if (browserError instanceof ExternalFetchError) throw browserError;
      // Try Browser Run /markdown if /content failed and we don't have direct HTML.
      if (!directHtml) {
        try {
          const md = await runBrowserQuickAction(
            browser,
            "markdown",
            validatedUrl,
            browserTimeoutMs,
          );
          if (md.content.trim().length > 0) {
            return {
              kind: "unstructured",
              markdown: md.content,
              title: md.title ?? directTitle,
              finalUrl: md.finalUrl,
              directFailureReason,
            };
          }
        } catch (markdownError) {
          if (markdownError instanceof ExternalFetchError) throw markdownError;
        }
        throw new ExternalFetchError(
          `Failed to scrape recipe from ${sanitizeExternalUrl(validatedUrl)}: direct fetch failed (${directFailureReason}); Browser Run fallback failed (${getErrorMessage(browserError)}). Paste the page HTML manually.`,
          "upstream-refused",
          { cause: browserError },
        );
      }
    }
  }

  if (directHtml) {
    return {
      kind: "unstructured",
      html: directHtml,
      title: directTitle,
      finalUrl,
      directFailureReason,
    };
  }

  throw new ExternalFetchError(
    `Failed to scrape recipe from ${sanitizeExternalUrl(validatedUrl)}: ${directFailureReason}. Browser Run fallback is unavailable; paste the page HTML manually.`,
    "upstream-refused",
  );
};

/**
 * Fetch a public web page (e.g. a product listing during enrichment) as readable
 * Markdown: tries a fast direct HTTP fetch first, falling back to Cloudflare
 * Browser Run `/markdown` only when the origin blocks plain HTTP or serves a
 * JS-only/challenge shell. Expected external retailer failures (HTTP 403/bot
 * blocks, JS shells, timeouts, 404s) return typed `{ outcome: "unavailable" }`
 * workflow outcomes instead of throwing; SSRF URL policy refusals still throw.
 */
export const fetchPageMarkdownWithBrowserFallback = async (
  url: string,
  options?: PageMarkdownFetchOptions,
): Promise<ProductFetchPageMarkdownOut> => {
  const validatedUrl = validateExternalHttpUrl(url);
  const fetchResponse = options?.fetchResponse ?? fetchExternalResponse;
  const allowBrowserFallback = options?.useBrowserFallback ?? true;
  const directTimeoutMs =
    options?.directTimeoutMs ?? DEFAULT_DIRECT_FETCH_TIMEOUT_MS;
  const browserTimeoutMs =
    options?.browserTimeoutMs ?? DEFAULT_BROWSER_TIMEOUT_MS;
  const maxChars = options?.maxChars ?? MAX_PAGE_MARKDOWN_CHARS;

  const finalize = (result: {
    url: string;
    finalUrl: string;
    title: string | null;
    markdown: string;
    source: "fetch" | "browser_run";
    status: number;
    browserMsUsed: number | null;
  }): ProductFetchPageMarkdownOut => {
    const trimmed = result.markdown.trim();
    const truncated = trimmed.length > maxChars;
    return {
      outcome: "ok",
      ...result,
      markdown: truncated ? trimmed.slice(0, maxChars) : trimmed,
      truncated,
    };
  };

  const unavailable = (params: {
    reason: ProductFetchPageMarkdownUnavailableReason;
    status: number | null;
    detail: string;
    browserFallbackAttempted: boolean;
  }): ProductFetchPageMarkdownOut => ({
    outcome: "unavailable",
    reason: params.reason,
    url: validatedUrl.toString(),
    finalUrl,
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

  const isTimeoutMessage = (message: string): boolean =>
    /\b(?:timed?\s*out|timeout|aborted)\b/iu.test(message);

  let finalUrl = validatedUrl.toString();
  let directFailureReason: string | null = null;
  let directReasonKind: ProductFetchPageMarkdownUnavailableReason =
    "network_error";
  let directStatus: number | null = null;

  let response: Response | null = null;
  try {
    response = await fetchResponse(validatedUrl, {
      method: "GET",
      headers: {
        Accept: "text/markdown, text/html, text/plain;q=0.9, */*;q=0.1",
      },
      timeoutMs: directTimeoutMs,
      onRedirect: (target) => {
        finalUrl = target.toString();
      },
    });
  } catch (error) {
    if (error instanceof ExternalFetchError) {
      if (error.code === "blocked-url") throw error;
      return unavailable({
        reason:
          error.code === "unexpected-content-type"
            ? "unsupported_content_type"
            : "network_error",
        status: null,
        detail: error.message,
        browserFallbackAttempted: false,
      });
    } else {
      const message = getErrorMessage(error);
      directFailureReason = `direct fetch failed: ${message}`;
      directReasonKind = isTimeoutMessage(message)
        ? "timeout"
        : "network_error";
    }
  }

  if (response !== null) {
    directStatus = response.status;
    if (!response.ok) {
      if (!BROWSER_FALLBACK_STATUSES.has(response.status)) {
        return unavailable({
          reason: "http_error",
          status: response.status,
          detail: `Page source returned HTTP ${response.status} for ${sanitizeExternalUrl(validatedUrl)}.`,
          browserFallbackAttempted: false,
        });
      }
      directFailureReason = `HTTP ${response.status}`;
      directReasonKind = "bot_blocked";
    } else {
      let contentType: string;
      try {
        contentType = assertResponseContentType(response, [
          "text/html",
          "text/markdown",
          "text/plain",
          "application/xhtml+xml",
        ]);
      } catch (error) {
        return unavailable({
          reason: "unsupported_content_type",
          status: response.status,
          detail: getErrorMessage(error),
          browserFallbackAttempted: false,
        });
      }
      const body = new TextDecoder().decode(
        await readResponseWithLimit(response, MAX_EXTERNAL_HTML_BYTES),
      );
      if (contentType === "text/markdown" || contentType === "text/plain") {
        const trimmed = body.trim();
        if (trimmed.length > 0) {
          return finalize({
            url: validatedUrl.toString(),
            finalUrl,
            title: null,
            markdown: trimmed,
            source: "fetch",
            status: response.status,
            browserMsUsed: null,
          });
        }
        directFailureReason = `direct fetch returned empty ${contentType} body`;
        directReasonKind = "js_shell_or_empty";
      } else {
        const extracted = htmlToReadableMarkdown(body);
        const shellReason = detectJsShellOrChallenge(extracted.markdown, body);
        if (!shellReason) {
          return finalize({
            url: validatedUrl.toString(),
            finalUrl,
            title: extracted.title,
            markdown: extracted.markdown,
            source: "fetch",
            status: response.status,
            browserMsUsed: null,
          });
        }
        directFailureReason = shellReason;
        directReasonKind = CHALLENGE_SHELL_PATTERNS.some((pattern) =>
          pattern.test(extracted.markdown),
        )
          ? "bot_blocked"
          : "js_shell_or_empty";
      }
    }
  }

  const browser = allowBrowserFallback
    ? options?.browser !== undefined
      ? options.browser
      : getBrowser()
    : null;
  if (!browser) {
    return unavailable({
      reason: directReasonKind,
      status: directStatus,
      detail: `Failed to fetch page markdown from ${sanitizeExternalUrl(validatedUrl)}: ${directFailureReason}. Browser Run fallback is ${allowBrowserFallback ? "unavailable" : "disabled"}.`,
      browserFallbackAttempted: false,
    });
  }

  log.info("Falling back to Browser Run for page markdown fetch", {
    url: sanitizeExternalUrl(validatedUrl),
    reason: directFailureReason,
  });

  try {
    const rendered = await runBrowserQuickAction(
      browser,
      "markdown",
      validatedUrl,
      browserTimeoutMs,
    );
    if (rendered.content.trim().length === 0) {
      return unavailable({
        reason: "js_shell_or_empty",
        status: rendered.status,
        detail: `Failed to fetch page markdown from ${sanitizeExternalUrl(validatedUrl)}: direct fetch failed (${directFailureReason}); Browser Run returned empty markdown.`,
        browserFallbackAttempted: true,
      });
    }
    return finalize({
      url: validatedUrl.toString(),
      finalUrl: rendered.finalUrl,
      title: rendered.title,
      markdown: rendered.content,
      source: "browser_run",
      status: rendered.status,
      browserMsUsed: rendered.browserMsUsed,
    });
  } catch (browserError) {
    if (
      browserError instanceof ExternalFetchError &&
      browserError.code === "blocked-url"
    ) {
      throw browserError;
    }
    const browserMessage = getErrorMessage(browserError);
    const renderedStatusMatch = /rendered page returned HTTP (\d{3})/u.exec(
      browserMessage,
    );
    const renderedStatus = renderedStatusMatch
      ? Number.parseInt(renderedStatusMatch[1]!, 10)
      : null;
    const finalReason: ProductFetchPageMarkdownUnavailableReason =
      isTimeoutMessage(browserMessage)
        ? "timeout"
        : renderedStatus !== null &&
            BROWSER_FALLBACK_STATUSES.has(renderedStatus)
          ? "bot_blocked"
          : renderedStatus !== null && renderedStatus >= 400
            ? "http_error"
            : directReasonKind;
    return unavailable({
      reason: finalReason,
      status: renderedStatus ?? directStatus,
      detail: `Failed to fetch page markdown from ${sanitizeExternalUrl(validatedUrl)}: direct fetch failed (${directFailureReason}); Browser Run fallback failed (${browserMessage}).`,
      browserFallbackAttempted: true,
    });
  }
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
      parsedIngredients: section.parsed_ingredients,
      instructions: section.instructions,
    })),
    servings: w.servings ?? recipeYield?.servings?.min,
    image: w.image ? { kind: "url", url: w.image } : undefined,
    // Carried for provenance; the converter doesn't store it yet (see docs/todos).
    url: w.url,
  };
};
