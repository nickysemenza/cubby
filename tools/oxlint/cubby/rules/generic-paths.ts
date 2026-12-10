import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

/**
 * Enforcement for AGENTS.md generic-by-default constraints: each rule flags a
 * hand-rolled form of something a shared generic path already does. Files that
 * still use the old form are listed in a `.oxlintrc.json` override that turns
 * the rule off for them — that list is the shrink-only baseline: remove a
 * file once it is migrated, never add one.
 */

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
      rawConsole:
        'Use createLogger("<scope>") from @cubby/worker-tracing instead of console.{{method}}.',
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
      intl: "Use the lib/number-format formatters (formatCurrency, formatCount, formatPercent, compact variants) instead of new Intl.NumberFormat.",
      toFixed:
        "Use roundTo / the lib/number-format formatters instead of toFixed.",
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
      isoDay:
        "toISOString() is a UTC day, the next household day from about 5pm Pacific. Use householdLocalDate(instant) or shiftPlainDate from ~/lib/household-date; for a deliberately UTC day, disable this line with the reason.",
      serverPicker:
        "~/lib/plain-date converts through the runtime zone, which is UTC on a Worker. Use ~/lib/household-date on the server.",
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
      unbounded:
        "A literal pageSize of {{value}} bypasses MAX_PAGE_SIZE; use listAll (server) or useAllEntityRecords (client).",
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
      guard:
        "Call executeEntityAs(ctx, action, command) instead of checking result.action by hand.",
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
      rawTable:
        "Use RTable or the generic relation table instead of a raw <table>; raw tables are for matrices, cross-tabs, and debug views (baseline them).",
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
      rawValueControl:
        'Use Picker (mode "search", "choose", or "segmented"; `multiple` for several) instead of {{name}}; it owns rows, pictures, and keyboard behavior.',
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
      nativeSelect:
        'Use Picker (mode="choose" for a short fixed list) or PickerField instead of a native <select>; it shows option icons and record pictures.',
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
      number:
        'Use NumberInput (ui/forms/number-input) instead of a type="number" input; it owns parsing, steppers and the hydration gate.',
      date: 'Use DatePickerInput (ui/data-ink/date-picker-input) instead of a type="date" input; it offers typed entry and the shared calendar.',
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
      details:
        "Use Disclosure (ui/surfaces/disclosure) instead of a raw <details>; it owns the chevron, focus ring and lazy body.",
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
function isClassBuilder(node: ESTree.Node): node is ESTree.CallExpression {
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
function isClassRecipe(node: ESTree.Node): boolean {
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
function classNameText(node: ESTree.Node): string | undefined {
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
      recordList:
        "Use RecordList (ui/domain/record-list.tsx) instead of a divide-y list; prose lists such as recipe ingredients may baseline.",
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
      handParsed:
        "Build entities with buildEntity / createEntity (apps/web/tooling/factories) instead of {{name}}.parse.",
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

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const ENTITY_DEFINITIONS_DIR = resolve(
  REPO_ROOT,
  "packages/schemas/src/entity-definitions",
);

const EXTRA_SHORTCODE_ID_FIELDS = [
  "entityId",
  "recordId",
  "parentRunId",
  "replacesPurchaseIds",
  "partyId",
  "memberId",
  "wishId",
  "collectionId",
  "imageSightingId",
  "forkedFromRecipeId",
] as const;

const EXTRA_ENTITY_ROUTE_SEGMENTS = [
  "expenses",
  "plants",
  "plantings",
  "members",
  "wishes",
  "collections",
] as const;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function defaultBasePathForKey(entityKey: string): string {
  const singular = entityKey.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
  return singular.endsWith("y")
    ? `${singular.slice(0, -1)}ies`
    : /(?:s|x|z|ch|sh)$/.test(singular)
      ? `${singular}es`
      : `${singular}s`;
}

/**
 * Derive entity identifier fields and browser route bases directly from
 * `packages/schemas/src/entity-definitions/*.entity.ts` so financial accounts,
 * financial transactions, ledger parties, and future entities cannot drift.
 */
export function buildEntityLintPatterns(
  definitions: readonly {
    key: string;
    basePath?: string | null;
    shortcodePrefix?: string | null;
  }[],
): {
  rawShortcodeIdentRe: RegExp;
  entityHrefRe: RegExp;
  shortcodePrefixRe: RegExp;
} {
  const idFields = new Set<string>(EXTRA_SHORTCODE_ID_FIELDS);
  const routeBases = new Set<string>(EXTRA_ENTITY_ROUTE_SEGMENTS);
  const prefixes = new Set<string>(["EXP-", "MEM-"]);

  for (const def of definitions) {
    if (/^[a-z][A-Za-z0-9]*$/.test(def.key)) {
      idFields.add(`${def.key}Id`);
    }
    const base = (def.basePath ?? defaultBasePathForKey(def.key)).replace(
      /^\/+|\/+$/g,
      "",
    );
    if (base) routeBases.add(base);
    if (def.shortcodePrefix && /^[A-Z]+-$/.test(def.shortcodePrefix)) {
      prefixes.add(def.shortcodePrefix);
    }
  }

  const sortedIds = [...idFields].sort().map(escapeRegexLiteral);
  const sortedRoutes = [...routeBases]
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .map(escapeRegexLiteral);
  const sortedPrefixes = [...prefixes].sort().map(escapeRegexLiteral);

  return {
    rawShortcodeIdentRe: new RegExp(
      `^(?:shortcode|shortCode|[a-z][A-Za-z0-9]*(?:Shortcode|EntityId|RecordId)|${sortedIds.join("|")})$`,
    ),
    entityHrefRe: new RegExp(`/(?:${sortedRoutes.join("|")})/`),
    shortcodePrefixRe: new RegExp(
      `(?:^|[^A-Z0-9])(?:${sortedPrefixes.join("|")})$`,
    ),
  };
}

function loadSchemaEntityMetadata(): {
  key: string;
  basePath: string | null;
  shortcodePrefix: string | null;
}[] {
  return readdirSync(ENTITY_DEFINITIONS_DIR)
    .filter((name) => name.endsWith(".entity.ts"))
    .map((name) => {
      const source = readFileSync(
        resolve(ENTITY_DEFINITIONS_DIR, name),
        "utf8",
      );
      const key = /defineEntityModel\s*\(\s*\{\s*key:\s*["']([^"']+)["']/.exec(
        source,
      )?.[1];
      if (!key) throw new Error(`Missing entity key in ${name}`);
      const basePath =
        /\broute:\s*\{[^}]*?\bbasePath:\s*["']([^"']+)["']/s.exec(
          source,
        )?.[1] ??
        /\bbasePath:\s*["']([^"']+)["']/.exec(source)?.[1] ??
        null;
      const shortcodePrefix =
        /\bidentifiers:\s*\{[^}]*?\bshortcode:\s*["']([A-Z]+-)["']/s.exec(
          source,
        )?.[1] ?? null;
      return { key, basePath, shortcodePrefix };
    });
}

const {
  rawShortcodeIdentRe: RAW_SHORTCODE_IDENT_RE,
  entityHrefRe: ENTITY_HREF_RE,
  shortcodePrefixRe: SHORTCODE_PREFIX_RE,
} = buildEntityLintPatterns(loadSchemaEntityMetadata());

export { ENTITY_HREF_RE, RAW_SHORTCODE_IDENT_RE, SHORTCODE_PREFIX_RE };

function rawShortcodeExprName(node: ESTree.Node): string | null {
  const expr = unwrapExpression(node);
  if (expr.type === "Identifier") return expr.name;
  if (expr.type === "ChainExpression")
    return rawShortcodeExprName(expr.expression);
  if (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    expr.property.type === "Identifier"
  ) {
    if (
      expr.property.name === "run" &&
      expr.object.type === "MemberExpression" &&
      !expr.object.computed &&
      expr.object.property.type === "Identifier" &&
      expr.object.property.name === "data"
    )
      return "run";
    return expr.property.name;
  }
  if (
    expr.type === "CallExpression" &&
    expr.callee.type === "MemberExpression" &&
    !expr.callee.computed &&
    expr.callee.property.type === "Identifier" &&
    expr.callee.property.name === "join"
  )
    return rawShortcodeExprName(expr.callee.object);
  return null;
}

function collectRenderedExpressions(
  node: ESTree.Node,
  out: ESTree.Node[] = [],
): ESTree.Node[] {
  const expr = unwrapExpression(node);
  if (expr.type === "JSXElement" || expr.type === "JSXFragment") return out;
  if (expr.type === "ConditionalExpression") {
    collectRenderedExpressions(expr.consequent, out);
    collectRenderedExpressions(expr.alternate, out);
    return out;
  }
  if (expr.type === "LogicalExpression") {
    if (expr.operator !== "&&") collectRenderedExpressions(expr.left, out);
    collectRenderedExpressions(expr.right, out);
    return out;
  }
  if (expr.type === "TemplateLiteral") {
    for (const part of expr.expressions) collectRenderedExpressions(part, out);
    return out;
  }
  if (expr.type === "BinaryExpression" && expr.operator === "+") {
    collectRenderedExpressions(expr.left, out);
    collectRenderedExpressions(expr.right, out);
    return out;
  }
  out.push(expr);
  return out;
}

function linkShortcodeText(
  opening: ESTree.JSXOpeningElement,
  sourceCode: { getText(node: ESTree.Node): string },
): string | null {
  if (opening.name.type !== "JSXIdentifier") return null;
  const tag = opening.name.name;
  if (tag === "Link") {
    let paramsAttr: ESTree.JSXAttribute | undefined;
    for (const attr of opening.attributes) {
      if (
        attr.type === "JSXAttribute" &&
        attr.name.type === "JSXIdentifier" &&
        attr.name.name === "params"
      )
        paramsAttr = attr;
    }
    if (
      !paramsAttr?.value ||
      paramsAttr.value.type !== "JSXExpressionContainer" ||
      paramsAttr.value.expression.type === "JSXEmptyExpression"
    )
      return null;
    const expr = unwrapExpression(paramsAttr.value.expression);
    if (expr.type === "ObjectExpression") {
      for (const prop of expr.properties) {
        if (
          prop.type === "Property" &&
          !prop.computed &&
          prop.key.type === "Identifier" &&
          prop.key.name === "shortcode"
        )
          return sourceCode.getText(unwrapExpression(prop.value));
      }
    }
    if (
      expr.type === "CallExpression" &&
      expr.callee.type === "Identifier" &&
      expr.callee.name === "entityDetailParams" &&
      expr.arguments[0] &&
      expr.arguments[0].type !== "SpreadElement"
    )
      return sourceCode.getText(unwrapExpression(expr.arguments[0]));
    return null;
  }
  if (tag === "a") {
    for (const attr of opening.attributes) {
      if (
        attr.type !== "JSXAttribute" ||
        attr.name.type !== "JSXIdentifier" ||
        attr.name.name !== "href" ||
        !attr.value ||
        attr.value.type !== "JSXExpressionContainer" ||
        attr.value.expression.type === "JSXEmptyExpression"
      )
        continue;
      const expr = unwrapExpression(attr.value.expression);
      if (
        expr.type === "TemplateLiteral" &&
        expr.quasis.some((q) => ENTITY_HREF_RE.test(q.value.raw)) &&
        expr.expressions.length === 1 &&
        expr.expressions[0]
      )
        return sourceCode.getText(unwrapExpression(expr.expressions[0]));
    }
  }
  return null;
}

const DETAIL_LINK_HELPERS = new Set([
  "entityDetailLink",
  "browserEntityDetailLink",
]);

/** `entities[x].routes.detail` (or any `.routes.detail`) in an expression. */
function isRoutesDetailMember(node: ESTree.Node): boolean {
  const expr = unwrapExpression(node);
  return (
    expr.type === "MemberExpression" &&
    !expr.computed &&
    expr.property.type === "Identifier" &&
    expr.property.name === "detail" &&
    memberPropertyName(expr.object) === "routes"
  );
}

/**
 * A `<Link>` whose destination is one record's detail route: a literal
 * `/…/$shortcode` (or `/usda/$id`) target, a manifest `routes.detail`, an
 * `entityDetailParams(...)` param set, or a spread of the detail-link helpers.
 */
function isRecordDetailLink(opening: ESTree.JSXOpeningElement): boolean {
  if (opening.name.type !== "JSXIdentifier" || opening.name.name !== "Link")
    return false;
  for (const attr of opening.attributes) {
    if (attr.type === "JSXSpreadAttribute") {
      const arg = unwrapExpression(attr.argument);
      if (
        arg.type === "CallExpression" &&
        arg.callee.type === "Identifier" &&
        DETAIL_LINK_HELPERS.has(arg.callee.name)
      )
        return true;
      continue;
    }
    if (attr.name.type !== "JSXIdentifier" || !attr.value) continue;
    const value =
      attr.value.type === "JSXExpressionContainer"
        ? attr.value.expression.type === "JSXEmptyExpression"
          ? null
          : unwrapExpression(attr.value.expression)
        : attr.value;
    if (!value) continue;
    if (attr.name.name === "to") {
      if (
        value.type === "Literal" &&
        typeof value.value === "string" &&
        /\/\$(?:shortcode|id)$/.test(value.value) &&
        ENTITY_HREF_RE.test(value.value.replace(/\$(?:shortcode|id)$/, ""))
      )
        return true;
      if (isRoutesDetailMember(value)) return true;
    }
    if (
      attr.name.name === "params" &&
      value.type === "CallExpression" &&
      value.callee.type === "Identifier" &&
      (value.callee.name === "entityDetailParams" ||
        value.callee.name === "browserEntityDetailParams")
    )
      return true;
  }
  return false;
}

function containsJsx(node: ESTree.Node): boolean {
  const expr = unwrapExpression(node);
  if (expr.type === "JSXElement" || expr.type === "JSXFragment") return true;
  if (expr.type === "ConditionalExpression")
    return containsJsx(expr.consequent) || containsJsx(expr.alternate);
  if (expr.type === "LogicalExpression")
    return containsJsx(expr.left) || containsJsx(expr.right);
  return false;
}

/**
 * A link whose only content is text with a rendered value: a record's name
 * drawn as a hand-built link. Cards and tiles (an image, a row of elements)
 * stay composition boundaries, and a fixed label ("Edit portion") is a
 * navigation action; neither is reported.
 */
function rendersRecordName(node: ESTree.JSXElement): boolean {
  // A link that names itself (a tile around `{children}` or an image) is a
  // composition boundary; its content is not the record's name.
  if (
    node.openingElement.attributes.some(
      (attr) =>
        attr.type === "JSXAttribute" &&
        attr.name.type === "JSXIdentifier" &&
        attr.name.name === "aria-label",
    )
  )
    return false;
  let value = false;
  for (const child of node.children) {
    if (child.type === "JSXText") continue;
    if (child.type === "JSXExpressionContainer") {
      if (child.expression.type === "JSXEmptyExpression") continue;
      if (containsJsx(child.expression)) return false;
      value = true;
      continue;
    }
    return false;
  }
  return value;
}

/**
 * Raw entity shortcodes rendered as plain JSX text or inside hand-rolled
 * `<Link>` / `<a>` elements instead of clickable `<EntityRefLink />` pills, and hand-built text `<Link>`s
 * to a record's detail route (`EntityRefLink` draws the pill, or the bare
 * linked name, with its hover preview and opening state). The ref-link
 * implementations under `entity/components/` own the raw `<Link>`.
 */
export const noRawEntityShortcodeRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Render entity shortcodes as clickable EntityRefLink pills instead of raw text or hand-rolled links.",
    },
    messages: {
      rawText:
        "Render entity shortcodes as clickable <EntityRefLink /> pills (or <ShortcodeProse>) instead of raw text.",
      handRolledLink:
        "Use <EntityRefLink /> instead of rendering a raw entity shortcode inside a hand-rolled link.",
      detailLink:
        "Use <EntityRefLink /> (with `bare` for a plain linked name) instead of a hand-built text <Link> to a record's detail route.",
    },
  },
  createOnce(context) {
    const checkChildContainer = (
      child: ESTree.JSXExpressionContainer,
      linkCode: string | null,
    ) => {
      if (
        child.expression.type === "JSXEmptyExpression" ||
        context.filename
          .replaceAll("\\", "/")
          .includes("/apps/web/src/entity/components/ref-link/")
      )
        return;
      const rootExpr = unwrapExpression(child.expression);
      if (
        rootExpr.type === "TemplateLiteral" &&
        rootExpr.quasis.some(
          (quasi, index) =>
            index < rootExpr.expressions.length &&
            SHORTCODE_PREFIX_RE.test(quasi.value.raw),
        )
      ) {
        context.report({
          node: rootExpr,
          messageId: linkCode !== null ? "handRolledLink" : "rawText",
        });
        return;
      }
      for (const expr of collectRenderedExpressions(child.expression)) {
        if (
          linkCode !== null &&
          context.sourceCode.getText(expr) === linkCode
        ) {
          context.report({ node: expr, messageId: "handRolledLink" });
          continue;
        }
        const name = rawShortcodeExprName(expr);
        if (
          name !== null &&
          (name === "run" || RAW_SHORTCODE_IDENT_RE.test(name))
        ) {
          context.report({
            node: expr,
            messageId: linkCode !== null ? "handRolledLink" : "rawText",
          });
        }
      }
    };
    return {
      JSXElement(node) {
        if (
          node.openingElement.name.type === "JSXIdentifier" &&
          node.openingElement.name.name === "ShortcodeProse"
        )
          return;
        if (
          isRecordDetailLink(node.openingElement) &&
          rendersRecordName(node) &&
          !context.filename
            .replaceAll("\\", "/")
            .includes("/apps/web/src/entity/components/")
        )
          context.report({
            node: node.openingElement,
            messageId: "detailLink",
          });
        const linkCode = linkShortcodeText(
          node.openingElement,
          context.sourceCode,
        );
        for (const child of node.children) {
          if (child.type === "JSXExpressionContainer")
            checkChildContainer(child, linkCode);
        }
      },
      JSXFragment(node) {
        for (const child of node.children) {
          if (child.type === "JSXExpressionContainer")
            checkChildContainer(child, null);
        }
      },
    };
  },
});

function isNestedInClassSource(node: ESTree.Node): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === "JSXOpeningElement") return true;
    if (cur.type === "CallExpression" && isClassBuilder(cur)) return true;
    if (cur.type === "Property" && isClassRecipe(cur)) return true;
    if (cur.type === "VariableDeclarator" && isClassRecipe(cur)) return true;
  }
  return false;
}

function createClassTextRule({
  description,
  messageId,
  message,
  match,
}: {
  description: string;
  messageId: string;
  message: string;
  match: (text: string) => boolean;
}) {
  return defineRule({
    meta: {
      type: "problem",
      docs: { description },
      messages: { [messageId]: message },
    },
    createOnce(context) {
      const check = (node: ESTree.Node) => {
        const text = classNameText(node);
        if (text && match(text)) context.report({ node, messageId });
      };
      return {
        JSXOpeningElement(node) {
          check(node);
        },
        Property(node) {
          if (!isNestedInClassSource(node) && isClassRecipe(node)) check(node);
        },
        VariableDeclarator(node) {
          if (!isNestedInClassSource(node) && isClassRecipe(node)) check(node);
        },
        CallExpression(node) {
          if (!isNestedInClassSource(node) && isClassBuilder(node)) check(node);
        },
      };
    },
  });
}

/** `dark:` utilities: dark appearance uses semantic tokens in styles.css. */
export const noDarkVariantRule = createClassTextRule({
  description: "Use semantic CSS theme tokens instead of dark: utilities.",
  messageId: "darkVariant",
  message:
    "Use semantic CSS tokens from styles.css instead of dark: utilities; hosted workspaces pin theme tokens independently.",
  match: (text) => /(?:^|\s)dark:[a-z0-9[-]/u.test(text),
});

/** Inline `shadow-[...rgba(...)]`: ambient/pin shadows belong in CSS tokens. */
export const noInlineRgbaShadowRule = createClassTextRule({
  description: "Use --shadow-* CSS tokens instead of inline rgba shadows.",
  messageId: "inlineRgbaShadow",
  message:
    "Use a semantic shadow token (shadow-[var(--shadow-*)]) instead of an inline rgba/rgb shadow.",
  match: (text) =>
    /(?:^|\s)(?:[a-z0-9[\]-]+:)*shadow-\[[^\]]*rgba?\(/u.test(text),
});

/** Hardcoded hex/oklch/rgb/hsl color utilities in components. */
export const noHardcodedColorClassRule = createClassTextRule({
  description: "Use semantic design tokens instead of hardcoded color classes.",
  messageId: "hardcodedColor",
  message:
    "Use semantic palette/tone tokens from brand.css or styles.css instead of hardcoded hex/oklch/rgb/hsl color classes.",
  match: (text) =>
    /(?:^|\s)(?:[a-z0-9[\]-]+:)*(?:bg|text|border|fill|stroke|ring|from|to|via)-\[(?:#|oklch|rgb|hsl)/iu.test(
      text,
    ),
});

/** Arbitrary font sizes below DESIGN.md's 11px floor (`text-2xs`). */
export const noSubFloorTextSizeRule = createClassTextRule({
  description: "Keep text at or above the 11px floor (text-2xs).",
  messageId: "subFloorTextSize",
  message:
    "Nothing renders under 11px (DESIGN.md). Use text-2xs or a larger type token instead of an arbitrary smaller size.",
  match: (text) =>
    [
      ...text.matchAll(
        /(?:^|\s)(?:[a-z0-9[\]-]+:)*text-\[(\d*\.?\d+)(px|rem)\]/gu,
      ),
    ].some(
      ([, size = "", unit]) => Number(size) * (unit === "rem" ? 16 : 1) < 11,
    ),
});

/** Undefined `money` CSS class outside PageHeader's `[&_.money]` selector. */
export const noUndefinedMoneyClassRule = createClassTextRule({
  description:
    "Use font-mono tabular-nums instead of the undefined money CSS class.",
  messageId: "undefinedMoneyClass",
  message:
    "No global .money CSS class exists (only PageHeader matches [&_.money]). Use font-mono tabular-nums instead.",
  match: (text) => /(?:^|\s)money(?:\s|$)/u.test(text),
});

/** Hand-rolled `Math.round(x * 100) / 100`: use `round2` or `roundTo`. */
export const noManualCentRoundingRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Use @cubby/shared money helpers or ~/lib/round-to instead of Math.round(x * 100) / 100.",
    },
    messages: {
      manualCentRounding:
        "Use round2/cents/dollars from @cubby/shared (or roundTo from ~/lib/round-to for non-money values) instead of hand-rolled Math.round(x * 100) / 100.",
    },
  },
  createOnce(context) {
    return {
      BinaryExpression(node) {
        if (node.operator !== "/" || numericLiteral(node.right) !== 100) return;
        if (
          node.left.type !== "CallExpression" ||
          node.left.arguments.length !== 1
        )
          return;
        const callee = identifierMember(node.left.callee);
        if (callee?.object !== "Math" || callee.property !== "round") return;
        const arg = node.left.arguments[0];
        if (arg?.type !== "BinaryExpression" || arg.operator !== "*") return;
        if (
          numericLiteral(arg.left) === 100 ||
          numericLiteral(arg.right) === 100
        )
          context.report({ node, messageId: "manualCentRounding" });
      },
    };
  },
});

/** Square icons/boxes use `size-N` instead of separate `h-N w-N`. */
export const preferSizeUtilityRule = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Use size-N shorthand instead of matching h-N and w-N utilities.",
    },
    messages: {
      preferSize:
        "Use `{{prefix}}size-{{size}}` instead of separate `{{prefix}}h-{{size}}` and `{{prefix}}w-{{size}}`.",
    },
  },
  createOnce(context) {
    const checkLiteral = (node: ESTree.Node, text: string) => {
      const tokens = text.trim().split(/\s+/u);
      const tokenSet = new Set(tokens);
      for (const token of tokens) {
        const match = /^((?:[a-z0-9[\]-]+:)*)h-(\d+(?:\.\d+)?|px)$/u.exec(
          token,
        );
        if (!match) continue;
        const prefix = match[1] ?? "";
        const size = match[2]!;
        if (tokenSet.has(`${prefix}w-${size}`)) {
          context.report({
            node,
            messageId: "preferSize",
            data: { prefix, size },
          });
          return;
        }
      }
    };
    const isInClassString = (node: ESTree.Node): boolean => {
      for (let cur: ESTree.Node | null = node.parent; cur; cur = cur.parent) {
        if (cur.type === "JSXAttribute")
          return (
            cur.name.type === "JSXIdentifier" && cur.name.name === "className"
          );
        if (cur.type === "CallExpression" && isClassBuilder(cur)) return true;
        if (cur.type === "Property" && isClassRecipe(cur)) return true;
        if (cur.type === "VariableDeclarator" && isClassRecipe(cur))
          return true;
      }
      return false;
    };
    return {
      Literal(node) {
        if (typeof node.value === "string" && isInClassString(node))
          checkLiteral(node, node.value);
      },
      TemplateLiteral(node) {
        if (!isInClassString(node)) return;
        for (const quasi of node.quasis)
          checkLiteral(node, quasi.value.cooked ?? quasi.value.raw);
      },
    };
  },
});

/** Raw `<kbd>` outside `ui/primitives/kbd.tsx`. */
export const noRawKbdRule = defineRule({
  meta: {
    type: "suggestion",
    docs: { description: "Render keyboard hints through Kbd." },
    messages: {
      rawKbd:
        "Use `Kbd` from `~/ui/primitives/kbd` instead of a raw `<kbd>` element.",
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type === "JSXIdentifier" && node.name.name === "kbd")
          context.report({ node, messageId: "rawKbd" });
      },
    };
  },
});

/** Direct TanStack table column order/pin mutations outside `column-layout.ts`. */
export const noDirectColumnLayoutRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Change table column order and pinning through column-layout helpers.",
    },
    messages: {
      directLayout:
        "Use `moveColumn` or `applyColumnLayout` from `~/ui/data-ink/table/column-layout` instead of calling `.{{method}}()` directly so column groups and locked end columns stay intact.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const method = memberPropertyName(node.callee);
        if (
          method === "setColumnOrder" ||
          method === "setColumnPinning" ||
          (method === "pin" &&
            node.callee.type === "MemberExpression" &&
            node.callee.object.type === "Identifier" &&
            /col/iu.test(node.callee.object.name))
        ) {
          context.report({ node, messageId: "directLayout", data: { method } });
        }
      },
    };
  },
});

/** Direct `navigator.clipboard.writeText`: use `~/lib/clipboard` fallback ladder. */
export const noDirectClipboardWriteRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Copy to clipboard through ~/lib/clipboard helpers." },
    messages: {
      directClipboard:
        "Use `copyText`, `copyTextWithToast`, or `copyShortcodes` from `~/lib/clipboard` instead of `navigator.clipboard.writeText`.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (node.callee.type !== "MemberExpression" || node.callee.computed)
          return;
        if (memberPropertyName(node.callee) !== "writeText") return;
        const inner = identifierMember(node.callee.object);
        if (inner?.object === "navigator" && inner.property === "clipboard")
          context.report({ node, messageId: "directClipboard" });
      },
    };
  },
});

/** `setInterval` in server/Worker code: lease renewals use `leased`. */
export const noServerSetIntervalRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Use leased() from effect-runtime instead of setInterval in server code.",
    },
    messages: {
      setInterval:
        "Use `leased` from `~/server/lib/effect-runtime` instead of `setInterval` in server code.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const isDirect =
          node.callee.type === "Identifier" &&
          node.callee.name === "setInterval";
        const isGlobal =
          identifierMember(node.callee)?.object === "globalThis" &&
          identifierMember(node.callee)?.property === "setInterval";
        if (isDirect || isGlobal)
          context.report({ node, messageId: "setInterval" });
      },
    };
  },
});

/** Direct inserts into `suggestion`: reviewable work uses kernel gaps or Decisions. */
export const noSuggestionTableInsertRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow direct inserts into the retired Suggestion queue.",
    },
    messages: {
      suggestionInsert:
        "Do not insert `suggestion` rows; publish reviewable work as a kernel gap, Decision, or domain scope (`insertSuggestionFixture` in tests).",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (memberPropertyName(node.callee) !== "insert") return;
        const target = node.arguments[0];
        if (
          (target?.type === "Identifier" && target.name === "suggestion") ||
          (target && identifierMember(target)?.property === "suggestion")
        )
          context.report({ node, messageId: "suggestionInsert" });
      },
    };
  },
});

/** Raw `new Pool(...)`: reuse `postgres-pool.ts` or request-scoped `db.ts`. */
export const noRawPgPoolRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Create pg Pools only in postgres-pool.ts and db.ts.",
    },
    messages: {
      rawPool:
        "Use the shared PostgreSQL pool/lease helpers (`tooling/db/postgres-pool.ts`, `tooling/test/test-database-lease.ts`, or `server/db.ts`) instead of `new Pool(...)`.",
    },
  },
  createOnce(context) {
    return {
      NewExpression(node) {
        const isPool =
          (node.callee.type === "Identifier" && node.callee.name === "Pool") ||
          identifierMember(node.callee)?.property === "Pool";
        if (isPool) context.report({ node, messageId: "rawPool" });
      },
    };
  },
});

/** Mutating `process.env.*` in server code: isolates share process globals. */
export const noServerProcessEnvMutationRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow mutating process.env in server modules.",
    },
    messages: {
      envMutation:
        "Do not mutate `process.env` in server code; pass Worker `env` or function arguments explicitly.",
    },
  },
  createOnce(context) {
    const isProcessEnvMember = (node: ESTree.Node): boolean =>
      node.type === "MemberExpression" &&
      node.object.type === "MemberExpression" &&
      !node.object.computed &&
      node.object.object.type === "Identifier" &&
      node.object.object.name === "process" &&
      node.object.property.type === "Identifier" &&
      node.object.property.name === "env";
    return {
      AssignmentExpression(node) {
        if (isProcessEnvMember(node.left))
          context.report({ node, messageId: "envMutation" });
      },
      UpdateExpression(node) {
        if (isProcessEnvMember(node.argument))
          context.report({ node, messageId: "envMutation" });
      },
    };
  },
});

function createUrlLiteralRule({
  description,
  messageId,
  message,
  pattern,
}: {
  description: string;
  messageId: string;
  message: string;
  pattern: RegExp;
}) {
  return defineRule({
    meta: {
      type: "problem",
      docs: { description },
      messages: { [messageId]: message },
    },
    createOnce(context) {
      return {
        Literal(node) {
          if (typeof node.value === "string" && pattern.test(node.value))
            context.report({ node, messageId });
        },
        TemplateElement(node) {
          const text = node.value.cooked ?? node.value.raw;
          if (pattern.test(text)) context.report({ node, messageId });
        },
      };
    },
  });
}

/** Sentry DSN is defined once in `packages/worker-tracing/src/sentry-dsn.ts`. */
export const noHardcodedSentryDsnRule = createUrlLiteralRule({
  description:
    "Keep the Sentry DSN single-sourced in worker-tracing/sentry-dsn.",
  messageId: "hardcodedDsn",
  message:
    "Import the Sentry DSN from `@cubby/worker-tracing/sentry-dsn` instead of hardcoding it.",
  pattern: /ingest\.[^/\s"']*\.sentry\.io/iu,
});

/** AI provider/gateway URLs stay in `gateway-request.ts` and `chatgpt/session.ts`. */
export const noDirectAiProviderUrlRule = createUrlLiteralRule({
  description:
    "Route AI provider requests through shared gateway/session helpers.",
  messageId: "directAiUrl",
  message:
    "Use `@cubby/shared/ai/gateway-request` (or `server/ai/chatgpt/session.ts`) instead of hardcoding AI provider URLs.",
  pattern:
    /https?:\/\/(?:gateway\.ai\.cloudflare\.com|api\.openai\.com|api\.anthropic\.com)/iu,
});
