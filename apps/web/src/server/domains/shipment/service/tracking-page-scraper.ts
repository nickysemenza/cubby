import type {
  shipmentEventKind,
  TrackingPageExtraction,
} from "@cubby/schemas/shipment-evidence";
import { normalizeShipmentTrackingNumber as normalizeTrackingNumber } from "@cubby/schemas/shipment-fields";
import { getErrorMessage } from "@cubby/shared";
import {
  ExternalFetchError,
  fetchExternalResponse,
  readResponseWithLimit,
} from "@cubby/shared/external-fetch";
import { isValid, parseISO } from "date-fns";
import type { z } from "zod";

import { TRACKING_PAGE_EXTRACTION_FEATURE } from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { AiRunContext } from "~/server/ai/usage";
import {
  type BrowserRunBinding,
  fetchPageMarkdownWithBrowserFallback,
} from "~/server/clients/scraper";
import {
  carrierWordingStatus,
  DELIVERED_LABEL,
  EXPECTED_LABEL,
  labelledDay,
} from "~/server/domains/purchase-import/repo/gmail/carrier-email-parsers";
import { jsonLdSignals } from "~/server/domains/purchase-import/repo/gmail/structured-signals";
import {
  isUnsafeTrackingTarget,
  redactTrackingUrl,
} from "~/server/domains/shipment/repo/tracking-portals";

/**
 * Reads one allowlisted public tracking page. Deterministic parsing comes
 * first: schema.org `ParcelDelivery` markup in the HTML, then printed status
 * wording in its Markdown. Only a readable page whose layout neither finds
 * falls back to one fast-tier structured model reading, and every value that
 * reading reports must be copied from the page.
 */

type ShipmentEventKind = z.infer<typeof shipmentEventKind>;

const DIRECT_TIMEOUT_MS = 8_000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_MARKDOWN_CHARS = 30_000;
const MODEL_MARKDOWN_CHARS = 16_000;

export type TrackingPageParcel = {
  trackingNumber: string | null;
  carrierName: string | null;
  /** The current status, or null when the page states only an estimate. */
  status: ShipmentEventKind | null;
  rawStatus: string;
  /** The printed day of the current status. */
  eventDay: string | null;
  expectedFrom: string | null;
  expectedUntil: string | null;
};

export type TrackingPageReading =
  | {
      outcome: "read";
      via: "json_ld" | "page_text" | "model";
      parcels: TrackingPageParcel[];
      /** The page content Cubby retains as the capture. */
      content: string;
      finalUrl: string;
    }
  | { outcome: "no_match"; content: string | null; detail: string }
  | {
      outcome: "not_found" | "auth_wall" | "unavailable";
      detail: string;
    };

export type TrackingPageScraperPorts = {
  fetchResponse?: typeof fetchExternalResponse;
  browser?: BrowserRunBinding | null;
  /** Usage accounting for the model fallback; null disables the fallback. */
  usage: AiRunContext | null;
  extract?: (
    page: string,
    usage: AiRunContext,
  ) => Promise<TrackingPageExtraction>;
};

const AUTH_WALL =
  /\b(?:sign|log)\s?in\b[^.\n]{0,60}\b(?:to (?:view|see|track|continue)|your account)\b|\benter (?:your )?(?:password|email address and zip|zip code) to (?:view|track)\b/iu;
const NOT_FOUND =
  /\b(?:order|page|tracking (?:number|information)|shipment)\s+(?:was\s+)?(?:not found|could not be found|no longer available|has expired|is invalid)\b|\b(?:404|page not found)\b/iu;
const STATUS_LABEL =
  /^(?:#{1,4}\s*)?(?:current\s+)?(?:status|shipment status|order status|tracking status)\s*[:\-–]?\s*(.*)$/iu;

const compact = (value: string) => value.replace(/\s+/gu, "").toLowerCase();
const isDay = (value: string | null): value is string =>
  !!value && /^\d{4}-\d{2}-\d{2}$/u.test(value) && isValid(parseISO(value));

/** The status line a known layout prints: a status label or an early heading. */
function statusLine(
  markdown: string,
): { line: string; status: ShipmentEventKind } | null {
  const lines = markdown
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 200);
  for (const [index, line] of lines.entries()) {
    const labelled = STATUS_LABEL.exec(line);
    const candidate = labelled
      ? labelled[1] || lines[index + 1] || ""
      : /^#{1,3}\s/u.test(line)
        ? line.replace(/^#+\s*/u, "")
        : null;
    if (!candidate || candidate.length > 160) continue;
    const status = carrierWordingStatus(candidate);
    if (status && status !== "unknown") return { line: candidate, status };
  }
  return null;
}

/** Deterministic reading of a page's Markdown, or null for an unknown layout. */
function parseTrackingPageText(
  markdown: string,
  expectedNumbers: readonly string[],
  today: string,
): TrackingPageParcel[] | null {
  const found = statusLine(markdown);
  const expectedDay = labelledDay(markdown, EXPECTED_LABEL, today);
  if (!found && !expectedDay) return null;
  const text = compact(markdown);
  const numbers = expectedNumbers.filter((number) =>
    text.includes(compact(number)),
  );
  const eventDay =
    found?.status === "delivered"
      ? labelledDay(markdown, DELIVERED_LABEL, today)
      : null;
  const parcel = (trackingNumber: string | null): TrackingPageParcel => ({
    trackingNumber,
    carrierName: null,
    status: found?.status ?? null,
    rawStatus: found?.line ?? "Estimated delivery",
    eventDay: eventDay && eventDay <= today ? eventDay : null,
    expectedFrom: expectedDay,
    expectedUntil: expectedDay,
  });
  // Several numbers on one page share no per-parcel status Cubby can read.
  return numbers.length > 1 ? null : [parcel(numbers[0] ?? null)];
}

/** Model parcels whose every reported value is copied from the page. */
function verifiedModelParcels(
  output: TrackingPageExtraction,
  markdown: string,
  today: string,
): TrackingPageParcel[] {
  const text = compact(markdown);
  const copied = (value: string | null) =>
    !value || text.includes(compact(value));
  return output.parcels.flatMap((parcel) => {
    if (!copied(parcel.statusText) || !copied(parcel.carrierName)) return [];
    if (parcel.trackingNumber && !copied(parcel.trackingNumber)) return [];
    const day = (value: string | null) => (isDay(value) ? value : null);
    const eventDay = day(parcel.eventDate);
    return [
      {
        trackingNumber: parcel.trackingNumber
          ? normalizeTrackingNumber(parcel.trackingNumber)
          : null,
        carrierName: parcel.carrierName,
        status: parcel.status === "unknown" ? null : parcel.status,
        rawStatus: parcel.statusText,
        eventDay: eventDay && eventDay <= today ? eventDay : null,
        expectedFrom: day(parcel.expectedFrom),
        expectedUntil: day(parcel.expectedUntil) ?? day(parcel.expectedFrom),
      },
    ];
  });
}

/** `ParcelDelivery` markup in the page HTML, as page parcels. */
function markupParcels(html: string, today: string): TrackingPageParcel[] {
  return jsonLdSignals(html).parcels.flatMap((parcel) =>
    parcel.status || parcel.expectedArrivalUntil || parcel.expectedArrivalFrom
      ? [
          {
            trackingNumber: parcel.trackingNumber,
            carrierName: parcel.carrierName,
            status: parcel.status === "unknown" ? null : parcel.status,
            rawStatus:
              parcel.rawStatus ?? parcel.status ?? "Estimated delivery",
            eventDay:
              parcel.eventDay && parcel.eventDay <= today
                ? parcel.eventDay
                : null,
            expectedFrom: parcel.expectedArrivalFrom,
            expectedUntil:
              parcel.expectedArrivalUntil ?? parcel.expectedArrivalFrom,
          },
        ]
      : [],
  );
}

/** Direct HTML for markup parsing; any failure defers to the Markdown reader. */
async function directHtml(
  url: string,
  fetchResponse: typeof fetchExternalResponse,
): Promise<{ status: number; html: string | null; finalUrl: string }> {
  let finalUrl = url;
  const response = await fetchResponse(url, {
    method: "GET",
    credentials: "omit",
    headers: { Accept: "text/html, */*;q=0.1" },
    timeoutMs: DIRECT_TIMEOUT_MS,
    onRedirect: (target) => {
      if (isUnsafeTrackingTarget(target.toString()))
        throw new ExternalFetchError(
          "The tracking page redirects to an action link.",
          "blocked-url",
        );
      finalUrl = target.toString();
    },
  });
  if (
    !response.ok ||
    !/html/iu.test(response.headers.get("content-type") ?? "")
  ) {
    await response.body?.cancel().catch(() => undefined);
    return { status: response.status, html: null, finalUrl };
  }
  const bytes = await readResponseWithLimit(response, MAX_HTML_BYTES);
  return {
    status: response.status,
    html: new TextDecoder().decode(bytes),
    finalUrl,
  };
}

/**
 * Reads the parcels one public tracking page states. `expectedNumbers` are
 * the tracking numbers Cubby already knows for the link; a page that names
 * one of several is read for that one only.
 */
export async function readTrackingPage(
  input: { url: string; expectedNumbers: readonly string[]; today: string },
  ports: TrackingPageScraperPorts,
): Promise<TrackingPageReading> {
  const fetchResponse = ports.fetchResponse ?? fetchExternalResponse;
  const redacted = redactTrackingUrl(input.url);
  let direct: Awaited<ReturnType<typeof directHtml>> | null = null;
  try {
    direct = await directHtml(input.url, fetchResponse);
  } catch (error) {
    if (error instanceof ExternalFetchError && error.code === "blocked-url")
      return { outcome: "auth_wall", detail: getErrorMessage(error) };
    // SILENT: the Markdown reader retries with the browser fallback.
  }
  if (direct?.status === 404 || direct?.status === 410)
    return {
      outcome: "not_found",
      detail: `${redacted} answered HTTP ${direct.status}.`,
    };
  if (direct?.status === 401)
    return { outcome: "auth_wall", detail: `${redacted} requires sign-in.` };
  if (direct?.html) {
    if (/<input[^>]+type=["']?password/iu.test(direct.html))
      return {
        outcome: "auth_wall",
        detail: `${redacted} shows a sign-in form.`,
      };
    const parcels = markupParcels(direct.html, input.today);
    if (parcels.length)
      return {
        outcome: "read",
        via: "json_ld",
        parcels,
        content: JSON.stringify(jsonLdSignals(direct.html).parcels),
        finalUrl: direct.finalUrl,
      };
  }

  const page = await fetchPageMarkdownWithBrowserFallback(input.url, {
    fetchResponse,
    browser: ports.browser,
    maxChars: MAX_MARKDOWN_CHARS,
  });
  if (page.outcome === "unavailable") {
    if (
      page.reason === "http_error" &&
      (page.status === 404 || page.status === 410)
    )
      return {
        outcome: "not_found",
        detail: `${redacted} answered HTTP ${page.status}.`,
      };
    return {
      outcome: "unavailable",
      detail: `${redacted}: ${page.reason}${page.status ? ` (HTTP ${page.status})` : ""}.`,
    };
  }
  if (isUnsafeTrackingTarget(page.finalUrl))
    return {
      outcome: "auth_wall",
      detail: `${redacted} redirected to a sign-in or action page.`,
    };
  const markdown = page.markdown;
  if (NOT_FOUND.test(markdown.slice(0, 4000)))
    return {
      outcome: "not_found",
      detail: `${redacted} reports the order or tracking missing.`,
    };
  if (AUTH_WALL.test(markdown.slice(0, 4000)))
    return {
      outcome: "auth_wall",
      detail: `${redacted} asks the reader to sign in.`,
    };

  const parsed = parseTrackingPageText(
    markdown,
    input.expectedNumbers,
    input.today,
  );
  if (parsed)
    return {
      outcome: "read",
      via: "page_text",
      parcels: parsed,
      content: markdown,
      finalUrl: page.finalUrl,
    };
  if (!ports.usage)
    return {
      outcome: "no_match",
      content: markdown,
      detail: "No known tracking layout.",
    };
  let output: TrackingPageExtraction;
  try {
    const excerpt = markdown.slice(0, MODEL_MARKDOWN_CHARS);
    output = ports.extract
      ? await ports.extract(excerpt, ports.usage)
      : await runStructuredFeature(
          TRACKING_PAGE_EXTRACTION_FEATURE,
          TRACKING_PAGE_EXTRACTION_FEATURE.request(excerpt),
          ports.usage,
        );
  } catch (error) {
    return {
      outcome: "unavailable",
      detail: `Model reading failed: ${getErrorMessage(error)}`,
    };
  }
  const parcels = verifiedModelParcels(output, markdown, input.today);
  return parcels.length
    ? {
        outcome: "read",
        via: "model",
        parcels,
        content: markdown,
        finalUrl: page.finalUrl,
      }
    : {
        outcome: "no_match",
        content: markdown,
        detail: "The page states no verifiable parcel status.",
      };
}
