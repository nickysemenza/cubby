import type { ESTree } from "vite-plus/lint/plugins";

type PropertyNode = Extract<ESTree.Node, { type: "Property" }>;

export function propertyKey(node: PropertyNode): string | undefined {
  if (!node.computed && node.key.type === "Identifier") return node.key.name;
  if (node.key.type === "Literal" && typeof node.key.value === "string") {
    return node.key.value;
  }
  return undefined;
}

export function unwrapExpression(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "ParenthesizedExpression"
  ) {
    current = current.expression;
  }
  return current;
}

export function jsxAttributeByName(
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

export function jsxStringAttribute(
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
