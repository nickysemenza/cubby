import {
  defineRule,
  type ESTree,
  type Scope,
  type SourceCode,
} from "vite-plus/lint/plugins";

const DATE_FNS = /^date-fns(?:\/fp)?$/u;
// Every date-fns display formatter. `formatDate` is `format` under another
// name, so the `format` exceptions below admit it too.
const DATE_FNS_FORMATS = new Set([
  "format",
  "formatDate",
  "formatDistance",
  "formatDistanceStrict",
  "formatDistanceToNow",
  "formatDistanceToNowStrict",
  "formatRelative",
]);
const DATE_FNS_FORMAT_ALIASES = new Set(["format", "formatDate"]);
const DATE_FNS_FORMAT_SUBPATH = new RegExp(
  `^date-fns/(?:fp/)?(?:${[...DATE_FNS_FORMATS].join("|")})(?:\\.js)?$`,
  "u",
);
const LOCALE_METHODS = new Set([
  "toLocaleString",
  "toLocaleDateString",
  "toLocaleTimeString",
]);

// Each exception allows only its listed formatting operation.
const DATE_FNS_FORMAT_EXCEPTIONS = new Set([
  // Event calendar adapters support caller-supplied locales and patterns.
  "features/calendar/event-calendar/event-calendar-i18n.tsx",
  "features/calendar/event-calendar/event-calendar-month-view.tsx",
  // Machine-readable export names and query bounds.
  "features/expense/expense-analyze-csv.ts",
  "server/domains/expense/repo/analyze.ts",
  "server/generic/entity-detail/repo/detail-data.ts",
  // Import weekday verification and wire output.
  "server/domains/purchase-import/service/mail-financial-event.ts",
]);
const INTL_DATE_TIME_EXCEPTIONS = new Set([
  // Runtime zone discovery and validation.
  "features/calendar/event-calendar/event-calendar-context.tsx",
  "server/domains/calendar/service/caldav-ics.ts",
  // Lexical shipment ordering.
  "server/domains/shipment/repo/timeline.ts",
  // Scheduling, quiet hours and metrics hour extraction.
  "server/domains/work/repo/scheduled-jobs.ts",
  "server/machinery/cron-gate/durable-object-impl.ts",
  "server/observability/execution-metrics.ts",
]);

function propertyName(node: ESTree.MemberExpression): string | null {
  const { computed, property } = node;
  if (!computed && property.type === "Identifier") return property.name;
  return property.type === "Literal" && typeof property.value === "string"
    ? property.value
    : null;
}

function isDateFnsNamespace(
  sourceCode: SourceCode,
  receiver: ESTree.Expression,
): boolean {
  if (receiver.type !== "Identifier") return false;
  let scope: Scope | null = sourceCode.getScope(receiver);
  while (scope !== null) {
    const variable = scope.set.get(receiver.name);
    if (variable) {
      return variable.defs.some(
        (definition) =>
          definition.type === "ImportBinding" &&
          definition.node.type === "ImportNamespaceSpecifier" &&
          definition.parent?.type === "ImportDeclaration" &&
          typeof definition.parent.source.value === "string" &&
          DATE_FNS.test(definition.parent.source.value),
      );
    }
    scope = scope.upper;
  }
  return false;
}

function isIntl(receiver: ESTree.Expression): boolean {
  return (
    (receiver.type === "Identifier" && receiver.name === "Intl") ||
    (receiver.type === "MemberExpression" &&
      propertyName(receiver) === "Intl" &&
      receiver.object.type === "Identifier" &&
      receiver.object.name === "globalThis")
  );
}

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
    const appPath = context.filename
      .replaceAll("\\", "/")
      .split(/(?:^|\/)apps\/web\/src\//u)
      .at(-1)!;
    const allowDateFnsFormat = DATE_FNS_FORMAT_EXCEPTIONS.has(appPath);
    const allowIntlDateTime = INTL_DATE_TIME_EXCEPTIONS.has(appPath);
    const forbiddenDateFnsFormat = (name: string) =>
      DATE_FNS_FORMATS.has(name) &&
      !(allowDateFnsFormat && DATE_FNS_FORMAT_ALIASES.has(name));

    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (node.importKind === "type" || typeof source !== "string") return;
        if (DATE_FNS_FORMAT_SUBPATH.test(source)) {
          if (
            forbiddenDateFnsFormat(
              source.split("/").at(-1)!.replace(/\.js$/u, ""),
            )
          ) {
            context.report({ node, messageId: "date" });
          }
        } else if (DATE_FNS.test(source)) {
          for (const specifier of node.specifiers) {
            if (
              specifier.type !== "ImportSpecifier" ||
              specifier.importKind === "type"
            )
              continue;
            const { imported } = specifier;
            if (
              forbiddenDateFnsFormat(
                imported.type === "Identifier" ? imported.name : imported.value,
              )
            )
              context.report({ node: specifier, messageId: "date" });
          }
        }
      },
      MemberExpression(node) {
        if (
          !allowIntlDateTime &&
          propertyName(node) === "DateTimeFormat" &&
          isIntl(node.object)
        )
          context.report({ node, messageId: "date" });
      },
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== "MemberExpression") return;
        const method = propertyName(callee);
        if (method === null) return;
        if (LOCALE_METHODS.has(method))
          context.report({ node, messageId: "locale" });
        else if (
          forbiddenDateFnsFormat(method) &&
          isDateFnsNamespace(context.sourceCode, callee.object)
        )
          context.report({ node, messageId: "date" });
      },
    };
  },
});
