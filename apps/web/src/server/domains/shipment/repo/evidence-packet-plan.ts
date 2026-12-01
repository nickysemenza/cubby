import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ShipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { SHIPMENT_IDENTITY_PERIOD_DAYS } from "@cubby/schemas/shipment-fields";
import { z } from "zod";

import type { shipment, shipmentSourcePackage } from "~/server/db/schema";
import {
  normalizeTrackingNumber,
  trackingIdentityNumber,
} from "~/server/domains/shipment/repo/carrier-recognition";
import { constraintViolation } from "~/server/errors/app-error";

export const identityCandidateSchema = z.object({
  id: z.uuid(),
  shortcode: z.string(),
  purchase_id: z.uuid().nullable(),
  first_day: z.string().nullable(),
  last_day: z.string().nullable(),
  carrier_conflict: z.boolean(),
});
export const identityWindowSchema = z.object({
  first: z.string().nullable(),
  last: z.string().nullable(),
});
export const withinIdentityPeriod = (days: readonly (string | null)[]) => {
  const dates = days
    .filter((day) => day !== null)
    .map((day) => Date.parse(day));
  return (
    dates.length > 0 &&
    Math.max(...dates) - Math.min(...dates) <=
      SHIPMENT_IDENTITY_PERIOD_DAYS * 86400000
  );
};

/** The live Shipment another retained source links to the same parcel. Each candidate
 * must fit this packet before it counts: a parcel id reused in a separate period is no
 * rival. None fits: a separate Shipment. Several fit, or any fitting Shipment lists the
 * same items under another parcel number: "ambiguous", never a guess.
 */
export function planPacketAdmission(input: {
  row: typeof shipment.$inferSelect | undefined;
  identity: {
    window: z.infer<typeof identityWindowSchema>;
    candidates: z.infer<typeof identityCandidateSchema>[];
  };
  references: readonly { number: string; carrier: string | null }[];
  packet: Pick<ShipmentEvidence, "distinctPackageEvidence">;
  purchaseId: (typeof shipment.$inferSelect)["purchaseId"];
  existingDates: z.infer<typeof identityWindowSchema> | null;
  carrierIssue: string | null;
  retainedPackageAmbiguous: boolean;
  correctingCarrier: boolean;
  projectedCollision: boolean;
}) {
  const {
    row,
    identity,
    references,
    packet,
    purchaseId,
    existingDates,
    carrierIssue,
    retainedPackageAmbiguous,
    correctingCarrier,
    projectedCollision,
  } = input;
  const possible = identity.candidates.filter(
    (candidate) =>
      candidate.id !== row?.id && (!row || !candidate.carrier_conflict),
  );
  const candidate = !row && possible.length === 1 ? possible[0] : undefined;
  let ambiguity: string | null =
    carrierIssue ??
    (retainedPackageAmbiguous
      ? "Retained sources cannot prove which nearby Shipment is this linked parcel; review them before associating it."
      : null);
  if (
    !row &&
    possible.length > 0 &&
    references.length &&
    packet.distinctPackageEvidence
  )
    ambiguity =
      "A separate-package claim under a tracking reference requires member review; the source is retained without creating another Shipment.";
  else if (
    references.length &&
    (!identity.window.first ||
      !withinIdentityPeriod([identity.window.first, identity.window.last]))
  )
    ambiguity =
      "Tracking identity needs non-estimated source-event dates within one 60-day period.";
  else if (
    references.length &&
    existingDates &&
    (!existingDates.first ||
      !withinIdentityPeriod([
        identity.window.first,
        identity.window.last,
        existingDates.first,
        existingDates.last,
      ]))
  )
    ambiguity =
      "The proposed evidence spans separate shipping periods; review its source-package association.";
  else if (possible.length > (row ? 0 : 1))
    ambiguity =
      "Multiple nearby Shipments share this tracking reference; review and merge the retained evidence.";
  else if (
    candidate &&
    (candidate.carrier_conflict ||
      !candidate.first_day ||
      !withinIdentityPeriod([
        identity.window.first,
        identity.window.last,
        candidate.first_day,
        candidate.last_day,
      ]) ||
      (purchaseId &&
        candidate.purchase_id &&
        candidate.purchase_id !== purchaseId))
  )
    ambiguity =
      "Nearby tracking evidence has conflicting carrier, Purchase, or shipping-period identity; review it before association.";
  if (correctingCarrier && (possible.length || projectedCollision))
    ambiguity =
      "Carrier correction collides with another Shipment identity; review without automatic merging.";
  return { candidate, ambiguity };
}

export function sourcePackageSpelling(key: string) {
  return key.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, "") || key;
}

type SourcePackage = typeof shipmentSourcePackage.$inferSelect;
export function planSourceBinding(
  sourcePackages: readonly SourcePackage[],
  packageKey: string,
) {
  const respelled = sourcePackages.filter(
    (known) =>
      sourcePackageSpelling(known.packageKey) ===
      sourcePackageSpelling(packageKey),
  );
  const binding =
    sourcePackages.find((known) => known.packageKey === packageKey) ??
    (respelled.length === 1 ? respelled[0] : undefined);
  return { binding, ambiguous: !binding && respelled.length > 1 };
}
export function planAliasBinding(
  bindings: readonly { binding: SourcePackage }[],
) {
  const unique = [
    ...new Map(bindings.map(({ binding }) => [binding.id, binding])).values(),
  ];
  return {
    binding: unique.length === 1 ? unique[0] : undefined,
    ambiguous: unique.length > 1,
  };
}

export function planCarrierCorrection(input: {
  row: typeof shipment.$inferSelect | undefined;
  carrierId: (typeof shipment.$inferSelect)["carrierId"];
  number: string | null;
  sourceBindingAmbiguous: boolean;
  explicitConflict: boolean;
  historyTruncated: boolean;
  historyConflict: boolean;
  supported: boolean;
  candidates: z.infer<typeof identityCandidateSchema>[];
}) {
  const { row, number } = input;
  let carrierIssue: string | null = input.sourceBindingAmbiguous
    ? "The source has multiple package bindings for this reference; review the original source key before alias re-extraction."
    : input.explicitConflict
      ? "Explicit package-specific carrier claims conflict; retain them for handoff review."
      : null;
  if (input.historyTruncated)
    carrierIssue =
      "Carrier evidence exceeds the bounded history scan; review before correction.";
  else if (input.historyConflict)
    carrierIssue =
      "Conflicting explicit carrier evidence may describe a handoff; review before association or correction.";
  let correctingCarrier = false;
  if (
    row &&
    input.carrierId &&
    row.carrierId &&
    row.carrierId !== input.carrierId &&
    (!row.trackingNumber ||
      trackingIdentityNumber(row.trackingNumber) ===
        trackingIdentityNumber(number ?? ""))
  ) {
    if (input.supported) correctingCarrier = !carrierIssue;
    else
      carrierIssue ??=
        "Carrier claims disagree; inspect the retained source before replacing the stored carrier.";
  }
  if (
    row &&
    input.candidates.some(
      (candidate) => candidate.id === row.id && candidate.carrier_conflict,
    ) &&
    !correctingCarrier
  )
    carrierIssue ??=
      "Nearby tracking evidence has conflicting carrier identity; review before association.";
  return { carrierIssue, correctingCarrier };
}

export function validateNotificationDates(input: {
  sourceKind: string;
  notificationDate: string | null;
  shipments: readonly {
    observations: readonly import("@cubby/schemas/shipment-evidence").ShipmentObservationInput[];
  }[];
}) {
  for (const packet of input.shipments)
    for (const observation of packet.observations)
      if (
        observation.timeBasis === "notification_received" &&
        (input.sourceKind === "tracking_page" ||
          input.notificationDate === null ||
          observation.time.kind !== "date" ||
          observation.time.value !== input.notificationDate)
      )
        constraintViolation(
          "Notification fallback must use the source notification's Los Angeles calendar date.",
        );
}

export function planCarrierProjection(input: {
  row: typeof shipment.$inferSelect;
  carrier: {
    id: (typeof shipment.$inferSelect)["carrierId"];
    code: (typeof shipment.$inferSelect)["extraTrackingNumbers"][number]["carrierId"];
  };
  number: string | null;
  carrierName: string | null;
  extraTrackingNumbers: (typeof shipment.$inferSelect)["extraTrackingNumbers"];
  correctingCarrier: boolean;
  previousCarrier: { shortcode: string } | undefined;
}) {
  const {
    row,
    carrier,
    number,
    extraTrackingNumbers,
    correctingCarrier,
    previousCarrier,
  } = input;
  const refs = [
    ...row.extraTrackingNumbers.filter(
      (ref) =>
        !correctingCarrier ||
        !(
          ref.carrierId === previousCarrier?.shortcode &&
          trackingIdentityNumber(ref.trackingNumber) ===
            trackingIdentityNumber(number ?? "")
        ),
    ),
    ...extraTrackingNumbers,
  ];
  const adoptedCarrier = correctingCarrier
    ? carrier.id
    : !row.trackingNumber
      ? (carrier.id ?? row.carrierId)
      : (row.carrierId ??
        (trackingIdentityNumber(row.trackingNumber) ===
        trackingIdentityNumber(number ?? "")
          ? carrier.id
          : null));
  if (
    number &&
    row.trackingNumber &&
    (trackingIdentityNumber(row.trackingNumber) !==
      trackingIdentityNumber(number) ||
      (adoptedCarrier && carrier.id && adoptedCarrier !== carrier.id))
  )
    refs.push({
      carrierId: carrier.code,
      carrierName: input.carrierName,
      trackingNumber: number,
    });
  return {
    trackingNumber: row.trackingNumber ?? number,
    carrierId: adoptedCarrier,
    extraTrackingNumbers: refs,
  };
}

type CarrierSuggestion = Awaited<
  ReturnType<
    typeof import("~/server/domains/shipment/repo/carrier-evidence").assessCarrierPacket
  >
>;
type Packet =
  import("./evidence-input").ShipmentWriterInput["shipments"][number];

export function planPrimaryCarrier(
  packet: Packet,
  suggestion: CarrierSuggestion,
) {
  if (suggestion.primary.carrier)
    return {
      kind: "resolve" as const,
      code: suggestion.primary.carrier.code,
      name: null,
    };
  const intermediary = packet.carrierClaims?.some(
    (claim) =>
      claim.role === "intermediary" &&
      normalizeTrackingNumber(claim.trackingNumber) ===
        normalizeTrackingNumber(packet.trackingNumber ?? ""),
  );
  return intermediary
    ? { kind: "empty" as const }
    : {
        kind: "resolve" as const,
        code: packet.carrierId,
        name: packet.carrierName,
      };
}

export function planExtraCarrier(input: {
  extra: Packet["extraTrackingNumbers"][number];
  packet: Packet;
  suggestion: CarrierSuggestion;
  row: typeof shipment.$inferSelect | undefined;
  bound: boolean;
  boundCarrier: { code: string; name: string } | undefined;
}) {
  const { extra, packet, suggestion, row, bound, boundCarrier } = input;
  const number = normalizeTrackingNumber(extra.trackingNumber);
  const supported = suggestion.forReference(number).carrier;
  const retained =
    bound && row
      ? [
          ...(row.trackingNumber &&
          trackingIdentityNumber(row.trackingNumber) ===
            trackingIdentityNumber(number ?? "") &&
          boundCarrier
            ? [
                {
                  carrierId: parseShortcodeFor("vendor", boundCarrier.code),
                  carrierName: boundCarrier.name,
                },
              ]
            : []),
          ...row.extraTrackingNumbers.filter(
            (ref) =>
              trackingIdentityNumber(ref.trackingNumber) ===
                trackingIdentityNumber(number ?? "") && ref.carrierId,
          ),
        ]
      : [];
  const known = [...new Set(retained.map((ref) => ref.carrierId))];
  const intermediary = packet.carrierClaims?.some(
    (claim) =>
      claim.role === "intermediary" &&
      normalizeTrackingNumber(claim.trackingNumber) === number,
  );
  const request = supported
    ? { kind: "resolve" as const, code: supported.code, name: null }
    : retained.length
      ? {
          kind: "known" as const,
          code: known.length === 1 ? (known[0] ?? null) : null,
        }
      : intermediary
        ? { kind: "known" as const, code: null }
        : {
            kind: "resolve" as const,
            code: extra.carrierId,
            name: extra.carrierName,
          };
  return {
    request,
    number,
    carrierName:
      supported?.name ?? retained[0]?.carrierName ?? extra.carrierName,
  };
}
