import type { KernelGap } from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";

import type { Reconciler } from "./define";
import { isDriftGap } from "./held-gap";
import { acceptedContentKey } from "./reads";

// Wide batches exceeded the statement time limit at 110,720 dependency rows.
// Around 16,000 keys per statement lowered synthetic writes to about 0.5 s.
// Keep an individual scope intact so removals compare its complete roster.
export function* scopeDependencyPages<T extends { keys: readonly string[] }>(
  rows: readonly T[],
): Iterable<T[]> {
  const maxDependenciesPerStatement = 16_000;
  let start = 0;
  while (start < rows.length) {
    let end = start + 1;
    let dependencies = rows[start]!.keys.length;
    while (
      end < rows.length &&
      dependencies + rows[end]!.keys.length <= maxDependenciesPerStatement
    ) {
      dependencies += rows[end]!.keys.length;
      end++;
    }
    yield rows.slice(start, end);
    start = end;
  }
}

/** Replace edges from the fenced roster. Both changes use the same stored set. */
export function scopeDependencyChanges(roster: "wanted" | "field_stamps") {
  const scopes = sql.identifier(roster);
  return sql`dependencies AS MATERIALIZED (
          SELECT wanted.kind, wanted.key, dependency.value AS dependency
          FROM ${scopes} wanted CROSS JOIN LATERAL jsonb_array_elements_text(wanted.keys) dependency(value)
        ), current_dependencies AS MATERIALIZED (
          SELECT w.kind, w.key, d.key AS dependency
          FROM ${scopes} w JOIN "ScopeDep" d
            ON d."scopeKind" = w.kind AND d."scopeKey" = w.key
        ), obsolete_dependencies AS (
          SELECT kind, key, dependency FROM current_dependencies
          EXCEPT SELECT kind, key, dependency FROM dependencies
        ), removed_dependencies AS (
          DELETE FROM "ScopeDep" d USING obsolete_dependencies k
          WHERE d."scopeKind" = k.kind AND d."scopeKey" = k.key AND d.key = k.dependency
          RETURNING 1
        ), added_dependencies AS (
          INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
          SELECT kind, key, dependency FROM dependencies
          EXCEPT SELECT kind, key, dependency FROM current_dependencies
          ON CONFLICT DO NOTHING RETURNING 1
        )`;
}

/**
 * The edges a publication files in `ScopeDep`. A scope that publishes accepted
 * output with no open gap keeps its own-input and `table:` edges and drops its
 * shared-lookup and route-until-accepted index edges: those lookups only route
 * new work or resolve a gap, and accepted history ignores their changes.
 * `table:` edges always stay, since a predicate read can legitimately reopen
 * an accepted scope. Any other scope keeps every edge.
 */
export function publishedScopeDependencyKeys(
  reads: Reconciler["reads"],
  keys: readonly string[],
  publication: { accepted: boolean; gaps: readonly Pick<KernelGap, "input">[] },
): string[] {
  if (!publication.accepted || !publication.gaps.every(isDriftGap))
    return [...keys];
  const prefixes = reads.flatMap((source) =>
    source.type === "table"
      ? (source.indexes ?? []).flatMap((index) =>
          index.sharedLookup || index.routesUntilAccepted
            ? [
                `index:${index.name}:`,
                acceptedContentKey(`index:${index.name}:`),
              ]
            : [],
        )
      : [],
  );
  if (!prefixes.length) return [...keys];
  return keys.filter(
    (key) => !prefixes.some((prefix) => key.startsWith(prefix)),
  );
}
