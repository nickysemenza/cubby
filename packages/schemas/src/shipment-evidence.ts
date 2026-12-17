import { z } from "zod";
import { shortcodeSchema } from "./identifier-fields";
import { plainDate } from "./base-entity";
import { shipmentPurpose } from "./shipment-fields";

const text = z.string().trim().min(1);
export const shipmentEventKind = z.enum([
  "label_created",
  "vendor_shipped",
  "carrier_possession",
  "in_transit",
  "out_for_delivery",
  "delivery_attempt",
  // A seller or carrier notice that the parcel is late; pair it with an
  // `estimate` observation carrying the revised ETA when one is printed.
  "delayed",
  "delivered",
  "exception",
  "returned",
  "cancelled",
  "unknown",
]);

// Local timestamps remain evidence; they are never silently interpreted in the server timezone.
const shipmentEventTime = z.union([
  z
    .strictObject({
      kind: z.literal("instant"),
      value: z.iso.datetime({ offset: true }),
    })
    .describe(
      "An exact moment with its UTC offset, e.g. 2026-03-04T15:20:00-08:00 or 2026-03-04T23:20:00Z.",
    ),
  z
    .strictObject({
      kind: z.literal("date"),
      value: plainDate.refine(
        (value) => z.iso.date().safeParse(value).success,
        "Expected a real calendar day.",
      ),
    })
    .describe("A calendar day as YYYY-MM-DD."),
  z
    .strictObject({
      kind: z.literal("local"),
      value: text.max(100),
      timezone: text.max(100).nullable(),
    })
    .describe(
      "A printed wall-clock time without an offset as YYYY-MM-DDTHH:mm[:ss], with its IANA timezone (America/Los_Angeles) or null when the source names none.",
    ),
  z
    .strictObject({ kind: z.literal("unknown") })
    .describe("Historical captures only; new observations refuse it."),
]);
// Historical captures remain readable; new observations and reviewed edits require a date.
export const datedShipmentEventTime = shipmentEventTime.refine(
  (time) =>
    time.kind !== "unknown" &&
    (time.kind !== "local" ||
      z.iso.datetime({ local: true }).safeParse(time.value).success),
  "Every shipment event needs a calendar date. Use the source notification date when no separate event date is stated.",
);
export const shipmentTimeBasis = z.enum([
  "stated_event",
  "notification_received",
  "estimate",
]);
export const shipmentEstimateBounds = z
  .strictObject({
    from: z.iso.date().nullable(),
    until: z.iso.date().nullable(),
  })
  .refine(
    ({ from, until }) =>
      from === null ? until !== null : until === null || from <= until,
    "Supply at least one estimate bound in chronological order.",
  );
export type ShipmentEstimateBounds = z.infer<typeof shipmentEstimateBounds>;

export const shipmentObservationInput = z.strictObject({
  sourceEventKey: text.max(500).nullable(),
  kind: shipmentEventKind,
  time: shipmentEventTime.describe(
    "Every new observation requires a date. Use its stated event time, otherwise the source notification date at date-only precision; estimates remain estimates.",
  ),
  // Absence is historical uncertainty; parsing retained evidence must not add fields or change hashes.
  timeBasis: shipmentTimeBasis.optional(),
  estimateBounds: shipmentEstimateBounds
    .nullable()
    .optional()
    .describe(
      "Printed estimate dates. Use null for an unstated bound, and equal dates for a single stated arrival day.",
    ),
  rawStatus: text.max(4000),
  location: text.max(500).nullable(),
  carrierId: shortcodeSchema("vendor").nullable(),
  carrierName: text.max(300).nullable(),
  trackingNumber: text.max(300).nullable(),
});
export type ShipmentObservationInput = z.infer<typeof shipmentObservationInput>;
export const consistentShipmentEstimateBounds = (
  event: ShipmentObservationInput,
): boolean =>
  !event.estimateBounds ||
  (event.timeBasis === "estimate" &&
    event.kind === "delivered" &&
    event.time.kind === "date" &&
    event.time.value ===
      (event.estimateBounds.until ?? event.estimateBounds.from));

const newShipmentObservationInput = shipmentObservationInput
  .extend({
    timeBasis: shipmentTimeBasis.describe(
      "stated_event for a completed event's stated date; notification_received when using the notification's date instead; estimate for forecast wording, which never proves completed delivery.",
    ),
  })
  .refine(
    (observation) =>
      observation.timeBasis !== "estimate" || observation.kind === "delivered",
    "Estimate observations forecast delivery and must use kind 'delivered'.",
  )
  .refine(consistentShipmentEstimateBounds, {
    path: ["estimateBounds"],
    message:
      "Estimate bounds require a delivery estimate dated at the last supplied bound.",
  });

// Optional on historical extractions: never default or rewrite fingerprinted JSON.
const shipmentCarrierClaim = z
  .strictObject({
    trackingNumber: text.max(300),
    carrierName: text.max(300),
    role: z.enum(["carrier", "intermediary"]),
    service: text.max(300).nullable(),
    // Extraction embeds this schema: plain unions emit supported anyOf, while
    // literal kinds retain the same validation and TypeScript narrowing.
    evidence: z.union([
      z.strictObject({ kind: z.literal("statement"), quote: text.max(1500) }),
      z.strictObject({ kind: z.literal("label"), quote: text.max(1500) }),
      z.strictObject({ kind: z.literal("link"), href: z.url().max(2000) }),
      z.strictObject({ kind: z.literal("inference") }),
    ]),
  })
  .meta({ id: "ShipmentCarrierClaim" });
export type ShipmentCarrierClaim = z.infer<typeof shipmentCarrierClaim>;

/**
 * Compact carrier-evidence digest extracted once from a retained email's body
 * (`bodyText` + `compact_email_html(bodyHtml)`), kept inline on
 * `ShipmentSourceCapture` while raw `RetainedMailContent` lives in R2.
 */
export const extractedCaptureEvidenceSchema = z.object({
  texts: z.array(z.string()),
  links: z.array(z.object({ href: z.string(), text: z.string() })),
});
export type ExtractedCaptureEvidence = z.infer<
  typeof extractedCaptureEvidenceSchema
>;

const shipmentEvidenceFields = z.strictObject({
  carrierClaims: z
    .array(shipmentCarrierClaim)
    .max(30)
    .optional()
    .describe(
      "Package-specific carrier or intermediary claims. Copy an exact retained source statement/label containing the reference and literal carrier name. A constructed URL or format guess is inference, never proof. Preserve service wording; do not call merchants or brokers carriers.",
    ),
  shipmentId: shortcodeSchema("shipment").nullable(),
  sourceShipmentKey: text
    .max(500)
    .nullable()
    .describe(
      "Stable package identifier within this source; not a global Shipment identity. Repeated lifecycle Emails may identify the same package.",
    ),
  distinctPackageEvidence: text
    .max(2000)
    .nullable()
    .describe(
      "Retained evidence identifying a trackingless package, which also needs a stable sourceShipmentKey. This text never bypasses tracking identity matching. Separate packages sharing a tracking reference require member review.",
    ),
  carrierId: shortcodeSchema("vendor").nullable(),
  carrierName: text.max(300).nullable(),
  trackingNumber: text.max(300).nullable(),
  extraTrackingNumbers: z
    .array(
      z.strictObject({
        carrierId: shortcodeSchema("vendor").nullable(),
        carrierName: text.max(300).nullable(),
        trackingNumber: text.max(300),
      }),
    )
    .max(20),
  purpose: shipmentPurpose.describe(
    "Incoming or outgoing relative to the household. Received carrier SMS implies incoming. Sales and purchased postage labels are outgoing. For a label use label_created and copy the printed carrier and tracking number into both the package and its observation. Replacement and return details remain in the evidence.",
  ),
  observations: z.array(newShipmentObservationInput).min(1).max(500),
});
const hasPackageIdentity = (
  value: Pick<
    z.infer<typeof shipmentEvidenceFields>,
    | "shipmentId"
    | "trackingNumber"
    | "sourceShipmentKey"
    | "distinctPackageEvidence"
  >,
) =>
  Boolean(
    value.shipmentId ||
    value.trackingNumber ||
    (value.sourceShipmentKey && value.distinctPackageEvidence),
  );
const packageIdentityIssue = {
  message:
    "A new trackingless Shipment needs a stable source shipment key and distinct-package evidence.",
};
export const shipmentEvidence = shipmentEvidenceFields.refine(
  hasPackageIdentity,
  packageIdentityIssue,
);
export type ShipmentEvidence = z.infer<typeof shipmentEvidence>;

// Retained extraction text is immutable evidence, not authority to set a live direction.
// Keeping its literal wording preserves accepted-source and preparation fingerprints.
export const retainedShipmentEvidence = shipmentEvidenceFields
  .extend({
    purpose: z.string().min(1),
    observations: z.array(shipmentObservationInput).min(1).max(500),
  })
  .refine(hasPackageIdentity, packageIdentityIssue);
export type RetainedShipmentEvidence = z.infer<typeof retainedShipmentEvidence>;

const smsExportSource = z.strictObject({
  kind: z.literal("sms_export"),
  externalKey: text.max(500),
  fileName: text.max(300),
  sender: text.max(300),
  sentAt: shipmentEventTime,
  capturedAt: z.iso.datetime({ offset: true }),
  content: z
    .string()
    .min(1)
    .max(200000)
    .refine(
      (value) => value.trim().length > 0,
      "Exported message content must not be blank.",
    ),
});

/**
 * One carrier text forwarded live from a member's phone through message
 * intake. `externalKey` is the intake receipt's idempotency key; historical
 * `sms_export` captures keep their own kind and checksums.
 */
const smsMessageSource = z.strictObject({
  kind: z.literal("sms_message"),
  externalKey: text.max(500),
  sender: text.max(300),
  sentAt: shipmentEventTime,
  capturedAt: z.iso.datetime({ offset: true }),
  content: z
    .string()
    .min(1)
    .max(200000)
    .refine(
      (value) => value.trim().length > 0,
      "Message content must not be blank.",
    ),
});

const shopShipmentSource = z.strictObject({
  kind: z.literal("shop_order"),
  shopOrderId: shortcodeSchema("shopOrder"),
  capturedAt: z.iso.datetime({ offset: true }),
  trackingNumber: text.max(300),
  carrierName: text.max(300).nullable(),
  content: text.max(200000),
});

/**
 * One tracking-API delivery as the provider returned it. The provider's
 * account (`${provider}:${ledgerPartyId}`) and the carrier's reference name the
 * capture, so each poll of an unchanged delivery repeats the same evidence.
 */
const carrierApiSource = z.strictObject({
  kind: z.literal("carrier_api"),
  provider: z.enum(["parcel"]),
  externalAccountKey: text.max(200),
  carrierCode: text.max(50),
  trackingNumber: text.max(300),
  capturedAt: z.iso.datetime({ offset: true }),
  content: text.max(200000),
});

const shipmentEvidenceSource = z.union([
  z.strictObject({
    kind: z.literal("email"),
    emailId: shortcodeSchema("email"),
    checksum: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.strictObject({
    kind: z.literal("tracking_page"),
    url: z
      .url()
      .refine((value) => /^https?:/.test(value), "Use an HTTP(S) source URL."),
    externalKey: text.max(500),
    capturedAt: z.iso.datetime({ offset: true }),
    content: z
      .string()
      .min(1)
      .max(200000)
      .refine(
        (value) => value.trim().length > 0,
        "Capture content must not be blank.",
      ),
  }),
  smsExportSource,
  smsMessageSource,
  shopShipmentSource,
  carrierApiSource,
]);
export const recordShipmentEvidenceInput = z
  .strictObject({
    source: shipmentEvidenceSource,
    purchaseId: shortcodeSchema("purchase").nullable(),
    shipments: z.array(shipmentEvidence).min(1).max(50),
  })
  .superRefine((input, ctx) => {
    if (
      input.source.kind === "sms_export" ||
      input.source.kind === "sms_message"
    ) {
      const sentAt = input.source.sentAt;
      if (
        !datedShipmentEventTime.safeParse(sentAt).success ||
        (sentAt.kind === "local" && sentAt.timezone !== "America/Los_Angeles")
      )
        ctx.addIssue({
          code: "custom",
          path: ["source", "sentAt"],
          message:
            "SMS message timestamps require a date and America/Los_Angeles for local clocks.",
        });
    }
    for (const [i, packet] of input.shipments.entries()) {
      for (const [j, observation] of packet.observations.entries()) {
        const result = datedShipmentEventTime.safeParse(observation.time);
        if (!result.success)
          ctx.addIssue({
            code: "custom",
            path: ["shipments", i, "observations", j, "time"],
            message: result.error.issues[0]?.message ?? "Event date required.",
          });
        if (
          observation.timeBasis === "notification_received" &&
          observation.time.kind !== "date"
        )
          ctx.addIssue({
            code: "custom",
            path: ["shipments", i, "observations", j, "time"],
            message:
              "Notification fallback uses its calendar date at date-only precision.",
          });
        if (
          (input.source.kind === "sms_export" ||
            input.source.kind === "sms_message") &&
          observation.time.kind === "local" &&
          observation.time.timezone !== "America/Los_Angeles"
        )
          ctx.addIssue({
            code: "custom",
            path: ["shipments", i, "observations", j, "time"],
            message:
              "Local SMS event clocks use America/Los_Angeles; use an instant for an explicitly stated offset.",
          });
      }
    }
  });
export type ShipmentEvidenceSource = z.infer<typeof shipmentEvidenceSource>;
export type RecordShipmentEvidenceInput = z.infer<
  typeof recordShipmentEvidenceInput
>;
export const recordShipmentEvidenceOut = z.object({
  shipmentIds: z.array(shortcodeSchema("shipment")),
  insertedObservations: z.number().int().nonnegative(),
  repeatedObservations: z.number().int().nonnegative(),
  unresolvedPackages: z
    .array(
      z.object({
        sourceShipmentKey: z.string().nullable(),
        reason: z.string(),
      }),
    )
    .optional(),
});
export const associateShipmentInput = z.strictObject({
  undoShopItems: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Direct members can request fields entryKey and changes from activity_read.list for this shipment. Use the entryKey with changes.shopParcelItems to undo that batch. Supply the unchanged purchaseId and omit parcelItem.",
    ),
  shipmentId: shortcodeSchema("shipment"),
  purchaseId: shortcodeSchema("purchase").nullable(),
  parcelItem: z
    .strictObject({
      expenseId: shortcodeSchema("expense"),
      productId: shortcodeSchema("product"),
      quantity: z
        .number()
        .int()
        .positive()
        .max(2147483647)
        .optional()
        .describe(
          "Exact whole-line unit count, including on removal. Defaults to one.",
        ),
      action: z.enum(["attach", "remove"]).optional(),
    })
    .optional(),
});
export const mergeShipmentInput = z.strictObject({
  sourceId: shortcodeSchema("shipment"),
  targetId: shortcodeSchema("shipment"),
});
export const reassignShipmentEvidenceInput = z.strictObject({
  sourcePackageId: z.uuid(),
  targetShipmentId: shortcodeSchema("shipment"),
});
export const editShipmentObservationInput = z.strictObject({
  shipmentId: shortcodeSchema("shipment"),
  observationId: z.uuid(),
  patch: shipmentObservationInput
    .extend({ time: datedShipmentEventTime })
    .omit({ sourceEventKey: true })
    .partial()
    .refine(
      (patch) => Object.values(patch).some((value) => value !== undefined),
      "Supply a changed field.",
    ),
});
export const shipmentReferenceOut = z.object({
  shipmentId: shortcodeSchema("shipment"),
});
export const shipmentTimelineInput = z.strictObject({
  shipmentId: shortcodeSchema("shipment"),
});
const shipmentTimelineSource = z.union([
  shipmentEvidenceSource.options[0],
  shipmentEvidenceSource.options[1].omit({ content: true }),
  shopShipmentSource.omit({ content: true }),
  smsExportSource.omit({ content: true }),
  smsMessageSource.omit({ content: true }),
  carrierApiSource.omit({ content: true }),
]);
const shipmentTimelineObservation = shipmentObservationInput.extend({
  evidenceRef: z.string().regex(/^[a-f0-9]{64}$/u),
  observationId: z.string().uuid(),
  sourceCaptureId: z.string().uuid(),
  sourcePackageId: z.string().uuid(),
  captureIds: z.array(z.uuid()),
  source: shipmentTimelineSource,
  /** Source identity for every retained capture membership, including refreshed Emails. */
  captureSources: z
    .array(z.object({ captureId: z.uuid(), source: shipmentTimelineSource }))
    .optional(),
  firstSeenAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  superseded: z.boolean(),
  /** Missing only in older saved readbacks; live timelines expose revision lineage. */
  supersededByObservationId: z.uuid().nullable().optional(),
  memberReviewed: z.boolean(),
});
export const shipmentTimelineOut = z.object({
  shipmentId: shortcodeSchema("shipment"),
  observations: z.array(shipmentTimelineObservation),
  timeline: z.array(
    z.object({
      event: shipmentObservationInput,
      observationIds: z.array(z.string().uuid()),
    }),
  ),
  milestones: z.object({
    carrierPossessionAt: z.iso.datetime().nullable(),
    deliveredAt: z.iso.datetime().nullable(),
    fulfillmentHours: z.number().nonnegative().nullable(),
    transitHours: z.number().nonnegative().nullable(),
    totalWaitHours: z.number().nonnegative().nullable(),
    conflicts: z.array(z.string()),
  }),
});

/**
 * Public tracking portals Cubby may fetch without signing in. Carrier sites
 * (UPS, FedEx, USPS) are bot-hostile and never fetched; carrier scans arrive
 * through a tracking API (`carrier_api` evidence) instead.
 */
export const shipmentTrackingPortalKind = z.enum([
  "shopify_order_status",
  "narvar",
  "malomo",
  "wonderment",
  "aftership",
  "route",
  "cirro",
  "swiship",
  "ontrac",
  "uniuni",
]);
export type ShipmentTrackingPortalKind = z.infer<
  typeof shipmentTrackingPortalKind
>;
/** `active` links are re-polled on a decaying cadence until a terminal state. */
export const shipmentTrackingLinkStatus = z.enum([
  "active",
  "delivered",
  "failed",
  "expired",
]);
export type ShipmentTrackingLinkStatus = z.infer<
  typeof shipmentTrackingLinkStatus
>;
/** What the latest fetch of a tracking link found. */
export const shipmentTrackingLinkOutcome = z.enum([
  "observed",
  "no_change",
  "no_match",
  "unavailable",
  "not_found",
  "auth_wall",
  "error",
]);
export type ShipmentTrackingLinkOutcome = z.infer<
  typeof shipmentTrackingLinkOutcome
>;
export const fetchShipmentTrackingLinksInput = z
  .strictObject({
    emailId: shortcodeSchema("email")
      .optional()
      .describe(
        "Unwrap this retained Email's tracking links and register allowlisted public tracking pages.",
      ),
    shipmentId: shortcodeSchema("shipment")
      .optional()
      .describe("Fetch the registered tracking links of this Shipment."),
    poll: z
      .boolean()
      .default(true)
      .describe(
        "Fetch each registered link now, ignoring its schedule (terminal links stay closed). False only unwraps and registers.",
      ),
  })
  .refine((input) => Boolean(input.emailId) !== Boolean(input.shipmentId), {
    message: "Name exactly one of emailId or shipmentId.",
  });
export type FetchShipmentTrackingLinksInput = z.input<
  typeof fetchShipmentTrackingLinksInput
>;
const shipmentTrackingLinkOut = z.object({
  /** The public URL with secret-looking query parameters redacted. */
  url: z.string(),
  portalKind: shipmentTrackingPortalKind,
  status: shipmentTrackingLinkStatus,
  emailId: shortcodeSchema("email").nullable(),
  shipmentId: shortcodeSchema("shipment").nullable(),
  purchaseId: shortcodeSchema("purchase").nullable(),
  attemptCount: z.number().int().nonnegative(),
  nextCheckAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  lastCheckedAt: z.iso.datetime().nullable(),
  lastOutcome: shipmentTrackingLinkOutcome.nullable(),
  lastError: z.string().nullable(),
  lastDurationMs: z.number().int().nonnegative().nullable(),
});
export const fetchShipmentTrackingLinksOut = z.object({
  /** Email links followed through a click wrapper during this call. */
  unwrapped: z.array(
    z.object({
      /** The wrapped href, redacted. */
      href: z.string(),
      outcome: z.enum(["resolved", "refused", "failed"]),
      finalUrl: z.string().nullable(),
      portalKind: shipmentTrackingPortalKind.nullable(),
      trackingNumbers: z.array(z.string()),
      detail: z.string().nullable(),
    }),
  ),
  links: z.array(shipmentTrackingLinkOut),
  polled: z.array(
    z.object({
      /** The polled page's redacted URL, as `links[].url` prints it. */
      url: z.string(),
      outcome: shipmentTrackingLinkOutcome,
      shipmentIds: z.array(shortcodeSchema("shipment")),
      insertedObservations: z.number().int().nonnegative(),
      durationMs: z.number().int().nonnegative(),
      detail: z.string().nullable(),
    }),
  ),
});
export type FetchShipmentTrackingLinksOut = z.infer<
  typeof fetchShipmentTrackingLinksOut
>;

/**
 * One model reading of a public tracking page whose layout Cubby does not
 * parse. Every value is copied from the page; the host verifies the copies.
 */
export const trackingPageExtraction = z.strictObject({
  parcels: z
    .array(
      z.strictObject({
        trackingNumber: z
          .string()
          .nullable()
          .describe("The tracking number exactly as printed, or null."),
        carrierName: z
          .string()
          .nullable()
          .describe("The named carrier exactly as printed, or null."),
        status: shipmentEventKind.describe(
          "The parcel's current status. Forecast wording ('arriving', 'expected') is never delivered.",
        ),
        statusText: z
          .string()
          .describe("The printed status line, copied verbatim."),
        eventDate: z
          .string()
          .nullable()
          .describe(
            "The printed date of the current status as YYYY-MM-DD, only when the page prints its day; otherwise null.",
          ),
        expectedFrom: z
          .string()
          .nullable()
          .describe(
            "The printed earliest delivery day as YYYY-MM-DD. For a single stated arrival day use the same date for both bounds. Null when the text only states a deadline.",
          ),
        expectedUntil: z
          .string()
          .nullable()
          .describe(
            "The printed latest delivery day or deadline as YYYY-MM-DD. Null when the text only states an earliest day.",
          ),
      }),
    )
    .max(10)
    .describe(
      "Parcels the page tracks. Empty when the page shows no tracking status, asks the reader to sign in, or reports the order missing.",
    ),
});
export type TrackingPageExtraction = z.infer<typeof trackingPageExtraction>;
