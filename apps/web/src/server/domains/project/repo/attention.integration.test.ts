import { workQueueInput } from "@cubby/schemas/work-queue";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { householdDaysAgo, householdDaysFromNow } from "~/lib/household-date";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { entityLink } from "~/server/db/schema";
import { kernelCtx } from "~/server/domains/run/service/suggestion-sweep.fixtures";
import { executeEntity } from "~/server/entity-kernel/execute";
import { linkValues } from "~/server/generic/entity-links/repo/entity-links";
import { runDiagnostic } from "~/server/generic/problems/service/problem-diagnostics.service";
import { findProblemByType } from "~/server/generic/problems/service/problem-execution.service";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import { readWorkQueueFixture as readWorkQueue } from "~/server/testing/work-queue.fixtures";

import {
  computeAttentionItems,
  projectAttentionFilterTypes,
} from "./attention";
import { loadProjectSubtreeRollups } from "./subtree";

describe("project attention activity", () => {
  const ctx = withTestDb();

  // Reusing attention's complete tree must preserve ownership conflicts and
  // explicit date boundaries; standalone diagnostics retain the same result.
  it("reuses complete Project windows in tool ownership diagnostics", async () => {
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic completed work",
      status: "done",
      startDate: "2024-01-01",
      endDate: "2024-01-02",
    });
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic later tool" }),
      ctx.actor,
    );
    await getDb(ctx.db)
      .insert(entityLink)
      .values(linkValues("projectTool", project.id, product.entityId));
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic later acquisition",
      productId: product.entityId,
      cost: 2000n,
      date: "2024-02-01",
      future: false,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    const loaded = await loadProjectSubtreeRollups(ctx.db);
    const standalone = await runDiagnostic(
      ctx.db,
      "tools-used-outside-ownership",
      {},
      { kind: "sample", limit: 100 },
    );
    expect(standalone.count).toBe(1);
    const shared = await runDiagnostic(
      ctx.db,
      "tools-used-outside-ownership",
      {
        projectDateWindows: Promise.resolve({
          tree: loaded,
          dateWindows: loaded.dateWindows,
        }),
      },
      { kind: "sample", limit: 100 },
    );
    expect(shared).toEqual(standalone);
    expect(shared.items).toMatchObject([
      {
        projectId: project.shortcode,
        id: product.id,
        conflict: "acquired_after_end",
        projectBoundary: "2024-01-02",
      },
    ]);
  });

  // A failed shared dependency must reject even when there are no tool edges,
  // rather than escaping as an unhandled promise or a healthy empty result.
  it("propagates a failed shared Project snapshot without tool edges", async () => {
    await expect(
      runDiagnostic(
        ctx.db,
        "tools-used-outside-ownership",
        {
          projectDateWindows: Promise.reject(
            new Error("Synthetic Project snapshot failed"),
          ),
        },
        { kind: "count" },
      ),
    ).rejects.toThrow("Synthetic Project snapshot failed");
  });

  // Activity must use own live content, including refunds and future task
  // ends. Descendants and manual window overrides must not refresh a parent.
  it("reuses own activity dates while preserving stalled and scoped results", async () => {
    const old = new Date("2020-01-01T12:00:00Z");
    const stale = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic quiet parent",
      status: "in_progress",
      updatedAt: old,
      endDate: householdDaysFromNow(90),
    });
    const child = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic active child",
      parentProjectId: stale.id,
      status: "in_progress",
      updatedAt: old,
    });
    const refund = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic refunded work",
      status: "in_progress",
      updatedAt: old,
    });
    const scheduled = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic scheduled work",
      status: "in_progress",
      updatedAt: old,
    });
    for (const projectId of [child.id, refund.id])
      await insertWithShortcode(ctx.db, "expense", {
        name: "Synthetic recent adjustment",
        costType: "materials",
        trade: "other",
        lineKind: "principal",
        projectId,
        cost: -1000n,
        future: false,
        date: householdDaysAgo(2),
      });
    await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic deleted adjustment",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      projectId: stale.id,
      cost: 1000n,
      date: householdDaysAgo(1),
      deletedAt: new Date(),
    });
    await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic ongoing task",
      trade: "other",
      projectId: scheduled.id,
      dueDate: householdDaysAgo(90),
      dueEndDate: householdDaysFromNow(10),
    });
    await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic undated task",
      trade: "other",
      projectId: stale.id,
    });
    await drainStoredDerived(ctx.db);
    const measured = await computeAttentionItems(ctx.db);
    const projectTypes = Object.values(projectAttentionFilterTypes);
    expect(
      await computeAttentionItems(ctx.db, { types: projectTypes }),
    ).toEqual({
      ...measured,
      items: measured.items.filter((item) =>
        projectTypes.some((type) => type === item.type),
      ),
    });
    expect(
      measured.items
        .filter((item) => item.type === "stalled_project")
        .map((item) => item.entityId),
    ).toEqual([stale.shortcode]);
    const scoped = await computeAttentionItems(ctx.db, {
      projectIds: [child.id],
    });
    expect(scoped.items.some((item) => item.type === "stalled_project")).toBe(
      false,
    );
    await drainStoredDerived(ctx.db);
    expect(await computeAttentionItems(ctx.db)).toEqual(measured);
  });
});

describe("spend_below_estimate", () => {
  const ctx = withTestDb();

  const project = async (
    name: string,
    fields: {
      status?: "done" | "in_progress";
      costEstimate?: number | null;
      parentProjectId?: string;
    },
  ) =>
    (
      await createRepoEntity(ctx, "project", {
        name,
        status: fields.status ?? "done",
        costEstimate: fields.costEstimate ?? null,
        ...(fields.parentProjectId
          ? { parentProjectId: fields.parentProjectId }
          : {}),
      })
    ).output;
  const spend = (projectId: string, cost: number) =>
    createRepoEntity(ctx, "expense", {
      name: "Synthetic recorded spend",
      cost,
      date: "2025-03-01",
      costType: "materials",
      trade: "other",
      future: false,
      projectId,
    });
  const belowEstimate = async () => {
    await drainStoredDerived(ctx.db);
    return (await computeAttentionItems(ctx.db)).items.filter(
      (item) => item.type === "spend_below_estimate",
    );
  };

  // Fires only under 10% of the project's own estimate, counts subtree spend,
  // and leaves projects under an estimated ancestor to that ancestor.
  it("fires below the subtree threshold and respects an estimated ancestor", async () => {
    const below = await project("Synthetic below", { costEstimate: 1000 });
    await spend(below.id, 99);
    const atThreshold = await project("Synthetic at threshold", {
      costEstimate: 1000,
    });
    await spend(atThreshold.id, 100);
    const noSpend = await project("Synthetic no spend", { costEstimate: 500 });
    const live = await project("Synthetic live", {
      status: "in_progress",
      costEstimate: 1000,
    });

    const subtreeParent = await project("Synthetic subtree parent", {
      costEstimate: 1000,
    });
    const child = await project("Synthetic subtree child", {
      parentProjectId: subtreeParent.id,
    });
    await spend(child.id, 150);

    const estimatedAncestor = await project("Synthetic estimated ancestor", {
      status: "in_progress",
      costEstimate: 5000,
    });
    const middle = await project("Synthetic unestimated middle", {
      parentProjectId: estimatedAncestor.id,
    });
    const covered = await project("Synthetic covered child", {
      costEstimate: 800,
      parentProjectId: middle.id,
    });

    const items = await belowEstimate();
    expect(items.map((item) => item.entityId).sort()).toEqual(
      [below.id, noSpend.id].sort(),
    );
    for (const excluded of [atThreshold, live, subtreeParent, child, covered])
      expect(items.map((item) => item.entityId)).not.toContain(excluded.id);

    const item = items.find((row) => row.entityId === below.id);
    expect(item?.facts).toEqual({
      costEstimate: 1000,
      actualSpend: 99,
      thresholdPercent: 10,
    });
    expect(item?.description).toContain(
      "spend was recorded elsewhere or the estimate is wrong",
    );
  });
});

describe("Project attention input availability", () => {
  const ctx = withTestDb();
  it("retains live overdue findings and reports missing Project inputs until publication", async () => {
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic pending attention",
      status: "in_progress",
    });
    const task = await insertWithShortcode(ctx.db, "task", {
      name: "Synthetic live overdue task",
      projectId: project.id,
      trade: "other",
      dueDate: householdDaysAgo(2),
    });
    const missing = await computeAttentionItems(ctx.db, {
      projectIds: [project.id],
    });
    const projectTypes = Object.values(projectAttentionFilterTypes);
    expect(
      await computeAttentionItems(ctx.db, {
        projectIds: [project.id],
        types: projectTypes,
      }),
    ).toEqual({
      ...missing,
      items: missing.items.filter((item) =>
        projectTypes.some((type) => type === item.type),
      ),
    });
    const filtered = (filters: {
      attention?: string[];
      attentionExclude?: string[];
    }) =>
      executeEntity(kernelCtx(ctx), {
        action: "list",
        entity: "project",
        filters: { ids: [project.shortcode], ...filters },
        pagination: { pageIndex: 0, pageSize: 10 },
      });
    const unknown = await filtered({ attention: ["missing_budget"] });
    if (unknown.action !== "list") throw new Error("Expected Project list");
    expect(unknown.items).toEqual([]);
    expect(unknown.meta.unresolvedCount).toBe(1);
    const unknownExclusion = await filtered({
      attentionExclude: ["missing_budget"],
    });
    if (unknownExclusion.action !== "list")
      throw new Error("Expected Project list");
    expect(unknownExclusion.items).toEqual([]);
    expect(unknownExclusion.meta.unresolvedCount).toBe(1);
    const clients = createTestRequestContext(ctx.db);
    for (const key of [
      "projectsMissingBudget",
      "projectsWithDateDrift",
    ] as const) {
      const slice = await findProblemByType(
        ctx.db,
        key,
        clients.upcLookupClient,
        clients.usdaClient,
      );
      expect(slice.incompleteProjectIds).toContain(project.shortcode);
      expect(slice.total).toBe(0);
    }
    const queue = await readWorkQueue(ctx.db, {
      input: workQueueInput.parse({
        family: "problem",
        reason: "projectsMissingBudget",
      }),
      memberPartyId: null,
      memberOnly: false,
    });
    expect(queue.meta.incompleteProjectIds).toContain(project.shortcode);

    expect(missing.incompleteProjectIds).toContain(project.shortcode);
    expect(missing.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "overdue_task",
          entityId: task.shortcode,
        }),
      ]),
    );
    const diagnostic = await runDiagnostic(
      ctx.db,
      "project-date-window-drift",
      { attentionItems: missing },
    );
    expect(diagnostic.status.state).toBe("stale");
    await drainStoredDerived(ctx.db);
    const settled = await computeAttentionItems(ctx.db, {
      projectIds: [project.id],
    });
    expect(settled.incompleteProjectIds).not.toContain(project.shortcode);
    const settledExclusion = await filtered({
      attentionExclude: ["missing_budget"],
    });
    if (settledExclusion.action !== "list")
      throw new Error("Expected Project list");
    expect(settledExclusion.items).toEqual([
      expect.objectContaining({ id: project.shortcode }),
    ]);
    expect(settledExclusion.meta.unresolvedCount ?? 0).toBe(0);

    expect(settled.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "overdue_task",
          entityId: task.shortcode,
        }),
      ]),
    );
  });
});
