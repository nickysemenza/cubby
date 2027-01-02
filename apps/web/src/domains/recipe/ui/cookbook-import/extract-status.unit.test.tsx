import type { Progress } from "@cubby/recipebridge/cookbook";
import { cookbookRunReportSchema } from "@cubby/schemas/cookbook";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { FAST_MODEL } from "@cubby/schemas/values/ai/models";
import { cleanup, render, screen } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  deriveExtractStages,
  ExtractProgressPanel,
  ExtractStageStrip,
  ImportStageStrip,
} from "./extract-status";
import type { Book, ExtractLiveState } from "./types";

const SYNTHETIC_RUN_ID = parseShortcodeFor("run", "RUN-CBK2");

function makeBook(overrides: Partial<Book> = {}): Book {
  return {
    source: "synthetic.epub",
    name: "Synthetic Cookbook",
    sourceKind: "epub",
    selected: new Set(),
    results: new Map(),
    photos: new Map(),
    photoPreviewUrls: new Map(),
    extract: { status: "opened" },
    expanded: true,
    ...overrides,
  };
}

function makeLive(overrides: Partial<ExtractLiveState> = {}): ExtractLiveState {
  return {
    startingRun: false,
    activeStage: "triage",
    triage: { done: 0, total: 12, inFlight: 0 },
    images: { done: 0, total: 0, inFlight: 0 },
    extractProgress: null,
    progress: null,
    ...overrides,
  };
}

const sampleExtractProgress: Progress = {
  phase: "extract",
  done: 5,
  total: 19,
  in_flight: 4,
  failed: 0,
  cached: 1,
  recipes_so_far: 18,
  cost_so_far_usd: 0.042,
  elapsed_ms: 14_000,
  eta: {
    remaining_low_ms: 30_000,
    remaining_high_ms: 60_000,
    projected_cost_usd: 0.12,
  },
  active_models: [FAST_MODEL],
};

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  cleanup();
  harness.dispose();
});

describe("cookbook extract stage strip and live progress", () => {
  it("transitions stages cleanly from opening -> opened -> triage -> extract -> images -> ready", () => {
    const opening = deriveExtractStages(
      makeBook({ extract: { status: "opening" } }),
    );
    expect(opening.map((s) => `${s.key}:${s.state}`)).toEqual([
      "open:active",
      "triage:pending",
      "extract:pending",
      "images:pending",
      "ready:pending",
    ]);

    const opened = deriveExtractStages(
      makeBook({ extract: { status: "opened" } }),
    );
    expect(opened.map((s) => `${s.key}:${s.state}`)).toEqual([
      "open:completed",
      "triage:pending",
      "extract:pending",
      "images:pending",
      "ready:pending",
    ]);

    const triaging = deriveExtractStages(
      makeBook({
        runId: SYNTHETIC_RUN_ID,
        extract: {
          status: "extracting",
          live: makeLive({
            activeStage: "triage",
            triage: { done: 4, total: 12, inFlight: 2 },
          }),
        },
      }),
    );
    expect(triaging.map((s) => `${s.key}:${s.state}`)).toEqual([
      "open:completed",
      "triage:active",
      "extract:pending",
      "images:pending",
      "ready:pending",
    ]);
    expect(triaging[1]?.detail).toBe("4/12");

    const extracting = deriveExtractStages(
      makeBook({
        runId: SYNTHETIC_RUN_ID,
        extract: {
          status: "extracting",
          live: makeLive({
            activeStage: "extract",
            triage: { done: 12, total: 12, inFlight: 0 },
            extractProgress: sampleExtractProgress,
            progress: sampleExtractProgress,
          }),
        },
      }),
    );
    expect(extracting.map((s) => `${s.key}:${s.state}`)).toEqual([
      "open:completed",
      "triage:completed",
      "extract:active",
      "images:pending",
      "ready:pending",
    ]);
    expect(extracting[2]?.detail).toBe("5/19");

    const images = deriveExtractStages(
      makeBook({
        runId: SYNTHETIC_RUN_ID,
        extract: {
          status: "extracting",
          live: makeLive({
            activeStage: "images",
            triage: { done: 12, total: 12, inFlight: 0 },
            images: { done: 3, total: 7, inFlight: 2 },
            extractProgress: { ...sampleExtractProgress, done: 19 },
            progress: sampleExtractProgress,
          }),
        },
      }),
    );
    expect(images.map((s) => `${s.key}:${s.state}`)).toEqual([
      "open:completed",
      "triage:completed",
      "extract:completed",
      "images:active",
      "ready:pending",
    ]);
    expect(images[3]?.detail).toBe("3/7");

    const ready = deriveExtractStages(
      makeBook({
        runId: SYNTHETIC_RUN_ID,
        extract: { status: "ready" },
      }),
    );
    expect(ready.map((s) => `${s.key}:${s.state}`)).toEqual([
      "open:completed",
      "triage:completed",
      "extract:completed",
      "images:completed",
      "ready:completed",
    ]);
  });

  it("marks extract and ready as errors when a completed run reports a failed chunk", () => {
    const report = cookbookRunReportSchema.parse({
      run_id: "synthetic",
      started_at: "2026-01-01T00:00:00Z",
      finished_at: "2026-01-01T00:00:01Z",
      chunks: [{ id: "chunk-1", status: "failed" }],
      crosscheck: { nav_titles: 0, matched: 0 },
      wall_ms: 1000,
      incomplete: true,
      cancelled: false,
      total_cost_usd: 0,
      cost_complete: true,
    });
    const stages = deriveExtractStages(
      makeBook({ report, extract: { status: "ready" } }),
    );
    expect(
      stages.filter(({ key }) => key === "extract" || key === "ready"),
    ).toMatchObject([
      { key: "extract", state: "error", detail: "1 failed" },
      { key: "ready", state: "error", detail: "1 failed" },
    ]);
  });

  it("marks extract and ready as errors when extraction throws", () => {
    const errored = deriveExtractStages(
      makeBook({
        runId: SYNTHETIC_RUN_ID,
        extract: {
          status: "error",
          message: "Gateway unavailable",
          failedStage: "extract",
        },
      }),
    );
    expect(errored.map((s) => `${s.key}:${s.state}`)).toEqual([
      "open:completed",
      "triage:completed",
      "extract:error",
      "images:pending",
      "ready:error",
    ]);
  });

  it("renders the clickable RUN-… pill alongside the horizontal stage strip", () => {
    render(
      <ExtractStageStrip
        book={makeBook({
          runId: SYNTHETIC_RUN_ID,
          extract: {
            status: "extracting",
            live: makeLive({
              activeStage: "triage",
              triage: { done: 3, total: 12, inFlight: 1 },
            }),
          },
        })}
      />,
      { wrapper: harness.wrapper },
    );

    const runLink = screen.getByRole("link", { name: "Extraction run" });
    expect(runLink.getAttribute("href")).toBe(`/runs/${SYNTHETIC_RUN_ID}`);
    expect(runLink.textContent).toContain(SYNTHETIC_RUN_ID);
    expect(screen.getByText("Triage")).toBeTruthy();
    expect(screen.getByText("3/12")).toBeTruthy();
  });

  it("never renders the dead 'Starting…' state during run startup or triage", () => {
    const { rerender } = render(
      <ExtractProgressPanel
        live={makeLive({ startingRun: true })}
        onCancel={vi.fn()}
      />,
      { wrapper: harness.wrapper },
    );
    expect(screen.getByText("Starting run…")).toBeTruthy();
    expect(screen.queryByText("Starting…")).toBeNull();

    rerender(
      <ExtractProgressPanel
        live={makeLive({
          startingRun: false,
          activeStage: "triage",
          triage: { done: 2, total: 10, inFlight: 2 },
        })}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByText("2 / 10")).toBeTruthy();
    expect(screen.getByText("triage · 2 in flight")).toBeTruthy();
  });

  it("keeps Photos step active while importStage is 'photos' before photoProgress starts", () => {
    render(
      <ImportStageStrip
        book={makeBook({
          importStage: "photos",
          importProgress: undefined,
          photoProgress: undefined,
          results: new Map([["r1", { status: "done", id: "RCP-SYN1" }]]),
        })}
      />,
      { wrapper: harness.wrapper },
    );
    const items = Array.from(
      screen
        .getByRole("list", { name: "Import stages" })
        .querySelectorAll("li"),
    );
    expect(
      items.map(
        (li) =>
          `${li.getAttribute("data-stage")}:${li.getAttribute("data-stage-state")}`,
      ),
    ).toEqual([
      "save:completed",
      "import:completed",
      "photos:active",
      "imported:pending",
    ]);
  });
});
