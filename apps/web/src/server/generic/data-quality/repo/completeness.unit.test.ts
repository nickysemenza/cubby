import {
  completenessScore,
  isProblemOnlyEntity,
  qualityBlankReason,
  qualityCompleteness,
  qualityScoreBand,
  qualityScoringOptionsFor,
  qualityStatusOf,
  runBlankReasonOf,
  runBlankSummaryOf,
  scoredEntities,
  type QualityTerm,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { buildQualityBreakdown } from "./hydrate";
import { evaluateRow } from "./presentation";

const pass: QualityTerm = {
  assessed: true,
  defect: false,
  weight: 1,
  state: "satisfied",
};
const gap: QualityTerm = { ...pass, state: "gap" };
const exempt: QualityTerm = { ...pass, state: "excepted" };
const corePass: QualityTerm = { ...pass, weight: 2 };
const coreGap: QualityTerm = { ...gap, weight: 2 };
const essentialPass: QualityTerm = { ...pass, weight: 3, essential: true };
const essentialGap: QualityTerm = { ...gap, weight: 3, essential: true };
const essentialExempt: QualityTerm = { ...exempt, weight: 3, essential: true };
const essentialNotApplicable: QualityTerm = {
  ...pass,
  weight: 3,
  essential: true,
  state: "not_applicable",
};
const defectPass: QualityTerm = {
  assessed: false,
  defect: true,
  weight: 0,
  state: "satisfied",
};
const defectGap: QualityTerm = { ...defectPass, state: "gap" };
const defectExempt: QualityTerm = { ...defectPass, state: "excepted" };

describe("record completeness", () => {
  it("excludes exemptions and defects from denominator and reserves 100 for zero gaps, defects, and waivers", () => {
    const six = Array.from({ length: 6 }, () => pass);
    expect(
      qualityCompleteness([
        ...six,
        gap,
        gap,
        exempt,
        { ...gap, assessed: false, weight: 0 },
      ]),
    ).toEqual({
      score: 75,
      blankReason: null,
      passed: 6,
      missing: 2,
      exempt: 1,
      earnedWeight: 6,
      totalWeight: 8,
      halved: false,
    });
    expect(qualityCompleteness([...six, pass, gap, exempt]).score).toBe(88);
    // Active waiver caps the score at 99 (complete_with_exceptions never reaches 100).
    expect(qualityCompleteness([...six, pass, exempt, exempt]).score).toBe(99);
    // Waived defect also increments exempt and caps at 99.
    expect(qualityCompleteness([...six, defectExempt])).toMatchObject({
      score: 99,
      exempt: 1,
    });
    // Passing defect never pads earnedWeight, totalWeight, or score.
    expect(qualityCompleteness([corePass, coreGap, defectPass])).toEqual(
      qualityCompleteness([corePass, coreGap]),
    );
    // Open defect caps numeric score at 99 so 100/100 Defect is impossible.
    expect(qualityCompleteness([...six, defectGap]).score).toBe(99);
    expect(qualityStatusOf([...six, defectGap])).toBe("defect");
    expect(qualityCompleteness([exempt]).score).toBeNull();
    expect(qualityCompleteness([]).score).toBeNull();
    expect(
      qualityCompleteness([...Array.from({ length: 200 }, () => pass), gap])
        .score,
    ).toBe(99);
  });

  it("weights 3:2:1 tiers and halves once when an essential check is an open gap", () => {
    // 3:2:1 weighting without halving: essential(3) pass + core(2) pass + polish(1) gap = round(500/6) = 83.
    expect(qualityCompleteness([essentialPass, corePass, gap])).toEqual({
      score: 83,
      blankReason: null,
      passed: 2,
      missing: 1,
      exempt: 0,
      earnedWeight: 5,
      totalWeight: 6,
      halved: false,
    });
    // Open essential (3) halves raw percentage once: core(2) pass + essential(3) gap = round(50 * 2 / 5) = 20.
    expect(qualityCompleteness([corePass, essentialGap])).toEqual({
      score: 20,
      blankReason: null,
      passed: 1,
      missing: 1,
      exempt: 0,
      earnedWeight: 2,
      totalWeight: 5,
      halved: true,
    });
    // Computed once from raw weights, not rounded twice:
    // earned 1, missing 5 -> round(100/6)=17, round(17/2)=9 vs round(50/6)=8.
    expect(completenessScore(1, 5, true)).toBe(8);
    // Always in low band (< 60) even with many passing checks.
    const twoHundred = Array.from({ length: 200 }, () => pass);
    const highWithEssentialGap = qualityCompleteness([
      ...twoHundred,
      essentialGap,
    ]);
    expect(highWithEssentialGap.score).toBe(49);
    expect(
      qualityScoreBand(
        qualityStatusOf([...twoHundred, essentialGap]),
        highWithEssentialGap.score,
      ),
    ).toBe("low");
    // Multiple essential gaps still halve once, never quarter.
    const nine = Array.from({ length: 9 }, () => pass);
    expect(
      qualityCompleteness([...nine, essentialGap, essentialGap]).score,
    ).toBe(30);
    // Satisfied, waived/excepted, and not_applicable essential checks keep normal score.
    expect(qualityCompleteness([...nine, essentialPass, gap]).score).toBe(92);
    expect(qualityCompleteness([...nine, essentialExempt, gap]).score).toBe(90);
    expect(
      qualityCompleteness([...nine, essentialNotApplicable, gap]).score,
    ).toBe(90);
    // Unscored (diagnostic) essential gaps do not halve the score.
    expect(
      qualityCompleteness([
        ...nine,
        gap,
        { ...essentialGap, assessed: false, weight: 0 },
      ]).score,
    ).toBe(90);
    // Zero counted checks stay null even with essential non-counted terms.
    expect(
      qualityCompleteness([essentialExempt, essentialNotApplicable]).score,
    ).toBeNull();
    // Status and defect ranking outrank halving.
    const defectWithEssential = [...nine, essentialGap, defectGap];
    expect(qualityStatusOf(defectWithEssential)).toBe("defect");
    expect(
      qualityScoreBand(
        qualityStatusOf(defectWithEssential),
        qualityCompleteness(defectWithEssential).score,
      ),
    ).toBe("defect");
  });

  it("enforces completeness invariants across representative term sets", () => {
    const samples: readonly QualityTerm[][] = [
      [],
      [defectPass],
      [defectGap],
      [defectExempt],
      [pass],
      [pass, defectPass],
      [pass, defectGap],
      [pass, defectExempt],
      [pass, exempt],
      [exempt],
      [corePass, essentialGap],
      [essentialPass, corePass, pass],
      [essentialPass, corePass, gap],
    ];
    for (const terms of samples) {
      const status = qualityStatusOf(terms);
      const { score, halved } = qualityCompleteness(terms);
      // Invariant 1: score === 100 <=> status === "complete"
      expect(score === 100).toBe(status === "complete");
      const essentialGapOpen = terms.some(
        (term) =>
          term.assessed &&
          !term.defect &&
          term.essential &&
          term.state === "gap",
      );
      expect(halved).toBe(essentialGapOpen);
      // Passing defect never changes the score
      expect(qualityCompleteness([...terms, defectPass]).score).toBe(score);
    }
    const essentialGapSamples = samples.filter((terms) =>
      terms.some(
        (term) =>
          term.assessed &&
          !term.defect &&
          term.essential &&
          term.state === "gap",
      ),
    );
    expect(essentialGapSamples.length).toBeGreaterThan(0);
    for (const terms of essentialGapSamples) {
      const status = qualityStatusOf(terms);
      const { score } = qualityCompleteness(terms);
      expect(score).not.toBeNull();
      expect(score).toBeLessThanOrEqual(50);
      expect(["low", "defect"]).toContain(qualityScoreBand(status, score));
    }
  });

  it("halves Purchase and Expense scores with tiered weights and computes scoreAfterExemption", () => {
    // On purchase: defects (paperwork_mismatch, settlement_mismatch) carry weight 0;
    // essential (empty_expenses=3, purchase_itemization=3, unpriced_expense=3),
    // core (purchase_date=2, purchase_itemization_expectation=2, settlement_reference=2),
    // polish (purchase_vendor_account=1, order_id=1, stated_total=1).
    // Passing weight = 1+2+1+1+3+2+3+2 = 15, total = 18, halved -> round(50*15/18) = 42.
    const purchaseRow = evaluateRow("purchase", {
      shortcode: testShortcode("purchase", "unitemized"),
      checks: {
        purchase_vendor_account: "pass",
        purchase_date: "pass",
        order_id: "pass",
        stated_total: "pass",
        empty_expenses: "pass",
        purchase_itemization_expectation: "pass",
        purchase_itemization: "gap",
        unpriced_expense: "pass",
        paperwork_mismatch: "pass",
        settlement_reference: "pass",
        settlement_mismatch: "pass",
      },
      exceptions: [],
    });
    expect(purchaseRow).toMatchObject({
      status: "needs_data",
      passed: 8,
      missing: 1,
      earnedWeight: 15,
      totalWeight: 18,
      halved: true,
      score: 42,
    });
    expect(qualityScoreBand(purchaseRow.status, purchaseRow.score)).toBe("low");

    const purchaseBreakdown = buildQualityBreakdown(
      [
        "purchase_vendor_account",
        "purchase_date",
        "order_id",
        "stated_total",
        "empty_expenses",
        "purchase_itemization_expectation",
        "purchase_itemization",
        "unpriced_expense",
        "paperwork_mismatch",
        "settlement_reference",
        "settlement_mismatch",
      ],
      ["purchase_itemization"],
      [],
    );
    expect(purchaseBreakdown).toMatchObject({
      score: 42,
      scoreHalved: true,
      passed: 8,
      missing: 1,
      satisfiedWeight: 15,
      expectedWeight: 18,
    });
    // Non-terminally-exemptible checks omit scoreAfterExemption.
    expect(
      purchaseBreakdown.checks.find((c) => c.check === "purchase_itemization")
        ?.scoreAfterExemption,
    ).toBeUndefined();
    // Terminally exemptible checks receive the server-computed waiver preview (capped at 99).
    const orderIdOnlyGap = buildQualityBreakdown(
      ["purchase_date", "order_id", "stated_total"],
      ["order_id"],
      [],
    );
    expect(
      orderIdOnlyGap.checks.find((c) => c.check === "order_id")
        ?.scoreAfterExemption,
    ).toBe(99);

    // On expense: expense_label & expense_receipt_role are defects (weight 0);
    // expense_cost(3), expense_spending_category(3), expense_itemization(3).
    // Earned = 6, total = 9, halved -> round(50*6/9) = 33.
    const expenseRow = evaluateRow("expense", {
      shortcode: testShortcode("expense", "unitemized"),
      checks: {
        expense_label: "pass",
        expense_receipt_role: "pass",
        expense_cost: "pass",
        expense_spending_category: "pass",
        expense_itemization: "gap",
      },
      exceptions: [],
    });
    expect(expenseRow).toMatchObject({
      status: "needs_data",
      passed: 2,
      missing: 1,
      earnedWeight: 6,
      totalWeight: 9,
      halved: true,
      score: 33,
    });
    expect(qualityScoreBand(expenseRow.status, expenseRow.score)).toBe("low");
  });
  it("keeps a research wait open in both the record and its explanation", () => {
    const row = evaluateRow("product", {
      shortcode: testShortcode("product", "waiting"),
      checks: {
        product_price: "pass",
        product_brand: "waived",
        product_external_id: "waived",
      },
      exceptions: [
        {
          check: "product_brand",
          reason: "research_unresolvable",
          note: "No catalog match",
        },
        {
          check: "product_external_id",
          reason: "not_issued",
          note: "No code issued",
        },
      ],
    });
    const breakdown = buildQualityBreakdown(
      ["product_price", "product_brand", "product_external_id"],
      [],
      ["product_brand", "product_external_id"],
      row.exceptions,
    );
    for (const result of [row, breakdown])
      expect(result).toMatchObject({
        status: "needs_data",
        score: 50,
        passed: 1,
        missing: 1,
        exempt: 1,
      });
    expect(
      breakdown.checks.find((c) => c.check === "product_brand")?.stateLabel,
    ).toBe("Waiting for evidence");
    expect(
      breakdown.checks.find((c) => c.check === "product_external_id")
        ?.stateLabel,
    ).toBe("Confirmed absent");
  });
  it("keeps evidence waits, accepted exemptions and stale absence distinct", () => {
    const exceptions = ["not_applicable", "not_issued", "unavailable"] as const;
    const checks = [
      "settlement_reference",
      "order_id",
      "purchase_itemization",
    ] as const;
    const breakdown = buildQualityBreakdown(
      checks,
      ["order_id"],
      ["settlement_reference", "purchase_itemization"],
      checks.map((check, index) => ({
        check,
        reason: exceptions[index]!,
        note: "Synthetic evidence",
        state: check === "order_id" ? "stale" : "active",
        targetId: "PUR-AAAAA",
        targetType: "purchase",
      })),
    );
    expect(breakdown.checks.map((c) => c.stateLabel)).toEqual([
      "Not applicable",
      "Missing data",
      "Waiting for evidence",
    ]);
  });
  it("caps numeric score at 99 when an unresolved defect coexists with passing checks", () => {
    expect(
      buildQualityBreakdown(
        ["product_brand", "product_orphaned"],
        ["product_orphaned"],
        [],
      ),
    ).toMatchObject({
      status: "defect",
      score: 99,
      missing: 0,
      blankReason: null,
    });
  });

  it("identifies all problem-only system types and scores them 100 when clean, blank otherwise", () => {
    const expectedProblemOnly: ScoredEntity[] = [
      "artist",
      "device",
      "deviceInstall",
      "imageJob",
      "ledgerParty",
      "run",
      "sourceTransactionRecord",
      "spendingCategory",
      "transactionImport",
    ];
    expect(
      scoredEntities.filter((entity) => isProblemOnlyEntity(entity)).sort(),
    ).toEqual(expectedProblemOnly);

    // Clean device: every applicable problem check passes -> 100, complete.
    const cleanDevice = evaluateRow("device", {
      shortcode: testShortcode("device", "clean"),
      checks: { device_owner_missing: "pass" },
      exceptions: [],
    });
    expect(cleanDevice).toMatchObject({
      status: "complete",
      score: 100,
      blankReason: null,
      passed: 1,
      missing: 0,
    });
    expect(qualityScoreBand(cleanDevice.status, cleanDevice.score)).toBe(
      "complete",
    );

    // Open problem on spendingCategory -> blank (failed), defect.
    const brokenCategory = evaluateRow("spendingCategory", {
      shortcode: testShortcode("spendingCategory", "broken"),
      checks: {
        spending_category_itemization_expectation: "gap",
        spending_category_product_expectation: "pass",
      },
      exceptions: [],
    });
    expect(brokenCategory).toMatchObject({
      status: "defect",
      score: null,
      blankReason: "failed",
      passed: 1,
      missing: 1,
    });
    expect(qualityScoreBand(brokenCategory.status, brokenCategory.score)).toBe(
      "defect",
    );

    // Non-member ledgerParty: no check applies -> blank (nothing_to_check), not_assessed.
    const nonMemberParty = evaluateRow("ledgerParty", {
      shortcode: testShortcode("ledgerParty", "other"),
      checks: { ledger_party_financial_account: "not_applicable" },
      exceptions: [],
    });
    expect(nonMemberParty).toMatchObject({
      status: "not_assessed",
      score: null,
      blankReason: "nothing_to_check",
      passed: 0,
      missing: 0,
    });

    // Waived member ledgerParty: active exemption -> blank (all_exempt), complete_with_exceptions.
    const waivedParty = evaluateRow("ledgerParty", {
      shortcode: testShortcode("ledgerParty", "waived"),
      checks: { ledger_party_financial_account: "waived" },
      exceptions: [
        {
          check: "ledger_party_financial_account",
          reason: "not_applicable",
          note: "Cash only",
        },
      ],
    });
    expect(waivedParty).toMatchObject({
      status: "complete_with_exceptions",
      score: null,
      blankReason: "all_exempt",
      exempt: 1,
    });

    // Breakdown agrees on clean problem-only entity.
    expect(
      buildQualityBreakdown(
        [
          "spending_category_itemization_expectation",
          "spending_category_product_expectation",
        ],
        [],
        [],
      ),
    ).toMatchObject({
      status: "complete",
      score: 100,
      blankReason: null,
      passed: 2,
      missing: 0,
      summary: "Nothing is missing from the checks defined for this record.",
    });
  });

  it("scores Runs 100 only when run_target_outcomes passes, and leaves unchecked/failed/waiting Runs blank", () => {
    const verifiedRun = evaluateRow("run", {
      shortcode: testShortcode("run", "verified"),
      checks: {
        run_attribution: "pass",
        run_timeline: "pass",
        run_target_outcomes: "pass",
      },
      exceptions: [],
    });
    expect(verifiedRun).toMatchObject({
      status: "complete",
      score: 100,
      blankReason: null,
      passed: 3,
      missing: 0,
    });
    expect(qualityScoreBand(verifiedRun.status, verifiedRun.score)).toBe(
      "complete",
    );

    // Unchecked, running, waiting, failed, cancelled, stuck, or old Run:
    // run_attribution and run_timeline pass, run_target_outcomes is not_applicable -> blank!
    const uncheckedRun = evaluateRow("run", {
      shortcode: testShortcode("run", "unchecked"),
      checks: {
        run_attribution: "pass",
        run_timeline: "pass",
        run_target_outcomes: "not_applicable",
      },
      exceptions: [],
    });
    expect(uncheckedRun).toMatchObject({
      status: "not_assessed",
      score: null,
      blankReason: "not_checked",
    });
    expect(
      qualityScoreBand(uncheckedRun.status, uncheckedRun.score),
    ).toBeNull();

    // Failed target verification -> defect + blank (failed).
    const brokenRun = evaluateRow("run", {
      shortcode: testShortcode("run", "broken"),
      checks: {
        run_attribution: "pass",
        run_timeline: "pass",
        run_target_outcomes: "gap",
      },
      exceptions: [],
    });
    expect(brokenRun).toMatchObject({
      status: "defect",
      score: null,
      blankReason: "failed",
    });
    expect(qualityScoreBand(brokenRun.status, brokenRun.score)).toBe("defect");

    // Breakdown on unchecked Run reports not_checked and never 100.
    expect(
      buildQualityBreakdown(
        ["run_attribution", "run_timeline"],
        [],
        [],
        [],
        "run",
      ),
    ).toMatchObject({
      status: "not_assessed",
      score: null,
      blankReason: "not_checked",
      summary: "Result was not checked yet.",
    });
  });

  it("keeps unfinished ImageJobs blank (waiting) and scores finished clean ImageJobs 100", () => {
    const waitingJob = evaluateRow("imageJob", {
      shortcode: testShortcode("imageJob", "waiting"),
      checks: {
        image_job_failed: "not_applicable",
        image_job_unexplained_skip: "not_applicable",
      },
      exceptions: [],
    });
    expect(waitingJob).toMatchObject({
      status: "not_assessed",
      score: null,
      blankReason: "waiting",
    });
    expect(buildQualityBreakdown([], [], [], [], "imageJob")).toMatchObject({
      status: "not_assessed",
      score: null,
      blankReason: "waiting",
      summary: "Waiting to finish before scoring.",
    });

    const readyJob = evaluateRow("imageJob", {
      shortcode: testShortcode("imageJob", "ready"),
      checks: {
        image_job_failed: "pass",
        image_job_unexplained_skip: "not_applicable",
      },
      exceptions: [],
    });
    expect(readyJob).toMatchObject({
      status: "complete",
      score: 100,
      blankReason: null,
      passed: 1,
      missing: 0,
    });

    const failedJob = evaluateRow("imageJob", {
      shortcode: testShortcode("imageJob", "failed"),
      checks: {
        image_job_failed: "gap",
        image_job_unexplained_skip: "not_applicable",
      },
      exceptions: [],
    });
    expect(failedJob).toMatchObject({
      status: "defect",
      score: null,
      blankReason: "failed",
    });
  });

  it("preserves score === 100 <=> status === complete across problem-only and run options", () => {
    const runOpts = qualityScoringOptionsFor("run");
    const sysOpts = qualityScoringOptionsFor("device");
    const jobOpts = qualityScoringOptionsFor("imageJob");
    const cases: Array<
      [readonly QualityTerm[], ReturnType<typeof qualityScoringOptionsFor>]
    > = [
      [[], sysOpts],
      [[defectPass], sysOpts],
      [[defectGap], sysOpts],
      [[defectExempt], sysOpts],
      [[defectPass, defectExempt], sysOpts],
      [[], jobOpts],
      [[defectPass], jobOpts],
      [[{ ...defectPass, check: "run_attribution" }], runOpts],
      [
        [
          { ...defectPass, check: "run_attribution" },
          { ...defectPass, check: "run_timeline" },
          { ...defectPass, check: "run_target_outcomes" },
        ],
        runOpts,
      ],
      [
        [
          { ...defectPass, check: "run_attribution" },
          { ...defectGap, check: "run_target_outcomes" },
        ],
        runOpts,
      ],
    ];
    for (const [terms, opts] of cases) {
      const status = qualityStatusOf(terms, opts);
      const { score, blankReason } = qualityCompleteness(terms, opts);
      expect(score === 100).toBe(status === "complete");
      expect(blankReason).toBe(qualityBlankReason(terms, score, opts));
      expect(score === null).toBe(blankReason !== null);
    }
  });

  it("derives semantic blankReason and blankSummary for failed, stalled, waiting, and unchecked Runs", () => {
    expect(runBlankReasonOf({ status: "failed" })).toBe("failed");
    expect(runBlankReasonOf({ status: "dispatch_failed" })).toBe("failed");
    expect(runBlankReasonOf({ status: "running", stalled: true })).toBe(
      "failed",
    );
    for (const status of [
      "queued",
      "running",
      "waiting",
      "paused",
      "paused_auth",
      "paused_offline",
      "needs_review",
    ]) {
      expect(runBlankReasonOf({ status, stalled: false })).toBe("waiting");
    }
    expect(runBlankReasonOf({ status: "cancelled" })).toBe("not_checked");
    expect(runBlankReasonOf({ status: "completed" })).toBe("not_checked");

    expect(
      runBlankSummaryOf(
        { status: "failed", savedCount: 4, totalCount: 5 },
        "failed",
      ),
    ).toBe("Failed · 4 of 5 saved");
    expect(
      runBlankSummaryOf(
        { status: "running", stalled: true, savedCount: 2, totalCount: 5 },
        "failed",
      ),
    ).toBe("Stalled · 2 of 5 saved");
    expect(
      runBlankSummaryOf(
        { status: "needs_review", savedCount: 4, totalCount: 5 },
        "waiting",
      ),
    ).toBe("Needs review · 4 of 5 saved");
    expect(runBlankSummaryOf({ status: "cancelled" }, "not_checked")).toBe(
      "Cancelled",
    );

    const failedRun = evaluateRow(
      "run",
      {
        shortcode: testShortcode("run", "failed-state"),
        checks: {
          run_attribution: "pass",
          run_timeline: "pass",
          run_target_outcomes: "not_applicable",
        },
        exceptions: [],
      },
      {
        scoring: { unscoredBlankReason: "failed" },
        blankSummary: "Failed · 4 of 5 saved",
      },
    );
    expect(failedRun).toMatchObject({
      status: "not_assessed",
      score: null,
      blankReason: "failed",
      blankSummary: "Failed · 4 of 5 saved",
    });

    const failedBreakdown = buildQualityBreakdown(
      ["run_attribution", "run_timeline"],
      [],
      [],
      [],
      "run",
      {
        scoring: { unscoredBlankReason: "failed" },
        blankSummary: "Failed · 4 of 5 saved",
      },
    );
    expect(failedBreakdown).toMatchObject({
      status: "not_assessed",
      score: null,
      blankReason: "failed",
      blankSummary: "Failed · 4 of 5 saved",
      summary: "Failed · 4 of 5 saved",
    });
  });
});
