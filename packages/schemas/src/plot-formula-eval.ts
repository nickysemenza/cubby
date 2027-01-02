import {
  getFormulaNodeChildIndexes,
  computeFormulaDepth,
  formatFormulaExpression,
  plotFormulaExpressionSchema,
  type PlotFormulaDependency,
  type PlotFormulaDependencyRole,
  type PlotFormulaEvaluationStatus,
  type PlotFormulaExpression,
  type PlotFormulaGroupKey,
  type PlotFormulaNode,
  type PlotFormulaQuality,
  type PlotFormulaRatioMode,
  type PlotFormulaReasonCode,
  type PlotFormulaRequest,
  type PlotFormulaSeriesOut,
} from "./plot-formula";
import type { PlotGranularity, PlotGroupBy, PlotUnit } from "./plot-primitives";

/**
 * Structural subset of `PlotSeriesOut` consumed by the pure formula evaluator.
 * Kept independent of `./plot` so `plot-formula*.ts` has zero runtime import of `plot.ts`.
 */
export interface PlotFormulaSourceSeries {
  readonly id: string;
  readonly requestId: string;
  readonly metric: string;
  readonly label: string;
  readonly unit: PlotUnit;
  readonly missingPolicy: "zero" | "gap";
  readonly aggregation: "sum" | "avg" | "min" | "max" | "count" | "p50" | "p90";
  readonly role: "named" | "other" | "unresolved" | "rollup";
  readonly additive: boolean;
  readonly cumulative?: boolean;
  readonly countNoun: readonly [string, string];
  readonly breakdownKey: string | null;
  readonly breakdownLabel?: string | null;
  readonly path?: readonly {
    readonly dimension: PlotGroupBy;
    readonly key: string;
    readonly label: string;
  }[];
  readonly values: readonly (number | null)[];
  readonly compareValues?: readonly (number | null)[] | null;
  readonly total: number | null;
  readonly compareTotal?: number | null;
  readonly count?: number | null;
  readonly meta?: {
    readonly sampleCount?: number;
    readonly sampleCounts?: readonly number[];
    readonly dayMasks?: readonly number[];
    readonly quality?: readonly PlotFormulaQuality[];
  };
}

/** Static series metadata for pre-query UI validation and live unit preview. */
export interface PlotFormulaSeriesDescriptor {
  readonly requestId: string;
  readonly metric: string;
  readonly label: string;
  readonly unit: PlotUnit;
  readonly missingPolicy: "zero" | "gap";
  readonly aggregation: "sum" | "avg" | "min" | "max" | "count" | "p50" | "p90";
  readonly additive: boolean;
  readonly cumulative?: boolean;
  readonly breakdownKey?: string | null;
  readonly path?: readonly PlotFormulaGroupKey[];
  readonly supportedGranularities?: readonly PlotGranularity[];
  readonly authorized?: boolean;
}

interface PlotFormulaEvaluationContext {
  /** Number of aligned time buckets in the query response. */
  readonly bucketCount: number;
  readonly granularity: PlotGranularity;
  /** Authorized aligned series produced by the plot engine. */
  readonly series: readonly PlotFormulaSourceSeries[];
  /**
   * Request IDs that failed authorization (e.g. health-gated series for a
   * non-health caller). Map values carry the denial reason when available.
   */
  readonly deniedRequestIds?: ReadonlyMap<string, string> | ReadonlySet<string>;
  /** Starting palette rank for emitted formula series (defaults to `series.length`). */
  readonly baseRank?: number;
}

interface PlotFormulaValidationResult {
  readonly valid: boolean;
  readonly inferredUnit: PlotUnit | null;
  readonly reasonCode: PlotFormulaReasonCode | null;
  readonly reason: string | null;
  readonly warnings: readonly string[];
  readonly displayFormula: string;
  readonly depth: number;
  readonly nodeCount: number;
  readonly ratioMode: PlotFormulaRatioMode | null;
  readonly dependencies: readonly PlotFormulaDependency[];
}

type InternalUnit = PlotUnit | "dimensionless";

interface NodeStaticInfo {
  unit: InternalUnit;
  isConstant: boolean;
  aggregation: PlotFormulaSourceSeries["aggregation"];
  missingPolicy: "zero" | "gap";
  additive: boolean;
  isPercentile: boolean;
  isCumulative: boolean;
  hasAveraged: boolean;
  countNoun: readonly [string, string];
  primaryMetric: string | null;
  ratioMode: PlotFormulaRatioMode | null;
}

/** One evaluated bucket: its value, or the reason it has none. */
type BucketResult =
  | { readonly value: number; readonly quality: PlotFormulaQuality }
  | PlotFormulaReasonCode;

interface FormulaFailure {
  code: PlotFormulaReasonCode;
  reason: string;
}

const NON_ACCUMULABLE_UNITS: ReadonlySet<PlotUnit> = new Set([
  "bpm",
  "ms",
  "percent",
  "bmi",
  "pounds",
  "kilograms",
]);

const CUMULATIVE_METRICS: ReadonlySet<string> = new Set([
  "expense.spending_cumulative",
]);

function isCumulativeSource(src: {
  readonly metric: string;
  readonly cumulative?: boolean;
}): boolean {
  return src.cumulative === true || CUMULATIVE_METRICS.has(src.metric);
}

const QUALITY_SEVERITY: Record<PlotFormulaQuality, number> = {
  observed: 0,
  partial: 1,
  estimated: 2,
  projected: 3,
  missing: 4,
};

function worstQuality(
  a: PlotFormulaQuality,
  b: PlotFormulaQuality,
): PlotFormulaQuality {
  return QUALITY_SEVERITY[a] >= QUALITY_SEVERITY[b] ? a : b;
}

function isSummableAggregation(
  agg: PlotFormulaSourceSeries["aggregation"],
): boolean {
  return agg === "sum" || agg === "count";
}

function pushUniqueWarning(warnings: string[], message: string) {
  if (!warnings.includes(message)) {
    warnings.push(message);
  }
}

function getDeniedReason(
  denied: PlotFormulaEvaluationContext["deniedRequestIds"],
  requestId: string,
): string | null {
  if (!denied) return null;
  if (denied instanceof Map) {
    return denied.has(requestId)
      ? (denied.get(requestId) ?? `Access denied for series "${requestId}".`)
      : null;
  }
  return denied.has(requestId)
    ? `Access denied for series "${requestId}".`
    : null;
}

function matchesGroupPath(
  series: {
    readonly breakdownKey?: string | null;
    readonly path?: readonly {
      readonly dimension: PlotGroupBy;
      readonly key: string;
    }[];
  },
  groupPath: readonly PlotFormulaGroupKey[],
): boolean {
  if (series.path && series.path.length > 0) {
    if (series.path.length !== groupPath.length) return false;
    return groupPath.every((reqPart) =>
      series.path!.some(
        (sPart) =>
          sPart.dimension === reqPart.dimension && sPart.key === reqPart.key,
      ),
    );
  }
  if (groupPath.length === 1 && series.breakdownKey != null) {
    return series.breakdownKey === groupPath[0]!.key;
  }
  return false;
}

interface RefMatch<T> {
  match: T | null;
  status: "ok" | "missing" | "ambiguous";
  reason: string | null;
}

function resolveRefMatch<
  T extends {
    readonly requestId: string;
    readonly breakdownKey?: string | null;
    readonly path?: readonly {
      readonly dimension: PlotGroupBy;
      readonly key: string;
    }[];
    readonly role?: "named" | "other" | "unresolved" | "rollup";
  },
>(
  ref: Extract<PlotFormulaNode, { op: "ref" }>,
  candidates: readonly T[],
): RefMatch<T> {
  const found = (match: T): RefMatch<T> => ({
    match,
    status: "ok",
    reason: null,
  });
  const failed = (
    status: "missing" | "ambiguous",
    reason: string,
  ): RefMatch<T> => ({ match: null, status, reason });
  const onlySlice = (matched: readonly T[], sought: string, asked: string) =>
    matched.length === 1
      ? found(matched[0]!)
      : matched.length === 0
        ? failed("missing", `Series "${ref.requestId}" has no slice ${sought}.`)
        : failed(
            "ambiguous",
            `Series "${ref.requestId}" matched multiple slices for ${asked}.`,
          );

  const byReq = candidates.filter((s) => s.requestId === ref.requestId);
  if (byReq.length === 0) {
    return failed(
      "missing",
      `Referenced series "${ref.requestId}" was not found in the query.`,
    );
  }

  const { groupPath, breakdownKey } = ref;
  if (groupPath && groupPath.length > 0) {
    const pathDesc = groupPath.map((p) => `${p.dimension}=${p.key}`).join(", ");
    return onlySlice(
      byReq.filter((s) => matchesGroupPath(s, groupPath)),
      `matching [${pathDesc}]`,
      "the requested groupPath",
    );
  }
  if (breakdownKey != null) {
    const slice = `for breakdownKey "${breakdownKey}"`;
    return onlySlice(
      byReq.filter((s) => s.breakdownKey === breakdownKey),
      slice,
      `breakdownKey "${breakdownKey}"`,
    );
  }

  const whole =
    byReq.length === 1
      ? byReq[0]
      : byReq.find((s) => s.role === "rollup" && !s.path?.length);
  return whole
    ? found(whole)
    : failed(
        "ambiguous",
        `Series "${ref.requestId}" is grouped into ${byReq.length} slices; specify an explicit breakdownKey or groupPath.`,
      );
}

function unresolvedFailure(resolved: RefMatch<unknown>): FormulaFailure {
  return {
    code:
      resolved.status === "ambiguous"
        ? "ambiguous_dependency"
        : "missing_dependency",
    reason: resolved.reason ?? "Unresolved formula dependency.",
  };
}

/**
 * Walk from `root` to collect every referenced `ref` node along with its
 * semantic drill role (`numerator`, `denominator`, or `operand`).
 */
function collectRefRoles(
  expression: PlotFormulaExpression,
): Map<number, Set<PlotFormulaDependencyRole>> {
  const roles = new Map<number, Set<PlotFormulaDependencyRole>>();
  const { nodes } = expression;

  const visit = (index: number, role: PlotFormulaDependencyRole) => {
    const node = nodes[index];
    if (!node) return;
    if (node.op === "ref") {
      roles.set(index, (roles.get(index) ?? new Set()).add(role));
      return;
    }
    const children = getFormulaNodeChildIndexes(node);
    if (node.op === "div" || node.op === "ratio") {
      visit(children[0]!, role === "operand" ? "numerator" : role);
      visit(children[1]!, "denominator");
      return;
    }
    for (const child of children) visit(child, role);
  };

  visit(expression.root ?? nodes.length - 1, "operand");
  return roles;
}

/** Records a `ref` node once per role; unless `fields` say otherwise, resolved. */
function addDependencies(
  dependencies: PlotFormulaDependency[],
  node: Extract<PlotFormulaNode, { op: "ref" }>,
  roles: ReadonlySet<PlotFormulaDependencyRole> | undefined,
  fields: Partial<PlotFormulaDependency>,
) {
  for (const role of roles ?? (["operand"] as const)) {
    dependencies.push({
      requestId: node.requestId,
      seriesId: null,
      metric: null,
      label: node.label ?? null,
      breakdownKey: node.breakdownKey ?? null,
      groupPath: node.groupPath,
      role,
      status: "ok",
      reason: null,
      ...fields,
    });
  }
}

function finalizeUnit(unit: InternalUnit): PlotUnit {
  return unit === "dimensionless" ? "count" : unit;
}

type StaticCheckResult =
  | { ok: true; info: NodeStaticInfo }
  | ({ ok: false } & FormulaFailure);

const typed = (info: NodeStaticInfo): StaticCheckResult => ({ ok: true, info });
const mistyped = (
  code: PlotFormulaReasonCode,
  reason: string,
): StaticCheckResult => ({ ok: false, code, reason });

/** What is known of a node before its inputs or operation say more. */
const UNTYPED_NODE: NodeStaticInfo = {
  unit: "dimensionless",
  isConstant: false,
  aggregation: "avg",
  missingPolicy: "gap",
  additive: false,
  isPercentile: false,
  isCumulative: false,
  hasAveraged: false,
  countNoun: ["item", "items"],
  primaryMetric: null,
  ratioMode: null,
};

function sourceInfo(
  src: Pick<
    PlotFormulaSourceSeries,
    | "metric"
    | "unit"
    | "aggregation"
    | "missingPolicy"
    | "additive"
    | "cumulative"
  > & { readonly countNoun?: PlotFormulaSourceSeries["countNoun"] },
): NodeStaticInfo {
  return {
    unit: src.unit,
    isConstant: false,
    aggregation: src.aggregation,
    missingPolicy: src.missingPolicy,
    additive: src.additive,
    isPercentile: src.aggregation === "p50" || src.aggregation === "p90",
    isCumulative: isCumulativeSource(src),
    hasAveraged: src.aggregation === "avg",
    countNoun: src.countNoun ?? UNTYPED_NODE.countNoun,
    primaryMetric: src.metric,
    ratioMode: null,
  };
}

/** Dividing one measured node by another averages it, whatever they were. */
function quotientInfo(
  unit: InternalUnit,
  num: NodeStaticInfo,
  den: NodeStaticInfo,
  countNoun: NodeStaticInfo["countNoun"],
  ratioMode: PlotFormulaRatioMode | null,
): StaticCheckResult {
  const isConstant = num.isConstant && den.isConstant;
  return typed({
    ...UNTYPED_NODE,
    unit,
    isConstant,
    hasAveraged: !isConstant,
    countNoun,
    primaryMetric: num.primaryMetric ?? den.primaryMetric,
    ratioMode,
  });
}

function checkBinaryStaticType(
  node: Extract<PlotFormulaNode, { op: "add" | "sub" | "mul" | "div" }>,
  left: NodeStaticInfo,
  right: NodeStaticInfo,
): StaticCheckResult {
  const isCumulative = left.isCumulative || right.isCumulative;
  const hasAveraged = left.hasAveraged || right.hasAveraged;

  if (node.op === "add" || node.op === "sub") {
    if (left.isConstant && right.isConstant) return typed(left);
    if (left.isConstant) return typed({ ...right, isConstant: false });
    if (right.isConstant) return typed({ ...left, isConstant: false });
    if (left.unit !== right.unit) {
      return mistyped(
        "incompatible_units",
        `Cannot ${node.op === "add" ? "add" : "subtract"} incompatible units (${left.unit} and ${right.unit}).`,
      );
    }
    const isPercentile = left.isPercentile || right.isPercentile;
    return typed({
      unit: left.unit,
      isConstant: false,
      aggregation:
        left.aggregation !== right.aggregation &&
        isSummableAggregation(left.aggregation) &&
        isSummableAggregation(right.aggregation)
          ? "sum"
          : left.aggregation,
      missingPolicy:
        left.missingPolicy === "gap" || right.missingPolicy === "gap"
          ? "gap"
          : "zero",
      additive: left.additive && right.additive && !isPercentile,
      isPercentile,
      isCumulative,
      hasAveraged,
      countNoun: left.countNoun,
      primaryMetric: left.primaryMetric ?? right.primaryMetric,
      ratioMode: null,
    });
  }

  if (node.op === "mul") {
    if (left.unit === "dimensionless" && right.unit === "dimensionless") {
      return typed({
        ...left,
        isConstant: left.isConstant && right.isConstant,
      });
    }
    if (left.unit !== "dimensionless" && right.unit !== "dimensionless") {
      return mistyped(
        "incompatible_units",
        `Cannot multiply two dimensional units (${left.unit} × ${right.unit}). Multiply by a dimensionless constant or ratio instead.`,
      );
    }
    return typed({
      ...(left.unit === "dimensionless" ? right : left),
      isConstant: false,
      isCumulative,
      hasAveraged,
    });
  }

  // div
  if (right.unit === "dimensionless") {
    return typed({
      ...left,
      isConstant: left.isConstant && right.isConstant,
      additive: false,
      aggregation: "avg",
      isCumulative,
      hasAveraged,
      ratioMode: null,
    });
  }
  if (left.unit === right.unit) {
    return quotientInfo("dimensionless", left, right, left.countNoun, null);
  }
  if (right.unit === "count" && left.unit !== "dimensionless") {
    return quotientInfo(left.unit, left, right, left.countNoun, null);
  }
  return mistyped(
    "incompatible_units",
    `Cannot divide ${left.unit} by ${right.unit}. Use matching units or a count denominator.`,
  );
}

function checkRatioStaticType(
  node: Extract<PlotFormulaNode, { op: "ratio" }>,
  num: NodeStaticInfo,
  den: NodeStaticInfo,
  warnings: string[],
): StaticCheckResult {
  if (num.isPercentile || den.isPercentile) {
    warnings.push(
      "Ratio uses percentile inputs; verify that numerator and denominator share the same eligible population.",
    );
  }
  if (node.mode === "average_of_ratios") {
    warnings.push(
      "Window total uses average of bucket ratios (equal bucket weight) rather than ratio of sums.",
    );
  }
  if (num.unit === den.unit) {
    return quotientInfo(
      node.scale === "percent" ? "percent" : "dimensionless",
      num,
      den,
      den.countNoun,
      node.mode,
    );
  }
  if (den.unit !== "count" || num.unit === "dimensionless") {
    return mistyped(
      "incompatible_units",
      `Cannot compute ratio of ${num.unit} to ${den.unit}. Use matching units or a count denominator.`,
    );
  }
  return node.scale === "percent"
    ? mistyped(
        "incompatible_units",
        `Ratio of ${num.unit} per count cannot be scaled as a percentage; use scale="unit".`,
      )
    : quotientInfo(num.unit, num, den, den.countNoun, node.mode);
}

function checkNodeStaticType(
  node: Exclude<PlotFormulaNode, { op: "ref" }>,
  nodeInfos: readonly NodeStaticInfo[],
  warnings: string[],
  granularity?: PlotGranularity,
): StaticCheckResult {
  switch (node.op) {
    case "const":
      return typed({
        ...UNTYPED_NODE,
        isConstant: true,
        missingPolicy: "zero",
        countNoun: ["value", "values"],
      });
    case "add":
    case "sub":
    case "mul":
    case "div":
      return checkBinaryStaticType(
        node,
        nodeInfos[node.left]!,
        nodeInfos[node.right]!,
      );
    case "ratio":
      return checkRatioStaticType(
        node,
        nodeInfos[node.numerator]!,
        nodeInfos[node.denominator]!,
        warnings,
      );
    default:
      return checkUnaryStaticType(
        node,
        { ...nodeInfos[node.input]!, ratioMode: null },
        warnings,
        granularity,
      );
  }
}

function checkUnaryStaticType(
  node: Extract<PlotFormulaNode, { input: number }>,
  input: NodeStaticInfo,
  warnings: string[],
  granularity?: PlotGranularity,
): StaticCheckResult {
  // An earlier bucket or a window can be absent, so these no longer sum.
  const gapped: NodeStaticInfo = {
    ...input,
    missingPolicy: "gap",
    additive: false,
  };
  switch (node.op) {
    case "abs":
    case "neg":
      return typed(input);
    case "lag":
      return typed(gapped);
    case "change":
      return typed({
        ...gapped,
        unit: node.mode === "percent" ? "percent" : input.unit,
        aggregation: "avg",
        isCumulative: false,
      });
    case "rolling_mean":
      if (input.isPercentile) {
        warnings.push(
          "Rolling mean of percentile series averages bucket quantiles rather than recomputing the pooled quantile.",
        );
      }
      return typed({ ...gapped, aggregation: "avg", hasAveraged: true });
    case "rolling_sum":
    case "cumulative": {
      const cannot = (why: string) =>
        mistyped(
          "incompatible_population",
          `Cannot apply ${node.op} to ${why}`,
        );
      if (input.isPercentile) {
        return cannot(
          "percentile series; percentiles are not additive across buckets.",
        );
      }
      if (input.isCumulative) return cannot("an already-cumulative series.");
      if (
        (input.hasAveraged ||
          (!input.isConstant && input.aggregation === "avg")) &&
        (granularity === "week" || granularity === "month")
      ) {
        return cannot(
          `averaged series at ${granularity} granularity; switch to day granularity or use rolling_mean.`,
        );
      }
      if (
        input.unit !== "dimensionless" &&
        NON_ACCUMULABLE_UNITS.has(input.unit)
      ) {
        return cannot(`non-additive ${input.unit} series.`);
      }
      return typed({
        ...gapped,
        aggregation: "sum",
        missingPolicy: node.op === "rolling_sum" ? "gap" : input.missingPolicy,
        isCumulative: node.op === "cumulative",
        hasAveraged: false,
      });
    }
  }
}

/**
 * Validate a formula request statically against series descriptors (used in UI
 * live unit-checked preview and pre-flight validation before querying).
 */
export function validateFormulaRequest(
  request: PlotFormulaRequest,
  seriesDescriptors: readonly PlotFormulaSeriesDescriptor[],
  granularity?: PlotGranularity,
): PlotFormulaValidationResult {
  const parsed = plotFormulaExpressionSchema.safeParse(request.expression);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      valid: false,
      inferredUnit: null,
      reasonCode: "invalid_expression",
      reason: firstIssue?.message ?? "Invalid formula expression.",
      warnings: [],
      displayFormula: "",
      depth: 0,
      nodeCount: Array.isArray(request.expression?.nodes)
        ? request.expression.nodes.length
        : 0,
      ratioMode: null,
      dependencies: [],
    };
  }

  const expr = parsed.data;
  const rootIndex = expr.root ?? expr.nodes.length - 1;
  const depth = computeFormulaDepth(expr.nodes, rootIndex);
  const warnings: string[] = [];
  const refRoles = collectRefRoles(expr);
  const dependencies: PlotFormulaDependency[] = [];
  const nodeInfos: NodeStaticInfo[] = [];

  const resolveLabel = (node: Extract<PlotFormulaNode, { op: "ref" }>) => {
    const matched = resolveRefMatch(node, seriesDescriptors).match;
    if (node.label) return node.label;
    if (matched) return matched.label;
    return node.requestId;
  };
  const displayFormula = formatFormulaExpression(expr, resolveLabel);

  let firstFailure: FormulaFailure | null = null;

  for (let i = 0; i < expr.nodes.length; i++) {
    const node = expr.nodes[i]!;
    // Once one node fails, keep scanning for the dependency statuses alone.
    let info = UNTYPED_NODE;
    if (node.op === "ref") {
      const resolved = resolveRefMatch(node, seriesDescriptors);
      const { match } = resolved;
      if (!match) {
        addDependencies(dependencies, node, refRoles.get(i), {
          status: resolved.status,
          reason: resolved.reason,
        });
        firstFailure ??= unresolvedFailure(resolved);
      } else if (match.authorized === false) {
        const reason = `Access denied for ${match.label}.`;
        addDependencies(dependencies, node, refRoles.get(i), {
          metric: match.metric,
          label: match.label,
          status: "denied",
          reason,
        });
        firstFailure ??= { code: "denied_dependency", reason };
      } else {
        if (
          granularity &&
          match.supportedGranularities &&
          !match.supportedGranularities.includes(granularity)
        ) {
          firstFailure ??= {
            code: "incompatible_grain",
            reason: `${match.label} does not support ${granularity} granularity.`,
          };
        }
        addDependencies(dependencies, node, refRoles.get(i), {
          metric: match.metric,
          label: match.label,
          breakdownKey: match.breakdownKey ?? node.breakdownKey ?? null,
        });
        info = sourceInfo(match);
      }
    } else if (!firstFailure) {
      const checked = checkNodeStaticType(
        node,
        nodeInfos,
        warnings,
        granularity,
      );
      if (checked.ok) info = checked.info;
      else firstFailure = checked;
    }
    nodeInfos.push(info);
  }

  const rootInfo = firstFailure ? null : nodeInfos[rootIndex]!;
  return {
    valid: rootInfo !== null,
    inferredUnit: rootInfo && finalizeUnit(rootInfo.unit),
    reasonCode: firstFailure?.code ?? null,
    reason: firstFailure?.reason ?? null,
    warnings,
    displayFormula,
    depth,
    nodeCount: expr.nodes.length,
    ratioMode: rootInfo?.ratioMode ?? null,
    dependencies,
  };
}

const isObserved = (value: number | null | undefined): value is number =>
  value !== null && value !== undefined && Number.isFinite(value);

const bucketValue = (bucket: BucketResult): number | null =>
  typeof bucket === "string" ? null : bucket.value;

const finiteOrReason = (value: number) =>
  Number.isFinite(value) ? value : "non_finite_result";

/** A missing left bucket names the reason before a missing right one. */
function combineBuckets(
  left: BucketResult,
  right: BucketResult,
  compute: (left: number, right: number) => number | PlotFormulaReasonCode,
): BucketResult {
  if (typeof left === "string") return left;
  if (typeof right === "string") return right;
  const value = compute(left.value, right.value);
  return typeof value === "string"
    ? value
    : { value, quality: worstQuality(left.quality, right.quality) };
}

function applyBinary(
  op: "add" | "sub" | "mul" | "div",
  left: number,
  right: number,
): number {
  switch (op) {
    case "add":
      return left + right;
    case "sub":
      return left - right;
    case "mul":
      return left * right;
    case "div":
      return left / right;
  }
}

function evalRollingBuckets(
  node: Extract<PlotFormulaNode, { op: "rolling_mean" | "rolling_sum" }>,
  input: readonly BucketResult[],
  warnings: string[],
): BucketResult[] {
  let skippedCoverage = 0;
  const minObserved = Math.max(1, Math.ceil(node.window * node.minCoverage));
  const buckets = input.map((current, b): BucketResult => {
    if (node.requireCurrent && typeof current === "string") return current;
    let sum = 0;
    let count = 0;
    let quality: PlotFormulaQuality = "observed";
    for (const bucket of input.slice(Math.max(0, b - node.window + 1), b + 1)) {
      if (typeof bucket === "string" || !Number.isFinite(bucket.value))
        continue;
      sum += bucket.value;
      count += 1;
      quality = worstQuality(quality, bucket.quality);
    }
    if (count < minObserved) {
      skippedCoverage += 1;
      return "insufficient_window_coverage";
    }
    const value = node.op === "rolling_mean" ? sum / count : sum;
    if (!Number.isFinite(value)) return "non_finite_result";
    return {
      value,
      quality: count < node.window ? worstQuality(quality, "partial") : quality,
    };
  });
  if (skippedCoverage > 0) {
    warnings.push(
      `${node.op === "rolling_mean" ? "Rolling mean" : "Rolling sum"} (window ${node.window}) left ${skippedCoverage} bucket(s) blank due to < ${Math.round(node.minCoverage * 100)}% window coverage.`,
    );
  }
  return buckets;
}

function evalCumulativeBuckets(
  node: Extract<PlotFormulaNode, { op: "cumulative" }>,
  input: readonly BucketResult[],
  warnings: string[],
): BucketResult[] {
  const buckets: BucketResult[] = [];
  let total = 0;
  // Null until a value starts the run.
  let quality: PlotFormulaQuality | null = null;
  let observed = false;
  for (const bucket of input) {
    if (typeof bucket === "string") {
      if (node.resetOnGap) {
        total = 0;
        quality = null;
      } else if (quality) {
        quality = worstQuality(quality, "partial");
      }
      buckets.push(bucket);
      continue;
    }
    observed = true;
    total += bucket.value;
    quality = quality ? worstQuality(quality, bucket.quality) : bucket.quality;
    buckets.push(
      Number.isFinite(total) ? { value: total, quality } : "non_finite_result",
    );
  }
  if (!observed && input.length > 0) {
    warnings.push("Cumulative formula has no observed buckets in range.");
  }
  return buckets;
}

/** Every node's buckets, in node order; compared periods carry no quality. */
function evaluateNodeBuckets(
  expr: PlotFormulaExpression,
  resolvedSeriesByNode: ReadonlyMap<number, PlotFormulaSourceSeries>,
  bucketCount: number,
  useCompare: boolean,
  warnings: string[],
): BucketResult[][] {
  const evaluated: BucketResult[][] = [];
  const eachBucket = (read: (index: number) => BucketResult) =>
    Array.from({ length: bucketCount }, (_, index) => read(index));

  const evaluateNode = (node: PlotFormulaNode, i: number): BucketResult[] => {
    switch (node.op) {
      case "ref": {
        const src = resolvedSeriesByNode.get(i)!;
        const values = useCompare ? src.compareValues! : src.values;
        const quality = useCompare ? undefined : src.meta?.quality;
        return eachBucket((b) => {
          const value = values[b];
          return isObserved(value)
            ? { value, quality: quality?.[b] ?? "observed" }
            : "missing_input";
        });
      }
      case "const":
        return eachBucket(() => ({ value: node.value, quality: "observed" }));
      case "add":
      case "sub":
      case "mul":
      case "div": {
        const right = evaluated[node.right]!;
        return evaluated[node.left]!.map((bucket, b) =>
          combineBuckets(bucket, right[b]!, (lv, rv) =>
            node.op === "div" && rv === 0
              ? "division_by_zero"
              : finiteOrReason(applyBinary(node.op, lv, rv)),
          ),
        );
      }
      case "ratio": {
        const multiplier = node.scale === "percent" ? 100 : 1;
        const den = evaluated[node.denominator]!;
        return evaluated[node.numerator]!.map((bucket, b) =>
          combineBuckets(bucket, den[b]!, (nv, dv) =>
            dv === 0
              ? "division_by_zero"
              : finiteOrReason((nv / dv) * multiplier),
          ),
        );
      }
      case "abs":
      case "neg":
        return evaluated[node.input]!.map((bucket) =>
          typeof bucket === "string"
            ? bucket
            : {
                ...bucket,
                value:
                  node.op === "abs" ? Math.abs(bucket.value) : -bucket.value,
              },
        );
      case "lag": {
        const input = evaluated[node.input]!;
        return eachBucket((b) =>
          b < node.offset ? "lag_out_of_range" : input[b - node.offset]!,
        );
      }
      case "change": {
        const input = evaluated[node.input]!;
        return eachBucket((b) => {
          if (b < node.offset) return "lag_out_of_range";
          return combineBuckets(
            input[b]!,
            input[b - node.offset]!,
            (curr, prev) => {
              if (node.mode !== "percent") return finiteOrReason(curr - prev);
              return prev === 0
                ? "division_by_zero"
                : finiteOrReason(((curr - prev) / Math.abs(prev)) * 100);
            },
          );
        });
      }
      case "rolling_mean":
      case "rolling_sum":
        return evalRollingBuckets(node, evaluated[node.input]!, warnings);
      case "cumulative":
        return evalCumulativeBuckets(node, evaluated[node.input]!, warnings);
    }
  };

  expr.nodes.forEach((node, i) => evaluated.push(evaluateNode(node, i)));
  return evaluated;
}

/** `rootIndex` and every node below it, each once. */
function subtreeIndexes(
  rootIndex: number,
  expr: PlotFormulaExpression,
): Set<number> {
  const visited = new Set<number>();
  const stack = [rootIndex];
  while (stack.length > 0) {
    const index = stack.pop()!;
    const node = expr.nodes[index];
    if (!node || visited.has(index)) continue;
    visited.add(index);
    stack.push(...getFormulaNodeChildIndexes(node));
  }
  return visited;
}

type LinearTotalResult =
  | { kind: "ok"; value: number }
  | { kind: "missing_provider_total" }
  | { kind: "non_linear" };

function tryEvaluateLinearProviderTotal(
  rootIndex: number,
  expr: PlotFormulaExpression,
  nodeInfos: readonly NodeStaticInfo[],
  resolvedSeriesByNode: ReadonlyMap<number, PlotFormulaSourceSeries>,
  useCompare: boolean,
): LinearTotalResult {
  const totalOf = (value: number | null | undefined): LinearTotalResult =>
    isObserved(value)
      ? { kind: "ok", value }
      : { kind: "missing_provider_total" };
  // Shifting an additive series by a per-bucket constant (e.g. spend + 10)
  // is affine per bucket (sum = total + N*c), not linear in the window total.
  const shifts = (constant: NodeStaticInfo, series: NodeStaticInfo) =>
    constant.isConstant &&
    !series.isConstant &&
    series.additive &&
    isSummableAggregation(series.aggregation);

  const visit = (nodeIndex: number): LinearTotalResult => {
    const node = expr.nodes[nodeIndex]!;
    switch (node.op) {
      case "ref": {
        const src = resolvedSeriesByNode.get(nodeIndex);
        return totalOf(useCompare ? src?.compareTotal : src?.total);
      }
      case "const":
        return totalOf(node.value);
      case "neg": {
        const inner = visit(node.input);
        return inner.kind === "ok"
          ? { kind: "ok", value: -inner.value }
          : inner;
      }
      case "add":
      case "sub":
      case "mul":
      case "div": {
        const leftInfo = nodeInfos[node.left]!;
        const rightInfo = nodeInfos[node.right]!;
        const nonLinear =
          node.op === "mul"
            ? !leftInfo.isConstant && !rightInfo.isConstant
            : node.op === "div"
              ? !rightInfo.isConstant
              : shifts(leftInfo, rightInfo) || shifts(rightInfo, leftInfo);
        if (nonLinear) return { kind: "non_linear" };
        const left = visit(node.left);
        if (left.kind === "non_linear") return left;
        const right = visit(node.right);
        if (right.kind === "non_linear") return right;
        return totalOf(
          left.kind === "ok" && right.kind === "ok"
            ? applyBinary(node.op, left.value, right.value)
            : null,
        );
      }
      default:
        return { kind: "non_linear" };
    }
  };
  return visit(rootIndex);
}

function collectReferencedSeries(
  subtree: readonly number[],
  resolvedSeriesByNode: ReadonlyMap<number, PlotFormulaSourceSeries>,
): PlotFormulaSourceSeries[] {
  const refs = new Map<string, PlotFormulaSourceSeries>();
  for (const index of subtree) {
    const src = resolvedSeriesByNode.get(index);
    if (src && !refs.has(src.id)) refs.set(src.id, src);
  }
  return [...refs.values()];
}

const MAX_WEEK_DAY_MASK = 0x7f;
const MAX_MONTH_DAY_MASK = 0x7fffffff;

function isValidDayMask(mask: number, granularity: "week" | "month"): boolean {
  const maxMask =
    granularity === "week" ? MAX_WEEK_DAY_MASK : MAX_MONTH_DAY_MASK;
  return Number.isInteger(mask) && mask >= 0 && mask <= maxMask;
}

function countMaskBits(mask: number): number {
  let n = mask;
  let count = 0;
  while (n > 0) {
    n &= n - 1;
    count += 1;
  }
  return count;
}

/** Why per-bucket sample counts rule out a combined total, if they do. */
function sampleCountMisalignment(
  refs: readonly PlotFormulaSourceSeries[],
  bucketCount: number,
): string | null {
  const firstCounts = refs[0]!.meta?.sampleCounts;
  for (const { meta } of refs) {
    const counts = meta?.sampleCounts;
    if (!counts || counts.length !== bucketCount) {
      return "per-bucket sampleCounts are incomplete";
    }
    if (counts.some((count, b) => count !== firstCounts![b])) {
      return "referenced series have different per-bucket sampleCounts";
    }
  }
  return null;
}

function invalidDayMasks(
  series: PlotFormulaSourceSeries,
  bucketCount: number,
  granularity: "week" | "month",
): string | null {
  const masks = series.meta?.dayMasks;
  if (!masks) return "per-bucket day coverage is missing";
  if (masks.length !== bucketCount) {
    return "per-bucket day coverage is incomplete";
  }
  const counts = series.meta?.sampleCounts;
  for (let b = 0; b < bucketCount; b++) {
    const mask = masks[b]!;
    if (!isValidDayMask(mask, granularity)) {
      return "per-bucket day coverage is invalid";
    }
    const hasValue = isObserved(series.values[b]);
    if (hasValue && mask === 0) return "per-bucket day coverage is incomplete";
    if (!hasValue && mask !== 0) {
      return "per-bucket day coverage is inconsistent with bucket values";
    }
    if (counts && countMaskBits(mask) !== counts[b]) {
      return "per-bucket day coverage is inconsistent with sampleCounts";
    }
  }
  return null;
}

function dayMaskMisalignment(
  refs: readonly PlotFormulaSourceSeries[],
  bucketCount: number,
  granularity: "week" | "month",
): string | null {
  for (const series of refs) {
    const invalid = invalidDayMasks(series, bucketCount, granularity);
    if (invalid) return invalid;
  }
  const firstMasks = refs[0]!.meta!.dayMasks!;
  return refs.some((series) =>
    series.meta!.dayMasks!.some((mask, b) => mask !== firstMasks[b]),
  )
    ? "referenced series cover different days within a bucket"
    : null;
}

/** Why the referenced provider totals cannot be combined, if they cannot. */
function providerTotalMisalignment(
  refs: readonly PlotFormulaSourceSeries[],
  bucketCount: number,
  granularity: PlotGranularity,
  useCompare: boolean,
  label: string,
): string | null {
  if (refs.length <= 1) return null;

  const observedAt = (series: PlotFormulaSourceSeries, b: number) =>
    isObserved((useCompare ? series.compareValues : series.values)?.[b]);
  for (let b = 0; b < bucketCount; b++) {
    const first = observedAt(refs[0]!, b);
    if (refs.some((series) => observedAt(series, b) !== first)) {
      return `${label} is unavailable because referenced series cover different buckets.`;
    }
  }

  if (
    refs.every((s) => s.additive && isSummableAggregation(s.aggregation)) ||
    (granularity !== "week" && granularity !== "month")
  ) {
    return null;
  }

  const hasAveraged = refs.some((s) => s.aggregation === "avg");
  const anyHasSampleCounts = refs.some((s) => s.meta?.sampleCounts != null);
  const anyHasDayMasks = refs.some((s) => s.meta?.dayMasks != null);
  let why: string | null = null;
  if (useCompare) {
    // PlotFormulaSourceSeries only carries current-period meta.sampleCounts
    // and meta.dayMasks; comparison per-bucket coverage is unavailable, so
    // averaged multi-series comparison totals at week/month grain cannot be
    // verified.
    if (hasAveraged) {
      why = "comparison per-bucket day coverage is unavailable";
    }
  } else if (!anyHasSampleCounts && hasAveraged && !anyHasDayMasks) {
    why = "per-bucket day coverage and sampleCounts are missing";
  } else {
    if (anyHasSampleCounts) why = sampleCountMisalignment(refs, bucketCount);
    if (!why && (hasAveraged || anyHasDayMasks)) {
      why = dayMaskMisalignment(refs, bucketCount, granularity);
    }
  }
  return (
    why &&
    `${label} is unavailable at ${granularity} granularity because ${why}.`
  );
}

type RatioFormulaNode = Extract<
  PlotFormulaExpression["nodes"][number],
  { op: "ratio" }
>;

interface FormulaTotalHelpers {
  readonly observed: readonly number[];
  readonly sumObserved: () => number;
  readonly unavailable: (reason: string) => null;
  readonly because: (why: string) => null;
  readonly linearTotal: (
    index: number,
  ) => ReturnType<typeof tryEvaluateLinearProviderTotal>;
  readonly misalignment: () => string | null;
}

function computeProviderRatioTotal(
  rootNode: RatioFormulaNode,
  refs: readonly PlotFormulaSourceSeries[],
  hasPercentile: boolean,
  multiplier: number,
  helpers: FormulaTotalHelpers,
): number | null {
  if (
    hasPercentile &&
    !refs.every((s) => s.aggregation === "p50" || s.aggregation === "p90")
  ) {
    return helpers.because(
      "ratio_of_sums mixes percentile and non-percentile series",
    );
  }
  if (!hasPercentile && !refs.every((s) => s.aggregation === "avg")) {
    return helpers.because(
      "ratio_of_sums mixes averaged and non-averaged series",
    );
  }
  const misaligned = helpers.misalignment();
  if (misaligned) return helpers.unavailable(misaligned);
  const num = helpers.linearTotal(rootNode.numerator);
  const den = helpers.linearTotal(rootNode.denominator);
  if (num.kind === "ok" && den.kind === "ok" && den.value !== 0) {
    const total = (num.value / den.value) * multiplier;
    return Number.isFinite(total) ? total : null;
  }
  return helpers.because(
    hasPercentile
      ? "percentiles cannot be summed or averaged across buckets"
      : "averaged ratio inputs require linear provider totals",
  );
}

function computeRatioFormulaTotal(
  rootNode: RatioFormulaNode,
  rootIndex: number,
  subtree: readonly number[],
  refs: readonly PlotFormulaSourceSeries[],
  allNodes: readonly (readonly BucketResult[])[],
  nodeInfos: readonly NodeStaticInfo[],
  helpers: FormulaTotalHelpers,
): number | null {
  const hasPercentile = subtree.some(
    (index) => index !== rootIndex && nodeInfos[index]!.isPercentile,
  );
  if (rootNode.mode !== "ratio_of_sums") {
    // Explicit average_of_ratios mode: preserve equal-bucket-weight semantics for
    // non-percentile series, but never average percentile ratios across buckets.
    if (hasPercentile) {
      return helpers.because("percentiles cannot be averaged across buckets");
    }
    return helpers.observed.length === 0
      ? null
      : helpers.sumObserved() / helpers.observed.length;
  }

  const multiplier = rootNode.scale === "percent" ? 100 : 1;
  const hasAveraged = refs.some((s) => s.aggregation === "avg");
  if (hasPercentile || hasAveraged) {
    return computeProviderRatioTotal(
      rootNode,
      refs,
      hasPercentile,
      multiplier,
      helpers,
    );
  }

  const den = allNodes[rootNode.denominator]!;
  let numSum = 0;
  let denSum = 0;
  allNodes[rootNode.numerator]!.forEach((bucket, b) => {
    const nv = bucketValue(bucket);
    const dv = bucketValue(den[b]!);
    if (isObserved(nv) && isObserved(dv)) {
      numSum += nv;
      denSum += dv;
    }
  });
  if (denSum === 0) return null;
  const total = (numSum / denSum) * multiplier;
  return Number.isFinite(total) ? total : null;
}

function computeFormulaTotal(
  expr: PlotFormulaExpression,
  allNodes: readonly (readonly BucketResult[])[],
  nodeInfos: readonly NodeStaticInfo[],
  resolvedSeriesByNode: ReadonlyMap<number, PlotFormulaSourceSeries>,
  bucketCount: number,
  granularity: PlotGranularity,
  useCompare: boolean,
  warnings: string[],
): number | null {
  const rootIndex = expr.root ?? expr.nodes.length - 1;
  const rootNode = expr.nodes[rootIndex]!;
  const rootInfo = nodeInfos[rootIndex]!;
  const totalLabel = useCompare ? "Comparison window total" : "Window total";
  const observed = allNodes[rootIndex]!.map(bucketValue).filter(isObserved);
  const sumObserved = () => observed.reduce((acc, v) => acc + v, 0);

  /** No total; says why unless the chart is blank anyway. */
  const unavailable = (reason: string): null => {
    if (observed.length > 0) pushUniqueWarning(warnings, reason);
    return null;
  };
  const because = (why: string) =>
    unavailable(`${totalLabel} is unavailable because ${why}.`);
  const linearTotal = (index: number) =>
    tryEvaluateLinearProviderTotal(
      index,
      expr,
      nodeInfos,
      resolvedSeriesByNode,
      useCompare,
    );

  const subtree = [...subtreeIndexes(rootIndex, expr)];
  const refs = collectReferencedSeries(subtree, resolvedSeriesByNode);
  const misalignment = () =>
    providerTotalMisalignment(
      refs,
      bucketCount,
      granularity,
      useCompare,
      totalLabel,
    );

  if (rootNode.op === "ratio") {
    return computeRatioFormulaTotal(
      rootNode,
      rootIndex,
      subtree,
      refs,
      allNodes,
      nodeInfos,
      {
        observed,
        sumObserved,
        unavailable,
        because,
        linearTotal,
        misalignment,
      },
    );
  }

  if (rootNode.op === "cumulative") return observed.at(-1) ?? null;

  const linear = linearTotal(rootIndex);
  if (linear.kind === "ok") {
    const misaligned = misalignment();
    return misaligned ? unavailable(misaligned) : linear.value;
  }
  if (linear.kind === "missing_provider_total") {
    return because("a referenced series has no provider total");
  }
  if (subtree.some((index) => nodeInfos[index]!.isPercentile)) {
    return because("percentiles cannot be averaged across buckets");
  }
  if (observed.length === 0) return null;
  if (isSummableAggregation(rootInfo.aggregation) && rootInfo.additive) {
    return sumObserved();
  }
  return unavailable(
    `${totalLabel} is unavailable for this non-linear expression; inspect per-bucket values.`,
  );
}

function makeUnavailableFormulaSeries(params: {
  request: PlotFormulaRequest;
  rank: number;
  bucketCount: number;
  reasonCode: PlotFormulaReasonCode;
  reason: string;
  displayFormula: string;
  warnings: string[];
  dependencies: PlotFormulaDependency[];
}): PlotFormulaSeriesOut {
  const { request, bucketCount, reasonCode, reason } = params;
  return {
    id: `formula:${request.id}`,
    requestId: request.id,
    metric: `formula:${request.id}`,
    label: request.label,
    unit: "count",
    missingPolicy: "gap",
    aggregation: "avg",
    role: "named",
    rank: params.rank,
    additive: false,
    countNoun: ["bucket", "buckets"],
    semanticTone: request.semanticTone ?? null,
    breakdownKey: null,
    breakdownLabel: null,
    emoji: null,
    values: Array.from({ length: bucketCount }, (): number | null => null),
    compareValues: null,
    total: null,
    compareTotal: null,
    count: 0,
    drill: null,
    meta: {
      sampleCount: 0,
      exclusions: [{ reason: reasonCode, count: bucketCount }],
      quality: Array.from(
        { length: bucketCount },
        (): PlotFormulaQuality => "missing",
      ),
    },
    formula: {
      id: request.id,
      expression: request.expression,
      displayFormula: params.displayFormula,
      status: "unavailable",
      reasonCode,
      reason,
      warnings: params.warnings,
      ratioMode: null,
      bucketReasons: Array.from(
        { length: bucketCount },
        (): PlotFormulaReasonCode | null => reasonCode,
      ),
      coverage: 0,
      dependencies: params.dependencies,
    },
  };
}

/**
 * Evaluate a single formula over authorized, aligned query output series.
 *
 * Authorization and dependency checks happen first: any denied, missing, or
 * ambiguous dependency produces a typed `unavailable` output with an explicit
 * `reasonCode` and zero leaked/fabricated data.
 */
export function evaluatePlotFormula(
  request: PlotFormulaRequest,
  ctx: PlotFormulaEvaluationContext,
  rankOffset = 0,
): PlotFormulaSeriesOut {
  const rank = (ctx.baseRank ?? ctx.series.length) + rankOffset;
  const expr = plotFormulaExpressionSchema.parse(request.expression);
  const rootIndex = expr.root ?? expr.nodes.length - 1;
  const refRoles = collectRefRoles(expr);
  const warnings: string[] = [];
  const dependencies: PlotFormulaDependency[] = [];
  const resolvedSeriesByNode = new Map<number, PlotFormulaSourceSeries>();
  const nodeInfos: NodeStaticInfo[] = [];

  let hardFailure: FormulaFailure | null = null;

  for (let i = 0; i < expr.nodes.length; i++) {
    const node = expr.nodes[i]!;
    if (node.op !== "ref") continue;

    // 1. Authorization check FIRST (must never leak existence or fabricate values).
    const deniedReason = getDeniedReason(ctx.deniedRequestIds, node.requestId);
    if (deniedReason !== null) {
      addDependencies(dependencies, node, refRoles.get(i), {
        status: "denied",
        reason: deniedReason,
      });
      hardFailure ??= { code: "denied_dependency", reason: deniedReason };
      continue;
    }

    // 2. Resolve explicit requestId + breakdownKey/groupPath.
    const resolved = resolveRefMatch(node, ctx.series);
    const { match } = resolved;
    if (!match) {
      addDependencies(dependencies, node, refRoles.get(i), {
        status: resolved.status,
        reason: resolved.reason,
      });
      hardFailure ??= unresolvedFailure(resolved);
      continue;
    }

    addDependencies(dependencies, node, refRoles.get(i), {
      seriesId: match.id,
      metric: match.metric,
      label: match.label,
      breakdownKey: match.breakdownKey,
    });
    // 3. Grain alignment check.
    if (match.values.length !== ctx.bucketCount) {
      hardFailure ??= {
        code: "incompatible_grain",
        reason: `Series "${match.label}" has ${match.values.length} buckets; expected ${ctx.bucketCount} aligned ${ctx.granularity} buckets.`,
      };
      continue;
    }
    resolvedSeriesByNode.set(i, match);
  }

  const displayFormula = formatFormulaExpression(expr, (node) => {
    const idx = expr.nodes.indexOf(node);
    const resolved = idx >= 0 ? resolvedSeriesByNode.get(idx) : undefined;
    if (node.label) return node.label;
    if (resolved) {
      return resolved.breakdownLabel
        ? `${resolved.label} (${resolved.breakdownLabel})`
        : resolved.label;
    }
    return node.requestId;
  });

  const unavailable = ({ code, reason }: FormulaFailure) =>
    makeUnavailableFormulaSeries({
      request,
      rank,
      bucketCount: ctx.bucketCount,
      reasonCode: code,
      reason,
      displayFormula,
      warnings,
      dependencies,
    });
  if (hardFailure) return unavailable(hardFailure);

  // 4. Unit & population type checking across all nodes.
  for (let i = 0; i < expr.nodes.length; i++) {
    const node = expr.nodes[i]!;
    if (node.op === "ref") {
      nodeInfos.push(sourceInfo(resolvedSeriesByNode.get(i)!));
      continue;
    }
    const checked = checkNodeStaticType(
      node,
      nodeInfos,
      warnings,
      ctx.granularity,
    );
    if (!checked.ok) return unavailable(checked);
    nodeInfos.push(checked.info);
  }

  const evaluatePeriod = (
    useCompare: boolean,
    bucketWarnings: string[],
    totalWarnings: string[],
  ) => {
    const allNodes = evaluateNodeBuckets(
      expr,
      resolvedSeriesByNode,
      ctx.bucketCount,
      useCompare,
      bucketWarnings,
    );
    const total = computeFormulaTotal(
      expr,
      allNodes,
      nodeInfos,
      resolvedSeriesByNode,
      ctx.bucketCount,
      ctx.granularity,
      useCompare,
      totalWarnings,
    );
    const buckets = allNodes[rootIndex]!;
    return {
      buckets,
      values: buckets.map(bucketValue),
      total: total !== null && Number.isFinite(total) ? total : null,
    };
  };

  // 5. Evaluate primary bucket values.
  const primary = evaluatePeriod(false, warnings, warnings);

  // 6. Evaluate comparison series if every referenced series has aligned compareValues.
  const allHaveCompare =
    resolvedSeriesByNode.size > 0 &&
    Array.from(resolvedSeriesByNode.values()).every(
      (src) =>
        src.compareValues != null &&
        src.compareValues.length === ctx.bucketCount,
    );
  // The primary period already warned about its buckets; add only new totals.
  const compare = allHaveCompare ? evaluatePeriod(true, [], warnings) : null;

  const rootInfo = nodeInfos[rootIndex]!;
  const observedCount = primary.values.filter(isObserved).length;
  const coverage = ctx.bucketCount > 0 ? observedCount / ctx.bucketCount : 0;

  // Summarize bucket-level unavailability reasons for exclusions & status.
  const reasonCounts = new Map<PlotFormulaReasonCode, number>();
  const bucketReasons = primary.buckets.map((bucket) =>
    typeof bucket === "string" ? bucket : null,
  );
  for (const r of bucketReasons) {
    if (r) reasonCounts.set(r, (reasonCounts.get(r) ?? 0) + 1);
  }
  const exclusions = Array.from(reasonCounts.entries()).map(
    ([reason, count]) => ({ reason, count }),
  );

  let status: PlotFormulaEvaluationStatus = "ok";
  let topReasonCode: PlotFormulaReasonCode | null = null;
  let topReason: string | null = null;
  if (ctx.bucketCount > 0 && observedCount === 0) {
    status = "unavailable";
    topReasonCode = exclusions[0]?.reason ?? "missing_input";
    topReason = describeBucketReason(topReasonCode, ctx.bucketCount);
  } else if (exclusions.length > 0) {
    status = "partial";
    topReasonCode = exclusions[0]!.reason;
    topReason = describeBucketReason(topReasonCode, exclusions[0]!.count);
  }

  return {
    id: `formula:${request.id}`,
    requestId: request.id,
    metric: rootInfo.primaryMetric ?? `formula:${request.id}`,
    label: request.label,
    unit: finalizeUnit(rootInfo.unit),
    missingPolicy: rootInfo.missingPolicy,
    aggregation: rootInfo.aggregation,
    role: "named",
    rank,
    additive: rootInfo.additive,
    countNoun: [rootInfo.countNoun[0], rootInfo.countNoun[1]],
    semanticTone: request.semanticTone ?? null,
    breakdownKey: null,
    breakdownLabel: null,
    emoji: null,
    values: primary.values,
    compareValues: compare?.values ?? null,
    total: primary.total,
    compareTotal: compare?.total ?? null,
    count: observedCount,
    drill: null,
    meta: {
      sampleCount: observedCount,
      exclusions: exclusions.length > 0 ? exclusions : undefined,
      quality: primary.buckets.map((bucket) =>
        typeof bucket === "string" ? "missing" : bucket.quality,
      ),
    },
    formula: {
      id: request.id,
      expression: expr,
      displayFormula,
      status,
      reasonCode: topReasonCode,
      reason: topReason,
      warnings,
      ratioMode: rootInfo.ratioMode,
      bucketReasons,
      coverage,
      dependencies,
    },
  };
}

/** Evaluate a batch of formula requests in order. */
export function evaluatePlotFormulas(
  requests: readonly PlotFormulaRequest[],
  ctx: PlotFormulaEvaluationContext,
): PlotFormulaSeriesOut[] {
  return requests.map((req, idx) => evaluatePlotFormula(req, ctx, idx));
}

function describeBucketReason(
  code: PlotFormulaReasonCode,
  count: number,
): string {
  switch (code) {
    case "division_by_zero":
      return `Denominator was zero in ${count} bucket(s).`;
    case "missing_input":
      return `Required input was missing in ${count} bucket(s).`;
    case "insufficient_window_coverage":
      return `Rolling window lacked minimum coverage in ${count} bucket(s).`;
    case "lag_out_of_range":
      return `Earlier bucket unavailable for lag offset in ${count} bucket(s).`;
    case "non_finite_result":
      return `Calculation produced a non-finite result in ${count} bucket(s).`;
    default:
      return `Formula unavailable in ${count} bucket(s) (${code}).`;
  }
}
