import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type {
  WebFetchAttempt,
  WebFetchAttemptInput,
  WebFetchCaller,
  WebFetchOutcome,
  WebFetchRedirectHop,
  WebFetchReplayTarget,
  WebFetchTier,
  WebFetchTierChoice,
  WebFetchTierTrace,
} from "@cubby/schemas/web-fetch";

import { getBrowser } from "~/server/cf-env";
import {
  assertResponseContentType,
  ExternalFetchError,
  fetchExternalResponse,
  MAX_EXTERNAL_HTML_BYTES,
  readResponseWithLimit,
  validateExternalHttpUrl,
} from "~/server/external-fetch";
import {
  egressCall,
  type WebFetchEgressClient,
  webFetchEgress,
} from "~/server/generic/web-fetch/repo/egress-client";
import {
  type BrowserRunBinding,
  runBrowserQuickAction,
} from "~/server/generic/web-fetch/service/browser-run";
import {
  EphemeralCookieJar,
  setCookieHeaders,
} from "~/server/generic/web-fetch/service/cookie-jar";
import {
  detectJsShellOrChallenge,
  extractHtmlStructuredMetadata,
  hasStructuredProduct,
  type HtmlStructuredMetadata,
  htmlToReadableMarkdown,
  isChallengeShellText,
  isMinimalScriptPage,
} from "~/server/generic/web-fetch/service/readable-markdown";
import {
  isUntokenizedUrl,
  redactPreview,
  redactWebUrl,
} from "~/server/generic/web-fetch/service/redact";

/**
 * Cubby's one outbound page gateway. Every HTML, page or link fetch runs the
 * same escalation ladder and leaves one redacted trace in the egress object:
 *
 * 1. `direct_http`: a plain GET with an ephemeral same-site cookie jar across
 *    redirect hops, every hop recorded.
 * 2. `browser_run`: Cloudflare Browser Run, when the direct answer was blocked
 *    or failed the caller's semantic `accept` check (a tracking page with no
 *    tracking signal, a recipe page with no ingredients), within the daily
 *    budget. Allowlisted SPA portals escalate unless direct HTML carries
 *    JSON-LD, or start in the browser when direct HTML never renders.
 *
 * Automated callers respect per-host cooldowns after a 429/503 and the daily
 * Browser Run cap; an admin probe bypasses both. Telemetry is best-effort and
 * a no-op where the egress binding is absent.
 *
 * A wall-clock budget (`wallTimeoutMs`, or the caller's default) bounds both
 * tiers together: the direct tier leaves room for the browser, Browser Run
 * gets only what is left, and is skipped when too little remains.
 */

const DEFAULT_DIRECT_TIMEOUT_MS = 10_000;
const DEFAULT_BROWSER_TIMEOUT_MS = 25_000;
/** Callers that answer a member inline share one budget across both tiers. */
const CALLER_WALL_TIMEOUT_MS: Partial<Record<WebFetchCaller, number>> = {
  product_enrichment: 9_000,
};
/** Browser Run is not started with less of the wall budget than this. */
export const MIN_BROWSER_BUDGET_MS = 3_000;
const MIN_DIRECT_BUDGET_MS = 1_000;
const HOST_COOLDOWN_MS = 15 * 60_000;
const PREVIEW_CHARS = 16_384;
/** Statuses that mean "blocked or busy", worth retrying in a real browser. */
export const BROWSER_ESCALATION_STATUSES: ReadonlySet<number> = new Set([
  402, 403, 406, 429, 503,
]);
const COOLDOWN_STATUSES = new Set([429, 503]);
const DEFAULT_CONTENT_TYPES = [
  "text/html",
  "text/markdown",
  "text/plain",
  "application/xhtml+xml",
] as const;

/** Carrier sites that refuse automated reads; never sent to Browser Run. */
const BOT_HOSTILE_HOSTS: readonly RegExp[] = [
  /(?:^|\.)ups\.com$/u,
  /(?:^|\.)fedex\.com$/u,
  /(?:^|\.)usps\.(?:com|gov)$/u,
];

/**
 * Single-page tracking portals: direct HTML is a shell unless it carries
 * JSON-LD. `browserFirst` portals never render server-side at all.
 */
const SPA_PORTALS: readonly { pattern: RegExp; browserFirst: boolean }[] = [
  { pattern: /^track\.amazon\.com$/u, browserFirst: true },
  { pattern: /(?:^|\.)swiship\.com$/u, browserFirst: true },
  { pattern: /(?:^|\.)narvar\.com$/u, browserFirst: false },
  { pattern: /(?:^|\.)(?:gomalomo|malomo)\.com$/u, browserFirst: false },
  { pattern: /(?:^|\.)wonderment\.com$/u, browserFirst: false },
  { pattern: /(?:^|\.)aftership\.com$/u, browserFirst: false },
  {
    pattern: /(?:^|\.)route\.com$|(?:^|\.)routeapp\.io$/u,
    browserFirst: false,
  },
  {
    pattern: /(?:^|\.)(?:cirrotrack|gofoexpress|gofo)\.com$/u,
    browserFirst: false,
  },
  { pattern: /(?:^|\.)uniuni\.(?:com|ca)$/u, browserFirst: false },
];
const SHOPIFY_ORDER_STATUS = /^(?:\/\d+)?\/orders\/[0-9a-f]{20,64}(?:\/|$)/iu;

/** The SPA portal treatment a URL gets, or null for an ordinary site. */
export function spaPortal(url: URL): { browserFirst: boolean } | null {
  const host = url.hostname.toLowerCase();
  const portal = SPA_PORTALS.find(({ pattern }) => pattern.test(host));
  if (portal) return { browserFirst: portal.browserFirst };
  return SHOPIFY_ORDER_STATUS.test(url.pathname)
    ? { browserFirst: false }
    : null;
}

const isBotHostile = (host: string) =>
  BOT_HOSTILE_HOSTS.some((pattern) => pattern.test(host));

export type WebFetchDocument = {
  tier: WebFetchTier;
  finalUrl: string;
  status: number;
  contentType: string | null;
  format: "html" | "markdown" | "text" | "json";
  /** The body as served: HTML, Markdown, text or JSON. */
  body: string;
  /** Readable text: Markdown converted from HTML, else the body itself. */
  markdown: string;
  title: string | null;
  /** Canonical URL, Open Graph tags and JSON-LD products read from HTML; null otherwise. */
  structured: HtmlStructuredMetadata | null;
  browserMsUsed: number | null;
};

/** A caller's semantic verdict on a page; `escalate: false` stops the ladder. */
export type WebFetchVerdict = {
  accepted: boolean;
  reason?: string;
  escalate?: boolean;
  /** The recorded outcome of a refusal (default `no_match`), e.g. `auth_wall`. */
  outcome?: WebFetchOutcome;
};

export type WebFetchRequest = {
  collectListingLabel?: boolean;
  url: string | URL;
  caller: WebFetchCaller;
  entityType?: string | null;
  entityId?: string | null;
  runId?: string | null;
  /** Safe replay metadata; an un-tokenized URL is kept as `public_url` by default. */
  replayTarget?: WebFetchReplayTarget | null;
  tier?: WebFetchTierChoice;
  browserAction?: "markdown" | "content";
  accept?: (document: WebFetchDocument) => WebFetchVerdict;
  /** Accepted direct content types; another type ends the fetch. */
  contentTypes?: readonly string[];
  headers?: HeadersInit;
  /** A different URL for the direct tier only (an API twin of the page). */
  directUrl?: string;
  directTimeoutMs?: number;
  browserTimeoutMs?: number;
  /** Runs before each redirect is followed; throw to refuse it. */
  onRedirect?: (url: URL) => void;
  /** Manual probes ignore the daily budget and host cooldowns. */
  bypassBudget?: boolean;
  /** False keeps the fetch on the direct tier. */
  useBrowser?: boolean | "js_shell";
  /** Wall-clock budget across both tiers; defaults per caller, else unbounded. */
  wallTimeoutMs?: number;
  /** Abandons the fetch: the direct request is aborted and Browser Run is cut short. */
  signal?: AbortSignal;
};

export type WebFetchPorts = {
  fetchResponse?: typeof fetchExternalResponse;
  /** Low-level fetch under the direct tier's redirect loop. */
  fetcher?: typeof fetch;
  /** Undefined reads the Worker binding; null disables Browser Run. */
  browser?: BrowserRunBinding | null;
  /** Undefined reads the Worker binding; null disables telemetry. */
  egress?: WebFetchEgressClient | null;
};

type DirectFailureKind =
  | "network_error"
  | "timeout"
  | "bot_blocked"
  | "auth_wall"
  | "not_found"
  | "http_error"
  | "unsupported_content_type"
  | "rejected"
  | "cooldown";

export type WebFetchResult = {
  outcome: WebFetchOutcome;
  url: string;
  finalUrl: string;
  httpStatus: number | null;
  /** The accepted page, else the most informative page fetched. */
  document: WebFetchDocument | null;
  direct: {
    attempted: boolean;
    status: number | null;
    document: WebFetchDocument | null;
    failure: string | null;
    failureKind: DirectFailureKind | null;
    error: unknown;
  };
  browser: {
    attempted: boolean;
    document: WebFetchDocument | null;
    failure: string | null;
    error: unknown;
  };
  redirects: WebFetchRedirectHop[];
  tiers: WebFetchTierTrace[];
  durationMs: number;
  browserMsUsed: number | null;
  errorDetail: string | null;
  attempt: WebFetchAttempt | null;
};

const isTimeoutMessage = (message: string): boolean =>
  /\b(?:timed?\s*out|timeout|aborted)\b/iu.test(message);

const formatOf = (contentType: string): WebFetchDocument["format"] =>
  contentType === "text/markdown"
    ? "markdown"
    : contentType === "text/plain"
      ? "text"
      : contentType === "application/json"
        ? "json"
        : "html";

function webFetchDocument(
  input: Omit<WebFetchDocument, "markdown" | "title" | "structured"> & {
    title?: string | null;
  },
  collectListingLabel = false,
): WebFetchDocument {
  if (input.format === "html") {
    // Structured metadata lives in the <script> and <meta> tags the readable
    // pass strips, so it is read from the raw HTML first.
    const structured = extractHtmlStructuredMetadata(
      input.body,
      input.finalUrl,
      collectListingLabel,
    );
    const readable = htmlToReadableMarkdown(input.body);
    return {
      ...input,
      markdown: readable.markdown,
      title: input.title ?? readable.title,
      structured,
    };
  }
  return {
    ...input,
    markdown: input.body.trim(),
    title: input.title ?? null,
    structured: null,
  };
}

/**
 * The gateway's default semantic check: HTML must not be a JavaScript or
 * challenge shell, other text must not be empty, and an SPA portal's direct
 * HTML must carry JSON-LD to count as rendered. A JS-hydrated product page
 * whose direct HTML publishes a named JSON-LD Product is accepted without
 * rendering: the structured data is the page's product evidence.
 */
function defaultWebFetchAccept(
  document: WebFetchDocument,
  spa = false,
): WebFetchVerdict {
  if (document.format !== "html")
    return document.markdown.length
      ? { accepted: true }
      : {
          accepted: false,
          reason: `${document.tier === "direct_http" ? "direct fetch" : "Browser Run"} returned empty ${document.contentType ?? "content"} body`,
        };
  if (
    spa &&
    document.tier === "direct_http" &&
    !/<script[^>]+application\/ld\+json/iu.test(document.body)
  )
    return {
      accepted: false,
      reason: "SPA portal served direct HTML without structured JSON-LD",
    };
  const shell = detectJsShellOrChallenge(document.markdown, document.body);
  if (!shell) return { accepted: true };
  if (
    document.tier === "direct_http" &&
    hasStructuredProduct(document.structured) &&
    !isChallengeShellText(document.markdown)
  )
    return { accepted: true };
  return { accepted: false, reason: shell };
}

/** Wraps a fetch so redirect hops share one same-site cookie jar and are recorded. */
function cookieJarFetcher(
  base: typeof fetch,
  jar: EphemeralCookieJar,
  hops: WebFetchRedirectHop[],
): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const cookie = jar.header(url);
    if (cookie) headers.set("cookie", cookie);
    const response = await base(url, { ...init, headers });
    const setCookies = setCookieHeaders(response.headers);
    jar.store(url, setCookies);
    hops.push({
      host: url.hostname.toLowerCase(),
      status: response.status,
      setCookie: setCookies.length > 0,
    });
    return response;
  };
}

function outcomeOfDirect(kind: DirectFailureKind | null): WebFetchOutcome {
  switch (kind) {
    case null:
      return "ok";
    case "bot_blocked":
    case "cooldown":
      return "bot_blocked";
    case "auth_wall":
      return "auth_wall";
    case "not_found":
      return "not_found";
    case "timeout":
      return "timeout";
    case "rejected":
      return "no_match";
    case "network_error":
    case "http_error":
    case "unsupported_content_type":
      return "error";
  }
}

/** One fetch in flight: the resolved request, its ports and its growing result. */
type FetchRun = {
  request: WebFetchRequest;
  started: number;
  validated: URL;
  url: string;
  host: string;
  tierChoice: WebFetchTierChoice;
  automated: boolean;
  egress: WebFetchEgressClient | null;
  browser: BrowserRunBinding | null;
  browserRefused: boolean;
  spa: { browserFirst: boolean } | null;
  fetchResponse: typeof fetchExternalResponse;
  fetcher: typeof fetch;
  result: WebFetchResult;
  /** The outcome a direct-tier refusal records (`auth_wall`), when it names one. */
  rejectOutcome: WebFetchOutcome | null;
  /** When the wall budget runs out (epoch ms), or null when unbounded. */
  deadline: number | null;
  /** Aborts on the caller's signal or at the deadline. */
  signal: AbortSignal;
};

const remainingMs = (run: FetchRun): number =>
  run.deadline === null ? Number.POSITIVE_INFINITY : run.deadline - Date.now();

const browserMayFollow = (run: FetchRun): boolean =>
  run.tierChoice === "auto" && run.browser !== null && !run.browserRefused;

/** The direct timeout: the requested one, leaving Browser Run its minimum. */
function directTimeoutMs(run: FetchRun): number {
  const requested = run.request.directTimeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS;
  if (run.deadline === null) return requested;
  const reserve = browserMayFollow(run) ? MIN_BROWSER_BUDGET_MS : 0;
  return Math.max(
    MIN_DIRECT_BUDGET_MS,
    Math.min(requested, remainingMs(run) - reserve),
  );
}

const isBlockedUrl = (error: unknown) =>
  error instanceof ExternalFetchError && error.code === "blocked-url";

function emptyResult(url: string): WebFetchResult {
  return {
    outcome: "error",
    url,
    finalUrl: url,
    httpStatus: null,
    document: null,
    direct: {
      attempted: false,
      status: null,
      document: null,
      failure: null,
      failureKind: null,
      error: null,
    },
    browser: { attempted: false, document: null, failure: null, error: null },
    redirects: [],
    tiers: [],
    durationMs: 0,
    browserMsUsed: null,
    errorDetail: null,
    attempt: null,
  };
}

function judge(run: FetchRun, document: WebFetchDocument): WebFetchVerdict {
  return run.request.accept
    ? run.request.accept(document)
    : defaultWebFetchAccept(document, Boolean(run.spa));
}

/** A 429/503 pauses the host for automated callers. */
async function coolDown(run: FetchRun, status: number): Promise<void> {
  const egress = run.egress;
  if (!COOLDOWN_STATUSES.has(status) || !egress) return;
  await egressCall(
    "setHostCooldown",
    () =>
      egress.setHostCooldown({
        host: run.host,
        untilMs: Date.now() + HOST_COOLDOWN_MS,
        reason: `HTTP ${status}`,
      }),
    undefined,
  );
}

/** Seals the result and stores its redacted attempt; telemetry never fails it. */
async function finish(
  run: FetchRun,
  outcome: WebFetchOutcome,
  errorDetail: string | null,
): Promise<WebFetchResult> {
  const { result, request, url, egress } = run;
  result.outcome = outcome;
  result.errorDetail = errorDetail;
  result.durationMs = Date.now() - run.started;
  result.httpStatus =
    result.document?.status ??
    result.tiers.findLast((tier) => tier.status !== null)?.status ??
    result.direct.status;
  if (result.document) result.finalUrl = result.document.finalUrl;
  const input: WebFetchAttemptInput = {
    caller: request.caller,
    entityType: request.entityType ?? null,
    entityId: request.entityId ?? null,
    runId: request.runId ?? null,
    host: run.host,
    requestedUrl: redactWebUrl(url),
    finalUrl: result.finalUrl ? redactWebUrl(result.finalUrl) : null,
    redirects: result.redirects,
    tiers: result.tiers,
    outcome,
    httpStatus: result.httpStatus,
    contentType: result.document?.contentType ?? null,
    durationMs: result.durationMs,
    browserMsUsed: result.browserMsUsed,
    title: result.document?.title ?? null,
    contentPreview: result.document
      ? redactPreview(result.document.markdown, PREVIEW_CHARS)
      : null,
    errorDetail: errorDetail ? redactPreview(errorDetail, 2_000) : null,
    replayTarget:
      request.replayTarget !== undefined
        ? request.replayTarget
        : isUntokenizedUrl(url)
          ? { kind: "public_url", url }
          : null,
  };
  const stored = egress
    ? await egressCall("recordAttempt", () => egress.recordAttempt(input), null)
    : null;
  result.attempt = {
    ...input,
    id: stored?.id ?? crypto.randomUUID(),
    createdAt: stored?.createdAt ?? new Date(run.started).toISOString(),
  };
  return result;
}

/** A non-2xx direct answer: blocked statuses escalate, the rest end the ladder. */
async function directHttpFailure(
  run: FetchRun,
  response: Response,
): Promise<boolean> {
  const direct = run.result.direct;
  await response.body?.cancel().catch(() => undefined);
  direct.failure = `HTTP ${response.status}`;
  if (BROWSER_ESCALATION_STATUSES.has(response.status)) {
    direct.failureKind = "bot_blocked";
    await coolDown(run, response.status);
    return true;
  }
  direct.failureKind =
    response.status === 404 || response.status === 410
      ? "not_found"
      : response.status === 401
        ? "auth_wall"
        : "http_error";
  return false;
}

/** A 2xx direct answer: read it and let the caller judge it. Returns whether to escalate. */
async function directDocument(
  run: FetchRun,
  response: Response,
  finalUrl: string,
): Promise<{ escalate: boolean; bytes: number }> {
  const direct = run.result.direct;
  let contentType: string;
  try {
    contentType = assertResponseContentType(response, [
      ...(run.request.contentTypes ?? DEFAULT_CONTENT_TYPES),
    ]);
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    direct.error = error;
    direct.failure = getErrorMessage(error);
    direct.failureKind = "unsupported_content_type";
    return { escalate: false, bytes: 0 };
  }
  const raw = await readResponseWithLimit(response, MAX_EXTERNAL_HTML_BYTES);
  const document = webFetchDocument(
    {
      tier: "direct_http",
      finalUrl,
      status: response.status,
      contentType,
      format: formatOf(contentType),
      body: new TextDecoder().decode(raw),
      browserMsUsed: null,
    },
    run.request.collectListingLabel && response.status === 200,
  );
  direct.document = document;
  run.result.document = document;
  const verdict = judge(run, document);
  if (verdict.accepted) return { escalate: false, bytes: raw.byteLength };
  direct.failure = verdict.reason ?? "the page failed its check";
  direct.failureKind = "rejected";
  run.rejectOutcome = verdict.outcome ?? null;
  return { escalate: verdict.escalate !== false, bytes: raw.byteLength };
}

/** Tier 1: direct HTTP with an ephemeral same-site cookie jar. Returns whether to escalate. */
async function runDirectTier(run: FetchRun): Promise<boolean> {
  const { request, result } = run;
  const direct = result.direct;
  direct.attempted = true;
  const alreadyAborted = run.signal.aborted;
  const tierStarted = Date.now();
  let finalUrl = run.url;
  let bytes = 0;
  let escalate: boolean;
  try {
    const response = await run.fetchResponse(request.directUrl ?? run.url, {
      method: "GET",
      headers: request.headers ?? {
        Accept: "text/html, text/markdown;q=0.9, text/plain;q=0.8, */*;q=0.1",
      },
      timeoutMs: directTimeoutMs(run),
      signal: run.signal,
      fetcher: cookieJarFetcher(
        run.fetcher,
        new EphemeralCookieJar(),
        result.redirects,
      ),
      onRedirect: (target) => {
        request.onRedirect?.(target);
        finalUrl = target.toString();
      },
    });
    direct.status = response.status;
    result.finalUrl = finalUrl;
    if (response.ok) {
      const read = await directDocument(run, response, finalUrl);
      escalate = read.escalate;
      bytes = read.bytes;
    } else escalate = await directHttpFailure(run, response);
  } catch (error) {
    if (isBlockedUrl(error)) throw error;
    direct.error = error;
    const message = getErrorMessage(error);
    // Policy and body-limit refusals are final; transport failures escalate.
    escalate = !(error instanceof ExternalFetchError);
    direct.failure = escalate ? `direct fetch failed: ${message}` : message;
    direct.failureKind =
      escalate && isTimeoutMessage(message) ? "timeout" : "network_error";
  }
  // A pre-cancelled request can fail before the transport is called.
  if (!alreadyAborted)
    result.tiers.push({
      tier: "direct_http",
      status: direct.status,
      bytes,
      durationMs: Date.now() - tierStarted,
      rejectReason: direct.failure,
    });
  return escalate && run.tierChoice === "auto";
}

function renderedFailureOutcome(
  message: string,
  status: number | null,
): WebFetchOutcome {
  if (isTimeoutMessage(message)) return "timeout";
  if (status === 404 || status === 410) return "not_found";
  if (status === 401) return "auth_wall";
  if (status !== null && BROWSER_ESCALATION_STATUSES.has(status))
    return "bot_blocked";
  return "error";
}

/** Why Browser Run is not worth starting: the fetch was abandoned or its budget is spent. */
function browserSkipReason(run: FetchRun): string | null {
  if (run.request.signal?.aborted)
    return "Browser Run skipped: the fetch was cancelled";
  const left = remainingMs(run);
  if (left < MIN_BROWSER_BUDGET_MS)
    return `Browser Run skipped: ${Math.max(0, Math.round(left))}ms of the wall-clock budget left`;
  return null;
}

/** Tier 2: Browser Run within the daily budget and what is left of the wall budget. */
async function runBrowserTier(
  run: FetchRun,
  browser: BrowserRunBinding,
): Promise<WebFetchResult> {
  const { request, result, egress } = run;
  const skip = browserSkipReason(run);
  if (skip) {
    result.browser.failure = skip;
    result.tiers.push({
      tier: "browser_run",
      status: null,
      bytes: 0,
      durationMs: 0,
      rejectReason: skip,
    });
    return result.direct.attempted
      ? directOutcome(run)
      : finish(run, run.signal.aborted ? "timeout" : "error", skip);
  }
  const budget = egress
    ? await egressCall(
        "checkAndReserveBrowserBudget",
        () =>
          egress.checkAndReserveBrowserBudget({ bypassBudget: !run.automated }),
        null,
      )
    : null;
  if (!budget && request.useBrowser === "js_shell") {
    return finish(run, "budget_exceeded", "Could not reserve browser time");
  }
  if (budget && !budget.allowed) {
    result.browser.failure = `Daily Browser Run budget spent (${budget.calls}/${budget.callLimit} calls, ${Math.round(budget.browserMs / 1000)}s/${Math.round(budget.browserMsLimit / 1000)}s)`;
    result.tiers.push({
      tier: "browser_run",
      status: null,
      bytes: 0,
      durationMs: 0,
      rejectReason: result.browser.failure,
    });
    return finish(run, "budget_exceeded", result.browser.failure);
  }
  const action =
    request.useBrowser === "js_shell"
      ? "accessibilityTree"
      : (request.browserAction ?? "markdown");
  const tierStarted = Date.now();
  result.browser.attempted = true;
  try {
    const rendered = await runBrowserQuickAction(
      browser,
      action,
      action === "accessibilityTree"
        ? result.direct.document!.finalUrl
        : run.validated,
      Math.max(
        1,
        Math.min(
          request.browserTimeoutMs ?? DEFAULT_BROWSER_TIMEOUT_MS,
          remainingMs(run),
        ),
      ),
      run.signal,
    );
    result.browserMsUsed = rendered.browserMsUsed;
    const document = webFetchDocument({
      tier: "browser_run",
      finalUrl: rendered.finalUrl,
      status: rendered.status,
      contentType: action === "content" ? "text/html" : "text/markdown",
      format: action === "content" ? "html" : "markdown",
      body: rendered.content,
      title: rendered.title,
      browserMsUsed: rendered.browserMsUsed,
    });
    result.browser.document = document;
    result.document = document;
    const verdict = judge(run, document);
    result.browser.failure = verdict.accepted
      ? null
      : (verdict.reason ?? "the rendered page failed its check");
    result.tiers.push({
      tier: "browser_run",
      status: rendered.status,
      bytes: new TextEncoder().encode(rendered.content).byteLength,
      durationMs: Date.now() - tierStarted,
      rejectReason: result.browser.failure,
    });
    return verdict.accepted
      ? await finish(run, "ok", null)
      : await finish(
          run,
          verdict.outcome ?? "no_match",
          result.browser.failure,
        );
  } catch (error) {
    if (isBlockedUrl(error)) throw error;
    result.browser.error = error;
    const message = getErrorMessage(error);
    result.browser.failure = message;
    const status = /rendered page returned HTTP (\d{3})/u.exec(message);
    const renderedStatus = status ? Number.parseInt(status[1]!, 10) : null;
    result.tiers.push({
      tier: "browser_run",
      status: renderedStatus,
      bytes: 0,
      durationMs: Date.now() - tierStarted,
      rejectReason: message,
    });
    if (renderedStatus !== null) await coolDown(run, renderedStatus);
    return finish(
      run,
      renderedFailureOutcome(message, renderedStatus),
      result.direct.failure
        ? `direct fetch failed (${result.direct.failure}); Browser Run fallback failed (${message})`
        : message,
    );
  }
}

/** The direct tier's own verdict, when the ladder ends there. */
function directOutcome(run: FetchRun): Promise<WebFetchResult> {
  const { direct } = run.result;
  return finish(
    run,
    (direct.failureKind === "rejected" ? run.rejectOutcome : null) ??
      outcomeOfDirect(direct.failureKind),
    direct.failure,
  );
}

async function climbLadder(run: FetchRun): Promise<WebFetchResult> {
  const { result, egress, host } = run;
  if (run.automated && egress) {
    const cooldown = await egressCall(
      "getHostCooldown",
      () => egress.getHostCooldown(host),
      null,
    );
    if (cooldown) {
      result.direct.failureKind = "cooldown";
      result.direct.failure = `${host} is cooling down after ${cooldown.reason} until ${new Date(cooldown.untilMs).toISOString()}`;
      return finish(run, "bot_blocked", result.direct.failure);
    }
  }
  const browserFirst =
    run.request.useBrowser !== "js_shell" &&
    run.tierChoice === "auto" &&
    run.spa?.browserFirst === true &&
    run.browser !== null &&
    !run.browserRefused;
  let escalate = run.tierChoice === "browser_run" || browserFirst;
  if (run.tierChoice !== "browser_run" && !browserFirst) {
    escalate = await runDirectTier(run);
    if (!result.direct.failureKind) return finish(run, "ok", null);
  }
  if (!escalate) return directOutcome(run);
  if (run.request.useBrowser === "js_shell") {
    const page = result.direct.document;
    if (
      !page ||
      page.format !== "html" ||
      result.direct.failureKind !== "rejected" ||
      /<iframe\b|captcha|challenge-platform|security check/iu.test(page.body) ||
      !isMinimalScriptPage(page.markdown, page.body)
    )
      return directOutcome(run);
  }
  if (!run.browser || run.browserRefused) {
    result.browser.failure = run.browserRefused
      ? `${host} refuses automated browsers`
      : "Browser Run is unavailable";
    return result.direct.attempted
      ? directOutcome(run)
      : finish(run, "error", result.browser.failure);
  }
  return runBrowserTier(run, run.browser);
}

/** Fetch one page through the escalation ladder; see the module comment. */
export async function fetchWebResource(
  request: WebFetchRequest,
  ports: WebFetchPorts = {},
): Promise<WebFetchResult> {
  const validated = validateExternalHttpUrl(request.url);
  const url = validated.toString();
  const host = validated.hostname.toLowerCase();
  const started = Date.now();
  const wall = request.wallTimeoutMs ?? CALLER_WALL_TIMEOUT_MS[request.caller];
  const controller = new AbortController();
  const cancel = () => controller.abort(request.signal?.reason);
  request.signal?.addEventListener("abort", cancel, { once: true });
  if (request.signal?.aborted) cancel();
  const timer =
    wall === undefined
      ? undefined
      : setTimeout(
          () =>
            controller.abort(
              new DOMException(
                `Web fetch timed out after its ${wall}ms wall-clock budget`,
                "TimeoutError",
              ),
            ),
          wall,
        );
  const run: FetchRun = {
    request,
    started,
    validated,
    url,
    host,
    tierChoice: request.tier ?? "auto",
    automated: request.caller !== "admin_test" && !request.bypassBudget,
    egress: ports.egress !== undefined ? ports.egress : webFetchEgress(),
    browser:
      request.useBrowser === false
        ? null
        : ports.browser !== undefined
          ? ports.browser
          : (getBrowser() ?? null),
    browserRefused: isBotHostile(host),
    spa: spaPortal(validated),
    fetchResponse: ports.fetchResponse ?? fetchExternalResponse,
    fetcher: ports.fetcher ?? fetch,
    result: emptyResult(url),
    rejectOutcome: null,
    deadline: wall === undefined ? null : started + wall,
    signal: controller.signal,
  };
  try {
    return await climbLadder(run);
  } catch (error) {
    // An SSRF refusal is recorded, then rethrown to the caller.
    if (isBlockedUrl(error)) await finish(run, "error", getErrorMessage(error));
    throw error;
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", cancel);
  }
}

export type RedirectTraceStep =
  | { kind: "follow" }
  | { kind: "stop" }
  | { kind: "refuse"; detail: string };

export type RedirectTrace = {
  outcome: "resolved" | "refused" | "failed";
  /** Every URL visited, starting with the request. */
  seen: URL[];
  /** The URL the trace stopped on when resolved. */
  target: URL | null;
  /** The status that ended a failed trace, else null. */
  failedStatus: number | null;
  /** Failure explanation; URLs in it are redacted. */
  failure: string | null;
  attempt: WebFetchAttempt | null;
};

const META_REFRESH =
  /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["']?\s*\d+\s*;\s*url=([^"'>\s]+)/iu;
const META_REFRESH_BYTES = 64 * 1024;

/** The next hop a response names, from Location or a meta refresh. */
async function nextHop(response: Response, current: URL): Promise<URL | null> {
  const location = response.headers.get("location");
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    return location ? new URL(location, current) : null;
  }
  if (
    !response.ok ||
    !/html/iu.test(response.headers.get("content-type") ?? "")
  ) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const body = new TextDecoder().decode(
    await readResponseWithLimit(response, META_REFRESH_BYTES),
  );
  const refresh = META_REFRESH.exec(body)?.[1]?.replaceAll("&amp;", "&");
  return refresh ? new URL(refresh, current) : null;
}

/**
 * Follows a link hop by hop without opening its destination: each hop is a
 * single GET with `redirect: "manual"` and the same-site cookie jar, every
 * target passes the SSRF guard, and `step` decides whether to follow, stop on
 * it, or refuse it. The trace is recorded like any other fetch.
 */
export async function traceRedirects(
  request: {
    url: URL;
    caller: WebFetchCaller;
    entityType?: string | null;
    entityId?: string | null;
    runId?: string | null;
    maxHops: number;
    timeoutMs: number;
    step: (next: URL) => RedirectTraceStep;
  },
  ports: Pick<WebFetchPorts, "fetcher" | "egress"> = {},
): Promise<RedirectTrace> {
  const started = Date.now();
  const egress = ports.egress !== undefined ? ports.egress : webFetchEgress();
  const hops: WebFetchRedirectHop[] = [];
  const fetcher = cookieJarFetcher(
    ports.fetcher ?? fetch,
    new EphemeralCookieJar(),
    hops,
  );
  const seen: URL[] = [request.url];
  let current = request.url;
  let lastStatus: number | null = null;
  const done = async (
    trace: Omit<RedirectTrace, "seen" | "attempt">,
  ): Promise<RedirectTrace> => {
    const outcome: WebFetchOutcome =
      trace.outcome === "resolved"
        ? "ok"
        : trace.outcome === "refused"
          ? "no_match"
          : trace.failure && isTimeoutMessage(trace.failure)
            ? "timeout"
            : "error";
    const input: WebFetchAttemptInput = {
      caller: request.caller,
      entityType: request.entityType ?? null,
      entityId: request.entityId ?? null,
      runId: request.runId ?? null,
      host: request.url.hostname.toLowerCase(),
      requestedUrl: redactWebUrl(request.url.toString()),
      finalUrl: trace.target ? redactWebUrl(trace.target.toString()) : null,
      redirects: hops,
      tiers: [
        {
          tier: "direct_http",
          status: lastStatus,
          bytes: 0,
          durationMs: Date.now() - started,
          rejectReason: trace.failure
            ? redactPreview(trace.failure, 500)
            : null,
        },
      ],
      outcome,
      httpStatus: lastStatus,
      contentType: null,
      durationMs: Date.now() - started,
      browserMsUsed: null,
      title: null,
      contentPreview: null,
      errorDetail: trace.failure ? redactPreview(trace.failure, 2_000) : null,
      replayTarget: null,
    };
    const stored = egress
      ? await egressCall(
          "recordAttempt",
          () => egress.recordAttempt(input),
          null,
        )
      : null;
    return {
      ...trace,
      seen,
      attempt: {
        ...input,
        id: stored?.id ?? crypto.randomUUID(),
        createdAt: stored?.createdAt ?? new Date(started).toISOString(),
      },
    };
  };
  for (let hop = 0; hop < request.maxHops; hop += 1) {
    let response: Response;
    try {
      response = await fetcher(current, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        headers: { Accept: "text/html;q=0.9, */*;q=0.1" },
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (error) {
      return done({
        outcome: "failed",
        target: null,
        failedStatus: null,
        failure: `Hop ${hop + 1} to ${redactWebUrl(current.toString())} failed: ${getErrorMessage(error)}`,
      });
    }
    lastStatus = response.status;
    let next: URL | null;
    try {
      next = await nextHop(response, current);
      if (next) next = validateExternalHttpUrl(next);
    } catch (error) {
      return done({
        outcome: isBlockedUrl(error) ? "refused" : "failed",
        target: null,
        failedStatus: response.status,
        failure: getErrorMessage(error),
      });
    }
    if (!next)
      return done({
        outcome: "failed",
        target: null,
        failedStatus: response.status,
        failure: `The wrapper answered HTTP ${response.status} without a redirect.`,
      });
    seen.push(next);
    const step = request.step(next);
    if (step.kind === "refuse")
      return done({
        outcome: "refused",
        target: null,
        failedStatus: null,
        failure: step.detail,
      });
    if (step.kind === "stop")
      return done({
        outcome: "resolved",
        target: next,
        failedStatus: null,
        failure: null,
      });
    current = next;
  }
  return done({
    outcome: "failed",
    target: null,
    failedStatus: null,
    failure: `The wrapper exceeded ${request.maxHops} redirects.`,
  });
}
