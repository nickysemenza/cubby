import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import type { PurchaseUpdateData } from "@cubby/schemas/purchase";
import { and, eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import * as exchangeRates from "~/domains/fx/server/repo/exchange-rate";
import * as fx from "~/domains/fx/server/repo/fx-snap";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { purchaseReadSnapshot } from "~/server/db/read-snapshot-schema";
import { auditLog, purchase } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import {
  executeEntityAs,
  executeEntityUpdates,
} from "~/server/entity-kernel/execute";
import { createTestRequestContext } from "~/server/testing/request-context";

import { updatePurchases } from "./purchase";

describe("Purchase batch saves", () => {
  const ctx = withTestDb();
  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );

  const purchases = async (count: number) => {
    const vendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic batch vendor",
    });
    const rows = [];
    for (let index = 0; index < count; index++)
      rows.push(
        await createRepoEntity(ctx, "purchase", {
          vendorId: vendor.output.id,
          date: "2026-04-01",
        }),
      );
    return rows;
  };

  const state = async (id: PurchaseId) => {
    const db = getDb(ctx.db);
    const [row] = await db.select().from(purchase).where(eq(purchase.id, id));
    const [snapshot] = await db
      .select()
      .from(purchaseReadSnapshot)
      .where(eq(purchaseReadSnapshot.purchaseId, id));
    const assignments = await db
      .select({
        slot: decision.slot,
        kind: decision.kind,
        value: decision.value,
        actorKind: decision.actorKind,
        actorId: decision.actorId,
      })
      .from(decision)
      .where(
        and(
          eq(decision.subject, `purchase:${id}`),
          eq(decision.channel, "assignment"),
        ),
      );
    const audits = await db
      .select({
        changes: auditLog.changes,
        userId: auditLog.userId,
        channel: auditLog.channel,
        writeSource: auditLog.writeSource,
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, id),
          eq(auditLog.action, "update"),
        ),
      );
    return { row, snapshot, assignments, audits };
  };

  const command = (
    row: Awaited<ReturnType<typeof purchases>>[number],
    data: PurchaseUpdateData,
  ) => ({
    entity: "purchase" as const,
    action: "update" as const,
    id: parseShortcodeFor("purchase", row.output.id),
    data,
  });

  it("records one field-bearing creation for a Purchase", async () => {
    const [row] = await purchases(1);
    const entries = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityId, row!.entityId),
          eq(auditLog.action, "create"),
        ),
      );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.changes?.date?.to).toBe("2026-04-01");
  });

  it("matches single rows, Decisions, audit diffs and snapshots", async () => {
    const [single, batch, noOpSingle, noOpBatch] = await purchases(4);
    const { output: member } = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic purchaser",
      kind: "member",
    });
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic project",
      defaultTrade: "building",
    });
    const changed = {
      purchaserOverrideId: member.id,
      defaultProjectId: project.id,
      spendingCategoryId: null,
      sourceCurrency: "EUR",
      sourceStatedTotalMinor: 1234,
      statedTotal: 14.53,
      fxRate: 1.1774716,
      displayLabel: " Synthetic label ",
    } satisfies PurchaseUpdateData;
    const noOp = { date: "2026-04-01", notes: null };
    const before = await state(noOpBatch!.entityId);
    await executeEntityAs(context(), "update", command(single!, changed));
    await executeEntityAs(context(), "update", command(noOpSingle!, noOp));
    const result = await executeEntityUpdates(
      context(),
      [command(batch!, changed), command(noOpBatch!, noOp)],
      "reference",
    );
    expect(result?.map((outcome) => outcome.ok)).toEqual([true, true]);

    for (const [expectedId, actualId] of [
      [single!.entityId, batch!.entityId],
      [noOpSingle!.entityId, noOpBatch!.entityId],
    ] as const) {
      const expected = await state(expectedId);
      const actual = await state(actualId);
      expect(actual.row).toEqual({
        ...expected.row,
        id: actualId,
        shortcode: actual.row!.shortcode,
        createdAt: actual.row!.createdAt,
        updatedAt: actual.row!.updatedAt,
      });
      expect(actual.snapshot).toEqual({
        ...expected.snapshot,
        purchaseId: actualId,
        updatedAt: actual.snapshot!.updatedAt,
      });
      expect(actual.assignments).toHaveLength(expected.assignments.length);
      expect(actual.assignments).toEqual(
        expect.arrayContaining(expected.assignments),
      );
      expect(actual.audits).toHaveLength(expected.audits.length);
      expect(actual.audits).toEqual(expect.arrayContaining(expected.audits));
    }
    const updated = await state(batch!.entityId);
    expect(updated.row).toMatchObject({
      fxStatus: "manual",
      statedTotal: 1453n,
    });
    expect(updated.audits.map(({ changes }) => changes?.statedTotal)).toEqual([
      { from: null, to: "1453" },
    ]);
    const equal = await state(noOpBatch!.entityId);
    expect(equal.row!.updatedAt).toEqual(before.row!.updatedAt);
    expect(equal.audits).toEqual([]);
    expect(equal.assignments).toHaveLength(2);
    expect(equal.assignments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slot: "date",
          kind: "set",
          value: "2026-04-01",
        }),
        expect.objectContaining({ slot: "notes", kind: "none", value: null }),
      ]),
    );
  });

  it("rolls back rows, Decisions, audits, snapshots and queued FX on a middle refusal", async () => {
    const rows = await purchases(3);
    const before = await Promise.all(
      rows.map(({ entityId }) => state(entityId)),
    );
    const fxQueue = vi.spyOn(fx, "snapForeignPurchasesFxAfterCommit");
    const rate = vi
      .spyOn(exchangeRates, "getOrFetchExchangeRate")
      .mockResolvedValue(null);
    try {
      const edits = [
        command(rows[0]!, {
          sourceCurrency: "EUR",
          sourceStatedTotalMinor: 1234,
        }),
        command(rows[1]!, {
          lifecycleDisposition: "cancelled",
          statedTotal: 0,
        }),
        command(rows[2]!, { notes: "Synthetic trailing note" }),
      ];
      await expect(
        updatePurchases(ctx.db, edits, ctx.actor),
      ).rejects.toMatchObject({
        reason: "CONSTRAINT_VIOLATION",
        message: expect.stringContaining(
          `${edits[1]!.id}: Cancellation requires`,
        ),
      });
      expect(fxQueue).toHaveBeenCalledWith(expect.anything(), [
        rows[0]!.entityId,
      ]);
      expect(rate).not.toHaveBeenCalled();
      expect(
        await Promise.all(rows.map(({ entityId }) => state(entityId))),
      ).toEqual(before);
    } finally {
      rate.mockRestore();
      fxQueue.mockRestore();
    }
  });

  it("names the failed Purchase and preserves the inherited policy blockers", async () => {
    const rows = await purchases(3);
    const category = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Synthetic category without products",
      productExpectation: "not_allowed",
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic linked product",
      brandId: null,
    });
    const { output: line } = await createRepoEntity(ctx, "expense", {
      name: "Synthetic line",
      date: "2026-04-01",
      purchaseId: rows[1]!.output.id,
      productId: product.shortcode,
      productQuantity: 1,
      cost: 12,
      costType: "materials",
      trade: "other",
    });
    const before = await Promise.all(
      rows.map(({ entityId }) => state(entityId)),
    );
    const edits = rows.map((row, index) =>
      command(row, {
        spendingCategoryId: category.shortcode,
        notes: `Synthetic patch ${index}`,
      }),
    );
    await expect(
      updatePurchases(ctx.db, edits, ctx.actor),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(`${edits[1]!.id}:`),
      blockers: expect.arrayContaining([
        expect.objectContaining({ byTargetId: { [line.id]: 1 } }),
      ]),
    });
    expect(
      await Promise.all(rows.map(({ entityId }) => state(entityId))),
    ).toEqual(before);
  });

  it("applies order identity moves and repeated edits in sibling order", async () => {
    const [first, second] = await purchases(2);
    const orderId = "SYNTHETIC-MOVE";
    await executeEntityAs(context(), "update", command(first!, { orderId }));
    const edits = [
      command(first!, { orderId: null, imageOrder: [] }),
      command(second!, { orderId }),
      command(second!, { notes: "Synthetic note after move" }),
      command(second!, { notes: null }),
    ];
    const receipts = await updatePurchases(ctx.db, edits, ctx.actor);
    expect(receipts.map(({ shortcode }) => shortcode)).toEqual(
      edits.map(({ id }) => id),
    );
    expect((await state(first!.entityId)).row).toMatchObject({ orderId: null });
    expect((await state(second!.entityId)).row).toMatchObject({
      orderId,
      notes: null,
    });
  });

  it("keeps kernel statements flat across 3 and 16 distinct edits", async () => {
    const rows = await purchases(19);
    const update = (selected: typeof rows) =>
      executeEntityUpdates(
        context(),
        selected.map(({ output }, index) => ({
          entity: "purchase",
          action: "update",
          id: output.id,
          data: {
            notes: `Synthetic note ${index}`,
            displayLabel: ` Label ${index} `,
            statedTotal: index + 0.23,
            defaultTrade: null,
          },
        })),
        "reference",
      );
    const small = await withDatabaseOperationMetrics(async (metrics) => {
      const result = await update(rows.slice(0, 3));
      expect(result?.every((outcome) => outcome.ok)).toBe(true);
      return metrics.queryCount;
    });
    await withDatabaseOperationMetrics(async (metrics) => {
      const result = await expectStatementBudget(() => update(rows.slice(3)), {
        statements: Math.min(35, small),
        parameters: 96,
      });
      expect(result).toHaveLength(16);
      expect(result?.every((outcome) => outcome.ok)).toBe(true);
      expect(metrics.queryCount).toBe(small);
    });
  });
});
