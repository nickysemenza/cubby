import { defineRule } from "vite-plus/lint/plugins";

/**
 * Icons are named for meaning in `packages/schemas/src/values/icons.ts`; call sites
 * import the generated semantic module (`~/ui/icons/<name>.gen`) and type icon
 * slots with `~/ui/icon`. Only those modules may name the glyph library, so a
 * glyph or library swap stays one registry edit. A dedicated rule rather than
 * `no-restricted-imports`, whose options scoped overrides would replace.
 */
const ALLOWED =
  /(?:^|\/)apps\/web\/src\/(?:ui\/icon\.ts|ui\/icons\/[^/]+\.gen\.ts|ui\/domain\/option-glyphs\.gen\.ts|entity\/generated\/entity-icon-data\.gen\.ts)$/u;
const ICON_LIBRARY = /^@phosphor-icons\//u;

export const noDirectIconImportRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Import icons from the semantic registry modules, not the glyph library.",
    },
    messages: {
      direct:
        "Import `~/ui/icons/<name>.gen` (add the name to packages/schemas/src/values/icons.ts and run `pnpm generate`), or the `Icon` types from `~/ui/icon`.",
    },
  },
  create(context) {
    if (ALLOWED.test(context.filename.replaceAll("\\", "/"))) return {};
    const check = (
      node: Parameters<typeof context.report>[0]["node"],
      source: unknown,
    ) => {
      if (typeof source === "string" && ICON_LIBRARY.test(source))
        context.report({ node, messageId: "direct" });
    };
    return {
      ImportDeclaration(node) {
        check(node, node.source.value);
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(node, node.source.value);
      },
      ExportAllDeclaration(node) {
        check(node, node.source.value);
      },
      ImportExpression(node) {
        if (node.source.type === "Literal") check(node, node.source.value);
      },
    };
  },
});
