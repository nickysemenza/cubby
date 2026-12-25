import { describe, expect, it } from "vite-plus/test";

import {
  createPurchaseOrderIdentityIsolationError,
  createPurchaseOrderIdentityViolationError,
  purchasePatchTouchesOrderIdentity,
} from "~/domains/purchase/server/repo/purchase-order-identity";
import {
  findPgError,
  isIntegrityViolation,
  isPgDeadlock,
  isTransientConnectionError,
  isUniqueViolation,
  PURCHASE_ORDER_IDENTITY_CONSTRAINT,
  translateDatabaseError,
  translateDatabaseWriteFailure,
} from "~/server/errors/db-errors";

describe("Purchase order identity errors", () => {
  it("emits errors matching the legacy PostgreSQL trigger shape for db-errors.ts", () => {
    const conflict = createPurchaseOrderIdentityViolationError();
    expect(isUniqueViolation(conflict)).toBe(true);
    expect(
      isUniqueViolation(conflict, PURCHASE_ORDER_IDENTITY_CONSTRAINT),
    ).toBe(true);
    expect(isUniqueViolation(conflict, "Other_constraint")).toBe(false);
    expect(isIntegrityViolation(conflict)).toBe(true);
    expect(isTransientConnectionError(conflict)).toBe(false);
    expect(translateDatabaseWriteFailure(conflict)).toBeNull();
    expect(translateDatabaseError(conflict)).toMatchObject({
      code: "CONFLICT",
      reason: "ORDER_IDENTITY_CANDIDATE",
      message: expect.stringContaining(
        "This Vendor and printed order ID already have a Purchase",
      ),
    });

    const isolation = createPurchaseOrderIdentityIsolationError();
    expect(findPgError(isolation)).toMatchObject({
      code: "40001",
      message: "Order identity writes require read committed",
    });
    expect(isPgDeadlock(isolation)).toBe(true);
    expect(isUniqueViolation(isolation)).toBe(false);
    expect(isIntegrityViolation(isolation)).toBe(false);

    expect(purchasePatchTouchesOrderIdentity({ vendorId: "v1" })).toBe(true);
    expect(purchasePatchTouchesOrderIdentity({ orderId: "ORD-1" })).toBe(true);
    expect(purchasePatchTouchesOrderIdentity({ orderId: null })).toBe(false);
    expect(purchasePatchTouchesOrderIdentity({ deletedAt: null })).toBe(true);
    expect(purchasePatchTouchesOrderIdentity({ deletedAt: new Date() })).toBe(
      false,
    );
    expect(
      purchasePatchTouchesOrderIdentity({
        notes: "memo",
        displayLabel: "label",
        statedTotal: 500n,
      }),
    ).toBe(false);
  });
});
