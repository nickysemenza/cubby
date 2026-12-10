import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

const MULTI_KINDS = new Set(["multiselect", "idMulti"]);

const propertyNamed = (
  node: ESTree.ObjectExpression,
  name: string,
): ESTree.Property | undefined =>
  node.properties.find(
    (property): property is ESTree.Property =>
      property.type === "Property" &&
      !property.computed &&
      ((property.key.type === "Identifier" && property.key.name === name) ||
        (property.key.type === "Literal" && property.key.value === name)),
  );

/** `"multiselect" as const` and `satisfies` wrappers name the same kind. */
const unwrap = (node: ESTree.Node | undefined): ESTree.Node | undefined =>
  node?.type === "TSAsExpression" || node?.type === "TSSatisfiesExpression"
    ? unwrap(node.expression)
    : node;

const isMultiFilterSpecCall = (node: ESTree.Node | null | undefined) =>
  node?.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  node.callee.name === "multiFilterSpec";

/**
 * A hand-written multiselect / idMulti FilterSpec (an object literal with a
 * `columnId` and a multi-value `kind`) must be built by `multiFilterSpec`, so
 * it gets the same generated Exclude key ("is not") as a declared filter.
 */
export const multiFilterSpecRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Build hand-written multi-value filter specs with multiFilterSpec.",
    },
    messages: {
      bareSpec:
        "Hand-written multi-value FilterSpec. Wrap it in multiFilterSpec(...) from @cubby/schemas/entity-definitions/list-filters so it offers is | is not; pass { exclude: false } only when the server input has no Exclude key.",
    },
  },
  createOnce(context) {
    return {
      ObjectExpression(node) {
        const kind = unwrap(propertyNamed(node, "kind")?.value);
        if (
          kind?.type !== "Literal" ||
          typeof kind.value !== "string" ||
          !MULTI_KINDS.has(kind.value)
        )
          return;
        if (!propertyNamed(node, "columnId")) return;
        if (isMultiFilterSpecCall(node.parent)) return;
        context.report({ node, messageId: "bareSpec" });
      },
    };
  },
});
