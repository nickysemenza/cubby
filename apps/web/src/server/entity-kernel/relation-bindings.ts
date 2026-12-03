import type { z } from "zod";

import type {
  GeneratedEntityRelationListCommand,
  generatedEntityRelationListResultSchema,
} from "~/entity/generated/entity-relation-lists.gen";
import type { Database } from "~/server/db";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import type { RelationPlan } from "~/server/entity-kernel/repo/relation-preflight";
import type {
  GeneratedEntityRelationCommand,
  generatedEntityRelationMutationResultSchema,
} from "~/server/generated/entity-relation-contracts.gen";

type RelationMutationAdapter = Readonly<{
  execute(
    ctx: EntityKernelContext,
    action: "attach" | "detach",
    ownerShortcode: string,
    items: readonly never[],
  ): Promise<
    z.infer<typeof generatedEntityRelationMutationResultSchema>["result"]
  >;
  preview(
    db: Database,
    action: "attach" | "detach",
    ownerId: string,
    targetIds: readonly string[],
  ): Promise<RelationPlan>;
}>;

type RelationListAdapter = Readonly<{
  listPage(
    db: Database,
    ownerShortcode: string,
    page: GeneratedEntityRelationListCommand,
  ): Promise<{ items: unknown[]; totalCount: number }>;
}>;

/** Dispatch relation mutations through a data-only generated `entity:relation -> adapter` map. */
export function createExecuteGeneratedRelationMutation(
  adapters: Readonly<Record<string, RelationMutationAdapter>>,
) {
  return async (
    ctx: EntityKernelContext,
    command: GeneratedEntityRelationCommand,
  ): Promise<z.infer<typeof generatedEntityRelationMutationResultSchema>> => {
    const adapter = adapters[`${command.entity}:${command.relation}`];
    if (!adapter) {
      throw new Error(
        `Unsupported relation mutation ${command.entity}:${command.relation}`,
      );
    }
    const result = await adapter.execute(
      ctx,
      command.action,
      command.id,
      // SAFETY: `command.items` is validated against the adapter's matching relation command variant.
      command.items as unknown as readonly never[],
    );
    // SAFETY: `command.entity` and `command.relation` are correlated by `GeneratedEntityRelationCommand`.
    return {
      action: command.action,
      entity: command.entity,
      relation: command.relation,
      result,
    } as z.infer<typeof generatedEntityRelationMutationResultSchema>;
  };
}

/** Advisory relation planning through the same generated adapter map. */
export function createPreviewGeneratedRelationMutation(
  adapters: Readonly<Record<string, RelationMutationAdapter>>,
) {
  return async (
    db: Database,
    command: GeneratedEntityRelationCommand,
    ownerId: string,
    targetIds: readonly string[],
  ): Promise<RelationPlan> => {
    const adapter = adapters[`${command.entity}:${command.relation}`];
    if (!adapter) {
      throw new Error(
        `Unsupported relation preview ${command.entity}:${command.relation}`,
      );
    }
    return adapter.preview(db, command.action, ownerId, targetIds);
  };
}

/** Relation reads dispatch through the generated list-adapter map. */
export function createListGeneratedRelation(
  adapters: Readonly<Record<string, RelationListAdapter>>,
) {
  return async (
    ctx: EntityKernelContext,
    command: GeneratedEntityRelationListCommand,
  ): Promise<z.input<typeof generatedEntityRelationListResultSchema>> => {
    const adapter = adapters[`${command.entity}:${command.relation}`];
    if (!adapter) {
      throw new Error(
        `Unsupported relation list ${command.entity}:${command.relation}`,
      );
    }
    const page = await adapter.listPage(ctx.db, command.id, command);
    // SAFETY: `adapter.listPage` returns the row shape correlated with `command.entity:command.relation`.
    return {
      ...command,
      entity: command.entity,
      relation: command.relation,
      ...page,
    } as z.input<typeof generatedEntityRelationListResultSchema>;
  };
}
