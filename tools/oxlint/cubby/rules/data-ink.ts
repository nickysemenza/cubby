import { defineRule, type ESTree } from "vite-plus/lint/plugins";

type PropertyNode = Extract<ESTree.Node, { type: "Property" }>;

function propertyKey(node: PropertyNode): string | null {
  if (!node.computed && node.key.type === "Identifier") return node.key.name;
  if (node.key.type === "Literal" && typeof node.key.value === "string") {
    return node.key.value;
  }
  return null;
}

function memberPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  if (
    node.property.type === "Literal" &&
    typeof node.property.value === "string"
  ) {
    return node.property.value;
  }
  return null;
}

function unwrapExpression(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "ParenthesizedExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function jsxAttributeByName(
  node: ESTree.JSXOpeningElement,
  name: string,
): ESTree.JSXAttribute | undefined {
  for (const attr of node.attributes) {
    if (
      attr.type === "JSXAttribute" &&
      attr.name.type === "JSXIdentifier" &&
      attr.name.name === name
    ) {
      return attr;
    }
  }
  return undefined;
}

function jsxStringAttribute(
  node: ESTree.JSXOpeningElement,
  name: string,
): string | undefined {
  const attr = jsxAttributeByName(node, name);
  if (!attr?.value) return undefined;
  const val =
    attr.value.type === "JSXExpressionContainer"
      ? unwrapExpression(attr.value.expression)
      : attr.value;
  return val.type === "Literal" && typeof val.value === "string"
    ? val.value
    : undefined;
}

function jsxNumericAttribute(
  node: ESTree.JSXOpeningElement,
  name: string,
): number | undefined {
  const attr = jsxAttributeByName(node, name);
  if (!attr?.value) return undefined;
  const val =
    attr.value.type === "JSXExpressionContainer"
      ? unwrapExpression(attr.value.expression)
      : attr.value;
  if (val.type === "Literal" && typeof val.value === "number") return val.value;
  if (val.type === "Literal" && typeof val.value === "string") {
    const parsed = Number(val.value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function jsxTruthyBooleanAttribute(
  node: ESTree.JSXOpeningElement,
  name: string,
): boolean {
  const attr = jsxAttributeByName(node, name);
  if (!attr) return false;
  if (!attr.value) return true;
  if (attr.value.type === "Literal") {
    return attr.value.value === true || attr.value.value === "true";
  }
  if (attr.value.type === "JSXExpressionContainer") {
    const expr = unwrapExpression(attr.value.expression);
    return expr.type === "Literal" && expr.value === true;
  }
  return false;
}

function hasSmallSizeClass(className: string | undefined): boolean {
  if (!className) return false;
  for (const token of className.split(/\s+/)) {
    const match = /^size-(\d+(?:\.\d+)?)$/u.exec(token);
    if (match && Number(match[1]) <= 10) return true;
  }
  return false;
}

function isObjectProperty(
  node: ESTree.ObjectExpression,
  name: string,
): PropertyNode | undefined {
  for (const prop of node.properties) {
    if (prop.type === "Property" && propertyKey(prop) === name) return prop;
  }
  return undefined;
}

/** 1. Disallow raw `.toFixed(...)` outside `apps/web/src/lib/number-format.ts`. */
export const noRawToFixedRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Use shared number formatters instead of raw .toFixed() calls.",
    },
    messages: {
      banned:
        "Use formatDecimal, formatCount, formatCurrency, or formatPercent from ~/lib/number-format instead of .toFixed(). For wire/geometry/precision exceptions, add `oxlint-disable-next-line cubby/no-raw-to-fixed -- <reason>`.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type === "MemberExpression" &&
          memberPropertyName(node.callee) === "toFixed"
        ) {
          context.report({ node, messageId: "banned" });
        }
      },
    };
  },
});

/** 2. Disallow ECharts dual y-axes sharing the same gridIndex (default 0). */
export const noDualYAxisRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow dual y-axes sharing a single ECharts grid panel; split into synchronized gridIndex sub-panels.",
    },
    messages: {
      dual: "Multiple ECharts yAxis entries share gridIndex {{gridIndex}}. Split into synchronized stacked sub-panels with distinct gridIndex values instead of a dual-axis overlay.",
    },
  },
  create(context) {
    return {
      Property(node) {
        if (propertyKey(node) !== "yAxis") return;
        const value = unwrapExpression(node.value);
        if (value.type !== "ArrayExpression") return;
        const seen = new Map<number, number>();
        for (const element of value.elements) {
          if (!element) continue;
          const unwrapped = unwrapExpression(element);
          if (unwrapped.type !== "ObjectExpression") continue;
          const gridIndexProp = isObjectProperty(unwrapped, "gridIndex");
          let gridIndex = 0;
          if (gridIndexProp) {
            const raw = unwrapExpression(gridIndexProp.value);
            if (raw.type !== "Literal" || typeof raw.value !== "number") {
              // Skip dynamic expressions (cannot prove a collision statically).
              continue;
            }
            gridIndex = raw.value;
          }
          const count = (seen.get(gridIndex) ?? 0) + 1;
          seen.set(gridIndex, count);
          if (count === 2) {
            context.report({
              node: unwrapped,
              messageId: "dual",
              data: { gridIndex: String(gridIndex) },
            });
          }
        }
      },
    };
  },
});

/** 3. Disallow ECharts pie charts (`series` with `type: "pie"`). */
export const noPieChartRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow pie charts; use ranked bars, ChartRows, or treemaps instead.",
    },
    messages: {
      pie: 'ECharts series with type: "pie" are banned. Use horizontal bars, ChartRows, waffle charts, or a treemap instead.',
    },
  },
  create(context) {
    const checkSeriesObject = (node: ESTree.Node) => {
      const obj = unwrapExpression(node);
      if (obj.type !== "ObjectExpression") return;
      const typeProp = isObjectProperty(obj, "type");
      if (!typeProp) return;
      const typeVal = unwrapExpression(typeProp.value);
      if (typeVal.type === "Literal" && typeVal.value === "pie") {
        context.report({ node: typeProp, messageId: "pie" });
      }
    };
    return {
      Property(node) {
        if (propertyKey(node) !== "series") return;
        const val = unwrapExpression(node.value);
        if (val.type === "ArrayExpression") {
          for (const element of val.elements) {
            if (element) checkSeriesObject(element);
          }
        } else {
          checkSeriesObject(val);
        }
      },
    };
  },
});

/** 4. Require non-SVG `<EChart>` in domains to be paired with `ChartCard` or `PeriodChart`. */
export const requireChartCardRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Wrap domain EChart views in ChartCard or PeriodChart so they expose the universal Rows view.",
    },
    messages: {
      missing:
        'Non-SVG <EChart> in domains/ should be wrapped in ChartCard or PeriodChart so every chart ships an accessible Rows view (or use renderer="svg" for sparklines).',
    },
  },
  create(context) {
    let hasWrapper = false;
    const charts: ESTree.JSXOpeningElement[] = [];
    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          if (specifier.importKind === "type") continue;
          const imported =
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value;
          if (imported === "ChartCard" || imported === "PeriodChart") {
            hasWrapper = true;
          }
        }
      },
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXIdentifier" || node.name.name !== "EChart") {
          return;
        }
        if (jsxStringAttribute(node, "renderer") === "svg") return;
        charts.push(node);
      },
      "Program:exit"() {
        if (hasWrapper) return;
        for (const node of charts) {
          context.report({ node, messageId: "missing" });
        }
      },
    };
  },
});

/** 5. Disallow repeating `$` via `formatCurrency(` inside matrix cell callbacks. */
export const noRepeatedMatrixCurrencyRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Avoid repeating currency symbols inside RelationalMatrix interior cells.",
    },
    messages: {
      repeated:
        "Avoid calling formatCurrency() inside matrix renderCell/getCell callbacks; omit repeated `$` with formatCompactMatrixCurrency() (and declare currency once in the header/total/footer) or pass `{ showSymbol: false }`.",
    },
  },
  create(context) {
    let cellCallbackDepth = 0;
    const matrixCallbackNames = new Set<string>();
    const localFunctionDefs = new Map<string, ESTree.Node>();
    const flaggedInDefs = new Set<ESTree.CallExpression>();

    function isFunctionNode(node: ESTree.Node): boolean {
      return (
        node.type === "ArrowFunctionExpression" ||
        node.type === "FunctionExpression" ||
        node.type === "FunctionDeclaration"
      );
    }

    function hasShowSymbolFalse(call: ESTree.CallExpression): boolean {
      for (const arg of call.arguments) {
        const expr = unwrapExpression(arg);
        if (expr.type !== "ObjectExpression") continue;
        const prop = isObjectProperty(expr, "showSymbol");
        if (!prop) continue;
        const val = unwrapExpression(prop.value);
        if (val.type === "Literal" && val.value === false) return true;
      }
      return false;
    }

    function isBoundaryHelperName(name: string): boolean {
      return /(?:footer|total|header|boundary)/iu.test(name);
    }

    function isCellCallbackProp(node: ESTree.Node): boolean {
      const parent = node.parent;
      if (!parent) return false;
      if (parent.type === "Property" && parent.value === node) {
        const key = propertyKey(parent);
        return key === "renderCell" || key === "getCell";
      }
      if (
        parent.type === "JSXExpressionContainer" &&
        parent.expression === node &&
        parent.parent?.type === "JSXAttribute" &&
        parent.parent.name.type === "JSXIdentifier"
      ) {
        const attrName = parent.parent.name.name;
        return attrName === "renderCell" || attrName === "getCell";
      }
      return false;
    }

    function enterFunction(node: ESTree.Node) {
      if (isCellCallbackProp(node)) {
        cellCallbackDepth += 1;
      }
    }

    function exitFunction(node: ESTree.Node) {
      if (isCellCallbackProp(node)) {
        cellCallbackDepth -= 1;
      }
    }

    const METADATA_PROP_KEYS = new Set([
      "exportText",
      "title",
      "ariaLabel",
      "aria-label",
    ]);

    function isInsideMetadataProp(node: ESTree.Node): boolean {
      let cur: ESTree.Node | undefined = node.parent;
      while (cur) {
        if (
          cur.type === "Property" &&
          METADATA_PROP_KEYS.has(propertyKey(cur) ?? "")
        ) {
          return true;
        }
        if (
          cur.type === "JSXAttribute" &&
          cur.name.type === "JSXIdentifier" &&
          METADATA_PROP_KEYS.has(cur.name.name)
        ) {
          return true;
        }
        if (
          cur.type === "VariableDeclarator" &&
          cur.id.type === "Identifier" &&
          /(?:fullLabel|tooltip|title|exportText|ariaLabel)/iu.test(cur.id.name)
        ) {
          return true;
        }
        if (isFunctionNode(cur)) break;
        cur = cur.parent;
      }
      return false;
    }

    function collectFormatCurrencyCalls(
      root: ESTree.Node,
      seen = new Set<ESTree.Node>(),
    ): ESTree.CallExpression[] {
      if (seen.has(root)) return [];
      seen.add(root);
      const calls: ESTree.CallExpression[] = [];
      if (
        root.type === "CallExpression" &&
        root.callee.type === "Identifier" &&
        root.callee.name === "formatCurrency" &&
        !hasShowSymbolFalse(root) &&
        !isInsideMetadataProp(root)
      ) {
        calls.push(root);
      }
      for (const [key, value] of Object.entries(root)) {
        if (key === "parent" || key === "loc" || key === "range") continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item && typeof item === "object" && "type" in item) {
              calls.push(
                ...collectFormatCurrencyCalls(item as ESTree.Node, seen),
              );
            }
          }
        } else if (value && typeof value === "object" && "type" in value) {
          calls.push(...collectFormatCurrencyCalls(value as ESTree.Node, seen));
        }
      }
      return calls;
    }

    return {
      FunctionDeclaration(node) {
        if (node.id?.type === "Identifier") {
          localFunctionDefs.set(node.id.name, node);
        }
      },
      VariableDeclarator(node) {
        if (
          node.id.type === "Identifier" &&
          node.init &&
          isFunctionNode(unwrapExpression(node.init))
        ) {
          localFunctionDefs.set(node.id.name, unwrapExpression(node.init));
        }
      },
      JSXAttribute(node) {
        if (
          node.name.type === "JSXIdentifier" &&
          (node.name.name === "renderCell" || node.name.name === "getCell") &&
          node.value?.type === "JSXExpressionContainer"
        ) {
          const expr = unwrapExpression(node.value.expression);
          if (expr.type === "Identifier" && !isBoundaryHelperName(expr.name)) {
            matrixCallbackNames.add(expr.name);
          }
        }
      },
      ArrowFunctionExpression: enterFunction,
      "ArrowFunctionExpression:exit": exitFunction,
      FunctionExpression: enterFunction,
      "FunctionExpression:exit": exitFunction,
      CallExpression(node) {
        if (cellCallbackDepth === 0) return;
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "formatCurrency" &&
          !hasShowSymbolFalse(node) &&
          !isInsideMetadataProp(node)
        ) {
          flaggedInDefs.add(node);
          context.report({ node, messageId: "repeated" });
        }
      },
      "Program:exit"() {
        for (const name of matrixCallbackNames) {
          const def = localFunctionDefs.get(name);
          if (!def) continue;
          for (const call of collectFormatCurrencyCalls(def)) {
            if (!flaggedInDefs.has(call)) {
              context.report({ node: call, messageId: "repeated" });
            }
          }
        }
      },
    };
  },
});

const TABLE_PRIMITIVE_IMPORT = /(?:^|\/)primitives\/table(?:\.[cm]?[jt]sx?)?$/u;

/** 6. Disallow importing raw `Table` from `~/ui/primitives/table` in domains. */
export const noRawTablePrimitiveRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Use StaticTable for read-only reports or RTable for interactive record lists instead of importing Table from ~/ui/primitives/table.",
    },
    messages: {
      rawTable:
        "Use StaticTable (~/ui/data-ink/table/static-table) for static reports or RTable for interactive record lists instead of importing Table from ~/ui/primitives/table.",
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (
          node.importKind === "type" ||
          typeof source !== "string" ||
          !TABLE_PRIMITIVE_IMPORT.test(source)
        ) {
          return;
        }
        for (const specifier of node.specifiers) {
          if (
            specifier.type !== "ImportSpecifier" ||
            specifier.importKind === "type"
          ) {
            continue;
          }
          const name =
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : specifier.imported.value;
          if (name === "Table") {
            context.report({ node: specifier, messageId: "rawTable" });
          }
        }
      },
    };
  },
});

const SVG_CHART_PRIMITIVES = new Set([
  "rect",
  "circle",
  "path",
  "polyline",
  "polygon",
  "line",
]);

function containsSvgChartPrimitive(element: ESTree.JSXElement): boolean {
  const stack: ESTree.Node[] = [...element.children];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (current.type === "JSXElement") {
      const opening = current.openingElement;
      if (
        opening.name.type === "JSXIdentifier" &&
        SVG_CHART_PRIMITIVES.has(opening.name.name)
      ) {
        return true;
      }
      stack.push(...current.children);
    } else if (current.type === "JSXFragment") {
      stack.push(...current.children);
    } else if (current.type === "JSXExpressionContainer") {
      stack.push(current.expression);
    } else {
      for (const [key, value] of Object.entries(current)) {
        if (key === "parent" || key === "loc" || key === "range") continue;
        if (Array.isArray(value)) {
          for (const item of value) {
            if (item && typeof item === "object" && "type" in item) {
              stack.push(item as ESTree.Node);
            }
          }
        } else if (value && typeof value === "object" && "type" in value) {
          stack.push(value as ESTree.Node);
        }
      }
    }
  }
  return false;
}

/** 7. Flag inline `<svg>` charts in domains outside `ui/data-ink/` and `ui/icons/`. */
export const noRawSvgChartRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Use EChart or shared data-ink components instead of hand-authored inline SVG charts in domain code.",
    },
    messages: {
      rawSvg:
        "Hand-authored inline <svg> containing chart primitives is banned in domains/. Use EChart or a shared ~/ui/data-ink component (tiny aria-hidden or size-* icons are exempt).",
    },
  },
  create(context) {
    return {
      JSXElement(node) {
        const opening = node.openingElement;
        if (
          opening.name.type !== "JSXIdentifier" ||
          opening.name.name !== "svg"
        ) {
          return;
        }
        if (jsxTruthyBooleanAttribute(opening, "aria-hidden")) return;
        if (hasSmallSizeClass(jsxStringAttribute(opening, "className"))) return;
        const width = jsxNumericAttribute(opening, "width");
        const height = jsxNumericAttribute(opening, "height");
        if (
          width !== undefined &&
          height !== undefined &&
          width <= 32 &&
          height <= 32
        ) {
          return;
        }
        if (containsSvgChartPrimitive(node)) {
          context.report({ node: opening, messageId: "rawSvg" });
        }
      },
    };
  },
});
