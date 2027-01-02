import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { ExceptionControls } from "~/entity/fields/field-explanation-exception";
import { ensureEntityWebPlugin } from "~/entity/plugin-registry";

import { QualityCalculation } from "./quality-calculation";

const purchaseId = testShortcode("purchase", "synthetic-essential-preview");

function makeCheck(
  check: string,
  label: string,
  state: "satisfied" | "gap" | "excepted",
  options: {
    withReason?: boolean;
    weight?: number;
    tier?: "essential" | "core" | "polish" | null;
    kind?: "missing" | "defect";
    scoreAfterExemption?: number | null;
  } = {},
) {
  const {
    withReason = state === "gap",
    weight = 2,
    tier = weight === 3
      ? "essential"
      : weight === 2
        ? "core"
        : weight === 1
          ? "polish"
          : null,
    kind = "missing",
    scoreAfterExemption,
  } = options;
  return {
    check,
    label,
    facet: "ledger",
    kind,
    weight,
    tier,
    scoreCap: 100,
    state,
    stateLabel: state === "gap" ? "Missing data" : "Satisfied",
    weightLabel:
      tier === "essential"
        ? "Essential"
        : tier === "core"
          ? "Core"
          : tier === "polish"
            ? "Polish"
            : "Problem",
    ...(scoreAfterExemption !== undefined ? { scoreAfterExemption } : {}),
    description: `${label} description`,
    exceptionReasons: withReason
      ? [{ reason: "not_issued" as const, label: "Never issued" }]
      : [],
  };
}

// The breakdown suspends on its plugin when an earlier file registered a loader.
beforeAll(() => ensureEntityWebPlugin("purchase"));

describe("QualityCalculation and ExceptionControls with tiered weights", () => {
  it("explains score halving and groups checks by tier when an essential check is open", async () => {
    const harness = createEditorBrowserTestHarness();
    try {
      const breakdown = {
        score: 38,
        scoreHalved: true,
        passed: 2,
        missing: 2,
        exempt: 0,
        status: "needs_data" as const,
        weightedScore: null,
        scoreCap: null,
        expectedWeight: 8,
        satisfiedWeight: 6,
        summary: "2 unresolved: Itemization, Missing order ID.",
        checks: [
          makeCheck("purchase_itemization", "Itemization", "gap", {
            withReason: false,
            weight: 3,
            tier: "essential",
          }),
          makeCheck("order_id", "Missing order ID", "gap", {
            weight: 1,
            tier: "polish",
          }),
          makeCheck("purchase_date", "Date recorded", "satisfied", {
            weight: 2,
            tier: "core",
          }),
        ],
      };
      render(
        <Suspense fallback={null}>
          <QualityCalculation
            entity="purchase"
            entityId={purchaseId}
            breakdown={breakdown}
            envelope={{
              current: {
                assignment: null,
                controls: { kind: "readonly", reason: "computed" },
              },
              result: {
                kind: "live",
                decision: {
                  outcome: { kind: "value", value: 38 },
                  provenance: { kind: "computed" },
                },
              },
            }}
            evaluatedAt="2026-04-01T12:00:00Z"
            revision={12}
            renderFieldWhy={() => null}
          />
        </Suspense>,
        { wrapper: harness.wrapper },
      );
      expect(await screen.findByText("38/100")).toBeTruthy();
      expect(
        screen.getByText(/Essential check open: Itemization — score halved/),
      ).toBeTruthy();
      expect(screen.getByText("75 × ½ = 38")).toBeTruthy();
      expect(
        screen.getAllByText("Essential · 3× weight · halves score if open")
          .length,
      ).toBeGreaterThan(0);
      expect(screen.getAllByText("Core · 2× weight").length).toBeGreaterThan(0);
      expect(screen.getAllByText("Polish · 1× weight").length).toBeGreaterThan(
        0,
      );
    } finally {
      harness.dispose();
    }
  });

  it("renders the server-computed scoreAfterExemption preview in ExceptionControls", () => {
    const harness = createEditorBrowserTestHarness();
    try {
      const orderIdCheck = makeCheck("order_id", "Missing order ID", "gap", {
        weight: 1,
        tier: "polish",
        scoreAfterExemption: 43,
      });
      const lastGapCheck = makeCheck("stated_total", "Order total", "gap", {
        weight: 1,
        tier: "polish",
        scoreAfterExemption: 99,
      });
      const breakdown = {
        score: 38,
        scoreHalved: true,
        passed: 2,
        missing: 2,
        exempt: 0,
        status: "needs_data" as const,
        weightedScore: null,
        scoreCap: null,
        expectedWeight: 8,
        satisfiedWeight: 6,
        summary: "2 unresolved: Itemization, Missing order ID.",
        checks: [orderIdCheck, lastGapCheck],
      };

      const first = render(
        <ExceptionControls
          entityId={purchaseId}
          check={orderIdCheck}
          counts={breakdown}
        />,
        { wrapper: harness.wrapper },
      );
      fireEvent.click(screen.getByRole("button", { name: "Exempt…" }));
      expect(screen.getByText(/After exemption · 43\/100\./)).toBeTruthy();
      first.unmount();

      render(
        <ExceptionControls
          entityId={purchaseId}
          check={lastGapCheck}
          counts={breakdown}
        />,
        { wrapper: harness.wrapper },
      );
      fireEvent.click(screen.getByRole("button", { name: "Exempt…" }));
      expect(screen.getByText(/After exemption · 99\/100\./)).toBeTruthy();
    } finally {
      harness.dispose();
    }
  });
});
