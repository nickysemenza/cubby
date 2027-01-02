import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRule, type ESTree } from "vite-plus/lint/plugins";

import { isSqlTag, sqlTokens } from "../shared/sql-text.ts";

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const schemaRoot = resolve(repoRoot, "packages/schemas/src");

function schemaFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return schemaFiles(path);
    return entry.isFile() && path.endsWith(".ts") ? [path] : [];
  });
}

function collectVocabulary(): Set<string> {
  const values = new Set<string>();
  const declaration =
    /export\s+const\s+\w+Values\s*=\s*\[([\s\S]*?)\]\s*(?:as\s+const)?/g;
  // Schema vocabulary is declared either as exported *Values tuples or as
  // direct string arrays passed to z.enum. Computed enum declarations are not
  // inferred here; they should use an exported *Values tuple.
  const inlineEnum = /z\.enum\s*\(\s*\[([\s\S]*?)\]/g;
  const strings = /["']([^"'\\]+)["']/g;
  function addStrings(body: string) {
    strings.lastIndex = 0;
    let item: RegExpExecArray | null;
    while ((item = strings.exec(body))) if (item[1]) values.add(item[1]);
  }
  for (const path of schemaFiles(schemaRoot)) {
    const source = readFileSync(path, "utf8");
    declaration.lastIndex = 0;
    inlineEnum.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = declaration.exec(source))) addStrings(match[1] ?? "");
    while ((match = inlineEnum.exec(source))) addStrings(match[1] ?? "");
  }
  return values;
}

const vocabulary = collectVocabulary();

const jsonObjectFunction = /^jsonb?_build_object$/i;

/**
 * The string literals of one SQL template that are values. A JSON path step
 * (`->>'name'`) and a `json_build_object` key name a field, not a vocabulary
 * member.
 */
function sqlValueLiterals(quasis: readonly ESTree.TemplateElement[]): string[] {
  const values: string[] = [];
  const calls: { jsonObject: boolean; argument: number }[] = [];
  let previous = "";
  for (const { token, literal } of sqlTokens(quasis)) {
    const call = calls.at(-1);
    if (token === "(")
      calls.push({
        jsonObject: jsonObjectFunction.test(previous),
        argument: 0,
      });
    // An `ARRAY[...]` argument's commas are not the object's key/value commas.
    else if (token === "[") calls.push({ jsonObject: false, argument: 0 });
    else if (token === ")" || token === "]") calls.pop();
    else if (token === "," && call) call.argument++;
    else if (
      literal !== undefined &&
      !/^(?:->|#>)/.test(previous) &&
      !(
        call?.jsonObject &&
        call.argument % 2 === 0 &&
        (previous === "(" || previous === ",")
      )
    )
      values.push(literal.replaceAll("''", "'").replaceAll("\\'", "'"));
    previous = token;
  }
  return values;
}

export const noRawEnumLiteralInSqlRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow schema vocabulary literals in Drizzle SQL templates.",
    },
    messages: {
      rawEnumLiteral:
        "Use the shared schema vocabulary value for '{{value}}' instead of a raw enum literal in SQL.",
    },
  },
  create(context) {
    return {
      TaggedTemplateExpression(node) {
        if (!isSqlTag(node.tag)) return;
        for (const value of sqlValueLiterals(node.quasi.quasis)) {
          if (vocabulary.has(value))
            context.report({
              node,
              messageId: "rawEnumLiteral",
              data: { value },
            });
        }
      },
    };
  },
});
