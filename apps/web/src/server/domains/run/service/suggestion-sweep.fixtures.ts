import type { TestDbContext } from "tooling/test/test-setup";

import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { createTestRequestContext } from "~/server/testing/request-context";

type Ctx = Pick<TestDbContext, "db" | "actor">;

export const kernelCtx = (ctx: Ctx) =>
  entityKernelContextSchema.parse(
    createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
  );
