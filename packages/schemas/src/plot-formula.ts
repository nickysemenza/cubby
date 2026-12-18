import { z } from "zod";

import {
  plotAggregationSchema,
  plotGroupBySchema,
  plotMissingPolicySchema,
  plotSemanticToneSchema,
  plotSeriesRoleSchema,
  plotUnitSchema,
} from "./plot-primitives";

/**
 * Bounded flat-node formula schemas for Cubby charts (master spec sections 4–5).
 *
 * Design invariants:
 * - Zero runtime imports of `./plot` (root re-exports from `@cubby/schemas/plot`).
 * - Flat typed node array referencing strictly earlier indexes (`0..i-1`):
 *   no recursive Zod, no `eval`, deterministic DAG order, Swift/codegen friendly.
 * - Explicit `requestId` + grouping keys (`breakdownKey` / `groupPath`) for every
 *   series reference; never positional series assumptions.
 */

export const PLOT_FORMULA_VERSION = 1 as const;
export const PLOT_FORMULA_MAX_NODES = 24;
export const PLOT_FORMULA_MAX_DEPTH = 6;
export const PLOT_FORMULA_MAX_FORMULAS = 6;
export const PLOT_FORMULA_MAX_LAG = 366;
export const PLOT_FORMULA_MAX_ROLLING_WINDOW = 366;

/** Explicit dimension key pair for multi-dimensional grouping references. */
export const plotFormulaGroupKeySchema = z.object({
  dimension: plotGroupBySchema,
  key: z.string().min(1).max(128),
});
export type PlotFormulaGroupKey = z.infer<typeof plotFormulaGroupKeySchema>;

const plotFormulaNodeIndexSchema = z
  .number()
  .int()
  .min(0)
  .max(PLOT_FORMULA_MAX_NODES - 1);

export const plotFormulaRatioModeSchema = z.enum([
  "ratio_of_sums",
  "average_of_ratios",
]);
export type PlotFormulaRatioMode = z.infer<typeof plotFormulaRatioModeSchema>;

export const plotFormulaRatioScaleSchema = z.enum(["percent", "unit"]);
export type PlotFormulaRatioScale = z.infer<typeof plotFormulaRatioScaleSchema>;

export const plotFormulaChangeModeSchema = z.enum(["absolute", "percent"]);
export type PlotFormulaChangeMode = z.infer<typeof plotFormulaChangeModeSchema>;

/**
 * Flat, non-recursive discriminated union of formula AST nodes.
 * Every index field points strictly to an earlier element in `nodes[]`.
 */
export const plotFormulaNodeSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("ref"),
    /** Stable series request ID (`PlotSeriesRequest.seriesKey` or `s0`, `s1`, ...). */
    requestId: z.string().min(1).max(64),
    /** Optional explicit single-dimension breakdown key (e.g. `"rem"`, `"other"`). */
    breakdownKey: z.string().min(1).max(128).nullable().optional(),
    /** Optional explicit multi-dimension grouping path (1..3 unique dimensions). */
    groupPath: z.array(plotFormulaGroupKeySchema).min(1).max(3).optional(),
    /** Optional human-readable label for preview/display. */
    label: z.string().min(1).max(80).optional(),
  }),
  z.object({
    op: z.literal("const"),
    value: z.number().finite(),
    label: z.string().min(1).max(40).optional(),
  }),
  z.object({
    op: z.literal("add"),
    left: plotFormulaNodeIndexSchema,
    right: plotFormulaNodeIndexSchema,
  }),
  z.object({
    op: z.literal("sub"),
    left: plotFormulaNodeIndexSchema,
    right: plotFormulaNodeIndexSchema,
  }),
  z.object({
    op: z.literal("mul"),
    left: plotFormulaNodeIndexSchema,
    right: plotFormulaNodeIndexSchema,
  }),
  z.object({
    op: z.literal("div"),
    left: plotFormulaNodeIndexSchema,
    right: plotFormulaNodeIndexSchema,
  }),
  z.object({
    op: z.literal("ratio"),
    numerator: plotFormulaNodeIndexSchema,
    denominator: plotFormulaNodeIndexSchema,
    mode: plotFormulaRatioModeSchema.default("ratio_of_sums"),
    scale: plotFormulaRatioScaleSchema.default("percent"),
  }),
  z.object({
    op: z.literal("abs"),
    input: plotFormulaNodeIndexSchema,
  }),
  z.object({
    op: z.literal("neg"),
    input: plotFormulaNodeIndexSchema,
  }),
  z.object({
    op: z.literal("lag"),
    input: plotFormulaNodeIndexSchema,
    offset: z.number().int().min(1).max(PLOT_FORMULA_MAX_LAG),
  }),
  z.object({
    op: z.literal("change"),
    input: plotFormulaNodeIndexSchema,
    offset: z.number().int().min(1).max(PLOT_FORMULA_MAX_LAG).default(1),
    mode: plotFormulaChangeModeSchema.default("absolute"),
  }),
  z.object({
    op: z.literal("rolling_mean"),
    input: plotFormulaNodeIndexSchema,
    window: z.number().int().min(2).max(PLOT_FORMULA_MAX_ROLLING_WINDOW),
    /** Master spec section 2: require a current observation for ordinary rolling means. */
    requireCurrent: z.boolean().default(true),
    /** Minimum observed fraction (0..1) of the trailing window required to emit a value. */
    minCoverage: z.number().min(0).max(1).default(0.5),
  }),
  z.object({
    op: z.literal("rolling_sum"),
    input: plotFormulaNodeIndexSchema,
    window: z.number().int().min(2).max(PLOT_FORMULA_MAX_ROLLING_WINDOW),
    requireCurrent: z.boolean().default(true),
    minCoverage: z.number().min(0).max(1).default(0.5),
  }),
  z.object({
    op: z.literal("cumulative"),
    input: plotFormulaNodeIndexSchema,
    /** When true, resets running total after a missing (`null`) bucket. */
    resetOnGap: z.boolean().default(false),
  }),
]);
export type PlotFormulaNode = z.infer<typeof plotFormulaNodeSchema>;
export type PlotFormulaOp = PlotFormulaNode["op"];

/** Return the child node indexes referenced by a formula node. */
export function getFormulaNodeChildIndexes(
  node: PlotFormulaNode,
): readonly number[] {
  switch (node.op) {
    case "ref":
    case "const":
      return [];
    case "add":
    case "sub":
    case "mul":
    case "div":
      return [node.left, node.right];
    case "ratio":
      return [node.numerator, node.denominator];
    case "abs":
    case "neg":
    case "lag":
    case "change":
    case "rolling_mean":
    case "rolling_sum":
    case "cumulative":
      return [node.input];
  }
}

/**
 * Compute the depth of each node in a validated topologically ordered node list.
 * Leaf nodes (`ref`, `const`) have depth 1.
 */
export function computeFormulaDepth(
  nodes: readonly PlotFormulaNode[],
  rootIndex = nodes.length - 1,
): number {
  if (nodes.length === 0 || rootIndex < 0 || rootIndex >= nodes.length) {
    return 0;
  }
  const depths = Array.from({ length: nodes.length }, () => 1);
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const children = getFormulaNodeChildIndexes(node);
    let maxChildDepth = 0;
    for (const childIdx of children) {
      if (childIdx >= 0 && childIdx < i) {
        maxChildDepth = Math.max(maxChildDepth, depths[childIdx]!);
      }
    }
    depths[i] = maxChildDepth + 1;
  }
  return depths[rootIndex] ?? 0;
}

function validateFormulaExpressionStructure(
  expr: { nodes: PlotFormulaNode[]; root?: number },
  ctx: z.RefinementCtx,
) {
  const { nodes } = expr;
  const rootIndex = expr.root ?? nodes.length - 1;
  if (rootIndex < 0 || rootIndex >= nodes.length) {
    ctx.addIssue({
      code: "custom",
      path: ["root"],
      message: `Root index ${rootIndex} is out of bounds for ${nodes.length} node(s).`,
    });
    return;
  }

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.op === "ref" && node.groupPath) {
      const seen = new Set<string>();
      for (let j = 0; j < node.groupPath.length; j++) {
        const dim = node.groupPath[j]!.dimension;
        if (seen.has(dim)) {
          ctx.addIssue({
            code: "custom",
            path: ["nodes", i, "groupPath", j, "dimension"],
            message: `Duplicate grouping dimension "${dim}" in formula ref.`,
          });
        }
        seen.add(dim);
      }
    }

    const children = getFormulaNodeChildIndexes(node);
    for (const childIdx of children) {
      if (childIdx < 0 || childIdx >= i) {
        ctx.addIssue({
          code: "custom",
          path: ["nodes", i],
          message: `Node ${i} (${node.op}) must reference an earlier node index (< ${i}), got ${childIdx}.`,
        });
      }
    }
  }

  const depth = computeFormulaDepth(nodes, rootIndex);
  if (depth > PLOT_FORMULA_MAX_DEPTH) {
    ctx.addIssue({
      code: "custom",
      path: ["nodes"],
      message: `Formula depth ${depth} exceeds maximum allowed depth of ${PLOT_FORMULA_MAX_DEPTH}.`,
    });
  }
}

export const plotFormulaExpressionSchema = z
  .object({
    nodes: z.array(plotFormulaNodeSchema).min(1).max(PLOT_FORMULA_MAX_NODES),
    /** Index of the root output node (defaults to `nodes.length - 1`). */
    root: plotFormulaNodeIndexSchema.optional(),
  })
  .superRefine(validateFormulaExpressionStructure);
export type PlotFormulaExpression = z.infer<typeof plotFormulaExpressionSchema>;

export const plotFormulaRequestSchema = z.object({
  /** Stable URL-safe formula ID (used as `requestId` and output `id` prefix). */
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "Formula ID must be URL-safe"),
  label: z.string().min(1).max(100),
  shortLabel: z.string().min(1).max(32).optional(),
  description: z.string().max(240).optional(),
  expression: plotFormulaExpressionSchema,
  semanticTone: plotSemanticToneSchema.nullable().optional(),
});
export type PlotFormulaRequest = z.infer<typeof plotFormulaRequestSchema>;

export const plotFormulaReasonCodeSchema = z.enum([
  "denied_dependency",
  "missing_dependency",
  "ambiguous_dependency",
  "incompatible_units",
  "incompatible_grain",
  "incompatible_population",
  "incompatible_grouping",
  "division_by_zero",
  "missing_input",
  "insufficient_window_coverage",
  "lag_out_of_range",
  "non_finite_result",
  "invalid_expression",
]);
export type PlotFormulaReasonCode = z.infer<typeof plotFormulaReasonCodeSchema>;

export const plotFormulaDependencyRoleSchema = z.enum([
  "operand",
  "numerator",
  "denominator",
]);
export type PlotFormulaDependencyRole = z.infer<
  typeof plotFormulaDependencyRoleSchema
>;

export const plotFormulaDependencyStatusSchema = z.enum([
  "ok",
  "denied",
  "missing",
  "ambiguous",
]);
export type PlotFormulaDependencyStatus = z.infer<
  typeof plotFormulaDependencyStatusSchema
>;

/**
 * Dependency record emitted on evaluated formula output so UI/drills can offer
 * separate numerator, denominator, and operand drill-through paths.
 */
export const plotFormulaDependencySchema = z.object({
  requestId: z.string().min(1).max(64),
  seriesId: z.string().nullable(),
  metric: z.string().nullable(),
  label: z.string().nullable(),
  breakdownKey: z.string().nullable(),
  groupPath: z.array(plotFormulaGroupKeySchema).optional(),
  role: plotFormulaDependencyRoleSchema,
  status: plotFormulaDependencyStatusSchema,
  reason: z.string().nullable(),
});
export type PlotFormulaDependency = z.infer<typeof plotFormulaDependencySchema>;

export const plotFormulaEvaluationStatusSchema = z.enum([
  "ok",
  "partial",
  "unavailable",
]);
export type PlotFormulaEvaluationStatus = z.infer<
  typeof plotFormulaEvaluationStatusSchema
>;

export const plotFormulaQualitySchema = z.enum([
  "observed",
  "missing",
  "partial",
  "estimated",
  "projected",
]);
export type PlotFormulaQuality = z.infer<typeof plotFormulaQualitySchema>;

export const plotFormulaSeriesMetaSchema = z
  .object({
    sampleCount: z.number().int().nonnegative().optional(),
    sampleCounts: z.array(z.number().int().nonnegative()).optional(),
    eligibleCounts: z.array(z.number().int().nonnegative()).optional(),
    exclusions: z
      .array(
        z.object({
          reason: z.string().min(1),
          count: z.number().int().nonnegative(),
        }),
      )
      .optional(),
    quality: z.array(plotFormulaQualitySchema).optional(),
  })
  .optional();

export const plotFormulaProvenanceSchema = z.object({
  id: z.string().min(1).max(64),
  expression: plotFormulaExpressionSchema,
  displayFormula: z.string(),
  status: plotFormulaEvaluationStatusSchema,
  reasonCode: plotFormulaReasonCodeSchema.nullable(),
  reason: z.string().nullable(),
  warnings: z.array(z.string()),
  ratioMode: plotFormulaRatioModeSchema.nullable(),
  bucketReasons: z.array(plotFormulaReasonCodeSchema.nullable()),
  coverage: z.number().min(0).max(1),
  dependencies: z.array(plotFormulaDependencySchema),
});
export type PlotFormulaProvenance = z.infer<typeof plotFormulaProvenanceSchema>;

/**
 * Output shape compatible with `PlotSeriesOut` for rendering in shared charts,
 * tables, and inspectors while carrying typed dependency provenance for drills.
 */
export const plotFormulaSeriesOutSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  /** Primary dependency metric ID or `formula:<id>` when constant/unavailable. */
  metric: z.string(),
  label: z.string(),
  unit: plotUnitSchema,
  missingPolicy: plotMissingPolicySchema,
  aggregation: plotAggregationSchema,
  role: plotSeriesRoleSchema,
  rank: z.number().int().nonnegative(),
  additive: z.boolean(),
  countNoun: z.tuple([z.string().min(1), z.string().min(1)]),
  semanticTone: plotSemanticToneSchema.nullable(),
  breakdownKey: z.string().nullable(),
  breakdownLabel: z.string().nullable(),
  emoji: z.string().nullable(),
  values: z.array(z.number().nullable()),
  compareValues: z.array(z.number().nullable()).nullable(),
  total: z.number().nullable(),
  compareTotal: z.number().nullable(),
  count: z.number().int().nonnegative().nullable(),
  /** Formulas never collapse into a single entity drill; use `formula.dependencies`. */
  drill: z.null(),
  meta: plotFormulaSeriesMetaSchema,
  formula: plotFormulaProvenanceSchema,
});
export type PlotFormulaSeriesOut = z.infer<typeof plotFormulaSeriesOutSchema>;

/** Format a formula expression into a readable human string (no raw JSON). */
export function formatFormulaExpression(
  expression: PlotFormulaExpression,
  resolveRefLabel?: (node: Extract<PlotFormulaNode, { op: "ref" }>) => string,
): string {
  const { nodes } = expression;
  const rootIndex = expression.root ?? nodes.length - 1;
  if (nodes.length === 0 || rootIndex < 0 || rootIndex >= nodes.length) {
    return "";
  }

  const render = (index: number, parentPrecedence = 0): string => {
    const node = nodes[index];
    if (!node) return "?";
    switch (node.op) {
      case "ref": {
        if (resolveRefLabel) return resolveRefLabel(node);
        const base = node.label ?? node.requestId;
        if (node.groupPath && node.groupPath.length > 0) {
          const suffix = node.groupPath
            .map((part) => `${part.dimension}=${part.key}`)
            .join(", ");
          return `${base} [${suffix}]`;
        }
        if (node.breakdownKey) {
          return `${base} [${node.breakdownKey}]`;
        }
        return base;
      }
      case "const":
        return node.label ?? String(node.value);
      case "add": {
        const text = `${render(node.left, 1)} + ${render(node.right, 1)}`;
        return parentPrecedence > 1 ? `(${text})` : text;
      }
      case "sub": {
        const text = `${render(node.left, 1)} − ${render(node.right, 2)}`;
        return parentPrecedence > 1 ? `(${text})` : text;
      }
      case "mul": {
        const text = `${render(node.left, 2)} × ${render(node.right, 2)}`;
        return parentPrecedence > 2 ? `(${text})` : text;
      }
      case "div": {
        const text = `${render(node.left, 2)} ÷ ${render(node.right, 3)}`;
        return parentPrecedence > 2 ? `(${text})` : text;
      }
      case "ratio": {
        const text = `${render(node.numerator, 2)} ÷ ${render(node.denominator, 3)}`;
        const modeTag =
          node.mode === "average_of_ratios" ? "avg of ratios" : "ratio of sums";
        const suffix = node.scale === "percent" ? "%" : "";
        return `(${text}${suffix}, ${modeTag})`;
      }
      case "abs":
        return `|${render(node.input, 0)}|`;
      case "neg":
        return `−${render(node.input, 3)}`;
      case "lag":
        return `lag(${render(node.input, 0)}, ${node.offset})`;
      case "change":
        return node.mode === "percent"
          ? `change%(${render(node.input, 0)}, ${node.offset})`
          : `change(${render(node.input, 0)}, ${node.offset})`;
      case "rolling_mean":
        return `rolling_mean(${render(node.input, 0)}, ${node.window})`;
      case "rolling_sum":
        return `rolling_sum(${render(node.input, 0)}, ${node.window})`;
      case "cumulative":
        return `cumulative(${render(node.input, 0)})`;
    }
  };

  return render(rootIndex, 0);
}
