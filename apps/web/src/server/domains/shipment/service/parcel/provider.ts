import type { TrackingApiProvider } from "@cubby/schemas/parcel";

import { registrableParcelCarrierCode } from "~/server/domains/shipment/repo/parcel-carrier-map";

import type { ParcelAddResult, ParcelClient, ParcelPullResult } from "./client";

/**
 * A tracking API Cubby registers Shipments with and pulls carrier scans from.
 * Parcel is the only one today; the seam keeps the sync orchestrator free of
 * provider wire formats.
 */
export interface TrackingProvider {
  readonly provider: TrackingApiProvider;
  /** The provider's carrier code to register under, or null when it must not be. */
  carrierCodeFor(input: {
    carrierName: string | null;
    trackingNumber: string | null;
  }): string | null;
  /** Deferred as `disconnected` once the connection moved past `connectionGeneration`. */
  pullDeliveries(input?: {
    connectionGeneration?: number;
  }): Promise<ParcelPullResult>;
  registerShipment(input: RegisterShipmentInput): Promise<ParcelAddResult>;
}

export type RegisterShipmentInput = {
  trackingNumber: string;
  carrierCode: string;
  description: string;
  shipmentShortcode: string;
  /** The connection the claim was made under; a newer one defers the add. */
  connectionGeneration?: number;
  /** Automatic adds defer while the store is full, checked with the quota. */
  rejectIfCapPaused?: boolean;
};

export class ParcelTrackingProvider implements TrackingProvider {
  readonly provider = "parcel" as const;

  constructor(private readonly client: ParcelClient) {}

  carrierCodeFor(input: {
    carrierName: string | null;
    trackingNumber: string | null;
  }) {
    return registrableParcelCarrierCode(input);
  }

  pullDeliveries(input: { connectionGeneration?: number } = {}) {
    return this.client.pullRecentDeliveries(input);
  }

  registerShipment(input: RegisterShipmentInput) {
    return this.client.addDelivery({
      trackingNumber: input.trackingNumber,
      carrierCode: input.carrierCode,
      description: input.description,
      entity: { type: "shipment", id: input.shipmentShortcode },
      ...(input.connectionGeneration !== undefined && {
        connectionGeneration: input.connectionGeneration,
      }),
      ...(input.rejectIfCapPaused && { rejectIfCapPaused: true }),
    });
  }
}
