import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

function propertyKeyName(property: ESTree.ObjectProperty): string | undefined {
  if (!property.computed && property.key.type === "Identifier")
    return property.key.name;
  if (property.key.type === "Literal" && typeof property.key.value === "string")
    return property.key.value;
  return undefined;
}

function isRqbQueryCall(callee: ESTree.Expression): boolean {
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  if (
    callee.property.type !== "Identifier" ||
    (callee.property.name !== "findFirst" &&
      callee.property.name !== "findMany")
  )
    return false;
  const tableOwner = callee.object;
  if (tableOwner.type !== "MemberExpression" || tableOwner.computed)
    return false;
  const queryProp =
    tableOwner.object.type === "Identifier"
      ? tableOwner.object.name
      : tableOwner.object.type === "MemberExpression" &&
          !tableOwner.object.computed &&
          tableOwner.object.property.type === "Identifier"
        ? tableOwner.object.property.name
        : undefined;
  return queryProp === "query";
}

function isSqlTag(tag: ESTree.Expression): boolean {
  if (tag.type === "Identifier") return tag.name === "sql";
  return (
    tag.type === "TSInstantiationExpression" &&
    tag.expression.type === "Identifier" &&
    tag.expression.name === "sql"
  );
}

/**
 * Joins template quasis around `$` placeholders, strips SQL comments and quoted
 * strings/identifiers, and reports whether `OR` appears at parenthesis depth 0.
 */
function hasTopLevelSqlOr(quasis: readonly ESTree.TemplateElement[]): boolean {
  const joined = quasis
    .map((quasi) => quasi.value.cooked ?? quasi.value.raw)
    .join(" $ ");
  const tokens =
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|''|[^'\\])*'|"(?:""|[^"])*"|\(|\)|\b[A-Za-z_]\w*\b/giu;
  let depth = 0;
  for (const [token] of joined.matchAll(tokens)) {
    if (
      token.startsWith("--") ||
      token.startsWith("/*") ||
      token.startsWith("'") ||
      token.startsWith('"')
    )
      continue;
    if (token === "(") depth++;
    else if (token === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && token.toUpperCase() === "OR") return true;
  }
  return false;
}

/**
 * Drizzle RQB `where` must use `{ RAW: (table) => relationalSql(table, ...) }`,
 * not object filters: on `drizzle-orm` 1.0.0-rc.6 an object filter still drops a
 * bare `Date` value (drizzle-team/drizzle-orm#6638) and throws on undefined keys.
 */
export const noRqbObjectWhereRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require RAW + relationalSql filters instead of RQB object filters.",
    },
    messages: {
      objectWhere:
        "Use `{ RAW: (table) => relationalSql(table, ...) }` instead of an RQB object filter; Drizzle rc.6 still drops bare Date values (drizzle-orm#6638) and throws on undefined keys.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isRqbQueryCall(node.callee)) return;
        const options = node.arguments[0];
        if (options?.type !== "ObjectExpression") return;
        for (const property of options.properties) {
          if (property.type !== "Property") continue;
          if (propertyKeyName(property) !== "where") continue;
          if (property.value.type !== "ObjectExpression") continue;
          const hasRawOrSpread = property.value.properties.some(
            (entry) =>
              entry.type === "SpreadElement" ||
              (entry.type === "Property" && propertyKeyName(entry) === "RAW"),
          );
          if (!hasRawOrSpread)
            context.report({ node: property.value, messageId: "objectWhere" });
        }
      },
    };
  },
});

function hasRelationalShape(options: ESTree.ObjectExpression): boolean {
  return options.properties.some((property) => {
    if (property.type === "SpreadElement") return true;
    const key = propertyKeyName(property);
    return key === "with" || key === "extras";
  });
}

/**
 * Flat single-table RQB reads (`.query.<table>.findFirst/findMany` with no
 * `with`, `extras`, or preset spread) belong on `select().from(<table>)`, so a
 * Worker closure that never needs a relation graph does not pull in
 * `relationalSchema`. Options passed through a variable are not inspected.
 */
export const noFlatRqbQueryRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require select().from(table) instead of flat single-table RQB reads.",
    },
    messages: {
      flatQuery:
        "Use `select().from(<table>)` (with `.limit(1)` for findFirst) for a single-table read; reserve `.query.<table>.find*` for `with`/`extras` graph reads so `relationalSchema` stays off light Worker closures.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isRqbQueryCall(node.callee)) return;
        const options = node.arguments[0];
        if (options === undefined) {
          context.report({ node, messageId: "flatQuery" });
          return;
        }
        if (options.type !== "ObjectExpression") return;
        if (!hasRelationalShape(options))
          context.report({ node, messageId: "flatQuery" });
      },
    };
  },
});

/** Unparenthesized `OR` inside `and(sql\`...\`)` breaks SQL operator precedence. */
export const noUnparenthesizedSqlOrInAndRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require parentheses around raw SQL OR expressions composed with Drizzle and().",
    },
    messages: {
      unparenthesizedOr:
        "Parenthesize raw SQL `OR` expressions passed to `and(...)` (or use Drizzle `or(...)`) so SQL operator precedence cannot bypass outer predicates.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (node.callee.type !== "Identifier" || node.callee.name !== "and")
          return;
        for (const argument of node.arguments) {
          if (
            argument.type === "TaggedTemplateExpression" &&
            isSqlTag(argument.tag) &&
            hasTopLevelSqlOr(argument.quasi.quasis)
          ) {
            context.report({ node: argument, messageId: "unparenthesizedOr" });
          }
        }
      },
    };
  },
});
