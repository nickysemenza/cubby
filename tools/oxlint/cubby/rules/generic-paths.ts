import { defineRule, type ESTree } from "vite-plus/lint/plugins";
import { ENTITY_IDENTITIES } from "@cubby/schemas/values/entity-identities";
import { jsxStringAttribute, unwrapExpression } from "../shared/static-ast.ts";

/**
 * Enforcement for AGENTS.md generic-by-default constraints: each rule flags a
 * hand-rolled form of something a shared generic path already does. A file that
 * still needs the old form carries an inline disable naming why.
 */

function memberPropertyName(node: ESTree.Node): string | undefined {
  if (node.type !== "MemberExpression" || node.computed) return undefined;
  return node.property.type === "Identifier" ? node.property.name : undefined;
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

const {
  rawShortcodeIdentRe: RAW_SHORTCODE_IDENT_RE,
  entityHrefRe: ENTITY_HREF_RE,
  shortcodePrefixRe: SHORTCODE_PREFIX_RE,
} = buildEntityLintPatterns(
  ENTITY_IDENTITIES.map(({ key, basePath, shortcode }) => ({
    key,
    basePath,
    shortcodePrefix: shortcode,
  })),
);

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

function isClassSource(node: ESTree.Node): boolean {
  return (
    (node.type === "CallExpression" && isClassBuilder(node)) ||
    ((node.type === "Property" || node.type === "VariableDeclarator") &&
      isClassRecipe(node))
  );
}

function isNestedInClassSource(node: ESTree.Node): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === "JSXOpeningElement") return true;
    if (isClassSource(cur)) return true;
  }
  return false;
}

type RuleSpec<Match> = { description: string; message: string; match: Match };

/** A className attribute, class builder, or class recipe holds this string. */
function isInClassString(node: ESTree.Node): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === "JSXAttribute")
      return cur.name.type === "JSXIdentifier" && cur.name.name === "className";
    if (isClassSource(cur)) return true;
  }
  return false;
}

const classNameTextCache = new WeakMap<ESTree.Node, string | undefined>();

function cachedClassNameText(node: ESTree.Node): string | undefined {
  if (classNameTextCache.has(node)) return classNameTextCache.get(node);
  const text = classNameText(node);
  classNameTextCache.set(node, text);
  return text;
}

/**
 * Class text a rule rejects; a match may return message data. `perString`
 * rules read each class string alone, since a pair may span exclusive branches.
 */
const CLASS_TEXT_RULES: Record<
  string,
  RuleSpec<(text: string) => boolean | Record<string, string> | undefined> & {
    perString?: true;
    prefilter?: (text: string) => boolean;
  }
> = {
  /** `dark:` utilities: dark appearance uses semantic tokens in styles.css. */
  "no-dark-variant": {
    description: "Use semantic CSS theme tokens instead of dark: utilities.",
    message:
      "Use semantic CSS tokens from styles.css instead of dark: utilities; hosted workspaces pin theme tokens independently.",
    match: (text) => /(?:^|\s)dark:[a-z0-9[-]/u.test(text),
  },
  "no-viewport-grid-in-ui": {
    description: "Size shared UI grids to their container.",
    message:
      "Use a container breakpoint such as @sm:grid-cols-* with @container, or an auto-fit grid. Shared UI may render inside a narrow inspector on a wide viewport.",
    match: (text) =>
      /(?:^|\s)(?:(?:[^:\s[\]]|\[[^\]]*\])+:)*(?:sm|md|lg|xl):!?grid-cols-/u.test(
        text,
      ),
  },
  /** Inline `shadow-[...rgba(...)]`: ambient/pin shadows belong in CSS tokens. */
  "no-inline-rgba-shadow": {
    description: "Use --shadow-* CSS tokens instead of inline rgba shadows.",
    message:
      "Use a semantic shadow token (shadow-[var(--shadow-*)]) instead of an inline rgba/rgb shadow.",
    match: (text) =>
      /(?:^|\s)(?:[a-z0-9[\]-]+:)*shadow-\[[^\]]*rgba?\(/u.test(text),
  },
  /** Hardcoded hex/oklch/rgb/hsl or Tailwind named palette color utilities. */
  "no-hardcoded-color-class": {
    description:
      "Use semantic design tokens instead of hardcoded color classes.",
    message:
      "Use semantic palette/tone tokens from brand.css or styles.css instead of hardcoded hex/oklch/rgb/hsl or Tailwind named palette color classes.",
    match: (text) =>
      /(?:^|\s)(?:[a-z0-9[\]-]+:)*(?:bg|text|border|fill|stroke|ring|from|to|via)-(?:\[(?:#|oklch|rgb|hsl)|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/[0-9[\].]+)?(?:\s|$))/iu.test(
        text,
      ),
  },
  /** Arbitrary font sizes below DESIGN.md's 11px floor (`text-2xs`). */
  "no-sub-floor-text-size": {
    description: "Keep text at or above the 11px floor (text-2xs).",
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
  },
  /** Arbitrary numeric font-size utilities (`text-[13px]`, `text-[0.9375rem]`). */
  "no-arbitrary-text-size": {
    description:
      "Use semantic type-scale tokens instead of arbitrary font-size utilities.",
    message:
      "Use a semantic type token (text-2xs, text-xs, text-sm, text-base, text-lg, text-xl, text-2xl, text-hero) instead of an arbitrary text-[…] size.",
    match: (text) =>
      /(?:^|\s)(?:[a-z0-9[\]-]+:)*text-\[\d*\.?\d+(?:px|rem|em)\]/u.test(text),
  },
  /** Arbitrary pixel/rem spacing utilities (`gap-[3px]`, `px-[7px]`). */
  "no-arbitrary-spacing": {
    description:
      "Use the 4/8pt spacing scale instead of arbitrary pixel/rem spacing utilities.",
    message:
      "Use the strict 4/8pt spacing scale (0, 0.5, 1, 2, 3, 4, 6, 8, 12) instead of arbitrary spacing utilities like gap-[3px] or px-[7px].",
    match: (text) =>
      /(?:^|\s)(?:[a-z0-9[\]-]+:)*-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y)-\[\d*\.?\d+(?:px|rem|em)\]/u.test(
        text,
      ),
  },
  /** Strict 4/8pt spacing scale (`0, 0.5, 1, 2, 3, 4, 6, 8, 12` => 0/2/4/8/12/16/24/32/48px). */
  "strict-spacing-scale": {
    description:
      "Enforce the strict 4/8pt spacing scale (4/8/12/16/24/32/48px, plus 0 and 2px hairline micro-gaps).",
    message:
      "Spacing must use the strict 4/8pt scale: 0, 0.5 (2px micro-gap), 1 (4px), 2 (8px), 3 (12px), 4 (16px), 6 (24px), 8 (32px), or 12 (48px).",
    match: (text) => {
      const allowed = new Set(["0", "0.5", "1", "2", "3", "4", "6", "8", "12"]);
      for (const match of text.matchAll(
        /(?:^|\s)(?:[a-z0-9[\]-]+:)*-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y)-(\d+(?:\.\d+)?)(?=$|\s)/gu,
      )) {
        const step = match[1];
        if (step && !allowed.has(step)) return true;
      }
      return false;
    },
  },
  /** Undefined `money` CSS class outside PageHeader's `[&_.money]` selector. */
  "no-undefined-money-class": {
    description:
      "Use font-mono tabular-nums instead of the undefined money CSS class.",
    message:
      "No global .money CSS class exists (only PageHeader matches [&_.money]). Use font-mono tabular-nums instead.",
    match: (text) => /(?:^|\s)money(?:\s|$)/u.test(text),
  },
  /** Square icons/boxes use `size-N` instead of separate `h-N w-N`. */
  "prefer-size-utility": {
    description:
      "Use size-N shorthand instead of matching h-N and w-N utilities.",
    message:
      "Use `{{prefix}}size-{{size}}` instead of separate `{{prefix}}h-{{size}}` and `{{prefix}}w-{{size}}`.",
    perString: true,
    prefilter: (text) => text.includes("h-") && text.includes("w-"),
    match: (text) => {
      const tokens = new Set(text.trim().split(/\s+/u));
      for (const token of tokens) {
        const [, prefix = "", size] =
          /^((?:[a-z0-9[\]-]+:)*)h-(\d+(?:\.\d+)?|px)$/u.exec(token) ?? [];
        if (size && tokens.has(`${prefix}w-${size}`)) return { prefix, size };
      }
    },
  },
};

export const classTextRules = Object.fromEntries(
  Object.entries(CLASS_TEXT_RULES).map(
    ([name, { description, message, match, perString, prefilter }]) => [
      name,
      defineRule({
        meta: {
          type: "problem",
          docs: { description },
          messages: { classText: message },
        },
        createOnce(context) {
          const check = (
            node: ESTree.Node,
            text = cachedClassNameText(node),
          ) => {
            const data = text ? match(text) : undefined;
            if (data)
              context.report({
                node,
                messageId: "classText",
                data: data === true ? {} : data,
              });
          };
          if (perString)
            return {
              Literal(node) {
                if (
                  typeof node.value === "string" &&
                  (!prefilter || prefilter(node.value)) &&
                  isInClassString(node)
                )
                  check(node, node.value);
              },
              TemplateLiteral(node) {
                const candidates = node.quasis
                  .map(({ value }) => value.cooked ?? value.raw)
                  .filter((text) => !prefilter || prefilter(text));
                if (candidates.length > 0 && isInClassString(node)) {
                  for (const text of candidates) check(node, text);
                }
              },
            };
          return {
            JSXOpeningElement: check,
            Property(node) {
              if (isClassRecipe(node) && !isNestedInClassSource(node))
                check(node);
            },
            VariableDeclarator(node) {
              if (isClassRecipe(node) && !isNestedInClassSource(node))
                check(node);
            },
            CallExpression(node) {
              if (isClassBuilder(node) && !isNestedInClassSource(node))
                check(node);
            },
          };
        },
      }),
    ],
  ),
);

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

/** Single-sourced URLs: only the owning module, which disables the rule inline, spells them. */
const URL_LITERAL_RULES: Record<string, RuleSpec<RegExp>> = {
  "no-hardcoded-sentry-dsn": {
    description: "Keep the Sentry DSN single-sourced in lib/sentry-dsn.",
    message:
      "Import the Sentry DSN from `~/lib/sentry-dsn` instead of hardcoding it.",
    match: /ingest\.[^/\s"']*\.sentry\.io/iu,
  },
  "no-direct-ai-provider-url": {
    description:
      "Route AI provider requests through shared gateway/session helpers.",
    message:
      "Use `~/server/ai/gateway-request` (or `server/ai/chatgpt/session.ts`) instead of hardcoding AI provider URLs.",
    match:
      /https?:\/\/(?:gateway\.ai\.cloudflare\.com|api\.openai\.com|api\.anthropic\.com)/iu,
  },
};

export const urlLiteralRules = Object.fromEntries(
  Object.entries(URL_LITERAL_RULES).map(
    ([name, { description, message, match }]) => [
      name,
      defineRule({
        meta: {
          type: "problem",
          docs: { description },
          messages: { url: message },
        },
        createOnce(context) {
          return {
            Literal(node) {
              if (typeof node.value === "string" && match.test(node.value))
                context.report({ node, messageId: "url" });
            },
            TemplateElement(node) {
              if (match.test(node.value.cooked ?? node.value.raw))
                context.report({ node, messageId: "url" });
            },
          };
        },
      }),
    ],
  ),
);
