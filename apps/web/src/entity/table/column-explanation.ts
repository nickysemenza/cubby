import type { EntityRef } from "@cubby/schemas/entity";
import type { EntityFieldModel } from "@cubby/schemas/entity-fields";
import type { ParsedShortcode } from "@cubby/schemas/values/shortcode";
import type { QueryClient } from "@tanstack/react-query";

import { entityMetadata, peekEntityMetadata } from "~/entity/metadata";
import type {
  ColumnExplanation,
  RowColumnExplanation,
} from "~/ui/data-ink/table/table-meta";

/** Declare the same explanation before sizing that the row fallback renders. */
export function declaredColumnExplanation(
  queryClient: QueryClient,
  entity: EntityRef["entityKind"],
  columnId: string,
): ColumnExplanation | undefined {
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) =>
      candidate.key === columnId || candidate.key === `${columnId}Id`,
  );
  return field?.explanation
    ? { entity, field: field.key, label: field.label }
    : undefined;
}

/**
 * One column's explanation for any row. Metadata lookups run once per
 * column and entity, not once per cell; a kind whose metadata is not yet
 * admitted is retried on the next row.
 */
export function columnExplanationResolver(
  queryClient: QueryClient,
  explanation: ColumnExplanation | RowColumnExplanation<never> | undefined,
  columnId: string,
  surface: "list" | "summary" = "list",
): (
  row: unknown,
  parsed: ParsedShortcode | null,
) => ColumnExplanation | undefined {
  const paths = new Map<string, string | undefined>();
  const withPath = (resolved: ColumnExplanation): ColumnExplanation => {
    const key = `${resolved.entity}\u0000${resolved.field}`;
    let path = paths.get(key);
    if (path === undefined && !paths.has(key)) {
      const metadata = peekEntityMetadata(queryClient, resolved.entity);
      // Unadmitted metadata: explain without a path, and retry next row.
      if (!metadata) return resolved;
      const field: EntityFieldModel["fields"][number] | undefined =
        metadata.fields.fields.find(
          (candidate) => candidate.key === resolved.field,
        );
      path =
        field?.explanation?.projections?.[surface] ??
        field?.explanation?.readPath;
      paths.set(key, path);
    }
    return path ? { ...resolved, path } : resolved;
  };
  if (explanation && "resolve" in explanation)
    return (row) => {
      // SAFETY: the column's resolver was declared for this table's rows.
      const resolved = explanation.resolve(row as never);
      return resolved ? withPath(resolved) : undefined;
    };
  if (explanation) {
    let resolved: { value: ColumnExplanation } | undefined;
    return () => (resolved ??= { value: withPath(explanation) }).value;
  }
  const declared = new Map<string, ColumnExplanation | undefined>();
  return (_row, parsed) => {
    if (!parsed) return undefined;
    if (declared.has(parsed.type)) return declared.get(parsed.type);
    // A mixed-kind roster can hold a kind no loader admitted: no explanation
    // yet, and nothing cached, so a later row retries once it is.
    if (!peekEntityMetadata(queryClient, parsed.type)) return undefined;
    const found = declaredColumnExplanation(queryClient, parsed.type, columnId);
    const value = found ? withPath(found) : undefined;
    declared.set(parsed.type, value);
    return value;
  };
}
