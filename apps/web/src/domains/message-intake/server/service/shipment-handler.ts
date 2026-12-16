import { buildActorContext } from "@cubby/schemas/context";
import type { UserId } from "@cubby/schemas/identifiers";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { MessageIntakeEntityRef } from "@cubby/schemas/message-intake";
import type { RecordShipmentEvidenceInput } from "@cubby/schemas/shipment-evidence";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import type { SmsShipmentParse } from "~/domains/message-intake/server/repo/sms-shipment-parser";
import {
  trackinglessPurchaseCandidates,
  trackinglessShipmentCandidates,
  withTrackinglessShipmentLock,
} from "~/domains/message-intake/server/repo/trackingless-match";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import type { Database } from "~/server/db";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { enqueueBackgroundJob } from "~/server/worker/background-jobs";

export type MessageSource = {
  userId: string;
  externalKey: string;
  sender: string;
  receivedAt: string;
  content: string;
};

export type HandlerOutcome =
  | {
      status: "recorded";
      entityRefs: MessageIntakeEntityRef[];
      summary: string;
    }
  | {
      status: "unmatched";
      candidates: MessageIntakeEntityRef[];
      summary: string;
    }
  | { status: "ignored"; summary: string }
  | { status: "failed"; error: string; summary: string };

export type ShipmentHandlerDeps = {
  enqueue?: typeof enqueueBackgroundJob;
};

/**
 * Evidence packet for one parsed text. A missing tracking number is stood in
 * for by the matched `shipmentId`, or by the one `purchaseId` the text
 * announces, which keys a new trackingless Shipment on that Purchase.
 */
export function smsShipmentEvidence(
  source: MessageSource,
  parse: SmsShipmentParse,
  shipmentId: string | null,
  capturedAt: string,
  purchaseId: string | null = null,
): RecordShipmentEvidenceInput {
  const onPurchase = !shipmentId && !parse.trackingNumber && purchaseId;
  return {
    source: {
      kind: "sms_message",
      externalKey: source.externalKey,
      sender: source.sender,
      sentAt: { kind: "instant", value: source.receivedAt },
      capturedAt,
      content: source.content,
    },
    purchaseId: onPurchase ? parseShortcodeFor("purchase", purchaseId) : null,
    shipments: [
      {
        shipmentId: shipmentId
          ? parseShortcodeFor("shipment", shipmentId)
          : null,
        sourceShipmentKey: onPurchase ? `sms:purchase:${purchaseId}` : null,
        distinctPackageEvidence: onPurchase
          ? (parse.observations[0]?.rawStatus ?? source.content).slice(0, 2000)
          : null,
        carrierId: null,
        carrierName: parse.carrierName,
        trackingNumber: parse.trackingNumber,
        extraTrackingNumbers: [],
        purpose: "incoming",
        observations: parse.observations.map((observation) => ({
          ...observation,
          location: null,
          carrierId: null,
          carrierName: parse.carrierName,
          trackingNumber: parse.trackingNumber,
        })),
      },
    ],
  };
}

/**
 * Record a parsed carrier text as `sms_message` Shipment evidence. A text
 * without a tracking number lands on the one active Shipment it matches;
 * with none, on a new trackingless Shipment under the one recent Purchase it
 * announces that has no Shipment yet. Several candidates, or none at all,
 * leave it `unmatched` with the candidates. The write runs as the
 * member's system actor with no Run, so interactive-capture checks accept it.
 * Push and Live Activity updates come from the Shipment writer itself.
 */
export async function recordSmsShipment(
  db: Database,
  source: MessageSource,
  parse: SmsShipmentParse,
  deps: ShipmentHandlerDeps = {},
  now = new Date(),
): Promise<HandlerOutcome> {
  // SAFETY: the receipt row stores the authenticated member's user id, written by imports.ingestMessage.
  const actor = buildActorContext(source.userId as UserId, "system");
  let result: Awaited<ReturnType<typeof recordShipmentEvidence>>;
  if (!parse.trackingNumber) {
    try {
      // Serialize trackingless candidate selection with Shipment writes under
      // the money lock so concurrent texts for the same Purchase cannot each
      // mint a Shipment.
      const matched = await withTrackinglessShipmentLock(db, async (tdb) => {
        const notice = {
          carrierName: parse.carrierName,
          vendorName: parse.vendorName,
          orderId: parse.orderId,
        };
        const asOf = new Date(source.receivedAt);
        const candidates = await trackinglessShipmentCandidates(
          tdb,
          notice,
          asOf,
        );
        if (candidates.length > 1)
          return {
            kind: "unmatched" as const,
            outcome: {
              status: "unmatched" as const,
              candidates: candidates.map((id) => ({
                entity: "shipment" as const,
                id,
              })),
              summary: `${candidates.length} active Shipments match ${describe(parse)}; not guessing.`,
            },
          };
        const shipmentId = candidates[0] ?? null;
        let purchaseId: string | null = null;
        if (!shipmentId) {
          const purchases = await trackinglessPurchaseCandidates(
            tdb,
            notice,
            asOf,
          );
          if (purchases.length !== 1)
            return {
              kind: "unmatched" as const,
              outcome: {
                status: "unmatched" as const,
                candidates: purchases.map((id) => ({
                  entity: "purchase" as const,
                  id,
                })),
                summary:
                  purchases.length === 0
                    ? `No active Shipment or recent Purchase matches ${describe(parse)}.`
                    : `${purchases.length} recent Purchases match ${describe(parse)}; not guessing.`,
              },
            };
          purchaseId = purchases[0]!;
        }
        return {
          kind: "recorded" as const,
          result: await recordShipmentEvidence(
            tdb,
            smsShipmentEvidence(
              source,
              parse,
              shipmentId,
              now.toISOString(),
              purchaseId,
            ),
            actor,
          ),
        };
      });
      if (matched.kind === "unmatched") return matched.outcome;
      result = matched.result;
    } catch (error) {
      return {
        status: "failed",
        error: getErrorMessage(error).slice(0, 1000),
        summary: `Shipment evidence for ${describe(parse)} was refused.`,
      };
    }
  } else {
    try {
      result = await recordShipmentEvidence(
        db,
        smsShipmentEvidence(source, parse, null, now.toISOString(), null),
        actor,
      );
    } catch (error) {
      return {
        status: "failed",
        error: getErrorMessage(error).slice(0, 1000),
        summary: `Shipment evidence for ${describe(parse)} was refused.`,
      };
    }
  }
  if (!result.shipmentIds.length)
    return {
      status: "unmatched",
      candidates: [],
      summary:
        result.unresolvedPackages?.[0]?.reason ??
        `No Shipment took ${describe(parse)}.`,
    };
  if (parse.trackingNumber) {
    const ids = await resolveAllOrThrow(db, "shipment", result.shipmentIds);
    const enqueue = deps.enqueue ?? enqueueBackgroundJob;
    for (const id of ids)
      await enqueue({
        version: 4,
        kind: "parcel_register_shipment",
        shipmentId: id,
      });
  }
  return {
    status: "recorded",
    entityRefs: result.shipmentIds.map((id) => ({ entity: "shipment", id })),
    summary: `${describeObservation(parse.observations[0])} for ${describe(parse)}${
      result.insertedObservations ? "" : " (already known)"
    }.`,
  };
}

function describeObservation(
  observation: SmsShipmentParse["observations"][number] | undefined,
): string {
  if (!observation) return "Status";
  if (observation.timeBasis === "estimate")
    return `Estimated delivery ${observation.time.value}`;
  return observation.kind.replaceAll("_", " ");
}

function describe(parse: SmsShipmentParse): string {
  if (parse.trackingNumber)
    return `${parse.carrierName ?? "carrier"} ${parse.trackingNumber}`;
  const parts = [
    parse.carrierName,
    parse.vendorName ? `from ${parse.vendorName}` : null,
    parse.orderId ? `order ${parse.orderId}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" ") : "this package";
}
