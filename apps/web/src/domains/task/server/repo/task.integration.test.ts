import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { updateProject } from "~/domains/project/server/repo/crud";
import { readTask, updateTask } from "~/domains/task/server/repo/crud";
import { reorderTasks } from "~/domains/task/server/repo/reorder";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog, ledgerParty, task } from "~/server/db/schema";
import { executeEntity } from "~/server/entity-kernel/execute";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

import { loadTaskDependencyGraph } from "./actionability";
import { openTaskBlockingCtes } from "./blocking-sql";
import { taskSearch } from "./search-read-task";

let backgroundQueue: ReturnType<typeof captureBackgroundQueue>;
beforeEach(() => {
  backgroundQueue = captureBackgroundQueue();
});
afterEach(() => backgroundQueue.restore());

describe("task repository — concurrent writes", () => {
  const ctx = withTestDb();

  it("keeps the first writer's explicit completion date when another completion waits", async () => {
    const { output } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "Concurrent completion",
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = updateTask(
      ctx.db,
      output.id,
      {
        status: "done",
        completedOn: "2026-01-02",
      },
      ctx.actor,
      {
        beforeUpdate: async () => {
          entered.resolve();
          await release.promise;
        },
      },
    );
    await entered.promise;
    const second = updateTask(ctx.db, output.id, { status: "done" }, ctx.actor);
    try {
      await vi.waitFor(async () => {
        const { rows } = await repositoryQueries(ctx.db).execute<{
          locked: number;
        }>(sql`
          SELECT 1 AS locked FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND (query LIKE '%from "Task"%for no key update%' OR query LIKE 'update "Task"%')
            AND pid <> pg_backend_pid()
        `);
        expect(rows).toHaveLength(1);
      });
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    const [saved] = await getDb(ctx.db)
      .select({ completedOn: task.completedOn })
      .from(task)
      .where(eq(task.shortcode, output.id));
    expect(saved?.completedOn).toBe("2026-01-02");
  });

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

  it("refuses an assignee or a parent deleted while the update runs", async () => {
    const { output: member } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic leaving member",
      kind: "member",
    });
    const { output: parent } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "Synthetic leaving parent",
    });
    const { output } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "Synthetic staying task",
    });

    const { loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransaction(ctx.db, async (tx) => {
          const row = eq(ledgerParty.shortcode, member.id);
          await tx.select().from(ledgerParty).where(row).for("update");
          await tx
            .update(ledgerParty)
            .set({ deletedAt: new Date() })
            .where(row);
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        updateTask(
          ctx.db,
          output.id,
          { assigneeId: member.id },
          ctx.actor,
        ).catch((error: unknown) => error),
    });
    expect(loser).toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    await expect(
      updateTask(ctx.db, output.id, { parentTaskId: parent.id }, ctx.actor, {
        beforeUpdate: async (tx) => {
          await tx
            .update(task)
            .set({ deletedAt: new Date() })
            .where(eq(task.shortcode, parent.id));
        },
      }),
    ).rejects.toMatchObject({ reason: "TASK_NOT_FOUND" });
  });
});

describe("task repository — history", () => {
  const ctx = withTestDb();

  it("records blockers by public code, and dates and finishing with them", async () => {
    const { output: blocker } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "Synthetic blocker",
    });
    const { output, entityId } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "Synthetic blocked",
    });
    await updateTask(
      ctx.db,
      output.id,
      {
        blockedByIds: [blocker.id],
        due: { start: "2026-01-05", end: null },
        status: "done",
        completedOn: "2026-01-04",
      },
      ctx.actor,
    );
    const [entry] = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(eq(auditLog.entityId, entityId), eq(auditLog.action, "update")),
      );
    expect(entry?.changes).toMatchObject({
      blockedByIds: { from: [], to: [blocker.id] },
      due: { from: null, to: { start: "2026-01-05" } },
      status: { to: "done" },
      completedOn: { from: null, to: "2026-01-04" },
    });
  });
});

describe("task repository — subtasks (parentTaskId)", () => {
  const ctx = withTestDb();

  it("uses inherited projects for SQL blocking and continues a task why-chain through project ancestors", async () => {
    const { output: ancestor } = await createRepoEntity(ctx, "project", {
      name: "Synthetic ancestor",
      defaultTrade: "other",
    });
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic project",
      parentProjectId: ancestor.id,
      defaultTrade: "other",
    });
    const { output: blocker } = await createRepoEntity(ctx, "project", {
      name: "Synthetic blocking project",
      defaultTrade: "other",
    });
    await updateProject(
      ctx.db,
      ancestor.id,
      { blockedByIds: [blocker.id] },
      ctx.actor,
    );
    const { output: parent } = await createRepoEntity(ctx, "task", {
      name: "Synthetic parent",
      projectId: project.id,
    });
    const { output: child } = await createRepoEntity(ctx, "task", {
      name: "Synthetic child",
      parentTaskId: parent.id,
    });
    const { output: dependent } = await createRepoEntity(ctx, "task", {
      name: "Synthetic dependent",
      trade: "other",
    });
    await updateTask(
      ctx.db,
      dependent.id,
      { blockedByIds: [child.id] },
      ctx.actor,
    );

    const { rows } = await repositoryQueries(ctx.db).execute<{
      shortcode: string;
    }>(sql`
      ${openTaskBlockingCtes}
      SELECT t."shortcode" FROM blocked_tasks bt
      JOIN "Task" t ON t."id" = bt."id"
      WHERE t."shortcode" = ${child.id}
    `);
    expect(rows).toEqual([{ shortcode: child.id }]);

    const graph = await loadTaskDependencyGraph(ctx.db, [dependent.id]);
    const target = graph.tasks.find((row) => row.shortcode === dependent.id);
    expect(target).toBeDefined();
    expect(
      graph.blockedReasonsFor(target!)[0]?.chain.map((node) => node.id),
    ).toEqual([child.id, blocker.id]);

    await updateProject(
      ctx.db,
      project.id,
      { blockedByIds: [blocker.id] },
      ctx.actor,
    );
    const updatedGraph = await loadTaskDependencyGraph(ctx.db, [child.id]);
    const updatedChild = updatedGraph.tasks.find(
      (row) => row.shortcode === child.id,
    );
    expect(updatedChild).toBeDefined();
    expect(updatedGraph.blockedReasonsFor(updatedChild!)).toMatchObject([
      { kind: "project", chain: [{ id: blocker.id }] },
    ]);
  });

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

  it("clears a rank-moved subtask's inherited project explicitly", async () => {
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Original project",
      defaultTrade: "other",
    });
    const { output: parent } = await createRepoEntity(ctx, "task", {
      name: "Parent with a project",
      projectId: project.id,
    });
    const { output: child } = await createRepoEntity(ctx, "task", {
      name: "Inheriting child",
      parentTaskId: parent.id,
      trade: "other",
    });
    const [saved] = await reorderTasks(
      ctx.db,
      {
        ranks: [{ id: child.id, sortOrder: 1024 }],
        move: { id: child.id, patch: { projectId: null } },
      },
      ctx.actor,
    );
    expect(saved).toMatchObject({ projectId: null });
    const [stored] = await getDb(ctx.db)
      .select({ projectId: task.projectId, projectMode: task.projectMode })
      .from(task)
      .where(eq(task.shortcode, child.id));
    expect(stored).toEqual({ projectId: null, projectMode: "explicit" });
  });

  it("rolls back a rank and project move when a dependent subtask would lose its trade", async () => {
    const { output: original } = await createRepoEntity(ctx, "project", {
      name: "Project without a default trade",
      defaultTrade: null,
    });
    const { output: destination } = await createRepoEntity(ctx, "project", {
      name: "Different project",
      defaultTrade: "other",
    });
    const { output: parent } = await createRepoEntity(ctx, "task", {
      name: "Parent with an explicit trade",
      projectId: original.id,
      trade: "other",
    });
    await createRepoEntity(ctx, "task", {
      name: "Child with an explicit project and inherited trade",
      parentTaskId: parent.id,
      projectId: original.id,
    });

    const readParent = async () =>
      (
        await getDb(ctx.db)
          .select()
          .from(task)
          .where(eq(task.shortcode, parent.id))
      )[0];
    const before = await readParent();
    const placement = {
      ranks: [{ id: parent.id, sortOrder: 1024 }],
      move: { id: parent.id, patch: { projectId: destination.id } },
    };
    await expect(
      reorderTasks(ctx.db, placement, ctx.actor),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
    });
    expect(await readParent()).toEqual(before);

    const [child] = await getDb(ctx.db)
      .select({ shortcode: task.shortcode })
      .from(task)
      .where(eq(task.parentTaskId, before!.id));
    await updateTask(
      ctx.db,
      parseShortcodeFor("task", child!.shortcode),
      { trade: "other" },
      ctx.actor,
    );
    await expect(
      reorderTasks(ctx.db, placement, ctx.actor),
    ).resolves.toHaveLength(1);
  });

  it("groups a task in product search under its inherited live subject", async () => {
    const subject = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic subject",
    });
    const { output: parent } = await createRepoEntity(ctx, "task", {
      name: "Parent with a subject",
      subjectProductId: subject.shortcode,
      trade: "other",
    });
    const { output: child } = await createRepoEntity(ctx, "task", {
      name: "Inheriting child",
      parentTaskId: parent.id,
    });
    const { rows } = await repositoryQueries(ctx.db).execute<{
      productId: string | null;
    }>(sql`
      SELECT ${taskSearch.groupProductId(sql`candidate."id"`)} AS "productId"
      FROM "Task" candidate
      WHERE candidate."shortcode" = ${child.id}
    `);
    expect(rows).toEqual([{ productId: subject.id }]);
  });

  it("rejects a descendant-project rank anchor and accepts an exact-project anchor on retry", async () => {
    const { output: parentProject } = await createRepoEntity(ctx, "project", {
      name: "Parent project",
      defaultTrade: "other",
    });
    const { output: childProject } = await createRepoEntity(ctx, "project", {
      name: "Child project",
      parentProjectId: parentProject.id,
      defaultTrade: "other",
    });
    const { output: moving } = await createRepoEntity(ctx, "task", {
      name: "Moving task",
      projectId: parentProject.id,
    });
    const { output: same } = await createRepoEntity(ctx, "task", {
      name: "Same project anchor",
      projectId: parentProject.id,
    });
    const { output: descendant } = await createRepoEntity(ctx, "task", {
      name: "Descendant project anchor",
      projectId: childProject.id,
    });
    const place = (before: typeof moving.id) =>
      reorderTasks(
        ctx.db,
        {
          ranks: [],
          position: {
            id: moving.id,
            before,
            group: { projectId: parentProject.id },
          },
        },
        ctx.actor,
      );
    await expect(place(descendant.id)).rejects.toThrow(
      /outside the destination group/,
    );
    await expect(place(same.id)).resolves.toHaveLength(1);
    const [saved] = await getDb(ctx.db)
      .select({ sortOrder: task.sortOrder })
      .from(task)
      .where(eq(task.shortcode, descendant.id));
    expect(saved?.sortOrder).toBeNull();
  });

  it("reports both the parent and its cascaded subtask by shortcode", async () => {
    const { output: parent } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "parent to delete",
    });
    const { output: child } = await createRepoEntity(ctx, "task", {
      trade: "other",
      name: "child to delete",
      parentTaskId: parent.id,
    });

    const result = await executeEntity(
      buildKernelContext(ctx.db, ctx.actor.userId),
      { action: "delete", entity: "task", ids: [parent.id] },
    );

    expect(result.deletedReferences).toHaveLength(2);
    expect(result.deletedReferences).toEqual(
      expect.arrayContaining([
        { entity: "task", id: parent.id },
        { entity: "task", id: child.id },
      ]),
    );
  });

  it("offers trade reset on a task with its own trade even without a fallback", async () => {
    const { output: standalone } = await createRepoEntity(ctx, "task", {
      name: "Standalone task with trade",
      trade: "electrical",
    });

    const beforeReset = await readTask(ctx.db, standalone.id);
    expect(beforeReset).toMatchObject({
      trade: "electrical",
      fieldResolutions: {
        trade: {
          mode: "explicit",
          storedValue: "electrical",
          value: "electrical",
          fallbackValue: null,
          canReset: true,
        },
      },
    });

    await expect(
      updateTask(ctx.db, standalone.id, { trade: null }, ctx.actor),
    ).rejects.toThrow(/Task needs a trade/);
  });
});
