import { defineRule, type ESTree } from "vite-plus/lint/plugins";

function staticClasses(element: ESTree.JSXOpeningElement): string[] {
  const attribute = element.attributes.find(
    (prop) =>
      prop.type === "JSXAttribute" &&
      prop.name.type === "JSXIdentifier" &&
      prop.name.name === "className",
  );
  if (attribute?.type !== "JSXAttribute") return [];
  const value =
    attribute.value?.type === "JSXExpressionContainer"
      ? attribute.value.expression
      : attribute.value;
  if (value?.type === "Literal" && typeof value.value === "string")
    return value.value.split(/\s+/u);
  if (value?.type === "TemplateLiteral" && value.expressions.length === 0)
    return (value.quasis[0]?.value.cooked ?? "").split(/\s+/u);
  return [];
}

export const noFlexWrapZeroBasisRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Give flex-1 children of wrapping rows an explicit basis.",
    },
    messages: {
      zeroBasis:
        "Give this flex-1 child an explicit basis-* or use flex-auto so it wraps before its content is crushed.",
    },
  },
  createOnce(context) {
    return {
      JSXElement(node) {
        if (
          !staticClasses(node.openingElement).some((token) =>
            /^!?flex-wrap!?$/u.test(token),
          )
        )
          return;
        for (const child of node.children) {
          if (child.type !== "JSXElement") continue;
          const classes = staticClasses(child.openingElement);
          if (
            classes.some((token) => /^!?flex-1!?$/u.test(token)) &&
            !classes.some((token) => /^!?basis-/u.test(token))
          )
            context.report({
              node: child.openingElement,
              messageId: "zeroBasis",
            });
        }
      },
    };
  },
});
