import type { z } from "zod";

type ParseContext = {
  entityKind: string;
  identifier?: string | Record<string, string>;
};

function formatIdentifier(
  identifier: string | Record<string, string> | undefined,
): string {
  if (!identifier) return "";
  if (typeof identifier === "string") return identifier;

  return Object.entries(identifier)
    .map(([k, v]) => `${k}="${v}"`)
    .join(", ");
}

function formatIssues(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((i) => {
      const path = i.path.length > 0 ? `${i.path.join(".")}: ` : "";
      return `${path}${i.message}`;
    })
    .join("; ");
}

export function parseWithContext<TSchema extends z.ZodType>(
  schema: TSchema,
  data: Parameters<TSchema["safeParse"]>[0],
  context: ParseContext,
): z.output<TSchema> {
  const result = schema.safeParse(data);

  if (!result.success) {
    const identifierStr = formatIdentifier(context.identifier);
    const prefix = identifierStr
      ? `[${context.entityKind} ${identifierStr}]`
      : `[${context.entityKind}]`;
    const issues = formatIssues(result.error.issues);

    throw new Error(`${prefix} Validation failed: ${issues}`);
  }

  return result.data;
}
