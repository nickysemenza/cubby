import { askState } from "@cubby/schemas/kernel/machinery";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { readRun } from "~/server/domains/run/repo/ai-work-state";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { awaitRunAsks, queueAsk } from "~/server/kernel/api";
import { expireAsks } from "~/server/kernel/ask";
import { defineAsk, defineModule } from "~/server/kernel/declare";
import { createKernel } from "~/server/kernel/kernel";
import { RUN_WAITER } from "~/server/kernel/vocab";
import { WorkSupersededError } from "~/server/kernel/work-errors";
import { withTestRunExecution } from "~/server/testing/background-queue";

import { assertWorkflowEffect, isWorkflowInterrupted } from "./execution";
import { advanceHostedReclassificationRun } from "./hosted-reclassification";

describe("Workflow effect admission", () => {
  const ctx = withTestDb();
  afterEach(() => setCfEnv(undefined));

  it("recognizes obsolete claim ownership through wrapped causes", () => {
    const error = new WorkSupersededError();
    expect(isWorkflowInterrupted(error)).toBe(true);
    expect(
      isWorkflowInterrupted(new Error("Publication failed", { cause: error })),
    ).toBe(true);
    expect(isWorkflowInterrupted(new Error("Synthetic item failure"))).toBe(
      false,
    );
  });

  // Workflow context must retain the RunDO fence across cancellation and replacement.
  it("rechecks current Run authority inside every publication transaction", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "running",
    });
    const publish = (notes = "published") =>
      withTransactionDatabase(ctx.db, async (tx) => {
        await assertWorkflowEffect(tx);
        await getDb(tx).execute(
          sql`UPDATE "Run" SET notes = ${notes} WHERE id = ${runId}`,
        );
      });
    await withTestRunExecution(ctx.db, runId, async (generation) => {
      await expect(publish()).resolves.toBeUndefined();
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "failed",
          failureCode: "user_cancelled",
          endedAt: new Date(),
        })
        .where(eq(run.id, runId));
      await expect(publish("stale")).rejects.toThrow(/interrupted|superseded/i);
      const savedRun = await getDb(ctx.db).execute<{ notes: string }>(
        sql`SELECT notes FROM "Run" WHERE id = ${runId}`,
      );
      expect(savedRun.rows[0]?.notes).toBe("published");
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "running",
          failureCode: null,
          endedAt: null,
          progress: sql`coalesce(${run.progress}, '{}'::jsonb) || jsonb_build_object('attempt', ${generation + 1}::int)`,
        })
        .where(eq(run.id, runId));
      await expect(publish()).rejects.toThrow(/interrupted|superseded/i);
    });
    await expect(publish()).resolves.toBeUndefined();
  });

  it("completes an AI-work Run across pages under hosted RunDO execution", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic reclassification member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    // Removed Emails settle without a provider or a model.
    const emails = [];
    for (const messageId of ["synthetic-one", "synthetic-two"])
      emails.push(
        await insertWithShortcode(ctx.db, "email", {
          ledgerPartyId: party.id,
          mailboxId: "synthetic-mailbox",
          messageId,
          checksum: "synthetic-checksum",
          classification: "unrelated",
          classificationStage: "rule",
          executionPolicy: "classification_only",
          status: "completed",
          deletedAt: new Date(),
        }),
      );
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_reclassify",
      trigger: "manual",
      status: "running",
      input: mailReclassifyRunInput.parse({
        kind: "mail_reclassify",
        mode: "relevance",
        mailboxId: "synthetic-mailbox",
        emails: emails.map((email) => ({
          emailId: email.id,
          checksum: email.checksum,
        })),
      }),
    });
    const first = await withTestRunExecution(ctx.db, runId, (attempt) =>
      advanceHostedReclassificationRun(ctx.db, { runId, attempt }),
    );
    expect(first).toBeTruthy();
    const second = await withTestRunExecution(ctx.db, runId, (attempt) =>
      advanceHostedReclassificationRun(ctx.db, { runId, attempt }),
    );
    expect(second).toBeFalsy();
    expect((await readRun(ctx.db, runId))?.status).toBe("completed");
  });

  it("links a Run's unsettled Asks and wakes the Run actor on Answer, failure, and expiry", async () => {
    const wake = vi.fn(async () => ({ status: "running" }));
    const promote = vi.fn(async () => ({ status: "running" }));
    const start = vi.fn(async () => ({ status: "running" }));
    const state = vi.fn(async () => ({ status: "running" }));
    const runStub = fromPartial({ wake, promote, start, state });
    setCfEnv(
      fromPartial<Env>({
        RUN: {
          idFromName: (name: string) =>
            name as unknown as ReturnType<Env["RUN"]["idFromName"]>,
          get: () => runStub,
          getByName: () => runStub,
        },
      }),
    );
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "running",
    });
    const ask = defineAsk({
      feature: "synthetic.run-answer-wake",
      producer: "model",
      promptVersion: "1",
      input: z.string(),
      output: z.literal("ok"),
      produce: async (input) => {
        if (input === "second") throw new Error("Synthetic unknown");
        return { output: "ok" as const };
      },
    });
    const kernel = createKernel([
      defineModule({ name: "synthetic.run-answer-wake", asks: [ask] }),
    ]);
    for (const input of ["first", "second"])
      await queueAsk(ctx.db, ask, input, { runId });
    await awaitRunAsks(ctx.db, runId);
    await awaitRunAsks(ctx.db, runId);
    const links = await getDb(ctx.db).execute<{ links: number }>(
      sql`SELECT count(*)::int AS links FROM "AskScope" WHERE "scopeKind" = ${RUN_WAITER} AND "runId" = ${runId}`,
    );
    expect(links.rows[0]?.links).toBe(2);

    await kernel.withAsk(ctx.db, ask, "first", { runId });
    expect(wake).toHaveBeenCalledTimes(1);

    await expect(
      kernel.withAsk(ctx.db, ask, "second", { runId }),
    ).rejects.toThrow("Synthetic unknown");
    expect(wake).toHaveBeenCalledTimes(2);

    const expired = await queueAsk(ctx.db, ask, "synthetic-expiry", { runId });
    await awaitRunAsks(ctx.db, runId);
    await getDb(ctx.db).execute(
      sql`UPDATE "Ask" SET state=${askState.enum.sent}, "claimDeadline"=now() WHERE id=${expired}::uuid`,
    );
    await expireAsks(ctx.db, kernel.registry);
    expect(wake).toHaveBeenCalledTimes(3);
  });
});
