import { describe, expect, it } from "vite-plus/test";

import vectors from "@cubby/schemas/golden-vectors/calendar-layout.json";
import { type DayRange, epochDayOf, plainDateOfEpochDay } from "./days";
import {
  fitRows,
  placeContinuous,
  placeMonths,
  placeWeeks,
  type Placement,
  segment,
  stackIntervals,
  stackRow,
} from "./layout";

const rangeOf = (range: { start: string; end: string }): DayRange => ({
  start: epochDayOf(range.start),
  end: epochDayOf(range.end),
});

/** The golden `grid`: a date, `~date` for padding, or "" for a cell with no day. */
const gridOf = (placement: Placement) =>
  Array.from({ length: placement.rows }, (_, row) =>
    placement.cells
      .filter((cell) => cell.row === row)
      .map((cell) =>
        cell.day === null
          ? ""
          : `${cell.out ? "~" : ""}${plainDateOfEpochDay(cell.day)}`,
      ),
  );

it("round-trips four-digit years below 100", () => {
  expect(plainDateOfEpochDay(epochDayOf("0099-01-01"))).toBe("0099-01-01");
});

describe("calendar layout golden vectors", () => {
  it.each(vectors.placeWeeks)("placeWeeks: $name", (vector) => {
    const placement = placeWeeks(rangeOf(vector.range), vector.weeksPerRow);
    expect({
      cols: placement.cols,
      rows: placement.rows,
      grid: gridOf(placement),
    }).toEqual({ cols: vector.cols, rows: vector.rows, grid: vector.grid });
    expect(placement.position.size).toBe(
      placement.range.end - placement.range.start,
    );
  });

  it.each(vectors.placeMonths)("placeMonths: $name", (vector) => {
    const placement = placeMonths(rangeOf(vector.range));
    expect({
      cols: placement.cols,
      rows: placement.rows,
      grid: gridOf(placement),
    }).toEqual({ cols: vector.cols, rows: vector.rows, grid: vector.grid });
  });

  it.each(vectors.segment)("segment: $name", (vector) => {
    const range = rangeOf(vector.placement.range);
    const placement =
      vector.placement.kind === "weeks"
        ? placeWeeks(range, vector.placement.weeksPerRow ?? 1)
        : placeMonths(range);
    const runs = segment(
      vector.spans.map((span) => ({
        id: span.id,
        start: epochDayOf(span.start),
        end: epochDayOf(span.end),
      })),
      placement,
    );
    expect(
      runs.map((run) => ({
        ...run,
        firstDay: plainDateOfEpochDay(run.firstDay),
        lastDay: plainDateOfEpochDay(run.lastDay),
      })),
    ).toEqual(vector.runs);
  });

  it.each(vectors.placeContinuous)("placeContinuous: $name", (vector) => {
    const placement = placeContinuous(rangeOf(vector.range), vector.cols);
    expect({
      kind: placement.kind,
      cols: placement.cols,
      rows: placement.rows,
      grid: gridOf(placement),
    }).toEqual({
      kind: "continuous",
      cols: vector.cols,
      rows: vector.rows,
      grid: vector.grid,
    });
    expect(placement.position.size).toBe(
      placement.range.end - placement.range.start,
    );
  });

  it.each(vectors.segmentContinuous)("segmentContinuous: $name", (vector) => {
    const placement = placeContinuous(
      rangeOf(vector.placement.range),
      vector.placement.cols,
    );
    const runs = segment(
      vector.spans.map((span) => ({
        id: span.id,
        start: epochDayOf(span.start),
        end: epochDayOf(span.end),
      })),
      placement,
    );
    expect(
      runs.map((run) => ({
        ...run,
        firstDay: plainDateOfEpochDay(run.firstDay),
        lastDay: plainDateOfEpochDay(run.lastDay),
      })),
    ).toEqual(vector.runs);
  });

  it.each(vectors.stackRow)("stackRow: $name", (vector) => {
    const runs = structuredClone(vector.runs);
    const chips = structuredClone(vector.chips);
    const stacked = stackRow(runs, chips, vector.cols, vector.cap, {
      blocked: vector.blocked,
      relocate: vector.relocate,
    });
    expect({
      used: stacked.used,
      overflow: stacked.overflow,
      runs: stacked.runs.map(({ id, lane }) => ({ id, lane })),
      chips: stacked.chips.map(({ id, lane, span }) => ({ id, lane, span })),
    }).toEqual(vector.expect);
    // Inputs are read, never written.
    expect(runs).toEqual(vector.runs);
    expect(chips).toEqual(vector.chips);
  });

  it.each(vectors.fitRows)("fitRows: $name", (vector) => {
    expect(fitRows(vector.needs, vector.available)).toEqual(vector.expect);
  });

  it.each(vectors.stackIntervals)("stackIntervals: $name", (vector) => {
    const stacked = stackIntervals(vector.intervals);
    expect({
      lanes: stacked.lanes,
      placed: stacked.placed.map(({ id, lane }) => ({ id, lane })),
    }).toEqual(vector.expect);
  });
});

describe("placeContinuous", () => {
  it("places nothing for an empty range", () => {
    const day = epochDayOf("2026-12-14");
    const placement = placeContinuous({ start: day, end: day }, 25);
    expect(placement).toMatchObject({ rows: 0, cells: [] });
  });

  it("never pads before the first day", () => {
    const placement = placeContinuous(
      rangeOf({ start: "2026-12-16", end: "2026-12-20" }),
      7,
    );
    expect(placement.cells[0]).toEqual({
      day: epochDayOf("2026-12-16"),
      row: 0,
      col: 0,
      out: false,
    });
    expect(placement.cells.filter((cell) => cell.out)).toHaveLength(3);
    expect(
      placement.cells.filter((cell) => cell.out).every((c) => c.day === null),
    ).toBe(true);
  });
});
