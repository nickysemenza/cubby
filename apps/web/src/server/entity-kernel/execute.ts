import {
  entityFieldModels,
  type EntityFieldModel,
} from "@cubby/schemas/entity-fields";
import { ENTITY_LABEL } from "@cubby/schemas/identifiers";
import { EMPTY_MUTATION_SIDE_EFFECTS } from "@cubby/schemas/mutation-side-effects";
import { searchableEntitySchema } from "@cubby/schemas/search";
import { z } from "zod";

import { generatedEntityRelationListResultSchema } from "~/entity/generated/entity-relation-lists.gen";
import { deleteStoredObjects } from "~/server/clients/s3";
import { runAfterCommit } from "~/server/db/helpers/core";
import { withEntityWrite, withMoneyLock } from "~/server/db/money-lock";
import { createAppError } from "~/server/errors/app-error";
import { generatedEntityResolveCapabilities } from "~/server/generated/entity-kernel-entities.gen";
import { recordChange } from "~/server/generic/changes/repo/change";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { checkSurvivorValues } from "~/server/generic/merge/repo/merge-preview";
import { findRelatedSearchHits } from "~/server/generic/search/service/related-search.service";
import { findSearchHits } from "~/server/generic/search/service/search.service";

import { bindEntityKernelContext, type EntityKernelContext } from "./adapter";
import {
  type EntityCommand,
  type EntityMutationCommand,
  type EntityQueryCommand,
  type EntityResultFor,
  type EntityResultForAction,
  entityCommandSchema,
  entityBrowserMutationResultSchema,
  entityMutationReadResultSchema,
  type EntityResolveCommand,
  entityResolveCommandSchema,
  entityResolveResultSchema,
  type entityQueryResultSchema,
} from "./contracts";
import type { UpdateManyOutcome } from "./entity-operations";
import {
  loadEntityBinding,
  loadEntityOperations,
  loadEntityRelationBindings,
} from "./plugins";
import { resolveNames } from "./resolve";

function refuseCreateOnlyFields(command: EntityCommand): void {
  if (command.action !== "update") return;
  const model: EntityFieldModel | undefined = entityFieldModels[command.entity];
  if (!model || !command.data || typeof command.data !== "object") return;
  for (const key of Object.keys(command.data)) {
    if (model.create.includes(key) && !model.update.includes(key)) {
      const field = model.fields.find((candidate) => candidate.key === key);
      if (field)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `${field.label} cannot change with entity.update. ${field.description ?? ""}`.trim(),
        );
    }
  }
}

const executeSearch = async (
  ctx: EntityKernelContext,
  command: Extract<EntityQueryCommand, { action: "search" }>,
) => {
  const entity = searchableEntitySchema.parse(command.entity);
  const input = {
    query: command.query,
    entityKinds: [entity],
    limit: command.limit,
  };
  const [lexical, semantic] = await Promise.all([
    findSearchHits(ctx.db, input),
    command.semantic
      ? findRelatedSearchHits(ctx.db, input)
      : Promise.resolve({ status: "unavailable" as const, results: [] }),
  ]);
  return { action: command.action, entity, lexical, semantic } as const;
};

type MergeCommand = Extract<EntityMutationCommand, { action: "merge" }>;
/** The `{keepId, mergeIds}` every kernel merge input shares; the port re-parses it. */
const mergePlanSchema = z.object({
  keepId: z.string().min(1),
  mergeIds: z.array(z.string().min(1)).min(1),
});
const executeMerge = async (
  context: EntityKernelContext,
  input: MergeCommand,
) => {
  // Load binding and operations before acquiring `withMoneyLock` so no dynamic
  // import runs while holding a database transaction or money lock.
  const [binding, operations] = await Promise.all([
    loadEntityBinding(input.entity),
    loadEntityOperations(input.entity),
  ]);
  const operation = binding.mergeOperation;
  if (!operation || !binding.lifecycle.merge) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${ENTITY_LABEL[binding.entity]} does not support merge`,
    );
  }
  // Refuse a malformed plan before the write opens, as caller input rather
  // than a contract failure inside the transaction.
  const plan = mergePlanSchema.safeParse(input.data);
  if (!plan.success)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `entity.merge takes data: { keepId, mergeIds: [...] }. ${z.prettifyError(plan.error)}`,
    );
  const merged = await withMoneyLock(context.db, async (db) => {
    const writeContext = bindEntityKernelContext(context, db);
    const submitted = input.survivorValues;
    const survivorValues =
      submitted && Object.keys(submitted).length > 0 ? submitted : null;
    // Checked against the live candidates before the merge removes them.
    if (survivorValues) {
      await checkSurvivorValues(
        db,
        {
          entity: input.entity,
          keepId: plan.data.keepId,
          mergeIds: plan.data.mergeIds,
          survivorValues,
        },
        async (entity, code) =>
          (
            await executeEntityAs(writeContext, "get", {
              entity,
              id: code,
              missing: "null",
            })
          ).item,
      );
    }
    const result = await operation.execute(writeContext, input.data);
    // After the merge, so a value taken from a merged-away candidate no
    // longer collides with that candidate's live unique key (Vendor names).
    if (survivorValues) {
      // The kernel update parses `data` with the entity's update schema.
      await operations.update(writeContext, {
        id: plan.data.keepId,
        data: survivorValues,
      });
    }
    await recordChange(db, {
      kind: "source",
      categories: [binding.entity],
    });
    return survivorValues
      ? {
          ...result,
          item:
            (await operation.readKeeper(writeContext, plan.data.keepId)) ??
            result.item,
        }
      : result;
  });
  // Inside a caller's transaction the R2 delete waits for its commit.
  await runAfterCommit(context.db, () =>
    deleteStoredObjects(merged.detachedImageKeys ?? []),
  );
  const [enveloped] = await publicFieldEnvelopeRows({
    db: context.db,
    entity: binding.entity,
    schema: binding.schemas.output,
    rows: [merged.item],
  });
  return entityBrowserMutationResultSchema.parse({
    action: input.action,
    entity: input.entity,
    item: enveloped,
    mergeSummary: merged.mergeSummary,
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  });
};

/**
 * The merge port's own refusals for one plan (`entity.mergePreview`
 * blockers beyond blocking connection dispositions).
 */
export const entityMergeBlockers = async (
  ctx: EntityKernelContext,
  entity: MergeCommand["entity"],
  plan: { keepId: string; mergeIds: string[] },
): Promise<string[]> => {
  const binding = await loadEntityBinding(entity);
  return (await binding.mergeOperation?.blockers(ctx, plan)) ?? [];
};

/**
 * The kernel `resolve` action over the declared `capabilities.resolve`. A
 * creating resolve runs in one kernel-owned transaction with the created
 * source change registration.
 */
export const resolveEntity = async (
  ctx: EntityKernelContext,
  rawCommand: EntityResolveCommand,
): Promise<z.infer<typeof entityResolveResultSchema>> => {
  const command = entityResolveCommandSchema.parse(rawCommand);
  const { entity } = command;
  const requests = command.names.map((name) => ({ name }));
  if (
    command.create &&
    !generatedEntityResolveCapabilities[entity].createMissing
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${ENTITY_LABEL[entity]} resolve never creates rows; create the missing ${ENTITY_LABEL[entity]} explicitly or pick a candidate.`,
    );
  const resolved = command.create
    ? await (async () => {
        const runResolve = async (transactionDb: EntityKernelContext["db"]) => {
          const rows = await resolveNames(transactionDb, entity, requests, {
            create: true,
            actor: ctx.actorContext,
          });
          if (rows.some(({ row }) => row?.created))
            await recordChange(transactionDb, {
              kind: "source",
              categories: [entity],
            });
          return rows;
        };
        return withEntityWrite(ctx.db, entity, runResolve);
      })()
    : await resolveNames(ctx.db, entity, requests, { create: false });
  return entityResolveResultSchema.parse({
    action: "resolve",
    entity,
    items: resolved.map(({ name, row, candidates }) => ({
      name,
      id: row?.shortcode ?? null,
      matched: row !== null && !row.created,
      created: row?.created ?? false,
      matchValues: row?.matchValues ?? [],
      candidates: candidates.map((candidate) => ({
        id: candidate.shortcode,
        name: candidate.name,
      })),
    })),
    sideEffects: EMPTY_MUTATION_SIDE_EFFECTS,
  });
};

/**
 * The one application-level entity interface.
 *
 * Repositories retain transaction ownership and entity-specific invariants.
 * This kernel owns public-id/input validation, list normalization, lifecycle
 * capability gates, and the strictly-after-commit side-effect sequence.
 */
export function executeEntity<Command extends EntityCommand>(
  ctx: EntityKernelContext,
  rawCommand: Command,
): Promise<EntityResultFor<Command>>;
export function executeEntity(
  ctx: EntityKernelContext,
  rawCommand: EntityQueryCommand,
): Promise<z.infer<typeof entityQueryResultSchema>>;
export function executeEntity(
  ctx: EntityKernelContext,
  rawCommand: EntityMutationCommand,
): Promise<z.infer<typeof entityBrowserMutationResultSchema>>;
export function executeEntity(
  ctx: EntityKernelContext,
  rawCommand: EntityCommand,
): Promise<
  | z.infer<typeof entityQueryResultSchema>
  | z.infer<typeof entityBrowserMutationResultSchema>
>;
export async function executeEntity(
  ctx: EntityKernelContext,
  rawCommand: EntityCommand,
): Promise<
  | z.infer<typeof entityQueryResultSchema>
  | z.infer<typeof entityBrowserMutationResultSchema>
> {
  refuseCreateOnlyFields(rawCommand);
  const command = entityCommandSchema.parse(rawCommand);

  switch (command.action) {
    case "get": {
      const operations = await loadEntityOperations(command.entity);
      return operations.get(ctx, command);
    }

    case "list": {
      const operations = await loadEntityOperations(command.entity);
      return operations.list(ctx, command);
    }

    case "search": {
      return executeSearch(ctx, command);
    }

    case "listRelation": {
      const { listGeneratedRelation } = await loadEntityRelationBindings();
      return generatedEntityRelationListResultSchema.parse(
        await listGeneratedRelation(ctx, command),
      );
    }

    case "create": {
      const operations = await loadEntityOperations(command.entity);
      return operations.create(ctx, {
        data: command.data,
      });
    }

    case "update": {
      const operations = await loadEntityOperations(command.entity);
      return operations.update(ctx, {
        id: command.id,
        data: command.data,
        expectedRevision: command.expectedRevision,
      });
    }

    case "delete": {
      const operations = await loadEntityOperations(command.entity);
      return operations.delete(ctx, command.ids);
    }

    case "bulkUpdate": {
      const operations = await loadEntityOperations(command.entity);
      return operations.bulkUpdate(ctx, {
        ids: command.ids,
        data: command.data,
      });
    }

    case "merge": {
      return executeMerge(ctx, command);
    }

    case "attach":
    case "detach": {
      const { executeGeneratedRelationMutation } =
        await loadEntityRelationBindings();
      return executeGeneratedRelationMutation(ctx, command);
    }
  }
}

type CommandOf<Action extends EntityCommand["action"]> = Extract<
  EntityCommand,
  { action: Action }
>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/**
 * {@link executeEntity} for a caller that issues one known action and needs
 * that action's result: the kernel's answer is checked against `action` once
 * here, so a workflow does not repeat a "returned the wrong action" guard just
 * to narrow the union.
 */
export async function executeEntityAs<
  const Action extends EntityCommand["action"],
  const Command extends DistributiveOmit<CommandOf<Action>, "action">,
>(
  ctx: EntityKernelContext,
  action: Action,
  command: Command,
): Promise<EntityResultForAction<Action, Command["entity"]>> {
  // SAFETY: `Command` is the action-less shape of an `Action` command, so
  // restoring `action` rebuilds a member of the command union.
  const result = await executeEntity(ctx, {
    ...command,
    action,
  } as unknown as EntityCommand);
  if (result.action !== action) {
    throw new Error(
      `Entity kernel answered a ${action} command with a ${result.action} result`,
    );
  }
  // SAFETY: the guard proves the result's action is `Action`; the kernel
  // returns the command's own entity.
  return result as unknown as EntityResultForAction<Action, Command["entity"]>;
}

/** Requested response fields share the normal write workflow and transaction. */
export async function executeEntityMutationRead(
  context: EntityKernelContext,
  rawCommand: Extract<EntityMutationCommand, { action: "create" | "update" }>,
  fields: readonly string[],
): Promise<z.infer<typeof entityMutationReadResultSchema>> {
  refuseCreateOnlyFields(rawCommand);
  const command = entityCommandSchema.parse(rawCommand);
  if (command.action === "create") {
    const operations = await loadEntityOperations(command.entity);
    return operations.createRead(context, {
      data: command.data,
      fields,
    });
  }
  if (command.action === "update") {
    const operations = await loadEntityOperations(command.entity);
    return operations.updateRead(context, {
      id: command.id,
      data: command.data,
      fields,
    });
  }
  throw new Error("Requested mutation output requires create or update");
}

/**
 * Independent `update` commands on one entity as one set-based write (see
 * `updateMany` in `entity-operations.ts`). Each command keeps its own outcome
 * and the result {@link executeEntity} (or, for `reference`,
 * {@link executeEntityMutationRead} with `["id"]`) would publish for it.
 * Returns `null` when the commands cannot run as one unit; the caller then
 * runs each on its own.
 */
export async function executeEntityUpdates(
  context: EntityKernelContext,
  rawCommands: readonly EntityCommand[],
  detail: "reference" | "full",
): Promise<UpdateManyOutcome[] | null> {
  const parsed = rawCommands.map((rawCommand) => {
    try {
      refuseCreateOnlyFields(rawCommand);
      const command = entityCommandSchema.parse(rawCommand);
      if (command.action !== "update")
        throw new Error("A set-based update takes only update commands");
      return { ok: true as const, command };
    } catch (error) {
      return { ok: false as const, error };
    }
  });
  const entity = parsed.find((entry) => entry.ok)?.command.entity;
  if (
    !entity ||
    parsed.some((entry) => entry.ok && entry.command.entity !== entity)
  )
    return null;
  const commands = parsed.flatMap((entry) => (entry.ok ? [entry.command] : []));
  const operations = await loadEntityOperations(entity);
  const outcomes = await operations.updateMany(context, {
    items: commands.map((command) => ({ id: command.id, data: command.data })),
    detail,
  });
  if (!outcomes) return null;
  let next = 0;
  return parsed.map((entry) =>
    entry.ok ? outcomes[next++]! : { ok: false, error: entry.error },
  );
}
