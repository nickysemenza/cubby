import type { ActorContext } from "@cubby/schemas/context";
import type { DuplicateDisplayFact } from "@cubby/schemas/duplicates";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";

import type { Database } from "~/server/db/database";

import type {
  DuplicateCandidateBase,
  DuplicateDetector,
  DuplicateEvidenceItem,
} from "./core";

/** Set-based display projection for one record participating in a duplicate row. */
export type DuplicateMemberDisplay = {
  readonly id: string;
  readonly shortcode: string;
  readonly label: string | null;
  readonly facts: readonly DuplicateDisplayFact[];
  /** Optional connection weight and creation timestamp for default survivor suggestion. */
  readonly connectionCount?: number;
  readonly createdAt?: string;
};

/** Input passed to a registered type's merge hook once merging is enabled. */
export type DuplicateMergeHookInput<Id extends string = string> = {
  readonly targetId: Id;
  readonly targetShortcode: string;
  readonly donorIds: readonly Id[];
  readonly donorShortcodes: readonly string[];
  readonly actor: ActorContext;
};

/** Result returned by a registered type's merge hook. */
export type DuplicateMergeHookResult = {
  readonly receiptId: string;
  readonly survivor: {
    readonly shortcode: string;
    readonly label: string | null;
  };
};

/**
 * One entity type's complete registration into the shared Likely duplicates
 * subsystem. Adding a new entity type requires only declaring one entry and
 * registering it; shared sweep, read, and answer code never branches on entity.
 */
type DuplicateTypeEntry<
  E extends ShortcodeEntity = ShortcodeEntity,
  Candidate extends DuplicateCandidateBase<Id> = DuplicateCandidateBase<never>,
  Evidence extends DuplicateEvidenceItem = DuplicateEvidenceItem,
  Id extends string = string,
> = {
  readonly entity: E;
  /** Group heading shown in `duplicates.list` (for example, "Stores"). */
  readonly label: string;
  /** Singular noun used in generic question prompts (for example, "Store"). */
  readonly singularLabel: string;
  /** Whether background sweeps and targeted writes run for this type. */
  readonly active: boolean;
  /** Maximum open rows allowed at one time for this type. */
  readonly volumeBudget: number;
  readonly detector: DuplicateDetector<E, Candidate, Evidence, Id>;
  /** Set-based loader for member shortcodes, labels, and declared display facts. */
  readonly loadDisplay: (
    db: Database,
    ids: readonly Id[],
  ) => Promise<ReadonlyMap<Id, DuplicateMemberDisplay>>;
  /**
   * Optional per-type merge hook. Omitted until merge undo exists for the type;
   * `isMergeAvailable` is derived from its presence.
   */
  readonly merge?: (
    db: Database,
    input: DuplicateMergeHookInput<Id>,
  ) => Promise<DuplicateMergeHookResult>;
};

/**
 * Erased runtime view of a registered duplicate type entry for generic
 * iteration over heterogeneous entries without type-name branches.
 */
export type AnyDuplicateTypeEntry = {
  readonly entity: ShortcodeEntity;
  readonly label: string;
  readonly singularLabel: string;
  readonly active: boolean;
  readonly volumeBudget: number;
  readonly detector: DuplicateDetector<
    ShortcodeEntity,
    DuplicateCandidateBase<string>,
    DuplicateEvidenceItem,
    string
  >;
  readonly loadDisplay: (
    db: Database,
    ids: readonly string[],
  ) => Promise<ReadonlyMap<string, DuplicateMemberDisplay>>;
  /** Derived from whether `merge` is declared on the type entry. */
  readonly isMergeAvailable: boolean;
  readonly merge?: (
    db: Database,
    input: DuplicateMergeHookInput<string>,
  ) => Promise<DuplicateMergeHookResult>;
};

export type DuplicateTypeRegistry = {
  readonly entries: readonly AnyDuplicateTypeEntry[];
  readonly activeEntries: readonly AnyDuplicateTypeEntry[];
  readonly entities: readonly ShortcodeEntity[];
  readonly byEntity: ReadonlyMap<ShortcodeEntity, AnyDuplicateTypeEntry>;
  readonly get: (entity: ShortcodeEntity) => AnyDuplicateTypeEntry | undefined;
};

/**
 * Declare one entity type's entry for the shared Likely duplicates registry
 * with full per-entity type checking, erasing the entity-specific branded id
 * and candidate types at the registry boundary.
 */
export function defineDuplicateType<
  E extends ShortcodeEntity,
  Candidate extends DuplicateCandidateBase<Id>,
  Evidence extends DuplicateEvidenceItem,
  Id extends string,
>(
  entry: DuplicateTypeEntry<E, Candidate, Evidence, Id>,
): AnyDuplicateTypeEntry {
  // SAFETY: every generic call invokes `entry.loadDisplay` / `entry.merge`
  // exclusively with ids returned by `entry.detector` for the same entity.
  return {
    ...entry,
    isMergeAvailable: entry.merge !== undefined,
  } as unknown as AnyDuplicateTypeEntry;
}

/**
 * Assemble a registry of declared duplicate types keyed by entity.
 * Kept domain-free inside `server/generic/duplicates/` so composition roots
 * register domain entries without upward imports into `domains/`.
 */
export function createDuplicateTypeRegistry(
  entries: readonly AnyDuplicateTypeEntry[],
): DuplicateTypeRegistry {
  const byEntity = new Map<ShortcodeEntity, AnyDuplicateTypeEntry>();
  for (const entry of entries) {
    if (byEntity.has(entry.entity)) {
      throw new Error(
        `Duplicate type already registered for entity "${entry.entity}"`,
      );
    }
    if (!Number.isInteger(entry.volumeBudget) || entry.volumeBudget < 0) {
      throw new Error(
        `Invalid duplicate volumeBudget for entity "${entry.entity}": ${entry.volumeBudget}`,
      );
    }
    byEntity.set(entry.entity, entry);
  }
  return {
    entries,
    activeEntries: entries.filter((entry) => entry.active),
    entities: entries.map((entry) => entry.entity),
    byEntity,
    get: (entity) => byEntity.get(entity),
  };
}
