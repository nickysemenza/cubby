import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { readRun } from "~/domains/run/server/repo/ai-work-state";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { WorkSupersededError } from "~/server/errors/work-errors";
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

  // Workflow context must retain the Postgres claim generation across cancellation and replacement.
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
          status: "cancelled",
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

  it("completes an AI-work Run across pages under hosted Run execution", async () => {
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
});
