/**
 * Identity, merge and delete (ADR 0029 section 9). A reconciled record's id
 * comes from `RecordKey`, never from its contents. An absorbed record's id
 * and shortcode keep resolving to its survivor on reads; writes addressed to
 * it are refused and name the survivor. Web, native and MCP resolve through
 * the functions here.
 */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  isAuditableEntity,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import {
  decisionChannel,
  type DecisionChannel,
} from "@cubby/schemas/kernel/stage";
import { and, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { withTransaction } from "~/server/db/helpers/core";
import { recordKey } from "~/server/db/kernel-schema";
import {
  repositoryQueries,
  type RepositoryQueryClient,
} from "~/server/db/repository-access.boundary";
import {
  isShortcodeEntity,
  resolveEntityIdentity,
  resolveEntityIdentityById,
} from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import { finalizeMerge } from "~/server/generic/merge/repo/core";
import type { RemovableEntity } from "~/server/generic/removal/repo/core";
import type { DeleteHooks } from "~/server/generic/removal/repo/dispositions";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import {
  syncWorkItemsForEntities,
  syncWorkItemsForScopes,
  workItemConsumers,
} from "~/server/kernel/work-item-projection";

import type {
  ColumnRef,
  ColumnValues,
  MergePort,
  RemovePort,
  ScopeRef,
} from "./define";
import { reindexRows, rowIndexKeys } from "./index-keys";
import {
  bindingEventKey,
  bindingFactKey,
  decisionKey,
  ownerKey,
  recordOwnerKeys,
  recordSubject,
  rowKey,
  scopeOwnerKey,
  tableKey,
} from "./keys";
import { idColumn, KernelContractError } from "./reads";
import type { KernelRegistry } from "./registry";
import { STAGE } from "./vocab";

type Q = Pick<RepositoryQueryClient, "select" | "execute" | "update">;

export type ResolvedRecord = {
  entity: string;
  id: string;
  shortcode: string;
  /** The code the caller named, when it was absorbed into this survivor. */
  absorbed: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * A public code or id for reading: an absorbed record resolves to its
 * survivor. A deleted or unknown record is null.
 */
export async function resolveForRead(
  db: Database,
  codeOrId: string,
): Promise<ResolvedRecord | null> {
  const resolved = UUID.test(codeOrId)
    ? await resolveEntityIdentityById(db, codeOrId)
    : await resolveEntityIdentity(db, codeOrId);
  switch (resolved.state) {
    case "live":
      return {
        entity: resolved.kind,
        id: resolved.id,
        shortcode: resolved.shortcode,
        absorbed: null,
      };
    case "redirected":
      return resolved.canonicalDeletedAt === null
        ? {
            entity: resolved.kind,
            id: resolved.canonicalId,
            shortcode: resolved.canonicalShortcode,
            absorbed: resolved.requested,
          }
        : null;
    default:
      return null;
  }
}

/** A public code or id for writing: an absorbed record is refused, naming its survivor. */
export async function resolveForWrite(
  db: Database,
  entity: ShortcodeEntity,
  codeOrId: string,
): Promise<ResolvedRecord> {
  const resolved = await resolveForRead(db, codeOrId);
  if (!resolved || resolved.entity !== entity)
    throw createAppError(
      ENTITY_NOT_FOUND_REASON[entity],
      `${ENTITY_LABEL[entity]} not found: ${codeOrId}`,
    );
  if (resolved.absorbed)
    throw createAppError(
      "RECORD_ABSORBED",
      `${resolved.absorbed} was merged into ${resolved.shortcode}; write to ${resolved.shortcode} instead.`,
    );
  return resolved;
}

/**
 * The removal port of an entity whose delete is its declared policy and
 * hooks: dispositions, the soft delete and the cascade (identity tombstone,
 * search artifacts, review targets). Purchase and Expense name their own.
 */
export function policyRemoval<E extends "financialTransaction" | "vendor">(
  entity: E,
): RemovePort {
  return async (tx, ids) => {
    const { DECLARED_EDGE_DELETE_HOOKS, DECLARED_EDGE_DELETE_POLICIES } =
      await import("~/server/db/generated/declared-edges.gen");
    const { deleteByPolicy } =
      await import("~/server/generic/removal/repo/dispositions");
    await deleteByPolicy(tx, {
      entity,
      policy: DECLARED_EDGE_DELETE_POLICIES[entity],
      ids: ids.map((id) => parseEntityId(entity, id)),
      actor: systemActor(),
      // SAFETY: the generated hooks of this same entity.
      ...(DECLARED_EDGE_DELETE_HOOKS[entity] as DeleteHooks<E>),
    });
  };
}

/**
 * A derivation retirement removes a record without a member rejection, and
 * its deterministic identity stays a tombstone. When evidence returns, the
 * scope publishes that identity again: the tombstone revives with the
 * declared values. A rejected or merged record never reaches an insert.
 */
export async function reviveRetiredRecords(
  tx: Database,
  inserts: readonly { target: ColumnRef; id: string; values: ColumnValues }[],
): Promise<Set<string>> {
  const revived = new Set<string>();
  const q = repositoryQueries(tx);
  const byTable = new Map<string, typeof inserts>();
  for (const entry of inserts)
    byTable.set(entry.target.name, [
      ...(byTable.get(entry.target.name) ?? []),
      entry,
    ]);
  for (const group of byTable.values()) {
    const { table, entity } = group[0]!.target;
    const deletedAt = getTableColumns(table).deletedAt;
    if (!deletedAt) continue;
    const tombstones = await q
      .select({ id: sql<string>`${idColumn(table)}::text` })
      .from(table)
      .where(
        and(
          inArray(
            idColumn(table),
            group.map((entry) => entry.id),
          ),
          sql`${deletedAt} IS NOT NULL`,
        ),
      );
    for (const { id } of tombstones) {
      const { shortcode: _kept, ...values } = group.find(
        (entry) => entry.id === id,
      )!.values;
      await q
        .update(table)
        .set({ ...values, deletedAt: null })
        .where(eq(idColumn(table), id));
      revived.add(id);
    }
    if (entity && tombstones.length)
      await q
        .update(entityIdentity)
        .set({ deletedAt: null })
        .where(
          inArray(
            entityIdentity.id,
            tombstones.map((row) => row.id),
          ),
        );
  }
  return revived;
}

/**
 * Remove records through their table's delete policy, or the plain fallback.
 * A record already deleted elsewhere is left to the delete that removed it.
 * Returns the rows the fallback removed, as they were before, so a caller
 * outside an apply can raise their keys.
 */
export async function removeRecords(
  tx: Database,
  target: ColumnRef,
  ids: readonly string[],
): Promise<ColumnValues[]> {
  if (!ids.length) return [];
  const q = repositoryQueries(tx);
  const deletedAt = getTableColumns(target.table).deletedAt;
  if (target.remove) {
    const live = deletedAt
      ? (
          await q
            .select({ id: sql<string>`${idColumn(target.table)}::text` })
            .from(target.table)
            .where(
              and(
                inArray(idColumn(target.table), [...ids]),
                sql`${deletedAt} IS NULL`,
              ),
            )
        ).map((row) => row.id)
      : ids;
    // The delete policy reports the rows it removes.
    if (live.length) await target.remove(tx, live);
    return [];
  }
  // SAFETY: returning() without a selection yields whole rows of this table.
  const removed = (
    deletedAt
      ? await q
          .update(target.table)
          .set({ deletedAt: new Date() })
          .where(
            and(
              inArray(idColumn(target.table), [...ids]),
              sql`${deletedAt} IS NULL`,
            ),
          )
          .returning()
      : await q
          .delete(target.table)
          .where(inArray(idColumn(target.table), [...ids]))
          .returning()
  ) as ColumnValues[];
  return deletedAt
    ? removed.map((row) => ({ ...row, deletedAt: null }))
    : removed;
}

export type MergeVerdict =
  | {
      merged: true;
      keepId: string;
      loserId: string;
      keys: string[];
      scopes: ScopeRef[];
    }
  | { merged: false; reason: "not-minted" | "unknown-record" }
  /** A Decision about the absorbed record, on these channels, blocks a proof merge. */
  | { merged: false; reason: "decided"; channels: DecisionChannel[] };

/**
 * The default merge for an entity table: the entity's declared merge policy
 * (`lifecycle.merge`) through generic/merge, then the soft-delete finalize
 * with its redirect, cascade and audit. A domain passes its own `merge` port
 * only when it has real policy beyond the declaration.
 */
export function entityMerge(
  entity: RemovableEntity,
  table: PgTable,
): MergePort {
  return async (tx, { keepId, loserIds, actor }) => {
    const { repositoryReadBinding } =
      await import("~/server/generated/entity-kernel-bindings.gen");
    const binding = await repositoryReadBinding(entity).load();
    const policy = binding.lifecycle.merge;
    if (!policy)
      throw new KernelContractError(`${entity} declares no merge policy`);
    await withTransaction(tx, async (drizzleTx) => {
      const keep = parseEntityId(entity, keepId);
      const losers = loserIds.map((id) => parseEntityId(entity, id));
      await applyMergePolicy(drizzleTx, {
        entity,
        policy,
        keepId: keep,
        loserIds: losers,
        liveOnly: true,
      });
      await finalizeMerge(drizzleTx, {
        entity,
        // SAFETY: an entity table's declared `id` and `deletedAt` columns.
        table: table as Parameters<typeof finalizeMerge>[1]["table"],
        keepId: keep,
        loserIds: losers,
        removal: "soft",
        actor,
      });
    });
  };
}

const isRemovable = (entity: string | null): entity is RemovableEntity =>
  entity !== null && isShortcodeEntity(entity) && isAuditableEntity(entity);

/**
 * Merge two records of one table inside an apply transaction. `decision`
 * merges a member's `same`. `proof` merges without asking only in ADR 0029's
 * one case: a unique complete payment match, and the absorbed record was
 * created by Cubby and carries no decision; any other case returns the reason
 * and the caller leaves an identity gap. The older record survives.
 *
 * Ownership settles in the same transaction: the survivor's owning scope
 * owns the record. When the absorbed record belonged to another scope, that
 * scope's `RecordKey` rows repoint to the survivor and stop writing it, the
 * scope is Ended and runs as the survivor's scope from then on, and its
 * evidence bindings move to the survivor's event, so later evidence dirties
 * the survivor.
 */
export async function mergeRecords(
  tx: Database,
  registry: KernelRegistry,
  merge: {
    target: ColumnRef;
    a: string;
    b: string;
    basis: "proof" | "decision";
    keepId?: string;
    actor?: ActorContext;
  },
): Promise<MergeVerdict> {
  if (
    merge.keepId &&
    (merge.basis !== "decision" || ![merge.a, merge.b].includes(merge.keepId))
  )
    throw new KernelContractError(
      "Only a member identity decision can name one of its records as survivor",
    );
  const { target } = merge;
  const port =
    target.merge ??
    (isRemovable(target.entity)
      ? entityMerge(target.entity, target.table)
      : null);
  if (!port)
    throw new KernelContractError(`${target.name} declares no merge policy`);
  const q = repositoryQueries(tx);
  const entity = target.entity ?? target.name;
  const createdAt = getTableColumns(target.table).createdAt;
  const rows = await q
    .select({
      id: sql<string>`${idColumn(target.table)}::text`,
      created: createdAt
        ? sql<string>`to_char(${createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
        : sql<string>`''`,
    })
    .from(target.table)
    .where(
      and(
        inArray(idColumn(target.table), [merge.a, merge.b]),
        getTableColumns(target.table).deletedAt
          ? isNull(getTableColumns(target.table).deletedAt!)
          : undefined,
      ),
    );
  if (rows.length !== 2) return { merged: false, reason: "unknown-record" };
  const [first] = [...rows].sort((x, y) =>
    x.created === y.created
      ? x.id < y.id
        ? -1
        : 1
      : x.created < y.created
        ? -1
        : 1,
  );
  const keepId = merge.keepId ?? first!.id;
  const loserId = rows.find((row) => row.id !== keepId)!.id;
  if (merge.basis === "proof") {
    const [minted] = await q
      .select({ minted: sql<boolean>`bool_or(${recordKey.minted})` })
      .from(recordKey)
      .where(
        and(eq(recordKey.entity, entity), eq(recordKey.entityId, loserId)),
      );
    if (!minted?.minted) return { merged: false, reason: "not-minted" };
    const decided = await q.execute<{ channel: string }>(sql`
      SELECT DISTINCT channel FROM "Decision"
      WHERE subject = ${recordSubject(entity, loserId)} OR other = ${recordSubject(entity, loserId)}
      ORDER BY channel`);
    if (decided.rows.length)
      return {
        merged: false,
        reason: "decided",
        channels: decided.rows.map((row) => decisionChannel.parse(row.channel)),
      };
  }
  const ownersOf = (id: string) =>
    q
      .select({ kind: recordKey.scopeKind, key: recordKey.scopeKey })
      .from(recordKey)
      .where(
        and(
          eq(recordKey.entity, entity),
          eq(recordKey.entityId, id),
          isNull(recordKey.mergedAt),
        ),
      );
  const [survivorOwners, absorbedOwners] = await Promise.all([
    ownersOf(keepId),
    ownersOf(loserId),
  ]);
  const merged = () =>
    q
      .select()
      .from(target.table)
      .where(inArray(idColumn(target.table), [keepId, loserId]));
  // The port may change either record's indexed values (a fold carries the
  // absorbed metadata; the loser is removed), so both memberships are raised
  // before and after it.
  const before: ColumnValues[] = await merged();
  await port(tx, {
    keepId,
    loserIds: [loserId],
    actor: merge.actor ?? systemActor(),
  });
  const after: ColumnValues[] = await merged();

  const survivor = survivorOwners[0];
  const foreign = survivor
    ? absorbedOwners.filter(
        (owner) => owner.kind !== survivor.kind || owner.key !== survivor.key,
      )
    : [];
  const keys = [
    tableKey(target.name),
    rowKey(target.name, keepId),
    rowKey(target.name, loserId),
    decisionKey(recordSubject(entity, keepId)),
    decisionKey(recordSubject(entity, loserId)),
    ownerKey(entity, keepId),
    ownerKey(entity, loserId),
    ...before.flatMap((row) => rowIndexKeys(registry, target.name, row)),
    ...(await reindexRows(q, registry, target.name, [keepId, loserId], after)),
  ];
  const scopes = new Map<string, ScopeRef>();
  for (const owner of [...survivorOwners, ...absorbedOwners])
    scopes.set(`${owner.kind}\u0000${owner.key}`, owner);
  // Same-scope (or unowned survivor) rows simply follow the survivor. Every
  // RecordKey row this merge rewrites raises its record's and its scope's
  // owner keys.
  const ownerColumns = {
    scopeKind: recordKey.scopeKind,
    scopeKey: recordKey.scopeKey,
    entity: recordKey.entity,
    entityId: recordKey.entityId,
  };
  const followed = await q
    .update(recordKey)
    .set({ entityId: keepId })
    .where(
      and(
        eq(recordKey.entity, entity),
        eq(recordKey.entityId, loserId),
        foreign.length
          ? sql`NOT (${recordKey.scopeKind}, ${recordKey.scopeKey}) IN (SELECT f.kind, f.key FROM jsonb_to_recordset(${JSON.stringify(foreign)}::jsonb) AS f(kind text, key text))`
          : undefined,
      ),
    )
    .returning(ownerColumns);
  keys.push(...recordOwnerKeys(followed));
  for (const owner of foreign) {
    keys.push(
      ...recordOwnerKeys(
        await q
          .update(recordKey)
          .set({ entityId: keepId, mergedAt: new Date() })
          .where(
            and(
              eq(recordKey.entity, entity),
              eq(recordKey.entityId, loserId),
              eq(recordKey.scopeKind, owner.kind),
              eq(recordKey.scopeKey, owner.key),
            ),
          )
          .returning(ownerColumns),
      ),
    );
    const remaining = await q
      .select({ id: recordKey.entityId })
      .from(recordKey)
      .where(
        and(
          eq(recordKey.scopeKind, owner.kind),
          eq(recordKey.scopeKey, owner.key),
          eq(recordKey.entity, entity),
          isNull(recordKey.mergedAt),
          isNull(recordKey.rejectedAt),
        ),
      );
    // A grouped accepted scope can still own another primary record. Its
    // surviving records keep their owner and the absorbed key stays rejected.
    if (remaining.length) continue;
    const movedOwners = await q.execute<{
      entity: string;
      entityId: string;
    }>(sql`
      UPDATE "RecordKey" child SET "scopeKind" = ${survivor!.kind}, "scopeKey" = ${survivor!.key},
        "naturalKey" = CASE WHEN EXISTS (
          SELECT 1 FROM "RecordKey" existing WHERE existing."scopeKind" = ${survivor!.kind} AND existing."scopeKey" = ${survivor!.key}
          AND existing.entity = child.entity AND existing."naturalKey" = child."naturalKey"
        ) THEN 'merged:' || ${owner.key} || ':' || child."naturalKey" ELSE child."naturalKey" END
      WHERE child."scopeKind" = ${owner.kind} AND child."scopeKey" = ${owner.key} AND child."mergedAt" IS NULL
      RETURNING child.entity, child."entityId"`);
    for (const row of movedOwners.rows)
      keys.push(ownerKey(row.entity, row.entityId));
    if (movedOwners.rows.length)
      keys.push(scopeOwnerKey(owner), scopeOwnerKey(survivor!));
    // Retarget the event below, retaining the emitting scope's ownership.
    // Transferring ownership would let the survivor's next desired-binding
    // set remove absorbed evidence it reads but does not itself derive.
    const reconciler = registry.reconcilers.get(owner.kind);
    await q.execute(sql`
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "mergedIntoKey", "reconciledAt")
      VALUES (${owner.kind}, ${owner.key}, ${reconciler?.version ?? 0}, ${reconciler?.rules ?? ""},
        ${STAGE.ended}, ${survivor!.key}, now())
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET
        stage = excluded.stage, "mergedIntoKey" = excluded."mergedIntoKey",
        gaps = '[]'::jsonb, "nextActor" = NULL, "firstGap" = NULL,
        "reconciliationBasis" = NULL`);
    const moved = await q.execute<{ factKind: string; factId: string }>(sql`
      UPDATE "EvidenceBinding" SET "eventKey" = ${survivor!.key}
      WHERE "eventKey" = ${owner.key}
      RETURNING "factKind", "factId"`);
    keys.push(bindingEventKey(owner.key), bindingEventKey(survivor!.key));
    for (const fact of moved.rows)
      keys.push(bindingFactKey({ kind: fact.factKind, id: fact.factId }));
  }
  const consumers = workItemConsumers(registry);
  await syncWorkItemsForScopes(
    q,
    [
      ...scopes.values(),
      ...(entity === "purchase"
        ? [
            { kind: "purchaseEvent", key: `work:purchase:${keepId}` },
            { kind: "purchaseEvent", key: `work:purchase:${loserId}` },
          ]
        : []),
    ],
    consumers,
  );
  await syncWorkItemsForEntities(q, [keepId, loserId], consumers);
  return { merged: true, keepId, loserId, keys, scopes: [...scopes.values()] };
}

/** Rejection retains its first timestamp and always returns its owners, including on replay. */
export async function markRejected(
  q: Q,
  entity: string,
  entityId: string,
): Promise<ScopeRef[]> {
  const result = await q.execute<{ kind: string; key: string }>(sql`
    WITH rejected AS (
      UPDATE ${recordKey} SET "rejectedAt" = now()
      WHERE ${recordKey.entity} = ${entity} AND ${recordKey.entityId} = ${entityId}::uuid
        AND ${recordKey.rejectedAt} IS NULL
      RETURNING "scopeKind", "scopeKey"
    )
    SELECT ${recordKey.scopeKind} AS kind, ${recordKey.scopeKey} AS key
    FROM ${recordKey}
    WHERE ${recordKey.entity} = ${entity} AND ${recordKey.entityId} = ${entityId}::uuid`);
  await syncWorkItemsForScopes(q, [
    ...result.rows,
    ...(entity === "purchase"
      ? [{ kind: "purchaseEvent", key: `work:purchase:${entityId}` }]
      : []),
  ]);
  return result.rows;
}

/** Clear a rejection: the record may be created again from its evidence. */
export async function clearRejected(
  q: Q,
  entity: string,
  entityId: string,
): Promise<ScopeRef[]> {
  const rows = await q
    .update(recordKey)
    .set({ rejectedAt: null })
    .where(and(eq(recordKey.entity, entity), eq(recordKey.entityId, entityId)))
    .returning({
      scopeKind: recordKey.scopeKind,
      scopeKey: recordKey.scopeKey,
    });
  const scopes = rows.map((row) => ({
    kind: row.scopeKind,
    key: row.scopeKey,
  }));
  await syncWorkItemsForScopes(q, [
    ...scopes,
    ...(entity === "purchase"
      ? [{ kind: "purchaseEvent", key: `work:purchase:${entityId}` }]
      : []),
  ]);
  return scopes;
}
