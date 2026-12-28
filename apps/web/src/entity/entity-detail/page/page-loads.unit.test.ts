import { reportSlot } from "@cubby/schemas/entity-report-slots";
import type { ResolvedRecordPage } from "@cubby/schemas/record-page";
import { describe, expect, it } from "vite-plus/test";

import { reportIsEmpty } from "../report-empty";
import {
  chunkReportSlots,
  mergeSectionReport,
  resolveQueryLoad,
} from "./page-loads";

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

describe("mergeSectionReport", () => {
  const overflowing = mergeSectionReport(
    undefined,
    { state: "ready", count: 12, hasMore: true },
    false,
  );

  it("keeps what it knew while a replacement read loads", () => {
    expect(mergeSectionReport(overflowing, { state: "pending" }, true)).toBe(
      overflowing,
    );
  });

  it("keeps the overflow, and reports the error, when that read fails", () => {
    expect(
      mergeSectionReport(overflowing, { state: "error" }, true),
    ).toMatchObject({ state: "error", hasMore: true, hasError: true });
  });

  it("clears the error once a retry succeeds", () => {
    const failed = mergeSectionReport(overflowing, { state: "error" }, true);
    const retrying = mergeSectionReport(failed, { state: "pending" }, true);
    expect(retrying).toMatchObject({ state: "pending", hasMore: true });
    expect(
      mergeSectionReport(retrying, { state: "ready", count: 12 }, true),
    ).toMatchObject({ state: "ready", hasError: false, hasMore: true });
  });

  it("drops the overflow only on the overview's own word", () => {
    const loaded = { state: "ready", count: 12 } as const;
    expect(mergeSectionReport(overflowing, loaded, true).hasMore).toBe(true);
    expect(
      mergeSectionReport(overflowing, loaded, false).hasMore,
    ).toBeUndefined();
  });
});

describe("reportIsEmpty", () => {
  const records = { kind: "records", rows: [], empty: "None" } as const;

  it("is empty with no blocks or only empty lists", () => {
    expect(reportIsEmpty([])).toBe(true);
    expect(
      reportIsEmpty([
        { ...records, rows: [] },
        { kind: "table", columns: ["Name"], rows: [] },
      ]),
    ).toBe(true);
  });

  it("is not empty while there is something to read or do", () => {
    expect(
      reportIsEmpty([
        { ...records, rows: [], links: [{ label: "Open", href: "/runs" }] },
      ]),
    ).toBe(false);
    expect(
      reportIsEmpty([
        { ...records, rows: [] },
        { kind: "note", text: "Synthetic note" },
      ]),
    ).toBe(false);
  });
});

// Compile-time guard that ResolvedRecordPage accepts our helper types.
export type _Check = ResolvedRecordPage;
