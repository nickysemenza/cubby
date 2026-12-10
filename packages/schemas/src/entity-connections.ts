import { z } from "zod";
import { entitySchema } from "./entity-core";
import { edgeRoleSchema, operationDispositionSchema } from "./entity-integrity";
import { shortcodeEntities } from "./generated/entity-roster.gen";
import { anyShortcodeSchema, nonEmptyTuple } from "./identifier-fields";

/**
 * One-hop physical and explicitly opted-in repository reference connections.
 * `incoming` rows point at the entity; `outgoing` rows are what the entity
 * points at. Repository connections do not participate in the physical graph.
 */
const entityConnectionDirection = z
  .enum(["incoming", "outgoing"])
  .meta({ id: "EntityConnectionDirection" });

export const entityConnectionsInput = z.object({
  /** Any entity's public code; a merged-away code reads its survivor. */
  id: anyShortcodeSchema(nonEmptyTuple(shortcodeEntities)),
  /**
   * Attach each incoming group's declared disposition for this operation —
   * the delete/merge impact preview. Advisory: the mutation re-checks.
   */
  operation: z.enum(["delete", "merge"]).optional(),
  limitPerGroup: z.number().int().min(1).max(50).default(10),
});
export type EntityConnectionsInput = z.input<typeof entityConnectionsInput>;

export const entityConnectionItem = z.object({
  id: z.string(),
  kind: entitySchema,
  name: z.string().nullable(),
});
export type EntityConnectionItem = z.infer<typeof entityConnectionItem>;

const entityConnectionGroup = z
  .object({
    direction: entityConnectionDirection,
    edgeKey: z.string(),
    label: z.string(),
    role: edgeRoleSchema,
    otherKind: entitySchema,
    count: z.number().int().nonnegative(),
    items: z.array(entityConnectionItem),
    /** Present only for an incoming physical edge when an `operation` was requested. */
    disposition: operationDispositionSchema.nullable(),
  })
  .meta({ id: "EntityConnectionGroup" });
export type EntityConnectionGroup = z.infer<typeof entityConnectionGroup>;

export const entityConnectionsOut = z.object({
  id: z.string(),
  kind: entitySchema,
  groups: z.array(entityConnectionGroup),
});
export type EntityConnectionsOut = z.infer<typeof entityConnectionsOut>;

/**
 * The kernel merge preview for a selection of one kind: the survivor the
 * server suggests and the fields the selection disagrees on. Advisory, like
 * `entityConnectionsInput`'s merge dispositions; `entity.mutate` merge
 * re-validates. A merged-away code is refused with the survivor's code.
 */
export const entityMergePreviewInput = z.object({
  entity: entitySchema,
  ids: z
    .array(z.string().min(1))
    .min(2)
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length, "ids must be distinct"),
  /** The survivor `blockers` are evaluated for; defaults to `suggestedKeepId`. */
  keepId: z.string().min(1).optional(),
});
export type EntityMergePreviewInput = z.input<typeof entityMergePreviewInput>;

const entityMergeCandidate = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    /** Live incoming physical connections: the edges a merge repoints. */
    connectionCount: z.number().int().nonnegative(),
    createdAt: z.iso.datetime(),
    /**
     * Incoming groups with the merge's declared disposition for this candidate
     * as a merged-away record (`entity.connections` with `operation: "merge"`):
     * moved to the survivor, kept on the merged record, discarded, or blocking.
     */
    connections: z.array(entityConnectionGroup),
  })
  .meta({ id: "EntityMergeCandidate" });

const entityMergeConflictValue = z
  .object({
    /** The candidate holding this value. */
    id: z.string(),
    /** The value as the update contract writes it. */
    value: z.unknown(),
    /** Member-facing text for the value. */
    display: z.string(),
  })
  .meta({ id: "EntityMergeConflictValue" });

const entityMergeConflict = z
  .object({
    field: z.string(),
    label: z.string(),
    /** One entry per candidate with a value, in `candidates` order. */
    values: z.array(entityMergeConflictValue).min(2),
  })
  .meta({ id: "EntityMergeConflict" });

export const entityMergePreviewOut = z.object({
  entity: entitySchema,
  /** Most connections, then oldest, then code: deterministic for a selection. */
  suggestedKeepId: z.string(),
  candidates: z.array(entityMergeCandidate),
  /** The survivor `blockers` describe: the input `keepId`, else the suggestion. */
  keepId: z.string(),
  /**
   * Update fields where two or more candidates hold different values. The
   * merge keeps the survivor's value unless `entity.mutate` merge names
   * another candidate's value in `survivorValues`.
   */
  conflicts: z.array(entityMergeConflict),
  /**
   * Refusals merging into `keepId` would raise: blocking connections on the
   * merged-away candidates and the entity's own merge rules. Advisory; the
   * merge re-validates.
   */
  blockers: z.array(z.string()),
});
export type EntityMergePreviewOut = z.infer<typeof entityMergePreviewOut>;

/** Entities with no live physical connection, for the Problems page. */
const orphanEntitiesOut = z.object({
  items: z.array(entityConnectionItem),
  count: z.number().int().nonnegative(),
});
export type OrphanEntitiesOut = z.infer<typeof orphanEntitiesOut>;
