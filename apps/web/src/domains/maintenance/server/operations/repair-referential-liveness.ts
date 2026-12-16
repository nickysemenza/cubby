import type { ActorContext } from "@cubby/schemas/context";
import type { OperationDisposition } from "@cubby/schemas/entity-integrity";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  repairReferentialLivenessInputSchema,
  repairReferentialLivenessOutSchema,
  type RepairReferentialLivenessInput,
  type RepairReferentialLivenessOut,
} from "@cubby/schemas/maintenance";
import { and, getTableName, inArray, isNotNull } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransactionOn } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import {
  DECLARED_EDGE_DELETE_HOOKS,
  DECLARED_EDGE_DELETE_POLICIES,
} from "~/server/generated/declared-edges.gen";
import {
  findEligibleReferentialLivenessRepairs,
  findViolatingTargetIdsForEdges,
} from "~/server/generic/problems/repo/detectors-integrity";
import type { RemovableEntity } from "~/server/generic/removal/repo/core";
import { removeDeclaredChildren } from "~/server/generic/removal/repo/dispositions";
import {
  SHORTCODE_TABLE,
  type ShortcodeTable,
} from "~/server/generic/shortcode/repo/shortcode-utils";

type CascadeEntity = RemovableEntity &
  keyof typeof DECLARED_EDGE_DELETE_POLICIES;

const SHORTCODE_TABLE_NAMES: ReadonlySet<string> = new Set(
  Object.values(SHORTCODE_TABLE).map((table) => getTableName(table)),
);

const edgeSourceTable = (edgeKey: string): string => {
  const dot = edgeKey.indexOf(".");
  const raw = dot >= 0 ? edgeKey.slice(0, dot) : edgeKey;
  const bracket = raw.indexOf("[");
  return bracket >= 0 ? raw.slice(0, bracket) : raw;
};

const policyEntriesFor = (
  entity: CascadeEntity,
): readonly [string, OperationDisposition][] =>
  Object.entries(DECLARED_EDGE_DELETE_POLICIES[entity]);

const hasUnsafeCascadeSideEffects = (entity: CascadeEntity): boolean => {
  const ownTable = entityManifest[entity].dbTable;
  for (const [edgeKey, disposition] of policyEntriesFor(entity)) {
    if (
      disposition.effect !== "soft-delete" &&
      disposition.effect !== "hard-delete"
    ) {
      continue;
    }
    const sourceTable = edgeSourceTable(edgeKey);
    if (sourceTable === ownTable) continue;
    // EntityAttachment requires post-commit Image/R2 reaping; shortcode entity
    // tables require SearchDocument tombstoning and entity-level delete audit.
    if (
      sourceTable === "EntityAttachment" ||
      SHORTCODE_TABLE_NAMES.has(sourceTable)
    ) {
      return true;
    }
  }
  return false;
};

const isDeclaredCascadeEntity = (entity: string): entity is CascadeEntity => {
  if (
    !Object.prototype.hasOwnProperty.call(
      DECLARED_EDGE_DELETE_POLICIES,
      entity,
    ) ||
    Object.prototype.hasOwnProperty.call(DECLARED_EDGE_DELETE_HOOKS, entity) ||
    !Object.prototype.hasOwnProperty.call(SHORTCODE_TABLE, entity)
  ) {
    return false;
  }
  // SAFETY: verified membership in both DECLARED_EDGE_DELETE_POLICIES and SHORTCODE_TABLE above.
  return !hasUnsafeCascadeSideEffects(entity as CascadeEntity);
};

const dispositionForEdge = (
  entity: CascadeEntity,
  edgeKey: string,
): OperationDisposition | undefined =>
  policyEntriesFor(entity).find(([key]) => key === edgeKey)?.[1];

const isRepairableEdge = (
  targetEntity: string,
  sourceTable: string,
  edgeKey: string,
): targetEntity is CascadeEntity => {
  if (!isDeclaredCascadeEntity(targetEntity)) return false;
  const disposition = dispositionForEdge(targetEntity, edgeKey);
  const targetTable = entityManifest[targetEntity].dbTable;
  return (
    (disposition?.effect === "soft-delete" ||
      disposition?.effect === "hard-delete") &&
    sourceTable !== targetTable
  );
};

const nonCascadeEdgeKeysFor = (entity: CascadeEntity): string[] => {
  const ownTable = entityManifest[entity].dbTable;
  return policyEntriesFor(entity)
    .filter(([edgeKey, disposition]) => {
      const sourceTable = edgeSourceTable(edgeKey);
      return !(
        (disposition.effect === "soft-delete" ||
          disposition.effect === "hard-delete") &&
        sourceTable !== ownTable
      );
    })
    .map(([edgeKey]) => edgeKey);
};

async function scanRepairable(db: Database) {
  const plan = await findEligibleReferentialLivenessRepairs(
    db,
    isRepairableEdge,
  );

  const repairableByEntity = new Map<
    CascadeEntity,
    { parentIds: Set<string>; edgeKeys: Set<string>; rowCount: number }
  >();

  for (const row of plan.eligibleBatch) {
    if (!isDeclaredCascadeEntity(row.targetEntity)) continue;
    let bucket = repairableByEntity.get(row.targetEntity);
    if (!bucket) {
      bucket = {
        parentIds: new Set(),
        edgeKeys: new Set(),
        rowCount: 0,
      };
      repairableByEntity.set(row.targetEntity, bucket);
    }
    bucket.parentIds.add(row.targetId);
    bucket.edgeKeys.add(row.edgeKey);
    bucket.rowCount += 1;
  }

  const byEntity = [...repairableByEntity.entries()]
    .map(([entity, entry]) => ({
      entity,
      edgeKeys: [...entry.edgeKeys].sort(),
      parentCount: entry.parentIds.size,
      rowCount: entry.rowCount,
    }))
    .sort((a, b) => a.entity.localeCompare(b.entity));

  return {
    counts: {
      total: plan.totalViolations,
      repairable: plan.eligibleTotal,
      manualRequired: Math.max(0, plan.totalViolations - plan.eligibleTotal),
    },
    scanned: plan.totalViolations,
    repairable: plan.eligibleBatch.length,
    repairableByEntity,
    byEntity,
  };
}

async function removeChildrenForEntity<E extends CascadeEntity>(
  txDb: Database,
  tx: DrizzleTransaction,
  entity: E,
  parentIds: readonly string[],
): Promise<number> {
  const own: ShortcodeTable = SHORTCODE_TABLE[entity];
  if (!own.deletedAt || parentIds.length === 0) return 0;
  const requested = parentIds.map((id) => parseEntityId(entity, id));
  const locked = await tx
    .select({ id: own.id })
    .from(own)
    .where(and(inArray(own.id, requested), isNotNull(own.deletedAt)))
    .orderBy(own.id)
    .for("update");
  const stillDeletedIds = locked.map((row) =>
    parseEntityId(entity, String(row.id)),
  );
  if (stillDeletedIds.length === 0) return 0;
  const blocked = await findViolatingTargetIdsForEdges(
    txDb,
    entity,
    nonCascadeEdgeKeysFor(entity),
    stillDeletedIds,
  );
  const safeIds = stillDeletedIds.filter((id) => !blocked.has(id));
  if (safeIds.length === 0) return 0;
  await removeDeclaredChildren(tx, {
    entity,
    policy: DECLARED_EDGE_DELETE_POLICIES[entity],
    ids: safeIds,
  });
  return safeIds.length;
}

export async function repairReferentialLiveness(
  db: Database,
  actor: ActorContext,
  rawInput: RepairReferentialLivenessInput,
): Promise<RepairReferentialLivenessOut> {
  requireMemberControl(actor);
  const { dryRun } = repairReferentialLivenessInputSchema.parse(rawInput);

  if (dryRun) {
    const scan = await scanRepairable(db);
    return repairReferentialLivenessOutSchema.parse({
      dryRun: true,
      scanned: scan.scanned,
      repairable: scan.repairable,
      repairedParents: 0,
      resolvedViolations: 0,
      manualRequired: scan.counts.manualRequired,
      remaining: scan.counts.total,
      remainingRepairable: scan.counts.repairable,
      byEntity: scan.byEntity,
    });
  }

  return withMoneyLock(db, async (txDb) => {
    const scan = await scanRepairable(txDb);
    if (scan.repairableByEntity.size === 0) {
      return repairReferentialLivenessOutSchema.parse({
        dryRun: false,
        scanned: scan.scanned,
        repairable: scan.repairable,
        repairedParents: 0,
        resolvedViolations: 0,
        manualRequired: scan.counts.manualRequired,
        remaining: scan.counts.total,
        remainingRepairable: scan.counts.repairable,
        byEntity: scan.byEntity,
      });
    }

    let repairedParents = 0;
    await withTransactionOn(txDb, async (tx) => {
      for (const [entity, entry] of scan.repairableByEntity) {
        repairedParents += await removeChildrenForEntity(txDb, tx, entity, [
          ...entry.parentIds,
        ]);
      }
    });

    const afterScan = await scanRepairable(txDb);
    return repairReferentialLivenessOutSchema.parse({
      dryRun: false,
      scanned: scan.scanned,
      repairable: scan.repairable,
      repairedParents,
      resolvedViolations: Math.max(
        0,
        scan.counts.total - afterScan.counts.total,
      ),
      manualRequired: afterScan.counts.manualRequired,
      remaining: afterScan.counts.total,
      remainingRepairable: afterScan.counts.repairable,
      byEntity: scan.byEntity,
    });
  });
}
