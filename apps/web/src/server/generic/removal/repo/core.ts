import type { ActorContext } from "@cubby/schemas/context";
/**
 * The shared tail of every non-merge entity removal.
 *
 * Every path that removes an entity must soft-delete that entity's
 * `SearchDocument` rows in the same transaction (so `embedding.sync` retires
 * its Vectorize slot) regardless of whether the entity row itself is soft- or
 * hard-deleted. Callers still own removing the entity's own rows and ordering
 * any unique-key vacating deletes ahead of {@link cascadeRemoval}.
 */
import type {
  AuditableEntity,
  ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import { entityMembership } from "@cubby/schemas/entity-manifest";
import type { EntityId } from "@cubby/schemas/identifiers";
import { searchableEntities } from "@cubby/schemas/search";
import { inArray } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { dataExceptionRecord } from "~/server/db/schema";
import { tombstoneEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import type { AuditEntryInput } from "~/server/generic/audit-log/repo/audit-log";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { retireResearchDuplicates } from "~/server/generic/data-quality/repo/exceptions";
import { softDeleteEntitySearchArtifactsTx } from "~/server/generic/embedding/repo/entity-embedding-cleanup";

import { assertNoOrdinaryReferences } from "./ordinary-reference-guard";

/**
 * An entity a removal path can operate on: it writes audit rows and it has a
 * public shortcode (hence a branded id). The two rosters coincide today; the
 * intersection is what the function actually needs, so it stays written as one.
 */
export type RemovableEntity = AuditableEntity & ShortcodeEntity;

/**
 * Per-parent counts of what a removal cascaded, keyed by audit change key —
 * `{ cascadedImages: { [parentId]: 3 } }`. Rendered as a `{from: n, to: 0}`
 * diff on the parent's delete entry.
 */
export type CascadeCounts = Record<string, Record<string, number>>;

const removalWitness = Symbol("RemovalAuditEntry");

/** Delete audit entry minted only after this module completes its cascade. */
export type RemovalAuditEntry = {
  entityKind: RemovableEntity;
  entityId: string;
  action: "delete";
  changes?: Record<string, { from: unknown; to: unknown }>;
  readonly [removalWitness]: true;
};

const SEARCHABLE = entityMembership(searchableEntities);

/**
 * Delete audit entries for a batch of removed ids, attaching per-parent cascade
 * counts. Only counts > 0 are emitted, and an entry with no cascades gets
 * `changes: undefined`.
 *
 * Module-private on purpose: it is the only place a {@link RemovalAuditEntry}
 * is minted, and it is unreachable except through {@link cascadeRemoval}, which
 * has already run the embedding cascade by the time it calls this.
 */
const buildCascadeAuditEntries = (
  entityKind: RemovableEntity,
  ids: readonly string[],
  cascades: CascadeCounts,
): RemovalAuditEntry[] =>
  ids.map((id) => {
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [key, byParent] of Object.entries(cascades)) {
      const count = byParent[id] ?? 0;
      if (count > 0) changes[key] = { from: count, to: 0 };
    }
    return {
      entityKind,
      entityId: id,
      action: "delete",
      changes: Object.keys(changes).length > 0 ? changes : undefined,
      [removalWitness]: true,
    };
  });

/**
 * Cascade a removal's derived state and record it: soft-delete the removed
 * ids' search embeddings, then emit their delete audit entries.
 *
 * Call it **after** the statements that actually remove the rows, inside the
 * same transaction. It never touches the entity's own table.
 *
 * `audit` picks the sink, and there are exactly two because both shapes exist
 * in the tree:
 *  - `{into}` — append to a buffer the caller flushes later, for paths that
 *    accumulate create/update entries and write one batch (`inventory/bulk.ts`,
 *    `product/merge.ts`'s absorbed stock rows, `purchase.ts`'s `splitExpense`).
 *  - `{actor}` — write immediately, for everything else and for paths whose
 *    earlier entries must land in their own batch first
 *    (`deletePurchasesWithPolicy`'s detach `update` entries).
 *
 * Returns `void`: `{into}` hands its entries back by mutation, and returning
 * them when `{actor}` has already written them invites double-logging.
 */
export const cascadeRemoval = async <E extends RemovableEntity>(
  tx: DrizzleTransaction,
  args: {
    entity: E;
    /**
     * Branded rather than `string`, so `{entity: "inventory", ids: productIds}`
     * is a compile error — the mis-targeting `finalizeMerge`'s looser
     * `<Id extends string>` still allows.
     */
    ids: readonly EntityId<E>[];
    audit: { into: AuditEntryInput[] } | { actor: ActorContext };
    counts?: CascadeCounts;
    /**
     * @deprecated Kernel change reporting is retired (ADR 0036); merge drops
     * this with `server/kernel/` in Commit 7.
     */
    removed?: readonly object[];
  },
): Promise<void> => {
  const { entity, ids, audit } = args;
  if (ids.length === 0) return;

  await assertNoOrdinaryReferences(tx, entity, ids);
  await tombstoneEntityIdentities(tx, ids);
  if (entity === "product" || entity === "vendor")
    await retireResearchDuplicates(databaseForTransaction(tx), entity, ids);
  if (SEARCHABLE.has(entity)) {
    await softDeleteEntitySearchArtifactsTx(tx, entity, [...ids]);
  }

  // An exception is a decision about one entity's evidence (ADR 0006); it
  // goes with the entity rather than carrying onto a merge survivor.
  await tx
    .delete(dataExceptionRecord)
    .where(inArray(dataExceptionRecord.entityId, [...ids]));

  const entries = buildCascadeAuditEntries(entity, ids, args.counts ?? {});
  if ("into" in audit) {
    audit.into.push(...entries);
    return;
  }
  await logAuditEntries(tx, audit.actor, entries);
};
