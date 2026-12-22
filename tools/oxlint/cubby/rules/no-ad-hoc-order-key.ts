import { defineRule, type ESTree } from "vite-plus/lint/plugins";

import { isSqlTag, sqlTokens } from "../shared/sql-text.ts";

// A Shopify order id is a platform token, never a printed order number.
const ORDER_NUMBER = /(?:^|_|[a-z])(?<!shopify)order_?(?:id|number|no|key)$/iu;
const TRACKING_NUMBER = /tracking_?(?:id|number|no|key)$/iu;
const CLEANUP_METHODS = new Set([
  "replace",
  "replaceAll",
  "toLocaleLowerCase",
  "toLocaleUpperCase",
  "toLowerCase",
  "toUpperCase",
]);
const CLEANUP_FUNCTION = /^(?:lower|regexp_replace|replace|translate|upper)$/iu;

type Kind = "order" | "tracking";

const kindOf = (name: string): Kind | null =>
  TRACKING_NUMBER.test(name)
    ? "tracking"
    : ORDER_NUMBER.test(name)
      ? "order"
      : null;

/** The value a method chain, fallback or cast starts from: `(row.orderId ?? "").trim()` is `orderId`. */
function sourceName(node: ESTree.Node): string | null {
  switch (node.type) {
    case "Identifier":
      return node.name;
    case "MemberExpression":
      return node.property.type === "Identifier" && !node.computed
        ? node.property.name
        : node.property.type === "Literal" &&
            typeof node.property.value === "string"
          ? node.property.value
          : null;
    case "CallExpression":
      return node.callee.type === "MemberExpression"
        ? sourceName(node.callee.object)
        : node.callee.type === "Identifier" &&
            node.callee.name === "String" &&
            node.arguments[0]
          ? sourceName(node.arguments[0])
          : null;
    case "LogicalExpression":
      return sourceName(node.left);
    case "ChainExpression":
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSNonNullExpression":
      return sourceName(node.expression);
    default:
      return null;
  }
}

/** The order or tracking values a SQL cleanup function is applied to. */
function sqlCleanups(quasi: ESTree.TemplateLiteral): Kind[] {
  const found: Kind[] = [];
  const calls: boolean[] = [];
  let previous = "";
  let expression = 0;
  for (const { token } of sqlTokens(quasi.quasis)) {
    if (token === "(") calls.push(CLEANUP_FUNCTION.test(previous));
    else if (token === ")") calls.pop();
    const value = token === "$" ? quasi.expressions[expression++] : undefined;
    const name = value ? sourceName(value) : token.replaceAll('"', "");
    const kind = name && calls.includes(true) ? kindOf(name) : null;
    if (kind) found.push(kind);
    previous = token;
  }
  return found;
}

// A deliberate exception says why in
// `oxlint-disable-next-line cubby/no-ad-hoc-order-key -- …`.
export const noAdHocOrderKeyRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Compare order and tracking numbers through their shared normalizers.",
    },
    messages: {
      order:
        "Use normalizeOrderKey or canonicalOrderId (@cubby/schemas/purchase-order-identity), or normalizedOrderIdSql in SQL, so every reader agrees which order numbers match.",
      tracking:
        "Use normalizeShipmentTrackingNumber or shipmentTrackingComparisonKey (@cubby/schemas/shipment-fields), or shipmentTrackingComparisonKeySql in SQL, so every reader agrees which tracking numbers match.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;
        if (
          callee.type !== "MemberExpression" ||
          callee.property.type !== "Identifier" ||
          !CLEANUP_METHODS.has(callee.property.name)
        )
          return;
        // Report a chain once, at its outermost cleanup.
        for (let up: ESTree.Node = node; ;) {
          const member: ESTree.Node = up.parent;
          if (member.type !== "MemberExpression" || member.object !== up) break;
          if (
            member.parent.type !== "CallExpression" ||
            member.parent.callee !== member
          )
            break;
          if (
            member.property.type === "Identifier" &&
            CLEANUP_METHODS.has(member.property.name)
          )
            return;
          up = member.parent;
        }
        const name = sourceName(callee.object);
        const kind = name ? kindOf(name) : null;
        if (kind) context.report({ node, messageId: kind });
      },
      TaggedTemplateExpression(node) {
        if (!isSqlTag(node.tag)) return;
        for (const kind of new Set(sqlCleanups(node.quasi)))
          context.report({ node, messageId: kind });
      },
    };
  },
});
