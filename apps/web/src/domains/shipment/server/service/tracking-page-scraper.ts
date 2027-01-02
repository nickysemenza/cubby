import type {
  shipmentEventKind,
  TrackingPageExtraction,
} from "@cubby/schemas/shipment-evidence";
import { normalizeShipmentTrackingNumber as normalizeTrackingNumber } from "@cubby/schemas/shipment-fields";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type {
  WebFetchAttempt,
  WebFetchReplayTarget,
} from "@cubby/schemas/web-fetch";
import { isValid, parseISO } from "date-fns";
import type { z } from "zod";

import {
  carrierWordingStatus,
  DELIVERED_LABEL,
  EXPECTED_LABEL,
  labelledDay,
} from "~/domains/purchase-import/server/repo/gmail/carrier-email-parsers";
import { jsonLdSignals } from "~/domains/purchase-import/server/repo/gmail/structured-signals";
import { printedParcelNumbers } from "~/domains/shipment/server/policy/parcel-quote";
import {
  isUnsafeTrackingTarget,
  redactTrackingUrl,
} from "~/domains/shipment/server/repo/tracking-portals";
import { TRACKING_PAGE_EXTRACTION_FEATURE } from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { AiRunContext } from "~/server/ai/usage";
import {
  ExternalFetchError,
  type fetchExternalResponse,
} from "~/server/external-fetch";
import type { WebFetchEgressClient } from "~/server/generic/web-fetch/repo/egress-client";
import type { BrowserRunBinding } from "~/server/generic/web-fetch/service/browser-run";
import {
  fetchWebResource,
  spaPortal,
  type WebFetchDocument,
  type WebFetchResult,
  type WebFetchVerdict,
} from "~/server/generic/web-fetch/service/gateway";
import { detectJsShellOrChallenge } from "~/server/generic/web-fetch/service/readable-markdown";

/**
 * Reads one allowlisted public tracking page with a single web-fetch gateway
 * call that escalates to the rendered page only when the direct answer has no
 * tracking signal. Deterministic parsing comes first: schema.org `ParcelDelivery` markup in the HTML, then printed status
 * wording in its Markdown. Only a readable page whose layout neither finds
 * falls back to one fast-tier structured model reading, and every value that
 * reading reports must be copied from the page.
 */

type ShipmentEventKind = z.infer<typeof shipmentEventKind>;

const DIRECT_TIMEOUT_MS = 8_000;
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
  expectedText?: string;
};

type TrackingPageReading =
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
  fetcher?: typeof fetch;
  browser?: BrowserRunBinding | null;
  /** Undefined reads the Worker binding; null disables fetch telemetry. */
  egress?: WebFetchEgressClient | null;
  /** Sees the recorded web-fetch attempt (an admin replay shows it). */
  onFetchAttempt?: (attempt: WebFetchAttempt) => void;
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
const TRACKING_NUMBER_LABEL =
  /^(?:#{1,6}\s+)?(?:tracking|parcel)\s+(?:number|id|#)\s*[:#-]?\s+/iu;

const normalizedLine = (value: string) =>
  value.replace(/\s+/gu, " ").trim().toLowerCase();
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

/** Read dates from one labelled estimate, keeping the printed direction or span. */
function expectedPageDates(markdown: string, today: string) {
  const day = (value: string) => {
    const iso = /^\s*(\d{4}-\d{2}-\d{2})\b/u.exec(value)?.[1];
    return iso && isDay(iso)
      ? iso
      : labelledDay(`Date ${value}`, /^Date/u, today);
  };
  for (const line of markdown.split("\n")) {
    const label = EXPECTED_LABEL.exec(line);
    if (!label) continue;
    const tail = line
      .slice(label.index + label[0].length)
      .replace(/^[\s:]+/u, "");
    const [first, last] = tail
      .replace(/^(?:between|from|after|by|before|on)\s+/iu, "")
      .split(/\s+(?:to|through|and|-)\s+|\s*[–—]\s*/u, 2);
    const from = day(first ?? "");
    if (!from) continue;
    const until = last ? day(last) : null;
    if (last !== undefined || /^(?:between)\s+/iu.test(tail)) {
      if (!until || until < from) continue;
      return { from, until, text: line.trim() };
    }
    if (/\bby$/iu.test(label[0]) || /^(?:by|before)\s+/iu.test(tail))
      return { from: null, until: from, text: line.trim() };
    if (/^(?:from|after)\s+/iu.test(tail))
      return { from, until: null, text: line.trim() };
    return { from, until: from, text: line.trim() };
  }
  return null;
}

/** Deterministic reading of a page's Markdown, or null for an unknown layout. */
function parseTrackingPageText(
  markdown: string,
  expectedNumbers: readonly string[],
  today: string,
  trackingless = false,
): TrackingPageParcel[] | null {
  const found = statusLine(markdown);
  const expected = expectedPageDates(markdown, today);
  if (!found && !expected) return null;
  if (
    markdown
      .split("\n")
      .filter((line) => TRACKING_NUMBER_LABEL.test(line.trim())).length > 1
  )
    return null;
  const numbers = [
    ...new Set(expectedNumbers.map(normalizeTrackingNumber)),
  ].filter(printedParcelNumbers(markdown));
  // Only an explicitly trackingless target can accept a numberless update.
  if (expectedNumbers.length && !numbers.length && !trackingless) return null;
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
    expectedFrom: expected?.from ?? null,
    expectedUntil: expected?.until ?? null,
    ...(expected ? { expectedText: expected.text } : {}),
  });
  // Several numbers on one page share no per-parcel status Cubby can read.
  return numbers.length > 1 ? null : [parcel(numbers[0] ?? null)];
}

/** A model selects an explicitly numbered section. The section supplies the evidence. */
function verifiedModelParcels(
  output: TrackingPageExtraction,
  markdown: string,
  today: string,
  expectedNumbers: readonly string[],
  trackingless: boolean,
): TrackingPageParcel[] {
  const lines = markdown.split("\n").map((line) => line.trim());
  const anchors = lines.flatMap((line, index) =>
    TRACKING_NUMBER_LABEL.test(line) ? [index] : [],
  );
  const expected = new Set(expectedNumbers.map(normalizeTrackingNumber));
  const published = new Set([
    ...expected,
    ...output.parcels.flatMap((parcel) =>
      parcel.trackingNumber
        ? [normalizeTrackingNumber(parcel.trackingNumber)]
        : [],
    ),
  ]);
  return output.parcels.flatMap((parcel) => {
    const trackingNumber = parcel.trackingNumber
      ? normalizeTrackingNumber(parcel.trackingNumber)
      : null;
    let section: string[];
    if (trackingNumber) {
      if (expected.size && !expected.has(trackingNumber)) return [];
      const matches = anchors.filter((index) =>
        printedParcelNumbers(lines[index]!)(trackingNumber),
      );
      if (matches.length > 1) return [];
      const [start] = matches;
      if (start === undefined) {
        // Inline cards are verifiable when one whole line names the number
        // and no other known parcel. Never borrow the next line's details.
        section = lines.filter((line) => {
          const printed = printedParcelNumbers(line);
          return (
            printed(trackingNumber) &&
            ![...published].some(
              (other) => other !== trackingNumber && printed(other),
            )
          );
        });
        if (section.length !== 1) return [];
      } else {
        const end = lines.findIndex(
          (line, index) =>
            index > start &&
            (TRACKING_NUMBER_LABEL.test(line) || /^#{1,6}\s/u.test(line)),
        );
        section = lines.slice(start + 1, end < 0 ? undefined : end);
        if (
          section.some((line) => {
            const printed = printedParcelNumbers(line);
            return [...published].some(
              (other) => other !== trackingNumber && printed(other),
            );
          })
        )
          return [];
      }
    } else {
      if (!trackingless || anchors.length) return [];
      section = lines;
    }
    const quote = normalizedLine(parcel.statusText);
    if (!quote) return [];
    const quotedPhrase = new RegExp(
      `(?<![\\p{L}\\p{N}])${quote.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}\\p{N}])`,
      "u",
    );
    const cited = section.filter((line) =>
      quotedPhrase.test(normalizedLine(line)),
    );
    if (cited.length !== 1) return [];
    const [line] = cited;
    const status = carrierWordingStatus(line!);
    const expectedDates = expectedPageDates(section.join("\n"), today);
    if (parcel.status !== "unknown" && parcel.status !== status) return [];
    if (parcel.status === "unknown" && !expectedDates) return [];
    // An event date belongs on the cited status line, next to the wording.
    const dateLabel = status === "delivered" ? DELIVERED_LABEL : /\bon\s+/iu;
    const eventDay = labelledDay(line!, dateLabel, today);
    const expectedFrom =
      expectedDates && parcel.expectedFrom === expectedDates.from
        ? expectedDates.from
        : null;
    const expectedUntil =
      expectedDates && parcel.expectedUntil === expectedDates.until
        ? expectedDates.until
        : null;
    if (parcel.status === "unknown" && !expectedFrom && !expectedUntil)
      return [];
    return [
      {
        trackingNumber,
        carrierName:
          parcel.carrierName &&
          section.some(
            (line) =>
              normalizedLine(line.replace(/^carrier\s*:\s*/iu, "")) ===
              normalizedLine(parcel.carrierName!),
          )
            ? parcel.carrierName
            : null,
        status: parcel.status === "unknown" ? null : parcel.status,
        rawStatus: parcel.statusText,
        eventDay:
          status &&
          status !== "unknown" &&
          eventDay &&
          eventDay <= today &&
          parcel.eventDate === eventDay
            ? eventDay
            : null,
        expectedFrom,
        expectedUntil,
        ...(expectedDates && (expectedFrom || expectedUntil)
          ? { expectedText: expectedDates.text }
          : {}),
      },
    ];
  });
}

/** `ParcelDelivery` markup in the page HTML, as page parcels plus raw JSON-LD entries. */
function readMarkupParcels(html: string, today: string) {
  const rawParcels = jsonLdSignals(html).parcels;
  const parcels: TrackingPageParcel[] = rawParcels.flatMap((parcel) =>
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
            expectedUntil: parcel.expectedArrivalUntil,
          },
        ]
      : [],
  );
  return { parcels, rawParcels };
}

type JudgedPageRead =
  | { kind: "json_ld"; parcels: TrackingPageParcel[]; content: string }
  | { kind: "page_text"; parcels: TrackingPageParcel[]; content: string }
  | { kind: "unrecognized"; content: string };

// Keep the gateway and both readers on whole tokens. A cut inside a
// longer tracking number must never make a shorter number look complete.
function trackingExcerpt(text: string, limit: number) {
  if (text.length <= limit) return text;
  let end = limit;
  while (end && text[end]!.trim() && text[end - 1]!.trim()) end--;
  return text.slice(0, end);
}

function extractMarkupRead(
  document: WebFetchDocument,
  today: string,
): Extract<JudgedPageRead, { kind: "json_ld" }> | null {
  if (document.format !== "html") return null;
  const markup = readMarkupParcels(document.body, today);
  return markup.parcels.length
    ? {
        kind: "json_ld",
        parcels: markup.parcels,
        content: JSON.stringify(markup.rawParcels),
      }
    : null;
}

function extractPageTextRead(
  markdown: string,
  expectedNumbers: readonly string[],
  today: string,
  trackingless: boolean,
): Extract<JudgedPageRead, { kind: "page_text" }> | null {
  const parsed = parseTrackingPageText(
    markdown,
    expectedNumbers,
    today,
    trackingless,
  );
  return parsed
    ? { kind: "page_text", parcels: parsed, content: markdown }
    : null;
}

/**
 * The gateway's semantic check for a tracking page: JSON-LD parcels or a known
 * status layout accept it; a sign-in form or a missing-order notice ends the
 * ladder; a JavaScript shell, or an SPA portal's direct HTML without any
 * tracking signal, escalates to the rendered page.
 */
function judgeTrackingPage(
  document: WebFetchDocument,
  expectedNumbers: readonly string[],
  today: string,
  spa: boolean,
  trackingless: boolean,
): { verdict: WebFetchVerdict; read?: JudgedPageRead } {
  const html = document.format === "html";
  if (html && /<input[^>]+type=["']?password/iu.test(document.body))
    return {
      verdict: {
        accepted: false,
        escalate: false,
        outcome: "auth_wall",
        reason: "shows a sign-in form",
      },
    };
  const markupRead = extractMarkupRead(document, today);
  if (markupRead) return { verdict: { accepted: true }, read: markupRead };
  const head = document.markdown.slice(0, 4000);
  if (NOT_FOUND.test(head))
    return {
      verdict: {
        accepted: false,
        escalate: false,
        outcome: "not_found",
        reason: "reports the order or tracking missing",
      },
    };
  if (AUTH_WALL.test(head))
    return {
      verdict: {
        accepted: false,
        escalate: false,
        outcome: "auth_wall",
        reason: "asks the reader to sign in",
      },
    };
  const markdown = trackingExcerpt(document.markdown, MAX_MARKDOWN_CHARS);
  const textRead = extractPageTextRead(
    markdown,
    expectedNumbers,
    today,
    trackingless,
  );
  if (textRead) return { verdict: { accepted: true }, read: textRead };
  const shell = html
    ? detectJsShellOrChallenge(document.markdown, document.body)
    : null;
  if (shell) return { verdict: { accepted: false, reason: shell } };
  if (spa && document.tier === "direct_http")
    return {
      verdict: {
        accepted: false,
        reason: "SPA portal served direct HTML without a tracking signal",
      },
    };
  // Readable but unrecognized: the model fallback may still read it.
  return {
    verdict: { accepted: true },
    read: { kind: "unrecognized", content: markdown },
  };
}

/**
 * Reads the parcels one public tracking page states. `expectedNumbers` are
 * the tracking numbers Cubby already knows for the link; a page that names
 * one of several is read for that one only.
 */
export async function readTrackingPage(
  input: {
    url: string;
    expectedNumbers: readonly string[];
    trackingless: boolean;
    today: string;
    /** The record the fetch serves, for the web-fetch attempt log. */
    entityType?: string | null;
    entityId?: string | null;
    runId?: string | null;
    /** An admin replay ignores the daily Browser Run budget and cooldowns. */
    bypassBudget?: boolean;
    /** How an admin replays this read; the URL itself may carry a token. */
    replayTarget?: WebFetchReplayTarget | null;
  },
  ports: TrackingPageScraperPorts,
): Promise<TrackingPageReading> {
  const redacted = redactTrackingUrl(input.url);
  let spa = false;
  try {
    spa = spaPortal(new URL(input.url)) !== null;
  } catch {
    // SILENT: the gateway's URL guard reports an unparseable URL below.
  }
  let result: WebFetchResult;
  const judged = new WeakMap<WebFetchDocument, JudgedPageRead>();
  try {
    result = await fetchWebResource(
      {
        url: input.url,
        caller: "tracking_page",
        entityType: input.entityType,
        entityId: input.entityId,
        runId: input.runId,
        bypassBudget: input.bypassBudget,
        replayTarget: input.replayTarget ?? null,
        // Rendered HTML keeps JSON-LD markup and converts to readable text.
        browserAction: "content",
        headers: { Accept: "text/html, */*;q=0.1" },
        contentTypes: ["text/html", "application/xhtml+xml"],
        directTimeoutMs: DIRECT_TIMEOUT_MS,
        onRedirect: (target) => {
          if (isUnsafeTrackingTarget(target))
            throw new ExternalFetchError(
              "The tracking page redirects to an action link.",
              "blocked-url",
            );
        },
        accept: (document) => {
          const outcome = judgeTrackingPage(
            document,
            input.expectedNumbers,
            input.today,
            spa,
            input.trackingless,
          );
          if (outcome.read) judged.set(document, outcome.read);
          return outcome.verdict;
        },
      },
      {
        fetchResponse: ports.fetchResponse,
        fetcher: ports.fetcher,
        browser: ports.browser,
        egress: ports.egress,
      },
    );
  } catch (error) {
    if (error instanceof ExternalFetchError && error.code === "blocked-url")
      return { outcome: "auth_wall", detail: getErrorMessage(error) };
    return { outcome: "unavailable", detail: getErrorMessage(error) };
  }
  if (result.attempt) ports.onFetchAttempt?.(result.attempt);

  const status = result.httpStatus;
  if (result.outcome === "not_found")
    return {
      outcome: "not_found",
      detail:
        status === 404 || status === 410
          ? `${redacted} answered HTTP ${status}.`
          : `${redacted} reports the order or tracking missing.`,
    };
  if (result.outcome === "auth_wall")
    return {
      outcome: "auth_wall",
      detail:
        status === 401
          ? `${redacted} requires sign-in.`
          : `${redacted} ${result.errorDetail ?? "asks the reader to sign in"}.`,
    };
  const page = result.outcome === "ok" ? result.document : null;
  if (!page)
    return {
      outcome: "unavailable",
      detail: `${redacted}: ${result.outcome}${status ? ` (HTTP ${status})` : ""}.`,
    };
  if (isUnsafeTrackingTarget(page.finalUrl))
    return {
      outcome: "auth_wall",
      detail: `${redacted} redirected to a sign-in or action page.`,
    };
  const cached = judged.get(page);
  if (cached?.kind === "json_ld")
    return {
      outcome: "read",
      via: "json_ld",
      parcels: cached.parcels,
      content: cached.content,
      finalUrl: page.finalUrl,
    };
  if (cached?.kind === "page_text")
    return {
      outcome: "read",
      via: "page_text",
      parcels: cached.parcels,
      content: cached.content,
      finalUrl: page.finalUrl,
    };
  let markdown: string;
  if (cached) {
    markdown = cached.content;
  } else {
    const markupRead = extractMarkupRead(page, input.today);
    if (markupRead)
      return {
        outcome: "read",
        via: markupRead.kind,
        parcels: markupRead.parcels,
        content: markupRead.content,
        finalUrl: page.finalUrl,
      };
    markdown = trackingExcerpt(page.markdown, MAX_MARKDOWN_CHARS);
    const textRead = extractPageTextRead(
      markdown,
      input.expectedNumbers,
      input.today,
      input.trackingless,
    );
    if (textRead)
      return {
        outcome: "read",
        via: textRead.kind,
        parcels: textRead.parcels,
        content: textRead.content,
        finalUrl: page.finalUrl,
      };
  }
  if (!ports.usage)
    return {
      outcome: "no_match",
      content: markdown,
      detail: "No known tracking layout.",
    };
  let output: TrackingPageExtraction;
  const excerpt = trackingExcerpt(markdown, MODEL_MARKDOWN_CHARS);
  try {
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
  const parcels = verifiedModelParcels(
    output,
    excerpt,
    input.today,
    input.expectedNumbers,
    input.trackingless,
  );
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
