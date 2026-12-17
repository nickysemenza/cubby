import { testUserId } from "@cubby/schemas/testing";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { withoutDerivedCapture } from "~/server/generic/derived/repo/write-capture";
import { drainDerivedWrites } from "~/server/generic/derived/service/drain";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import { createTestRequestContext } from "~/server/testing/request-context";
import { derivedComputes } from "~/server/workflows/derived-computes";

describe("project rollups follow member writes", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());

  const kernel = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );

  const expenseCount = async (
    projectId: string,
    path = "{rollup,expenseCount}",
  ) => {
    const { rows } = await unwrapDb(ctx.db).execute<{ count: number | null }>(
      sql`SELECT (rollups #>> ${path}::text[])::int AS count
        FROM "ProjectReadSnapshot" WHERE "entityId" = ${projectId}::uuid`,
    );
    return rows[0]?.count ?? null;
  };
  const subtreeCount = (projectId: string) =>
    expenseCount(projectId, "{rollup,subtree,expenseCount}");
  const stale = async (projectId: string) =>
    (await loadStoredDerived(ctx.db, "project", [projectId], ["rollups"]))
      .get(projectId)
      ?.get("rollups")?.stale;
  const captured = async (table: string) => {
    const { rows } = await unwrapDb(ctx.db).execute<{
      op: string;
      columns: string[] | null;
      previous: Record<string, string[]> | null;
    }>(
      sql`SELECT op, columns, previous FROM "DerivedDirtyTarget" WHERE compute = ${`table:${table}`} ORDER BY "dirtyAt"`,
    );
    return rows;
  };
  const drainAll = async () => {
    for (let page = 0; page < 20; page++)
      if (!(await drainDerivedWrites(ctx.db, derivedComputes)).more) return;
    throw new Error("Captured writes did not drain");
  };

  it("refreshes the new and the previous project after expense and bulk purchase writes", async () => {
    const travel = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic travel",
    });
    const trip = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic trip",
      parentProjectId: travel.id,
    });
    const other = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic other",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic diner",
    });
    const defaulted = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      defaultProjectId: trip.id,
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic platter",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 1500n,
      date: "2026-10-07",
      purchaseId: defaulted.id,
    });
    const loose = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
    });
    const line = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic wrap",
      costType: "materials",
      trade: "planning",
      lineKind: "principal",
      cost: 900n,
      date: "2026-10-08",
      purchaseId: loose.id,
    });
    await drainAll();
    queue.messages.length = 0;
    expect(await expenseCount(trip.id)).toBe(1);
    expect(await subtreeCount(travel.id)).toBe(1);
    expect(await stale(trip.id)).toBe(false);

    await executeEntity(kernel(), {
      action: "bulkUpdate",
      entity: "expense",
      ids: [line.shortcode],
      data: { projectId: trip.shortcode },
    });
    // The write committed with the refresh it owes, and woke the drain.
    expect(await captured("Expense")).toEqual([
      expect.objectContaining({
        op: "update",
        columns: expect.arrayContaining(["projectId"]),
      }),
    ]);
    expect(await stale(trip.id)).toBe(true);
    expect(queue.messages).toContainEqual(
      expect.objectContaining({ kind: "derived_drain" }),
    );
    await queue.drain(ctx.db);
    expect(await captured("Expense")).toEqual([]);
    expect(await stale(trip.id)).toBe(false);
    expect(await expenseCount(trip.id)).toBe(2);
    expect(await subtreeCount(travel.id)).toBe(2);

    await executeEntity(kernel(), {
      action: "bulkUpdate",
      entity: "purchase",
      ids: [defaulted.shortcode],
      data: { defaultProjectId: other.shortcode },
    });
    // The purchase writer records the project its lines left.
    expect(await captured("Purchase")).toEqual([
      expect.objectContaining({
        op: "update",
        previous: expect.objectContaining({ defaultProjectId: [trip.id] }),
      }),
    ]);
    await queue.drain(ctx.db);
    expect(await expenseCount(trip.id)).toBe(1);
    expect(await expenseCount(other.id)).toBe(1);
    expect(await subtreeCount(travel.id)).toBe(1);
    expect(await stale(other.id)).toBe(false);
  });

  it("captures nothing for a write that changes no value or that a publisher makes", async () => {
    const project = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic shed",
    });
    await drainAll();
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Project" SET name = name WHERE id = ${project.id}::uuid`,
    );
    expect(await captured("Project")).toEqual([]);
    // A rolled-back write records nothing and wakes nothing.
    queue.messages.length = 0;
    await expect(
      unwrapDb(ctx.db).transaction(async (tx) => {
        await tx.execute(
          sql`UPDATE "Project" SET name = 'Synthetic attic' WHERE id = ${project.id}::uuid`,
        );
        throw new Error("synthetic rollback");
      }),
    ).rejects.toThrow("synthetic rollback");
    expect(await captured("Project")).toEqual([]);
    expect(queue.messages).toEqual([]);
    await unwrapDb(ctx.db).transaction(async (tx) => {
      await withoutDerivedCapture(tx, () =>
        tx.execute(
          sql`UPDATE "Project" SET name = 'Synthetic barn' WHERE id = ${project.id}::uuid`,
        ),
      );
      await tx.execute(
        sql`UPDATE "Project" SET name = 'Synthetic loft' WHERE id = ${project.id}::uuid`,
      );
    });
    // Capture comes back on once the publish ends.
    expect(await captured("Project")).toEqual([
      expect.objectContaining({ op: "update", columns: ["name"] }),
    ]);
  });
});
