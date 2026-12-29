import {
  PLOT_FORMULA_MAX_NODES,
  plotFormulaExpressionSchema,
  type PlotFormulaChangeMode,
  type PlotFormulaExpression,
  type PlotFormulaGroupKey,
  type PlotFormulaNode,
  type PlotFormulaRatioMode,
  type PlotFormulaRatioScale,
  type PlotFormulaSeriesDescriptor,
} from "@cubby/schemas/plot";

/**
 * Searchable token model for the Cubby formula editor.
 *
 * Converts bidirectionally between an editable flat list of UI tokens and the
 * bounded, flat-index `PlotFormulaExpression` AST without `eval` or recursive Zod.
 */

export type FormulaEditorToken =
  | {
      readonly kind: "ref";
      readonly id: string;
      readonly requestId: string;
      readonly breakdownKey?: string | null;
      readonly groupPath?: readonly PlotFormulaGroupKey[];
      readonly label: string;
    }
  | {
      readonly kind: "const";
      readonly id: string;
      readonly value: number;
      readonly label?: string;
    }
  | {
      readonly kind: "binary";
      readonly id: string;
      readonly op: "add" | "sub" | "mul" | "div";
    }
  | {
      readonly kind: "ratio";
      readonly id: string;
      readonly mode: PlotFormulaRatioMode;
      readonly scale: PlotFormulaRatioScale;
    }
  | {
      readonly kind: "fn";
      readonly id: string;
      readonly op:
        | "abs"
        | "neg"
        | "lag"
        | "change"
        | "rolling_mean"
        | "rolling_sum"
        | "cumulative";
      readonly window?: number;
      readonly offset?: number;
      readonly mode?: PlotFormulaChangeMode;
      readonly requireCurrent?: boolean;
      readonly minCoverage?: number;
      readonly resetOnGap?: boolean;
    }
  | {
      readonly kind: "paren";
      readonly id: string;
      readonly side: "open" | "close";
    };

export interface FormulaTokenCatalogItem {
  readonly key: string;
  readonly category: "series" | "operator" | "transform" | "constant";
  readonly label: string;
  readonly detail: string;
  readonly keywords: string;
  readonly createToken: (nextId: () => string) => FormulaEditorToken;
}

export function buildFormulaTokenCatalog(
  series: readonly PlotFormulaSeriesDescriptor[],
): FormulaTokenCatalogItem[] {
  const seriesItems: FormulaTokenCatalogItem[] = series.map((s) => {
    const sliceSuffix = s.breakdownKey ? ` [${s.breakdownKey}]` : "";
    const label = `${s.label}${sliceSuffix}`;
    return {
      key: `series:${s.requestId}:${s.breakdownKey ?? ""}`,
      category: "series",
      label,
      detail: `${s.unit} · ${s.aggregation}`,
      keywords:
        `${s.label} ${s.requestId} ${s.metric} ${s.unit} ${s.breakdownKey ?? ""}`.toLowerCase(),
      createToken: (nextId) => ({
        kind: "ref",
        id: nextId(),
        requestId: s.requestId,
        breakdownKey: s.breakdownKey ?? undefined,
        groupPath: s.path ? [...s.path] : undefined,
        label,
      }),
    };
  });

  const operatorItems: FormulaTokenCatalogItem[] = [
    {
      key: "op:add",
      category: "operator",
      label: "+ Add",
      detail: "Same-unit sum",
      keywords: "+ add plus sum",
      createToken: (nextId) => ({ kind: "binary", id: nextId(), op: "add" }),
    },
    {
      key: "op:sub",
      category: "operator",
      label: "− Subtract",
      detail: "Same-unit difference",
      keywords: "- minus sub subtract difference spread delta",
      createToken: (nextId) => ({ kind: "binary", id: nextId(), op: "sub" }),
    },
    {
      key: "op:mul",
      category: "operator",
      label: "× Multiply",
      detail: "Scale by constant",
      keywords: "* x mul multiply scale times",
      createToken: (nextId) => ({ kind: "binary", id: nextId(), op: "mul" }),
    },
    {
      key: "op:div",
      category: "operator",
      label: "÷ Divide",
      detail: "Per-bucket division",
      keywords: "/ div divide over per",
      createToken: (nextId) => ({ kind: "binary", id: nextId(), op: "div" }),
    },
    {
      key: "op:ratio_sums_pct",
      category: "operator",
      label: "Ratio % (ratio of sums)",
      detail: "sum(num) ÷ sum(den) × 100",
      keywords: "ratio percent share rate of sums %",
      createToken: (nextId) => ({
        kind: "ratio",
        id: nextId(),
        mode: "ratio_of_sums",
        scale: "percent",
      }),
    },
    {
      key: "op:ratio_unit",
      category: "operator",
      label: "Ratio per count (ratio of sums)",
      detail: "e.g. cost ÷ calls",
      keywords: "ratio unit per count average cost",
      createToken: (nextId) => ({
        kind: "ratio",
        id: nextId(),
        mode: "ratio_of_sums",
        scale: "unit",
      }),
    },
    {
      key: "op:ratio_avg_pct",
      category: "operator",
      label: "Ratio % (avg of ratios)",
      detail: "Equal-weighted bucket mean",
      keywords: "ratio average of ratios mean percent",
      createToken: (nextId) => ({
        kind: "ratio",
        id: nextId(),
        mode: "average_of_ratios",
        scale: "percent",
      }),
    },
    {
      key: "op:paren_open",
      category: "operator",
      label: "( Open group",
      detail: "Group sub-expression",
      keywords: "( open paren parenthesis group",
      createToken: (nextId) => ({ kind: "paren", id: nextId(), side: "open" }),
    },
    {
      key: "op:paren_close",
      category: "operator",
      label: ") Close group",
      detail: "End sub-expression",
      keywords: ") close paren parenthesis group",
      createToken: (nextId) => ({ kind: "paren", id: nextId(), side: "close" }),
    },
  ];

  const transformItems: FormulaTokenCatalogItem[] = [
    {
      key: "fn:rolling_mean_7",
      category: "transform",
      label: "7-bucket rolling mean",
      detail: "Trailing mean (requires current)",
      keywords: "rolling mean average smooth 7d 7",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "rolling_mean",
        window: 7,
        requireCurrent: true,
        minCoverage: 0.5,
      }),
    },
    {
      key: "fn:rolling_mean_28",
      category: "transform",
      label: "28-bucket rolling mean",
      detail: "Trailing 28-bucket pace",
      keywords: "rolling mean average pace 28d 28",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "rolling_mean",
        window: 28,
        requireCurrent: true,
        minCoverage: 0.5,
      }),
    },
    {
      key: "fn:rolling_sum_7",
      category: "transform",
      label: "7-bucket rolling sum",
      detail: "Trailing additive total",
      keywords: "rolling sum total 7d window",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "rolling_sum",
        window: 7,
        requireCurrent: true,
        minCoverage: 0.5,
      }),
    },
    {
      key: "fn:change_abs",
      category: "transform",
      label: "Change (Δ 1 bucket)",
      detail: "Current minus prior bucket",
      keywords: "change delta diff difference",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "change",
        offset: 1,
        mode: "absolute",
      }),
    },
    {
      key: "fn:change_7",
      category: "transform",
      label: "7-bucket change (Δ)",
      detail: "Current minus 7 buckets ago",
      keywords: "change delta 7d week",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "change",
        offset: 7,
        mode: "absolute",
      }),
    },
    {
      key: "fn:change_pct",
      category: "transform",
      label: "Percent change (%)",
      detail: "Relative change vs prior bucket",
      keywords: "change percent % growth rate",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "change",
        offset: 1,
        mode: "percent",
      }),
    },
    {
      key: "fn:lag",
      category: "transform",
      label: "Lag (1 bucket)",
      detail: "Shift series back by N buckets",
      keywords: "lag shift offset prior previous",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "lag",
        offset: 1,
      }),
    },
    {
      key: "fn:cumulative",
      category: "transform",
      label: "Cumulative total",
      detail: "Running sum over range",
      keywords: "cumulative running total ytd sum",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "cumulative",
        resetOnGap: false,
      }),
    },
    {
      key: "fn:abs",
      category: "transform",
      label: "Absolute value |x|",
      detail: "Magnitude (e.g. refunds)",
      keywords: "abs absolute magnitude positive",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "abs",
      }),
    },
    {
      key: "fn:neg",
      category: "transform",
      label: "Negate (−x)",
      detail: "Flip sign",
      keywords: "neg negate invert sign minus",
      createToken: (nextId) => ({
        kind: "fn",
        id: nextId(),
        op: "neg",
      }),
    },
  ];

  const constantItems: FormulaTokenCatalogItem[] = [
    {
      key: "const:100",
      category: "constant",
      label: "100",
      detail: "Constant multiplier",
      keywords: "100 constant number percent",
      createToken: (nextId) => ({ kind: "const", id: nextId(), value: 100 }),
    },
    {
      key: "const:7",
      category: "constant",
      label: "7",
      detail: "Days per week",
      keywords: "7 constant days week",
      createToken: (nextId) => ({ kind: "const", id: nextId(), value: 7 }),
    },
    {
      key: "const:30",
      category: "constant",
      label: "30",
      detail: "Days per month",
      keywords: "30 constant days month",
      createToken: (nextId) => ({ kind: "const", id: nextId(), value: 30 }),
    },
  ];

  return [
    ...seriesItems,
    ...operatorItems,
    ...transformItems,
    ...constantItems,
  ];
}

export function formatFormulaTokenLabel(token: FormulaEditorToken): string {
  switch (token.kind) {
    case "ref":
      return token.label;
    case "const":
      return token.label ?? String(token.value);
    case "binary":
      return token.op === "add"
        ? "+"
        : token.op === "sub"
          ? "−"
          : token.op === "mul"
            ? "×"
            : "÷";
    case "ratio":
      return token.scale === "percent"
        ? token.mode === "average_of_ratios"
          ? "÷% (avg)"
          : "÷% (sums)"
        : token.mode === "average_of_ratios"
          ? "÷ (avg)"
          : "÷ (sums)";
    case "fn":
      switch (token.op) {
        case "abs":
          return "abs";
        case "neg":
          return "neg";
        case "lag":
          return `lag(${token.offset ?? 1})`;
        case "change":
          return token.mode === "percent"
            ? `change%(${token.offset ?? 1})`
            : `change(${token.offset ?? 1})`;
        case "rolling_mean":
          return `rolling_mean(${token.window ?? 7})`;
        case "rolling_sum":
          return `rolling_sum(${token.window ?? 7})`;
        case "cumulative":
          return "cumulative";
        default:
          return "";
      }
    case "paren":
      return token.side === "open" ? "(" : ")";
  }
}

export type TokenCompileResult =
  | { readonly ok: true; readonly expression: PlotFormulaExpression }
  | { readonly ok: false; readonly error: string };

/**
 * Compile a flat token sequence into a validated `PlotFormulaExpression`.
 *
 * Grammar:
 *   expr   := term (('+' | '−') term)*
 *   term   := unary (('×' | '÷' | ratio) unary)*
 *   unary  := fn '(' expr ')' | fn unary | primary
 *   primary := ref | const | '(' expr ')'
 */
export function compileTokensToExpression(
  tokens: readonly FormulaEditorToken[],
): TokenCompileResult {
  if (tokens.length === 0) {
    return {
      ok: false,
      error: "Add at least one series or constant token to build a formula.",
    };
  }

  const nodes: PlotFormulaNode[] = [];
  let cursor = 0;

  const pushNode = (node: PlotFormulaNode): number => {
    if (nodes.length >= PLOT_FORMULA_MAX_NODES) {
      throw new Error(
        `Formula exceeds maximum of ${PLOT_FORMULA_MAX_NODES} nodes.`,
      );
    }
    nodes.push(node);
    return nodes.length - 1;
  };

  const peek = (): FormulaEditorToken | undefined => tokens[cursor];

  const parseExpr = (): number => {
    let left = parseTerm();
    while (cursor < tokens.length) {
      const tok = peek();
      if (tok?.kind === "binary" && (tok.op === "add" || tok.op === "sub")) {
        cursor += 1;
        const right = parseTerm();
        left = pushNode({ op: tok.op, left, right });
      } else {
        break;
      }
    }
    return left;
  };

  const parseTerm = (): number => {
    let left = parseUnary();
    while (cursor < tokens.length) {
      const tok = peek();
      if (tok?.kind === "binary" && (tok.op === "mul" || tok.op === "div")) {
        cursor += 1;
        const right = parseUnary();
        left = pushNode({ op: tok.op, left, right });
      } else if (tok?.kind === "ratio") {
        cursor += 1;
        const right = parseUnary();
        left = pushNode({
          op: "ratio",
          numerator: left,
          denominator: right,
          mode: tok.mode,
          scale: tok.scale,
        });
      } else {
        break;
      }
    }
    return left;
  };

  const parseUnary = (): number => {
    const tok = peek();
    if (!tok) {
      throw new Error("Unexpected end of formula; expected a series or value.");
    }
    if (tok.kind === "fn") {
      cursor += 1;
      let inputIdx: number;
      const open = peek();
      if (open?.kind === "paren" && open.side === "open") {
        cursor += 1;
        inputIdx = parseExpr();
        const close = peek();
        if (close?.kind !== "paren" || close.side !== "close") {
          throw new Error(`Missing closing ")" for ${tok.op}.`);
        }
        cursor += 1;
      } else {
        inputIdx = parseUnary();
      }
      switch (tok.op) {
        case "abs":
          return pushNode({ op: "abs", input: inputIdx });
        case "neg":
          return pushNode({ op: "neg", input: inputIdx });
        case "lag":
          return pushNode({
            op: "lag",
            input: inputIdx,
            offset: tok.offset ?? 1,
          });
        case "change":
          return pushNode({
            op: "change",
            input: inputIdx,
            offset: tok.offset ?? 1,
            mode: tok.mode ?? "absolute",
          });
        case "rolling_mean":
          return pushNode({
            op: "rolling_mean",
            input: inputIdx,
            window: tok.window ?? 7,
            requireCurrent: tok.requireCurrent ?? true,
            minCoverage: tok.minCoverage ?? 0.5,
          });
        case "rolling_sum":
          return pushNode({
            op: "rolling_sum",
            input: inputIdx,
            window: tok.window ?? 7,
            requireCurrent: tok.requireCurrent ?? true,
            minCoverage: tok.minCoverage ?? 0.5,
          });
        case "cumulative":
          return pushNode({
            op: "cumulative",
            input: inputIdx,
            resetOnGap: tok.resetOnGap ?? false,
          });
      }
    }
    return parsePrimary();
  };

  const parsePrimary = (): number => {
    const tok = peek();
    if (!tok) {
      throw new Error("Expected a series, constant, or grouped expression.");
    }
    if (tok.kind === "ref") {
      cursor += 1;
      return pushNode({
        op: "ref",
        requestId: tok.requestId,
        breakdownKey: tok.breakdownKey ?? undefined,
        groupPath: tok.groupPath ? [...tok.groupPath] : undefined,
        label: tok.label,
      });
    }
    if (tok.kind === "const") {
      cursor += 1;
      return pushNode({
        op: "const",
        value: tok.value,
        label: tok.label,
      });
    }
    if (tok.kind === "paren" && tok.side === "open") {
      cursor += 1;
      const inner = parseExpr();
      const close = peek();
      if (close?.kind !== "paren" || close.side !== "close") {
        throw new Error('Missing closing ")".');
      }
      cursor += 1;
      return inner;
    }
    throw new Error(
      `Unexpected token "${formatFormulaTokenLabel(tok)}"; expected a series or constant.`,
    );
  };

  try {
    const root = parseExpr();
    if (cursor < tokens.length) {
      const leftover = tokens[cursor]!;
      return {
        ok: false,
        error: `Unexpected token "${formatFormulaTokenLabel(leftover)}" after expression. Insert an operator between values.`,
      };
    }
    const candidate: PlotFormulaExpression = { nodes, root };
    const validated = plotFormulaExpressionSchema.safeParse(candidate);
    if (!validated.success) {
      return {
        ok: false,
        error:
          validated.error.issues[0]?.message ?? "Formula failed validation.",
      };
    }
    return { ok: true, expression: validated.data };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Could not compile formula.",
    };
  }
}

/**
 * Convert an existing `PlotFormulaExpression` (e.g. from a starter or URL) into
 * editable UI tokens.
 */
export function expressionToTokens(
  expression: PlotFormulaExpression,
): FormulaEditorToken[] {
  const { nodes } = expression;
  const rootIndex = expression.root ?? nodes.length - 1;
  if (nodes.length === 0 || rootIndex < 0 || rootIndex >= nodes.length) {
    return [];
  }

  let seq = 0;
  const nextId = () => `tok-${++seq}`;
  const out: FormulaEditorToken[] = [];

  const emit = (index: number, parentPrec = 0) => {
    const node = nodes[index];
    if (!node) return;
    switch (node.op) {
      case "ref":
        out.push({
          kind: "ref",
          id: nextId(),
          requestId: node.requestId,
          breakdownKey: node.breakdownKey ?? undefined,
          groupPath: node.groupPath,
          label: node.label ?? node.requestId,
        });
        return;
      case "const":
        out.push({
          kind: "const",
          id: nextId(),
          value: node.value,
          label: node.label,
        });
        return;
      case "add":
      case "sub": {
        const wrap = parentPrec > 1;
        if (wrap) out.push({ kind: "paren", id: nextId(), side: "open" });
        emit(node.left, 1);
        out.push({ kind: "binary", id: nextId(), op: node.op });
        emit(node.right, node.op === "sub" ? 2 : 1);
        if (wrap) out.push({ kind: "paren", id: nextId(), side: "close" });
        return;
      }
      case "mul":
      case "div": {
        const wrap = parentPrec > 2;
        if (wrap) out.push({ kind: "paren", id: nextId(), side: "open" });
        emit(node.left, 2);
        out.push({ kind: "binary", id: nextId(), op: node.op });
        emit(
          node.right,
          node.op === "div" || nodes[node.right]?.op === "ratio" ? 3 : 2,
        );
        if (wrap) out.push({ kind: "paren", id: nextId(), side: "close" });
        return;
      }
      case "ratio": {
        const wrap = parentPrec > 2;
        if (wrap) out.push({ kind: "paren", id: nextId(), side: "open" });
        emit(node.numerator, 2);
        out.push({
          kind: "ratio",
          id: nextId(),
          mode: node.mode,
          scale: node.scale,
        });
        emit(node.denominator, 3);
        if (wrap) out.push({ kind: "paren", id: nextId(), side: "close" });
        return;
      }
      case "abs":
      case "neg":
      case "lag":
      case "change":
      case "rolling_mean":
      case "rolling_sum":
      case "cumulative": {
        out.push(
          {
            kind: "fn",
            id: nextId(),
            op: node.op,
            window:
              node.op === "rolling_mean" || node.op === "rolling_sum"
                ? node.window
                : undefined,
            offset:
              node.op === "lag" || node.op === "change"
                ? node.offset
                : undefined,
            mode: node.op === "change" ? node.mode : undefined,
            requireCurrent:
              node.op === "rolling_mean" || node.op === "rolling_sum"
                ? node.requireCurrent
                : undefined,
            minCoverage:
              node.op === "rolling_mean" || node.op === "rolling_sum"
                ? node.minCoverage
                : undefined,
            resetOnGap: node.op === "cumulative" ? node.resetOnGap : undefined,
          },
          { kind: "paren", id: nextId(), side: "open" },
        );
        emit(node.input, 0);
        out.push({ kind: "paren", id: nextId(), side: "close" });
      }
    }
  };

  emit(rootIndex, 0);
  return out;
}
