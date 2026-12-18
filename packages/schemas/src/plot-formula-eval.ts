import {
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
    readonly eligibleCounts?: readonly number[];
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
  readonly breakdownKey?: string | null;
  readonly path?: readonly PlotFormulaGroupKey[];
  readonly supportedGranularities?: readonly PlotGranularity[];
  readonly authorized?: boolean;
}

export interface PlotFormulaEvaluationContext {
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

export interface PlotFormulaValidationResult {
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
  countNoun: readonly [string, string];
  primaryMetric: string | null;
  ratioMode: PlotFormulaRatioMode | null;
}

interface NodeEvalValue {
  values: (number | null)[];
  bucketReasons: (PlotFormulaReasonCode | null)[];
  info: NodeStaticInfo;
}

const NON_ACCUMULABLE_UNITS: ReadonlySet<PlotUnit> = new Set([
  "bpm",
  "ms",
  "percent",
  "pounds",
  "kilograms",
]);

function isPercentileAggregation(
  agg: PlotFormulaSourceSeries["aggregation"],
): boolean {
  return agg === "p50" || agg === "p90";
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
): {
  match: T | null;
  status: "ok" | "missing" | "ambiguous";
  reason: string | null;
} {
  const byReq = candidates.filter((s) => s.requestId === ref.requestId);
  if (byReq.length === 0) {
    return {
      match: null,
      status: "missing",
      reason: `Referenced series "${ref.requestId}" was not found in the query.`,
    };
  }

  if (ref.groupPath && ref.groupPath.length > 0) {
    const matched = byReq.filter((s) => matchesGroupPath(s, ref.groupPath!));
    if (matched.length === 1) {
      return { match: matched[0]!, status: "ok", reason: null };
    }
    if (matched.length === 0) {
      const pathDesc = ref.groupPath
        .map((p) => `${p.dimension}=${p.key}`)
        .join(", ");
      return {
        match: null,
        status: "missing",
        reason: `Series "${ref.requestId}" has no slice matching [${pathDesc}].`,
      };
    }
    return {
      match: null,
      status: "ambiguous",
      reason: `Series "${ref.requestId}" matched multiple slices for the requested groupPath.`,
    };
  }

  if (ref.breakdownKey != null) {
    const matched = byReq.filter((s) => s.breakdownKey === ref.breakdownKey);
    if (matched.length === 1) {
      return { match: matched[0]!, status: "ok", reason: null };
    }
    if (matched.length === 0) {
      return {
        match: null,
        status: "missing",
        reason: `Series "${ref.requestId}" has no slice for breakdownKey "${ref.breakdownKey}".`,
      };
    }
    return {
      match: null,
      status: "ambiguous",
      reason: `Series "${ref.requestId}" matched multiple slices for breakdownKey "${ref.breakdownKey}".`,
    };
  }

  if (byReq.length === 1) {
    return { match: byReq[0]!, status: "ok", reason: null };
  }

  const rollup = byReq.find((s) => s.role === "rollup" && !s.path?.length);
  if (rollup) {
    return { match: rollup, status: "ok", reason: null };
  }

  return {
    match: null,
    status: "ambiguous",
    reason: `Series "${ref.requestId}" is grouped into ${byReq.length} slices; specify an explicit breakdownKey or groupPath.`,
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
  const rootIndex = expression.root ?? nodes.length - 1;

  const visit = (index: number, role: PlotFormulaDependencyRole) => {
    const node = nodes[index];
    if (!node) return;
    if (node.op === "ref") {
      let set = roles.get(index);
      if (!set) {
        set = new Set();
        roles.set(index, set);
      }
      set.add(role);
      return;
    }
    switch (node.op) {
      case "const":
        return;
      case "add":
      case "sub":
      case "mul":
        visit(node.left, role);
        visit(node.right, role);
        return;
      case "div":
        visit(node.left, role === "operand" ? "numerator" : role);
        visit(node.right, "denominator");
        return;
      case "ratio":
        visit(node.numerator, role === "operand" ? "numerator" : role);
        visit(node.denominator, "denominator");
        return;
      case "abs":
      case "neg":
      case "lag":
      case "change":
      case "rolling_mean":
      case "rolling_sum":
      case "cumulative":
        visit(node.input, role);
        return;
    }
  };

  visit(rootIndex, "operand");
  return roles;
}

function finalizeUnit(unit: InternalUnit): PlotUnit {
  return unit === "dimensionless" ? "count" : unit;
}

type StaticCheckResult =
  | { ok: true; info: NodeStaticInfo }
  | { ok: false; code: PlotFormulaReasonCode; reason: string };

function checkBinaryStaticType(
  node: Extract<PlotFormulaNode, { op: "add" | "sub" | "mul" | "div" }>,
  left: NodeStaticInfo,
  right: NodeStaticInfo,
): StaticCheckResult {
  if (node.op === "add" || node.op === "sub") {
    if (left.isConstant && right.isConstant) {
      return { ok: true, info: { ...left } };
    }
    if (left.isConstant) {
      return { ok: true, info: { ...right, isConstant: false } };
    }
    if (right.isConstant) {
      return { ok: true, info: { ...left, isConstant: false } };
    }
    if (left.unit !== right.unit) {
      return {
        ok: false,
        code: "incompatible_units",
        reason: `Cannot ${node.op === "add" ? "add" : "subtract"} incompatible units (${left.unit} and ${right.unit}).`,
      };
    }
    return {
      ok: true,
      info: {
        unit: left.unit,
        isConstant: false,
        aggregation:
          left.aggregation === "sum" && right.aggregation === "sum"
            ? "sum"
            : left.aggregation,
        missingPolicy:
          left.missingPolicy === "gap" || right.missingPolicy === "gap"
            ? "gap"
            : "zero",
        additive:
          left.additive &&
          right.additive &&
          !left.isPercentile &&
          !right.isPercentile,
        isPercentile: left.isPercentile || right.isPercentile,
        countNoun: left.countNoun,
        primaryMetric: left.primaryMetric ?? right.primaryMetric,
        ratioMode: null,
      },
    };
  }

  if (node.op === "mul") {
    if (left.unit === "dimensionless" && right.unit === "dimensionless") {
      return {
        ok: true,
        info: { ...left, isConstant: left.isConstant && right.isConstant },
      };
    }
    if (left.unit === "dimensionless") {
      return { ok: true, info: { ...right, isConstant: false } };
    }
    if (right.unit === "dimensionless") {
      return { ok: true, info: { ...left, isConstant: false } };
    }
    return {
      ok: false,
      code: "incompatible_units",
      reason: `Cannot multiply two dimensional units (${left.unit} × ${right.unit}). Multiply by a dimensionless constant or ratio instead.`,
    };
  }

  // div
  if (right.unit === "dimensionless") {
    return {
      ok: true,
      info: {
        ...left,
        isConstant: left.isConstant && right.isConstant,
        additive: false,
        aggregation: "avg",
        ratioMode: null,
      },
    };
  }
  if (left.unit === right.unit) {
    return {
      ok: true,
      info: {
        unit: "dimensionless",
        isConstant: left.isConstant && right.isConstant,
        aggregation: "avg",
        missingPolicy: "gap",
        additive: false,
        isPercentile: false,
        countNoun: left.countNoun,
        primaryMetric: left.primaryMetric ?? right.primaryMetric,
        ratioMode: null,
      },
    };
  }
  if (right.unit === "count" && left.unit !== "dimensionless") {
    return {
      ok: true,
      info: {
        unit: left.unit,
        isConstant: false,
        aggregation: "avg",
        missingPolicy: "gap",
        additive: false,
        isPercentile: false,
        countNoun: left.countNoun,
        primaryMetric: left.primaryMetric ?? right.primaryMetric,
        ratioMode: null,
      },
    };
  }
  return {
    ok: false,
    code: "incompatible_units",
    reason: `Cannot divide ${left.unit} by ${right.unit}. Use matching units or a count denominator.`,
  };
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
    return {
      ok: true,
      info: {
        unit: node.scale === "percent" ? "percent" : "dimensionless",
        isConstant: num.isConstant && den.isConstant,
        aggregation: "avg",
        missingPolicy: "gap",
        additive: false,
        isPercentile: false,
        countNoun: den.countNoun,
        primaryMetric: num.primaryMetric ?? den.primaryMetric,
        ratioMode: node.mode,
      },
    };
  }
  if (den.unit === "count" && num.unit !== "dimensionless") {
    if (node.scale === "percent") {
      return {
        ok: false,
        code: "incompatible_units",
        reason: `Ratio of ${num.unit} per count cannot be scaled as a percentage; use scale="unit".`,
      };
    }
    return {
      ok: true,
      info: {
        unit: num.unit,
        isConstant: false,
        aggregation: "avg",
        missingPolicy: "gap",
        additive: false,
        isPercentile: false,
        countNoun: den.countNoun,
        primaryMetric: num.primaryMetric ?? den.primaryMetric,
        ratioMode: node.mode,
      },
    };
  }
  return {
    ok: false,
    code: "incompatible_units",
    reason: `Cannot compute ratio of ${num.unit} to ${den.unit}. Use matching units or a count denominator.`,
  };
}

function checkNodeStaticType(
  node: PlotFormulaNode,
  nodeInfos: readonly NodeStaticInfo[],
  warnings: string[],
): StaticCheckResult {
  switch (node.op) {
    case "ref":
      return {
        ok: false,
        code: "invalid_expression",
        reason: "Internal error: ref must be resolved prior to type checking.",
      };
    case "const":
      return {
        ok: true,
        info: {
          unit: "dimensionless",
          isConstant: true,
          aggregation: "avg",
          missingPolicy: "zero",
          additive: false,
          isPercentile: false,
          countNoun: ["value", "values"],
          primaryMetric: null,
          ratioMode: null,
        },
      };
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
    case "abs":
    case "neg": {
      const input = nodeInfos[node.input]!;
      return {
        ok: true,
        info: {
          ...input,
          ratioMode: null,
        },
      };
    }
    case "lag": {
      const input = nodeInfos[node.input]!;
      return {
        ok: true,
        info: {
          ...input,
          missingPolicy: "gap",
          additive: false,
          ratioMode: null,
        },
      };
    }
    case "change": {
      const input = nodeInfos[node.input]!;
      return {
        ok: true,
        info: {
          ...input,
          unit: node.mode === "percent" ? "percent" : input.unit,
          aggregation: "avg",
          missingPolicy: "gap",
          additive: false,
          ratioMode: null,
        },
      };
    }
    case "rolling_mean": {
      const input = nodeInfos[node.input]!;
      if (input.isPercentile) {
        warnings.push(
          "Rolling mean of percentile series averages bucket quantiles rather than recomputing the pooled quantile.",
        );
      }
      return {
        ok: true,
        info: {
          ...input,
          aggregation: "avg",
          missingPolicy: "gap",
          additive: false,
          ratioMode: null,
        },
      };
    }
    case "rolling_sum":
    case "cumulative": {
      const input = nodeInfos[node.input]!;
      if (input.isPercentile) {
        return {
          ok: false,
          code: "incompatible_population",
          reason: `Cannot apply ${node.op} to percentile series; percentiles are not additive across buckets.`,
        };
      }
      if (
        input.unit !== "dimensionless" &&
        NON_ACCUMULABLE_UNITS.has(input.unit)
      ) {
        return {
          ok: false,
          code: "incompatible_population",
          reason: `Cannot apply ${node.op} to non-additive ${input.unit} series.`,
        };
      }
      return {
        ok: true,
        info: {
          ...input,
          aggregation: "sum",
          missingPolicy:
            node.op === "rolling_sum" ? "gap" : input.missingPolicy,
          additive: false,
          ratioMode: null,
        },
      };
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
      nodeCount: request.expression.nodes.length,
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

  let firstFailure: { code: PlotFormulaReasonCode; reason: string } | null =
    null;

  for (let i = 0; i < expr.nodes.length; i++) {
    const node = expr.nodes[i]!;
    if (node.op === "ref") {
      const roles =
        refRoles.get(i) ?? new Set<PlotFormulaDependencyRole>(["operand"]);
      const resolved = resolveRefMatch(node, seriesDescriptors);
      if (resolved.match && resolved.match.authorized === false) {
        const reason = `Access denied for ${resolved.match.label}.`;
        for (const role of roles) {
          dependencies.push({
            requestId: node.requestId,
            seriesId: null,
            metric: resolved.match.metric,
            label: resolved.match.label,
            breakdownKey: node.breakdownKey ?? null,
            groupPath: node.groupPath,
            role,
            status: "denied",
            reason,
          });
        }
        firstFailure ??= { code: "denied_dependency", reason };
        nodeInfos.push({
          unit: resolved.match.unit,
          isConstant: false,
          aggregation: resolved.match.aggregation,
          missingPolicy: resolved.match.missingPolicy,
          additive: resolved.match.additive,
          isPercentile: isPercentileAggregation(resolved.match.aggregation),
          countNoun: ["item", "items"],
          primaryMetric: resolved.match.metric,
          ratioMode: null,
        });
        continue;
      }

      if (!resolved.match) {
        const code: PlotFormulaReasonCode =
          resolved.status === "ambiguous"
            ? "ambiguous_dependency"
            : "missing_dependency";
        for (const role of roles) {
          dependencies.push({
            requestId: node.requestId,
            seriesId: null,
            metric: null,
            label: node.label ?? null,
            breakdownKey: node.breakdownKey ?? null,
            groupPath: node.groupPath,
            role,
            status: resolved.status,
            reason: resolved.reason,
          });
        }
        firstFailure ??= {
          code,
          reason: resolved.reason ?? "Unresolved formula dependency.",
        };
        nodeInfos.push({
          unit: "dimensionless",
          isConstant: false,
          aggregation: "avg",
          missingPolicy: "gap",
          additive: false,
          isPercentile: false,
          countNoun: ["item", "items"],
          primaryMetric: null,
          ratioMode: null,
        });
        continue;
      }

      if (
        granularity &&
        resolved.match.supportedGranularities &&
        !resolved.match.supportedGranularities.includes(granularity)
      ) {
        firstFailure ??= {
          code: "incompatible_grain",
          reason: `${resolved.match.label} does not support ${granularity} granularity.`,
        };
      }

      for (const role of roles) {
        dependencies.push({
          requestId: node.requestId,
          seriesId: null,
          metric: resolved.match.metric,
          label: resolved.match.label,
          breakdownKey:
            resolved.match.breakdownKey ?? node.breakdownKey ?? null,
          groupPath: node.groupPath,
          role,
          status: "ok",
          reason: null,
        });
      }
      nodeInfos.push({
        unit: resolved.match.unit,
        isConstant: false,
        aggregation: resolved.match.aggregation,
        missingPolicy: resolved.match.missingPolicy,
        additive: resolved.match.additive,
        isPercentile: isPercentileAggregation(resolved.match.aggregation),
        countNoun: ["item", "items"],
        primaryMetric: resolved.match.metric,
        ratioMode: null,
      });
      continue;
    }

    if (firstFailure) {
      // Keep scanning to gather all dependency statuses, pushing placeholder info.
      nodeInfos.push({
        unit: "dimensionless",
        isConstant: false,
        aggregation: "avg",
        missingPolicy: "gap",
        additive: false,
        isPercentile: false,
        countNoun: ["item", "items"],
        primaryMetric: null,
        ratioMode: null,
      });
      continue;
    }

    const checked = checkNodeStaticType(node, nodeInfos, warnings);
    if (!checked.ok) {
      firstFailure = { code: checked.code, reason: checked.reason };
      nodeInfos.push({
        unit: "dimensionless",
        isConstant: false,
        aggregation: "avg",
        missingPolicy: "gap",
        additive: false,
        isPercentile: false,
        countNoun: ["item", "items"],
        primaryMetric: null,
        ratioMode: null,
      });
    } else {
      nodeInfos.push(checked.info);
    }
  }

  if (firstFailure) {
    return {
      valid: false,
      inferredUnit: null,
      reasonCode: firstFailure.code,
      reason: firstFailure.reason,
      warnings,
      displayFormula,
      depth,
      nodeCount: expr.nodes.length,
      ratioMode: null,
      dependencies,
    };
  }

  const rootInfo = nodeInfos[rootIndex]!;
  return {
    valid: true,
    inferredUnit: finalizeUnit(rootInfo.unit),
    reasonCode: null,
    reason: null,
    warnings,
    displayFormula,
    depth,
    nodeCount: expr.nodes.length,
    ratioMode: rootInfo.ratioMode,
    dependencies,
  };
}

function evalBinaryBuckets(
  op: "add" | "sub" | "mul" | "div",
  left: NodeEvalValue,
  right: NodeEvalValue,
  values: (number | null)[],
  bucketReasons: (PlotFormulaReasonCode | null)[],
) {
  for (let b = 0; b < values.length; b++) {
    const lv = left.values[b];
    const rv = right.values[b];
    if (lv === null || lv === undefined) {
      bucketReasons[b] = left.bucketReasons[b] ?? "missing_input";
      continue;
    }
    if (rv === null || rv === undefined) {
      bucketReasons[b] = right.bucketReasons[b] ?? "missing_input";
      continue;
    }
    if (op === "div" && rv === 0) {
      bucketReasons[b] = "division_by_zero";
      continue;
    }
    const res =
      op === "add"
        ? lv + rv
        : op === "sub"
          ? lv - rv
          : op === "mul"
            ? lv * rv
            : lv / rv;
    if (!Number.isFinite(res)) {
      bucketReasons[b] = "non_finite_result";
      continue;
    }
    values[b] = res;
  }
}

function evalRatioBuckets(
  num: NodeEvalValue,
  den: NodeEvalValue,
  scale: "percent" | "unit",
  values: (number | null)[],
  bucketReasons: (PlotFormulaReasonCode | null)[],
) {
  const multiplier = scale === "percent" ? 100 : 1;
  for (let b = 0; b < values.length; b++) {
    const nv = num.values[b];
    const dv = den.values[b];
    if (nv === null || nv === undefined) {
      bucketReasons[b] = num.bucketReasons[b] ?? "missing_input";
      continue;
    }
    if (dv === null || dv === undefined) {
      bucketReasons[b] = den.bucketReasons[b] ?? "missing_input";
      continue;
    }
    if (dv === 0) {
      bucketReasons[b] = "division_by_zero";
      continue;
    }
    const res = (nv / dv) * multiplier;
    if (!Number.isFinite(res)) {
      bucketReasons[b] = "non_finite_result";
      continue;
    }
    values[b] = res;
  }
}

function evalChangeBuckets(
  node: Extract<PlotFormulaNode, { op: "change" }>,
  input: NodeEvalValue,
  values: (number | null)[],
  bucketReasons: (PlotFormulaReasonCode | null)[],
) {
  for (let b = 0; b < values.length; b++) {
    if (b < node.offset) {
      bucketReasons[b] = "lag_out_of_range";
      continue;
    }
    const curr = input.values[b];
    const prev = input.values[b - node.offset];
    if (curr === null || curr === undefined) {
      bucketReasons[b] = input.bucketReasons[b] ?? "missing_input";
      continue;
    }
    if (prev === null || prev === undefined) {
      bucketReasons[b] =
        input.bucketReasons[b - node.offset] ?? "missing_input";
      continue;
    }
    if (node.mode === "percent") {
      if (prev === 0) {
        bucketReasons[b] = "division_by_zero";
        continue;
      }
      const pct = ((curr - prev) / Math.abs(prev)) * 100;
      if (!Number.isFinite(pct)) {
        bucketReasons[b] = "non_finite_result";
        continue;
      }
      values[b] = pct;
    } else {
      values[b] = curr - prev;
    }
  }
}

function evalRollingBuckets(
  node: Extract<PlotFormulaNode, { op: "rolling_mean" | "rolling_sum" }>,
  input: NodeEvalValue,
  values: (number | null)[],
  bucketReasons: (PlotFormulaReasonCode | null)[],
  warnings: string[],
) {
  let skippedCoverage = 0;
  const minObserved = Math.max(1, Math.ceil(node.window * node.minCoverage));
  for (let b = 0; b < values.length; b++) {
    const curr = input.values[b];
    if (node.requireCurrent && (curr === null || curr === undefined)) {
      bucketReasons[b] = input.bucketReasons[b] ?? "missing_input";
      continue;
    }
    const start = Math.max(0, b - node.window + 1);
    let sum = 0;
    let count = 0;
    for (let j = start; j <= b; j++) {
      const v = input.values[j];
      if (v !== null && v !== undefined && Number.isFinite(v)) {
        sum += v;
        count += 1;
      }
    }
    if (count < minObserved) {
      bucketReasons[b] = "insufficient_window_coverage";
      skippedCoverage += 1;
      continue;
    }
    values[b] = node.op === "rolling_mean" ? sum / count : sum;
  }
  if (skippedCoverage > 0) {
    warnings.push(
      `${node.op === "rolling_mean" ? "Rolling mean" : "Rolling sum"} (window ${node.window}) left ${skippedCoverage} bucket(s) blank due to < ${Math.round(node.minCoverage * 100)}% window coverage.`,
    );
  }
}

function evaluateNodeValues(
  expr: PlotFormulaExpression,
  nodeInfos: readonly NodeStaticInfo[],
  refValuesByNodeIndex: ReadonlyMap<number, readonly (number | null)[]>,
  bucketCount: number,
  warnings: string[],
): {
  rootValues: (number | null)[];
  rootReasons: (PlotFormulaReasonCode | null)[];
  allNodes: NodeEvalValue[];
} {
  const evaluated: NodeEvalValue[] = [];

  for (let i = 0; i < expr.nodes.length; i++) {
    const node = expr.nodes[i]!;
    const info = nodeInfos[i]!;
    const values = Array.from(
      { length: bucketCount },
      (): number | null => null,
    );
    const bucketReasons = Array.from(
      { length: bucketCount },
      (): PlotFormulaReasonCode | null => null,
    );

    switch (node.op) {
      case "ref": {
        const src = refValuesByNodeIndex.get(i)!;
        for (let b = 0; b < bucketCount; b++) {
          const v = src[b];
          if (v === null || v === undefined || !Number.isFinite(v)) {
            values[b] = null;
            bucketReasons[b] = "missing_input";
          } else {
            values[b] = v;
          }
        }
        break;
      }
      case "const": {
        for (let b = 0; b < bucketCount; b++) {
          values[b] = node.value;
        }
        break;
      }
      case "add":
      case "sub":
      case "mul":
      case "div":
        evalBinaryBuckets(
          node.op,
          evaluated[node.left]!,
          evaluated[node.right]!,
          values,
          bucketReasons,
        );
        break;
      case "ratio":
        evalRatioBuckets(
          evaluated[node.numerator]!,
          evaluated[node.denominator]!,
          node.scale,
          values,
          bucketReasons,
        );
        break;
      case "abs":
      case "neg": {
        const input = evaluated[node.input]!;
        for (let b = 0; b < bucketCount; b++) {
          const v = input.values[b];
          if (v === null || v === undefined) {
            bucketReasons[b] = input.bucketReasons[b] ?? "missing_input";
            continue;
          }
          values[b] = node.op === "abs" ? Math.abs(v) : -v;
        }
        break;
      }
      case "lag": {
        const input = evaluated[node.input]!;
        for (let b = 0; b < bucketCount; b++) {
          if (b < node.offset) {
            bucketReasons[b] = "lag_out_of_range";
            continue;
          }
          const v = input.values[b - node.offset];
          if (v === null || v === undefined) {
            bucketReasons[b] =
              input.bucketReasons[b - node.offset] ?? "missing_input";
            continue;
          }
          values[b] = v;
        }
        break;
      }
      case "change":
        evalChangeBuckets(node, evaluated[node.input]!, values, bucketReasons);
        break;
      case "rolling_mean":
      case "rolling_sum":
        evalRollingBuckets(
          node,
          evaluated[node.input]!,
          values,
          bucketReasons,
          warnings,
        );
        break;
      case "cumulative": {
        const input = evaluated[node.input]!;
        let running = 0;
        let hasStarted = false;
        for (let b = 0; b < bucketCount; b++) {
          const v = input.values[b];
          if (v === null || v === undefined) {
            if (node.resetOnGap) {
              running = 0;
              hasStarted = false;
            }
            bucketReasons[b] = input.bucketReasons[b] ?? "missing_input";
            continue;
          }
          running += v;
          hasStarted = true;
          values[b] = running;
        }
        if (!hasStarted && bucketCount > 0) {
          warnings.push("Cumulative formula has no observed buckets in range.");
        }
        break;
      }
    }

    evaluated.push({ values, bucketReasons, info });
  }

  const rootIndex = expr.root ?? expr.nodes.length - 1;
  const rootEval = evaluated[rootIndex]!;
  return {
    rootValues: rootEval.values,
    rootReasons: rootEval.bucketReasons,
    allNodes: evaluated,
  };
}

function computeFormulaTotal(
  expr: PlotFormulaExpression,
  allNodes: readonly NodeEvalValue[],
): number | null {
  const rootIndex = expr.root ?? expr.nodes.length - 1;
  const rootNode = expr.nodes[rootIndex]!;
  const rootEval = allNodes[rootIndex]!;

  if (rootNode.op === "ratio") {
    if (rootNode.mode === "ratio_of_sums") {
      const num = allNodes[rootNode.numerator]!;
      const den = allNodes[rootNode.denominator]!;
      let numSum = 0;
      let denSum = 0;
      let pairs = 0;
      for (let b = 0; b < num.values.length; b++) {
        const nv = num.values[b];
        const dv = den.values[b];
        if (
          nv !== null &&
          nv !== undefined &&
          dv !== null &&
          dv !== undefined &&
          Number.isFinite(nv) &&
          Number.isFinite(dv)
        ) {
          numSum += nv;
          denSum += dv;
          pairs += 1;
        }
      }
      if (pairs === 0 || denSum === 0) return null;
      const multiplier = rootNode.scale === "percent" ? 100 : 1;
      const total = (numSum / denSum) * multiplier;
      return Number.isFinite(total) ? total : null;
    }
    // average_of_ratios
    const valid = rootEval.values.filter(
      (v): v is number => v !== null && Number.isFinite(v),
    );
    if (valid.length === 0) return null;
    return valid.reduce((acc, v) => acc + v, 0) / valid.length;
  }

  if (rootNode.op === "cumulative") {
    for (let b = rootEval.values.length - 1; b >= 0; b--) {
      const v = rootEval.values[b];
      if (v !== null && v !== undefined && Number.isFinite(v)) return v;
    }
    return null;
  }

  const valid = rootEval.values.filter(
    (v): v is number => v !== null && Number.isFinite(v),
  );
  if (valid.length === 0) return null;

  if (rootEval.info.aggregation === "sum" && rootEval.info.additive) {
    return valid.reduce((acc, v) => acc + v, 0);
  }
  return valid.reduce((acc, v) => acc + v, 0) / valid.length;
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
  primaryMetric?: string | null;
  unit?: PlotUnit;
}): PlotFormulaSeriesOut {
  const { request, bucketCount, reasonCode, reason } = params;
  return {
    id: `formula:${request.id}`,
    requestId: request.id,
    metric: params.primaryMetric ?? `formula:${request.id}`,
    label: request.label,
    unit: params.unit ?? "count",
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
  const parsed = plotFormulaExpressionSchema.safeParse(request.expression);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return makeUnavailableFormulaSeries({
      request,
      rank,
      bucketCount: ctx.bucketCount,
      reasonCode: "invalid_expression",
      reason: firstIssue?.message ?? "Invalid formula expression.",
      displayFormula: "",
      warnings: [],
      dependencies: [],
    });
  }

  const expr = parsed.data;
  const rootIndex = expr.root ?? expr.nodes.length - 1;
  const refRoles = collectRefRoles(expr);
  const warnings: string[] = [];
  const dependencies: PlotFormulaDependency[] = [];
  const resolvedSeriesByNode = new Map<number, PlotFormulaSourceSeries>();
  const nodeInfos: NodeStaticInfo[] = [];

  let hardFailure: { code: PlotFormulaReasonCode; reason: string } | null =
    null;

  for (let i = 0; i < expr.nodes.length; i++) {
    const node = expr.nodes[i]!;
    if (node.op !== "ref") continue;

    const roles =
      refRoles.get(i) ?? new Set<PlotFormulaDependencyRole>(["operand"]);

    // 1. Authorization check FIRST (must never leak existence or fabricate values).
    const deniedReason = getDeniedReason(ctx.deniedRequestIds, node.requestId);
    if (deniedReason !== null) {
      for (const role of roles) {
        dependencies.push({
          requestId: node.requestId,
          seriesId: null,
          metric: null,
          label: node.label ?? null,
          breakdownKey: node.breakdownKey ?? null,
          groupPath: node.groupPath,
          role,
          status: "denied",
          reason: deniedReason,
        });
      }
      hardFailure ??= { code: "denied_dependency", reason: deniedReason };
      continue;
    }

    // 2. Resolve explicit requestId + breakdownKey/groupPath.
    const resolved = resolveRefMatch(node, ctx.series);
    if (!resolved.match) {
      const code: PlotFormulaReasonCode =
        resolved.status === "ambiguous"
          ? "ambiguous_dependency"
          : "missing_dependency";
      for (const role of roles) {
        dependencies.push({
          requestId: node.requestId,
          seriesId: null,
          metric: null,
          label: node.label ?? null,
          breakdownKey: node.breakdownKey ?? null,
          groupPath: node.groupPath,
          role,
          status: resolved.status,
          reason: resolved.reason,
        });
      }
      hardFailure ??= {
        code,
        reason: resolved.reason ?? "Unresolved formula dependency.",
      };
      continue;
    }

    // 3. Grain alignment check.
    if (resolved.match.values.length !== ctx.bucketCount) {
      const reason = `Series "${resolved.match.label}" has ${resolved.match.values.length} buckets; expected ${ctx.bucketCount} aligned ${ctx.granularity} buckets.`;
      for (const role of roles) {
        dependencies.push({
          requestId: node.requestId,
          seriesId: resolved.match.id,
          metric: resolved.match.metric,
          label: resolved.match.label,
          breakdownKey: resolved.match.breakdownKey,
          groupPath: node.groupPath,
          role,
          status: "ok",
          reason: null,
        });
      }
      hardFailure ??= { code: "incompatible_grain", reason };
      continue;
    }

    resolvedSeriesByNode.set(i, resolved.match);
    for (const role of roles) {
      dependencies.push({
        requestId: node.requestId,
        seriesId: resolved.match.id,
        metric: resolved.match.metric,
        label: resolved.match.label,
        breakdownKey: resolved.match.breakdownKey,
        groupPath: node.groupPath,
        role,
        status: "ok",
        reason: null,
      });
    }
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

  if (hardFailure) {
    return makeUnavailableFormulaSeries({
      request,
      rank,
      bucketCount: ctx.bucketCount,
      reasonCode: hardFailure.code,
      reason: hardFailure.reason,
      displayFormula,
      warnings,
      dependencies,
    });
  }

  // 4. Unit & population type checking across all nodes.
  for (let i = 0; i < expr.nodes.length; i++) {
    const node = expr.nodes[i]!;
    if (node.op === "ref") {
      const src = resolvedSeriesByNode.get(i)!;
      nodeInfos.push({
        unit: src.unit,
        isConstant: false,
        aggregation: src.aggregation,
        missingPolicy: src.missingPolicy,
        additive: src.additive,
        isPercentile: isPercentileAggregation(src.aggregation),
        countNoun: src.countNoun,
        primaryMetric: src.metric,
        ratioMode: null,
      });
      continue;
    }

    const checked = checkNodeStaticType(node, nodeInfos, warnings);
    if (!checked.ok) {
      return makeUnavailableFormulaSeries({
        request,
        rank,
        bucketCount: ctx.bucketCount,
        reasonCode: checked.code,
        reason: checked.reason,
        displayFormula,
        warnings,
        dependencies,
      });
    }
    nodeInfos.push(checked.info);
  }

  // 5. Evaluate primary bucket values.
  const primaryRefValues = new Map<number, readonly (number | null)[]>();
  for (const [nodeIdx, src] of resolvedSeriesByNode) {
    primaryRefValues.set(nodeIdx, src.values);
  }
  const primaryEval = evaluateNodeValues(
    expr,
    nodeInfos,
    primaryRefValues,
    ctx.bucketCount,
    warnings,
  );
  // Preserve the provider's distinct count or pooled percentile on a direct reference.
  const direct = resolvedSeriesByNode.get(rootIndex);
  const total = direct
    ? direct.total
    : computeFormulaTotal(expr, primaryEval.allNodes);

  // 6. Evaluate comparison series if every referenced series has aligned compareValues.
  let compareValues: (number | null)[] | null = null;
  let compareTotal: number | null = null;
  const allHaveCompare =
    resolvedSeriesByNode.size > 0 &&
    Array.from(resolvedSeriesByNode.values()).every(
      (src) =>
        src.compareValues != null &&
        src.compareValues.length === ctx.bucketCount,
    );
  if (allHaveCompare) {
    const compareRefValues = new Map<number, readonly (number | null)[]>();
    for (const [nodeIdx, src] of resolvedSeriesByNode) {
      compareRefValues.set(nodeIdx, src.compareValues!);
    }
    const compareWarnings: string[] = [];
    const compareEval = evaluateNodeValues(
      expr,
      nodeInfos,
      compareRefValues,
      ctx.bucketCount,
      compareWarnings,
    );
    compareValues = compareEval.rootValues;
    compareTotal = direct
      ? (direct.compareTotal ?? null)
      : computeFormulaTotal(expr, compareEval.allNodes);
  }

  const rootInfo = nodeInfos[rootIndex]!;
  const observedCount = primaryEval.rootValues.filter(
    (v) => v !== null && Number.isFinite(v),
  ).length;
  const coverage = ctx.bucketCount > 0 ? observedCount / ctx.bucketCount : 0;

  // Summarize bucket-level unavailability reasons for exclusions & status.
  const reasonCounts = new Map<PlotFormulaReasonCode, number>();
  for (const r of primaryEval.rootReasons) {
    if (r) {
      reasonCounts.set(r, (reasonCounts.get(r) ?? 0) + 1);
    }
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

  const quality: PlotFormulaQuality[] = primaryEval.rootValues.map((v, index) =>
    v === null ? "missing" : (direct?.meta?.quality?.[index] ?? "observed"),
  );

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
    values: primaryEval.rootValues,
    compareValues,
    total,
    compareTotal,
    count: observedCount,
    drill: null,
    meta: {
      sampleCount: observedCount,
      exclusions: exclusions.length > 0 ? exclusions : undefined,
      quality,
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
      bucketReasons: primaryEval.rootReasons,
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
