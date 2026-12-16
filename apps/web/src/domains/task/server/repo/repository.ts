import {
  createTask,
  createTaskRead,
  deleteTasks,
  updateTask,
  updateTaskRead,
} from "~/domains/task/server/repo/crud";
import { taskScaffold } from "~/domains/task/server/repo/lookup";
import { taskSchemaBindings } from "~/entity/generated/entity-schema-bindings.task.gen";
import {
  asActor,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { DECLARED_EDGE_DELETE_POLICIES } from "~/server/generated/declared-edges.gen";
import { recordChange } from "~/server/generic/changes/repo/change";

export const taskRepository = defineRepository("task", {
  schemas: taskSchemaBindings,
  lifecycle: { delete: DECLARED_EDGE_DELETE_POLICIES.task },
  scaffold: taskScaffold,
  create: asActor(createTask),
  createRead: (ctx, data, fields) =>
    createTaskRead(ctx.db, data, ctx.actorContext, fields),
  update: (ctx, id, data) =>
    updateTask(ctx.db, id, data, ctx.actorContext, ctx.caldavHooks?.task),
  updateRead: (ctx, id, data, fields) =>
    updateTaskRead(
      ctx.db,
      id,
      data,
      ctx.actorContext,
      fields,
      ctx.caldavHooks?.task,
    ),
  delete: async (ctx, ids) => {
    const result = await deleteTasks(ctx.db, ids, ctx.actorContext);
    await recordChange(ctx.db, { kind: "source", categories: ["task"] });
    return { ...result, removed: result.shortcodes };
  },
});
