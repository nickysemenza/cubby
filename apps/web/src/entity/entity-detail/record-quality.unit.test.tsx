import type { DataQuality } from "@cubby/schemas/data-quality";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  recordCheckCount,
  RecordHeaderScore,
  recordScoreReason,
} from "./record-quality";

const baseQuality = (overrides: Partial<DataQuality> = {}): DataQuality => ({
  status: "complete",
  passed: 0,
  missing: 0,
  exempt: 0,
  score: null,
  blankReason: null,
  facets: [],
  gaps: [],
  exceptions: [],
  relatedGaps: [],
  relatedExceptions: [],
  ...overrides,
});

describe("recordScoreReason", () => {
  it.each([
    { reason: "not_checked" as const, expected: "Not checked" },
    { reason: "failed" as const, expected: "Failed" },
    { reason: "waiting" as const, expected: "Waiting" },
    { reason: "nothing_to_check" as const, expected: "Nothing to check" },
    { reason: "all_exempt" as const, expected: "All exempt" },
  ])("maps blankReason $reason to $expected", ({ reason, expected }) => {
    expect(
      recordScoreReason(
        "imageJob",
        {},
        baseQuality({ status: "not_assessed", blankReason: reason }),
      ),
    ).toBe(expected);
  });

  it("shows Run status and progress when a Run score is blank", () => {
    expect(
      recordScoreReason(
        "run",
        {
          status: "failed",
          progressMeter: {
            done: 4,
            failed: 1,
            active: 0,
            stalled: 0,
            queued: 0,
            total: 5,
            unit: "orders",
          },
        },
        baseQuality({ status: "defect", blankReason: "failed" }),
      ),
    ).toBe("Failed · 4 of 5 orders completed");

    expect(
      recordScoreReason(
        "run",
        {
          status: "running",
          progressMeter: {
            done: 2,
            failed: 0,
            active: 1,
            stalled: 1,
            queued: 0,
            total: 4,
            unit: "photos",
          },
        },
        baseQuality({ status: "not_assessed", blankReason: "not_checked" }),
      ),
    ).toBe("Stalled · 2 of 4 photos completed");

    expect(
      recordScoreReason(
        "run",
        { status: "completed" },
        baseQuality({ status: "defect", blankReason: "failed" }),
      ),
    ).toBe("Failed");

    expect(
      recordScoreReason(
        "run",
        { status: "completed" },
        baseQuality({ status: "not_assessed", blankReason: "not_checked" }),
      ),
    ).toBe("Not checked");
  });

  it("prefers server blankSummary over local Run status and progress counts", () => {
    expect(
      recordScoreReason(
        "run",
        {
          status: "failed",
          progressMeter: {
            done: 5,
            failed: 0,
            active: 0,
            stalled: 0,
            queued: 0,
            total: 5,
            unit: "emails",
          },
        },
        baseQuality({
          status: "defect",
          score: null,
          blankReason: "failed",
          blankSummary: "Failed · 4 of 5 saved",
        }),
      ),
    ).toBe("Failed · 4 of 5 saved");

    expect(
      recordScoreReason(
        "run",
        { status: "running" },
        baseQuality({
          status: "not_assessed",
          score: null,
          blankReason: "waiting",
          blankSummary: "Waiting · 2 of 5 saved",
        }),
      ),
    ).toBe("Waiting · 2 of 5 saved");

    expect(
      recordScoreReason(
        "run",
        {
          status: "running",
          progressMeter: {
            done: 2,
            failed: 0,
            active: 1,
            stalled: 1,
            queued: 0,
            total: 4,
            unit: "emails",
          },
        },
        baseQuality({
          status: "not_assessed",
          score: null,
          blankReason: "failed",
          blankSummary: "Stalled · 1 of 4 saved",
        }),
      ),
    ).toBe("Stalled · 1 of 4 saved");

    expect(
      recordScoreReason(
        "run",
        { status: "completed" },
        baseQuality({
          status: "defect",
          score: null,
          blankReason: "failed",
          blankSummary: "Failed · 4 of 5 saved",
        }),
      ),
    ).toBe("Failed · 4 of 5 saved");

    expect(
      recordScoreReason(
        "run",
        { status: "failed" },
        baseQuality({
          status: "defect",
          score: null,
          blankReason: "failed",
          blankSummary: "   ",
        }),
      ),
    ).toBe("Failed");
  });

  it("falls back to Nothing to check for unscored entities", () => {
    expect(recordScoreReason("usda-food", {}, null)).toBe("Nothing to check");
  });
});

describe("recordCheckCount", () => {
  it("counts assessed checks plus open defects on ordinary entities without double-counting problem-only system types", () => {
    expect(
      recordCheckCount(
        "purchase",
        baseQuality({
          status: "defect",
          passed: 3,
          missing: 1,
          exempt: 1,
          score: 60,
          gaps: [
            {
              check: "purchase_reconciliation",
              facet: "integrity",
              kind: "defect",
              targetType: "purchase",
              targetId: "PUR-TEST",
              message: "Totals differ.",
            },
          ],
        }),
      ),
    ).toBe(6);

    expect(
      recordCheckCount(
        "device",
        baseQuality({
          status: "defect",
          passed: 0,
          missing: 1,
          exempt: 0,
          score: null,
          blankReason: "failed",
          gaps: [
            {
              check: "device_sync_error",
              facet: "integrity",
              kind: "defect",
              targetType: "device",
              targetId: "DEV-TEST",
              message: "Sync failed.",
            },
          ],
        }),
      ),
    ).toBe(1);

    expect(recordCheckCount("usda-food", null)).toBeUndefined();
  });
});

describe("RecordHeaderScore", () => {
  it("renders score and summary for scored records and opens Checklist on click", () => {
    const onOpen = vi.fn();
    render(
      <RecordHeaderScore
        entity="purchase"
        record={{}}
        quality={baseQuality({
          status: "needs_data",
          passed: 4,
          missing: 1,
          exempt: 1,
          score: 82,
          earnedWeight: 8,
          totalWeight: 10,
        })}
        onOpen={onOpen}
      />,
    );
    const button = screen.getByRole("button", {
      name: /Open Checklist · 82 of 100 · 1 missing · 1 exempt/u,
    });
    expect(button.textContent).toContain("82 of 100");
    expect(button.textContent).toContain("1 missing · 1 exempt");
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("does not double-count a problem-only system failure as missing", () => {
    render(
      <RecordHeaderScore
        entity="device"
        record={{}}
        quality={baseQuality({
          status: "defect",
          passed: 0,
          missing: 1,
          exempt: 0,
          score: null,
          blankReason: "failed",
          gaps: [
            {
              check: "device_sync_error",
              facet: "integrity",
              kind: "defect",
              targetType: "device",
              targetId: "DEV-TEST",
              message: "Sync failed.",
            },
          ],
        })}
        onOpen={() => {}}
      />,
    );
    const button = screen.getByRole("button", {
      name: /Open Checklist · Failed · 1 problem/u,
    });
    expect(button.textContent).toContain("Failed");
    expect(button.textContent).toContain("1 problem");
    expect(button.textContent).not.toContain("1 missing");
  });

  it("shows Waiting for an unfinished imageJob and 100 of 100 for a clean system type", () => {
    const { rerender } = render(
      <RecordHeaderScore
        entity="imageJob"
        record={{}}
        quality={baseQuality({
          status: "not_assessed",
          score: null,
          blankReason: "waiting",
        })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("Waiting")).toBeVisible();

    rerender(
      <RecordHeaderScore
        entity="device"
        record={{}}
        quality={baseQuality({
          status: "complete",
          passed: 1,
          missing: 0,
          exempt: 0,
          score: 100,
          earnedWeight: 0,
          totalWeight: 0,
        })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("100 of 100")).toBeVisible();
    expect(screen.getByText("All checked")).toBeVisible();
  });

  it("hides a stale 100 score on problem-only system types and Runs until fresh", () => {
    const staleEnvelope = {
      current: {
        assignment: null,
        controls: { kind: "readonly" as const, reason: "computed" as const },
      },
      result: {
        kind: "cached" as const,
        decision: {
          outcome: { kind: "value" as const, value: { score: 100 } },
          provenance: { kind: "computed" as const },
        },
        computedAt: "2027-01-01T10:00:00.000Z",
        freshness: "stale" as const,
      },
    };
    const { rerender } = render(
      <RecordHeaderScore
        entity="device"
        record={{ fields: { dataQuality: staleEnvelope } }}
        quality={baseQuality({
          status: "complete",
          passed: 1,
          missing: 0,
          exempt: 0,
          score: 100,
          earnedWeight: 0,
          totalWeight: 0,
        })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("Updating")).toBeVisible();
    expect(screen.queryByText("100 of 100")).toBeNull();
    expect(screen.queryByText("All checked")).toBeNull();

    rerender(
      <RecordHeaderScore
        entity="run"
        record={{
          status: "completed",
          fields: { dataQuality: staleEnvelope },
        }}
        quality={baseQuality({
          status: "complete",
          passed: 1,
          missing: 0,
          exempt: 0,
          score: 100,
          earnedWeight: 0,
          totalWeight: 0,
        })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("Updating")).toBeVisible();
    expect(screen.queryByText("100 of 100")).toBeNull();

    rerender(
      <RecordHeaderScore
        entity="run"
        record={{ status: "running" }}
        quality={baseQuality({
          status: "complete",
          passed: 1,
          missing: 0,
          exempt: 0,
          score: 100,
          earnedWeight: 0,
          totalWeight: 0,
        })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("Running")).toBeVisible();
    expect(screen.queryByText("100 of 100")).toBeNull();
  });

  it("renders server blankSummary verbatim in the Run header for failed, waiting, stalled, and partial Runs", () => {
    const { rerender } = render(
      <RecordHeaderScore
        entity="run"
        record={{
          status: "failed",
          progressMeter: {
            done: 5,
            failed: 0,
            active: 0,
            stalled: 0,
            queued: 0,
            total: 5,
            unit: "emails",
          },
        }}
        quality={baseQuality({
          status: "defect",
          score: null,
          blankReason: "failed",
          blankSummary: "Failed · 4 of 5 saved",
        })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("Failed · 4 of 5 saved")).toBeVisible();
    expect(screen.queryByText(/5 of 5 emails completed/u)).toBeNull();

    rerender(
      <RecordHeaderScore
        entity="run"
        record={{ status: "running" }}
        quality={baseQuality({
          status: "not_assessed",
          score: null,
          blankReason: "waiting",
          blankSummary: "Waiting · 2 of 5 saved",
        })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("Waiting · 2 of 5 saved")).toBeVisible();

    rerender(
      <RecordHeaderScore
        entity="run"
        record={{ status: "running" }}
        quality={baseQuality({
          status: "not_assessed",
          score: null,
          blankReason: "failed",
          blankSummary: "Stalled · 1 of 4 saved",
        })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("Stalled · 1 of 4 saved")).toBeVisible();

    rerender(
      <RecordHeaderScore
        entity="run"
        record={{ status: "completed" }}
        quality={baseQuality({
          status: "defect",
          score: null,
          blankReason: "failed",
          blankSummary: "Failed · 4 of 5 saved",
        })}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText("Failed · 4 of 5 saved")).toBeVisible();
  });
});
