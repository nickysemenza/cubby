import { aiRefreshProgress } from "@cubby/schemas/ai-evaluation";
import { userId } from "@cubby/schemas/identifiers";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  mailboxCoverage,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import { RUN_ASK_OUTCOME_WAIT } from "@cubby/schemas/run-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AiBudgetExhaustedError } from "~/server/ai/budget";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { account, user } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run, runControlEvent, runStep } from "~/server/db/schema";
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
import { runDispatchedPass } from "~/server/kernel/api";
import { defineModule } from "~/server/kernel/declare";
import { createKernel } from "~/server/kernel/kernel";
import { WorkDeferredError } from "~/server/kernel/work-errors";
import { withTestRunExecution } from "~/server/testing/background-queue";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";

import { controlWorkflowRun, promoteMailDiscovery } from "./control";
import {
  launchWorkflowRun,
  recordRunProgress,
  resumeClaimedWorkflowRun,
  claimWorkflowRun,
  announceMailDiscoveryVacancy,
} from "./lifecycle";

describe("Run admission and lifecycle", () => {
  const ctx = withTestDb();
  let machinery: HouseholdMachineryFake;
  let runWakes: { runId: string; reason: string }[];

  beforeEach(() => {
    machinery = new HouseholdMachineryFake();
    runWakes = [];
    const runStubFor = (name: string) =>
      fromPartial({
        start: async () => ({ status: "running", memberRequested: true }),
        resume: async () => ({ status: "running" }),
        promote: async () => ({ status: "running" }),
        wake: async (reason: string) => {
          runWakes.push({ runId: name, reason });
          return { status: "running" };
        },
        pause: async () => ({ status: "paused" }),
        cancel: async () => ({ status: "cancelled" }),
        state: async () => ({ status: "running", memberRequested: true }),
      });
    setCfEnv(
      fromPartial<Env>({
        HOUSEHOLD_MACHINERY: machinery.namespace,
        RUN: {
          idFromName: (name: string) =>
            name as unknown as ReturnType<Env["RUN"]["idFromName"]>,
          get: (id: ReturnType<Env["RUN"]["idFromName"]>) =>
            runStubFor(String(id)),
          getByName: (name: string) => runStubFor(name),
        },
      }),
    );
  });
  afterEach(() => {
    setCfEnv(undefined);
    vi.restoreAllMocks();
  });

  // A generic Job retry must restore its reconciled Run too. Admission waits
  // for a competing run, and member stops still win over an old lease.
  it("restores a recovered Run only under its live claim and available admission slot", async () => {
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
      await machinery.getScheduledPass(mailAdmissionReleasePass.name, id),
    ).toBeNull();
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

    await withTestRunExecution(
      ctx.db,
      id,
      async (attempt) => {
        const params = {
          runId: id,
          attempt,
          purpose: "maintenance",
        } as const;
        await expect(
          resumeClaimedWorkflowRun(ctx.db, params),
        ).rejects.toMatchObject({
          constructor: WorkDeferredError,
          reason: kernelWaitCause.enum.provider_capacity,
        });
        expect(
          (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0]
            ?.status,
        ).toBe("failed");
        await getDb(ctx.db)
          .update(run)
          .set({ status: "completed", endedAt: new Date() })
          .where(eq(run.id, competing));
        await resumeClaimedWorkflowRun(ctx.db, params);
        expect(await claimWorkflowRun(ctx.db, params)).toMatchObject({
          id,
          status: "running",
          failureCode: null,
          endedAt: null,
          progress: { ...progress, attempt },
        });
        // Supersede by bumping attempt.
        await getDb(ctx.db)
          .update(run)
          .set({
            status: "failed",
            failureCode: "job_failed",
            progress: { ...progress, attempt: attempt + 1 },
          })
          .where(eq(run.id, id));
        await expect(resumeClaimedWorkflowRun(ctx.db, params)).rejects.toThrow(
          /interrupted|superseded|obsolete/i,
        );
        expect(
          (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0]
            ?.status,
        ).toBe("failed");
      },
      { attempts: 1 },
    );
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
          commitSeq: 0,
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
    await expect(release()).resolves.toEqual([broad.id]);
    runWakes.length = 0;
    await withTransactionDatabase(ctx.db, async (tx) => {
      await lockMailDiscoveryAdmission(tx, identity);
      await releaseMailDiscoveryAdmission(tx, identity);
    });
    expect(runWakes).toContainEqual({
      runId: broad.id,
      reason: "mail_admission",
    });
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
    await getDb(ctx.db)
      .update(run)
      .set({ commitSeq: 0 })
      .where(eq(run.id, blocker));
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
        commitSeq: 0,
        endedAt: null,
        failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
      })
      .where(eq(run.id, id));
    const read = async () =>
      (await getDb(ctx.db).select().from(run).where(eq(run.id, id)))[0]!;
    await withTestRunExecution(ctx.db, id, async (attempt) => {
      const params = {
        runId: id,
        attempt,
        purpose: "mail_discovery",
      } as const;
      const deny = async (reason: string) => {
        expect(
          await resumeClaimedWorkflowRun(ctx.db, params, "mail_admission"),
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
        const until = await resumeClaimedWorkflowRun(
          ctx.db,
          params,
          "mail_admission",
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
            reason: "capacity",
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
      await deny("capacity");
      await deny("capacity");
      expect(
        mailboxDiscoveryProgress.parse((await read()).progress)
          .admissionRecovery?.checks,
      ).toBe(4);
      await getDb(ctx.db)
        .update(run)
        .set({ status: "running", failureCode: null })
        .where(eq(run.id, blocker));
      await getDb(ctx.db)
        .update(run)
        .set({
          progress: sql`${run.progress} || jsonb_build_object('memberRequestedAt', ${new Date().toISOString()}::text)`,
        })
        .where(eq(run.id, id));
      await deny("capacity");
      expect(
        mailboxDiscoveryProgress.parse((await read()).progress)
          .admissionRecovery?.checks,
      ).toBe(1);
      await getDb(ctx.db)
        .update(run)
        .set({ status: "paused", failureCode: RUN_ASK_OUTCOME_WAIT })
        .where(eq(run.id, blocker));
      await deny("ask_outcome");
      expect(
        mailboxDiscoveryProgress.parse((await read()).progress)
          .admissionRecovery?.checks,
      ).toBe(1);
    });

    await launchWorkflowRun(ctx.db, {
      runId: id,
      purpose: "mail_discovery",
      memberRequested: true,
    });
    expect(
      mailboxDiscoveryProgress.parse((await read()).progress).admissionRecovery,
    ).toBeUndefined();

    // Rollback must not schedule mail.admission-release.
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
      await machinery.getScheduledPass(mailAdmissionReleasePass.name, blocker),
    ).toBeNull();

    // A failed after-commit fast path leaves mail.admission-release durable on HouseholdMachineryDO.
    await withTransactionDatabase(ctx.db, async (tx) => {
      await getDb(tx)
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, blocker));
      await announceMailDiscoveryVacancy(tx, blocker, async () => {
        throw new Error("Synthetic failed fast notification");
      });
    });
    const notification = await machinery.getScheduledPass(
      mailAdmissionReleasePass.name,
      blocker,
    );
    expect(notification).not.toBeNull();
    expect(notification?.state).toBe("due");

    runWakes.length = 0;
    const registry = createKernel([
      defineModule({
        name: "synthetic.admission",
        passes: [mailAdmissionReleasePass],
      }),
    ]).registry;
    const due = machinery
      .claimDuePasses()
      .find((item) => item.name === mailAdmissionReleasePass.name);
    expect(due).toBeDefined();
    await runDispatchedPass(ctx.db, registry, due!);
    expect(runWakes).toContainEqual({ runId: id, reason: "mail_admission" });
    // Ephemeral pass is deleted on completion.
    expect(
      await machinery.getScheduledPass(mailAdmissionReleasePass.name, blocker),
    ).toBeNull();

    await withTestRunExecution(ctx.db, id, async (attempt) => {
      await resumeClaimedWorkflowRun(
        ctx.db,
        { runId: id, attempt, purpose: "mail_discovery" },
        "mail_admission",
      );
    });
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

    const budget = new AiBudgetExhaustedError(
      {
        windowStart: new Date().toISOString(),
        windowEnd: new Date(Date.now() + 3_600_000).toISOString(),
        credit: { spentUsd: 1 },
        openaiCredit: { spentUsd: 1 },
        plan: { spentUsd: 1 },
        paid: { spentUsd: 1 },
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
      await machinery.getScheduledPass(mailAdmissionReleasePass.name, id),
    ).toBeNull();
    await pauseForFunding(ctx.db, id, budget);
    expect(await read()).toMatchObject({
      status: "paused_auth",
      failureCode: "execution_limit",
    });
    const release = await machinery.getScheduledPass(
      mailAdmissionReleasePass.name,
      id,
    );
    expect(release).toMatchObject({
      name: mailAdmissionReleasePass.name,
      key: id,
      state: "due",
    });
  });

  it("refuses a finished Run", async () => {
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
    await withTestRunExecution(ctx.db, id, async (attempt) => {
      await expect(
        claimWorkflowRun(ctx.db, { runId: id, attempt }),
      ).rejects.toThrow(/interrupted|superseded|obsolete/i);
    });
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

  it("records current progress and fences progress after cancel", async () => {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "maintenance",
      trigger: "manual",
      status: "running",
    });
    await withTestRunExecution(ctx.db, id, async (attempt) => {
      const record = (sequence: number) =>
        recordRunProgress(
          ctx.db,
          id,
          sequence === 1 ? "working" : "late",
          "Synthetic page",
          { attempt, sequence },
        );
      await expect(record(1)).resolves.toEqual({ recorded: true });
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "failed",
          failureCode: "user_cancelled",
          endedAt: new Date(),
        })
        .where(eq(run.id, id));
      await expect(record(2)).rejects.toThrow(
        /interrupted|superseded|obsolete/i,
      );
    });
    const [owner] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, id));
    expect(owner?.liveProgress?.phase).toBe("working");
  });

  it("promotes only the member's own waiting discovery", async () => {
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

  it("rolls Run admission back with the caller transaction", async () => {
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
  });

  it("does not revive cancelled or exhausted Asks when controlWorkflowRun retry fails to relaunch", async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic retry refusal member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
      input: {
        emailAuditVersion: 1,
        mailboxId: "synthetic-retry-refusal-mailbox",
        scopedQueries: [],
        executionPolicy: "import",
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "failed",
        failureCode: "user_cancelled",
        progress: mailboxDiscoveryProgress.parse({
          attempt: 1,
          phase: "failed",
          discoveryScope: { kind: "mailbox", mode: "broad" },
        }),
      })
      .where(eq(run.id, id));
    const [owner] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, id));
    expect(owner).toBeDefined();
    // Seed a cancelled Ask + AskScope belonging to this failed Run.
    const askId = crypto.randomUUID();
    await getDb(ctx.db).execute(sql`
      INSERT INTO "Ask" (id, "inputHash", feature, producer, "promptVersion", input, state, attempts, "maxAttempts", "cancelledAt")
      VALUES (${askId}::uuid, ${crypto.randomUUID()}, 'synthetic.retry', ${"model"}, '1', '{}'::jsonb, ${askState.enum.queued}, 3, 3, now())`);
    await getDb(ctx.db).execute(sql`
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId", "cancelledAt")
      VALUES (${askId}::uuid, ${"run"}, ${id}, ${id}::uuid, now())`);

    // Disabling historical mail import causes `launchWorkflowRun` to refuse with RUN_CONTROL_REFUSED.
    await setHistoricalMailImport(ctx.db, false);
    await expect(
      controlWorkflowRun(
        ctx.db,
        ctx.actor,
        { runPublicId: owner!.shortcode, action: "retry" },
        "mail_discovery",
      ),
    ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });

    const [askRow] = (
      await getDb(ctx.db).execute<{
        attempts: number;
        cancelledAt: Date | null;
      }>(
        sql`SELECT attempts, "cancelledAt" FROM "Ask" WHERE id = ${askId}::uuid`,
      )
    ).rows;
    expect(askRow?.attempts).toBe(3);
    expect(askRow?.cancelledAt).not.toBeNull();
    const [scopeRow] = (
      await getDb(ctx.db).execute<{ cancelledAt: Date | null }>(sql`
        SELECT "cancelledAt" FROM "AskScope" WHERE "askId" = ${askId}::uuid`)
    ).rows;
    expect(scopeRow?.cancelledAt).not.toBeNull();
  });
});
