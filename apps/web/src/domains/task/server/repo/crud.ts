import type { ActorContext } from "@cubby/schemas/context";
import type { TaskUpdateInput } from "@cubby/schemas/entity-contracts/task";
import type { TaskId, TaskShortcode } from "@cubby/schemas/identifiers";
import { rawTaskOut, type RawTaskOut } from "@cubby/schemas/work-raw-read";

import { taskSchemaBindings } from "~/entity/generated/entity-schema-bindings.task.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { task } from "~/server/db/schema";
import {
  asActor,
  createEntityCrud,
  defineRepository,
  type UpdateHooks,
  writerResult,
} from "~/server/entity-kernel/repo/repository";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { dependencyRelations } from "~/server/generic/entity-links/repo/dependency-edges";
import { policyDelete } from "~/server/generic/removal/repo/dispositions";

import { taskRules, taskTree } from "../rules";
import { taskScaffold } from "./lookup";

const { create, update } = ENTITY_STORED_WRITES.task;

const crud = createEntityCrud({
  entity: "task",
  table: task,
  scaffold: taskScaffold,
  output: rawTaskOut,
  lock: true,
  tree: taskTree,
  rules: taskRules,
  toUpdate: ({
    blockedByIds: _links,
    ...columns
  }: Awaited<ReturnType<typeof update>>["data"]) =>
    buildPartialUpdateValues(columns),
  relations: dependencyRelations("task", task),
});

export type TaskMutationHooks = UpdateHooks<TaskId>;

/** One live Task by public code, or null. */
export const readTask = crud.getByShortcode;

export const createTask = crud.createWriter(create, writerResult);

const updater = (hooks?: TaskMutationHooks) =>
  crud.updateWriter(update, writerResult, hooks);

export const updateTask = (
  db: Database,
  code: TaskShortcode,
  data: TaskUpdateInput["data"],
  actor: ActorContext,
  hooks?: TaskMutationHooks,
) => updater(hooks)(db, code, data, actor);

/** An update inside a caller's transaction that reads its own result later. */
export const moveTask = (
  tx: DrizzleTransaction,
  code: TaskShortcode,
  data: TaskUpdateInput["data"],
  actor: ActorContext,
) => updater().withOutput(async () => undefined, tx, code, data, actor);

export const deleteTasks = policyDelete("task");

export const readTasksByIds = async (
  db: Database,
  ids: TaskId[],
): Promise<RawTaskOut[]> =>
  (await taskScaffold.getByIds(db, ids)).data.map((row) =>
    rawTaskOut.parse(row),
  );

export const taskRepository = defineRepository("task", {
  schemas: taskSchemaBindings,
  scaffold: taskScaffold,
  create: asActor(createTask.read),
  // CalDAV checks the calendar's copy while the update holds the row.
  update: (ctx, ...args) =>
    asActor(updater(ctx.caldavHooks?.task).read)(ctx, ...args),
});
