import { parcelCarrierName } from "@cubby/schemas/parcel";
import type {
  RecordShipmentEvidenceInput,
  ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import { z } from "zod";

import { parcelAmazonPackageKey } from "~/domains/shipment/server/repo/carrier-recognition";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";

/**
 * Parcel's `GET /external/deliveries/` payload, read leniently: unknown fields
 * are dropped and each delivery is validated on its own, so one odd delivery
 * never hides the rest.
 */
const parcelEvent = z.object({
  event: z.string(),
  date: z.string().nullish(),
  location: z.string().nullish(),
  additional: z.string().nullish(),
});
const parcelDelivery = z.object({
  carrier_code: z.string().min(1),
  description: z.string().nullish(),
  status_code: z.int().min(0).max(8),
  tracking_number: z.string().min(1),
  extra_information: z.string().nullish(),
  date_expected: z.string().nullish(),
  date_expected_end: z.string().nullish(),
  timestamp_expected: z.number().nullish(),
  timestamp_expected_end: z.number().nullish(),
  events: z.array(parcelEvent).nullish(),
});
export type ParcelDelivery = z.infer<typeof parcelDelivery>;

/** Parcel's documented delivery status codes. */
const PARCEL_STATUS = {
  completed: 0,
  frozen: 1,
  inTransit: 2,
  expectingPickup: 3,
  outForDelivery: 4,
  notFound: 5,
  failedAttempt: 6,
  exception: 7,
  infoReceived: 8,
} as const;

type EventTime = ShipmentObservationInput["time"];
type EventKind = ShipmentObservationInput["kind"];
type Packet = RecordShipmentEvidenceInput["shipments"][number];
type Observation = Packet["observations"][number];
type CarrierApiSource = Extract<
  RecordShipmentEvidenceInput["source"],
  { kind: "carrier_api" }
>;

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
] as const;
const WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

const pad = (value: number) => String(value).padStart(2, "0");
const plainDate = (year: number, month: number, day: number) =>
  `${year}-${pad(month)}-${pad(day)}`;

/** A real calendar day, or null for impossible dates such as February 30. */
function calendarDay(year: number, month: number, day: number) {
  const at = new Date(Date.UTC(year, month - 1, day));
  return at.getUTCFullYear() === year &&
    at.getUTCMonth() === month - 1 &&
    at.getUTCDate() === day
    ? at
    : null;
}

function clock(
  hourText: string | undefined,
  minuteText: string | undefined,
  secondText: string | undefined,
  meridiem: string | undefined,
) {
  if (hourText === undefined || minuteText === undefined) return null;
  let hour = Number(hourText);
  const minute = Number(minuteText);
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return null;
  const second = secondText === undefined ? null : Number(secondText);
  if (second !== null && second > 59) return null;
  return `${pad(hour)}:${pad(minute)}${second === null ? "" : `:${pad(second)}`}`;
}

/**
 * The year an Amazon yearless date ("Tuesday, December 8") falls in: the
 * latest of last, this or next year that is on or before two days after the
 * capture and, when the weekday is printed, falls on that weekday. A printed
 * weekday no candidate year matches leaves the date undated (undefined).
 */
function inferYear(
  month: number,
  day: number,
  weekday: number | null,
  capturedAt: Date,
) {
  const captured = householdLocalDate(capturedAt);
  const limit = shiftPlainDate(captured, 2);
  const year = Number(captured.slice(0, 4));
  const candidates = [year + 1, year, year - 1].flatMap((candidate) => {
    const at = calendarDay(candidate, month, day);
    return at && plainDate(candidate, month, day) <= limit
      ? [{ year: candidate, weekday: at.getUTCDay() }]
      : [];
  });
  return (
    weekday === null
      ? candidates[0]
      : candidates.find((candidate) => candidate.weekday === weekday)
  )?.year;
}

const ISO_LIKE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/u;
const WORDED =
  /^(?:([a-z]+),?\s+)?([a-z]+)\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,?\s+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?)?$/iu;

/**
 * One Parcel `events[].date` as Shipment event time. Parcel prints the
 * carrier's own wall clock without an offset, so a timed value stays `local`
 * with no timezone, and a printed day alone is a `date`:
 *
 * - FedEx `December 9, 2026 11:51`
 * - UPS / OnTrac `2026-12-02 11:57`, `2026-12-03 16:04:51`
 * - USPS `December 8, 2026 11:13 AM`
 * - Amazon `Tuesday, December 8 5:06 PM` and `Sunday, December 6 ` (yearless)
 *
 * Returns null for anything else; the event is then left out, never guessed.
 */
export function parseParcelDate(
  raw: string,
  capturedAt: Date,
): Exclude<EventTime, { kind: "unknown" }> | null {
  const text = raw.trim().replace(/\s+/gu, " ");
  if (!text) return null;
  const iso = ISO_LIKE.exec(text);
  if (iso) {
    const [, y, m, d, hh, mm, ss] = iso;
    if (!calendarDay(Number(y), Number(m), Number(d))) return null;
    const day = `${y}-${m}-${d}`;
    if (hh === undefined) return { kind: "date", value: day };
    const time = clock(hh, mm, ss, undefined);
    return time
      ? { kind: "local", value: `${day}T${time}`, timezone: null }
      : null;
  }
  const worded = WORDED.exec(text);
  if (!worded) return null;
  const [, weekdayText, monthText, dayText, yearText, hh, mm, ss, meridiem] =
    worded;
  const month =
    MONTHS.findIndex((name) => name.startsWith(monthText!.toLowerCase())) + 1;
  if (month === 0 || monthText!.length < 3) return null;
  let weekday: number | null = null;
  if (weekdayText) {
    weekday = WEEKDAYS.findIndex((name) =>
      name.startsWith(weekdayText.toLowerCase()),
    );
    if (weekday < 0 || weekdayText.length < 3) return null;
  }
  const day = Number(dayText);
  const year = yearText
    ? Number(yearText)
    : inferYear(month, day, weekday, capturedAt);
  if (year === undefined || !calendarDay(year, month, day)) return null;
  const date = plainDate(year, month, day);
  if (hh === undefined) return { kind: "date", value: date };
  const time = clock(hh, mm, ss, meridiem?.replaceAll(".", ""));
  return time
    ? { kind: "local", value: `${date}T${time}`, timezone: null }
    : null;
}

/**
 * Wording that names delivery without affirming it happened: a contracted
 * negation ("hasn't been delivered", "wasn't delivered") or a forecast ("to be
 * delivered tomorrow", "expected to be delivered"). Such a scan never reads as
 * `delivered`.
 */
const NOT_AFFIRMED_DELIVERY = [
  /\b(?:hasn['’]?t|haven['’]?t|wasn['’]?t|weren['’]?t|isn['’]?t|aren['’]?t|won['’]?t|wouldn['’]?t|didn['’]?t)\b[^.]{0,40}\bdeliver/iu,
  /\b(?:to be|will be|scheduled to be|expected to be|estimated to be|ready to be|due to be)\s+delivered\b/iu,
  /\b(?:will be|expected|estimated|scheduled|by end of day)\b/iu,
];

/** Wording that affirms a completed delivery. */
const AFFIRMED_DELIVERY: Pick<RegExp, "test"> = {
  test: (text: string) =>
    /\bdelivered\b/iu.test(text) &&
    !NOT_AFFIRMED_DELIVERY.some((pattern) => pattern.test(text)),
};

/**
 * Wording rules, first match wins. Negated, attempted and exceptional
 * deliveries ("could not be delivered", "undeliverable") are matched before
 * the positive `delivered` rule ever sees them, and that rule refuses
 * contracted negations and forecasts.
 */
const KIND_RULES: readonly [Pick<RegExp, "test">, EventKind][] = [
  [/\breturn(?:ed|ing)? to (?:sender|shipper)\b|\breturned\b/iu, "returned"],
  [/\bcancel+ed\b/iu, "cancelled"],
  [/\bundeliverable\b/iu, "exception"],
  [
    /\b(?:not|unable to|could not|couldn't|cannot|can't|failed to|unsuccessful|attempted)\b[^.]{0,40}\bdeliver/iu,
    "delivery_attempt",
  ],
  [
    /\bout for delivery\b|\bon (?:its|the) way to you\b|\bwith (?:the )?delivery (?:courier|driver)\b/iu,
    "out_for_delivery",
  ],
  [
    /\b(?:delivery )?attempt(?:ed)?\b|\bmissed delivery\b|\bno access\b|\bnot available\b/iu,
    "delivery_attempt",
  ],
  [AFFIRMED_DELIVERY, "delivered"],
  [/\bdelay(?:ed)?\b|\brunning late\b|\blate\b/iu, "delayed"],
  [/\bexception\b|\bdamaged\b|\bheld\b/iu, "exception"],
  [
    /\blabel (?:created|printed)\b|\bcreated a (?:shipping )?label\b|\bshipping label\b|\binformation (?:received|sent)\b|\bpre-?shipment\b|\bawaiting item\b|\bshipment created\b/iu,
    "label_created",
  ],
  [
    /\bpicked up\b|\bpickup scan\b|\borigin scan\b|\baccepted\b|\bacceptance\b|\bdropped off\b|\btendered\b|\breceived by (?:the )?carrier\b/iu,
    "carrier_possession",
  ],
  [/\bshipped\b/iu, "vendor_shipped"],
];

/** What a status code alone proves about the newest scan. */
const STATUS_KINDS: Partial<Record<number, EventKind>> = {
  [PARCEL_STATUS.completed]: "delivered",
  [PARCEL_STATUS.outForDelivery]: "out_for_delivery",
  [PARCEL_STATUS.failedAttempt]: "delivery_attempt",
  [PARCEL_STATUS.exception]: "exception",
  [PARCEL_STATUS.infoReceived]: "label_created",
};

/** The Shipment event kind a Parcel scan's wording states, or null when none. */
export function parcelEventKind(text: string): EventKind | null {
  return KIND_RULES.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

const AMAZON_ORDER_ID = /^\d{3}-\d{7}-\d{7}$/u;

export type NormalizedParcelDelivery = {
  carrierCode: string;
  /** Parcel's `tracking_number`; an Amazon order id for `amzlus` order rows. */
  providerTrackingNumber: string;
  /** The carrier reference, or null when Parcel tracks an Amazon order. */
  trackingNumber: string | null;
  /** Trimmed delivery description printed by Parcel, if any. */
  description: string | null;
  amazon: { orderId: string; shipmentId: string | null } | null;
  statusCode: number;
  delivered: boolean;
  outForDelivery: boolean;
  /** Parcel says completed but holds no scans: never recorded as delivered. */
  emptyDeliveredWarning: boolean;
  /** The household day of the latest printed estimate, if any. */
  expectedDay: string | null;
  /** The household day of the newest dated scan, if any. */
  lastEventDay: string | null;
  source: CarrierApiSource;
  /** Null when Parcel states nothing dated for this delivery. */
  packet: Packet | null;
};

function dayOf(time: EventTime): string | null {
  if (time.kind === "unknown") return null;
  return time.kind === "instant"
    ? householdLocalDate(new Date(time.value))
    : time.value.slice(0, 10);
}

/** Epoch seconds Parcel may plausibly print: 2000-01-01 through 2100-01-01. */
const MIN_EPOCH_SECONDS = 946_684_800;
const MAX_EPOCH_SECONDS = 4_102_444_800;

function expectedTime(
  delivery: ParcelDelivery,
  capturedAt: Date,
): { time: Exclude<EventTime, { kind: "unknown" }>; raw: string } | null {
  // Out-of-range epochs would make `toISOString` throw.
  for (const stamp of [
    delivery.timestamp_expected_end,
    delivery.timestamp_expected,
  ]) {
    if (
      typeof stamp === "number" &&
      Number.isFinite(stamp) &&
      stamp >= MIN_EPOCH_SECONDS &&
      stamp <= MAX_EPOCH_SECONDS
    )
      return {
        time: {
          kind: "instant",
          value: new Date(Math.round(stamp * 1000)).toISOString(),
        },
        raw: String(stamp),
      };
  }
  for (const printed of [delivery.date_expected_end, delivery.date_expected]) {
    if (!printed) continue;
    const time = parseParcelDate(printed, capturedAt);
    if (time) return { time, raw: printed.trim() };
  }
  return null;
}

const MAX_OBSERVATIONS = 400;

/**
 * One Parcel delivery as `carrier_api` Shipment evidence. Scans keep the
 * carrier's wording; the newest scan's kind falls back to the status code only
 * when its wording names no milestone. A `status_code` 0 delivery with no
 * scans is never recorded as delivered: Parcel also marks deliveries the
 * member completed by hand that way.
 */
export function normalizeParcelDelivery(
  delivery: ParcelDelivery,
  context: { externalAccountKey: string; capturedAt: Date },
): NormalizedParcelDelivery {
  const carrierCode = delivery.carrier_code.trim().toLowerCase();
  const providerTrackingNumber = delivery.tracking_number.trim();
  const extra = delivery.extra_information?.trim() || null;
  const amazonOrder =
    carrierCode === "amzlus" && AMAZON_ORDER_ID.test(providerTrackingNumber);
  const amazon = amazonOrder
    ? { orderId: providerTrackingNumber, shipmentId: extra }
    : null;
  const trackingNumber = amazonOrder ? null : providerTrackingNumber;
  const description =
    delivery.description?.trim().replace(/\s+/gu, " ").slice(0, 120) || null;
  const carrierName = parcelCarrierName(carrierCode);
  const events = delivery.events ?? [];
  const statusCode = delivery.status_code;
  const base = {
    location: null,
    carrierId: null,
    carrierName,
    trackingNumber,
  } satisfies Partial<Observation>;
  const observations: Observation[] = [];
  const seen = new Set<string>();
  // Intake refuses a completed scan dated past this day; such a scan is dropped, not the delivery.
  const latestScanDay = shiftPlainDate(
    householdLocalDate(context.capturedAt),
    2,
  );
  // Parcel lists the newest scan first.
  for (const event of events) {
    const time = event.date
      ? parseParcelDate(event.date, context.capturedAt)
      : null;
    const wording = event.event.trim();
    if (!time || !wording) continue;
    const scanDay = dayOf(time);
    if (scanDay !== null && scanDay > latestScanDay) continue;
    const additional = event.additional?.trim() || null;
    const rawStatus = (
      additional ? `${wording} — ${additional}` : wording
    ).slice(0, 4000);
    const location = event.location?.trim() || null;
    const sourceEventKey =
      `${event.date!.trim()}|${wording}|${location ?? ""}`.slice(0, 500);
    if (seen.has(sourceEventKey)) continue;
    seen.add(sourceEventKey);
    const stated = parcelEventKind(rawStatus);
    // A failed attempt or exception is never delivered, whatever its newest scan says.
    const newest = observations.length === 0;
    const undelivered =
      newest &&
      (statusCode === PARCEL_STATUS.failedAttempt ||
        statusCode === PARCEL_STATUS.exception);
    const fallback = newest ? STATUS_KINDS[statusCode] : undefined;
    const kind =
      (undelivered && stated === "delivered" ? undefined : stated) ??
      (fallback === "delivered" &&
      NOT_AFFIRMED_DELIVERY.some((rule) => rule.test(rawStatus))
        ? undefined
        : fallback) ??
      "in_transit";
    observations.push({
      ...base,
      sourceEventKey,
      kind,
      time,
      timeBasis: "stated_event",
      rawStatus,
      location: location?.slice(0, 500) ?? null,
    });
    if (observations.length >= MAX_OBSERVATIONS) break;
  }
  const emptyDeliveredWarning =
    statusCode === PARCEL_STATUS.completed && observations.length === 0;
  const delivered =
    statusCode !== PARCEL_STATUS.failedAttempt &&
    statusCode !== PARCEL_STATUS.exception &&
    observations.some((observation) => observation.kind === "delivered");
  const expected = delivered
    ? null
    : expectedTime(delivery, context.capturedAt);
  if (expected)
    observations.push({
      ...base,
      sourceEventKey: `estimate:${expected.raw}`.slice(0, 500),
      kind: "delivered",
      time: expected.time,
      timeBasis: "estimate",
      rawStatus: `Expected delivery ${expected.raw}`.slice(0, 4000),
    });
  const content = JSON.stringify(delivery);
  const source: CarrierApiSource = {
    kind: "carrier_api",
    provider: "parcel",
    externalAccountKey: context.externalAccountKey,
    carrierCode,
    trackingNumber: providerTrackingNumber,
    capturedAt: context.capturedAt.toISOString(),
    content,
  };
  const stated = observations.filter(
    (observation) => observation.timeBasis === "stated_event",
  );
  const sourceShipmentKey = amazon
    ? parcelAmazonPackageKey(amazon.orderId, amazon.shipmentId ?? "order")
    : `parcel:${carrierCode}:${providerTrackingNumber}`;
  const packet: Packet | null = observations.length
    ? {
        shipmentId: null,
        sourceShipmentKey: sourceShipmentKey.slice(0, 500),
        distinctPackageEvidence: amazon
          ? `Parcel tracks Amazon order ${amazon.orderId}${amazon.shipmentId ? ` shipment ${amazon.shipmentId}` : ""} as one delivery.`
          : null,
        carrierId: null,
        carrierName,
        trackingNumber,
        extraTrackingNumbers: [],
        purpose: "incoming",
        observations,
      }
    : null;
  return {
    carrierCode,
    providerTrackingNumber,
    trackingNumber,
    description,
    amazon,
    statusCode,
    delivered,
    outForDelivery:
      !delivered &&
      (statusCode === PARCEL_STATUS.outForDelivery ||
        stated[0]?.kind === "out_for_delivery"),
    emptyDeliveredWarning,
    expectedDay: expected ? dayOf(expected.time) : null,
    lastEventDay: stated[0] ? dayOf(stated[0].time) : null,
    source,
    packet,
  };
}

/**
 * Each valid delivery in a Parcel response; malformed entries are counted, not
 * thrown. Null unless the payload is Parcel's success envelope
 * (`{ success: true, deliveries: [...] }`): `{}`, HTML or a missing list is a
 * protocol error, never an empty account.
 */
export function readParcelDeliveries(payload: unknown): {
  deliveries: ParcelDelivery[];
  malformed: number;
} | null {
  const list = z
    .object({ success: z.literal(true), deliveries: z.array(z.unknown()) })
    .safeParse(payload).data?.deliveries;
  if (!list) return null;
  const deliveries: ParcelDelivery[] = [];
  let malformed = 0;
  for (const entry of list) {
    const parsed = parcelDelivery.safeParse(entry);
    if (parsed.success) deliveries.push(parsed.data);
    else malformed++;
  }
  return { deliveries, malformed };
}
