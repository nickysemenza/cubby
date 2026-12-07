import { defineRule, type ESTree } from "@oxlint/plugins";

const OPT_OUT = "includes-merged-record-key";

const SQL_KEYWORDS = new Set([
  "WHERE",
  "AS",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "ON",
  "GROUP",
  "ORDER",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "WINDOW",
  "RETURNING",
  "AND",
  "OR",
  "NOT",
  "EXISTS",
  "SELECT",
  "FROM",
  "INTO",
  "VALUES",
  "SET",
  "USING",
  "LATERAL",
  "WITH",
]);

const DRIZZLE_READ_METHODS = new Set([
  "from",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
]);

const RAW_RECORD_KEY_REF_RE =
  /\b(DELETE\s+FROM|FROM|JOIN)\s+"RecordKey"(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/gi;

function cleanAlias(raw: string | undefined): string | undefined {
  return raw && !SQL_KEYWORDS.has(raw.toUpperCase()) ? raw : undefined;
}

function hasOptOut(text: string, offset: number): boolean {
  const window = text.slice(Math.max(0, offset - 260), offset);
  return window.includes(OPT_OUT);
}

function enclosingChainNode(node: ESTree.CallExpression): ESTree.Node {
  let cur: ESTree.Node = node;
  while (cur.parent) {
    if (
      cur.parent.type === "MemberExpression" &&
      cur.parent.object === cur &&
      cur.parent.parent?.type === "CallExpression" &&
      cur.parent.parent.callee === cur.parent
    ) {
      cur = cur.parent.parent;
      continue;
    }
    break;
  }
  return cur;
}

function hasDrizzleMergedGuard(chainText: string): boolean {
  return (
    chainText.includes("activeRecordKeySql") ||
    chainText.includes("historicalBaselineRecordKeySql") ||
    chainText.includes("mergedRecordKeySql") ||
    chainText.includes("recordKey.mergedAt") ||
    chainText.includes('"mergedAt"')
  );
}

function hasRawSqlMergedGuard(sqlText: string, alias?: string): boolean {
  if (
    sqlText.includes("activeRecordKeySql") ||
    sqlText.includes("historicalBaselineRecordKeySql") ||
    sqlText.includes("mergedRecordKeySql")
  ) {
    return true;
  }
  if (alias) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\s*\\.\\s*"mergedAt"`, "u").test(sqlText);
  }
  return sqlText.includes('"mergedAt"');
}

/**
 * Every query reading `RecordKey` must explicitly filter out merged rows
 * (`activeRecordKeySql()` or `isNull(recordKey.mergedAt)` / `"mergedAt" IS NULL`),
 * or explicitly mark intentional historical/merge-redirect queries with
 * `// includes-merged-record-key -- <reason>`.
 */
export const requireLiveRecordKeyFilterRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require RecordKey queries to filter out merged rows via activeRecordKeySql() or mergedAt IS NULL.",
    },
    messages: {
      missingFilter:
        'RecordKey query does not filter merged rows. Add activeRecordKeySql() or isNull(recordKey.mergedAt) (from ~/server/db/helpers/record-key) or "mergedAt" IS NULL, or comment "// includes-merged-record-key -- <reason>" when merged rows are intentionally read.',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type !== "MemberExpression" ||
          node.callee.computed ||
          node.callee.property.type !== "Identifier" ||
          !DRIZZLE_READ_METHODS.has(node.callee.property.name)
        ) {
          return;
        }
        const tableArg = node.arguments[0];
        if (
          !tableArg ||
          tableArg.type !== "Identifier" ||
          tableArg.name !== "recordKey"
        ) {
          return;
        }
        const chain = enclosingChainNode(node);
        const chainText = context.sourceCode.getText(chain);
        if (hasDrizzleMergedGuard(chainText)) return;
        const start = chain.range?.[0] ?? node.range?.[0] ?? 0;
        if (hasOptOut(context.sourceCode.text, start)) return;
        if (hasOptOut(context.sourceCode.text, node.range?.[0] ?? 0)) return;
        context.report({ node, messageId: "missingFilter" });
      },
      TemplateLiteral(node) {
        const ownQuasis = node.quasis.map((q) => q.value.raw).join(" ");
        if (!ownQuasis.includes('"RecordKey"')) return;
        const rawText = context.sourceCode.getText(node);
        const start = node.range?.[0] ?? 0;
        if (hasOptOut(context.sourceCode.text, start)) return;

        RAW_RECORD_KEY_REF_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = RAW_RECORD_KEY_REF_RE.exec(ownQuasis))) {
          const keyword = match[1] ?? "";
          if (/^DELETE\s+FROM$/i.test(keyword)) continue;
          const alias = cleanAlias(match[2]);
          if (hasOptOut(ownQuasis, match.index)) continue;
          if (!hasRawSqlMergedGuard(rawText, alias)) {
            context.report({ node, messageId: "missingFilter" });
            return;
          }
        }
      },
    };
  },
});
