import type { Entity } from "@cubby/schemas/entity-core";

import type { DuplicateDetector } from "./core";

// SAFETY: heterogeneous detector values are keyed by their declared `entity`
// literal and narrowed back on lookup via the caller's tuple type.
type AnyDuplicateDetector = DuplicateDetector<Entity, never, never, string>;

/**
 * Assemble a read-only registry of declared duplicate detectors keyed by entity.
 * Kept domain-free inside `server/generic/duplicates/` so composition roots
 * (entity-kernel plugins, future Work sweeps) register domain detectors without
 * upward imports from `server/generic/` into `domains/`.
 */
export function createDuplicateDetectorRegistry<
  const Detectors extends readonly DuplicateDetector<
    Entity,
    never,
    never,
    never
  >[],
>(
  detectors: Detectors,
): {
  readonly byEntity: ReadonlyMap<Entity, Detectors[number]>;
  readonly entities: readonly Detectors[number]["entity"][];
  readonly get: <E extends Detectors[number]["entity"]>(
    entity: E,
  ) => Extract<Detectors[number], { readonly entity: E }>;
} {
  const byEntity = new Map<Entity, Detectors[number]>();
  for (const detector of detectors) {
    if (byEntity.has(detector.entity)) {
      throw new Error(
        `Duplicate detector already registered for entity "${detector.entity}"`,
      );
    }
    byEntity.set(detector.entity, detector);
  }
  return {
    byEntity,
    entities: detectors.map((detector) => detector.entity),
    get: <E extends Detectors[number]["entity"]>(entity: E) => {
      const found = byEntity.get(entity);
      if (!found) {
        throw new Error(`No duplicate detector registered for "${entity}"`);
      }
      return found as Extract<Detectors[number], { readonly entity: E }>;
    },
  };
}

export type { AnyDuplicateDetector };
