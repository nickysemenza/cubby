import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { updateTask } from "~/server/domains/task/repo/crud";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

let backgroundQueue: ReturnType<typeof captureBackgroundQueue>;
beforeEach(() => {
  backgroundQueue = captureBackgroundQueue();
});
afterEach(() => backgroundQueue.restore());

describe("task repository — listActionableTasks", () => {
  const ctx = withTestDb();

  it("serializes opposite dependency writes so only one side can commit", async () => {
    const { output: a } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "dependency race a",
    });
    const { output: b } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "dependency race b",
    });

    const results = await Promise.allSettled([
      updateTask(ctx.db, a.id, { blockedByIds: [b.id] }, ctx.actor),
      updateTask(ctx.db, b.id, { blockedByIds: [a.id] }, ctx.actor),
    ]);

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === "rejected"),
    ).toMatchObject({ reason: { reason: "DEPENDENCY_CYCLE" } });
  });
});

describe("task repository — subtasks (parentTaskId)", () => {
  const ctx = withTestDb();

  it("rejects a parent that is itself a subtask — only one level of nesting", async () => {
    const { output: grandparent } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "grandparent",
    });
    const { output: parent } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "parent",
      parentTaskId: grandparent.id,
    });

    await expect(
      createRepoEntity(ctx, "task", {
        trade: "other",
        name: "grandchild",
        parentTaskId: parent.id,
      }),
    ).rejects.toThrow(/only one level/i);
  });
});
