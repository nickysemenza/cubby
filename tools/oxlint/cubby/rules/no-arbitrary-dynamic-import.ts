import { defineRule } from "vite-plus/lint/plugins";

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
          !(
            options?.type === "ObjectExpression" &&
            options.properties.some(
              (property) =>
                property.type === "Property" &&
                property.key.type === "Identifier" &&
                property.key.name === "eager" &&
                property.value.type === "Literal" &&
                property.value.value === true,
            )
          )
        )
          context.report({ node, messageId: "disallowedGlob" });
      },
    };
  },
});
