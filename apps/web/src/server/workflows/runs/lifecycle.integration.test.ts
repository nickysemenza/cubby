import { aiRefreshProgress } from "@cubby/schemas/ai-evaluation";
import { userId } from "@cubby/schemas/identifiers";
import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  mailboxCoverage,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import { RUN_ASK_OUTCOME_WAIT } from "@cubby/schemas/run-fields";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { AiBudgetExhaustedError } from "~/server/ai/budget";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { account, user } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { kernelPass, run, runControlEvent, runStep } from "~/server/db/schema";
import {
  lockMailDiscoveryAdmission,
  mailDiscoveryAdmission,
  mailDiscoveryWaitersToRelease,
} from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import {
  mailAdmissionReleasePass,
  releaseMailDiscoveryAdmission,
} from "~/server/domains/purchase-import/repo/gmail/mail-admission-release";
import { setHistoricalMailImport } from "~/server/domains/purchase-import/repo/mail-import-settings";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { pauseForFunding } from "~/server/domains/run/repo/execution-context";
import { readRunPass } from "~/server/domains/run/repo/run-execution";
import { createKernel, defineModule, startPass } from "~/server/kernel/api";
import { runOnePass } from "~/server/kernel/pass";
import { WorkDeferredError } from "~/server/kernel/work-errors";

import { controlWorkflowRun, promoteMailDiscovery } from "./control";
import {
  launchWorkflowRun,
  recordRunProgress,
  resumeClaimedWorkflowRun,
  claimWorkflowRun,
  announceMailDiscoveryVacancy,
} from "./lifecycle";
import { runPassFixture } from "./pass.fixtures";
import { runExecutePass } from "./run-pass";

describe("Run Pass admission", () => {
  const ctx = withTestDb();
  // A generic Job retry must restore its reconciled Run too. Admission waits
  // for a competing pass, and member stops still win over an old lease.
  it("restores a recovered Run only under its live Pass claim and available admission slot", async () => {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "running",
    });
    await launchWorkflowRun(ctx.db, {
      runId: id,
      purpose: "maintenance",
      automatic: true,
    });
    await announceMailDiscoveryVacancy(ctx.db, id);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(kernelPass)
          .where(eq(kernelPass.key, id))
      ).some((row) => row.name === mailAdmissionReleasePass.name),
    ).toBe(false);
    const execution = await readRunPass(ctx.db, id);
    if (!execution) throw new Error("Synthetic Run execution missing");
    const progress = aiRefreshProgress.parse({ selected: 7, completed: 2 });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "failed",
        failureCode: "job_failed",
        endedAt: new Date(),
        progress,
      })
      .where(eq(run.id, id));
    await (
      await import("~/server/kernel/api")
    ).cancelWork(ctx.db, { table: "Pass", name: "run.execute", key: id });
    await launchWorkflowRun(ctx.db, { runId: id, purpose: "maintenance" });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", failureCode: "job_failed" })
      .where(eq(run.id, id));
    const competing = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "running",
    });
    const claim = await runPassFixture(ctx.db, id);
    const owned = claim.owned;
    const params = {
      runId: id,
      attempt: claim.generation,
      purpose: "maintenance",
    } as const;
    await expect(
      owned(() => resumeClaimedWorkflowRun(ctx.db, params)),
    ).rejects.toMatchObject({
      constructor: WorkDeferredError,
      reason: kernelWaitCause.enum.provider_capacity,
    });
    expect(
      (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0]?.status,
    ).toBe("failed");
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, competing));
    await owned(() => resumeClaimedWorkflowRun(ctx.db, params));
    expect(await owned(() => claimWorkflowRun(ctx.db, params))).toMatchObject({
      id,
      status: "running",
      failureCode: null,
      endedAt: null,
      progress: { ...progress, attempt: claim.generation },
    });
    await (
      await import("~/server/kernel/api")
    ).cancelWork(ctx.db, { table: "Pass", name: "run.execute", key: id });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "failed", failureCode: "job_failed" })
      .where(eq(run.id, id));
    await expect(
      owned(() => resumeClaimedWorkflowRun(ctx.db, params)),
    ).rejects.toThrow(/obsolete/);
    expect(
      (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0]?.status,
    ).toBe("failed");
  });

  it("admits new mail, then broad coverage, then an older automatic search", async () => {
    await setHistoricalMailImport(ctx.db, true);
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic mailbox member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const identity = {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-order",
    };
    const scopes = [
      { kind: "query", key: "synthetic-search" },
      { kind: "mailbox", mode: "broad" },
      { kind: "mailbox", mode: "new_mail" },
    ] as const;
    const owners = [];
    for (const [index, scope] of scopes.entries()) {
      const id = await ensureRun(ctx.db, ctx.actor, {
        purpose: "mail_discovery",
        trigger: index === 1 ? "manual" : "scheduled",
        status: "completed",
        execution: false,
        input: mailboxDiscoveryInput.parse({
          mailboxId: identity.mailboxId,
          scopedQueries: [],
        }),
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "paused",
          failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
          progress: mailboxDiscoveryProgress.parse({
            attempt: 1,
            phase: "paused",
            admissionClass: "automatic",
            discoveryScope: scope,
            admissionRequestedAt: new Date(index * 1000).toISOString(),
          }),
        })
        .where(eq(run.id, id));
      await (await runPassFixture(ctx.db, id)).release();
      owners.push({ id, scope });
    }
    const release = () =>
      withTransactionDatabase(ctx.db, async (tx) => {
        await lockMailDiscoveryAdmission(tx, identity);
        return mailDiscoveryWaitersToRelease(tx, identity);
      });
    const [targeted, broad, newMail] = owners;
    if (!targeted || !broad || !newMail)
      throw new Error("Synthetic owners missing");
    await expect(release()).resolves.toEqual([newMail.id]);
    for (const [owner, expected] of [
      [targeted, "capacity"],
      [broad, "capacity"],
      [newMail, "available"],
    ] as const) {
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await lockMailDiscoveryAdmission(tx, identity);
          return mailDiscoveryAdmission(tx, {
            ...identity,
            runId: owner.id,
            scope: owner.scope,
            recovery: false,
          });
        }),
      ).resolves.toBe(expected);
    }
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed" })
      .where(eq(run.id, newMail.id));
    // An ordinary page-boundary yield publishes an admission recheck, not
    // a sleeping-owner deadline. An earlier vacancy must still wake it.
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ availableAt: new Date(Date.now() + 5 * 60_000), waitCause: null })
      .where(eq(kernelPass.key, broad.id));
    await expect(release()).resolves.toEqual([broad.id]);
    await withTransactionDatabase(ctx.db, async (tx) => {
      await lockMailDiscoveryAdmission(tx, identity);
      await releaseMailDiscoveryAdmission(tx, identity);
    });
    expect((await readRunPass(ctx.db, broad.id))?.state).toBe("due");
  });

  it("backs off denied Mail admission without losing its cursor, priority or vacancy wake", async () => {
    await setHistoricalMailImport(ctx.db, true);
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic admission member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const input = mailboxDiscoveryInput.parse({
      mailboxId: "synthetic@example.test",
      scopedQueries: [],
    });
    const coverage = mailboxCoverage.parse({
      version: 1,
      baselineHistoryId: "synthetic-history",
      broad: { pageToken: null, completed: false },
      scoped: [],
      history: {
        historyId: "synthetic-history",
        pageToken: null,
        targetHistoryId: null,
      },
    });
    const progress = mailboxDiscoveryProgress.parse({
      attempt: 1,
      phase: "paused",
      admissionClass: "recovery",
      discoveryScope: { kind: "query", key: "synthetic-search" },
      admissionRequestedAt: "2026-01-01T00:00:00.000Z",
      page: {
        messageIds: ["synthetic-message"],
        events: [],
        startCoverage: coverage,
        nextCoverage: coverage,
        scopedKey: "synthetic-search",
      },
    });
    const blocker = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
      input,
      progress,
    });
    const holder = await runPassFixture(ctx.db, blocker);
    await holder.release();
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "completed",
      input,
      progress,
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused",
        endedAt: null,
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      })
      .where(eq(run.id, id));
    const claim = await runPassFixture(ctx.db, id);
    const params = {
      runId: id,
      attempt: claim.generation,
      purpose: "mail_discovery",
    } as const;
    const read = async () =>
      (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0]!;
    const deny = async (reason: string) => {
      expect(
        await claim.owned(() =>
          resumeClaimedWorkflowRun(ctx.db, params, "mail_admission"),
        ),
      ).toEqual(expect.any(Date));
      const row = await read();
      const retained = mailboxDiscoveryProgress.parse(row.progress);
      expect(retained).toMatchObject({
        page: progress.page,
        attempt: 1,
        discoveryScope: progress.discoveryScope,
        admissionRequestedAt: progress.admissionRequestedAt,
        admissionRecovery: { reason },
      });
      expect(row.status).toBe("paused");
    };
    for (const [index, minutes] of [5, 15, 30, 60, 60].entries()) {
      const at = Date.now();
      const until = await claim.owned(() =>
        resumeClaimedWorkflowRun(ctx.db, params, "mail_admission"),
      );
      if (!(until instanceof Date))
        throw new Error("Synthetic admission retry missing its deadline");
      expect(until.getTime()).toBeGreaterThanOrEqual(
        at + minutes * 60_000 * 0.9 - 1,
      );
      expect(until.getTime()).toBeLessThanOrEqual(
        Date.now() + minutes * 60_000 * 1.1,
      );
      expect(
        mailboxDiscoveryProgress.parse((await read()).progress),
      ).toMatchObject({
        page: progress.page,
        attempt: 1,
        admissionRequestedAt: progress.admissionRequestedAt,
        admissionRecovery: {
          reason: "scope_busy",
          checks: Math.min(index + 1, 4),
        },
      });
    }
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused",
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
        progress: {
          ...progress,
          admissionRequestedAt: "2025-01-01T00:00:00.000Z",
        },
      })
      .where(eq(run.id, blocker));
    // A queued owner does not hold recovery at five minutes.
    await deny("scope_busy");
    await deny("scope_busy");
    expect(
      mailboxDiscoveryProgress.parse((await read()).progress).admissionRecovery
        ?.checks,
    ).toBe(4);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "running", failureCode: null })
      .where(eq(run.id, blocker));
    await startPass(ctx.db, runExecutePass, {
      key: id,
      runId: id,
      memberRequested: true,
    });
    await deny("scope_busy");
    expect(
      mailboxDiscoveryProgress.parse((await read()).progress).admissionRecovery
        ?.checks,
    ).toBe(1);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "paused", failureCode: RUN_ASK_OUTCOME_WAIT })
      .where(eq(run.id, blocker));
    await deny("ask_outcome");
    expect(
      mailboxDiscoveryProgress.parse((await read()).progress).admissionRecovery
        ?.checks,
    ).toBe(1);
    await claim.release();
    await launchWorkflowRun(ctx.db, {
      runId: id,
      purpose: "mail_discovery",
      memberRequested: true,
    });
    expect(
      mailboxDiscoveryProgress.parse((await read()).progress).admissionRecovery,
    ).toBeUndefined();
    await getDb(ctx.db)
      .update(kernelPass)
      .set({ availableAt: new Date(Date.now() + 60 * 60_000) })
      .where(eq(kernelPass.key, id));
    const parked = await runPassFixture(ctx.db, id);
    const beforeWake = (
      await getDb(ctx.db)
        .select()
        .from(kernelPass)
        .where(eq(kernelPass.key, id))
    )[0]!;
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        await getDb(tx)
          .update(run)
          .set({ status: "completed", endedAt: new Date() })
          .where(eq(run.id, blocker));
        await announceMailDiscoveryVacancy(tx, blocker);
        throw new Error("Synthetic rejected release");
      }),
    ).rejects.toThrow("Synthetic rejected release");
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(kernelPass)
          .where(eq(kernelPass.key, blocker))
      ).filter((row) => row.name === mailAdmissionReleasePass.name),
    ).toHaveLength(0);
    await withTransactionDatabase(ctx.db, async (tx) => {
      await getDb(tx)
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, blocker));
      await announceMailDiscoveryVacancy(tx, blocker, async () => {
        throw new Error("Synthetic failed fast notification");
      });
    });
    // A failed after-commit fast path leaves its release durable, including
    // when the waiting page still owns its claim and has not published yet.
    const notification = (
      await getDb(ctx.db)
        .select()
        .from(kernelPass)
        .where(eq(kernelPass.key, blocker))
    ).find((row) => row.name === mailAdmissionReleasePass.name);
    expect(notification).toMatchObject({ doneAt: null, cancelledAt: null });
    const registry = createKernel([
      defineModule({
        name: "synthetic.admission",
        passes: [mailAdmissionReleasePass],
      }),
    ]).registry;
    await runOnePass(ctx.db, registry);
    const afterWake = (
      await getDb(ctx.db)
        .select()
        .from(kernelPass)
        .where(eq(kernelPass.key, id))
    )[0]!;
    expect(afterWake.claimToken).toBe(beforeWake.claimToken);
    expect(afterWake.wakeVersion).toBeGreaterThan(beforeWake.wakeVersion);
    expect(afterWake.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
    await parked.release();
    const waiting = await readRunPass(ctx.db, id);
    expect(waiting?.availableAt?.getTime()).toBeLessThanOrEqual(Date.now());
    const resumed = await runPassFixture(ctx.db, id);
    await resumed.owned(() =>
      resumeClaimedWorkflowRun(
        ctx.db,
        { runId: id, attempt: resumed.generation, purpose: "mail_discovery" },
        "mail_admission",
      ),
    );
    expect(await read()).toMatchObject({
      status: "running",
      failureCode: null,
    });
    expect(
      mailboxDiscoveryProgress.parse((await read()).progress),
    ).toMatchObject({ page: progress.page, attempt: 1 });
    expect(
      mailboxDiscoveryProgress.parse((await read()).progress).admissionRecovery,
    ).toBeUndefined();
    await resumed.release();
    const budget = new AiBudgetExhaustedError(
      {
        windowStart: new Date().toISOString(),
        windowEnd: new Date(Date.now() + 3_600_000).toISOString(),
        credit: { spentUsd: 1 },
        openaiCredit: { spentUsd: 1 },
        plan: { limitUsd: 1, spentUsd: 1 },
        paid: { limitUsd: 1, spentUsd: 1 },
      },
      "Synthetic funding pause",
    );
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        await pauseForFunding(tx, id, budget);
        throw new Error("Synthetic rolled back funding");
      }),
    ).rejects.toThrow("Synthetic rolled back funding");
    expect((await read()).status).toBe("running");
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(kernelPass)
          .where(eq(kernelPass.key, id))
      ).some((row) => row.name === mailAdmissionReleasePass.name),
    ).toBe(false);
    await pauseForFunding(ctx.db, id, budget);
    expect(await read()).toMatchObject({
      status: "paused_auth",
      failureCode: "execution_limit",
    });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(kernelPass)
          .where(eq(kernelPass.key, id))
      ).find((row) => row.name === mailAdmissionReleasePass.name),
    ).toMatchObject({
      doneAt: null,
      cancelledAt: null,
      runId: null,
      waitCause: null,
    });
    const release = (
      await getDb(ctx.db)
        .select()
        .from(kernelPass)
        .where(eq(kernelPass.key, id))
    ).find((row) => row.name === mailAdmissionReleasePass.name);
    expect(release?.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await readRunPass(ctx.db, id)).toMatchObject({
      waitCause: "funding",
      availableAt: budget.until,
    });
  });

  it("refuses a finished Run whose pruned Pass no longer does", async () => {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "completed",
    });
    await expect(
      launchWorkflowRun(ctx.db, {
        runId: id,
        purpose: "maintenance",
        automatic: true,
      }),
    ).resolves.toBeNull();
    await expect(
      launchWorkflowRun(ctx.db, { runId: id, purpose: "maintenance" }),
    ).rejects.toThrow("Completed Run cannot be relaunched");
    expect(await readRunPass(ctx.db, id)).toBeNull();
  });

  it("commits Run and execution together, coalesces launches, and fences cancellation", async () => {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "running",
    });
    const launches = await Promise.all([
      launchWorkflowRun(ctx.db, {
        runId: id,
        purpose: "maintenance",
        automatic: true,
      }),
      launchWorkflowRun(ctx.db, {
        runId: id,
        purpose: "maintenance",
        automatic: true,
      }),
    ]);
    expect(launches[0]?.instanceId).toBe(launches[1]?.instanceId);
    const execution = await readRunPass(ctx.db, id);
    if (!execution) throw new Error("Missing execution");
    const fundingDeadline = new Date(Date.now() + 3_600_000);
    await getDb(ctx.db)
      .execute(sql`UPDATE "Pass" SET "availableAt" = ${fundingDeadline.toISOString()}::timestamp,
      "waitCause" = ${kernelWaitCause.enum.funding}, attempts = 1 WHERE name = 'run.execute' AND key = ${id}`);
    await launchWorkflowRun(ctx.db, {
      runId: id,
      purpose: "maintenance",
      automatic: true,
    });
    const waiting = await readRunPass(ctx.db, id);
    expect(waiting?.availableAt).toEqual(fundingDeadline);
    expect(waiting?.waitCause).toBe("funding");
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused_auth",
        failureCode: "execution_limit",
      })
      .where(eq(run.id, id));
    await launchWorkflowRun(ctx.db, { runId: id, purpose: "maintenance" });
    const resumed = await readRunPass(ctx.db, id);
    expect(resumed).toMatchObject({
      runId: id,
      generation: execution.generation,
      attempts: 1,
    });
    if (!resumed) throw new Error("Missing resumed execution");
    expect(resumed.availableAt).toEqual(fundingDeadline);
    await (await import("~/server/kernel/api")).releaseFundingWaits(ctx.db);
    const claimed = await runPassFixture(ctx.db, id);
    if (!claimed) throw new Error("Missing claim");
    const [owner] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, id));
    if (!owner) throw new Error("Missing Run");
    await getDb(ctx.db)
      .insert(runStep)
      .values({
        runId: id,
        key: "synthetic-cancelled-scan",
        label: "Synthetic scan",
        position: 0,
        state: "running",
        found: 10,
        done: 1,
        skipped: 2,
        cursor: { after: "synthetic-retained-cursor" },
      });
    await controlWorkflowRun(
      ctx.db,
      ctx.actor,
      { runPublicId: owner.shortcode, action: "cancel" },
      "maintenance",
    );
    await expect(
      claimed.owned(() =>
        claimWorkflowRun(ctx.db, { runId: id, attempt: claimed.generation }),
      ),
    ).rejects.toThrow(/obsolete/);
    expect(
      (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0]
        ?.failureCode,
    ).toBe("user_cancelled");
    expect(
      (
        await getDb(ctx.db).select().from(runStep).where(eq(runStep.runId, id))
      )[0],
    ).toMatchObject({
      state: "failed",
      done: 1,
      skipped: 2,
      failed: 0,
      errors: [],
      cursor: { after: "synthetic-retained-cursor" },
      pausedReason: "Cancelled by a member",
      endedAt: expect.any(Date),
    });
  });

  // Progress must use the same Pass generation as publication; an old Worker
  // must not retain a heartbeat after a member pauses its execution.
  it("records current Pass progress and fences progress after pause", async () => {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "running",
    });
    const execution = await readRunPass(ctx.db, id);
    if (!execution) throw new Error("Missing execution");
    const claim = await runPassFixture(ctx.db, id);
    const record = (sequence: number) =>
      claim.owned(() =>
        recordRunProgress(
          ctx.db,
          id,
          sequence === 1 ? "working" : "late",
          "Synthetic page",
          { attempt: claim.generation, sequence },
        ),
      );
    await expect(record(1)).resolves.toEqual({ recorded: true });
    await (
      await import("~/server/kernel/api")
    ).cancelWork(ctx.db, { table: "Pass", name: "run.execute", key: id });
    await expect(record(2)).rejects.toThrow(/obsolete/);
    const [owner] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, id));
    expect(owner?.liveProgress?.phase).toBe("working");
  });

  it("promotes only the member's own waiting discovery, without paid authority", async () => {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic promoting member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mailboxId = "synthetic-promote@example.test";
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "completed",
      input: mailboxDiscoveryInput.parse({ mailboxId, scopedQueries: [] }),
      progress: mailboxDiscoveryProgress.parse({
        attempt: 1,
        phase: "paused",
        admissionClass: "automatic",
        discoveryScope: { kind: "mailbox" },
        admissionRequestedAt: "2026-01-01T00:00:00.000Z",
      }),
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused",
        endedAt: null,
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      })
      .where(eq(run.id, id));
    const [created] = await getDb(ctx.db)
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, id));
    const shortcode = created!.shortcode;
    const promote = (actor: typeof ctx.actor, ledgerPartyId: string) =>
      promoteMailDiscovery(ctx.db, actor, {
        runPublicId: shortcode,
        ledgerPartyId,
      });

    await expect(
      promote({ ...ctx.actor, runId: id }, party.id),
    ).rejects.toMatchObject({ reason: "HOUSEHOLD_MEMBER_REQUIRED" });
    const foreignUserId = userId.parse("synthetic-foreign-promoter");
    await getDb(ctx.db).insert(user).values({
      id: foreignUserId,
      name: "Synthetic other member",
      email: "foreign-promoter@example.test",
    });
    const foreign = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
      userId: foreignUserId,
    });
    await expect(
      promote({ ...ctx.actor, userId: foreignUserId }, foreign.id),
    ).rejects.toThrow(/connected mailbox/);
    const waiting = (
      await getDb(ctx.db).select().from(run).where(eq(run.id, id))
    )[0]!;
    expect(waiting).toMatchObject({
      status: "paused",
      failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
    });
    expect(
      mailboxDiscoveryProgress.parse(waiting.progress).admissionClass,
    ).toBe("automatic");

    await expect(promote(ctx.actor, party.id)).resolves.toEqual({
      status: "running",
      failureCode: null,
    });
    const promoted = (
      await getDb(ctx.db).select().from(run).where(eq(run.id, id))
    )[0]!;
    expect(mailboxDiscoveryProgress.parse(promoted.progress)).toMatchObject({
      admissionClass: "recovery",
      discoveryScope: { kind: "mailbox" },
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(runControlEvent)
        .where(eq(runControlEvent.runId, id)),
    ).toEqual([]);
    await expect(promote(ctx.actor, party.id)).rejects.toMatchObject({
      reason: "RUN_CONTROL_REFUSED",
    });
  });

  it("rolls Run and Pass admission back with the caller transaction", async () => {
    const key = "synthetic-run-rollback";
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        await ensureRun(tx, ctx.actor, {
          purpose: "maintenance",
          trigger: "manual",
          status: "running",
          clientKey: key,
        });
        throw new Error("Synthetic rejected admission");
      }),
    ).rejects.toThrow("Synthetic rejected admission");
    expect(
      await getDb(ctx.db).select().from(run).where(eq(run.clientKey, key)),
    ).toEqual([]);
    expect(
      await getDb(ctx.db).execute(sql`SELECT * FROM "Pass"`, "objects"),
    ).toEqual([]);
  });
});
