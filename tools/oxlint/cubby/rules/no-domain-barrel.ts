import { defineRule } from "vite-plus/lint/plugins";

/**
 * `index.ts` re-export barrels hide which module owns a symbol and widen every
 * importer's module graph, so web source imports the owning module directly
 * (docs/adr/0019-domain-first-server-layout.md). `contracts/index.ts` is the
 * exception: it is the operation-contract registry the generator reads.
 */
const BARREL_SCOPE =
  /(?:^|\/)apps\/web\/src\/(?!contracts\/index\.ts$)(?:.+\/)?index\.tsx?$/u;

export const noDomainBarrelRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow index re-export barrels in web source.",
    },
    messages: {
      barrel:
        "Do not re-export from an index barrel; import the owning module directly.",
    },
  },
  create(context) {
    if (!BARREL_SCOPE.test(context.filename.replaceAll("\\", "/"))) return {};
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
