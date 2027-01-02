import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { purchaseStateOf } from "~/domains/retailer-capture/server/repo/purchase-state";

import { diffMatchesLiveRecord, targetSettled } from "./checks/run";
import { evaluateRow } from "./presentation";

describe("checklist 100/100 rules and helpers", () => {
  it("validates targetSettled rules for completed, skipped, unavailable, and unresolved targets", () => {
    const now = "2027-01-01T12:00:00.000Z";
    expect(
      targetSettled({
        state: "completed",
        outcome: "verified",
        completedAt: now,
        warning: null,
      }),
    ).toBe(true);
    expect(
      targetSettled({
        state: "skipped",
        outcome: "skipped",
        completedAt: now,
        warning: "Duplicate photo",
      }),
    ).toBe(true);
    expect(
      targetSettled({
        state: "skipped",
        outcome: "skipped",
        completedAt: now,
        warning: "   ",
      }),
    ).toBe(false);
    expect(
      targetSettled({
        state: "unresolved",
        outcome: "ambiguous",
        completedAt: now,
        warning: "Needs member decision",
      }),
    ).toBe(false);
    expect(
      targetSettled({
        state: "completed",
        outcome: null,
        completedAt: now,
        warning: null,
      }),
    ).toBe(false);
    expect(
      targetSettled({
        state: "completed",
        outcome: "verified",
        completedAt: null,
        warning: null,
      }),
    ).toBe(false);
  });

  it("compares saved target diffs against live DB record fields", () => {
    const livePurchase = {
      orderId: "ORD-100",
      statedTotal: "49.99",
      date: "2026-12-01",
      vendorId: "v-1",
    };
    expect(
      diffMatchesLiveRecord(
        { orderId: { from: null, to: "ORD-100" }, statedTotal: 49.99 },
        livePurchase,
        ["orderId", "statedTotal", "date", "vendorId"],
      ),
    ).toBe(true);
    expect(
      diffMatchesLiveRecord(
        { orderId: { from: null, to: "ORD-999" } },
        livePurchase,
        ["orderId", "statedTotal", "date", "vendorId"],
      ),
    ).toBe(false);
    expect(
      diffMatchesLiveRecord(
        { orderId: "ORD-100" },
        { ...livePurchase, orderId: null },
        ["orderId", "statedTotal", "date", "vendorId"],
      ),
    ).toBe(false);
    // Null, empty, or unsupported diffs must fail so unproven results never certify 100.
    expect(diffMatchesLiveRecord(null, livePurchase, ["orderId"])).toBe(false);
    expect(diffMatchesLiveRecord({}, livePurchase, ["orderId"])).toBe(false);
    expect(
      diffMatchesLiveRecord(
        { unsupportedField: { from: null, to: "x" } },
        livePurchase,
        ["orderId"],
      ),
    ).toBe(false);
    expect(
      diffMatchesLiveRecord(
        { orderId: { nested: "unsupported" } },
        livePurchase,
        ["orderId"],
      ),
    ).toBe(false);
  });

  it("maintains exact parity between Chrome Capture purchaseStateOf and evaluateRow", () => {
    const cleanChecks = {
      purchase_vendor_account: "pass",
      purchase_date: "pass",
      order_id: "pass",
      stated_total: "pass",
      empty_expenses: "pass",
      purchase_itemization_expectation: "pass",
      purchase_itemization: "pass",
      unpriced_expense: "pass",
      paperwork_mismatch: "pass",
      settlement_reference: "pass",
      settlement_mismatch: "pass",
    } as const;
    const row = evaluateRow("purchase", {
      shortcode: testShortcode("purchase", "parity"),
      checks: cleanChecks,
      exceptions: [],
    });
    const capture = purchaseStateOf({
      itemized: true,
      latestExtraction: "extracted",
      checks: cleanChecks,
    });
    expect(row.score).toBe(100);
    expect(capture.completenessScore).toBe(1);

    const openDefectChecks = {
      ...cleanChecks,
      paperwork_mismatch: "gap",
    } as const;
    const defectRow = evaluateRow("purchase", {
      shortcode: testShortcode("purchase", "parity-defect"),
      checks: openDefectChecks,
      exceptions: [],
    });
    const defectCapture = purchaseStateOf({
      itemized: true,
      latestExtraction: "extracted",
      checks: openDefectChecks,
    });
    expect(defectRow.score).toBe(99);
    expect(defectCapture.completenessScore).toBe(0.99);
  });
});
