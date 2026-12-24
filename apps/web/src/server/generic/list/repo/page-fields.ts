import type { Entity } from "@cubby/schemas/entity";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import { z } from "zod";

import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import {
  createPageReferenceShortcodeBridge,
  loadCurrentAssignmentFacts,
  withPageReferenceShortcodes,
} from "~/server/generic/derived/repo/assignment-read";
import {
  loadStoredDerived,
  type PageStoredMeta,
} from "~/server/generic/derived/repo/read";
import type {
  CurrentReadFacts,
  StoredDerivedRead,
  PageFieldReadContexts,
} from "~/server/generic/derived/repo/read-context";
import {
  compileReadDemand,
  type ReadDemand,
} from "~/server/generic/list/repo/read-demand";

const identitySchema = z.object({ id: z.string(), shortcode: z.string() });
const rowValues = z.record(z.string(), z.unknown());

function parsePageIdentity(row: unknown) {
  if (
    row !== null &&
    typeof row === "object" &&
    !Array.isArray(row) &&
    "id" in row &&
    typeof row.id === "string" &&
    "shortcode" in row &&
    typeof row.shortcode === "string"
  ) {
    return {
      internalId: row.id,
      id: row.shortcode,
      // SAFETY: narrowed to a non-null non-array object; `withPageFields` never mutates `raw`.
      raw: row as Record<string, unknown>,
    };
  }
  const identity = identitySchema.parse(row);
  return {
    internalId: identity.id,
    id: identity.shortcode,
    raw: rowValues.parse(row),
  };
}

/** Start stored metadata alongside page hydration, while storage identities are still available. */
export async function withPageFields<Row>(
  db: RepositoryQueryInput,
  entity: Entity,
  rows: readonly unknown[],
  hydrate: () => Promise<Row[]> | Row[],
  {
    stored: started,
    projection,
    demand: suppliedDemand,
    physicalColumns,
  }: {
    /** The page's stored meta, when the caller started it with the page ids. */
    stored?: Promise<PageStoredMeta>;
    projection?: readonly string[];
    demand?: ReadDemand;
    /** Unmodified table columns selected by the caller, before hydration. */
    physicalColumns?: "all" | ReadonlySet<string>;
  } = {},
): Promise<{ data: Row[]; fieldReads: PageFieldReadContexts }> {
  const identities = rows.map(parsePageIdentity);
  const rawRows = new Map(
    identities.map((identity) => [identity.internalId, identity.raw]),
  );
  const ids = [...rawRows.keys()];
  const demand = suppliedDemand ?? compileReadDemand(entity, projection);
  const shortcodeEntity = z.enum(shortcodeEntities).safeParse(entity);
  const needsStored = (demand.facts?.stored.length ?? 0) > 0;
  const needsAssignments =
    demand.facts !== null &&
    demand.facts.assignments.length > 0 &&
    shortcodeEntity.success;
  const shortcodeBridge = needsAssignments
    ? createPageReferenceShortcodeBridge()
    : undefined;
  // Invoke `hydrate()` synchronously up to its first await inside the bridge
  // scope so `list-projection.ts` claims its reference lookup UUIDs before
  // `loadCurrentAssignmentFacts` checks whether an `"Entity"` query is needed.
  const hydratePromise = (async () =>
    shortcodeBridge
      ? await withPageReferenceShortcodes(shortcodeBridge, hydrate)
      : await hydrate())();
  const [data, storedRows, assignments] = await Promise.all([
    hydratePromise,
    demand.facts
      ? (started ??
        (needsStored
          ? loadStoredDerived(db, entity, ids, demand.facts.stored)
          : Promise.resolve(
              new Map<string, ReadonlyMap<string, StoredDerivedRead>>(),
            )))
      : Promise.resolve(
          new Map<string, ReadonlyMap<string, StoredDerivedRead>>(),
        ),
    needsAssignments
      ? loadCurrentAssignmentFacts(
          db,
          shortcodeEntity.data,
          rawRows,
          physicalColumns,
          demand.facts.assignments,
          shortcodeBridge,
        )
      : Promise.resolve(new Map<string, CurrentReadFacts>()),
  ]);
  for (const id of ids)
    for (const key of demand.facts?.stored ?? [])
      if (!storedRows.get(id)?.has(key))
        throw new Error(`Stored field was not loaded: ${entity}.${key}`);
  let stored = storedRows;
  const recordPublications = needsStored
    ? entityStoredDerivedDeclarations().filter(
        (declaration) =>
          declaration.entity === entity &&
          declaration.recordSource !== null &&
          demand.facts?.stored.includes(declaration.key),
      )
    : [];
  if (recordPublications.length > 0) {
    const publications = new Map(storedRows);
    for (const identity of identities) {
      const values = new Map(storedRows.get(identity.internalId));
      for (const declaration of recordPublications) {
        const source = declaration.recordSource;
        if (
          !source ||
          !Object.hasOwn(identity.raw, source.value) ||
          !Object.hasOwn(identity.raw, source.computedAt)
        )
          continue;
        const stamp = identity.raw[source.computedAt];
        const computedAt =
          stamp == null ? null : z.coerce.date().parse(stamp).toISOString();
        const value = identity.raw[source.value];
        const work = values.get(declaration.key);
        // The payload and its timestamp come from the same base SELECT. Hydrated
        // projections still need the existing version witness before using them.
        values.set(declaration.key, {
          value,
          computedAt,
          resultExists: computedAt !== null,
          decision: {
            outcome:
              value == null
                ? { kind: "empty", reason: "unset" }
                : { kind: "value", value },
            provenance: { kind: "computed" },
          },
          stale:
            (work?.stale ?? false) ||
            (source.freshAt !== undefined &&
              identity.raw[source.freshAt] == null),
        });
      }
      publications.set(identity.internalId, values);
    }
    stored = publications;
  }
  return {
    data,
    fieldReads: new Map(
      identities.map((identity) => [
        identity.id,
        {
          covered: demand.envelope,
          raw: { ...identity.raw, ...assignments.get(identity.internalId) },
          stored: stored.get(identity.internalId) ?? new Map(),
        },
      ]),
    ),
  };
}
