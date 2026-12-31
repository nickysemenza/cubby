import type { EmailCarrierFeed } from "@cubby/schemas/email-fields";
import type { shipmentEventKind } from "@cubby/schemas/shipment-evidence";
import type { z } from "zod";

import {
  affirmsRecipientPickup,
  carrierFromNumberInContext,
  normalizeTrackingNumber,
  prefixedTrackingInText,
  RECIPIENT_PICKUP,
  TRACKING_PARAMS,
  TRACKING_TOKEN,
  trackingIdentityNumber,
  USPS_NUMBER,
} from "~/domains/shipment/server/repo/carrier-recognition";
import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import { calendarDay, printedMonth } from "~/lib/printed-date";
import { senderAddress } from "~/lib/vendor/domains";

type ShipmentEventKind = z.infer<typeof shipmentEventKind>;

/**
 * Deterministic parsers for carrier-direct notification feeds: USPS Informed
 * Delivery, UPS My Choice, FedEx Delivery Manager and DHL On Demand. They read
 * only the sender, subject, compact body and links; anything they cannot read
 * with certainty is left out, and a feed with no readable parcel returns no
 * packages.
 */

type CarrierFeedPackage = {
  trackingNumber: string;
  status: ShipmentEventKind | null;
  rawStatus: string;
  /** The day the notice states the event happened (YYYY-MM-DD). */
  eventDay: string | null;
  /** The day the notice forecasts delivery (YYYY-MM-DD). */
  expectedDay: string | null;
};

export type CarrierFeedParse = {
  feed: EmailCarrierFeed;
  carrierName: "USPS" | "UPS" | "FedEx" | "DHL";
  packages: CarrierFeedPackage[];
  /** An Informed Delivery digest that lists letters or mailpieces only. */
  letterOnly: boolean;
};

type Feed = {
  feed: EmailCarrierFeed;
  carrierName: CarrierFeedParse["carrierName"];
  sender: RegExp;
  /** Subjects this feed sends; anything else from the sender is not parsed. */
  subject?: RegExp;
  numbers: (text: string, links: readonly string[]) => string[];
};

const unique = (values: Iterable<string>) => [...new Set(values)];

/** Tracking-named query values on links, separators removed. */
function linkedNumbers(links: readonly string[]) {
  const numbers: string[] = [];
  for (const href of links) {
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      // SILENT: an unparseable link names no parcel.
      continue;
    }
    for (const [name, value] of url.searchParams)
      if (
        TRACKING_PARAMS.has(name.toLowerCase()) ||
        /^(?:tracking-?id|awb|piececode)$/iu.test(name)
      )
        for (const part of value.split(/[,\s]+/u)) {
          const number = normalizeTrackingNumber(part);
          if (TRACKING_TOKEN.test(number) && /\d/u.test(number))
            numbers.push(number);
        }
  }
  return numbers;
}

// Contiguous digits, or the space-grouped form carriers print.
const DIGIT_RUN =
  /(?<![\dA-Za-z])(?:\d{4}(?: \d{4}){2,8}(?: \d{1,4})?|\d{10,38})(?![\dA-Za-z])/gu;

const uspsNumbers = (text: string, links: readonly string[]) =>
  unique(
    [
      ...[...text.matchAll(DIGIT_RUN)].map((match) =>
        normalizeTrackingNumber(match[0]),
      ),
      ...linkedNumbers(links),
    ]
      .filter((number) => USPS_NUMBER.test(number))
      .map(trackingIdentityNumber),
  );

const UPS_PRINTED_NUMBER =
  /\b1Z ?[0-9A-Z]{3} ?[0-9A-Z]{3} ?[0-9A-Z]{2} ?[0-9A-Z]{4} ?[0-9A-Z]{3} ?[0-9A-Z]\b/giu;

export function printedTrackingNumbers(text: string): string[] {
  return [
    ...text.matchAll(DIGIT_RUN),
    ...text.matchAll(UPS_PRINTED_NUMBER),
    ...text.matchAll(/(?<![A-Za-z0-9])[A-Za-z0-9-]{9,48}(?![A-Za-z0-9])/gu),
  ].map(([number]) => number);
}

const upsNumbers = (text: string, links: readonly string[]) =>
  unique(
    [...text.matchAll(UPS_PRINTED_NUMBER)]
      .map((match) => normalizeTrackingNumber(match[0]))
      .concat(linkedNumbers(links).filter((number) => number.startsWith("1Z"))),
  );

const fedexNumbers = (text: string, links: readonly string[]) =>
  unique(
    [...text.matchAll(DIGIT_RUN)]
      .map((match) => normalizeTrackingNumber(match[0]))
      .concat(linkedNumbers(links))
      .filter(
        (number) =>
          /^\d+$/u.test(number) &&
          carrierFromNumberInContext(number, "FedEx tracking") === "FedEx",
      ),
  );

const dhlNumbers = (text: string, links: readonly string[]) => {
  const labelled = [
    ...text.matchAll(
      /\b(?:waybill|tracking (?:code|number|id)|shipment(?: number)?)\s*[:#]?\s*([A-Z0-9]{10,39})\b/giu,
    ),
  ].map((match) => normalizeTrackingNumber(match[1]!));
  return unique(
    [
      ...labelled,
      ...prefixedTrackingInText(`DHL ${text}`)
        .filter((found) => found.carrier === "DHL")
        .map((found) => found.number),
      ...linkedNumbers(links),
    ].filter((number) => /\d/u.test(number) && TRACKING_TOKEN.test(number)),
  );
};

const FEEDS: readonly Feed[] = [
  {
    feed: "usps_informed_delivery",
    carrierName: "USPS",
    sender:
      /^(?:uspsinformeddelivery@usps\.gov|[^@]+@(?:[a-z0-9-]+\.)*(?:informeddelivery|tracking)\.usps\.com)$/u,
    numbers: uspsNumbers,
  },
  {
    feed: "ups_my_choice",
    carrierName: "UPS",
    sender: /@(?:[a-z0-9-]+\.)*ups\.com$/u,
    subject: /\bUPS\b/iu,
    numbers: upsNumbers,
  },
  {
    feed: "fedex_delivery_manager",
    carrierName: "FedEx",
    sender: /^trackingupdates@(?:[a-z0-9-]+\.)*fedex\.com$/u,
    numbers: fedexNumbers,
  },
  {
    feed: "dhl_on_demand",
    carrierName: "DHL",
    sender: /@(?:[a-z0-9-]+\.)*dhl\.(?:com|de)$/u,
    subject: /\b(?:DHL|shipment|delivery|parcel|package)\b/iu,
    numbers: dhlNumbers,
  },
];

const normalized = (value: string) =>
  value.toLowerCase().replaceAll("’", "'").replace(/\s+/gu, " ");

/**
 * The Shipment event a notice's wording states, most specific first. A
 * forecast ("scheduled for delivery", "arriving") is `unknown` and never
 * asserts delivery.
 */
export function carrierWordingStatus(text: string): ShipmentEventKind | null {
  const line = normalized(text);
  if (
    /\b(?:delivery attempt|attempted delivery|attempted to deliver|we missed you|missed delivery)\b/u.test(
      line,
    )
  )
    return "delivery_attempt";
  if (
    /\b(?:delivery exception|exception|unable to deliver|could not be delivered|undeliverable|returned to sender)\b/u.test(
      line,
    )
  )
    return "exception";
  if (
    /\b(?:delayed|delay|running late|new (?:estimated )?delivery date|rescheduled)\b/u.test(
      line,
    )
  )
    return "delayed";
  if (affirmsRecipientPickup(line)) return "delivered";
  if (
    /\bdelivered\b/u.test(line) &&
    !/\b(?:will be|to be|be|being|expected|estimated|scheduled|arriving|out for|not|never|hasn't|haven't|wasn't|weren't|isn't|aren't)\s+(?:\w+\s+){0,2}delivered\b/u.test(
      line,
    )
  )
    return "delivered";
  if (/\bout for delivery\b/u.test(line)) return "out_for_delivery";
  if (
    /\b(?:label (?:has been )?created|shipping label|shipment information (?:sent|received)|preparing (?:your|the) (?:shipment|package))\b/u.test(
      line,
    )
  )
    return "label_created";
  if (
    /\b(?:in transit|on (?:its|the|their) way|departed|arrived at|picked up|has shipped|is shipping)\b/u.test(
      line,
    )
  )
    return "in_transit";
  if (
    /\b(?:scheduled (?:for )?delivery|expected delivery|estimated delivery|arriving|arrives|coming to your mailbox|delivery (?:today|tomorrow))\b/u.test(
      line,
    )
  )
    return "unknown";
  return null;
}

/** A real calendar day, inferring the year from the notice when it prints none. */
function noticeDay(
  month: number,
  day: number,
  year: number | null,
  receivedDay: string | null,
) {
  if (year !== null)
    return calendarDay(year < 100 ? 2000 + year : year, month, day);
  if (!receivedDay) return null;
  const received = Number(receivedDay.slice(0, 4));
  const value = calendarDay(received, month, day);
  // A yearless December notice about January is next year's January.
  return value && plainDateDaysBetween(value, receivedDay) > 180
    ? calendarDay(received + 1, month, day)
    : value;
}

/**
 * The first day printed right after any occurrence of a label, in
 * `Month D[, YYYY]` or `M/D[/YY[YY]]`; an occurrence with no day after it
 * ("arriving soon", a subject's "delivered") is skipped.
 */
export function labelledDay(
  text: string,
  label: RegExp,
  receivedDay: string | null,
): string | null {
  const flags = label.flags.includes("g") ? label.flags : `${label.flags}g`;
  for (const match of text.matchAll(new RegExp(label.source, flags))) {
    const day = dayAfter(text, match, receivedDay);
    if (day) return day;
  }
  return null;
}

function dayAfter(
  text: string,
  match: RegExpExecArray,
  receivedDay: string | null,
): string | null {
  const tail = text.slice(
    match.index + match[0].length,
    match.index + match[0].length + 60,
  );
  const named =
    /^[\s:,-]*(?:on |by )?(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s*)?([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?/iu.exec(
      tail,
    );
  if (named) {
    const month = printedMonth(named[1]!);
    if (month)
      return noticeDay(
        month,
        Number(named[2]),
        named[3] ? Number(named[3]) : null,
        receivedDay,
      );
  }
  const numeric =
    /^[\s:,-]*(?:on |by )?(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s*)?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/iu.exec(
      tail,
    );
  return numeric
    ? noticeDay(
        Number(numeric[1]),
        Number(numeric[2]),
        numeric[3] ? Number(numeric[3]) : null,
        receivedDay,
      )
    : null;
}

export const EXPECTED_LABEL =
  /\b(?:expected|scheduled|estimated|new estimated|new)\s+delivery(?:\s+(?:date|day|by))?|\barriv(?:ing|es)(?:\s+(?:on|by))?/iu;
export const DELIVERED_LABEL = new RegExp(
  `(?:\\bdelivered|${RECIPIENT_PICKUP.source})(?:\\s+on)?`,
  "iu",
);

/**
 * A forecast worded relative to the notice's own day ("scheduled for
 * delivery tomorrow"), when no calendar day is printed.
 */
function relativeExpectedDay(text: string, receivedDay: string | null) {
  if (!receivedDay) return null;
  const match =
    /\b(?:scheduled for delivery|expected delivery|delivery|arriving|arrives)\s+(today|tomorrow)\b/iu.exec(
      text,
    );
  if (!match) return null;
  return match[1]!.toLowerCase() === "today"
    ? receivedDay
    : shiftPlainDate(receivedDay, 1);
}

/** Where a number is printed in the text, ignoring whitespace, else -1. */
function printedOffset(text: string, number: string) {
  const at = text
    .replace(/\s/gu, "")
    .replace(/[a-z]/gu, (letter) => letter.toUpperCase())
    .indexOf(number);
  if (at < 0) return -1;
  // Map the whitespace-free offset back onto the printed text.
  let seen = 0;
  let index = 0;
  for (; index < text.length && seen < at; index += 1)
    if (!/\s/u.test(text[index]!)) seen += 1;
  while (index < text.length && /\s/u.test(text[index]!)) index += 1;
  return index;
}

/** The parcel's wording window: the text around its number, else the whole notice. */
function packageWindow(text: string, number: string, many: boolean) {
  if (!many) return text;
  const index = printedOffset(text, number);
  if (index < 0) return "";
  return text.slice(Math.max(0, index - 160), index + number.length + 200);
}

type DigestSection = "today" | "soon" | "awaiting" | "outbound";

const DIGEST_SECTIONS: readonly [DigestSection, RegExp][] = [
  ["today", /\bexpected today\b/giu],
  ["soon", /\bexpected 1\s*[-–]\s*2 days\b/giu],
  ["awaiting", /\bawaiting (?:package )?from sender\b/giu],
  ["outbound", /\boutbound\b/giu],
];
// The digest's own block headings, printed in capitals.
const PACKAGES_HEADING = /\b(?:YOUR )?PACKAGES\b/gu;
const MAIL_HEADING = /\b(?:YOUR )?MAIL\b/gu;

/**
 * The Informed Delivery digest section each printed offset falls under: the
 * nearest preceding section heading inside the PACKAGES block (or anywhere,
 * when the digest prints no PACKAGES heading). A MAIL block's headings
 * describe letters and never apply to a package.
 */
function digestSections(text: string) {
  const markers = [
    ...[...text.matchAll(PACKAGES_HEADING)].map((match) => ({
      at: match.index,
      kind: "packages" as const,
    })),
    ...[...text.matchAll(MAIL_HEADING)].map((match) => ({
      at: match.index,
      kind: "mail" as const,
    })),
    ...DIGEST_SECTIONS.flatMap(([section, pattern]) =>
      [...text.matchAll(pattern)].map((match) => ({
        at: match.index,
        kind: section,
      })),
    ),
  ].sort((a, b) => a.at - b.at);
  const scoped = markers.some((marker) => marker.kind === "packages");
  return (offset: number): DigestSection | null => {
    if (offset < 0) return null;
    let inPackages = !scoped;
    let section: DigestSection | null = null;
    for (const marker of markers) {
      if (marker.at > offset) break;
      if (marker.kind === "packages") {
        inPackages = true;
        section = null;
      } else if (marker.kind === "mail") {
        inPackages = false;
        section = null;
      } else if (inPackages) section = marker.kind;
    }
    return inPackages ? section : null;
  };
}

/** What an Informed Delivery digest section states about its packages. */
const SECTION_STATE: Record<
  Exclude<DigestSection, "outbound">,
  { status: ShipmentEventKind; rawStatus: string; expectedToday: boolean }
> = {
  // Expected Today is a forecast: it never asserts delivery.
  today: {
    status: "unknown",
    rawStatus: "USPS Informed Delivery: Expected Today",
    expectedToday: true,
  },
  soon: {
    status: "in_transit",
    rawStatus: "USPS Informed Delivery: Expected 1-2 Days",
    expectedToday: false,
  },
  awaiting: {
    status: "label_created",
    rawStatus: "USPS Informed Delivery: Awaiting From Sender",
    expectedToday: false,
  },
};

/**
 * The carrier feed this Email belongs to and the parcels it states, or null
 * when the sender is no known carrier feed.
 */
export function parseCarrierEmail(input: {
  sender: string | null;
  subject: string | null;
  text: string;
  links: readonly string[];
  receivedDay: string | null;
}): CarrierFeedParse | null {
  const address = senderAddress(input.sender);
  if (!address) return null;
  const subject = input.subject?.trim() ?? "";
  const feed = FEEDS.find(
    (candidate) =>
      candidate.sender.test(address) &&
      (!candidate.subject || candidate.subject.test(subject)),
  );
  if (!feed) return null;
  const body = `${subject}\n${input.text}`;
  const numbers = feed.numbers(body, input.links);
  const many = numbers.length > 1;
  const sectionAt =
    feed.feed === "usps_informed_delivery" ? digestSections(input.text) : null;
  const packages = numbers.flatMap((trackingNumber): CarrierFeedPackage[] => {
    const section = sectionAt?.(printedOffset(input.text, trackingNumber));
    // Outbound mail is the household's own, not an incoming delivery.
    if (section === "outbound") return [];
    if (section) {
      const state = SECTION_STATE[section];
      return [
        {
          trackingNumber,
          status: state.status,
          rawStatus: state.rawStatus,
          eventDay: null,
          expectedDay: state.expectedToday ? input.receivedDay : null,
        },
      ];
    }
    const window = packageWindow(input.text, trackingNumber, many);
    const status =
      (many ? null : carrierWordingStatus(subject)) ??
      carrierWordingStatus(window);
    return [
      {
        trackingNumber,
        status,
        rawStatus: (many ? window.trim().slice(0, 300) : subject) || subject,
        eventDay:
          status === "delivered"
            ? labelledDay(
                many ? window : body,
                DELIVERED_LABEL,
                input.receivedDay,
              )
            : null,
        expectedDay:
          labelledDay(
            many ? window : body,
            EXPECTED_LABEL,
            input.receivedDay,
          ) ?? relativeExpectedDay(many ? window : body, input.receivedDay),
      },
    ];
  });
  const letterOnly =
    feed.feed === "usps_informed_delivery" &&
    packages.length === 0 &&
    /\b(?:mail ?pieces?|letters?|scanned|mail (?:arriving|coming))\b/iu.test(
      body,
    );
  return {
    feed: feed.feed,
    carrierName: feed.carrierName,
    packages,
    letterOnly,
  };
}
