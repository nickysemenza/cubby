/**
 * The calendar's layout engine: where each day sits, how a multi-day span
 * breaks across rows, which lane each bar and chip takes, and how many lanes
 * each row can afford. Pure functions over day integers and column indexes; no
 * DOM, no dates, no text measuring. A caller that needs a label's width passes
 * it in as a number of columns (`want`).
 *
 * The Apple client mirrors these functions. Both are pinned by
 * `packages/schemas/golden-vectors/calendar-layout.json`.
 */
import {
  civilOfEpochDay,
  type DayRange,
  type EpochDay,
  startOfWeekEpochDay,
} from "./days";

/** No row stacks deeper than this: a `cap` at or above it is no cap. */
const UNBOUNDED_LANES = 64;

/** Columns in a month row: one per day of the longest month. */
const MONTH_ROW_COLUMNS = 31;

type PlacedCell = {
  /** Null only in a month row's cells past the month's last day, or a continuous grid's trailing cells. */
  day: EpochDay | null;
  row: number;
  col: number;
  /** Render-only padding: outside the range, never read from the server. */
  out: boolean;
};

export type Placement = {
  kind: "weeks" | "months" | "continuous";
  range: DayRange;
  cols: number;
  rows: number;
  /** Row-major, `rows * cols` long. */
  cells: PlacedCell[];
  /** In-range days only. */
  position: ReadonlyMap<EpochDay, PlacedCell>;
};

/**
 * Weeks-aligned rows of `7 * weeksPerRow` columns, Sunday first. The grid
 * starts on the Sunday on or before the range and runs to the end of the last
 * row, so the leading and trailing cells outside the range are `out`.
 */
export function placeWeeks(range: DayRange, weeksPerRow: number): Placement {
  const cols = 7 * weeksPerRow;
  const first = startOfWeekEpochDay(range.start);
  const rows = Math.max(0, Math.ceil((range.end - first) / cols));
  const cells: PlacedCell[] = [];
  const position = new Map<EpochDay, PlacedCell>();
  for (let index = 0; index < rows * cols; index += 1) {
    const day = first + index;
    const out = day < range.start || day >= range.end;
    const cell = { day, row: Math.floor(index / cols), col: index % cols, out };
    cells.push(cell);
    if (!out) position.set(day, cell);
  }
  return { kind: "weeks", range, cols, rows, cells, position };
}

/**
 * One row per calendar month the range touches, 31 columns, a day in the
 * column of its day of month. Cells the range or the month does not reach are
 * `out` with no day.
 */
export function placeMonths(range: DayRange): Placement {
  const cells: PlacedCell[] = [];
  const position = new Map<EpochDay, PlacedCell>();
  let row = 0;
  for (let day = range.start; day < range.end; row += 1) {
    const { year, month } = civilOfEpochDay(day);
    for (let col = 0; col < MONTH_ROW_COLUMNS; col += 1) {
      const civil = day < range.end ? civilOfEpochDay(day) : null;
      const placed =
        civil !== null &&
        civil.year === year &&
        civil.month === month &&
        civil.day === col + 1;
      const cell = { day: placed ? day : null, row, col, out: !placed };
      cells.push(cell);
      if (placed) {
        position.set(day, cell);
        day += 1;
      }
    }
  }
  return {
    kind: "months",
    range,
    cols: MONTH_ROW_COLUMNS,
    rows: row,
    cells,
    position,
  };
}

/**
 * Consecutive days in rows of `cols`, starting at `range.start` with no
 * leading padding and no week alignment. Cells past the range's last day, to
 * complete the last row, are `out` with no day.
 */
export function placeContinuous(range: DayRange, cols: number): Placement {
  const days = Math.max(0, range.end - range.start);
  const rows = cols > 0 ? Math.ceil(days / cols) : 0;
  const cells: PlacedCell[] = [];
  const position = new Map<EpochDay, PlacedCell>();
  for (let index = 0; index < rows * cols; index += 1) {
    const day = range.start + index;
    const placed = day < range.end;
    const cell = {
      day: placed ? day : null,
      row: Math.floor(index / cols),
      col: index % cols,
      out: !placed,
    };
    cells.push(cell);
    if (placed) position.set(day, cell);
  }
  return { kind: "continuous", range, cols, rows, cells, position };
}

export type LayoutSpan = { id: string; start: EpochDay; end: EpochDay };

/** One row's worth of a span: columns `from` up to but not including `to`. */
export type SpanRun = {
  id: string;
  row: number;
  from: number;
  to: number;
  firstDay: EpochDay;
  lastDay: EpochDay;
  /** The span began before this run: it continues from an earlier row or from before the range. */
  clippedStart: boolean;
  /** The span carries on after this run. */
  clippedEnd: boolean;
};

/**
 * Breaks each span into runs of adjacent cells, one per row it crosses, in
 * span order then day order. Days outside the placement's range are dropped.
 */
export function segment(
  spans: readonly LayoutSpan[],
  placement: Placement,
): SpanRun[] {
  const runs: SpanRun[] = [];
  for (const span of spans) {
    const first = runs.length;
    let run: SpanRun | null = null;
    const from = Math.max(span.start, placement.range.start);
    const to = Math.min(span.end, placement.range.end);
    for (let day = from; day < to; day += 1) {
      const cell = placement.position.get(day);
      if (!cell) continue;
      if (run && run.row === cell.row && run.to === cell.col) {
        run.to += 1;
        run.lastDay = day;
        continue;
      }
      run = {
        id: span.id,
        row: cell.row,
        from: cell.col,
        to: cell.col + 1,
        firstDay: day,
        lastDay: day,
        clippedStart: day !== span.start,
        clippedEnd: false,
      };
      runs.push(run);
    }
    for (let index = first; index < runs.length; index += 1) {
      const placed = runs[index];
      if (placed) placed.clippedEnd = placed.lastDay + 1 !== span.end;
    }
  }
  return runs;
}

/** A bar to stack in one row. Higher `priority` takes a lane first. */
export type RowRun = { id: string; from: number; to: number; priority: number };

/** A single-day chip. `want` is its label's width in columns, at least 1. */
export type RowChip = {
  id: string;
  col: number;
  priority: number;
  want: number;
};

export type StackRowOptions = {
  /** Columns a label may not spill into, such as `out` cells. Indexed by column. */
  blocked?: readonly boolean[];
  /** Move a chip whose label is still cut short to a deeper lane with room for more of it. */
  relocate?: boolean;
};

export type StackedRow = {
  /** Lanes in use, counting from the top. */
  used: number;
  /** Items that found no lane under the cap, counted on their first column. */
  overflow: number[];
  /** Input order. `lane` is -1 for an overflowed run. */
  runs: (RowRun & { lane: number })[];
  /** Input order. `lane` is -1 for an overflowed chip; `span` is the columns its label covers. */
  chips: (RowChip & { lane: number; span: number })[];
};

/**
 * Stacks one row. Runs go first, then chips, each in priority order into the
 * first lane with room (first fit). Ties keep runs left to right with the
 * longer run first, and chips left to right; a remaining tie keeps input order.
 * A placed chip then spills its label into the free cells that follow it in
 * its lane. What finds no lane under `cap` is counted per column in `overflow`.
 */
export function stackRow(
  runs: readonly RowRun[],
  chips: readonly RowChip[],
  cols: number,
  cap: number,
  options: StackRowOptions = {},
): StackedRow {
  const blocked = options.blocked ?? [];
  const limit = Math.max(0, Math.min(cap, UNBOUNDED_LANES));
  const lanes: boolean[][] = [];
  const overflow = Array.from({ length: cols }, () => 0);
  const lane = (index: number): boolean[] => {
    while (lanes.length <= index)
      lanes.push(Array.from({ length: cols }, () => false));
    return lanes[index] ?? [];
  };
  const free = (index: number, from: number, to: number) => {
    const taken = lane(index);
    for (let col = from; col < to; col += 1) if (taken[col]) return false;
    return true;
  };
  const mark = (index: number, from: number, to: number, value: boolean) => {
    const taken = lane(index);
    for (let col = from; col < to; col += 1) taken[col] = value;
  };
  const firstFit = (from: number, to: number, start = 0) => {
    for (let index = start; index < limit; index += 1)
      if (free(index, from, to)) return index;
    return -1;
  };
  const bump = (col: number) => {
    if (col >= 0 && col < cols) overflow[col] = (overflow[col] ?? 0) + 1;
  };

  const placedRuns = runs.map((run, index) => ({ ...run, lane: -1, index }));
  const runOrder = [...placedRuns].sort(
    (a, b) =>
      b.priority - a.priority ||
      a.from - b.from ||
      b.to - b.from - (a.to - a.from) ||
      a.index - b.index,
  );
  for (const run of runOrder) {
    run.lane = firstFit(run.from, run.to);
    if (run.lane < 0) bump(run.from);
    else mark(run.lane, run.from, run.to, true);
  }

  const placedChips = chips.map((chip, index) => ({
    ...chip,
    lane: -1,
    span: 1,
    index,
  }));
  const chipOrder = [...placedChips].sort(
    (a, b) => b.priority - a.priority || a.col - b.col || a.index - b.index,
  );
  for (const chip of chipOrder) {
    chip.lane = firstFit(chip.col, chip.col + 1);
    if (chip.lane < 0) bump(chip.col);
    else mark(chip.lane, chip.col, chip.col + 1, true);
  }
  // The widest a chip's label may grow from its own column: inside the row and
  // short of the first blocked column.
  const reach = (chip: RowChip) => {
    let width = 1;
    while (
      width < chip.want &&
      chip.col + width < cols &&
      !blocked[chip.col + width]
    )
      width += 1;
    return width;
  };
  for (const chip of chipOrder) {
    if (chip.lane < 0) continue;
    const widest = reach(chip);
    while (
      chip.span < widest &&
      free(chip.lane, chip.col + chip.span, chip.col + chip.span + 1)
    ) {
      mark(chip.lane, chip.col + chip.span, chip.col + chip.span + 1, true);
      chip.span += 1;
    }
  }
  if (options.relocate) {
    for (const chip of chipOrder) {
      if (chip.lane < 0) continue;
      const widest = reach(chip);
      if (chip.span >= widest) continue;
      const deeper = firstFit(chip.col, chip.col + widest, chip.lane + 1);
      if (deeper < 0) continue;
      mark(chip.lane, chip.col, chip.col + chip.span, false);
      mark(deeper, chip.col, chip.col + widest, true);
      chip.lane = deeper;
      chip.span = widest;
    }
  }

  let used = 0;
  lanes.forEach((taken, index) => {
    if (taken.some(Boolean)) used = index + 1;
  });
  return {
    used,
    overflow,
    runs: placedRuns.map(({ index: _index, ...run }) => run),
    chips: placedChips.map(({ index: _index, ...chip }) => chip),
  };
}

/** What one row asks for: `lanes` it would use uncapped, over a `fixed` height for its header. */
export type RowNeed = { lanes: number; fixed: number };

export type RowSpace = {
  /** Height to share between every row. */
  height: number;
  /** Height of one lane. */
  lanePitch: number;
  /** The cap never drops below this, even when the rows then overflow `height`. */
  minLanes?: number;
};

export type FittedRows = {
  /** Lanes every row may use. */
  cap: number;
  /** One per row; spare height is shared equally. */
  heights: number[];
};

/**
 * Finds the deepest lane cap at which every row fits `available.height`, then
 * shares any height left over equally between the rows.
 */
export function fitRows(
  needs: readonly RowNeed[],
  available: RowSpace,
): FittedRows {
  const { height, lanePitch, minLanes = 0 } = available;
  const heightAt = (need: RowNeed, lanes: number) =>
    need.fixed + Math.min(need.lanes, lanes) * lanePitch;
  const total = (lanes: number) =>
    needs.reduce((sum, need) => sum + heightAt(need, lanes), 0);
  let cap = needs.reduce((deepest, need) => Math.max(deepest, need.lanes), 0);
  while (cap > minLanes && total(cap) > height) cap -= 1;
  const spare =
    needs.length === 0 ? 0 : Math.max(0, height - total(cap)) / needs.length;
  return { cap, heights: needs.map((need) => heightAt(need, cap) + spare) };
}

/** An interval on a continuous axis, such as pixels: `start` up to but not including `end`. */
export type LaneInterval = { id: string; start: number; end: number };

/**
 * First-fit lanes for intervals on one axis, for the Schedule's packed lanes.
 * Earlier starts go first, the longer of two that start together first; a
 * remaining tie keeps input order. Returns each interval's lane in input order.
 */
export function stackIntervals(intervals: readonly LaneInterval[]): {
  lanes: number;
  placed: (LaneInterval & { lane: number })[];
} {
  const ends: number[] = [];
  const placed = intervals.map((interval, index) => ({
    ...interval,
    lane: 0,
    index,
  }));
  const order = [...placed].sort(
    (a, b) => a.start - b.start || b.end - a.end || a.index - b.index,
  );
  for (const interval of order) {
    let lane = ends.findIndex((end) => end <= interval.start);
    if (lane < 0) lane = ends.length;
    ends[lane] = interval.end;
    interval.lane = lane;
  }
  return {
    lanes: ends.length,
    placed: placed.map(({ index: _index, ...interval }) => interval),
  };
}
