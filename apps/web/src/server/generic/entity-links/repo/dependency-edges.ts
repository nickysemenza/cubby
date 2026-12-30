/**
 * "Blocked by" dependency links (`taskDependency`, `projectDependency` in
 * `EntityLink`): the full-replacement write both task/crud.ts and
 * project/crud.ts use, and its batched read twin. `from` is the blocked
 * entity, `to` the blocker. Removal soft-deletes the link.
 */

import { entityRefKey } from "@cubby/schemas/entity";
import { ENTITY_LINK_KINDS } from "@cubby/schemas/entity-link-catalog";
import {
  localRelationshipByKey,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
  type EntityId,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { and, inArray } from "drizzle-orm";
import type { AnyPgColumn, AnyPgTable } from "drizzle-orm/pg-core";
import { uniq } from "es-toolkit";

import type { DrizzleTransaction as OpenTransaction } from "~/server/db";
import { type Database } from "~/server/db/database";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import { entityLink } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";
import {
  assertLinkSetAcyclic,
  liveLinks,
  parseLinkEdgeKey,
  replaceLinkSet,
} from "~/server/generic/entity-links/repo/entity-links";
import {
  type EntityRef,
  lookupShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

export type DependencyEntity = Extract<ShortcodeEntity, "project" | "task">;

function dependencyKind(entity: DependencyEntity) {
  const relation = localRelationshipByKey(entity, "blocked-by");
  const [fromStep, toStep] = relation.provenance.steps;
  const from = fromStep && parseLinkEdgeKey(fromStep.edge);
  const to = toStep && parseLinkEdgeKey(toStep.edge);
  if (
    relation.target !== entity ||
    relation.provenance.steps.length !== 2 ||
    fromStep?.direction !== "incoming" ||
    toStep?.direction !== "outgoing" ||
    !from ||
    !to ||
    from.end !== "from" ||
    to.end !== "to" ||
    from.kind !== to.kind ||
    ENTITY_LINK_KINDS[from.kind].from !== entity ||
    ENTITY_LINK_KINDS[from.kind].to !== entity ||
    !ENTITY_LINK_KINDS[from.kind].acyclic
  )
    throw new Error(`Invalid blocked-by dependency relationship for ${entity}`);
  return from.kind;
}

/**
 * Replace the full `blockedByIds` set for one entity, inside the caller's
 * transaction:
 *
 *   1. Dedupe `newIds`.
 *   2. Reject a self-reference (`id` blocked by itself) — SELF_DEPENDENCY.
 *   3. Verify every id is a live row in `opts.entityTable` — throws
 *      `ENTITY_NOT_FOUND_REASON[opts.entity]` listing the missing ids if not.
 *   4. Serialize writers of the family and reject any cycle in the whole
 *      resulting graph — DEPENDENCY_CYCLE.
 *   5. Soft-delete links no longer named, insert the new ones.
 */
export async function replaceDependencyEdges<E extends DependencyEntity>(
  tx: DrizzleTransaction,
  opts: {
    /** Table the incoming ids must exist (live) in. */
    entityTable: AnyPgTable & {
      id: AnyPgColumn;
      deletedAt: AnyPgColumn;
    };
    /**
     * Drives the declared link kind and the error label and reason when an
     * incoming id doesn't exist.
     */
    entity: E;
  },
  id: EntityId<E>,
  newIds: EntityId<E>[],
): Promise<void> {
  const deduped = uniq(newIds);
  const label = ENTITY_LABEL[opts.entity];
  const lowerLabel = label.toLowerCase();
  // Every current `ENTITY_LABEL` value starts with either a consonant sound
  // or a true vowel sound (no silent-h / "u"-as-"you" cases), so a plain
  // first-letter check picks the right article for all of them.
  const article = /^[aeiou]/iu.test(lowerLabel) ? "An" : "A";

  if (deduped.includes(id)) {
    throw createAppError(
      "SELF_DEPENDENCY",
      `${article} ${lowerLabel} cannot be blocked by itself.`,
    );
  }

  if (deduped.length > 0) {
    const live = await tx
      .select({ id: opts.entityTable.id })
      .from(opts.entityTable)
      .where(
        and(
          inArray(opts.entityTable.id, deduped),
          notDeleted(opts.entityTable),
        ),
      );
    const liveIds = new Set(
      live.map((row) => parseEntityId(opts.entity, row.id)),
    );
    const missing = deduped.filter((depId) => !liveIds.has(depId));
    if (missing.length > 0) {
      throw createAppError(
        ENTITY_NOT_FOUND_REASON[opts.entity],
        `${label}(s) not found: ${missing.join(", ")}`,
      );
    }
  }

  const kind = dependencyKind(opts.entity);
  // The per-kind advisory lock inside serializes every writer of the family:
  // row locks cannot, because two new opposite links both start absent.
  if (!(await assertLinkSetAcyclic(tx, kind, id, deduped))) {
    throw createAppError(
      "DEPENDENCY_CYCLE",
      `${label} dependencies must remain acyclic.`,
    );
  }
  await replaceLinkSet(tx, kind, id, deduped);
}

/**
 * Read-side twin of {@link replaceDependencyEdges}: batched blocked-by /
 * blocking id lookups for a set of entities, one query per direction (never
 * one query per entity). Live links only.
 */
export async function dependencyIdsFor<E extends DependencyEntity>(
  db: Database,
  entity: E,
  ids: EntityId<E>[],
): Promise<{
  blockedBy: Map<EntityId<E>, EntityId<E>[]>;
  blocking: Map<EntityId<E>, EntityId<E>[]>;
}> {
  const blockedBy = new Map<EntityId<E>, EntityId<E>[]>();
  const blocking = new Map<EntityId<E>, EntityId<E>[]>();
  if (ids.length === 0) return { blockedBy, blocking };

  const kind = dependencyKind(entity);
  const selectCols = {
    own: entityLink.fromEntityId,
    blockedBy: entityLink.toEntityId,
  };
  const [blockedByRows, blockingRows] = await Promise.all([
    getDb(db)
      .select(selectCols)
      .from(entityLink)
      .where(and(liveLinks(kind), inArray(entityLink.fromEntityId, ids))),
    getDb(db)
      .select(selectCols)
      .from(entityLink)
      .where(and(liveLinks(kind), inArray(entityLink.toEntityId, ids))),
  ]);

  for (const row of blockedByRows) {
    const own = parseEntityId(entity, row.own);
    const blockedById = parseEntityId(entity, row.blockedBy);
    blockedBy.set(own, [...(blockedBy.get(own) ?? []), blockedById]);
  }
  for (const row of blockingRows) {
    const own = parseEntityId(entity, row.own);
    const blockedById = parseEntityId(entity, row.blockedBy);
    blocking.set(blockedById, [...(blocking.get(blockedById) ?? []), own]);
  }
  return { blockedBy, blocking };
}

/**
 * {@link dependencyIdsFor} with every edge value as a public shortcode, the
 * form reads and audit entries carry. The keys stay the caller's own ids.
 */
export async function dependencyCodesFor(
  db: Database,
  entity: DependencyEntity,
  ids: readonly string[],
): Promise<Record<"blockedBy" | "blocking", Map<string, string[]>>> {
  const raw = await dependencyIdsFor(
    db,
    entity,
    ids.map((id) => parseEntityId(entity, id)),
  );
  const targets = uniq(
    [...raw.blockedBy.values(), ...raw.blocking.values()].flat(),
  );
  const codes = await lookupShortcodes(
    db,
    // SAFETY: every edge of a dependency kind joins two records of `entity`.
    targets.map((id) => ({ entity, id }) as EntityRef),
  );
  const coded = (edges: ReadonlyMap<string, readonly string[]>) =>
    new Map(
      [...edges].map(([id, linked]) => [
        id,
        linked.map((target) => {
          const code = codes.get(entityRefKey(entity, target));
          if (!code)
            throw new Error(`${entity} link ${target} has no shortcode`);
          return code;
        }),
      ]),
    );
  return { blockedBy: coded(raw.blockedBy), blocking: coded(raw.blocking) };
}

/** `blockedByIds` as the audited relation an ordinary update replaces. */
export const dependencyRelations = <E extends DependencyEntity>(
  entity: E,
  entityTable: Parameters<typeof replaceDependencyEdges>[1]["entityTable"],
) => ({
  read: async (
    tx: OpenTransaction,
    id: EntityId<E>,
    data: { blockedByIds?: EntityId<E>[] },
  ) =>
    data.blockedByIds === undefined
      ? {}
      : {
          blockedByIds: (
            (
              await dependencyCodesFor(databaseForTransaction(tx), entity, [id])
            ).blockedBy.get(id) ?? []
          ).toSorted(),
        },
  write: async (
    tx: OpenTransaction,
    id: EntityId<E>,
    data: { blockedByIds?: EntityId<E>[] },
  ) => {
    if (data.blockedByIds !== undefined)
      await replaceDependencyEdges(
        tx,
        { entityTable, entity },
        id,
        data.blockedByIds,
      );
  },
});
