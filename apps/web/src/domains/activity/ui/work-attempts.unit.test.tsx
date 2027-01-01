import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { WorkAttempts } from "./work-attempts";

describe("WorkAttempts", () => {
  it("shows Whole Foods proof requirements without a Run", async () => {
    const harness = createBrowserTestHarness();
    const reset = overrideOperationDispatch(async () => ({
      ok: true,
      data: {
        more: false,
        items: [],
        wholeFoods: [
          {
            purchaseShortcode: "PUR-ABCD",
            expenseShortcode: "EXP-ABCD",
            status: "held",
            message: "Multiple Amazon accounts exist for this member.",
            missingProof: "One Amazon account that placed this order",
          },
        ],
      },
    }));
    try {
      render(<WorkAttempts id="PRD-ABCD" />, { wrapper: harness.wrapper });
      expect(await screen.findByText("Whole Foods via Amazon")).toBeVisible();
      expect(screen.getByRole("link", { name: /Purchase/ })).toHaveAttribute(
        "href",
        expect.stringContaining("PUR-ABCD"),
      );
      expect(screen.getByRole("link", { name: /Item line/ })).toHaveAttribute(
        "href",
        expect.stringContaining("EXP-ABCD"),
      );
      expect(screen.getByText("PUR-ABCD")).toBeVisible();
      expect(screen.getByText("EXP-ABCD")).toBeVisible();
      expect(
        screen.getByText("Multiple Amazon accounts exist for this member."),
      ).toBeVisible();
      expect(
        screen.getByText(/One Amazon account that placed this order/),
      ).toBeVisible();
      expect(
        screen.getByText("No Run attempts recorded for this record."),
      ).toBeVisible();
    } finally {
      reset();
      harness.dispose();
    }
  });

  it("links actual Runs and shows the recorded step, reason, outcome and next trigger", async () => {
    const harness = createBrowserTestHarness();
    const operations: string[] = [];
    const reset = overrideOperationDispatch(async (operation) => {
      operations.push(operation);
      return {
        ok: true,
        data: {
          more: false,
          items: [
            {
              runId: "RUN-ABCD",
              status: "completed",
              at: "2026-12-30T18:00:00.000Z",
              step: "Search order history",
              chrome: "Chrome read the page.",
              why: "A different order justified this shared store visit.",
              outcome: "Order page verified and saved.",
              next: "Waiting for a member decision.",
              nextAt: null,
            },
          ],
        },
      };
    });
    try {
      render(<WorkAttempts id="PUR-ABCD" />, { wrapper: harness.wrapper });
      expect(await screen.findByText("Search order history")).toBeVisible();
      const link = screen.getByRole("link", { name: /Search order history/ });
      expect(link).toHaveAttribute("href", expect.stringContaining("RUN-ABCD"));
      expect(screen.getByText("Chrome read the page.")).toBeVisible();
      expect(
        screen.getByText(
          "A different order justified this shared store visit.",
        ),
      ).toBeVisible();
      expect(screen.getByText("Order page verified and saved.")).toBeVisible();
      expect(screen.getByText("Waiting for a member decision.")).toBeVisible();
      expect(operations).toEqual(["workQueue.attempts"]);
    } finally {
      reset();
      harness.dispose();
    }
  });
});
