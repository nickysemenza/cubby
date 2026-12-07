/**
 * The default removal and merge ports a module declares for an entity table
 * (ADR 0029 section 9). Each port loads generic removal and merge when it
 * runs, so a declaration costs nothing to import.
 */
import { systemActor } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import type { PgTable } from "drizzle-orm/pg-core";

import { withTransaction } from "~/server/db/helpers/core";
import type { RemovableEntity } from "~/server/generic/removal/repo/core";
import type { DeleteHooks } from "~/server/generic/removal/repo/dispositions";

import type { MergePort, RemovePort } from "./define";
import { KernelContractError } from "./reads";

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
    const [{ finalizeMerge }, { applyMergePolicy }] = await Promise.all([
      import("~/server/generic/merge/repo/core"),
      import("~/server/generic/removal/repo/dispositions"),
    ]);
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
