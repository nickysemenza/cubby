import type {
  PlotBucket,
  PlotGroupBy,
  PlotQueryOutput,
  PlotSeriesOut,
  PlotUnit,
} from "@cubby/schemas/plot";

import { toggleInSet } from "~/lib/toggle-in-set";

export type PlotLedgerSortColumn = "label" | "total" | `bucket:${string}`;

export interface PlotLedgerSort {
  column: PlotLedgerSortColumn;
  direction: "asc" | "desc";
}

/** Serializable ledger view state suitable for controlled props or URL sharing. */
export interface PlotLedgerState {
  columnPage?: number;
  periodOrder?: "asc" | "desc";
  expandedKeys: readonly string[];
  sort: PlotLedgerSort | null;
  search: string;
  flipped: boolean;
  heat: boolean;
  page: number;
  selectedKey: string | null;
}

export const DEFAULT_PLOT_LEDGER_STATE: PlotLedgerState = {
  expandedKeys: [],
  sort: null,
  search: "",
  flipped: false,
  heat: false,
  page: 0,
  selectedKey: null,
};

export type PlotLedgerPathSegment = NonNullable<PlotSeriesOut["path"]>[number];

export interface PlotLedgerNode {
  /** Stable key across sorts, searches, axis flips, and data refreshes. */
  key: string;
  requestId: string;
  label: string;
  dimension: PlotGroupBy | null;
  depth: number;
  path: readonly PlotLedgerPathSegment[];
  /** Server-supplied series (leaf or prefix subtotal), or null for synthetic parents. */
  series: PlotSeriesOut | null;
  values: readonly (number | null)[];
  compareValues: readonly (number | null)[] | null;
  total: number | null;
  compareTotal: number | null;
  unit: PlotUnit;
  additive: boolean;
  role: PlotSeriesOut["role"];
  rank: number;
  emoji: string | null;
  count: number | null;
  countNoun: readonly [string, string];
  children: PlotLedgerNode[];
  /** True when this parent row carries a server-supplied subtotal series. */
  isSubtotalFromServer: boolean;
}

export interface PlotLedgerTree {
  roots: PlotLedgerNode[];
  /** Server-supplied grand total rollups (empty when multi-request or ungrouped). */
  grandTotals: PlotSeriesOut[];
  dimensions: PlotGroupBy[];
  hasHierarchy: boolean;
  hasCompare: boolean;
  singleUnit: boolean;
  primaryUnit: PlotUnit | null;
}

export interface FlatLedgerRow {
  node: PlotLedgerNode;
  depth: number;
  hasChildren: boolean;
  isExpanded: boolean;
  parentKey: string | null;
  matchedDirect: boolean;
}

export interface LedgerHeatScale {
  maxAbs: number;
  min: number;
  max: number;
}

export interface PaginatedSlice<T> {
  items: readonly T[];
  page: number;
  pageCount: number;
  totalRows: number;
  startIndex: number;
  endIndex: number;
}

export interface IndexedPlotBucket {
  bucket: PlotBucket;
  index: number;
}

/** Stable hierarchical node key for a `(requestId, path)` prefix. */
export function pathNodeKey(
  requestId: string,
  path: readonly PlotLedgerPathSegment[],
): string {
  return JSON.stringify([
    requestId,
    ...path.map((segment) => [segment.dimension, segment.key]),
  ]);
}

/** Stable selection key for a row or a specific `(row, bucket)` cell. */
export function ledgerCellKey(
  rowKey: string,
  bucketKey?: string | null,
): string {
  return bucketKey ? `${rowKey}@@${bucketKey}` : rowKey;
}

function isGrandTotalRollup(series: PlotSeriesOut): boolean {
  return series.role === "rollup" && (!series.path || series.path.length === 0);
}

function emptyValues(bucketCount: number): (number | null)[] {
  return Array.from({ length: bucketCount }, () => null);
}

/**
 * Sum strictly additive, same-unit children when a synthetic parent has no
 * server-supplied subtotal. Preserves `null` when every child in a bucket is
 * `null` (never fabricates zero), and returns null arrays whenever any child is
 * non-additive or units differ.
 */
function deriveAdditiveParentMetrics(
  children: readonly PlotLedgerNode[],
  bucketCount: number,
): {
  values: (number | null)[];
  compareValues: (number | null)[] | null;
  total: number | null;
  compareTotal: number | null;
  additive: boolean;
} {
  const firstChild = children[0];
  if (!firstChild) {
    return {
      values: emptyValues(bucketCount),
      compareValues: null,
      total: null,
      compareTotal: null,
      additive: false,
    };
  }
  const unit = firstChild.unit;
  const canSum = children.every(
    (child) => child.additive && child.unit === unit,
  );
  if (!canSum) {
    return {
      values: emptyValues(bucketCount),
      compareValues: null,
      total: null,
      compareTotal: null,
      additive: false,
    };
  }

  const values = emptyValues(bucketCount);
  for (let bi = 0; bi < bucketCount; bi++) {
    let sum = 0;
    let hasAny = false;
    for (const child of children) {
      const value = child.values[bi];
      if (value !== null && value !== undefined && Number.isFinite(value)) {
        sum += value;
        hasAny = true;
      }
    }
    values[bi] = hasAny ? sum : null;
  }

  const hasCompare = children.some((child) => child.compareValues !== null);
  let compareValues: (number | null)[] | null = null;
  if (hasCompare) {
    compareValues = emptyValues(bucketCount);
    for (let bi = 0; bi < bucketCount; bi++) {
      let sum = 0;
      let hasAny = false;
      for (const child of children) {
        const value = child.compareValues?.[bi];
        if (value !== null && value !== undefined && Number.isFinite(value)) {
          sum += value;
          hasAny = true;
        }
      }
      compareValues[bi] = hasAny ? sum : null;
    }
  }

  let totalSum = 0;
  let hasTotal = false;
  let compareSum = 0;
  let hasCompareTotal = false;
  for (const child of children) {
    if (child.total !== null && Number.isFinite(child.total)) {
      totalSum += child.total;
      hasTotal = true;
    }
    if (child.compareTotal !== null && Number.isFinite(child.compareTotal)) {
      compareSum += child.compareTotal;
      hasCompareTotal = true;
    }
  }

  return {
    values,
    compareValues,
    total: hasTotal ? totalSum : null,
    compareTotal: hasCompareTotal ? compareSum : null,
    additive: true,
  };
}

function finalizeNode(
  node: PlotLedgerNode,
  bucketCount: number,
): PlotLedgerNode {
  if (node.children.length === 0) return node;
  const children = node.children.map((child) =>
    finalizeNode(child, bucketCount),
  );
  if (node.series !== null) {
    return {
      ...node,
      children,
      isSubtotalFromServer: true,
    };
  }
  const derived = deriveAdditiveParentMetrics(children, bucketCount);
  return {
    ...node,
    children,
    values: derived.values,
    compareValues: derived.compareValues,
    total: derived.total,
    compareTotal: derived.compareTotal,
    additive: derived.additive,
    isSubtotalFromServer: false,
  };
}

function buildRequestNodes(
  requestId: string,
  seriesList: readonly PlotSeriesOut[],
  bucketCount: number,
  baseDepth: number,
): PlotLedgerNode[] {
  const hasPath = seriesList.some((s) => s.path && s.path.length > 0);
  if (!hasPath) {
    return seriesList.map((series) => ({
      key: series.id,
      requestId,
      label: series.breakdownLabel ?? series.label,
      dimension: null,
      depth: baseDepth,
      path: [],
      series,
      values: series.values,
      compareValues: series.compareValues,
      total: series.total,
      compareTotal: series.compareTotal,
      unit: series.unit,
      additive: series.additive,
      role: series.role,
      rank: series.rank,
      emoji: series.emoji,
      count: series.count,
      countNoun: series.countNoun,
      children: [],
      isSubtotalFromServer: false,
    }));
  }

  const nodeByKey = new Map<string, PlotLedgerNode>();
  const roots: PlotLedgerNode[] = [];

  for (const series of seriesList) {
    const segments = series.path ?? [];
    if (segments.length === 0) {
      roots.push({
        key: series.id,
        requestId,
        label: series.breakdownLabel ?? series.label,
        dimension: null,
        depth: baseDepth,
        path: [],
        series,
        values: series.values,
        compareValues: series.compareValues,
        total: series.total,
        compareTotal: series.compareTotal,
        unit: series.unit,
        additive: series.additive,
        role: series.role,
        rank: series.rank,
        emoji: series.emoji,
        count: series.count,
        countNoun: series.countNoun,
        children: [],
        isSubtotalFromServer: false,
      });
      continue;
    }

    let parent: PlotLedgerNode | null = null;
    for (let i = 0; i < segments.length; i++) {
      const prefix = segments.slice(0, i + 1);
      const segment = segments[i];
      if (!segment) continue;
      const key = pathNodeKey(requestId, prefix);
      let existing = nodeByKey.get(key);
      if (!existing) {
        existing = {
          key,
          requestId,
          label: segment.label,
          dimension: segment.dimension,
          depth: baseDepth + i,
          path: prefix,
          series: null,
          values: emptyValues(bucketCount),
          compareValues: null,
          total: null,
          compareTotal: null,
          unit: series.unit,
          additive: series.additive,
          role: "named",
          rank: series.rank,
          emoji: null,
          count: null,
          countNoun: series.countNoun,
          children: [],
          isSubtotalFromServer: false,
        };
        nodeByKey.set(key, existing);
        if (parent) parent.children.push(existing);
        else roots.push(existing);
      }
      if (i === segments.length - 1) {
        existing.series = series;
        existing.label = segment.label || series.breakdownLabel || series.label;
        existing.values = series.values;
        existing.compareValues = series.compareValues;
        existing.total = series.total;
        existing.compareTotal = series.compareTotal;
        existing.unit = series.unit;
        existing.additive = series.additive;
        existing.role = series.role;
        existing.rank = series.rank;
        existing.emoji = series.emoji;
        existing.count = series.count;
        existing.countNoun = series.countNoun;
      }
      parent = existing;
    }
  }

  return roots.map((root) => finalizeNode(root, bucketCount));
}

/**
 * Build a hierarchical ledger tree from a `PlotQueryOutput`.
 * Server-supplied prefix subtotal series and grand totals (`role: "rollup"`)
 * are preserved verbatim; non-additive groups are never summed client-side.
 */
export function buildPlotLedgerTree(data: PlotQueryOutput): PlotLedgerTree {
  const bucketCount = data.buckets.length;
  const byRequest = new Map<string, PlotSeriesOut[]>();
  const dimensionSet = new Set<PlotGroupBy>();

  for (const s of data.series) {
    const bucket = byRequest.get(s.requestId);
    if (bucket) bucket.push(s);
    else byRequest.set(s.requestId, [s]);
    if (s.path) {
      for (const segment of s.path) dimensionSet.add(segment.dimension);
    }
  }

  const requestEntries = [...byRequest.entries()];
  const multiRequest = requestEntries.length > 1;
  const roots: PlotLedgerNode[] = [];
  const grandTotals: PlotSeriesOut[] = [];

  for (const [requestId, list] of requestEntries) {
    const rollups = list.filter(isGrandTotalRollup);
    const nonRollups = list.filter((s) => !isGrandTotalRollup(s));

    // If a request only returned its rollup series, show it as a leaf row.
    if (nonRollups.length === 0) {
      for (const rollup of rollups) {
        roots.push({
          key: rollup.id,
          requestId,
          label: rollup.label,
          dimension: null,
          depth: 0,
          path: [],
          series: rollup,
          values: rollup.values,
          compareValues: rollup.compareValues,
          total: rollup.total,
          compareTotal: rollup.compareTotal,
          unit: rollup.unit,
          additive: rollup.additive,
          role: rollup.role,
          rank: rollup.rank,
          emoji: rollup.emoji,
          count: rollup.count,
          countNoun: rollup.countNoun,
          children: [],
          isSubtotalFromServer: false,
        });
      }
      continue;
    }

    const requestRollup = rollups[0] ?? null;

    if (!multiRequest) {
      if (requestRollup) grandTotals.push(requestRollup);
      roots.push(...buildRequestNodes(requestId, nonRollups, bucketCount, 0));
      continue;
    }

    // Multi-request query: wrap grouped requests under a request header node
    // using the server rollup as its subtotal, and keep single-series requests flat.
    const isGrouped =
      nonRollups.length > 1 ||
      nonRollups.some(
        (s) => (s.path && s.path.length > 0) || s.breakdownKey !== null,
      );
    if (!isGrouped) {
      roots.push(...buildRequestNodes(requestId, nonRollups, bucketCount, 0));
      continue;
    }

    const children = buildRequestNodes(requestId, nonRollups, bucketCount, 1);
    const sample = requestRollup ?? nonRollups[0];
    if (!sample) continue;
    const groupNode: PlotLedgerNode = {
      key: `request:${requestId}`,
      requestId,
      label: requestRollup?.label ?? sample.label,
      dimension: null,
      depth: 0,
      path: [],
      series: requestRollup,
      values: requestRollup?.values ?? emptyValues(bucketCount),
      compareValues: requestRollup?.compareValues ?? null,
      total: requestRollup?.total ?? null,
      compareTotal: requestRollup?.compareTotal ?? null,
      unit: sample.unit,
      additive: sample.additive,
      role: requestRollup?.role ?? "rollup",
      rank: sample.rank,
      emoji: requestRollup?.emoji ?? null,
      count: requestRollup?.count ?? null,
      countNoun: sample.countNoun,
      children,
      isSubtotalFromServer: requestRollup !== null,
    };
    roots.push(finalizeNode(groupNode, bucketCount));
  }

  const units = new Set(data.series.map((s) => s.unit));
  const hasCompare =
    data.compare !== "none" &&
    data.series.some(
      (s) =>
        s.compareTotal !== null ||
        (s.compareValues?.some((v) => v !== null) ?? false),
    );

  return {
    roots,
    grandTotals,
    dimensions: [...dimensionSet],
    hasHierarchy: roots.some((node) => node.children.length > 0),
    hasCompare,
    singleUnit: units.size <= 1,
    primaryUnit: data.series[0]?.unit ?? null,
  };
}

function compareNullableNumbers(
  left: number | null,
  right: number | null,
  direction: "asc" | "desc",
): number {
  const leftMissing = left === null || !Number.isFinite(left);
  const rightMissing = right === null || !Number.isFinite(right);
  if (leftMissing && rightMissing) return 0;
  if (leftMissing) return 1;
  if (rightMissing) return -1;
  const diff = left - right;
  return direction === "asc" ? diff : -diff;
}

/** Sort siblings within each parent without breaking the hierarchy. */
export function sortLedgerNodes(
  nodes: readonly PlotLedgerNode[],
  sort: PlotLedgerSort | null,
  buckets: readonly PlotBucket[],
): PlotLedgerNode[] {
  const bucketIndex =
    sort && sort.column.startsWith("bucket:")
      ? buckets.findIndex((b) => `bucket:${b.key}` === sort.column)
      : -1;

  const sortLevel = (siblings: readonly PlotLedgerNode[]): PlotLedgerNode[] => {
    const mapped = siblings.map((node) =>
      node.children.length > 0
        ? { ...node, children: sortLevel(node.children) }
        : node,
    );
    if (!sort) return mapped;

    return mapped.sort((left, right) => {
      let cmp = 0;
      if (sort.column === "label") {
        cmp = left.label.localeCompare(right.label, undefined, {
          numeric: true,
          sensitivity: "base",
        });
        if (sort.direction === "desc") cmp = -cmp;
      } else if (sort.column === "total") {
        cmp = compareNullableNumbers(left.total, right.total, sort.direction);
      } else if (bucketIndex >= 0) {
        cmp = compareNullableNumbers(
          left.values[bucketIndex] ?? null,
          right.values[bucketIndex] ?? null,
          sort.direction,
        );
      }
      if (cmp !== 0) return cmp;
      return left.rank - right.rank || left.key.localeCompare(right.key);
    });
  };

  return sortLevel(nodes);
}

function nodeMatchesQuery(node: PlotLedgerNode, query: string): boolean {
  if (node.label.toLowerCase().includes(query)) return true;
  if (node.series?.label.toLowerCase().includes(query)) return true;
  if (node.series?.breakdownLabel?.toLowerCase().includes(query)) return true;
  return node.path.some((seg) => seg.label.toLowerCase().includes(query));
}

/**
 * Flatten the sorted tree into visible rows, applying search (auto-expanding
 * ancestors of matches) and expand/collapse state.
 */
export function flattenLedgerTree(
  roots: readonly PlotLedgerNode[],
  options: {
    expandedKeys: ReadonlySet<string>;
    search: string;
  },
): FlatLedgerRow[] {
  const query = options.search.trim().toLowerCase();
  const rows: FlatLedgerRow[] = [];

  if (query.length === 0) {
    const walk = (
      nodes: readonly PlotLedgerNode[],
      parentKey: string | null,
    ) => {
      for (const node of nodes) {
        const hasChildren = node.children.length > 0;
        const isExpanded = hasChildren && options.expandedKeys.has(node.key);
        rows.push({
          node,
          depth: node.depth,
          hasChildren,
          isExpanded,
          parentKey,
          matchedDirect: false,
        });
        if (isExpanded) walk(node.children, node.key);
      }
    };
    walk(roots, null);
    return rows;
  }

  const walkSearch = (
    nodes: readonly PlotLedgerNode[],
    parentKey: string | null,
    ancestorMatched: boolean,
  ): boolean => {
    let anyMatch = false;
    for (const node of nodes) {
      const matchedDirect = nodeMatchesQuery(node, query);
      const hasChildren = node.children.length > 0;
      const startIndex = rows.length;

      // Placeholder; updated after checking descendants.
      const rowEntry: FlatLedgerRow = {
        node,
        depth: node.depth,
        hasChildren,
        isExpanded: false,
        parentKey,
        matchedDirect,
      };
      rows.push(rowEntry);

      const childMatched = hasChildren
        ? walkSearch(node.children, node.key, ancestorMatched || matchedDirect)
        : false;

      if (matchedDirect || ancestorMatched || childMatched) {
        anyMatch = true;
        const shouldExpand =
          hasChildren && (childMatched || options.expandedKeys.has(node.key));
        rowEntry.isExpanded = shouldExpand;
        if (!shouldExpand && rows.length > startIndex + 1) {
          rows.splice(startIndex + 1);
        }
      } else {
        rows.splice(startIndex);
      }
    }
    return anyMatch;
  };

  walkSearch(roots, null, false);
  return rows;
}

/** Collect every expandable parent key in the tree (for Expand all). */
export function collectExpandableKeys(
  roots: readonly PlotLedgerNode[],
): string[] {
  const keys: string[] = [];
  const walk = (nodes: readonly PlotLedgerNode[]) => {
    for (const node of nodes) {
      if (node.children.length > 0) {
        keys.push(node.key);
        walk(node.children);
      }
    }
  };
  walk(roots);
  return keys;
}

/**
 * Resolve the effective set of expanded node keys from URL-compatible state.
 * Preserves the `['*', ...exceptions]` contract: when `'*'` is present, every
 * expandable key is expanded except those explicitly listed as exceptions.
 */
export function resolveExpandedKeys(
  expandedKeys: readonly string[],
  allExpandableKeys: readonly string[],
): Set<string> {
  if (expandedKeys.includes("*")) {
    const exceptions = new Set(expandedKeys);
    return new Set(allExpandableKeys.filter((key) => !exceptions.has(key)));
  }
  return new Set(expandedKeys);
}

/**
 * Toggle a single node key in URL-compatible `expandedKeys`, preserving the
 * `['*', ...exceptions]` contract without materializing every key.
 */
export function toggleExpandedKey(
  expandedKeys: readonly string[],
  key: string,
): string[] {
  return [...toggleInSet(new Set(expandedKeys), key)];
}

/** Pair each bucket with its original index and order chronologically across the full dataset. */
export function orderLedgerBuckets(
  buckets: readonly PlotBucket[],
  direction: "asc" | "desc",
): IndexedPlotBucket[] {
  const indexed = buckets.map((bucket, index) => ({ bucket, index }));
  return direction === "asc" ? indexed : indexed.reverse();
}

/** Disambiguate nested path series labels for CSV export without losing parent context. */
export function ledgerSeriesCsvLabel(series: PlotSeriesOut): string {
  if (!series.path || series.path.length === 0) return series.label;
  const segments = series.path.map((segment) => segment.label);
  const breadcrumb = segments.join(" › ");
  if (
    segments.length > 1 &&
    !series.label.includes(breadcrumb) &&
    !series.label.includes(segments.join(" · "))
  ) {
    return breadcrumb;
  }
  return series.label || breadcrumb;
}

/**
 * Prepare the complete, unsampled `PlotQueryOutput` for CSV export with
 * unambiguous hierarchical column labels while preserving every bucket and
 * series regardless of current pagination, search, or collapse state.
 */
export function prepareFullLedgerCsvData(
  data: PlotQueryOutput,
): PlotQueryOutput {
  return {
    ...data,
    series: data.series.map((series) => {
      const label = ledgerSeriesCsvLabel(series);
      return label === series.label ? series : { ...series, label };
    }),
  };
}

/** Compute per-unit heat scale across visible cells (excluding grand totals). */
export function computeLedgerHeatScales(
  rows: readonly FlatLedgerRow[],
): ReadonlyMap<PlotUnit, LedgerHeatScale> {
  const scales = new Map<PlotUnit, LedgerHeatScale>();
  for (const row of rows) {
    const unit = row.node.unit;
    for (const value of row.node.values) {
      if (value === null || value === undefined || !Number.isFinite(value)) {
        continue;
      }
      const abs = Math.abs(value);
      const current = scales.get(unit);
      if (!current) {
        scales.set(unit, { maxAbs: abs, min: value, max: value });
      } else {
        if (abs > current.maxAbs) current.maxAbs = abs;
        if (value < current.min) current.min = value;
        if (value > current.max) current.max = value;
      }
    }
  }
  return scales;
}

/** Normalize a value to `[-1, 1]` against its unit's heat scale. */
export function computeHeatIntensity(
  value: number | null | undefined,
  scale: LedgerHeatScale | undefined,
): number {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value) ||
    value === 0 ||
    !scale ||
    scale.maxAbs === 0
  ) {
    return 0;
  }
  return Math.max(-1, Math.min(1, value / scale.maxAbs));
}

/**
 * Convert a normalized heat intensity in `[-1, 1]` to a subtle theme-safe CSS
 * background tint using Cubby's existing chart tokens.
 */
export function heatCellBackground(intensity: number): string | undefined {
  const mag = Math.abs(intensity);
  if (mag < 0.01) return undefined;
  const pct = Math.round(6 + mag * 18); // 6%..24% keeps foreground WCAG AA legible.
  const token = intensity > 0 ? "var(--chart-1)" : "var(--destructive)";
  return `color-mix(in srgb, ${token} ${pct}%, transparent)`;
}

/** Paginate any row slice, clamping `page` into the valid range. */
export function paginateRows<T>(
  rows: readonly T[],
  page: number,
  pageSize: number,
): PaginatedSlice<T> {
  const safePageSize = Math.max(1, pageSize);
  const totalRows = rows.length;
  const pageCount = Math.max(1, Math.ceil(totalRows / safePageSize));
  const clampedPage = Math.max(0, Math.min(page, pageCount - 1));
  const startIndex = clampedPage * safePageSize;
  const endIndex = Math.min(totalRows, startIndex + safePageSize);
  return {
    items: rows.slice(startIndex, endIndex),
    page: clampedPage,
    pageCount,
    totalRows,
    startIndex,
    endIndex,
  };
}

/** Cycle sort order when clicking a column header. */
export function nextLedgerSort(
  current: PlotLedgerSort | null,
  column: PlotLedgerSortColumn,
): PlotLedgerSort | null {
  if (!current || current.column !== column) {
    return {
      column,
      direction: column === "label" ? "asc" : "desc",
    };
  }
  if (column === "label") {
    return current.direction === "asc" ? { column, direction: "desc" } : null;
  }
  return current.direction === "desc" ? { column, direction: "asc" } : null;
}
