/**
 * Keys of the Entity identity rows a reconciler resolves a saved reference
 * through (ADR 0029 section 5). A load that resolves an id or shortcode reads
 * the identity row by its row key or its shortcode by an index key, including
 * a miss; every insert, redirect or tombstone of an identity of a fenced kind
 * raises both under the household gate. A shortcode never changes once
 * reserved, so a miss becomes a hit only through an insert.
 */
import { sql } from "drizzle-orm";

import { entityIdentity } from "~/server/db/entity-identity-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";

import { defineReadIndex, type Key } from "./define";
import { indexKey, rowKey } from "./keys";
import type { KernelRegistry } from "./registry";

/** Matches `Entity_shortcode_unique`. */
export const entityShortcodes = defineReadIndex(entityIdentity, {
  name: "entity.shortcode",
  values: (row) => (row.shortcode ? [row.shortcode] : []),
  where: (values) =>
    sql`${entityIdentity.shortcode} = ANY(${textArrayParam(values)})`,
});

/** The keys an identity row's insert, redirect or tombstone raises. */
export const identityKeys = (
  registry: KernelRegistry,
  rows: readonly { id: string; kind: string; shortcode: string | null }[],
): Key[] =>
  rows.flatMap((row) =>
    registry.fencedIdentityKinds.has(row.kind)
      ? [
          rowKey("Entity", row.id),
          ...(row.shortcode
            ? [indexKey(entityShortcodes.name, row.shortcode)]
            : []),
        ]
      : [],
  );
