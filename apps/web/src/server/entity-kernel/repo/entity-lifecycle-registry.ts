import type { Entity } from "@cubby/schemas/entity";
import type { OperationDisposition } from "@cubby/schemas/entity-integrity";
import { entityManifest } from "@cubby/schemas/entity-manifest";

import {
  declaredPolicy,
  effectiveIncomingEdgePolicy,
} from "~/server/db/entity-incoming-edges";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import { generatedEntityKernelEntities } from "~/server/generated/entity-kernel-entities.gen";

export interface EntityLifecycleRegistryEntry {
  entity: Entity;
  operation: "delete" | "merge";
  policy: Record<string, OperationDisposition>;
}

const kernelEntities = new Set<string>(generatedEntityKernelEntities);
const policyCache = new Map<
  string,
  Record<string, OperationDisposition> | null
>();
let fullRegistryCache: EntityLifecycleRegistryEntry[] | null = null;

/**
 * Effective incoming-edge lifecycle policy for a single entity and operation,
 * derived directly from the manifest and declared edge policies without loading
 * any entity repository.
 */
export function getEntityLifecyclePolicy(
  entity: Entity,
  operation: "delete" | "merge",
): Record<string, OperationDisposition> | undefined {
  if (!kernelEntities.has(entity)) return undefined;
  const cacheKey = `${entity}:${operation}`;
  const cached = policyCache.get(cacheKey);
  if (cached !== undefined) return cached ?? undefined;
  // SAFETY: `kernelEntities` is populated from `generatedEntityKernelEntities`.
  const kernelEntity = entity as EntityKernelEntity;
  const ownership = entityManifest[kernelEntity].lifecycle;
  const enabled =
    operation === "delete"
      ? ownership.delete !== null
      : Boolean(ownership.merge);
  const policy = enabled
    ? effectiveIncomingEdgePolicy(
        kernelEntity,
        declaredPolicy(kernelEntity, operation),
      )
    : null;
  policyCache.set(cacheKey, policy);
  return policy ?? undefined;
}

/**
 * Full lifecycle policy registry across all kernel entities, assembled lazily
 * on demand for the entity-integrity catalog without importing repositories.
 */
export function getEntityLifecycleRegistry(): EntityLifecycleRegistryEntry[] {
  if (fullRegistryCache) return fullRegistryCache;
  fullRegistryCache = generatedEntityKernelEntities.flatMap((entity) => {
    const deletePolicy = getEntityLifecyclePolicy(entity, "delete");
    const mergePolicy = getEntityLifecyclePolicy(entity, "merge");
    return [
      ...(deletePolicy
        ? [{ entity, operation: "delete" as const, policy: deletePolicy }]
        : []),
      ...(mergePolicy
        ? [{ entity, operation: "merge" as const, policy: mergePolicy }]
        : []),
    ];
  });
  return fullRegistryCache;
}
