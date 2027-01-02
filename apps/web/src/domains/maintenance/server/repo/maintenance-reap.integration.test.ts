import type { RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import {
  VENDOR_SENDER_CLUSTER_KEY,
  vendorSenderDedupeKey,
} from "~/domains/purchase-import/server/repo/vendor-sender-question";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { insertManyWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { parseBackgroundJobMessage } from "~/server/worker/background-jobs";
import {
  ORPHAN_RECOVERY_GRACE_MS,
  reconcileOrphanedHostedRuns,
} from "~/server/workflows/catch-up";
import { executeRunStepJob } from "~/server/workflows/runs/run-step-executor";

import { admitMaintenancePass } from "./maintenance-run";

const HOUR_MS = 60 * 60_000;

describe("maintenance stale Run reaper", () => {
  const ctx = withTestDb();

  async function hostedRun(ageMs: number): Promise<RunId> {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
      status: "running",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ updatedAt: new Date(Date.now() - ageMs), heartbeatAt: null })
      .where(eq(run.id, id));
    return id;
  }

  const setProgress = (id: RunId, patch: Record<string, unknown>) =>
    getDb(ctx.db).execute(sql`
      UPDATE "Run"
      SET progress = coalesce(progress, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb
      WHERE id = ${id}::uuid
    `);
  const readProgress = async (id: RunId) =>
    (
      await getDb(ctx.db)
        .select({ progress: run.progress })
        .from(run)
        .where(eq(run.id, id))
    )[0]?.progress;
  const expireGrace = (id: RunId) =>
    setProgress(id, {
      orphanRecoveryGraceUntil: new Date(Date.now() - 60_000).toISOString(),
    });

  function recoveryQueue(rejects: (runId: string) => boolean = () => false) {
    const woken: string[] = [];
    const env = fromPartial<Env>({
      BACKGROUND_QUEUE: {
        send: async (body: unknown) => {
          const job = parseBackgroundJobMessage(body);
          // A maintenance pass also starts its own Run.
          if (job?.kind !== "run_step" || job.reason !== "orphan_reconcile")
            return;
          if (rejects(job.runId)) throw new Error("Synthetic queue outage");
          woken.push(job.runId);
        },
      },
    });
    return {
      woken,
      pass: () =>
        withCfEnv(env, () => admitMaintenancePass(ctx.db, ctx.actor, "manual")),
      reconcile: (now: Date) =>
        withCfEnv(env, () => reconcileOrphanedHostedRuns(ctx.db, now)),
    };
  }

  const readRun = async (id: RunId) =>
    (
      await getDb(ctx.db)
        .select({ status: run.status, failureCode: run.failureCode })
        .from(run)
        .where(eq(run.id, id))
    )[0];

  it("fails only running Runs with no update for more than six hours", async () => {
    const fresh = await hostedRun(HOUR_MS);
    const abandoned = await hostedRun(8 * HOUR_MS);
    const { pass } = recoveryQueue();

    await pass();
    await expireGrace(abandoned);
    await pass();

    expect(await readRun(fresh)).toEqual({
      status: "running",
      failureCode: null,
    });
    expect(await readRun(abandoned)).toEqual({
      status: "failed",
      failureCode: "stale_run_reaped",
    });
  });

  it("preserves running Runs waiting on a scheduled rate-limit or quiet-hours wake", async () => {
    const waiting = await hostedRun(8 * HOUR_MS);
    const futureWait = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    await getDb(ctx.db)
      .update(run)
      .set({
        failureCode: "rate_limited",
        progress: sql`jsonb_build_object('attempt', 1, 'waitingUntil', ${futureWait}::text)`,
        updatedAt: new Date(Date.now() - 8 * HOUR_MS),
        heartbeatAt: null,
      })
      .where(eq(run.id, waiting));

    const expiredWait = await hostedRun(14 * HOUR_MS);
    const pastWait = new Date(Date.now() - 8 * HOUR_MS).toISOString();
    await getDb(ctx.db)
      .update(run)
      .set({
        failureCode: "rate_limited",
        progress: sql`jsonb_build_object('attempt', 1, 'waitingUntil', ${pastWait}::text)`,
        updatedAt: new Date(Date.now() - 14 * HOUR_MS),
        heartbeatAt: null,
      })
      .where(eq(run.id, expiredWait));
    const { pass, woken } = recoveryQueue();

    await pass();
    await expireGrace(expiredWait);
    await pass();
    expect(woken).toEqual([expiredWait]);

    expect(await readRun(waiting)).toEqual({
      status: "running",
      failureCode: "rate_limited",
    });
    expect(await readRun(expiredWait)).toEqual({
      status: "failed",
      failureCode: "stale_run_reaped",
    });
  });

  it("gives a legacy stranded >6h running hosted Run a bounded recovery window before reaping and never fakes heartbeats", async () => {
    const legacy = await hostedRun(8 * HOUR_MS);
    const before = (
      await getDb(ctx.db)
        .select({
          updatedAt: run.updatedAt,
          heartbeatAt: run.heartbeatAt,
        })
        .from(run)
        .where(eq(run.id, legacy))
    )[0]!;

    const sent: unknown[] = [];
    const env = fromPartial<Env>({
      BACKGROUND_QUEUE: {
        send: vi.fn(async (body: unknown) => {
          sent.push(body);
        }),
      },
    });

    // First maintenance pass reconciles before reaping: enqueues run_step and grants grace.
    await withCfEnv(env, () =>
      admitMaintenancePass(ctx.db, ctx.actor, "manual"),
    );

    const afterFirst = (
      await getDb(ctx.db)
        .select({
          status: run.status,
          failureCode: run.failureCode,
          updatedAt: run.updatedAt,
          heartbeatAt: run.heartbeatAt,
          progress: run.progress,
        })
        .from(run)
        .where(eq(run.id, legacy))
    )[0]!;
    expect(afterFirst.status).toBe("running");
    expect(afterFirst.failureCode).toBeNull();
    // Must NEVER fake a successful heartbeat or bump updatedAt.
    expect(afterFirst.heartbeatAt).toBeNull();
    expect(afterFirst.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(afterFirst.progress).toMatchObject({
      orphanRecoveryGraceUntil: expect.any(String),
      orphanRecoveryForUpdatedAt: expect.any(String),
    });
    expect(
      sent
        .map((body) => parseBackgroundJobMessage(body))
        .filter((job) => job?.kind === "run_step" && job.runId === legacy),
    ).toHaveLength(1);

    // Once the bounded recovery window expires without progress, the reaper kills it.
    const expiredGrace = new Date(
      Date.now() - ORPHAN_RECOVERY_GRACE_MS - 60_000,
    ).toISOString();
    await getDb(ctx.db).execute(sql`
      UPDATE "Run"
      SET progress = coalesce(progress, '{}'::jsonb) || jsonb_build_object('orphanRecoveryGraceUntil', ${expiredGrace}::text)
      WHERE id = ${legacy}::uuid
    `);
    await withCfEnv(env, () =>
      admitMaintenancePass(ctx.db, ctx.actor, "manual"),
    );
    expect(await readRun(legacy)).toEqual({
      status: "failed",
      failureCode: "stale_run_reaped",
    });
    // Must not re-enqueue again for the exact same stale updatedAt after grace expired.
    expect(
      sent
        .map((body) => parseBackgroundJobMessage(body))
        .filter((job) => job?.kind === "run_step" && job.runId === legacy),
    ).toHaveLength(1);
  });

  it("reconciles stranded running, lost mail_discovery_queued, and unfinished terminal discovery handoffs while excluding active/waiting/paused/superseded Runs", async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic reconcile member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const now = new Date();
    const staleAt = new Date(now.getTime() - 10 * 60_000);
    const freshAt = new Date(now.getTime() - 15_000);
    const futureIso = new Date(now.getTime() + 60 * 60_000).toISOString();

    const makeMailDiscovery = async (
      patch: Record<string, unknown>,
    ): Promise<RunId> => {
      const id = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_discovery",
        trigger: "scheduled",
        execution: false,
        status: "completed",
        input: mailboxDiscoveryInput.parse({
          mailboxId: `synth-${crypto.randomUUID()}@example.test`,
          scopedQueries: [],
        }),
      });
      await getDb(ctx.db).update(run).set(patch).where(eq(run.id, id));
      return id;
    };

    const strandedRunning = await hostedRun(10 * 60_000);
    const lostQueuedDiscovery = await makeMailDiscovery({
      status: "paused",
      failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      endedAt: null,
      updatedAt: staleAt,
      heartbeatAt: null,
    });
    const unfinishedHandoff = await makeMailDiscovery({
      status: "completed",
      endedAt: staleAt,
      updatedAt: staleAt,
      progress: mailboxDiscoveryProgress.parse({
        attempt: 1,
        phase: "completed",
        discoveryScope: { kind: "mailbox", mode: "new_mail" },
      }),
    });

    // Exclusions:
    const recentlyActive = await hostedRun(10 * 60_000);
    await getDb(ctx.db)
      .update(run)
      .set({ heartbeatAt: freshAt })
      .where(eq(run.id, recentlyActive));

    const waitingUntil = await hostedRun(10 * 60_000);
    await getDb(ctx.db).execute(sql`
      UPDATE "Run"
      SET progress = jsonb_build_object('waitingUntil', ${futureIso}::text)
      WHERE id = ${waitingUntil}::uuid
    `);

    const dbRetryWaiting = await makeMailDiscovery({
      status: "paused",
      failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      endedAt: null,
      updatedAt: staleAt,
      progress: { databaseRetry: { failures: 1, until: futureIso } },
    });

    const fundingWaiting = await hostedRun(10 * 60_000);
    await getDb(ctx.db).execute(sql`
      UPDATE "Run"
      SET progress = jsonb_build_object('fundingWaitUntil', ${futureIso}::text)
      WHERE id = ${fundingWaiting}::uuid
    `);

    const deliberatelyPaused = await makeMailDiscovery({
      status: "paused",
      failureCode: "historical_mail_import_off",
      endedAt: null,
      updatedAt: staleAt,
    });

    const retired = await hostedRun(10 * 60_000);
    await getDb(ctx.db)
      .update(run)
      .set({ retiredAt: now })
      .where(eq(run.id, retired));

    const deleted = await hostedRun(10 * 60_000);
    await getDb(ctx.db)
      .update(run)
      .set({ deletedAt: now })
      .where(eq(run.id, deleted));

    const superseded = await hostedRun(10 * 60_000);
    const successor = await ensureRun(ctx.db, ctx.actor, {
      purpose: "sweep",
      trigger: "manual",
      status: "completed",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ predecessorRunId: superseded })
      .where(eq(run.id, successor));

    const finalizedHandoff = await makeMailDiscovery({
      status: "completed",
      endedAt: staleAt,
      updatedAt: staleAt,
      progress: {
        ...mailboxDiscoveryProgress.parse({
          attempt: 1,
          phase: "completed",
          discoveryScope: { kind: "mailbox", mode: "new_mail" },
        }),
        hostedDiscoveryFinalizedAttempt: 1,
      },
    });

    const sentRunIds: string[] = [];
    const env = fromPartial<Env>({
      BACKGROUND_QUEUE: {
        send: async (body: unknown) => {
          const parsed = parseBackgroundJobMessage(body);
          if (parsed?.kind === "run_step") sentRunIds.push(parsed.runId);
        },
      },
    });

    const revived = await withCfEnv(env, () =>
      reconcileOrphanedHostedRuns(ctx.db, now),
    );
    expect(revived).toBe(3);
    expect(new Set(sentRunIds)).toEqual(
      new Set([strandedRunning, lostQueuedDiscovery, unfinishedHandoff]),
    );
    for (const excluded of [
      recentlyActive,
      waitingUntil,
      dbRetryWaiting,
      fundingWaiting,
      deliberatelyPaused,
      retired,
      deleted,
      superseded,
      finalizedHandoff,
    ]) {
      expect(sentRunIds).not.toContain(excluded);
    }
  });

  it("never reaps a hosted Run whose recovery wake has not been delivered", async () => {
    const stranded = await hostedRun(8 * HOUR_MS);
    const running = { status: "running", failureCode: null };

    // No queue at all, then a queue that refuses the wake.
    await admitMaintenancePass(ctx.db, ctx.actor, "manual");
    expect(await readRun(stranded)).toEqual(running);
    await recoveryQueue(() => true).pass();
    expect(await readRun(stranded)).toEqual(running);
    expect(await readProgress(stranded)).not.toHaveProperty(
      "orphanRecoveryGraceUntil",
    );

    const healthy = recoveryQueue();
    await healthy.pass();
    expect(healthy.woken).toEqual([stranded]);
    expect(await readRun(stranded)).toEqual(running);
    await expireGrace(stranded);
    await healthy.pass();
    expect(await readRun(stranded)).toEqual({
      status: "failed",
      failureCode: "stale_run_reaped",
    });
  });

  it("reaches newer orphans past a full page of Runs still in their recovery grace", async () => {
    const now = new Date();
    const insertStale = async (count: number, ageMs: number) =>
      (
        await insertManyWithShortcode(
          ctx.db,
          "run",
          Array.from({ length: count }, () => ({
            actorUserId: ctx.actor.userId,
            actorName: "Synthetic member",
            actorEmail: "synthetic-member@example.test",
            purpose: "sweep" as const,
            status: "running" as const,
            trigger: "scheduled" as const,
            updatedAt: new Date(now.getTime() - ageMs),
          })),
        )
      ).map((row) => row.id);
    const { woken, reconcile } = recoveryQueue();

    const oldest = await insertStale(50, 8 * HOUR_MS);
    expect(await reconcile(now)).toBe(50);
    expect(new Set(woken)).toEqual(new Set(oldest));

    const newer = await insertStale(2, HOUR_MS);
    woken.length = 0;
    expect(await reconcile(now)).toBe(2);
    expect(new Set(woken)).toEqual(new Set(newer));

    // An expired grace is the reaper's; it must not take the page either.
    woken.length = 0;
    const [last] = await insertStale(1, HOUR_MS);
    expect(
      await reconcile(new Date(now.getTime() + ORPHAN_RECOVERY_GRACE_MS + 1)),
    ).toBe(1);
    expect(woken).toEqual([last]);
  });

  it("retries a lost queued discovery once per grace window instead of on every pass", async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic queued member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const now = new Date();
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "scheduled",
      execution: false,
      status: "completed",
      input: mailboxDiscoveryInput.parse({
        mailboxId: "synthetic-queued@example.test",
        scopedQueries: [],
      }),
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused",
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
        endedAt: null,
        updatedAt: new Date(now.getTime() - HOUR_MS),
      })
      .where(eq(run.id, id));
    const { reconcile } = recoveryQueue();
    expect(await reconcile(now)).toBe(1);
    expect(await reconcile(new Date(now.getTime() + 60_000))).toBe(0);
    expect(
      await reconcile(new Date(now.getTime() + ORPHAN_RECOVERY_GRACE_MS + 1)),
    ).toBe(1);
  });

  it("keeps a stale mail_reclassify Run through its recovery grace and lets it finish", async () => {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic reclassification member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    // A removed Email settles without a provider or a model.
    const removed = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-one",
      checksum: "synthetic-checksum",
      classification: "unrelated",
      classificationStage: "rule",
      executionPolicy: "classification_only",
      status: "completed",
      deletedAt: new Date(),
    });
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_reclassify",
      trigger: "manual",
      status: "running",
      input: mailReclassifyRunInput.parse({
        kind: "mail_reclassify",
        mode: "relevance",
        mailboxId: "synthetic-mailbox",
        emails: [{ emailId: removed.id, checksum: removed.checksum }],
      }),
    });
    await getDb(ctx.db)
      .update(run)
      .set({ updatedAt: new Date(Date.now() - 8 * HOUR_MS), heartbeatAt: null })
      .where(eq(run.id, id));

    const { woken, pass } = recoveryQueue();
    await pass();
    await pass();
    expect(woken).toEqual([id]);
    expect((await readRun(id))?.status).toBe("running");
    expect(await readProgress(id)).toMatchObject({
      orphanRecoveryGraceUntil: expect.any(String),
    });

    // The strict checkpoint accepts the recovery record, so the wake finishes.
    const queue = fromPartial<Env>({ BACKGROUND_QUEUE: { send: vi.fn() } });
    for (let step = 0; step < 4; step++) {
      if ((await readRun(id))?.status !== "running") break;
      await withCfEnv(queue, () =>
        executeRunStepJob(ctx.db, { runId: id, purpose: "mail_reclassify" }),
      );
    }
    expect(await readRun(id)).toEqual({
      status: "completed",
      failureCode: null,
    });
    expect(await readProgress(id)).toMatchObject({
      complete: true,
      orphanRecoveryForUpdatedAt: expect.any(String),
    });
  });

  it("leaves a Run with a recorded deferral to its own wake until the deadline", async () => {
    const deferred = await hostedRun(8 * HOUR_MS);
    await setProgress(deferred, {
      deferredUntil: new Date(Date.now() + 3 * HOUR_MS).toISOString(),
    });
    const { woken, pass, reconcile } = recoveryQueue();
    await pass();
    expect(woken).toEqual([]);
    expect((await readRun(deferred))?.status).toBe("running");
    // Past the deadline its lost message is recovered like any other.
    await reconcile(new Date(Date.now() + 4 * HOUR_MS));
    expect(woken).toContain(deferred);
  });

  it("prunes stale open vendor_sender questions when a new maintenance pass is admitted", async () => {
    const [party] = await insertManyWithShortcode(ctx.db, "ledgerParty", [
      {
        name: "Synthetic Maintenance Member",
        kind: "member" as const,
        userId: ctx.actor.userId,
      },
    ]);
    const [seller] = await insertManyWithShortcode(ctx.db, "vendor", [
      { name: "Synthetic Maintenance Store" },
    ]);
    const [mail] = await insertManyWithShortcode(ctx.db, "email", [
      {
        ledgerPartyId: party!.id,
        mailboxId: "maint-box",
        provider: "gmail" as const,
        messageId: "maint-msg-1",
        threadId: "maint-thread-1",
        sender: "Packagetrackr Track Service <track@packagetrackr.com>",
        subject: 'RE: Your order of "Synthetic Maintenance Store" has shipped!',
        classification: "related" as const,
        status: "unsettled" as const,
        checksum: "ab".repeat(32),
      },
    ]);
    const stale = await upsertNeedsYouQuestion(ctx.db, {
      dedupeKey: vendorSenderDedupeKey("track@packagetrackr.com", seller!.id),
      kind: "vendor_sender",
      urgency: "missing_fact",
      clusterKey: VENDOR_SENDER_CLUSTER_KEY,
      prompt:
        "Confirm track@packagetrackr.com as a sender for Synthetic Maintenance Store?",
      primaryEntity: "email",
      primaryEntityId: mail!.id,
      primaryShortcode: mail!.shortcode,
      secondaryEntity: "vendor",
      secondaryEntityId: seller!.id,
      secondaryShortcode: seller!.shortcode,
      memberPartyId: null,
      actions: [
        {
          id: `confirm_vendor_sender:${seller!.id}`,
          label: "Confirm",
          kind: "confirm_vendor_sender",
          payload: {
            sender: "track@packagetrackr.com",
            vendorId: seller!.shortcode,
            vendorEntityId: seller!.id,
          },
        },
      ],
      metadata: {
        senderAddress: "track@packagetrackr.com",
        emailChecksum: mail!.checksum,
      },
    });
    expect(stale?.status).toBe("open");

    const admitted = await admitMaintenancePass(ctx.db, ctx.actor, "manual");
    expect("active" in admitted).toBe(false);

    const [after] = await getDb(ctx.db)
      .select({ status: needsYouQuestion.status })
      .from(needsYouQuestion)
      .where(eq(needsYouQuestion.id, stale!.id));
    expect(after?.status).toBe("dismissed");
  });
});
