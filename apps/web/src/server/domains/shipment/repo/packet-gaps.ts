import type { Database } from "~/server/db";

/** A carrier-identity conflict on a stored Shipment: answered by a carrier decision. */
export const SHIPMENT_CARRIER_CONFLICT_CAUSE = "shipment.carrier-conflict";
/** Any other capture ambiguity: answered through the Shipment evidence tools. */
export const SHIPMENT_CAPTURE_AMBIGUITY_CAUSE = "shipment.capture-ambiguity";

export const SHIPMENT_PACKET_SCOPE = "shipmentPacket";
export const CARRIER_FIELD = "carrierId";

export const SOURCE_BINDING_AMBIGUITY_INPUT =
  "The source has multiple package bindings for this reference; review the original source key before alias re-extraction.";

export const LEGACY_CARRIER_CONFLICT_INPUTS = [
  "Explicit package-specific carrier claims conflict; retain them for handoff review.",
  "Carrier evidence exceeds the bounded history scan; review before correction.",
  "Conflicting explicit carrier evidence may describe a handoff; review before association or correction.",
  "Carrier claims disagree; inspect the retained source before replacing the stored carrier.",
  "Nearby tracking evidence has conflicting carrier identity; review before association.",
] as const;

/**
 * Retired under ADR 0036: `ScopeState` / `WorkItem` shipment packet gaps are
 * no longer projected. Kept as a no-op until `recheck-cause.ts` is deleted.
 */
export async function retireObsoleteShipmentPacketGaps(
  _db: Database,
  _options: { limit: number },
): Promise<number> {
  return 0;
}
