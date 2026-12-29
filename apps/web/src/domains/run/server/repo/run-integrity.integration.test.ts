import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";

import {
  cookbookRunInput,
  ensureRun,
  finishCookbookExtractionRunRecord,
  resolveCookbookExtractionRunId,
  updateFileImportRunWorkProgress,
} from "./ensure-run";
import {
  completeMemberSessionAssignment,
  memberAssignmentOpen,
  startMemberSession,
} from "./member-session";

describe("Run write integrity", () => {
  const ctx = withTestDb();

  async function start(purpose: "file_import" | "background") {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose,
      trigger: "manual",
      execution: false,
    });
    const [row] = await getDb(ctx.db)
      .select({ code: run.shortcode })
      .from(run)
      .where(eq(run.id, id));
    return { id, code: parseShortcodeFor("run", row!.code) };
  }

  it("requires both the cookbook purpose and the owning member", async () => {
    const unrelated = await start("background");
    const owned = await start("file_import");
    const otherMember = { ...ctx.actor, userId: testUserId("synthetic-other") };

    expect(
      await resolveCookbookExtractionRunId(ctx.db, ctx.actor, owned.code),
    ).toBe(owned.id);
    await expect(
      resolveCookbookExtractionRunId(ctx.db, ctx.actor, unrelated.code),
    ).rejects.toThrow(/cookbook extraction Run owned by this member/);
    await expect(
      resolveCookbookExtractionRunId(ctx.db, otherMember, owned.code),
    ).rejects.toThrow(/cookbook extraction Run owned by this member/);
    for (const [actor, code] of [
      [ctx.actor, unrelated.code],
      [otherMember, owned.code],
    ] as const) {
      await expect(
        finishCookbookExtractionRunRecord(ctx.db, actor, {
          runId: code,
          status: "completed",
        }),
      ).rejects.toThrow(/cookbook extraction Run owned by this member/);
    }
  });

  it("serializes two file import progress reports", async () => {
    const { id } = await start("file_import");
    const input = {
      phase: "extract",
      label: "Extract recipes",
      unit: "recipes",
      total: 2,
      failures: 0,
    };
    await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransactionDatabase(ctx.db, async (tx) => {
          await updateFileImportRunWorkProgress(tx, id, {
            ...input,
            processed: 1,
          });
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        updateFileImportRunWorkProgress(ctx.db, id, { ...input, processed: 2 }),
    });
    const [row] = await getDb(ctx.db)
      .select({ progress: run.liveProgress })
      .from(run)
      .where(eq(run.id, id));
    expect(row?.progress?.sequence).toBe(2);
  });

  it("leaves a cancelled cookbook Run terminal on a late finish", async () => {
    const { id, code } = await start("file_import");
    await getDb(ctx.db)
      .update(run)
      .set({ status: "cancelled" })
      .where(eq(run.id, id));
    await expect(
      finishCookbookExtractionRunRecord(ctx.db, ctx.actor, {
        runId: code,
        status: "completed",
      }),
    ).rejects.toThrow(/no longer active/);
    await expect(
      resolveCookbookExtractionRunId(ctx.db, ctx.actor, code),
    ).rejects.toThrow(/no longer active/);
  });

  it("records progress on the completed keyed cookbook import Run", async () => {
    const id = await ensureRun(
      ctx.db,
      ctx.actor,
      cookbookRunInput("Synthetic cookbook"),
    );
    await updateFileImportRunWorkProgress(ctx.db, id, {
      phase: "import_recipes",
      label: "Importing recipes",
      unit: "recipes",
      processed: 1,
      total: 1,
      failures: 0,
      finished: true,
    });
    const [row] = await getDb(ctx.db)
      .select({ progress: run.liveProgress })
      .from(run)
      .where(eq(run.id, id));
    expect(row?.progress?.sequence).toBe(1);
  });

  it("leaves the first cookbook finish receipt intact on replay", async () => {
    const { id, code } = await start("file_import");
    const finish = (status: "completed" | "failed", summary: string) =>
      finishCookbookExtractionRunRecord(ctx.db, ctx.actor, {
        runId: code,
        status,
        summary,
      });
    await finish("completed", "Original completion");
    await expect(finish("completed", "Replay")).resolves.toEqual({ ok: true });
    await expect(finish("failed", "Late failure")).rejects.toThrow(
      /no longer active/,
    );
    const [row] = await getDb(ctx.db)
      .select({ state: run.status, notes: run.notes })
      .from(run)
      .where(eq(run.id, id));
    expect(row).toEqual({ state: "completed", notes: "Original completion" });
  });

  it("keeps an assignment open when work reappears before the Run lock", async () => {
    const record = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic member-session product",
    });
    const session = await startMemberSession(ctx.db, ctx.actor, [
      record.shortcode,
    ]);
    const { winner: id, loser: outcome } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransactionDatabase(ctx.db, async (tx) => {
          const [row] = await getDb(tx)
            .update(run)
            .set({ notes: "work appeared" })
            .where(eq(run.shortcode, session.run))
            .returning({ id: run.id });
          markWinnerReady();
          await releaseSignal;
          return row!.id;
        }),
      loser: () =>
        completeMemberSessionAssignment(
          ctx.db,
          ctx.actor,
          session.run,
          record.shortcode,
          async (db) => {
            const [row] = await getDb(db)
              .select({ notes: run.notes })
              .from(run)
              .where(eq(run.shortcode, session.run));
            return row?.notes === "work appeared";
          },
        ).then(
          () => null,
          (error: unknown) => error,
        ),
    });
    expect(outcome).toMatchObject({
      message: expect.stringContaining("no remaining Agent work"),
    });
    expect(await memberAssignmentOpen(ctx.db, id, record.shortcode)).toBe(true);
  });
});
