import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { buildEntityReport } from "~/server/generic/entity-report/repo";
import { drainStoredDerived } from "~/server/testing/background-queue";

const ctx = withTestDb("mcp");

it("keeps a fully priced sibling's remaining budget available", async () => {
  const { output: parent } = await createRepoEntity(ctx, "project", {
    name: "Synthetic parent",
    costEstimate: 500,
  });
  const child = async (name: string) =>
    (
      await createRepoEntity(ctx, "project", {
        name,
        parentProjectId: parent.id,
        costEstimate: 100,
      })
    ).output;
  const priced = await child("Synthetic priced branch");
  const unpriced = await child("Synthetic unpriced branch");
  const { output: grandchild } = await createRepoEntity(ctx, "project", {
    name: "Synthetic unpriced descendant",
    parentProjectId: unpriced.id,
  });
  for (const [projectId, cost] of [
    [priced.id, 35],
    [grandchild.id, null],
  ] as const) {
    await createRepoEntity(ctx, "expense", {
      name: "Synthetic expense",
      cost,
      date: "2026-07-01",
      future: false,
      costType: "materials",
      trade: "other",
      projectId,
    });
  }
  await drainStoredDerived(ctx.db);
  const report = await buildEntityReport(
    ctx.db,
    { slot: "project.budget", scope: { kind: "record", id: parent.id } },
    async () => null,
    ctx.actor,
  );
  const table = report.blocks.find((block) => block.kind === "table");
  if (!table || table.kind !== "table")
    throw new Error("Missing sub-project table");
  const remaining = table.columns.indexOf("Remaining");
  expect(table.rows.find((row) => row.id === priced.id)?.cells[remaining]).toBe(
    "$65.00",
  );
  expect(
    table.rows.find((row) => row.id === unpriced.id)?.cells[remaining],
  ).toBe("—");
});
