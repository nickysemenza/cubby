import { globSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineRule, type ESTree } from "vite-plus/lint/plugins";

import { softDeleteTableCatalog } from "../shared/schema-storage.ts";

/**
 * Soft-deleted rows stay out of reads. The catalog of soft-deletable tables is
 * parsed once, at plugin load, from `schema.ts`, its column/table fragments and
 * every generated table-definition file, so it never trusts a snapshot's
 * `lowerFirst(sqlName)` convention (the `oauth_*` auth tables break it).
 */

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const { sqlNames, varToSqlName } = softDeleteTableCatalog(
  readFileSync(resolve(repoRoot, "apps/web/src/server/db/schema.ts"), "utf8"),
  [
    "packages/schemas/src/entity-attachment.ts",
    "apps/web/src/server/db/schema-primitives.ts",
    ...globSync("apps/web/src/server/db/*tables.ts", { cwd: repoRoot }),
    ...globSync("apps/web/src/server/generated/*table*.gen.ts", {
      cwd: repoRoot,
    }),
  ].map((file) => readFileSync(resolve(repoRoot, file), "utf8")),
);

const OPT_OUT = "includes-deleted";
const drizzleTable = new RegExp(
  `\\.(?:from|\\w*[Jj]oin)\\(\\s*(${[...varToSqlName.keys()].join("|")})\\b`,
);
const existsPattern = /\b(NOT\s+)?EXISTS\s*\(/g;
const tableReference =
  /\b(?:FROM|JOIN)\s+(?:"(\w+)"|\$\{(\w+)\})(?:\s+(?:AS\s+)?(\w+))?/g;
/** Keywords that can follow `FROM "Table"` with no alias in between. */
const KEYWORDS = new Set(
  "WHERE AS JOIN INNER LEFT RIGHT FULL CROSS ON GROUP ORDER HAVING LIMIT OFFSET UNION INTERSECT EXCEPT WINDOW RETURNING AND OR NOT EXISTS SELECT FROM INTO VALUES SET USING NATURAL LATERAL WITH".split(
    " ",
  ),
);
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function skipQuotedSqlLiteral(text: string, openIndex: number): number {
  const quote = text[openIndex];
  for (let index = openIndex + 1; index < text.length; index++) {
    if (text[index] !== quote) continue;
    if (text[index + 1] === quote) {
      index++;
      continue;
    }
    return index;
  }
  return -1;
}

function skipNestedBlockComment(text: string, openIndex: number): number {
  let depth = 1;
  for (let index = openIndex + 2; index < text.length && depth > 0; index++) {
    const pair = text.slice(index, index + 2);
    if (pair === "/*") {
      depth++;
      index++;
    } else if (pair === "*/") {
      depth--;
      if (depth === 0) return index + 1;
      index++;
    }
  }
  return -1;
}

/** The text inside the parenthesis at `open`, skipping quoted strings and SQL comments. */
function balanced(text: string, open: number): string | undefined {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    if (char === "'" || char === '"') {
      index = skipQuotedSqlLiteral(text, index);
      if (index < 0) return;
      continue;
    }
    if (char === "-" && text[index + 1] === "-") {
      index = text.indexOf("\n", index + 2);
      if (index < 0) return;
      continue;
    }
    if (char === "/" && text[index + 1] === "*") {
      index = skipNestedBlockComment(text, index);
      if (index < 0) return;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return text.slice(open + 1, index);
  }
}

/** Unguarded soft-deletable relations in one raw EXISTS body. */
function unguardedTables(body: string) {
  const found = new Map<string, { table: string; alias?: string }>();
  for (const [, quoted, interpolated, rawAlias] of body.matchAll(
    tableReference,
  )) {
    const table = quoted
      ? sqlNames.has(quoted) && quoted
      : interpolated !== undefined && varToSqlName.get(interpolated);
    if (!table) continue;
    const alias =
      rawAlias && !KEYWORDS.has(rawAlias.toUpperCase()) ? rawAlias : undefined;
    const name = alias ?? table;
    const column = alias
      ? `\\b${escape(alias)}\\s*\\.\\s*"deletedAt"\\s+IS\\s+NULL`
      : `"${escape(table)}"\\s*\\.\\s*"deletedAt"\\s+IS\\s+NULL`;
    // Only this relation's own alias guards it; these helpers quote aliases.
    const helper = `\\b(?:notDeleted|liveAliasSql|liveAliasSqlText)\\(\\s*["']${escape(name)}["']\\s*\\)`;
    if (!new RegExp(`${column}|${helper}`).test(body))
      found.set(`${table}:${name}`, { table, alias });
  }
  return found.values();
}

/** Require soft-delete filters on EXISTS subqueries over soft-deletable tables. */
export const requireSoftDeleteFilterRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require a soft-delete filter (notDeleted/deletedAt, or an audited includes-deleted comment) on EXISTS subqueries over soft-deletable tables.",
    },
    messages: {
      missingSoftDeleteFilter:
        '{{detail}}. Add notDeleted(<table>) inside the subquery\'s where() (Drizzle form) or an alias."deletedAt" IS NULL predicate (raw sql form), or mark the subquery with an "includes-deleted: <reason>" comment if it genuinely must see deleted rows.',
    },
  },
  createOnce(context) {
    let templateDepth = 0;
    const optedOut = (index: number) =>
      context.sourceCode.text
        .slice(Math.max(0, index - 200), index)
        .includes(OPT_OUT);
    const report = (index: number, detail: string) =>
      context.report({
        loc: context.sourceCode.getLocFromIndex(index),
        messageId: "missingSoftDeleteFilter",
        data: { detail },
      });
    return {
      Program() {
        templateDepth = 0;
      },
      CallExpression(node) {
        const callee =
          node.callee.type === "MemberExpression" && !node.callee.computed
            ? node.callee.property
            : node.callee;
        if (
          callee.type !== "Identifier" ||
          (callee.name !== "exists" && callee.name !== "notExists") ||
          node.arguments.length === 0
        )
          return;
        const query = node.arguments[0];
        if (!query) return;
        const body = context.sourceCode.text.slice(query.start, query.end);
        const table = drizzleTable.exec(body)?.[1];
        // `liveLinks(kind)` is the EntityLink live-row filter (kind + deletedAt).
        if (
          !table ||
          /notDeleted|deletedAt|liveLinks\(/.test(body) ||
          optedOut(node.start)
        )
          return;
        report(
          node.start,
          `${callee.name}(… .from(${table}) …) has no soft-delete filter`,
        );
      },
      // Any template may become SQL (`sql.raw`, concatenated text), so each
      // outermost template is scanned with its interpolations.
      TemplateLiteral(node) {
        if (templateDepth++ > 0) return;
        const literal = context.sourceCode.getText(node);
        const matches = [...literal.matchAll(existsPattern)];
        for (const [index, match] of matches.entries()) {
          const start = node.start + match.index;
          if (optedOut(start)) continue;
          const body =
            balanced(literal, match.index + match[0].length - 1) ??
            literal.slice(match.index, matches[index + 1]?.index);
          for (const { table, alias } of unguardedTables(body))
            report(
              start,
              `raw sql ${match[1] ? "NOT EXISTS" : "EXISTS"}(… FROM/JOIN "${table}" ${alias ?? "(unaliased)"} …) is missing ${alias ?? `"${table}"`}."deletedAt" IS NULL`,
            );
        }
      },
      "TemplateLiteral:exit"() {
        templateDepth--;
      },
    };
  },
});

const rawPredicate = /"deletedAt"\s+IS\s+NULL/i;

/** related() and notDeleted() own liveness; SQL text never spells it. */
export const noRawDeletedAtPredicateRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        'Disallow hand-written `"deletedAt" IS NULL` predicates; related() and notDeleted() own liveness.',
    },
    messages: {
      boundTextPredicate:
        "liveAliasSqlText returns SQL text, which a tagged SQL template binds as a value. Interpolate liveAliasSql or notDeleted instead.",
      rawPredicate:
        'Read live rows through related() (server/db/helpers/related.ts) or notDeleted() instead of spelling `"deletedAt" IS NULL`.',
    },
  },
  createOnce(context) {
    const check = (node: ESTree.Node, text: string) => {
      if (rawPredicate.test(text))
        context.report({ node, messageId: "rawPredicate" });
    };
    return {
      TemplateElement(node) {
        check(node, node.value.raw);
      },
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TaggedTemplateExpression(node) {
        const tag =
          node.tag.type === "MemberExpression" && !node.tag.computed
            ? node.tag.property
            : node.tag;
        if (tag.type !== "Identifier" || tag.name !== "sql") return;
        for (const expression of node.quasi.expressions)
          if (
            expression.type === "CallExpression" &&
            expression.callee.type === "Identifier" &&
            expression.callee.name === "liveAliasSqlText"
          )
            context.report({
              node: expression,
              messageId: "boundTextPredicate",
            });
      },
    };
  },
});
