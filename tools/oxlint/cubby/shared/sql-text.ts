import type { ESTree } from "vite-plus/lint/plugins";

/** `sql` or `sql<T>` as a template tag. */
export function isSqlTag(tag: ESTree.Expression): boolean {
  if (tag.type === "TSInstantiationExpression") tag = tag.expression;
  return tag.type === "Identifier" && tag.name === "sql";
}

const SQL_TOKEN =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'((?:\\.|''|[^'\\])*)'|"(?:""|[^"])*"|->>?|#>>?|[A-Za-z_]\w*|\S/gu;

/**
 * One SQL template's tokens with comments dropped. Quasis join around a `$`
 * placeholder so a call keeps its argument positions across interpolations;
 * `literal` holds a string literal's contents.
 */
export function sqlTokens(
  quasis: readonly ESTree.TemplateElement[],
): { token: string; literal?: string }[] {
  const text = quasis.map((quasi) => quasi.value.raw).join(" $ ");
  return [...text.matchAll(SQL_TOKEN)].flatMap(([token, literal]) =>
    token.startsWith("--") || token.startsWith("/*")
      ? []
      : [{ token, literal }],
  );
}
