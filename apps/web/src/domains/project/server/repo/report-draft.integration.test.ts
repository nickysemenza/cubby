import {
  projectReportEstimate,
  projectReportOutline,
} from "@cubby/schemas/project-report";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { expenseAnalytics } from "~/domains/expense/server/repo/analytics";

import {
  readProjectReport,
  saveProjectReportDraft,
  undoProjectReportDraft,
} from "./report-draft";
import { projectReportPacket } from "./report-packet";

const outline = (name: string) =>
  projectReportOutline.parse({
    lead: "Synthetic outline.",
    phases: [
      {
        key: "rough-in",
        name,
        startDate: "2024-01-01",
        endDate: "2024-01-31",
        trades: ["plumbing"],
        workedBy: "self",
        description: "Synthetic phase",
      },
    ],
  });
const estimate = (phaseKey: string) =>
  projectReportEstimate.parse({
    basis: { location: "Testville", pricedAsOf: "2024" },
    lines: [
      {
        phaseKey,
        trade: "plumbing",
        description: "Synthetic plumbing",
        low: 500,
        likely: 700,
        high: 900,
        reasoning: "Synthetic",
      },
    ],
    gcMarkup: { low: 10, likely: 20, high: 25, reasoning: "Synthetic" },
  });

describe("project report", () => {
  const ctx = withTestDb();

  it("folds the subtree ledger to the same net as expense analytics", async () => {
    const { output: root } = await createRepoEntity(ctx, "project", {
      name: "test report root",
    });
    const { output: child } = await createRepoEntity(ctx, "project", {
      name: "test report child",
      parentProjectId: root.id,
    });
    for (const [projectId, trade, cost, date, future] of [
      [root.id, "plumbing", 100.25, "2024-01-15", false],
      [child.id, "electrical", 40.1, "2024-03-02", false],
      [child.id, "electrical", -10.05, "2024-03-09", false],
      [child.id, "electrical", 75, "2024-04-01", true],
    ] as const)
      await createRepoEntity(ctx, "expense", {
        date,
        trade,
        costType: "materials",
        name: `test report ${trade} ${cost}`,
        projectId,
        cost,
        future,
      });

    const report = await readProjectReport(ctx.db, root.id);
    const analytics = await expenseAnalytics(ctx.db, {
      projectId: root.id,
      includeSubProjects: true,
    });
    expect(report.net).toBe(130.3);
    expect(report.net + report.committed).toBeCloseTo(analytics.summary.net, 6);
    expect(report.committed).toBe(75);
    expect(report.months).toEqual(["2024-01", "2024-02", "2024-03"]);
    expect(report.monthly).toEqual([100.25, 0, 30.05]);
    expect(report.outline).toBeNull();
    expect(report.comparison).toBeNull();

    const { markdown } = await projectReportPacket(ctx.db, root.id);
    expect(markdown).toContain("test report plumbing 100.25");
    expect(markdown).toContain("The current outline revision is null");
  });

  it("refuses a stale save, and undo restores the previous revision", async () => {
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "test report drafts",
    });
    const save = (name: string, replacesRevision: number | null) =>
      saveProjectReportDraft(
        ctx.db,
        {
          kind: "outline",
          projectId: project.id,
          replacesRevision,
          content: outline(name),
        },
        ctx.actor,
      );
    const undo = (revision: number) =>
      undoProjectReportDraft(
        ctx.db,
        { projectId: project.id, kind: "outline", revision },
        ctx.actor,
      );
    const current = async () =>
      (await readProjectReport(ctx.db, project.id)).outline;

    expect(await save("First", null)).toMatchObject({ revision: 1 });
    await expect(save("Blind overwrite", null)).rejects.toThrow(/revision 1/u);
    expect(await save("Second", 1)).toMatchObject({ revision: 2 });
    await expect(undo(1)).rejects.toThrow(/revision 2/u);
    expect(await undo(2)).toMatchObject({ revision: 1 });
    expect((await current())?.content.phases[0]?.name).toBe("First");
    // A new save never reuses an undone number.
    expect(await save("Third", 1)).toMatchObject({ revision: 3 });
    expect(await undo(3)).toMatchObject({ revision: 1 });
    expect(await undo(1)).toMatchObject({ revision: null });
    expect(await current()).toBeNull();
  });

  it("ties estimate lines to saved phases and photos to the project", async () => {
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "test report references",
    });
    const saveEstimate = (phaseKey: string) =>
      saveProjectReportDraft(
        ctx.db,
        {
          kind: "estimate",
          projectId: project.id,
          replacesRevision: null,
          content: estimate(phaseKey),
        },
        ctx.actor,
      );
    await expect(saveEstimate("rough-in")).rejects.toThrow(/no phase named/u);
    const withPhoto = outline("Photo");
    withPhoto.photos.hero = "IMG-ZZZZ" as typeof withPhoto.photos.hero;
    await expect(
      saveProjectReportDraft(
        ctx.db,
        {
          kind: "outline",
          projectId: project.id,
          replacesRevision: null,
          content: withPhoto,
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/Attach these images/u);
    await saveProjectReportDraft(
      ctx.db,
      {
        kind: "outline",
        projectId: project.id,
        replacesRevision: null,
        content: outline("Rough-in"),
      },
      ctx.actor,
    );
    await saveEstimate("rough-in");
    expect(
      (await readProjectReport(ctx.db, project.id)).comparison,
    ).toMatchObject({ direct: { likely: 700 }, withGc: { likely: 840 } });
    // Undoing the outline keeps the estimate and its totals.
    await undoProjectReportDraft(
      ctx.db,
      { projectId: project.id, kind: "outline", revision: 1 },
      ctx.actor,
    );
    expect(await readProjectReport(ctx.db, project.id)).toMatchObject({
      outline: null,
      phases: [],
      unphasedHandsOff: { likely: 700 },
      comparison: { direct: { likely: 700 } },
    });
  });
});
