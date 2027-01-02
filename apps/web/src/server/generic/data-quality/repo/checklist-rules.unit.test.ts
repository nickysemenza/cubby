import {
  qualityCompleteness,
  qualityScoreBand,
  qualityScoringOptionsFor,
  qualityStatusOf,
} from "@cubby/schemas/data-quality";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { purchaseStateOf } from "~/domains/retailer-capture/server/repo/purchase-state";

import { imageJobChecks } from "./checks/image-job";
import {
  CHECKED_RUN_PURPOSES,
  diffMatchesLiveRecord,
  runChecks,
  targetSettled,
} from "./checks/run";
import { shipmentChecks } from "./checks/shipment";
import { evaluateRow } from "./presentation";

describe("checklist 100/100 rules and helpers", () => {
  it("declares all 6 checked Run purposes and bumped rules versions", () => {
    expect([...CHECKED_RUN_PURPOSES]).toEqual([
      "mail_import",
      "file_import",
      "purchase_repair",
      "purchase_validation",
      "product_enrichment",
      "photo_inventory",
    ]);
    expect(runChecks.rulesVersion).toBe(3);
    expect(imageJobChecks.rulesVersion).toBe(4);
    expect(shipmentChecks.rulesVersion).toBe(7);
  });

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

  it("describes shipment_tracking_progress as requiring dated movement and dated delivered events", () => {
    const progressRule = shipmentChecks
      .describe()
      .find((rule) => rule.key === "shipment_tracking_progress");
    expect(
      progressRule?.pass.map((segment) => segment.text).join(" "),
    ).toContain("dated movement event and a dated delivered event");
  });

  it("gates imageJob checks on finished non-superseded states", () => {
    const failedRule = imageJobChecks
      .describe()
      .find((rule) => rule.key === "image_job_failed");
    const skipRule = imageJobChecks
      .describe()
      .find((rule) => rule.key === "image_job_unexplained_skip");
    expect(failedRule?.when).not.toBeNull();
    expect(skipRule?.when).not.toBeNull();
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

  it("exposes explicit scoring options for problem-only entities, imageJob, and run", () => {
    expect(qualityScoringOptionsFor("device")).toEqual({ problemOnly: true });
    expect(qualityScoringOptionsFor("spendingCategory")).toEqual({
      problemOnly: true,
    });
    expect(qualityScoringOptionsFor("imageJob")).toEqual({
      problemOnly: true,
      waitingWhenUnassessed: true,
    });
    expect(qualityScoringOptionsFor("run")).toEqual({
      problemOnly: true,
      requiredPassCheck: "run_target_outcomes",
    });
    expect(qualityScoringOptionsFor("purchase")).toEqual({});

    // Direct term checks for run without verified result stay blank.
    const opts = qualityScoringOptionsFor("run");
    const terms = [
      {
        check: "run_attribution",
        assessed: false,
        defect: true,
        weight: 0,
        state: "satisfied" as const,
      },
      {
        check: "run_timeline",
        assessed: false,
        defect: true,
        weight: 0,
        state: "satisfied" as const,
      },
    ];
    expect(qualityStatusOf(terms, opts)).toBe("not_assessed");
    expect(qualityCompleteness(terms, opts)).toMatchObject({
      score: null,
      blankReason: "not_checked",
    });
    expect(qualityScoreBand("not_assessed", null)).toBeNull();
  });
});
