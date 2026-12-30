import {
  SHIPPED_PLOT_STARTERS,
  evaluatePlotFormula,
  validateFormulaRequest,
  type PlotFormulaExpression,
  type PlotFormulaSeriesDescriptor,
  type PlotFormulaSourceSeries,
} from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFormulaTokenCatalog,
  compileTokensToExpression,
  expressionToTokens,
  type FormulaEditorToken,
} from "./formula-tokens";

const SAMPLE_DESCRIPTORS: PlotFormulaSeriesDescriptor[] = [
  {
    requestId: "credits",
    metric: "expense.spending_credits",
    label: "Credits",
    unit: "currency_cents",
    missingPolicy: "zero",
    aggregation: "sum",
    additive: true,
  },
  {
    requestId: "gross",
    metric: "expense.spending_gross",
    label: "Gross spend",
    unit: "currency_cents",
    missingPolicy: "zero",
    aggregation: "sum",
    additive: true,
  },
];

describe("formula token compiler & catalog", () => {
  it("compiles token sequences with operator precedence and evaluates live preview", () => {
    const tokens: FormulaEditorToken[] = [
      { kind: "fn", id: "1", op: "abs" },
      { kind: "paren", id: "2", side: "open" },
      { kind: "ref", id: "3", requestId: "credits", label: "Credits" },
      { kind: "paren", id: "4", side: "close" },
      { kind: "ratio", id: "5", mode: "ratio_of_sums", scale: "percent" },
      { kind: "ref", id: "6", requestId: "gross", label: "Gross spend" },
    ];
    const compiled = compileTokensToExpression(tokens);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const validation = validateFormulaRequest(
      {
        id: "refund-rate",
        label: "Refund rate",
        expression: compiled.expression,
      },
      SAMPLE_DESCRIPTORS,
      "month",
    );
    expect(validation.valid).toBe(true);
    expect(validation.inferredUnit).toBe("percent");

    const aligned: PlotFormulaSourceSeries[] = [
      {
        id: "credits:s",
        requestId: "credits",
        metric: "expense.spending_credits",
        label: "Credits",
        unit: "currency_cents",
        missingPolicy: "zero",
        aggregation: "sum",
        role: "named",
        additive: true,
        countNoun: ["expense", "expenses"],
        breakdownKey: null,
        values: [-250, -500],
        total: -750,
      },
      {
        id: "gross:s",
        requestId: "gross",
        metric: "expense.spending_gross",
        label: "Gross spend",
        unit: "currency_cents",
        missingPolicy: "zero",
        aggregation: "sum",
        role: "named",
        additive: true,
        countNoun: ["expense", "expenses"],
        breakdownKey: null,
        values: [1000, 2000],
        total: 3000,
      },
    ];
    const result = evaluatePlotFormula(
      {
        id: "refund-rate",
        label: "Refund rate",
        expression: compiled.expression,
      },
      { bucketCount: 2, granularity: "month", series: aligned },
    );
    expect(result.values).toEqual([25, 25]);
    expect(result.total).toBe(25);
  });

  it("round-trips every shipped formula starter through expressionToTokens -> compileTokensToExpression", () => {
    const normalizeAst = (
      expr: PlotFormulaExpression,
      index = expr.nodes.length - 1,
    ): unknown => {
      const node = expr.nodes[index]!;
      switch (node.op) {
        case "ref":
          return {
            op: "ref",
            requestId: node.requestId,
            breakdownKey: node.breakdownKey ?? null,
            groupPath: node.groupPath ?? null,
          };
        case "const":
          return { op: "const", value: node.value };
        case "add":
        case "sub":
        case "mul":
        case "div":
          return {
            op: node.op,
            left: normalizeAst(expr, node.left),
            right: normalizeAst(expr, node.right),
          };
        case "ratio":
          return {
            op: "ratio",
            mode: node.mode,
            scale: node.scale,
            numerator: normalizeAst(expr, node.numerator),
            denominator: normalizeAst(expr, node.denominator),
          };
        default: {
          const { input, ...rest } = node;
          return { ...rest, input: normalizeAst(expr, input) };
        }
      }
    };

    const formulaStarters = SHIPPED_PLOT_STARTERS.filter(
      (s) => s.formulas.length > 0,
    );
    expect(formulaStarters.length).toBeGreaterThanOrEqual(8);

    for (const starter of formulaStarters) {
      for (const formula of starter.formulas) {
        const tokens = expressionToTokens(formula.expression);
        const recompiled = compileTokensToExpression(tokens);
        if (!recompiled.ok) {
          throw new Error(
            `starter ${starter.id} failed round-trip: ${recompiled.error}`,
          );
        }
        expect({
          starter: starter.id,
          formula: formula.id,
          ast: normalizeAst(recompiled.expression),
        }).toEqual({
          starter: starter.id,
          formula: formula.id,
          ast: normalizeAst(formula.expression),
        });
      }
    }

    const nestedRatio: PlotFormulaExpression = {
      nodes: [
        { op: "ref", requestId: "credits" },
        { op: "abs", input: 0 },
        { op: "ref", requestId: "gross" },
        { op: "const", value: 100 },
        { op: "add", left: 2, right: 3 },
        {
          op: "ratio",
          mode: "ratio_of_sums",
          scale: "percent",
          numerator: 1,
          denominator: 4,
        },
        {
          op: "rolling_mean",
          input: 5,
          window: 7,
          requireCurrent: true,
          minCoverage: 0.5,
        },
      ],
    };
    const recompiledNested = compileTokensToExpression(
      expressionToTokens(nestedRatio),
    );
    if (!recompiledNested.ok) {
      throw new Error(
        `nested ratio failed round-trip: ${recompiledNested.error}`,
      );
    }
    expect(normalizeAst(recompiledNested.expression)).toEqual(
      normalizeAst(nestedRatio),
    );
  });

  it("rejects incomplete or malformed token sequences with clear errors", () => {
    expect(compileTokensToExpression([]).ok).toBe(false);
    expect(
      compileTokensToExpression([
        { kind: "ref", id: "1", requestId: "gross", label: "Gross" },
        { kind: "binary", id: "2", op: "add" },
      ]).ok,
    ).toBe(false);
    expect(
      compileTokensToExpression([
        { kind: "paren", id: "1", side: "open" },
        { kind: "const", id: "2", value: 10 },
      ]).ok,
    ).toBe(false);
  });

  it("builds a searchable token catalog covering series, operators, transforms, and constants", () => {
    const catalog = buildFormulaTokenCatalog(SAMPLE_DESCRIPTORS);
    const categories = new Set(catalog.map((c) => c.category));
    expect(categories).toEqual(
      new Set(["series", "operator", "transform", "constant"]),
    );
    expect(catalog.some((c) => c.key.startsWith("series:credits"))).toBe(true);
    expect(catalog.some((c) => c.key === "op:ratio_sums_pct")).toBe(true);
    expect(catalog.some((c) => c.key === "fn:rolling_mean_28")).toBe(true);
  });
});
