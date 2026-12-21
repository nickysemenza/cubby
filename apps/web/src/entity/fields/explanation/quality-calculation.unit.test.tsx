import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { ExceptionControls } from "~/entity/fields/field-explanation-exception";

import { QualityCalculation } from "./quality-calculation";

const purchaseId = testShortcode("purchase", "synthetic-essential-preview");

function makeCheck(
  check: string,
  label: string,
  state: "satisfied" | "gap" | "excepted",
  withReason = state === "gap",
) {
  return {
    check,
    label,
    facet: "ledger",
    kind: "missing" as const,
    weight: 1,
    scoreCap: 100,
    state,
    stateLabel: state === "gap" ? "Missing data" : "Satisfied",
    weightLabel: "Check",
    description: `${label} description`,
    exceptionReasons: withReason
      ? [{ reason: "not_issued" as const, label: "Never issued" }]
      : [],
  };
}

describe("QualityCalculation and ExceptionControls with essential checks", () => {
  it("explains score halving when an essential check is open", () => {
    const harness = createEditorBrowserTestHarness();
    try {
      const breakdown = {
        score: 41,
        scoreHalved: true,
        passed: 9,
        missing: 2,
        exempt: 0,
        status: "needs_data" as const,
        weightedScore: null,
        scoreCap: null,
        expectedWeight: 11,
        satisfiedWeight: 9,
        summary: "2 unresolved: Itemization, Missing order ID.",
        checks: [
          makeCheck("purchase_itemization", "Itemization", "gap", false),
          makeCheck("order_id", "Missing order ID", "gap"),
          makeCheck("purchase_date", "Date recorded", "satisfied"),
        ],
      };
      render(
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
                outcome: { kind: "value", value: 41 },
                provenance: { kind: "computed" },
              },
            },
          }}
          evaluatedAt="2026-04-01T12:00:00Z"
          revision={12}
          renderFieldWhy={() => null}
        />,
        { wrapper: harness.wrapper },
      );
      expect(screen.getByText("41/100")).toBeTruthy();
      expect(
        screen.getByText(
          "Score is halved while an essential check is open (Itemization).",
        ),
      ).toBeTruthy();
    } finally {
      harness.dispose();
    }
  });

  it("keeps halving when previewing exemption of a non-essential gap and removes halving when exempting the essential gap", () => {
    const harness = createEditorBrowserTestHarness();
    try {
      const orderIdCheck = makeCheck("order_id", "Missing order ID", "gap");
      const itemizationCheck = makeCheck(
        "purchase_itemization",
        "Itemization",
        "gap",
      );
      const breakdown = {
        score: 41,
        scoreHalved: true,
        passed: 9,
        missing: 2,
        exempt: 0,
        status: "needs_data" as const,
        weightedScore: null,
        scoreCap: null,
        expectedWeight: 11,
        satisfiedWeight: 9,
        summary: "2 unresolved: Itemization, Missing order ID.",
        checks: [itemizationCheck, orderIdCheck],
      };

      // Exempting non-essential `order_id`: `purchase_itemization` remains open -> 45/100 (halved).
      const first = render(
        <ExceptionControls
          entityId={purchaseId}
          check={orderIdCheck}
          counts={breakdown}
        />,
        { wrapper: harness.wrapper },
      );
      fireEvent.click(screen.getByRole("button", { name: "Exempt…" }));
      expect(
        screen.getByText(/After exemption · 45\/100 · 9 of 10/),
      ).toBeTruthy();
      first.unmount();

      // Exempting essential `purchase_itemization`: no essential gap remains -> 90/100 (not halved).
      render(
        <ExceptionControls
          entityId={purchaseId}
          check={itemizationCheck}
          counts={breakdown}
        />,
        { wrapper: harness.wrapper },
      );
      fireEvent.click(screen.getByRole("button", { name: "Exempt…" }));
      expect(
        screen.getByText(/After exemption · 90\/100 · 9 of 10/),
      ).toBeTruthy();
    } finally {
      harness.dispose();
    }
  });
});
