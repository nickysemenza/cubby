import { describe, expect, it } from "vite-plus/test";

import {
  createShipmentTrackingPeriodCheckError,
  createShipmentTrackingPeriodUniqueError,
  patchTouchesShipmentIdentity,
  SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
  SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT,
  updateShipmentObservationsWithIdentity,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import type { Database } from "~/server/db/database";
import {
  findPgError,
  isIntegrityViolation,
  isUniqueViolation,
  translateDatabaseError,
} from "~/server/errors/db-errors";

describe("Shipment identity errors", () => {
  it("emits PG-compatible errors matching legacy trigger shapes for evidence.ts and db-errors.ts", () => {
    const periodErr = createShipmentTrackingPeriodCheckError();
    expect(findPgError(periodErr)).toMatchObject({
      code: "23514",
      constraint: SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
    });
    expect(isIntegrityViolation(periodErr)).toBe(true);
    expect(translateDatabaseError(periodErr)).toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining("within 60 days"),
    });

    const uniqueErr = createShipmentTrackingPeriodUniqueError("SHIP-TEST01");
    expect(findPgError(uniqueErr)).toMatchObject({
      code: "23505",
      constraint: SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT,
    });
    expect(
      isUniqueViolation(uniqueErr, SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT),
    ).toBe(true);
    expect(isIntegrityViolation(uniqueErr)).toBe(true);
    expect(translateDatabaseError(uniqueErr)).toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining("SHIP-TEST01"),
    });

    expect(
      patchTouchesShipmentIdentity("Shipment", { notes: "only notes" }),
    ).toBe(false);
    expect(
      patchTouchesShipmentIdentity("Shipment", {
        resolvedSellerVendorId: null,
      }),
    ).toBe(false);
    expect(patchTouchesShipmentIdentity("Shipment", { carrierId: "v1" })).toBe(
      true,
    );
    expect(
      patchTouchesShipmentIdentity("Shipment", { trackingNumber: "1Z1" }),
    ).toBe(true);
    expect(
      patchTouchesShipmentIdentity("Shipment", { extraTrackingNumbers: [] }),
    ).toBe(true);
    expect(patchTouchesShipmentIdentity("Shipment", { deletedAt: null })).toBe(
      true,
    );
    expect(
      patchTouchesShipmentIdentity("ShipmentObservation", {
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      }),
    ).toBe(false);
    expect(
      patchTouchesShipmentIdentity("ShipmentObservation", { event: {} }),
    ).toBe(true);
    expect(
      patchTouchesShipmentIdentity("ShipmentObservation", { shipmentId: "s1" }),
    ).toBe(true);
    expect(
      patchTouchesShipmentIdentity("ShipmentObservation", {
        supersededById: "o2",
      }),
    ).toBe(true);
    expect(
      patchTouchesShipmentIdentity("ShipmentObservation", {
        sourceCaptureId: "c1",
      }),
    ).toBe(true);
  });

  it("refuses unfiltered observation updates when where is undefined before executing SQL", async () => {
    let touchedDb = false;
    const guardDb = new Proxy(
      {},
      {
        get() {
          touchedDb = true;
          throw new Error("DB must not be touched for unfiltered UPDATE");
        },
      },
    ) as unknown as Database;

    await expect(
      updateShipmentObservationsWithIdentity(guardDb, undefined, {
        lastSeenAt: new Date(),
      }),
    ).rejects.toThrow("Refusing unfiltered UPDATE");
    expect(touchedDb).toBe(false);
  });
});
