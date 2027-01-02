import { parseEntityId } from "@cubby/schemas/identifiers";
import type { SearchableEntity } from "@cubby/schemas/search";
import { and, inArray, type AnyColumn, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { notDeleted } from "~/server/db/helpers/predicates";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
} from "~/server/generic/search/repo/search-read-port";

type SearchReadQuery<Row> = {
  where(condition: SQL | undefined): PromiseLike<Row[]> & {
    limit(limit: number): PromiseLike<Row[]>;
  };
};

type SearchReadTable = PgTable & {
  id: AnyColumn;
  deletedAt?: AnyColumn;
};

/**
 * Shared live-row filter, optional ID scope, optional row limit, and
 * `SearchableEntityText` projection for entity search embedding loaders.
 */
export async function searchReadRows<
  E extends SearchableEntity & Parameters<typeof parseEntityId>[0],
  Row extends { id: string },
>({
  entity,
  table,
  query,
  options = {},
  toEmbeddingText,
}: {
  entity: E;
  table: SearchReadTable;
  query: SearchReadQuery<Row>;
  options?: EmbeddingLoadOptions;
  toEmbeddingText: (row: Row) => string;
}): Promise<SearchableEntityText[]> {
  const filtered = query.where(
    and(
      notDeleted(table),
      options.ids?.length
        ? inArray(
            table.id,
            options.ids.map((id) => parseEntityId(entity, id)),
          )
        : undefined,
    ),
  );
  const rows =
    options.limit === undefined
      ? await filtered
      : await filtered.limit(options.limit);
  return rows.map((row) => ({
    entityKind: entity,
    entityId: row.id,
    embeddingText: toEmbeddingText(row),
  }));
}
