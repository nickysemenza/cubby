import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { readRun } from "~/server/domains/run/repo/ai-work-state";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import {
  readRunPass,
  RUN_EXECUTE_PASS,
} from "~/server/domains/run/repo/run-execution";
import { HOSTED_TURN_RETIREMENT_PASS } from "~/server/domains/run/repo/run-work-retirement";
import {
  awaitRunAsks,
  cancelWork,
  createKernel,
  defineAsk,
  defineModule,
  queueAsk,
  runAnswerRecovery,
} from "~/server/kernel/api";
import { expireAsks } from "~/server/kernel/ask";
import { claimPass } from "~/server/kernel/claim";
import { PASS_WAITER } from "~/server/kernel/vocab";
import { WorkSupersededError } from "~/server/kernel/work-errors";

import { assertWorkflowEffect, isWorkflowInterrupted } from "./execution";
import { advanceRunPass, runPassFixture } from "./pass.fixtures";
import { reconcileRunPasses } from "./reconcile-pass";
import { startRunPass, runExecutePass } from "./run-pass";

describe("Workflow effect admission", () => {
  const ctx = withTestDb();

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

  // Workflow context must retain the Pass fence across cancellation and replacement.
  it("rechecks current Pass authority inside every publication transaction", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "running",
    });
    const claim = await runPassFixture(ctx.db, runId);
    const publish = (notes = "published") =>
      withTransactionDatabase(ctx.db, async (tx) => {
        await assertWorkflowEffect(tx);
        await getDb(tx).execute(
          sql`UPDATE "Run" SET notes = ${notes} WHERE id = ${runId}`,
        );
      });
    await claim.owned(async () => {
      await expect(publish()).resolves.toBeUndefined();
      await cancelWork(ctx.db, {
        table: "Pass",
        name: "run.execute",
        key: runId,
      });
      await expect(publish("stale")).rejects.toThrow(/obsolete/);
      const savedRun = await getDb(ctx.db).execute<{ notes: string }>(
        sql`SELECT notes FROM "Run" WHERE id = ${runId}`,
      );
      expect(savedRun.rows[0]?.notes).toBe("published");
      await startRunPass(ctx.db, {
        runId,
        purpose: "maintenance",
        generation: claim.generation + 1,
        restart: true,
      });
      await expect(publish()).rejects.toThrow(/obsolete/);
    });
    await expect(publish()).resolves.toBeUndefined();
  });

  // A page settles its own Email; waiting between pages left a Run idle for
  // a quarter of an hour per Email.
  it("makes an AI-work Run's next page due as soon as a page settles", async () => {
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
    await startRunPass(ctx.db, {
      runId,
      purpose: "mail_reclassify",
      generation: 1,
      restart: false,
    });
    expect(await advanceRunPass(ctx.db)).toBe(true);
    expect(await readRunPass(ctx.db, runId)).toMatchObject({
      state: "due",
      waitCause: null,
    });
    expect(await advanceRunPass(ctx.db)).toBe(true);
    expect(await readRunPass(ctx.db, runId)).toMatchObject({ state: "done" });
    expect((await readRun(ctx.db, runId))?.status).toBe("completed");
  });

  it("parks a 22:30 routine field Sweep until its 40 Asks can start at 07:00 Pacific", async () => {
    const clock = Symbol.for("cubby.test.admission-clock-offset");
    const pacific = (utc: string) =>
      vi.stubGlobal(clock, Date.parse(utc) - Date.now());
    try {
      pacific("2026-01-15T06:30:00Z");
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "sweep",
        trigger: "scheduled",
        input: {
          kind: "sweep",
          families: [
            {
              family: "field",
              scope: {
                targets: [
                  { entity: "product", fields: ["categoryId"], filters: {} },
                ],
              },
            },
          ],
        },
      });
      const kind = defineAsk({
        feature: "synthetic.overnight-fields",
        producer: "model",
        promptVersion: "1",
        input: z.number(),
        output: z.string(),
      });
      for (let i = 0; i < 40; i++) await queueAsk(ctx.db, kind, i, { runId });
      const db = getDb(ctx.db);
      await db.execute(
        sql`UPDATE "Ask" SET "availableAt" = now() + interval '8 hours 30 minutes' WHERE feature=${kind.feature}`,
      );
      for (let page = 0; page < 5; page++) {
        if ((await readRunPass(ctx.db, runId))?.waitCause === "in_flight")
          break;
        expect(await advanceRunPass(ctx.db)).toBe(true);
      }
      expect(
        (
          await db.execute<{
            minutes: number;
            pending: number;
            admitted: boolean;
          }>(sql`
        SELECT round(extract(epoch FROM ("availableAt"-now()))/60)::int AS minutes, (cursor->'answerWait'->>'pending')::int AS pending,
          "admittedAt" IS NOT NULL AS admitted FROM "Pass" WHERE key=${runId}`)
        ).rows,
      ).toEqual([{ minutes: 510, pending: 40, admitted: false }]);
      const recovery = () =>
        runAnswerRecovery(ctx.db, { name: RUN_EXECUTE_PASS, key: runId }, 900, {
          pending: 40,
          seconds: 900,
        });
      await db.execute(
        sql`UPDATE "Ask" SET "availableAt"=now() WHERE feature=${kind.feature}`,
      );
      const paced = await recovery();
      expect(paced.answerWait.seconds).toBe(1800);
      // The doubled interval would end at 23:00, so it also lands at 07:00.
      expect(
        Math.round((paced.availableAt!.getTime() - Date.now()) / 60000),
      ).toBe(510);
      await db.execute(
        sql`UPDATE "Ask" SET "waitCause"=${kernelWaitCause.enum.funding}, "availableAt"='infinity' WHERE feature=${kind.feature}`,
      );
      expect((await recovery()).availableAt).toBeNull();
      await db.execute(
        sql`UPDATE "Ask" SET "availableAt"=now()+interval '2 days' WHERE feature=${kind.feature} AND input->>'input'='0'`,
      );
      expect(
        Math.round(
          ((await recovery()).availableAt!.getTime() - Date.now()) / 60000,
        ),
      ).toBe(2880);
      // Even a settlement bringing the checkpoint forward cannot admit routine work overnight.
      await db.execute(
        sql`UPDATE "Pass" SET "availableAt"=now() WHERE key=${runId}`,
      );
      for (const utc of ["07:00", "09:00", "12:00", "14:59"]) {
        pacific(`2026-01-15T${utc}:00Z`);
        expect(await claimPass(ctx.db, [runExecutePass])).toBeNull();
      }
      pacific("2026-01-15T15:00:00Z");
      expect(await claimPass(ctx.db, [runExecutePass])).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("brings a Pass waiting on its Run's Asks forward on an Answer, no sooner than its page floor", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "running",
    });
    await startRunPass(ctx.db, {
      runId,
      purpose: "maintenance",
      generation: 1,
      restart: false,
    });
    const waitSince = (pageAge: string) =>
      getDb(ctx.db).execute(
        sql`UPDATE "Pass" SET "availableAt" = now() + interval '15 minutes', "waitCause" = ${kernelWaitCause.enum.in_flight},
          "updatedAt" = now() - ${pageAge}::interval WHERE key = ${runId}`,
      );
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
    const pass = { name: RUN_EXECUTE_PASS, key: runId };
    for (const input of ["first", "second"])
      await queueAsk(ctx.db, ask, input, { runId });
    await awaitRunAsks(ctx.db, runId, pass);
    await awaitRunAsks(ctx.db, runId, pass);
    const links = await getDb(ctx.db).execute<{ links: number }>(
      sql`SELECT count(*)::int AS links FROM "AskScope" WHERE "scopeKind" = ${PASS_WAITER} AND "runId" = ${runId}`,
    );
    expect(links.rows[0]?.links).toBe(2);

    // An Answer just after a page shares the next page with later ones.
    await waitSince("0 seconds");
    await kernel.withAsk(ctx.db, ask, "first", { runId });
    const floored = await readRunPass(ctx.db, runId);
    expect(floored).toMatchObject({ state: "waiting", waitCause: "in_flight" });
    expect(floored!.availableAt!.getTime() - Date.now()).toBeLessThan(6_000);

    await waitSince("10 seconds");
    const park = () =>
      getDb(ctx.db).execute(sql`UPDATE "Pass" SET "availableAt"='infinity',
      "waitCause"=${kernelWaitCause.enum.in_flight} WHERE key=${runId}`);
    await park();
    await reconcileRunPasses(ctx.db);
    const recovery = await getDb(ctx.db).execute<{ found: number }>(sql`
      SELECT 1 AS found FROM "Pass" WHERE name = ${HOSTED_TURN_RETIREMENT_PASS}
        AND "doneAt" IS NULL AND "cancelledAt" IS NULL`);
    expect(recovery.rows).toHaveLength(1);
    expect((await readRunPass(ctx.db, runId))?.state).toBe("waiting");
    await expect(
      kernel.withAsk(ctx.db, ask, "second", { runId }),
    ).rejects.toThrow("Synthetic unknown");
    expect((await readRunPass(ctx.db, runId))?.state).toBe("due");
    const expired = await queueAsk(ctx.db, ask, "synthetic-expiry", { runId });
    await awaitRunAsks(ctx.db, runId, pass);
    await park();
    await getDb(ctx.db).execute(
      sql`UPDATE "Ask" SET state=${askState.enum.sent}, "claimDeadline"=now() WHERE id=${expired}::uuid`,
    );
    await expireAsks(ctx.db, kernel.registry);
    expect((await readRunPass(ctx.db, runId))?.state).toBe("due");
    await park();
    await reconcileRunPasses(ctx.db);
    expect(await readRunPass(ctx.db, runId)).toMatchObject({
      state: "due",
      waitCause: null,
    });
    const claims = await Promise.all([
      claimPass(ctx.db, [runExecutePass]),
      claimPass(ctx.db, [runExecutePass]),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});
