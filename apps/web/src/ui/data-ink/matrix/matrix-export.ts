import { formatCount } from "~/lib/number-format";

import type { FlattenedMatrixRow } from "./matrix-tree";

export type MatrixValueMode = "raw" | "row-pct" | "col-pct";

export interface MatrixColumnSort {
  columnKey: string;
  direction: "desc" | "asc";
}

/** Format a cell's share of its row or column total. */
export function formatSharePercent(value: number, total: number): string {
  const denom = Math.abs(total);
  if (!Number.isFinite(value) || !Number.isFinite(denom) || denom === 0) {
    return "—";
  }
  const pct = (value / denom) * 100;
  const absPct = Math.abs(pct);
  if (absPct === 0) return "0%";
  if (absPct < 0.5) return pct < 0 ? ">-1%" : "<1%";
  return `${pct < 0 ? "-" : ""}${Math.round(absPct)}%`;
}

/**
 * Compact whole-dollar currency for dense matrix cells so angled columns stay
 * ~38px wide without losing exact values in tooltips and TSV exports.
 * Omits the repeated `$` prefix by default (declare currency once in the
 * matrix readout pill, sticky Total column, and footer label).
 * Sub-`$0.50` non-zero amounts render `<1` / `−<1` (`<$1` / `−<$1` with symbol)
 * so they never masquerade as zero.
 */
export function formatCompactMatrixCurrency(
  amount: number,
  options?: { showSymbol?: boolean },
): string {
  if (!Number.isFinite(amount)) return "—";
  const prefix = options?.showSymbol ? "$" : "";
  const abs = Math.abs(amount);
  if (abs === 0) return `${prefix}0`;
  const sign = amount < 0 ? "−" : "";
  if (abs < 0.5) return `${sign}${prefix === "$" ? "<$" : "<"}1`;
  if (abs >= 999_500) {
    const tenthsM = Math.round(abs / 100_000);
    const label =
      tenthsM >= 100
        ? Math.round(abs / 1_000_000).toString()
        : formatCount(tenthsM / 10, 1);
    return `${sign}${prefix}${label}M`;
  }
  if (abs >= 9_950) {
    return `${sign}${prefix}${Math.round(abs / 1_000)}k`;
  }
  if (abs >= 999.5) {
    const tenthsK = Math.round(abs / 100);
    return `${sign}${prefix}${formatCount(tenthsK / 10, 1)}k`;
  }
  return `${sign}${prefix}${Math.round(abs)}`;
}

function escapeTsvField(value: string): string {
  if (/[\t\r\n"]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/**
 * Serialize a matrix's currently visible rows, columns, and optional footer
 * into tab-separated values that paste cleanly into Sheets, Numbers, or Excel.
 */
export function buildMatrixTsv(input: {
  cornerLabel: string;
  leadingHeaders: readonly string[];
  columnHeaders: readonly string[];
  rows: readonly {
    depth: number;
    label: string;
    leadingValues: readonly string[];
    cellValues: readonly string[];
  }[];
  footerRows?: readonly {
    label: string;
    leadingValues: readonly string[];
    cellValues: readonly string[];
  }[];
}): string {
  const lines: string[] = [];
  lines.push(
    [input.cornerLabel, ...input.leadingHeaders, ...input.columnHeaders]
      .map(escapeTsvField)
      .join("\t"),
  );

  for (const row of input.rows) {
    const indent = row.depth > 0 ? "  ".repeat(row.depth) : "";
    lines.push(
      [`${indent}${row.label}`, ...row.leadingValues, ...row.cellValues]
        .map(escapeTsvField)
        .join("\t"),
    );
  }

  for (const foot of input.footerRows ?? []) {
    lines.push(
      [foot.label, ...foot.leadingValues, ...foot.cellValues]
        .map(escapeTsvField)
        .join("\t"),
    );
  }

  return lines.join("\n");
}

/**
 * Reorder already-flattened visible tree rows by a numeric score while keeping
 * every child block attached directly underneath its parent row.
 */
export function sortFlattenedMatrixRows<T>(
  rows: readonly FlattenedMatrixRow<T>[],
  getScore: (row: FlattenedMatrixRow<T>) => number | null,
  direction: "desc" | "asc",
): FlattenedMatrixRow<T>[] {
  if (rows.length <= 1) return [...rows];

  interface SubtreeBlock {
    row: FlattenedMatrixRow<T>;
    children: SubtreeBlock[];
    index: number;
  }

  const roots: SubtreeBlock[] = [];
  const stack: SubtreeBlock[] = [];

  rows.forEach((row, index) => {
    const block: SubtreeBlock = { row, children: [], index };
    while (
      stack.length > 0 &&
      stack[stack.length - 1]!.row.depth >= row.depth
    ) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(block);
    else roots.push(block);
    stack.push(block);
  });

  const compareBlocks = (a: SubtreeBlock, b: SubtreeBlock): number => {
    const aVal = getScore(a.row);
    const bVal = getScore(b.row);
    const aHas = aVal !== null && Number.isFinite(aVal);
    const bHas = bVal !== null && Number.isFinite(bVal);
    if (aHas !== bHas) return aHas ? -1 : 1;
    if (aHas && bHas && aVal !== bVal) {
      return direction === "desc" ? bVal - aVal : aVal - bVal;
    }
    return a.index - b.index;
  };

  const out: FlattenedMatrixRow<T>[] = [];
  const emit = (blocks: SubtreeBlock[]) => {
    const ordered = blocks.toSorted(compareBlocks);
    for (const block of ordered) {
      out.push(block.row);
      if (block.children.length > 0) emit(block.children);
    }
  };
  emit(roots);
  return out;
}
