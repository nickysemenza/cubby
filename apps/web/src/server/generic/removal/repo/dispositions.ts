import type { ActorContext } from "@cubby/schemas/context";
/**
 * The generic delete: an entity's declared `lifecycle.delete` policy, applied
 * to the database edge by edge from `INCOMING_EDGES`.
 *
 * Order is fixed — block checks → detach (and overrides) → child removals →
 * root removal — so a refusal never follows a write, and a child count is
 * taken before anything it counts is removed. `order` moves named edges to
 * the front of their phase, for a partial unique index that must be freed
 * before a sibling edge writes.
 *
 * Entity-specific behavior that no disposition expresses goes in the named
 * hooks: `expand` (a task's live subtasks die with it), `overrides` (a
 * location's children are promoted rather than orphaned), and
 * `beforeDelete`/`afterDelete` (effects that read or write outside the edge
 * set, such as re-deriving an image's capture after its sightings go).
 */
import {
  type OperationDisposition,
  type PublicImpactItem,
  toPublicImpact,
} from "@cubby/schemas/entity-integrity";
import {
  type AuditableEntity,
  auditableEntities,
} from "@cubby/schemas/entity-manifest";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
  type EntityId,
  type ImageShortcode,
  parseEntityRef,
} from "@cubby/schemas/identifiers";
import { getColumnTable } from "drizzle-orm";
import {
  and,
  getTableColumns,
  inArray,
  notInArray,
  type SQL,
} from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { upperFirst } from "es-toolkit";

import type { Database, DrizzleTransaction } from "~/server/db";
import { ENTITY_EDGE_SEMANTICS } from "~/server/db/entity-edge-semantics";
import {
  edgeScopeWhere,
  effectiveIncomingEdgePolicy,
  INCOMING_EDGES,
  type IncomingEdge,
} from "~/server/db/entity-incoming-edges";
import {
  withTransactionOn,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, photoRunImage } from "~/server/db/schema";
import { mergePhotoRunImages } from "~/server/domains/run/repo/run-target-merge";
import { countByTarget, impact } from "~/server/entity-kernel/repo/impact";
import { createAppError, createBlockedError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import {
  parseLinkEdgeKey,
  repointLinkEnd,
} from "~/server/generic/entity-links/repo/entity-links";
import type { RemovableEntity } from "~/server/generic/removal/repo/core";
import {
  type ChildCascade,
  removeEntity,
} from "~/server/generic/removal/repo/entity";
import {
  lookupShortcodes,
  resolveAllOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  SHORTCODE_TABLE,
  type ShortcodeTable,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import { enterWriteTransaction } from "~/server/kernel/gate";

import {
  enterRemovalGate,
  reportingWrite,
  reportRowWrites,
} from "./kernel-writes";

type Policy = Readonly<Record<string, OperationDisposition>>;
type Tx = DrizzleTransaction;

export interface DeleteHooks<E extends RemovableEntity> {
  /** Domain command/identity reservations before the generic root row locks. */
  beforeLock?: (tx: Tx, ids: EntityId<E>[]) => Promise<void>;
  /** Grow the removal set before any disposition runs (e.g. subtasks). */
  expand?: (tx: Tx, ids: EntityId<E>[]) => Promise<EntityId<E>[]>;
  /** Entity-specific guards or effects after locking, before any edge. */
  beforeDelete?: (tx: Tx, ids: EntityId<E>[]) => Promise<void>;
  /** Entity-specific effects after the root removal, in the same tx. */
  afterDelete?: (tx: Tx, ids: EntityId<E>[]) => Promise<void>;
  /** An edge whose disposition is not a plain column write. */
  overrides?: Readonly<
    Record<string, (tx: Tx, ids: EntityId<E>[]) => Promise<void>>
  >;
  /** Edges applied first within their phase. */
  order?: readonly string[];
  /** The root's own removal; child effects are always per edge. */
  removal?: "soft" | "hard";
}

const ownsReference = async (edge: EdgePhysical) => {
  const { columnOwner } = await import("~/server/kernel/api");
  return (await columnOwner(edge.table, edge.property)) !== null;
};

type EdgePhysical = {
  key: string;
  disposition: OperationDisposition;
  table: PgTable;
  column: PgColumn;
  /** The column's Drizzle property name, which `.set()` keys by. */
  property: string;
  softDeletable: boolean;
  /** The edge's rows within `table`, when the table carries several edges. */
  scope: SQL | undefined;
};

const physicalEdges = <E extends RemovableEntity>(
  entity: E,
  policy: Policy,
  order: readonly string[] = [],
): EdgePhysical[] => {
  const rank = (key: string) => {
    const index = order.indexOf(key);
    return index === -1 ? order.length : index;
  };
  return Object.entries(effectiveIncomingEdgePolicy(entity, policy))
    .map(([key, disposition]) => {
      // SAFETY: generation checks policy keys against physical declarations for this entity.
      const edge = (INCOMING_EDGES[entity] as Record<string, IncomingEdge>)[
        key
      ]!;
      // SAFETY: INCOMING_EDGES is built only from Postgres schema columns.
      const column = edge.column as PgColumn;
      // SAFETY: as above — a Postgres column's table is a PgTable.
      const table = getColumnTable(column) as PgTable;
      const columns = getTableColumns(table);
      const property = Object.entries(columns).find(
        ([, candidate]) => candidate === column,
      )?.[0];
      if (!property) throw new Error(`No column property for edge ${key}`);
      return {
        key,
        disposition,
        table,
        column,
        property,
        softDeletable: "deletedAt" in columns,
        scope: edgeScopeWhere(edge),
      };
    })
    .sort((a, b) => rank(a.key) - rank(b.key));
};

/** The auditable entity whose own table an edge lives on, if any. */
const sourceEntityOf = (table: PgTable): AuditableEntity | null =>
  auditableEntities.find(
    (entity) =>
      // SAFETY: a widening read; an entity with no own table reads undefined.
      (SHORTCODE_TABLE as Partial<Record<string, PgTable>>)[entity] === table,
  ) ?? null;

const liveWhere = (edge: EdgePhysical) =>
  and(
    edge.softDeletable
      ? // SAFETY: `softDeletable` checked the table has a `deletedAt` column.
        notDeleted(edge.table as PgTable & { deletedAt: PgColumn })
      : undefined,
    edge.scope,
  );

/**
 * Refuse when a block edge still has live referencing rows, naming every
 * blocked target and count. A row of the entity's own table that is itself
 * being removed never blocks.
 */
const assertNotBlocked = async <E extends RemovableEntity>(
  tx: Tx,
  entity: E,
  edges: readonly EdgePhysical[],
  ids: readonly string[],
  operation: "delete" | "merge" = "delete",
): Promise<void> => {
  const own: ShortcodeTable = SHORTCODE_TABLE[entity];
  const blockers: { edge: EdgePhysical; byTargetId: Record<string, number> }[] =
    [];
  for (const edge of edges) {
    if (edge.disposition.effect !== "block") continue;
    const byTargetId = await countByTarget(tx, edge.table, edge.column, ids, {
      includeDeleted: !edge.softDeletable,
      extraWhere: and(
        edge.scope,
        edge.table === own ? notInArray(own.id, [...ids]) : undefined,
      ),
    });
    if (Object.values(byTargetId).some((n) => n > 0))
      blockers.push({ edge, byTargetId });
  }
  if (blockers.length === 0) return;

  const targets = [
    ...new Set(blockers.flatMap(({ byTargetId }) => Object.keys(byTargetId))),
  ];
  const kind: RemovableEntity = entity;
  const publicIds = await lookupShortcodes(
    tx,
    targets.map((id) => parseEntityRef(kind, id)),
  );
  // SAFETY: semantics keys are this entity's INCOMING_EDGES keys.
  const semantics = ENTITY_EDGE_SEMANTICS[entity] as Record<
    string,
    { label: string }
  >;
  const items: PublicImpactItem[] = [];
  const lines = blockers.map(({ edge, byTargetId }) => {
    const label = semantics[edge.key]?.label ?? edge.key;
    const item = impact({
      disposition: edge.disposition,
      edgeKey: edge.key,
      label,
      byTargetId,
    });
    if (item) {
      try {
        items.push(toPublicImpact(item, publicIds, "throw"));
      } catch {
        // SILENT: the refusal below carries the same facts as prose; a
        // missing public id must not replace it with a bookkeeping error.
      }
    }
    const detail = Object.entries(byTargetId)
      .map(([id, n]) => `${publicIds.get(id) ?? id} (${n})`)
      .join(", ");
    return `${label} [${edge.key}, ${edge.disposition.code}]: ${detail}. ${edge.disposition.description}`;
  });
  throw createBlockedError(
    "ENTITY_DELETE_BLOCKED",
    `Cannot ${operation} ${ENTITY_LABEL[entity].toLowerCase()}: ${lines.join(" ")}`,
    items,
  );
};

/** Clear the FK on live referencing rows, auditing an auditable source. */
const detach = async (
  tx: Tx,
  actor: ActorContext,
  edge: EdgePhysical,
  ids: readonly string[],
): Promise<void> => {
  const where = and(inArray(edge.column, [...ids]), liveWhere(edge));
  const source = sourceEntityOf(edge.table);
  const columns = getTableColumns(edge.table);
  const detached =
    source && "id" in columns
      ? await tx
          .select({ id: columns.id!, from: edge.column })
          .from(edge.table)
          .where(where)
      : [];
  if (await ownsReference(edge)) {
    const { repointOwnedReference } = await import("~/server/kernel/api");
    await repointOwnedReference(databaseForTransaction(tx), {
      table: edge.table,
      column: edge.property,
      fromIds: ids,
      toId: null,
      where,
    });
  } else {
    const before = await tx.select().from(edge.table).where(where);
    await tx
      .update(edge.table)
      .set({ [edge.property]: null })
      .where(where);
    await reportRowWrites(tx, edge.table, before, [edge.property]);
  }
  if (source && detached.length > 0)
    await logAuditEntries(
      tx,
      actor,
      detached.map((row) => ({
        entityKind: source,
        entityId: String(row.id),
        action: "update" as const,
        changes: { [edge.property]: { from: row.from, to: null } },
      })),
    );
};

/**
 * Apply every non-root disposition: blocks, then detaches and overrides.
 * Returns the child removals, in policy order, for `removeEntity`.
 */
const applyDispositions = async <E extends RemovableEntity>(
  tx: Tx,
  args: {
    entity: E;
    policy: Policy;
    ids: EntityId<E>[];
    actor: ActorContext;
    hooks?: DeleteHooks<E>;
  },
): Promise<ChildCascade[]> => {
  const { entity, policy, ids, actor, hooks = {} } = args;
  const edges = physicalEdges(entity, policy, hooks.order);
  // A block override is the edge's own guard (it throws to refuse).
  for (const edge of edges)
    if (edge.disposition.effect === "block")
      await hooks.overrides?.[edge.key]?.(tx, ids);
  await assertNotBlocked(
    tx,
    entity,
    edges.filter((edge) => !hooks.overrides?.[edge.key]),
    ids,
  );

  const own: ShortcodeTable = SHORTCODE_TABLE[entity];
  const children: ChildCascade[] = [];
  for (const edge of edges) {
    const override = hooks.overrides?.[edge.key];
    if (override && edge.disposition.effect !== "block") {
      await override(tx, ids);
      continue;
    }
    switch (edge.disposition.effect) {
      case "detach":
        await detach(tx, actor, edge, ids);
        break;
      case "soft-delete":
      case "hard-delete": {
        // A self-edge's rows are the removal set itself (`expand`).
        if (edge.table === own) break;
        const hard =
          edge.disposition.effect === "hard-delete" || !edge.softDeletable;
        const link = parseLinkEdgeKey(edge.key);
        children.push(
          hard
            ? {
                table: edge.table,
                parentColumns: [edge.column],
                mode: "hard",
                where: edge.scope,
              }
            : {
                // SAFETY: `softDeletable` checked the `deletedAt` column.
                table: edge.table as PgTable & { deletedAt: PgColumn },
                parentColumns: [edge.column],
                where: edge.scope,
                auditKey:
                  edge.table === entityAttachment
                    ? "cascadedImages"
                    : link
                      ? `cascaded${upperFirst(link.kind)}Links`
                      : `cascaded${edge.key.split(".")[0]}`,
              },
        );
        break;
      }
      case "block":
      case "preserve":
        break;
      default:
        throw new Error(
          `${edge.key}: ${edge.disposition.effect} is not a delete effect`,
        );
    }
  }
  return children;
};

/**
 * The whole policy-driven delete: resolve → lock → expand → hooks and
 * dispositions → root removal. Joins an open transaction.
 */
export const deleteByPolicy = async <E extends RemovableEntity>(
  db: Database | Tx,
  args: {
    entity: E;
    policy: Policy;
    /** Public ids, or `ids` for a caller that already holds uuids. */
    shortcodes?: readonly string[];
    ids?: readonly EntityId<E>[];
    actor: ActorContext;
  } & DeleteHooks<E>,
): Promise<PolicyDeleteResult<E>> => {
  const { entity, policy, shortcodes, actor, removal = "soft" } = args;
  return withTransactionOn(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    const requested = [
      ...new Set(
        args.ids ?? (await resolveAllOrThrow(tx, entity, shortcodes ?? [])),
      ),
    ];
    if (requested.length === 0)
      return {
        ids: [],
        shortcodes: [],
        deleted: 0,
        detachedImageKeys: [],
        deletedImageShortcodes: [],
      };
    await args.beforeLock?.(tx, requested);
    const own: ShortcodeTable = SHORTCODE_TABLE[entity];
    const locked = await tx
      .select({ id: own.id })
      .from(own)
      .where(and(inArray(own.id, requested), notDeleted(own)))
      .orderBy(own.id)
      .for("update");
    if (locked.length !== requested.length)
      throw createAppError(
        ENTITY_NOT_FOUND_REASON[entity],
        `${ENTITY_LABEL[entity]} selected for deletion is no longer live.`,
      );
    const ids = args.expand ? await args.expand(tx, requested) : requested;
    const removedShortcodes = (
      await tx
        .select({ shortcode: own.shortcode })
        .from(own)
        .where(inArray(own.id, ids))
    ).map((row) => String(row.shortcode));
    await args.beforeDelete?.(tx, ids);
    const children = await applyDispositions(tx, {
      entity,
      policy,
      ids,
      actor,
      hooks: args,
    });
    const removed = await removeEntity(tx, {
      entity,
      ids,
      removal,
      actor,
      children,
    });
    await args.afterDelete?.(tx, ids);
    return { ids, shortcodes: removedShortcodes, ...removed };
  });
};

/** What a policy-driven delete reports. */
export type PolicyDeleteResult<E extends RemovableEntity> = {
  ids: EntityId<E>[];
  /** Public ids of every removed row, `expand`ed ones included. */
  shortcodes: string[];
  deleted: number;
  detachedImageKeys: string[];
  deletedImageShortcodes: ImageShortcode[];
};

/** A repository `delete` that is its entity's policy, plus named hooks. */
export const policyDelete =
  <E extends RemovableEntity>(
    entity: E,
    policy: Policy,
    hooks: DeleteHooks<E> = {},
  ): ((
    db: Database,
    shortcodes: readonly string[],
    actor: ActorContext,
  ) => Promise<PolicyDeleteResult<E>>) =>
  (db, shortcodes, actor) =>
    deleteByPolicy(db, { entity, policy, shortcodes, actor, ...hooks });

/**
 * A merge's declared policy over its losers: refuse on a live `block` edge,
 * re-point every `repoint` edge onto the survivor, and run the named override
 * for any other effect (`move-dedupe` and the like are entity-specific).
 * Returns the re-pointed row count per edge.
 */
export const applyMergePolicy = async <E extends RemovableEntity>(
  tx: Tx,
  args: {
    entity: E;
    policy: Policy;
    keepId: EntityId<E>;
    loserIds: readonly EntityId<E>[];
    /** `false` when the losers are hard-deleted: FKs bind tombstones too. */
    liveOnly: boolean;
    /** Edges applied first, in this order, for a partial unique index. */
    order?: readonly string[];
    overrides?: Readonly<
      Record<
        string,
        (tx: Tx, loserIds: readonly EntityId<E>[]) => Promise<void>
      >
    >;
  },
): Promise<Record<string, number>> => {
  // Repointed rows are reported to the kernel; the gate precedes their locks.
  await enterRemovalGate(tx);
  const edges = physicalEdges(args.entity, args.policy, args.order);
  await assertNotBlocked(
    tx,
    args.entity,
    edges.filter((edge) => !args.overrides?.[edge.key]),
    args.loserIds,
    "merge",
  );
  const repointed: Record<string, number> = {};
  // An override, link repoint or slot fold writes rows of its edge's table
  // that point at any merged record, the survivor's included, and may fold,
  // move, insert or remove them. Each reports every row it changed.
  const reporting = <T>(edge: EdgePhysical, write: () => Promise<T>) =>
    reportingWrite(
      tx,
      edge.table,
      and(inArray(edge.column, [args.keepId, ...args.loserIds]), edge.scope),
      write,
    );
  for (const edge of edges) {
    const override = args.overrides?.[edge.key];
    if (override) {
      await reporting(edge, () => override(tx, args.loserIds));
      continue;
    }
    if (edge.disposition.effect === "block") continue;
    // `preserve` is a declared no-op: the row stays pointing at the loser.
    if (edge.disposition.effect === "preserve") continue;
    const link = parseLinkEdgeKey(edge.key);
    if (
      link &&
      (edge.disposition.effect === "repoint" ||
        edge.disposition.effect === "move-dedupe")
    ) {
      const moved = await reporting(edge, () =>
        repointLinkEnd(tx, {
          ...link,
          keepId: args.keepId,
          loserIds: args.loserIds,
        }),
      );
      repointed[edge.key] = moved.moved;
      continue;
    }
    if (edge.disposition.effect !== "repoint")
      throw new Error(
        `${edge.key}: a ${edge.disposition.effect} merge edge needs an override`,
      );
    // Fold exact task slots before repointing their subject.
    if (edge.table === photoRunImage) {
      await reporting(edge, () =>
        mergePhotoRunImages(
          tx,
          parseEntityId("image", args.keepId),
          args.loserIds.map((id) => parseEntityId("image", id)),
        ),
      );
      continue;
    }
    const where = and(
      inArray(edge.column, [...args.loserIds]),
      args.liveOnly ? liveWhere(edge) : undefined,
    );
    if (await ownsReference(edge)) {
      const { repointOwnedReference } = await import("~/server/kernel/api");
      repointed[edge.key] = await repointOwnedReference(
        databaseForTransaction(tx),
        {
          table: edge.table,
          column: edge.property,
          fromIds: args.loserIds,
          toId: args.keepId,
          where,
        },
      );
    } else {
      const before = await tx.select().from(edge.table).where(where);
      const rows = await tx
        .update(edge.table)
        .set({ [edge.property]: args.keepId })
        .where(where)
        .returning();
      await reportRowWrites(tx, edge.table, before, [edge.property]);
      repointed[edge.key] = rows.length;
    }
  }
  return repointed;
};
