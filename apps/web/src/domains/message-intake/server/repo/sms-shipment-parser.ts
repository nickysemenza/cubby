import type {
  ShipmentObservationInput,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import type { z } from "zod";

import {
  carrierFamilyName,
  carrierFromHost,
  carrierFromNumberInContext,
  normalizeTrackingNumber,
  prefixedTrackingInText,
} from "~/domains/shipment/server/repo/carrier-recognition";
import {
  HOUSEHOLD_TIMEZONE,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";

type EventKind = ShipmentObservationInput["kind"];
type TimeBasis = z.infer<typeof shipmentTimeBasis>;
type EventTime =
  | { kind: "date"; value: string }
  | { kind: "local"; value: string; timezone: string };

export type SmsShipmentObservation = {
  sourceEventKey: string;
  kind: EventKind;
  time: EventTime;
  timeBasis: TimeBasis;
  rawStatus: string;
};

/** One carrier text read deterministically. */
export type SmsShipmentParse = {
  carrierName: string | null;
  trackingNumber: string | null;
  /** The seller a trackingless notice names ("A package from <Vendor>"). */
  vendorName: string | null;
  orderId: string | null;
  observations: SmsShipmentObservation[];
};

const URL_PATTERN =
  /(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"')\]]*/giu;

function linksIn(text: string): string[] {
  return [...text.matchAll(URL_PATTERN)].map(([match]) =>
    /^https?:\/\//iu.test(match) ? match : `https://${match}`,
  );
}

type Found = { number: string; carrier: string };

/**
 * Tracking numbers the text proves: printed numbers whose format or named
 * carrier identifies them, and the reference inside an embedded carrier link
 * (`fedex.com/t/<digits>`). Non-email captures retain no links, so a link's
 * number is emitted as the package's own tracking number.
 */
export function trackingNumbersInText(text: string): Found[] {
  const found: Found[] = [];
  for (const href of linksIn(text)) {
    const carrier = carrierFromHost(href);
    if (!carrier) continue;
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      // SILENT: an unparseable link names no package.
      continue;
    }
    const parts = [
      ...url.pathname.split("/"),
      ...[...url.searchParams.values()].flatMap((value) => value.split(",")),
    ];
    for (const part of parts) {
      const token = part.trim().toUpperCase();
      if (!/^[A-Z0-9]{8,40}$/u.test(token)) continue;
      if (carrierFromNumberInContext(token, carrier) === carrier)
        found.push({ number: token, carrier });
    }
  }
  const prose = text.replace(URL_PATTERN, " ");
  for (const [token] of prose.toUpperCase().matchAll(/[A-Z0-9]{8,40}/gu)) {
    const carrier = carrierFromNumberInContext(token, prose);
    if (carrier) found.push({ number: token, carrier });
  }
  for (const entry of prefixedTrackingInText(prose)) found.push(entry);
  const seen = new Set<string>();
  return found.filter(({ number }) => {
    const key = normalizeTrackingNumber(number);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const CARRIER_WORDS =
  /\b(?:UPS|FedEx|Fed Ex|USPS|OnTrac|LaserShip|GOFO|Cirro|UniUni|SpeedX|DHL|Veho|Amazon Shipping|Amazon Logistics)\b/giu;

/** The carrier a text names: its prefix ("FedEx:"), then any carrier word, then a link host. */
function namedCarrier(text: string): string | null {
  const prefix = /^\s*([A-Za-z][A-Za-z .&]{1,24}?)\s*:/u.exec(text)?.[1];
  const fromPrefix = prefix ? carrierFamilyName(prefix) : null;
  if (fromPrefix) return fromPrefix;
  for (const [word] of text.matchAll(CARRIER_WORDS)) {
    const family = carrierFamilyName(word);
    if (family) return family;
  }
  for (const href of linksIn(text)) {
    const host = carrierFromHost(href);
    if (host) return host;
  }
  return null;
}

/** A negative delivery statement cannot support a completed delivery event. */
export function deniesDelivery(text: string): boolean {
  return /\b(?:not|never|hasn['’]t|wasn['’]t|weren['’]t|haven['’]t)\s+(?:yet\s+)?(?:been\s+)?delivered\b/iu.test(
    text,
  );
}

type Status = { kind: EventKind; estimate: boolean };

/** Status wording, most specific first. Forecast wording is never a completed delivery. */
function statusOf(text: string): Status | null {
  const t = text.toLowerCase();
  if (
    /\b(?:will be|to be|scheduled to be|should be|expected to be)\s+delivered\b/u.test(
      t,
    )
  )
    return { kind: "in_transit", estimate: true };
  if (/\bout for delivery\b/u.test(t))
    return { kind: "out_for_delivery", estimate: false };
  if (
    /\b(?:delivery attempt|attempted delivery|attempted to deliver|missed delivery|could not (?:be )?deliver|unable to deliver)\b/u.test(
      t,
    )
  )
    return { kind: "delivery_attempt", estimate: false };
  if (/\b(?:returned to sender|return to sender|being returned)\b/u.test(t))
    return { kind: "returned", estimate: false };
  if (/\bdelivered\b/u.test(t) && !deniesDelivery(t))
    return { kind: "delivered", estimate: false };
  if (/\b(?:delayed|running late|is late|delay)\b/u.test(t))
    return { kind: "delayed", estimate: false };
  if (
    /\b(?:delivering|arriving|arrives|expect|expected|estimated delivery|scheduled (?:for )?delivery|delivery (?:is )?scheduled|will arrive)\b/u.test(
      t,
    )
  )
    return { kind: "in_transit", estimate: true };
  if (/\b(?:has shipped|have shipped|was shipped|shipped)\b/u.test(t))
    return { kind: "vendor_shipped", estimate: false };
  if (/\b(?:in transit|on (?:its|the) way|cleared customs)\b/u.test(t))
    return { kind: "in_transit", estimate: false };
  if (
    /\b(?:picked up|dropped off|received by|received your (?:package|parcel|shipment))\b/u.test(
      t,
    )
  )
    return { kind: "carrier_possession", estimate: false };
  if (/\b(?:label (?:was )?created|shipping label)\b/u.test(t))
    return { kind: "label_created", estimate: false };
  return null;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const pad = (value: number) => String(value).padStart(2, "0");

function weekdayOf(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date)).getUTCDay();
}

/** A month/day without a year lands within a season of the notification. */
function nearestYear(base: string, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const baseYear = Number(base.slice(0, 4));
  for (const year of [baseYear, baseYear + 1, baseYear - 1]) {
    const candidate = `${year}-${pad(month)}-${pad(day)}`;
    const shifted = shiftPlainDate(candidate, 0);
    if (shifted !== candidate) continue;
    const days =
      (Date.parse(`${candidate}T00:00:00Z`) - Date.parse(`${base}T00:00:00Z`)) /
      86_400_000;
    if (days >= -270 && days <= 90) return candidate;
  }
  return null;
}

/** The household day a text names, relative to the day the phone received it. */
export function statedDay(text: string, base: string): string | null {
  const t = text.toLowerCase();
  const numeric = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?\b/u.exec(t);
  if (numeric) {
    const month = Number(numeric[1]);
    const day = Number(numeric[2]);
    if (numeric[3]) {
      const year =
        numeric[3].length === 2
          ? 2000 + Number(numeric[3])
          : Number(numeric[3]);
      const candidate = `${year}-${pad(month)}-${pad(day)}`;
      if (
        month >= 1 &&
        month <= 12 &&
        shiftPlainDate(candidate, 0) === candidate
      )
        return candidate;
    } else {
      const resolved = nearestYear(base, month, day);
      if (resolved) return resolved;
    }
  }
  const named =
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/u.exec(
      t,
    );
  if (named) {
    const month = MONTHS[named[1]!.slice(0, 3)]!;
    const day = Number(named[2]);
    if (named[3]) {
      const candidate = `${named[3]}-${pad(month)}-${pad(day)}`;
      if (shiftPlainDate(candidate, 0) === candidate) return candidate;
    } else {
      const resolved = nearestYear(base, month, day);
      if (resolved) return resolved;
    }
  }
  if (/\btoday\b|\btonight\b|\bthis (?:morning|afternoon|evening)\b/u.test(t))
    return base;
  if (/\btomorrow\b/u.test(t)) return shiftPlainDate(base, 1);
  const weekday =
    /\b(sun|mon|tues|tue|wednes|wed|thurs|thu|fri|satur|sat)(?:day)?\b/u.exec(
      t,
    );
  if (weekday) {
    const target = WEEKDAYS.indexOf(weekday[1]!.slice(0, 3));
    if (target >= 0) {
      const offset = (target - weekdayOf(base) + 7) % 7;
      return shiftPlainDate(base, offset);
    }
  }
  return null;
}

/** The first clock time a text prints, as 24-hour HH:mm. */
export function statedClock(text: string): string | null {
  if (/\bnoon\b/iu.test(text)) return "12:00";
  const match =
    /\b(\d{1,2})(?::(\d{2})\s*([ap])(?:\.?\s?m)?|\s*([ap])\.?\s?m)\b\.?/iu.exec(
      text,
    );
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? "0");
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const pm = (match[3] ?? match[4])!.toLowerCase() === "p";
  if (pm && hour !== 12) hour += 12;
  if (!pm && hour === 12) hour = 0;
  return `${pad(hour)}:${pad(minute)}`;
}

const VENDOR_FROM =
  /\b(?:package|parcel|shipment|order|delivery|item)s?\s+from\s+([A-Z0-9][\w&'.\- ]{0,58}?[\w&'.])(?=\s+(?:is|was|has|will|are|were|arriv|scheduled|should|out|delivered|on)\b|[.,!:;]|$)/u;
/** UPS's "Expect your SEPHORA WDC 3 package": the shipper in capitals, as the carrier prints it. */
const YOUR_SHIPPER_PACKAGE =
  /\byour\s+([A-Z0-9][A-Z0-9&'.-]*(?:\s[A-Z0-9&'.-]+){0,5})\s+package\b/u;
const ORDER_ID =
  /\border\s*(?:#|number|no\.?|num)\s*:?\s*([A-Z0-9][A-Z0-9-]{3,39})\b/iu;

const SMS_OPTOUT_BOILERPLATE =
  /\b(?:reply|text)\s+stop\b[^.!?\n]*(?:[.!?]|$)|\b(?:msg|message)\s*(?:&|and)\s*data\s+rates\s+may\s+apply\.?/giu;
const DANGLING_LINK_INTRO =
  /\b(?:change|manage)\s+delivery\s*:|\b(?:track(?:\s+(?:your\s+)?(?:package|parcel|order|shipment)|(?:\s+here))?|more\s+info|view\s+details|details)\s*:/giu;

/** Message text without links or SMS opt-out boilerplate, collapsed, as the observation's status. */
function rawStatusOf(text: string): string {
  const withoutUrls = text.replace(URL_PATTERN, " ");
  const withoutOptOut = withoutUrls.replace(SMS_OPTOUT_BOILERPLATE, " ");
  const withoutDanglingIntros = withoutOptOut.replace(
    new RegExp(
      String.raw`(?:^|[.!?]\s+|\s+)(?:${DANGLING_LINK_INTRO.source})\s*(?=[.!?]|\s*$)`,
      "giu",
    ),
    (match) => (/^[.!?]/u.test(match) ? match[0]! : " "),
  );
  const stripped = withoutDanglingIntros
    .replace(/\s+([.,!?;:])/gu, "$1")
    .replace(/([.!?])\s*\./gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
  return (stripped || text.trim()).slice(0, 4000);
}

/**
 * Read a carrier text into Shipment evidence. Returns null when the text
 * states no recognizable status or names no package (no tracking number, no
 * seller, no order number): those go to the model fallback or stay ignored.
 *
 * A delivery window ("tomorrow 10:45 AM - 2:45 PM") becomes one `estimate`
 * observation at the window's start in America/Los_Angeles; the full window
 * stays verbatim in `rawStatus`.
 */
export function parseSmsShipment(input: {
  content: string;
  receivedAt: string;
}): SmsShipmentParse | null {
  const text = input.content;
  const status = statusOf(text);
  if (!status) return null;
  const numbers = trackingNumbersInText(text);
  const primary = numbers[0] ?? null;
  const carrierName = primary?.carrier ?? namedCarrier(text);
  const vendorName =
    (VENDOR_FROM.exec(text) ?? YOUR_SHIPPER_PACKAGE.exec(text))?.[1]?.trim() ??
    null;
  const orderId = ORDER_ID.exec(text)?.[1] ?? null;
  if (!primary && !vendorName && !orderId) return null;

  const notificationDay = householdLocalDate(new Date(input.receivedAt));
  const prose = text.replace(URL_PATTERN, " ");
  const day = statedDay(prose, notificationDay);
  const clock = statedClock(prose);
  const rawStatus = rawStatusOf(text);
  const observations: SmsShipmentObservation[] = [];
  const at = (value: string, time: string | null): EventTime =>
    time
      ? {
          kind: "local",
          value: `${value}T${time}`,
          timezone: HOUSEHOLD_TIMEZONE,
        }
      : { kind: "date", value };
  const notified = (kind: EventKind): SmsShipmentObservation => ({
    sourceEventKey: `sms:${kind}:${notificationDay}`,
    kind,
    time: { kind: "date", value: notificationDay },
    timeBasis: "notification_received",
    rawStatus,
  });

  if (status.estimate) {
    // A window with no day ("Almost There… between 10:45 AM and 1:45 PM") is today's.
    const etaDay = day ?? (clock ? notificationDay : null);
    if (!etaDay) return null;
    const time = at(etaDay, clock);
    observations.push({
      sourceEventKey: `sms:estimate:${time.value}`,
      kind: "delivered",
      time,
      timeBasis: "estimate",
      rawStatus,
    });
  } else if (
    status.kind === "out_for_delivery" ||
    status.kind === "delayed" ||
    status.kind === "vendor_shipped" ||
    status.kind === "in_transit" ||
    status.kind === "label_created"
  ) {
    // The status is as of the notification; a printed day or time is the new ETA.
    observations.push(notified(status.kind));
    if ((day && day !== notificationDay) || clock) {
      const time = at(day ?? notificationDay, clock);
      observations.push({
        sourceEventKey: `sms:estimate:${time.value}`,
        kind: "delivered",
        time,
        timeBasis: "estimate",
        rawStatus,
      });
    }
  } else if (day && day <= notificationDay) {
    const time = at(day, clock);
    observations.push({
      sourceEventKey: `sms:${status.kind}:${time.value}`,
      kind: status.kind,
      time,
      timeBasis: "stated_event",
      rawStatus,
    });
  } else if (clock) {
    const time = at(notificationDay, clock);
    observations.push({
      sourceEventKey: `sms:${status.kind}:${time.value}`,
      kind: status.kind,
      time,
      timeBasis: "stated_event",
      rawStatus,
    });
  } else {
    observations.push(notified(status.kind));
  }

  return {
    carrierName,
    trackingNumber: primary ? normalizeTrackingNumber(primary.number) : null,
    vendorName,
    orderId,
    observations,
  };
}
