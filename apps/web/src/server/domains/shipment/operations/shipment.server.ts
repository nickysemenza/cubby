import { shipmentContract } from "~/contracts/shipment.contract";
import {
  fetchShipmentTrackingLinks,
  replayTrackingLinkProbe,
} from "~/server/domains/shipment/operations/tracking-links";
import {
  recordShipmentEvidence,
  associateShipment,
  mergeShipment,
  reassignShipmentEvidence,
  editShipmentObservation,
} from "~/server/domains/shipment/repo/evidence";
import { readShipmentTimeline } from "~/server/domains/shipment/repo/timeline";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const shipmentHandlers = implementOperationDomain(shipmentContract, {
  edit_observation: (context, input) =>
    editShipmentObservation(context.db, input, context.actorContext),
  reassign: (context, input) =>
    reassignShipmentEvidence(context.db, input, context.actorContext),
  record: (context, input) =>
    recordShipmentEvidence(context.db, input, context.actorContext),
  associate: (context, input) =>
    associateShipment(context.db, input, context.actorContext),
  merge: (context, input) =>
    mergeShipment(context.db, input, context.actorContext),
  fetch_tracking_links: (context, input) =>
    fetchShipmentTrackingLinks(context.db, input, context.actorContext),
  replay_tracking_link: (context, input) =>
    replayTrackingLinkProbe(
      context.db,
      input.trackingLinkId,
      context.actorContext,
    ),
  timeline: (context, input) =>
    readShipmentTimeline(context.db, input.shipmentId),
});
