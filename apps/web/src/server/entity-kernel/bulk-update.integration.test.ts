/**
 * Bulk writes must use the normal update contract: pantry changes stale recipe
 * costs, task changes resolve assignments/dependencies and run CalDAV guards,
 * dates are audited, and any failing row rolls back the entire selection.
 * Collection patches preserve each row's unrelated values. Scalar routing must
 * avoid hydrating records while domain writes retain their per-record hooks.
 */
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  findOrCreateVendor,
  readVendorById,
} from "~/server/domains/vendor/repo/vendor";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { executeEntitySelectionIds } from "~/server/entity-kernel/selection-ids";
import { createAppError } from "~/server/errors/app-error";
import {
  captureBackgroundQueue,
  drainDerivedRefreshFrontier,
} from "~/server/testing/background-queue";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  entityBulkUpdateCommandSchema,
  entityBulkUpdateResultSchema,
  type EntityKernelEntity,
} from "./contracts";

describe("generic bulk updates", () => {
  const ctx = withTestDb();
  let queue: ReturnType<typeof captureBackgroundQueue>;
  beforeEach(() => {
    queue = captureBackgroundQueue();
  });
  afterEach(() => queue.restore());
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
  const bulk = async (entity: string, ids: string[], data: unknown) =>
    executeEntityAs(
      context(),
      "bulkUpdate",
      entityBulkUpdateCommandSchema.parse({
        action: "bulkUpdate",
        entity,
        ids,
        data,
      }),
    );
  const read = async (entity: EntityKernelEntity, id: string) =>
    (await executeEntityAs(context(), "get", { entity, id, missing: "error" }))
      .item;

  it("patches structured allocations without replacing each transaction's other purchase", async () => {
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic allocation vendor",
    });
    const purchases = await Promise.all(
      ["A", "B", "C", "D"].map((orderId) =>
        createRepoEntity(ctx, "purchase", {
          vendorId: vendor.output.id,
          date: "2026-04-01",
          orderId: `synthetic-${orderId}`,
        }),
      ),
    );
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic allocation account",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
    });
    const transactions = await Promise.all(
      [0, 1].map((index) =>
        createRepoEntity(ctx, "financialTransaction", {
          accountId: account.output.id,
          kind: "purchase",
          status: "posted",
          postedDate: "2026-04-01",
          amount: 4,
          allocations: [{ purchaseId: purchases[index]!.output.id, amount: 4 }],
        }),
      ),
    );
    await bulk(
      "financialTransaction",
      transactions.map((item) => item.output.id),
      {
        amount: 10,
        allocations: [
          {
            op: "add",
            key: { purchaseId: purchases[2]!.output.id },
            value: { amount: 6 },
          },
        ],
      },
    );
    for (const [index, transaction] of transactions.entries()) {
      expect(
        await read("financialTransaction", transaction.output.id),
      ).toMatchObject({
        allocations: expect.arrayContaining([
          expect.objectContaining({
            purchaseId: purchases[index]!.output.id,
            amount: 4,
          }),
          expect.objectContaining({
            purchaseId: purchases[2]!.output.id,
            amount: 6,
          }),
        ]),
      });
    }
    await bulk(
      "financialTransaction",
      transactions.map((item) => item.output.id),
      {
        allocations: [
          { op: "remove", key: { purchaseId: purchases[2]!.output.id } },
          {
            op: "add",
            key: { purchaseId: purchases[3]!.output.id },
            value: { amount: 6 },
          },
        ],
      },
    );
    for (const [index, transaction] of transactions.entries())
      expect(
        await read("financialTransaction", transaction.output.id),
      ).toMatchObject({
        allocations: expect.arrayContaining([
          expect.objectContaining({
            purchaseId: purchases[index]!.output.id,
            amount: 4,
          }),
          expect.objectContaining({
            purchaseId: purchases[3]!.output.id,
            amount: 6,
          }),
        ]),
      });
  });

  it("runs task guards for every row and rolls earlier writes back on refusal", async () => {
    const first = await createRepoEntity(ctx, "task", {
      name: "Synthetic guarded first",
      trade: "other",
    });
    const second = await createRepoEntity(ctx, "task", {
      name: "Synthetic guarded second",
      trade: "other",
    });
    const outside = await createRepoEntity(ctx, "task", {
      name: "Synthetic outside bulk scope",
      trade: "other",
    });
    const seen: string[] = [];
    const base = context();
    await expect(
      executeEntityAs(
        {
          ...base,
          caldavHooks: {
            task: {
              beforeUpdate: async (_tx, id) => {
                seen.push(id);
                if (id === second.entityId)
                  throw new Error("Synthetic calendar refusal");
              },
            },
          },
        },
        "bulkUpdate",
        {
          entity: "task",
          ids: [first.output.id, second.output.id],
          data: { status: "done" },
        },
      ),
    ).rejects.toThrow("Synthetic calendar refusal");
    expect(seen).toEqual([first.entityId, second.entityId]);
    expect(await read("task", first.output.id)).toMatchObject({
      status: "not_started",
    });
    expect(await read("task", second.output.id)).toMatchObject({
      status: "not_started",
    });
    await drainDerivedRefreshFrontier(ctx.db);
    const matching = await executeEntitySelectionIds(context(), {
      entity: "task",
      filters: { search: "Synthetic guarded" },
      limit: 10,
    });
    expect(matching.ids.sort()).toEqual(
      [first.output.id, second.output.id].sort(),
    );
    const result = await executeEntityAs(
      {
        ...base,
        caldavHooks: {
          task: {
            beforeUpdate: async (_tx, id) => {
              if (id === second.entityId)
                throw createAppError(
                  "CLASSIFICATION_POLICY_REFUSED",
                  "Choose a different status.",
                );
            },
          },
        },
      },
      "bulkUpdate",
      {
        entity: "task",
        ids: [first.output.id, second.output.id],
        data: { status: "done" },
      },
    );
    expect(entityBulkUpdateResultSchema.parse(result)).toMatchObject({
      updatedReferences: [{ entity: "task", id: first.output.id }],
      skipped: [
        {
          entity: "task",
          id: second.output.id,
          message: "Choose a different status.",
        },
      ],
    });
    expect(await read("task", first.output.id)).toMatchObject({
      status: "done",
    });
    expect(await read("task", second.output.id)).toMatchObject({
      status: "not_started",
    });
    await bulk("task", matching.ids, { status: "done" });
    for (const selected of [first, second])
      expect(await read("task", selected.output.id)).toMatchObject({
        status: "done",
      });
    expect(await read("task", outside.output.id)).toMatchObject({
      status: "not_started",
    });
  });

  it("rolls back a Brand reference collision and reports the conflicting selection", async () => {
    const first = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic collision",
        brandId: await findOrCreateVendor(ctx.db, "Synthetic Alpha"),
      }),
      ctx.actor,
    );
    const second = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic collision",
        brandId: await findOrCreateVendor(ctx.db, "Synthetic Beta"),
      }),
      ctx.actor,
    );
    const bystander = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic collision bystander",
        brandId: await findOrCreateVendor(ctx.db, "Synthetic Gamma"),
      }),
      ctx.actor,
    );
    await expect(
      bulk("product", [first.id, second.id, bystander.id], {
        brandId: (
          await readVendorById(
            ctx.db,
            await findOrCreateVendor(ctx.db, "Synthetic Shared"),
          )
        ).id,
      }),
    ).rejects.toThrow(
      /Bulk product update failed at row PRD-\w+; 3 selected rows/,
    );
    expect(await read("product", first.id)).toMatchObject({
      fields: {
        brandName: {
          result: {
            decision: { outcome: { kind: "value", value: "Synthetic Alpha" } },
          },
        },
      },
    });
    expect(await read("product", second.id)).toMatchObject({
      fields: {
        brandName: {
          result: {
            decision: { outcome: { kind: "value", value: "Synthetic Beta" } },
          },
        },
      },
    });
    expect(await read("product", bystander.id)).toMatchObject({
      fields: {
        brandName: {
          result: {
            decision: { outcome: { kind: "value", value: "Synthetic Gamma" } },
          },
        },
      },
    });
  });

  it("adds and removes bulk list values without replacing row-specific values", async () => {
    const first = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic list first",
        tags: ["mount-a", "old"],
      }),
      ctx.actor,
    );
    const second = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic list second", tags: ["mount-b"] }),
      ctx.actor,
    );
    await bulk("product", [first.id, second.id], {
      tags: [
        { op: "add", key: "shared" },
        { op: "remove", key: "old" },
      ],
    });
    expect(await read("product", first.id)).toMatchObject({
      fields: {
        tags: {
          result: {
            decision: {
              outcome: { kind: "value", value: ["mount-a", "shared"] },
            },
          },
        },
      },
    });
    expect(await read("product", second.id)).toMatchObject({
      fields: {
        tags: {
          result: {
            decision: {
              outcome: { kind: "value", value: ["mount-b", "shared"] },
            },
          },
        },
      },
    });
    await expect(
      bulk("product", [first.id], { tags: ["replacement"] }),
    ).rejects.toThrow(/tags|Invalid input/);
  });
});
