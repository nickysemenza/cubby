import { defineRule, type ESTree } from "vite-plus/lint/plugins";

function hasEagerOption(options: ESTree.Node | undefined): boolean {
  if (options?.type !== "ObjectExpression") return false;
  for (const property of options.properties.toReversed()) {
    // A spread or unknown computed key can overwrite any earlier option.
    if (property.type === "SpreadElement") return false;
    const key =
      property.key.type === "Literal"
        ? property.key.value
        : !property.computed && property.key.type === "Identifier"
          ? property.key.name
          : undefined;
    if (key === undefined && property.computed) return false;
    if (key === "eager") {
      return (
        property.kind === "init" &&
        property.value.type === "Literal" &&
        property.value.value === true
      );
    }
  }
  return false;
}

/**
 * Server code imports statically (ADR 0019). `tools/vite/lint.ts` exempts Worker
 * entries, Durable Object shells and composition roots by file; any other lazy
 * seam carries an inline disable that names why the target loads late.
 */
export const noArbitraryDynamicImportRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep server dynamic imports confined to Worker entries, Durable Object shells, HTTP/MCP seams, and explicit composition roots.",
    },
    messages: {
      disallowed:
        "Use a static import here. Dynamic import() in server code is restricted to Worker entries, Durable Object shells, HTTP/MCP seams, and explicit composition roots (ADR 0019); break cycles by extracting a shared leaf module instead.",
      disallowedGlob:
        "Use static imports instead of lazy import.meta.glob() outside the sanctioned operation/metadata loaders (ADR 0019).",
    },
  },
  createOnce(context) {
    return {
      ImportExpression(node) {
        context.report({ node, messageId: "disallowed" });
      },
      CallExpression(node) {
        const { callee } = node;
        const options = node.arguments[1];
        if (
          callee.type === "MemberExpression" &&
          callee.object.type === "MetaProperty" &&
          callee.object.meta.name === "import" &&
          callee.property.type === "Identifier" &&
          callee.property.name === "glob" &&
          !hasEagerOption(options)
        )
          context.report({ node, messageId: "disallowedGlob" });
      },
    };
  },
});
