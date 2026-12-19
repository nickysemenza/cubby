import type { ActorContext } from "@cubby/schemas/context";
/**
 * Shared merge mechanics. Finalization keeps row removal and embedding/audit
 * cascade in one transaction; removal order remains caller-controlled because
 * partial unique indexes make it load-bearing.
 */
import type { Entity } from "@cubby/schemas/entity";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { EntityId } from "@cubby/schemas/identifiers";
import {
  type AnyColumn,
  and,
  getColumnTable,
  getTableColumns,
  getTableName,
  inArray,
} from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { uniq } from "es-toolkit";

import type { Database, DrizzleTransaction } from "~/server/db";
import type { IncomingEdge } from "~/server/db/entity-incoming-edges";
import type { IncomingEdgeKey } from "~/server/db/entity-incoming-edges";
import { INCOMING_EDGES } from "~/server/db/entity-incoming-edges";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  loadPurchaseOrderIdentityGuard,
  loadShipmentIdentityGuard,
} from "~/server/entity-kernel/plugins";
import { recordMergeRedirects } from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import type { AuditEntryInput } from "~/server/generic/audit-log/repo/audit-log";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { parseLinkEdgeKey } from "~/server/generic/entity-links/repo/entity-links";
import type { RemovableEntity } from "~/server/generic/removal/repo/core";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import { assertNoOrdinaryReferences } from "~/server/generic/removal/repo/ordinary-reference-guard";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-utils";

/** Preserve original text in keeper/donor order, deduplicating only exact note values. */
export { mergeNotes } from "~/server/lib/merge-notes";

/**
 * The survivor a merge preview suggests: the candidate with the most
 * connections (the fewest edges to repoint), then the oldest, then the
 * lowest code, so one selection always suggests the same record.
 */
export const suggestMergeSurvivor = <
  C extends { id: string; connectionCount: number; createdAt: string },
>(
  candidates: readonly C[],
): C | undefined =>
  [...candidates].sort(
    (left, right) =>
      right.connectionCount - left.connectionCount ||
      Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
      left.id.localeCompare(right.id),
  )[0];

type MergeableTable = PgTable & { id: PgColumn; deletedAt: PgColumn };

type MergeAuditChanges = Record<string, { from: unknown; to: unknown }>;

const requireResolvedId = <E extends ShortcodeEntity>(
  id: EntityId<E> | undefined,
  code: string,
): EntityId<E> => {
  if (id === undefined) {
    throw new Error(`Resolved merge target disappeared for ${code}`);
  }
  return id;
};

/** Refuse self-merge instead of silently filtering the keeper from losers. */
export const assertDistinctMergeTargets = (
  entity: Entity,
  keepId: string,
  mergeIds: readonly string[],
): void => {
  if (!mergeIds.includes(keepId)) return;
  throw createAppError(
    "MERGE_SELF_REFERENCE",
    `Cannot merge a ${entity} into itself: keepId is also named in mergeIds.`,
  );
};

/** Resolve live targets, rejecting self-reference and every missing code. */
export const resolveMergeTargets = async <E extends ShortcodeEntity>(
  db: Database,
  args: {
    entity: E;
    keepId: string;
    mergeIds: readonly string[];
  },
): Promise<{ keepId: EntityId<E>; loserIds: EntityId<E>[] }> => {
  assertDistinctMergeTargets(args.entity, args.keepId, args.mergeIds);
  const codes = uniq([args.keepId, ...args.mergeIds]);
  const ids = await resolveAllOrThrow(db, args.entity, codes);
  const byCode = new Map<string, EntityId<E>>(
    codes.map((code, i) => {
      const pair: [string, EntityId<E>] = [
        code,
        requireResolvedId(ids[i], code),
      ];
      return pair;
    }),
  );
  const keepId = requireResolvedId(byCode.get(args.keepId), args.keepId);
  const loserIds = uniq(
    args.mergeIds.map((code) => requireResolvedId(byCode.get(code), code)),
  );
  return { keepId, loserIds };
};

/** Derive the column from the declared edge key so callers cannot miswire it. */
const edgeColumn = <E extends Entity>(
  entity: E,
  edgeKey: IncomingEdgeKey<E>,
): AnyColumn => {
  const edges: Readonly<Record<string, IncomingEdge>> = INCOMING_EDGES[entity];
  const edge = Object.entries(edges).find(([key]) => key === edgeKey)?.[1];
  if (!edge) {
    throw new Error(`No incoming edge ${String(edgeKey)} on ${entity}`);
  }
  return edge.column;
};

/**
 * `liveOnly` is explicit: hard deletes must repoint tombstones too, while
 * collision-folding merges must not revive rows soft-deleted to vacate a slot.
 */
export const repointEdge = async <E extends Entity>(
  tx: DrizzleTransaction,
  entity: E,
  edgeKey: IncomingEdgeKey<E>,
  args: { from: readonly string[]; to: string; liveOnly: boolean },
): Promise<string[]> => {
  if (args.from.length === 0) return [];
  // A link end shares its column with every other link kind and resolves
  // collisions by its declaration, which a plain column repoint cannot do.
  if (parseLinkEdgeKey(String(edgeKey)))
    throw new Error(`${String(edgeKey)} repoints through repointLinkEnd`);
  const column = edgeColumn(entity, edgeKey);
  // SAFETY: Every incoming-edge column is declared on a PostgreSQL table with
  // the `id` and `deletedAt` columns required by merge operations.
  const table = getColumnTable<MergeableTable>(column);
  const columns = getTableColumns(table);
  const property = Object.entries(columns).find(
    ([, candidate]) => candidate === column,
  )?.[0];
  if (!property) {
    throw new Error(
      `Could not resolve a column property for ${String(edgeKey)}`,
    );
  }

  const conditions = [inArray(column, [...args.from])];
  if (args.liveOnly) conditions.push(notDeleted(table));

  const where = and(...conditions);
  const tableName = getTableName(table);
  const repointPatch = { [property]: args.to };
  const shipmentGuard =
    tableName === "Shipment" || tableName === "ShipmentObservation"
      ? await loadShipmentIdentityGuard()
      : null;
  const preparedShipment =
    tableName === "Shipment" &&
    shipmentGuard &&
    shipmentGuard.shipmentPatchTouchesIdentity(repointPatch)
      ? await shipmentGuard.prepareShipmentRowsWriteGuard(tx, {
          op: "update",
          where,
          patch: repointPatch,
        })
      : null;
  const preparedObservation =
    tableName === "ShipmentObservation" &&
    shipmentGuard &&
    shipmentGuard.shipmentObservationPatchTouchesIdentity(repointPatch)
      ? await shipmentGuard.prepareShipmentObservationRowsWriteGuard(tx, {
          op: "update",
          where,
          patch: repointPatch,
        })
      : null;

  const guardedCapture = preparedShipment?.guarded
    ? {
        tableLabel: "Shipment" as const,
        capturedIds: preparedShipment.capturedIds,
      }
    : preparedObservation?.guarded
      ? {
          tableLabel: "ShipmentObservation" as const,
          capturedIds: preparedObservation.capturedIds,
        }
      : null;
  const effectiveWhere = guardedCapture
    ? inArray(table.id, guardedCapture.capturedIds)
    : where;
  const rows =
    guardedCapture && guardedCapture.capturedIds.length === 0
      ? []
      : await tx
          .update(table)
          .set(repointPatch)
          .where(effectiveWhere)
          .returning({ id: table.id });
  const movedIds = rows.map((row) => String(row.id));
  if (guardedCapture && shipmentGuard) {
    shipmentGuard.assertMutatedIdsWithinCaptured(
      guardedCapture.capturedIds,
      movedIds,
      guardedCapture.tableLabel,
    );
  }
  if (preparedShipment && shipmentGuard && preparedShipment.changedIds.length) {
    await shipmentGuard.finalizeShipmentRowsWriteGuard(tx, {
      changedIds: preparedShipment.changedIds,
      syncIds: preparedShipment.syncIds,
      validateIds: preparedShipment.validateIds,
      syncTrackingKeys: preparedShipment.trackingKeysChanged,
      validate: true,
    });
  }
  if (
    preparedObservation &&
    shipmentGuard &&
    preparedObservation.affectedShipmentIds.length
  ) {
    await shipmentGuard.finalizeShipmentObservationRowsWriteGuard(
      tx,
      preparedObservation.affectedShipmentIds,
    );
  }
  if (
    getTableName(table) === "Purchase" &&
    movedIds.length > 0 &&
    (property === "vendorId" ||
      property === "orderId" ||
      property === "deletedAt")
  ) {
    const { deferPurchaseVendorOrderIdentity } =
      await loadPurchaseOrderIdentityGuard();
    await deferPurchaseVendorOrderIdentity(
      tx,
      movedIds.map((purchaseId) => ({
        purchaseId,
        baseline: { kind: "update", before: null },
      })),
    );
  }
  return movedIds;
};

/**
 * Removes losers and cascades embeddings/audit atomically. `removed` comes from
 * `returning()`, not requested IDs, because callers may pre-delete collisions.
 */
export const finalizeMerge = async <E extends RemovableEntity>(
  tx: DrizzleTransaction,
  args: {
    entity: E;
    table: MergeableTable;
    keepId: EntityId<E>;
    loserIds: readonly EntityId<E>[];
    /** `hard` is `mergeIngredients` only; every other merge soft-deletes. */
    removal: "soft" | "hard";
    /** Omit for a merge with no actor context (`mergeIngredients`). */
    actor?: ActorContext;
    /** Recorded on the survivor's `update` entry. No entry is written when empty. */
    survivorChanges?: MergeAuditChanges;
  },
): Promise<{ removed: number }> => {
  const { entity, table, keepId, loserIds, removal, actor } = args;
  if (loserIds.length === 0) return { removed: 0 };
  const ids = [...loserIds];
  await assertNoOrdinaryReferences(tx, entity, ids);
  // Field, Email link and import finding projections follow the survivor; a
  // duplicate open finding is retired there, never deleted.

  // The row removal stays here rather than moving into `cascadeRemoval`:
  // removal differs per entity (soft for products/purchases/vendors, hard for
  // ingredients) and its position relative to a caller's own writes can be
  // load-bearing when a partial unique index is involved. Only the tail —
  // cascade plus delete entries — is shared.
  // Every merge caller enters the household gate before its first row lock;
  // re-entering here refuses a caller that did not, rather than reporting
  // the tombstones out of gate order.
  await enterRemovalGate(tx);
  const removedAt = new Date();
  const tableName = getTableName(table);
  const shipmentGuard =
    tableName === "Shipment" ? await loadShipmentIdentityGuard() : null;
  const preparedShipment =
    tableName === "Shipment" && shipmentGuard
      ? await shipmentGuard.prepareShipmentRowsWriteGuard(
          tx,
          removal === "hard"
            ? { op: "delete", where: inArray(table.id, ids) }
            : {
                op: "update",
                where: and(inArray(table.id, ids), notDeleted(table)),
                patch: { deletedAt: removedAt },
              },
        )
      : null;
  // SAFETY: returning() without a selection yields whole rows of this table.
  const removedRows = (
    preparedShipment?.guarded && preparedShipment.capturedIds.length === 0
      ? []
      : removal === "hard"
        ? await tx
            .delete(table)
            .where(
              preparedShipment?.guarded
                ? inArray(table.id, preparedShipment.capturedIds)
                : inArray(table.id, ids),
            )
            .returning()
        : await tx
            .update(table)
            .set({ deletedAt: removedAt })
            .where(
              preparedShipment?.guarded
                ? inArray(table.id, preparedShipment.capturedIds)
                : and(inArray(table.id, ids), notDeleted(table)),
            )
            .returning()
  ) as Record<string, unknown>[];
  if (preparedShipment?.guarded && shipmentGuard) {
    shipmentGuard.assertMutatedIdsWithinCaptured(
      preparedShipment.capturedIds,
      removedRows.map((row) => String(row.id)),
      "Shipment",
    );
  }
  if (preparedShipment && shipmentGuard && preparedShipment.changedIds.length) {
    await shipmentGuard.finalizeShipmentRowsWriteGuard(tx, {
      changedIds: preparedShipment.changedIds,
      syncIds: preparedShipment.syncIds,
      validateIds: preparedShipment.validateIds,
      syncTrackingKeys: preparedShipment.trackingKeysChanged,
      validate: removal !== "hard",
    });
  }

  // Old loser codes keep resolving (to the survivor) for reads; mutations
  // through them are refused. See ADR 0006.
  await recordMergeRedirects(
    tx,
    keepId,
    removedRows.map((row) => String(row.id)),
  );

  // A merge with no actor context (`mergeIngredients`) still has to cascade, so
  // the entries go to a local buffer that is only flushed when there IS one.
  // That is the one difference from every other removal path — and the reason
  // `cascadeRemoval`'s audit sink is mandatory rather than optional.
  const entries: AuditEntryInput[] = [];
  const survivorChanges = args.survivorChanges ?? {};
  if (actor && Object.keys(survivorChanges).length > 0) {
    entries.push({
      entityKind: entity,
      entityId: keepId,
      action: "update",
      changes: survivorChanges,
    });
  }
  // A reconciler reads the losers by row and read index; their tombstones
  // raise those keys with the rows before the removal.
  await cascadeRemoval(tx, {
    entity,
    ids,
    audit: { into: entries },
    removed:
      removal === "hard"
        ? removedRows
        : removedRows.map((row) => ({ ...row, deletedAt: null })),
  });
  if (actor) await logAuditEntries(tx, actor, entries);
  return { removed: removedRows.length };
};

/** Repoint all declared edges, then soft-delete the donors and audit the merge. */
export async function mergeByPolicy<E extends RemovableEntity>(
  tx: DrizzleTransaction,
  args: {
    entity: E;
    keepId: EntityId<E>;
    loserIds: readonly EntityId<E>[];
    actor: ActorContext;
    survivorChanges?: MergeAuditChanges;
  },
): Promise<{ removed: number; repointed: Record<string, number> }> {
  const repointed = await applyMergePolicy(tx, { ...args, liveOnly: false });
  const { removed } = await finalizeMerge(tx, {
    ...args,
    table: SHORTCODE_TABLE[args.entity],
    removal: "soft",
    survivorChanges: {
      mergedFrom: { from: null, to: args.loserIds },
      ...args.survivorChanges,
    },
  });
  return { removed, repointed };
}
