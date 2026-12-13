import { defineRule, type ESTree } from "vite-plus/lint/plugins";

const DATE_FNS = /^date-fns(?:\/fp)?$/u;
// Every date-fns display formatter; `formatDate` is `format` by another name.
const DATE_FNS_FORMATS = [
  "format",
  "formatDate",
  "formatDistance",
  "formatDistanceStrict",
  "formatDistanceToNow",
  "formatDistanceToNowStrict",
  "formatRelative",
];
const DATE_FNS_FORMAT_SUBPATH = new RegExp(
  `^date-fns/(?:fp/)?(?:${DATE_FNS_FORMATS.join("|")})(?:\\.js)?$`,
  "u",
);
const LOCALE_METHOD = /^toLocale(?:Date|Time)?String$/u;

function propertyName(node: ESTree.MemberExpression): string | null {
  const { computed, property } = node;
  if (!computed && property.type === "Identifier") return property.name;
  return property.type === "Literal" && typeof property.value === "string"
    ? property.value
    : null;
}

const isIntl = (node: ESTree.Expression): boolean =>
  (node.type === "Identifier" && node.name === "Intl") ||
  (node.type === "MemberExpression" &&
    propertyName(node) === "Intl" &&
    node.object.type === "Identifier" &&
    node.object.name === "globalThis");

// A deliberate exception (a parse, a wire format, a caller-supplied locale)
// says why in `oxlint-disable-next-line cubby/no-inline-display-format -- …`.
export const noInlineDisplayFormatRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Use shared date and number presentation helpers.",
    },
    messages: {
      date: "Use the named formatters in ~/lib/date-format or ~/lib/date-span for display dates.",
      locale:
        "Use the shared date or number formatters in ~/lib/date-format or ~/lib/number-format.",
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (node.importKind === "type" || typeof source !== "string") return;
        if (DATE_FNS_FORMAT_SUBPATH.test(source))
          return context.report({ node, messageId: "date" });
        if (!DATE_FNS.test(source)) return;
        for (const specifier of node.specifiers) {
          // A namespace import reaches every formatter, so none is allowed.
          if (specifier.type === "ImportNamespaceSpecifier")
            context.report({ node: specifier, messageId: "date" });
          if (specifier.type !== "ImportSpecifier") continue;
          const { imported, importKind } = specifier;
          const name =
            imported.type === "Identifier" ? imported.name : imported.value;
          if (importKind !== "type" && DATE_FNS_FORMATS.includes(name))
            context.report({ node: specifier, messageId: "date" });
        }
      },
      MemberExpression(node) {
        if (propertyName(node) === "DateTimeFormat" && isIntl(node.object))
          context.report({ node, messageId: "date" });
      },
      CallExpression(node) {
        const { callee } = node;
        if (
          callee.type === "MemberExpression" &&
          LOCALE_METHOD.test(propertyName(callee) ?? "")
        )
          context.report({ node, messageId: "locale" });
      },
    };
  },
});
