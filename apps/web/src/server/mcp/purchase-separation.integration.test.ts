import { purchaseSeparationPreview } from "@cubby/schemas/financial-booking";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { mergePurchases } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, purchase } from "~/server/db/schema";
import { readWriteReceiptHeader } from "~/server/db/write-recorder";
import { runUndoMerge } from "~/server/generic/merge/operations/merge-undo.server";
import { requireActor } from "~/server/http/request-context";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { createMcpServer } from "./server";

describe("public Purchase separation", () => {
  const ctx = withTestDb();

  async function seedMerge() {
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Returns Desk",
    });
    const date = "2026-09-12";
    const keep = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
    });
    const donor = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: keep.id,
      date,
      name: "Synthetic return",
      cost: -1500n,
      costType: "materials",
      trade: "other",
      lineKind: "principal",
    });
    const donorLine = await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: donor.id,
      date,
      name: "Synthetic shipping",
      cost: 200n,
      costType: "materials",
      trade: "other",
      lineKind: "shipping",
    });
    const { receiptId } = await mergePurchases(
      ctx.db,
      { keepId: keep.shortcode, mergeIds: [donor.shortcode] },
      ctx.actor,
    );
    if (!receiptId) throw new Error("Purchase merge did not write a receipt");
    const readBook = async () => {
      const db = getDb(ctx.db);
      const [[spend], live] = await Promise.all([
        db
          .select({ minor: sql<string>`sum(${expense.cost})::text` })
          .from(expense)
          .innerJoin(
            purchase,
            and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
          )
          .where(
            and(
              inArray(purchase.id, [keep.id, donor.id]),
              eq(expense.future, false),
              notDeleted(expense),
            ),
          ),
        db
          .select({ id: purchase.id })
          .from(purchase)
          .where(
            and(
              inArray(purchase.id, [keep.id, donor.id]),
              notDeleted(purchase),
            ),
          )
          .orderBy(purchase.id),
      ]);
      return {
        spend: spend?.minor,
        live: live.map(({ id }) => id),
        closed: Boolean(
          (await readWriteReceiptHeader(ctx.db, receiptId))?.undoneAt,
        ),
      };
    };
    return { keep, donor, donorLine, receiptId, readBook, vendor };
  }

  function call(
    tool: "entity" | "finance" | "finance_read",
    action: string,
    input: Record<string, string>,
  ) {
    return callMcpTool(
      createMcpServer(),
      tool,
      { action, input },
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );
  }

  const preview = (purchaseId: string, receiptId: string) =>
    call("finance_read", "preview_purchase_separation", {
      purchaseId,
      receiptId,
    });

  it("returns signed spend, requires a matching preview and replays the exact commit", async () => {
    const { keep, donor, receiptId, readBook, vendor } = await seedMerge();
    const another = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-12",
    });
    const input = { id: keep.shortcode, receiptId };
    const before = await readBook();
    expect(before).toEqual({ spend: "-1300", live: [keep.id], closed: false });

    const missing = await call("entity", "undo_merge", input);
    expect(missing.isError).toBe(true);
    expect(missing._meta?.["cubby/error"]).toMatchObject({
      reason: "INVALID_INPUT",
    });
    expect((await preview(another.shortcode, receiptId)).isError).toBe(true);

    const reviewed = purchaseSeparationPreview.parse(
      (await preview(keep.shortcode, receiptId)).structuredContent,
    );
    expect(reviewed).toEqual({
      beforeMinor: "-1300",
      afterMinor: "-1300",
      expectedState: expect.any(String),
    });
    const { expectedState } = reviewed;
    const mismatched = await call("entity", "undo_merge", {
      ...input,
      id: another.shortcode,
      expectedState,
    });
    expect(mismatched.structuredContent).toMatchObject({
      status: "refused",
      changedRecords: [],
    });
    expect(await readBook()).toEqual(before);

    const undone = await call("entity", "undo_merge", {
      ...input,
      expectedState,
    });
    expect(undone.structuredContent).toMatchObject({
      status: "undone",
      receiptId,
      alreadyUndone: false,
    });
    const after = {
      spend: reviewed.afterMinor,
      live: [keep.id, donor.id].sort(),
      closed: true,
    };
    expect(await readBook()).toEqual(after);

    const replay = await call("entity", "undo_merge", {
      ...input,
      expectedState,
    });
    expect(replay.structuredContent).toMatchObject({
      status: "undone",
      alreadyUndone: true,
    });
    const wrongToken = await call("entity", "undo_merge", {
      ...input,
      expectedState: expectedState + "-different",
    });
    expect(wrongToken._meta?.["cubby/error"]).toMatchObject({
      reason: "RECORD_WORK_STALE",
    });
    expect((await preview(keep.shortcode, receiptId)).isError).toBe(true);
    expect(await readBook()).toEqual(after);
  });

  it("rejects a preview after spending changes and names the blocking record on a fresh preview", async () => {
    const { keep, donorLine, receiptId, readBook, vendor } = await seedMerge();
    const { expectedState } = purchaseSeparationPreview.parse(
      (await preview(keep.shortcode, receiptId)).structuredContent,
    );
    const newOwner = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-12",
    });
    await getDb(ctx.db)
      .update(expense)
      .set({ purchaseId: newOwner.id })
      .where(eq(expense.id, donorLine.id));
    const edited = await readBook();

    const stale = await call("entity", "undo_merge", {
      entity: "purchase",
      id: keep.shortcode,
      receiptId,
      expectedState,
    });
    expect(stale.isError).toBe(true);
    expect(stale._meta?.["cubby/error"]).toMatchObject({
      reason: "RECORD_WORK_STALE",
    });
    const blocked = await preview(keep.shortcode, receiptId);
    expect(blocked.isError).toBe(true);
    expect(blocked._meta?.["cubby/error"]).toMatchObject({
      reason: "RECORD_WORK_STALE",
      blockers: expect.arrayContaining([
        expect.objectContaining({
          code: "column_changed",
          byTargetId: { [donorLine.shortcode]: 1 },
        }),
      ]),
    });
    expect(await readBook()).toEqual(edited);
  });

  it("rejects an old preview when the receipt closed through another path", async () => {
    const { keep, receiptId, readBook } = await seedMerge();
    const { expectedState } = purchaseSeparationPreview.parse(
      (await preview(keep.shortcode, receiptId)).structuredContent,
    );
    const input = { id: keep.shortcode, receiptId };
    expect(await runUndoMerge(ctx.db, input, ctx.actor)).toMatchObject({
      status: "undone",
    });
    const after = await readBook();

    const rejected = await call("entity", "undo_merge", {
      ...input,
      expectedState,
    });
    expect(rejected.isError).toBe(true);
    expect(rejected._meta?.["cubby/error"]).toMatchObject({
      reason: "RECORD_WORK_STALE",
    });
    expect(await readBook()).toEqual(after);
  });
});
