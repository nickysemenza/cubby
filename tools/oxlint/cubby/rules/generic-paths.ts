import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/**
 * Enforcement for AGENTS.md "Generic by default": each rule flags a hand-rolled
 * form of something a shared generic path already does
 * (docs/agents/generic-paths.md). Files that still use the old form are listed
 * in a `.oxlintrc.json` override that turns the rule off for them — that list
 * is the shrink-only baseline: remove a file once it is migrated, never add one.
 */

const CATALOG = "See docs/agents/generic-paths.md.";

function memberPropertyName(node: ESTree.Node): string | undefined {
  if (node.type !== "MemberExpression" || node.computed) return undefined;
  return node.property.type === "Identifier" ? node.property.name : undefined;
}

/** `object.property` where both sides are plain identifiers. */
function identifierMember(
  node: ESTree.Node,
): { object: string; property: string } | undefined {
  const property = memberPropertyName(node);
  if (property === undefined || node.type !== "MemberExpression") return;
  if (node.object.type !== "Identifier") return;
  return { object: node.object.name, property };
}

/** A numeric literal's value, from its source text (`100_000` → 100000). */
function numericLiteral(node: ESTree.Node): number | undefined {
  if (node.type !== "Literal" || node.raw === null) return;
  const value = Number(node.raw.replaceAll("_", ""));
  return Number.isFinite(value) ? value : undefined;
}

/** True for a quoted string literal (`"update"`). */
function isStringLiteral(node: ESTree.Node): boolean {
  if (node.type !== "Literal" || node.raw === null) return false;
  return node.raw.startsWith('"') || node.raw.startsWith("'");
}

/** `console.log(...)` and friends. */
export const noRawConsoleRule = defineRule({
  meta: {
    type: "suggestion",
    docs: { description: "Use createLogger instead of raw console calls." },
    messages: {
      rawConsole: `Use createLogger("<scope>") from @cubby/worker-tracing instead of console.{{method}}. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression") return;
        if (callee.object.type !== "Identifier") return;
        if (callee.object.name !== "console") return;
        context.report({
          node,
          messageId: "rawConsole",
          data: { method: memberPropertyName(callee) ?? "?" },
        });
      },
    };
  },
});

/** `new Intl.NumberFormat(...)` and `x.toFixed(n)` outside the shared formatters. */
export const noAdHocNumberFormatRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Format and round numbers through lib/number-format.",
    },
    messages: {
      intl: `Use the lib/number-format formatters (formatCurrency, formatCount, formatPercent, compact variants) instead of new Intl.NumberFormat. ${CATALOG}`,
      toFixed: `Use roundTo / the lib/number-format formatters instead of toFixed. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      NewExpression(node) {
        const member = identifierMember(node.callee);
        if (member?.object === "Intl" && member.property === "NumberFormat")
          context.report({ node, messageId: "intl" });
      },
      CallExpression(node) {
        if (memberPropertyName(node.callee) === "toFixed")
          context.report({ node, messageId: "toFixed" });
      },
    };
  },
});

/** A literal's value when it is the number or string `expected`. */
function isLiteralValue(
  node: ESTree.Node | undefined,
  expected: string | number,
): boolean {
  return node?.type === "Literal" && node.value === expected;
}

/**
 * `instant.toISOString().slice(0, 10)` / `.split("T")` — the UTC day, which
 * Workers also return from local getters. A day an instant happened on is
 * `householdLocalDate`; plain-date arithmetic is `shiftPlainDate`. On the
 * server, `~/lib/plain-date` (local-midnight `Date` adapters for pickers) is
 * a UTC day too.
 */
export const noAdHocCalendarDayRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Derive calendar days through lib/household-date." },
    messages: {
      isoDay: `toISOString() is a UTC day, the next household day from about 5pm Pacific. Use householdLocalDate(instant) or shiftPlainDate from ~/lib/household-date; for a deliberately UTC day, disable this line with the reason. ${CATALOG}`,
      serverPicker: `~/lib/plain-date converts through the runtime zone, which is UTC on a Worker. Use ~/lib/household-date on the server. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const method = memberPropertyName(node.callee);
        if (node.callee.type !== "MemberExpression") return;
        const receiver = node.callee.object;
        if (
          receiver.type !== "CallExpression" ||
          memberPropertyName(receiver.callee) !== "toISOString"
        )
          return;
        const [first, second] = node.arguments;
        const dayCut =
          method === "split"
            ? isLiteralValue(first, "T")
            : (method === "slice" ||
                method === "substring" ||
                method === "substr") &&
              isLiteralValue(first, 0) &&
              isLiteralValue(second, 10);
        if (dayCut) context.report({ node, messageId: "isoDay" });
      },
      ImportDeclaration(node) {
        if (
          node.source.value === "~/lib/plain-date" &&
          context.filename.includes("/src/server/")
        )
          context.report({ node, messageId: "serverPicker" });
      },
    };
  },
});

/** `pageSize: 100_000` — an unbounded read disguised as one page. */
export const noUnboundedPageSizeRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Use listAll for unbounded reads." },
    messages: {
      unbounded: `A literal pageSize of {{value}} bypasses MAX_PAGE_SIZE; use listAll (server) or useAllEntityRecords (client). ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        if (node.key.type !== "Identifier" || node.key.name !== "pageSize")
          return;
        const value = numericLiteral(node.value);
        if (value !== undefined && value >= 10_000)
          context.report({
            node,
            messageId: "unbounded",
            data: { value: String(value) },
          });
      },
    };
  },
});

/** `if (result.action !== "update") throw …` after a kernel call. */
export const noKernelActionGuardRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Use executeEntityAs instead of narrowing kernel results by hand.",
    },
    messages: {
      guard: `Call executeEntityAs(ctx, action, command) instead of checking result.action by hand. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      BinaryExpression(node) {
        if (node.operator !== "!==" && node.operator !== "===") return;
        const sides = [node.left, node.right];
        const member = sides
          .map(identifierMember)
          .find((candidate) => candidate?.property === "action");
        if (!member || !sides.some(isStringLiteral)) return;
        if (member.object.toLowerCase().endsWith("result"))
          context.report({ node, messageId: "guard" });
      },
    };
  },
});

/** Raw `<table>` outside the shared table components. */
export const noRawTableRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Render tabular data through RTable or the relation table.",
    },
    messages: {
      rawTable: `Use RTable or the generic relation table instead of a raw <table>; raw tables are for matrices, cross-tabs, and debug views (baseline them). ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type === "JSXIdentifier" && node.name.name === "table")
          context.report({ node, messageId: "rawTable" });
      },
    };
  },
});

const VALUE_CONTROL_PARTS = new Set([
  "Combobox",
  "Select",
  "Autocomplete",
  "ToggleGroup",
]);
const VALUE_CONTROL_MODULES =
  /^@base-ui\/react\/(combobox|select|autocomplete|toggle-group)$|^~\/ui\/primitives\/toggle-group$/u;

/** A value control built outside `Picker`: Base UI's combobox, select,
 * autocomplete, or toggle group, or the toggle-group primitive. */
export const noRawValueControlRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Choose values through Picker, not a raw value primitive.",
    },
    messages: {
      rawValueControl: `Use Picker (mode "search", "choose", or "segmented"; \`multiple\` for several) instead of {{name}}; it owns rows, pictures, and keyboard behavior. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (typeof source !== "string") return;
        if (VALUE_CONTROL_MODULES.test(source)) {
          context.report({
            node,
            messageId: "rawValueControl",
            data: { name: source },
          });
          return;
        }
        if (source !== "@base-ui/react") return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.imported.type === "Identifier" &&
            VALUE_CONTROL_PARTS.has(specifier.imported.name)
          )
            context.report({
              node: specifier,
              messageId: "rawValueControl",
              data: { name: `Base UI ${specifier.imported.name}` },
            });
        }
      },
    };
  },
});

/** Native `<select>`: every value choice renders through the one `Picker`. */
export const noNativeSelectRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Choose values through Picker instead of a native select.",
    },
    messages: {
      nativeSelect: `Use Picker (mode="choose" for a short fixed list) or PickerField instead of a native <select>; it shows option icons and record pictures. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type === "JSXIdentifier" && node.name.name === "select")
          context.report({ node, messageId: "nativeSelect" });
      },
    };
  },
});

/** A JSX attribute's string literal value, if it has one. */
function jsxStringAttribute(
  node: ESTree.JSXOpeningElement,
  name: string,
): string | undefined {
  for (const attribute of node.attributes) {
    if (
      attribute.type !== "JSXAttribute" ||
      attribute.name.type !== "JSXIdentifier" ||
      attribute.name.name !== name ||
      !attribute.value
    )
      continue;
    const value =
      attribute.value.type === "JSXExpressionContainer"
        ? attribute.value.expression
        : attribute.value;
    if (value.type === "Literal" && typeof value.value === "string")
      return value.value;
  }
  return undefined;
}

/** Native number and date inputs: typed entry goes through the shared controls. */
export const noNativeNumberDateInputRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Enter numbers and dates through NumberInput and DatePickerInput.",
    },
    messages: {
      number: `Use NumberInput (ui/forms/number-input) instead of a type="number" input; it owns parsing, steppers and the hydration gate. ${CATALOG}`,
      date: `Use DatePickerInput (ui/dates/date-picker-input) instead of a type="date" input; it offers typed entry and the shared calendar. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (
          node.name.type !== "JSXIdentifier" ||
          (node.name.name !== "input" && node.name.name !== "Input")
        )
          return;
        const type = jsxStringAttribute(node, "type");
        if (type === "number" || type === "date")
          context.report({ node, messageId: type });
      },
    };
  },
});

/** Raw `<details>`: collapsible detail renders through the one Disclosure. */
export const noRawDetailsRule = defineRule({
  meta: {
    type: "suggestion",
    docs: { description: "Collapse detail through Disclosure." },
    messages: {
      details: `Use Disclosure (ui/layout/disclosure) instead of a raw <details>; it owns the chevron, focus ring and lazy body. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type === "JSXIdentifier" && node.name.name === "details")
          context.report({ node, messageId: "details" });
      },
    };
  },
});

/** Class builders carry classes in their arguments, including standalone .ts recipes. */
export function isClassBuilder(
  node: ESTree.Node,
): node is ESTree.CallExpression {
  return (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    ["cn", "clsx", "cva"].includes(node.callee.name)
  );
}

function propertyName(
  node: Extract<ESTree.Node, { type: "Property" }>,
): string | undefined {
  if (!node.computed && node.key.type === "Identifier") return node.key.name;
  if (node.key.type === "Literal" && typeof node.key.value === "string")
    return node.key.value;
  return undefined;
}

/** Named class recipes outside JSX, such as density.cellClass or MENU_CLASS. */
export function isClassRecipe(node: ESTree.Node): boolean {
  const name =
    node.type === "Property"
      ? propertyName(node)
      : node.type === "VariableDeclarator" && node.id.type === "Identifier"
        ? node.id.name
        : undefined;
  return (
    name !== undefined &&
    /(?:class(?:name|names|es)?|_class(?:_name)?)$/iu.test(name)
  );
}

/** CVA's option/variant names are data; only variant values and compound classes are CSS. */
function cvaClasses(node: ESTree.Node): string {
  if (node.type !== "ObjectExpression") return "";
  return node.properties
    .flatMap((property) => {
      if (property.type !== "Property") return [];
      const name = propertyName(property);
      if (name === "variants" && property.value.type === "ObjectExpression") {
        return property.value.properties.flatMap((variant) =>
          variant.type === "Property" &&
          variant.value.type === "ObjectExpression"
            ? variant.value.properties.flatMap((option) =>
                option.type === "Property" ? [classNameText(option.value)] : [],
              )
            : [],
        );
      }
      if (
        name === "compoundVariants" &&
        property.value.type === "ArrayExpression"
      ) {
        return property.value.elements.flatMap((entry) =>
          entry?.type === "ObjectExpression"
            ? entry.properties.flatMap((field) =>
                field.type === "Property" &&
                ["class", "className"].includes(propertyName(field) ?? "")
                  ? [classNameText(field.value)]
                  : [],
              )
            : [],
        );
      }
      return [];
    })
    .filter(Boolean)
    .join(" ");
}

/**
 * Static classes in JSX, cn/clsx maps and arrays, CVA recipes, and templates.
 * Conditions and variant metadata are excluded: they select classes, not CSS.
 * Dynamic template holes stay separated so fragments cannot invent a utility.
 */
export function classNameText(node: ESTree.Node): string | undefined {
  const join = (nodes: (ESTree.Node | null)[]) =>
    nodes
      .flatMap((child) => (child ? [classNameText(child)] : []))
      .filter(Boolean)
      .join(" ");
  switch (node.type) {
    case "Property":
      return isClassRecipe(node) ? classNameText(node.value) : undefined;
    case "VariableDeclarator":
      return isClassRecipe(node) && node.init
        ? classNameText(node.init)
        : undefined;
    case "JSXOpeningElement":
      return join(
        node.attributes.filter(
          (attribute) =>
            attribute.type === "JSXAttribute" &&
            attribute.name.type === "JSXIdentifier" &&
            attribute.name.name === "className",
        ),
      );
    case "JSXAttribute":
      return node.value ? classNameText(node.value) : undefined;
    case "JSXExpressionContainer":
      return classNameText(node.expression);
    case "Literal":
      return typeof node.value === "string" ? node.value : undefined;
    case "TemplateLiteral":
      return [
        ...node.quasis.map((part, index) => {
          let text = part.value.cooked ?? part.value.raw;
          // A token touching a dynamic hole is incomplete, not a static utility.
          if (index > 0) text = text.replace(/^\S+/u, "");
          if (index < node.quasis.length - 1) text = text.replace(/\S+$/u, "");
          return text;
        }),
        join(node.expressions),
      ].join(" ");
    case "ConditionalExpression":
      return join([node.consequent, node.alternate]);
    case "LogicalExpression":
      return join(
        node.operator === "&&" ? [node.right] : [node.left, node.right],
      );
    case "ArrayExpression":
      return join(node.elements);
    case "ObjectExpression":
      return node.properties
        .flatMap((property) => {
          if (property.type !== "Property") return [];
          const name = propertyName(property);
          return name !== undefined
            ? [name]
            : property.computed
              ? [classNameText(property.key)]
              : [];
        })
        .filter(Boolean)
        .join(" ");
    case "CallExpression":
      if (!isClassBuilder(node)) return;
      if (node.callee.type === "Identifier" && node.callee.name === "cva") {
        return [
          node.arguments[0] ? classNameText(node.arguments[0]) : "",
          node.arguments[1] ? cvaClasses(node.arguments[1]) : "",
        ].join(" ");
      }
      return join(node.arguments);
    case "ArrowFunctionExpression":
      return classNameText(node.body);
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "TSTypeAssertion":
    case "ParenthesizedExpression":
      return classNameText(node.expression);
    default:
      return undefined;
  }
}

/** `<ul className="divide-y …">`: a hand-rolled list of record rows. */
export const noHandRolledRecordListRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Render read-only record lists through RecordList.",
    },
    messages: {
      recordList: `Use RecordList (ui/records/record-list.tsx) instead of a divide-y list; prose lists such as recipe ingredients may baseline. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (
          node.name.type !== "JSXIdentifier" ||
          (node.name.name !== "ul" && node.name.name !== "ol")
        )
          return;
        if (/(?:^|\s)divide-y(?:\s|$)/u.test(classNameText(node) ?? ""))
          context.report({ node, messageId: "recordList" });
      },
    };
  },
});

/** `productCreateInput.parse({...})` in tests and tooling. */
export const noHandParsedCreateInputRule = defineRule({
  meta: {
    type: "suggestion",
    docs: { description: "Build test entities through the factories." },
    messages: {
      handParsed: `Build entities with buildEntity / createEntity (apps/web/tooling/factories) instead of {{name}}.parse. ${CATALOG}`,
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const member = identifierMember(node.callee);
        if (
          member?.property === "parse" &&
          member.object.endsWith("CreateInput")
        )
          context.report({
            node,
            messageId: "handParsed",
            data: { name: member.object },
          });
      },
    };
  },
});

function unwrapExpression(node: ESTree.Node): ESTree.Node {
  switch (node.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "TSTypeAssertion":
    case "ParenthesizedExpression":
      return unwrapExpression(node.expression);
    default:
      return node;
  }
}

function isEntityLabelExpression(node: ESTree.Node): boolean {
  const expr = unwrapExpression(node);
  if (
    expr.type === "CallExpression" &&
    expr.callee.type === "Identifier" &&
    expr.callee.name === "entityLabel"
  )
    return true;
  if (expr.type === "MemberExpression") {
    if (
      !expr.computed &&
      expr.property.type === "Identifier" &&
      expr.property.name === "singular" &&
      expr.object.type === "MemberExpression" &&
      expr.object.object.type === "Identifier" &&
      expr.object.object.name === "entityRoster"
    )
      return true;
    if (
      expr.computed &&
      expr.object.type === "Identifier" &&
      expr.object.name === "ENTITY_LABEL"
    )
      return true;
  }
  return false;
}

/**
 * `<EntityRefLink name={id} />`, `<EntityRefLink name={title ?? id} />`, or
 * `<EntityRefLink name={`${entityRoster[e].singular} ${id}`} />`.
 */
export const noPlaceholderEntityRefNameRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Omit EntityRefLink name instead of passing an id fallback or synthesized type-and-code placeholder.",
    },
    messages: {
      sameAsId:
        "Omit `name` on EntityRefLink when you only have an id so the pill resolves the record's real title.",
      fallbackToId:
        "Do not fall back to the record id in EntityRefLink's `name`; pass the optional title and let EntityRefLink resolve absent names.",
      syntheticLabel:
        "Do not synthesize a type-and-code label for EntityRefLink's `name`; omit `name` so the pill resolves the record's real title.",
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (
          node.name.type !== "JSXIdentifier" ||
          node.name.name !== "EntityRefLink"
        )
          return;
        let nameAttr: ESTree.JSXAttribute | undefined;
        let idAttr: ESTree.JSXAttribute | undefined;
        for (const attr of node.attributes) {
          if (
            attr.type !== "JSXAttribute" ||
            attr.name.type !== "JSXIdentifier"
          )
            continue;
          if (attr.name.name === "name") nameAttr = attr;
          else if (attr.name.name === "id") idAttr = attr;
        }
        if (
          !nameAttr?.value ||
          nameAttr.value.type !== "JSXExpressionContainer" ||
          nameAttr.value.expression.type === "JSXEmptyExpression"
        )
          return;
        const nameExpr = unwrapExpression(nameAttr.value.expression);
        const idText =
          idAttr?.value?.type === "JSXExpressionContainer" &&
          idAttr.value.expression.type !== "JSXEmptyExpression"
            ? context.sourceCode.getText(
                unwrapExpression(idAttr.value.expression),
              )
            : undefined;
        if (
          idText !== undefined &&
          context.sourceCode.getText(nameExpr) === idText
        ) {
          context.report({ node: nameAttr, messageId: "sameAsId" });
          return;
        }
        if (
          idText !== undefined &&
          nameExpr.type === "LogicalExpression" &&
          (nameExpr.operator === "??" || nameExpr.operator === "||") &&
          context.sourceCode.getText(unwrapExpression(nameExpr.right)) ===
            idText
        ) {
          context.report({ node: nameAttr, messageId: "fallbackToId" });
          return;
        }
        if (
          nameExpr.type === "TemplateLiteral" &&
          nameExpr.expressions.some(isEntityLabelExpression)
        ) {
          context.report({ node: nameAttr, messageId: "syntheticLabel" });
        }
      },
    };
  },
});
