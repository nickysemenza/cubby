import { z } from "zod";
import { shortcodeSchema } from "./identifier-fields";
import { plainDate } from "./base-entity";
import { shipmentPurpose } from "./shipment-fields";

const text = z.string().trim().min(1);
/** @public Names a generated native model. */
export const shipmentEventKind = z.enum([
  "label_created",
  "vendor_shipped",
  "carrier_possession",
  "in_transit",
  "out_for_delivery",
  "delivery_attempt",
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
/** @public Names a generated native model. */
export const shipmentTimeBasis = z.enum([
  "stated_event",
  "notification_received",
  "estimate",
]);
export const shipmentObservationInput = z.strictObject({
  sourceEventKey: text.max(500).nullable(),
  kind: shipmentEventKind,
  time: shipmentEventTime.describe(
    "Every new observation requires a date. Use its stated event time, otherwise the source notification date at date-only precision; estimates remain estimates.",
  ),
  // Absence is historical uncertainty; parsing retained evidence must not add fields or change hashes.
  timeBasis: shipmentTimeBasis.optional(),
  rawStatus: text.max(4000),
  location: text.max(500).nullable(),
  carrierId: shortcodeSchema("vendor").nullable(),
  carrierName: text.max(300).nullable(),
  trackingNumber: text.max(300).nullable(),
});
export type ShipmentObservationInput = z.infer<typeof shipmentObservationInput>;
const newShipmentObservationInput = shipmentObservationInput.extend({
  timeBasis: shipmentTimeBasis.describe(
    "stated_event for a completed event's stated date; notification_received when using the notification's date instead; estimate for forecast wording, which never proves completed delivery.",
  ),
});

// Optional on historical extractions: never default or rewrite fingerprinted JSON.
/** @public Names a generated native model. */
export const shipmentCarrierClaim = z.strictObject({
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
});
export type ShipmentCarrierClaim = z.infer<typeof shipmentCarrierClaim>;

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
    "Incoming or outgoing relative to the household. Received carrier SMS implies incoming; eBay sales and purchased postage labels are outgoing. Replacement and return details remain in the evidence.",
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

const shopShipmentSource = z.strictObject({
  kind: z.literal("shop_order"),
  shopOrderId: shortcodeSchema("shopOrder"),
  capturedAt: z.iso.datetime({ offset: true }),
  trackingNumber: text.max(300),
  carrierName: text.max(300).nullable(),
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
  shopShipmentSource,
]);
export const recordShipmentEvidenceInput = z
  .strictObject({
    source: shipmentEvidenceSource,
    purchaseId: shortcodeSchema("purchase").nullable(),
    shipments: z.array(shipmentEvidence).min(1).max(50),
  })
  .superRefine((input, ctx) => {
    if (input.source.kind === "sms_export") {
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
          input.source.kind === "sms_export" &&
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
  shipmentId: shortcodeSchema("shipment"),
  purchaseId: shortcodeSchema("purchase").nullable(),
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
]);
const shipmentTimelineObservation = shipmentObservationInput.extend({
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
