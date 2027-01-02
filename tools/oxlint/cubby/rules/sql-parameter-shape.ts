import { defineRule, type ESTree } from "vite-plus/lint/plugins";

import { isSqlTag } from "../shared/sql-text.ts";

const ARRAY_PARAMS = new Set([
  "uuidArrayParam",
  "textArrayParam",
  "columnArrayParam",
]);

function calls(
  node: ESTree.Node | undefined,
  object: string | null,
  name: string,
) {
  if (node?.type !== "CallExpression") return false;
  const callee = node.callee;
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  if (callee.property.type !== "Identifier" || callee.property.name !== name)
    return false;
  return (
    object === null ||
    (callee.object.type === "Identifier" && callee.object.name === object)
  );
}

function isStaticSqlCall(node: ESTree.Node | undefined): boolean {
  return calls(node, "sql", "raw") || calls(node, "sql", "identifier");
}

/**
 * The mapper binds each element as a parameter. Mappers that render
 * `sql.raw`, `sql.identifier`, enum constants or literals emit static SQL, not parameters.
 */
function bindsElement(mapper: ESTree.Node | undefined): boolean {
  if (
    mapper?.type !== "ArrowFunctionExpression" &&
    mapper?.type !== "FunctionExpression"
  )
    return false;
  const body = mapper.body;
  if (!body || isStaticSqlCall(body)) return false;
  if (body.type !== "TaggedTemplateExpression") return true;
  return body.quasi.expressions.some(
    (expression) => !isStaticSqlCall(expression),
  );
}

/** `x.map(...)` over a runtime list; array literals and SCREAMING_CASE constants are declarations. */
function mapsRuntimeList(node: ESTree.Node | undefined): boolean {
  if (!calls(node, null, "map") || node?.type !== "CallExpression")
    return false;
  const source = (node.callee as ESTree.MemberExpression).object;
  if (source.type === "ArrayExpression") return false;
  const name =
    source.type === "Identifier"
      ? source.name
      : source.type === "MemberExpression" &&
          !source.computed &&
          source.property.type === "Identifier"
        ? source.property.name
        : undefined;
  return !(name && /^[A-Z][A-Z0-9_]*$/.test(name));
}

/**
 * Drizzle `sql` parameters keep their array shape: arrays bind through typed
 * helpers, and record sets bind as one array instead of one parameter each.
 */
export const sqlParameterShapeRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Bind arrays through typed helpers and record sets as array-backed requested relations.",
    },
    messages: {
      unsafeAny:
        "Unsafe `ANY(${array})` interpolation; use `uuidArrayParam`/`textArrayParam`/`columnArrayParam` or `requested()`.",
      unsafeOverlap:
        "Unsafe `&& ${array}` interpolation; use a typed query helper.",
      expansion:
        "Use requested(), requestedRows() or an array parameter (= ANY) for a record set instead of expanding query parameters.",
    },
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    // `IN (sql.join(...))` is banned across server code; `or(...)` and
    // `VALUES` expansion in repositories.
    const inServer =
      /\/apps\/web\/src\/(?:domains\/[^/]+\/)?server\//u.test(filename) &&
      !filename.endsWith(".test.ts");
    const inRepository = inServer && filename.includes("/repo/");
    return {
      CallExpression(node) {
        if (
          !inRepository ||
          node.callee.type !== "Identifier" ||
          node.callee.name !== "or"
        )
          return;
        if (
          node.arguments.some(
            (arg) =>
              arg.type === "SpreadElement" && mapsRuntimeList(arg.argument),
          )
        )
          context.report({ node, messageId: "expansion" });
      },
      TaggedTemplateExpression(node) {
        if (!isSqlTag(node.tag)) return;
        for (const [index, expression] of node.quasi.expressions.entries()) {
          const preceding = node.quasi.quasis[index]?.value.raw ?? "";
          if (/\bANY\s*\(\s*$/i.test(preceding)) {
            if (
              expression.type !== "CallExpression" ||
              expression.callee.type !== "Identifier" ||
              !ARRAY_PARAMS.has(expression.callee.name)
            )
              context.report({ node: expression, messageId: "unsafeAny" });
          } else if (/&&\s*$/.test(preceding)) {
            context.report({ node: expression, messageId: "unsafeOverlap" });
          } else if (
            inServer &&
            /\bIN\s*\(\s*$/i.test(preceding) &&
            calls(expression, "sql", "join") &&
            expression.type === "CallExpression" &&
            mapsRuntimeList(expression.arguments[0]) &&
            bindsElement(
              (expression.arguments[0] as ESTree.CallExpression).arguments[0],
            )
          ) {
            context.report({ node, messageId: "expansion" });
          } else if (
            inRepository &&
            /\bVALUES\s*$/i.test(preceding) &&
            calls(expression, "sql", "join")
          ) {
            context.report({ node, messageId: "expansion" });
          }
        }
      },
    };
  },
});
