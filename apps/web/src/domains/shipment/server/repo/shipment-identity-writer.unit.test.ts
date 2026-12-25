import { describe, expect, it } from "vite-plus/test";

import {
  createShipmentLockSetIncompleteError,
  createShipmentTrackingPeriodCheckError,
  createShipmentTrackingPeriodUniqueError,
  SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
  SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
  SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT,
  shipmentObservationPatchTouchesIdentity,
  shipmentPatchTouchesIdentity,
  shipmentPatchTouchesTrackingKeys,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import {
  findPgError,
  isIntegrityViolation,
  isUniqueViolation,
  translateDatabaseError,
} from "~/server/errors/db-errors";

describe("Shipment identity errors", () => {
  it("emits PG-compatible errors matching legacy trigger shapes for evidence.ts and db-errors.ts", () => {
    const lockErr = createShipmentLockSetIncompleteError(["A-KEY", "Z-KEY"]);
    const lockPg = findPgError(lockErr);
    expect(lockPg).toMatchObject({
      code: "P0001",
      constraint: SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
      detail: "A-KEY\nZ-KEY",
    });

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

    expect(shipmentPatchTouchesIdentity({ notes: "only notes" })).toBe(false);
    expect(shipmentPatchTouchesIdentity({ resolvedSellerVendorId: null })).toBe(
      false,
    );
    expect(shipmentPatchTouchesIdentity({ carrierId: "v1" })).toBe(true);
    expect(shipmentPatchTouchesIdentity({ trackingNumber: "1Z1" })).toBe(true);
    expect(shipmentPatchTouchesIdentity({ extraTrackingNumbers: [] })).toBe(
      true,
    );
    expect(shipmentPatchTouchesIdentity({ deletedAt: null })).toBe(true);
    expect(shipmentPatchTouchesTrackingKeys({ carrierId: "v1" })).toBe(false);
    expect(shipmentPatchTouchesTrackingKeys({ deletedAt: new Date() })).toBe(
      true,
    );

    expect(
      shipmentObservationPatchTouchesIdentity({
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      }),
    ).toBe(false);
    expect(shipmentObservationPatchTouchesIdentity({ event: {} })).toBe(true);
    expect(shipmentObservationPatchTouchesIdentity({ shipmentId: "s1" })).toBe(
      true,
    );
    expect(
      shipmentObservationPatchTouchesIdentity({ supersededById: "o2" }),
    ).toBe(true);
    expect(
      shipmentObservationPatchTouchesIdentity({ sourceCaptureId: "c1" }),
    ).toBe(true);
  });
});
