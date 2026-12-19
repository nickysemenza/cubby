import type {
  ShipmentEvidence,
  ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import { shipmentTrackingIdentityNumber } from "@cubby/schemas/shipment-fields";

// Check the numbers the parcel will carry, including existing handoffs.
// An event cannot introduce a tracking reference on its own.
export function observationTrackingConflict(
  parcel: Pick<ShipmentEvidence, "trackingNumber" | "extraTrackingNumbers">,
  observations: readonly Pick<ShipmentObservationInput, "trackingNumber">[],
) {
  const keys = new Set([
    shipmentTrackingIdentityNumber(parcel.trackingNumber ?? ""),
    ...parcel.extraTrackingNumbers.map((ref) =>
      shipmentTrackingIdentityNumber(ref.trackingNumber),
    ),
  ]);
  keys.delete("");
  return observations.some(
    (event) =>
      event.trackingNumber &&
      !keys.has(shipmentTrackingIdentityNumber(event.trackingNumber)),
  );
}
