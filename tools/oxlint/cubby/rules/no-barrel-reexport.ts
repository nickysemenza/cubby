import { defineRule } from "vite-plus/lint/plugins";

export const noBarrelReexportRule = defineRule({
  meta: {
    type: "problem",
    messages: {
      barrel:
        "Import the owning module directly instead of re-exporting from an index barrel.",
    },
  },
  createOnce(context) {
    return {
      ExportNamedDeclaration(node) {
        if (node.source) context.report({ node, messageId: "barrel" });
      },
      ExportAllDeclaration(node) {
        context.report({ node, messageId: "barrel" });
      },
    };
  },
});
