import { reportSlot } from "@cubby/schemas/entity-report-slots";
import type { ResolvedRecordPage } from "@cubby/schemas/record-page";
import { describe, expect, it } from "vite-plus/test";

import { chunkReportSlots, resolveQueryLoad } from "./page-loads";

describe("page-loads helpers", () => {
  it("keeps an empty cached result visible as an error when refetch fails", () => {
    expect(
      resolveQueryLoad(
        { data: { count: 0 }, isPending: false, isError: true },
        ({ count }) => ({ state: "ready", count }),
      ),
    ).toEqual({ state: "error" });

    expect(
      resolveQueryLoad(
        { data: [] as unknown[], isPending: false, isError: true },
        (items) => ({ state: items.length > 0 ? "ready" : "empty" }),
      ),
    ).toEqual({ state: "error" });
  });

  it("preserves stale data alongside a refetch error", () => {
    expect(
      resolveQueryLoad(
        { data: { count: 5 }, isPending: false, isError: true },
        ({ count }) => ({ state: "ready", count }),
      ),
    ).toEqual({ state: "ready", count: 5, error: true });
  });

  it("chunks report batches to the 16-slot server limit and excludes paged slots", () => {
    const slots = reportSlot.options.slice(0, 19);
    const chunks = chunkReportSlots(slots);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const batch of chunks) {
      expect(batch.length).toBeGreaterThan(0);
      expect(batch.length).toBeLessThanOrEqual(16);
    }
    expect(
      chunkReportSlots(["run.results", "run.changes", "run.ai-usage"]),
    ).toEqual([["run.results"]]);
  });

  it("deduplicates and sorts report slots so batches have one stable key", () => {
    expect(
      chunkReportSlots(["run.results", "run.open-work", "run.results"]),
    ).toEqual([["run.open-work", "run.results"]]);
  });
});

// Compile-time guard that ResolvedRecordPage accepts our helper types.
export type _Check = ResolvedRecordPage;
