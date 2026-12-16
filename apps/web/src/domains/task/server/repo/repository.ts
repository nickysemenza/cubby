import { taskSchemaBindings } from "~/entity/generated/entity-schema-bindings.task.gen";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { recordChange } from "~/server/generic/changes/repo/change";

import { createTaskRead, deleteTasks, updateTaskRead } from "./crud";
import { taskScaffold } from "./lookup";

export const taskRepository = defineRepository("task", {
  schemas: taskSchemaBindings,
  scaffold: taskScaffold,
  create: (ctx, fields, data) =>
    createTaskRead(ctx.db, data, ctx.actorContext, fields),
  update: (ctx, fields, id, data) =>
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
