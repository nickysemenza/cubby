import {
  ENTITY_LINK_KINDS,
  type EntityLinkEnd,
  type EntityLinkKind,
  entityLinkKinds,
} from "@cubby/schemas/entity-link-catalog";
/**
 * The one write/read seam for `EntityLink` (ADR 0007). Every many-to-many
 * relationship between entities is a row here, typed by its link kind in
 * `@cubby/schemas/entity-link-catalog`; the per-domain repositories (kit
 * components, purchase products, project tools, garden plantings,
 * dependencies) keep their own validation and refusals and call
 * these helpers for the rows themselves.
 *
 * Every predicate names its link kind: `toEntityId` alone matches a
 * product's purchase, tool, and component links at once.
 */
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { groupBy, sumBy, uniq } from "es-toolkit";

import { findDirectedDependencyCycles } from "~/server/db/helpers/dependency-graph";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { entityIdentity, entityLink } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  type EntityRef,
  lookupShortcodes,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

/** `entityLink` or an alias of it. */
type LinkTable = {
  kind: AnyPgColumn;
  deletedAt: AnyPgColumn;
  fromEntityId: AnyPgColumn;
  toEntityId: AnyPgColumn;
};

/** Rows of one link kind, live or not. */
export const ofLinkKind = (
  kind: EntityLinkKind,
  table: LinkTable = entityLink,
): SQL => eq(table.kind, kind);

/** Live rows of one link kind. `table` may be an alias of `entityLink`. */
export const liveLinks = (
  kind: EntityLinkKind,
  table: LinkTable = entityLink,
): SQL => sql`(${eq(table.kind, kind)} AND ${isNull(table.deletedAt)})`;

/** The insert row for one link, endpoint kinds filled from the declaration. */
export const linkValues = (
  kind: EntityLinkKind,
  fromEntityId: string,
  toEntityId: string,
  quantity?: number | null,
): typeof entityLink.$inferInsert => {
  const declaration = ENTITY_LINK_KINDS[kind];
  return {
    kind,
    fromEntityId,
    fromKind: declaration.from,
    toEntityId,
    toKind: declaration.to,
    quantity: declaration.quantity ? (quantity ?? 1) : null,
  };
};

/**
 * A counted link's quantity. `EntityLink_quantity_check` makes it non-null
 * exactly on kinds that declare `quantity`, so null here is a corrupt row.
 */
export const linkQuantity = (quantity: number | null): number => {
  if (quantity === null)
    throw new Error("A counted EntityLink row has no quantity.");
  return quantity;
};

const endColumn = (end: EntityLinkEnd, table: LinkTable = entityLink) =>
  end === "from" ? table.fromEntityId : table.toEntityId;

/** Hold endpoint identities through commit so removal cannot race attachment. */
export async function assertLiveLinkEndpoints(
  tx: DrizzleTransaction,
  kind: EntityLinkKind,
  ids: readonly string[],
) {
  const uniqueIds = uniq(ids).sort();
  if (uniqueIds.length === 0) return;
  const rows = await tx
    .select({ id: entityIdentity.id, deletedAt: entityIdentity.deletedAt })
    .from(entityIdentity)
    .where(inArray(entityIdentity.id, uniqueIds))
    .orderBy(entityIdentity.id)
    .for("share");
  if (
    rows.length !== uniqueIds.length ||
    rows.some((row) => row.deletedAt !== null)
  )
    throw new Error(`Cannot attach ${kind}: endpoint is missing or deleted`);
}

/**
 * Insert links, skipping pairs already live (the live pair key). Returns the
 * ids of the rows actually inserted.
 */
export async function attachLinks(
  tx: DrizzleTransaction,
  kind: EntityLinkKind,
  links: readonly { from: string; to: string; quantity?: number | null }[],
): Promise<string[]> {
  if (links.length === 0) return [];
  await assertLiveLinkEndpoints(
    tx,
    kind,
    links.flatMap((link) => [link.from, link.to]),
  );
  const rows = await tx
    .insert(entityLink)
    .values(
      links.map((link) => linkValues(kind, link.from, link.to, link.quantity)),
    )
    .onConflictDoNothing()
    .returning({
      id: entityLink.id,
      fromEntityId: entityLink.fromEntityId,
      toEntityId: entityLink.toEntityId,
    });
  const endpoints = ENTITY_LINK_KINDS[kind];
  if (rows.length)
    await recordChange(tx, {
      kind: "source",
      categories: [endpoints.from, endpoints.to],
    });
  return rows.map((row) => row.id);
}

/** Soft-delete live links of `kind` matching `where`. Returns their ids. */
async function softDeleteLinks(
  tx: DrizzleTransaction,
  kind: EntityLinkKind,
  where: SQL | undefined,
  now: Date = new Date(),
): Promise<{ id: string; fromEntityId: string; toEntityId: string }[]> {
  const rows = await tx
    .update(entityLink)
    .set({ deletedAt: now })
    .where(and(liveLinks(kind), where))
    .returning({
      id: entityLink.id,
      fromEntityId: entityLink.fromEntityId,
      toEntityId: entityLink.toEntityId,
    });
  const endpoints = ENTITY_LINK_KINDS[kind];
  if (rows.length)
    await recordChange(tx, {
      kind: "source",
      categories: [endpoints.from, endpoints.to],
    });
  return rows;
}

/** Live `to` ids per `from` id, or the reverse for `end: "to"`. */
async function linkedIds(
  db: Pick<DrizzleTransaction, "select">,
  kind: EntityLinkKind,
  end: EntityLinkEnd,
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const rows = await db
    .select({ from: entityLink.fromEntityId, to: entityLink.toEntityId })
    .from(entityLink)
    .where(and(liveLinks(kind), inArray(endColumn(end), [...ids])))
    .orderBy(entityLink.createdAt, entityLink.id);
  for (const row of rows) {
    const [own, other] =
      end === "from" ? [row.from, row.to] : [row.to, row.from];
    out.set(own, [...(out.get(own) ?? []), other]);
  }
  return out;
}

/**
 * Serialize writers of one acyclic link kind, then refuse when the live graph
 * with `from`'s outgoing set replaced by `to` would contain a cycle. Row locks
 * cannot serialize two new opposite links (neither row exists yet), so each
 * kind takes one transaction-scoped advisory lock.
 */
export async function assertLinkSetAcyclic(
  tx: DrizzleTransaction,
  kind: EntityLinkKind,
  from: string,
  to: readonly string[],
): Promise<boolean> {
  await lockLinkKind(tx, kind);
  const current = await tx
    .select({ from: entityLink.fromEntityId, to: entityLink.toEntityId })
    .from(entityLink)
    .where(liveLinks(kind));
  const edges = [
    ...current.filter((edge) => edge.from !== from),
    ...to.map((target) => ({ from, to: target })),
  ];
  return findDirectedDependencyCycles(edges).length === 0;
}

async function lockLinkKind(
  tx: DrizzleTransaction,
  kind: EntityLinkKind,
): Promise<void> {
  const lockKey = `cubby:entity-link:${kind}`;
  await unwrapDb(tx).execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
  );
}

/**
 * Replace `from`'s full outgoing set of `kind` with `to`: links no longer
 * named are soft-deleted, new ones inserted, kept ones untouched. The caller
 * validates liveness, self-links and cycles first.
 */
export async function replaceLinkSet(
  tx: DrizzleTransaction,
  kind: EntityLinkKind,
  from: string,
  to: readonly string[],
): Promise<{ added: string[]; removed: string[] }> {
  const wanted = uniq(to);
  const current = (await linkedIds(tx, kind, "from", [from])).get(from) ?? [];
  const removed = current.filter((id) => !wanted.includes(id));
  const added = wanted.filter((id) => !current.includes(id));
  if (removed.length > 0)
    await softDeleteLinks(
      tx,
      kind,
      and(
        eq(entityLink.fromEntityId, from),
        inArray(entityLink.toEntityId, removed),
      ),
    );
  await attachLinks(
    tx,
    kind,
    added.map((target) => ({ from, to: target })),
  );
  return { added, removed };
}

/** A plain link set (no cycles to refuse) as the `relations` a write replaces. */
export const linkRelations = <K extends string>(
  key: K,
  kind: EntityLinkKind,
) => ({
  read: async (
    tx: DrizzleTransaction,
    id: string,
    data: { [P in K]?: readonly string[] },
  ): Promise<{ [P in K]?: string[] }> => {
    if (data[key] === undefined) return {};
    const linked = (await linkedIds(tx, kind, "from", [id])).get(id) ?? [];
    const entity = ENTITY_LINK_KINDS[kind].to;
    const codes = await lookupShortcodes(
      tx,
      // SAFETY: every link of this kind ends at that entity.
      linked.map((to) => ({ entity, id: to }) as EntityRef),
    );
    // SAFETY: the one key is `K`.
    return { [key]: [...codes.values()].toSorted() } as { [P in K]: string[] };
  },
  write: async (
    tx: DrizzleTransaction,
    id: string,
    data: { [P in K]?: readonly string[] },
  ) => {
    const to = data[key];
    if (to !== undefined) await replaceLinkSet(tx, kind, id, to);
  },
});

type LinkRow = {
  id: string;
  fromEntityId: string;
  toEntityId: string;
  quantity: number | null;
  acquisitionConfirmed: boolean;
};

type LinkRepointResult = {
  moved: number;
  /** Duplicates dropped (`dropLoser`, equal-quantity dedupe, self-links). */
  dropped: number;
  /** Duplicates whose quantity was summed into the survivor's link. */
  summed: number;
};

async function resolveLinkMergeCollision(
  tx: DrizzleTransaction,
  kind: EntityLinkKind,
  declaration: (typeof ENTITY_LINK_KINDS)[EntityLinkKind],
  collision: (typeof ENTITY_LINK_KINDS)[EntityLinkKind]["fromEnd"]["onMergeCollision"],
  target: LinkRow,
  absorbed: readonly LinkRow[],
): Promise<number> {
  switch (collision) {
    case "dropLoser":
      // Confirmation survives either end's merge, including duplicate links.
      if (
        !target.acquisitionConfirmed &&
        absorbed.some((row) => row.acquisitionConfirmed)
      ) {
        await tx
          .update(entityLink)
          .set({ acquisitionConfirmed: true })
          .where(eq(entityLink.id, target.id));
      }
      return 0;
    case "dedupeEqualQuantityElseRefuse":
      if (absorbed.some((row) => row.quantity !== target.quantity)) {
        throw createAppError(
          "PRODUCT_MERGE_COMPONENT_QUANTITY_MISMATCH",
          `Merging would list one ${declaration.to} twice on a ${kind} link with different quantities; reconcile the quantities first.`,
        );
      }
      return 0;
    case "sumQuantity":
      await tx
        .update(entityLink)
        .set({
          quantity:
            (target.quantity ?? 0) +
            sumBy(absorbed, (row) => row.quantity ?? 0),
        })
        .where(eq(entityLink.id, target.id));
      return absorbed.length;
  }
}

async function assertNoAcyclicLinkCycle(
  tx: DrizzleTransaction,
  kind: EntityLinkKind,
): Promise<void> {
  const live = await tx
    .select({ from: entityLink.fromEntityId, to: entityLink.toEntityId })
    .from(entityLink)
    .where(liveLinks(kind));
  if (findDirectedDependencyCycles(live).length > 0) {
    throw createAppError(
      "DEPENDENCY_CYCLE",
      `Merging would close a cycle of ${kind} links.`,
    );
  }
}

/**
 * Re-point one end of `kind` from merged-away entities onto the survivor,
 * resolving each collision with a live link the survivor already holds for
 * the same other end by the declared `onMergeCollision` of this end. A link
 * whose two ends both land on the survivor is dropped: it would be a
 * self-link. Runs before the losers are tombstoned.
 */
export async function repointLinkEnd(
  tx: DrizzleTransaction,
  args: {
    kind: EntityLinkKind;
    end: EntityLinkEnd;
    keepId: string;
    loserIds: readonly string[];
    now?: Date;
  },
): Promise<LinkRepointResult> {
  const result: LinkRepointResult = { moved: 0, dropped: 0, summed: 0 };
  if (args.loserIds.length === 0) return result;
  const now = args.now ?? new Date();
  const declaration = ENTITY_LINK_KINDS[args.kind];
  if (declaration.acyclic) {
    await lockLinkKind(tx, args.kind);
  }
  const collision = (
    args.end === "from" ? declaration.fromEnd : declaration.toEnd
  ).onMergeCollision;
  const own = endColumn(args.end);
  const mergeSet = new Set([args.keepId, ...args.loserIds]);
  const rows: LinkRow[] = await tx
    .select({
      id: entityLink.id,
      fromEntityId: entityLink.fromEntityId,
      toEntityId: entityLink.toEntityId,
      quantity: entityLink.quantity,
      acquisitionConfirmed: entityLink.acquisitionConfirmed,
    })
    .from(entityLink)
    .where(and(liveLinks(args.kind), inArray(own, [...mergeSet])))
    .orderBy(entityLink.createdAt, entityLink.id);
  await assertLiveLinkEndpoints(tx, args.kind, [
    args.keepId,
    ...rows.flatMap((row) => [row.fromEntityId, row.toEntityId]),
  ]);
  const ownOf = (row: LinkRow) =>
    args.end === "from" ? row.fromEntityId : row.toEntityId;
  const otherOf = (row: LinkRow) =>
    args.end === "from" ? row.toEntityId : row.fromEntityId;

  const drop: string[] = [];
  const keeperByOther = new Map(
    rows
      .filter((row) => ownOf(row) === args.keepId)
      .map((row) => [otherOf(row), row] as const),
  );
  const losers = rows.filter((row) => ownOf(row) !== args.keepId);
  const movePatch =
    args.end === "from"
      ? { fromEntityId: args.keepId }
      : { toEntityId: args.keepId };

  for (const [other, group] of Object.entries(groupBy(losers, otherOf))) {
    // Both ends inside the merge set: after the repoint it names the survivor
    // twice. Same-kind links only (a kit and its part, two dependent tasks).
    if (mergeSet.has(other)) {
      drop.push(...group.map((row) => row.id));
      continue;
    }
    const keeper = keeperByOther.get(other);
    const [first, ...rest] = group;
    if (!first) continue;
    const target = keeper ?? first;
    const absorbed = keeper ? group : rest;
    if (!keeper) {
      await tx
        .update(entityLink)
        .set(movePatch)
        .where(eq(entityLink.id, first.id));
      result.moved += 1;
    }
    if (absorbed.length === 0) continue;
    result.summed += await resolveLinkMergeCollision(
      tx,
      args.kind,
      declaration,
      collision,
      target,
      absorbed,
    );
    drop.push(...absorbed.map((row) => row.id));
  }
  if (drop.length > 0) {
    await tx
      .update(entityLink)
      .set({ deletedAt: now })
      .where(inArray(entityLink.id, drop));
    result.dropped = drop.length - result.summed;
  }
  if (declaration.acyclic) {
    await assertNoAcyclicLinkCycle(tx, args.kind);
  }
  return result;
}

/** The `[kind, end]` an `EntityLink[kind].end` edge key names, if it is one. */
export const parseLinkEdgeKey = (
  edgeKey: string,
): { kind: EntityLinkKind; end: EntityLinkEnd } | null => {
  const match = /^EntityLink\[(\w+)\]\.(from|to)$/u.exec(edgeKey);
  const kind = entityLinkKinds.find((candidate) => candidate === match?.[1]);
  const end = match?.[2];
  return kind && (end === "from" || end === "to") ? { kind, end } : null;
};
