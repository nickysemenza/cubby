import { aiRefreshProgress } from "@cubby/schemas/ai-evaluation";
import { userId, type RunId } from "@cubby/schemas/identifiers";
import {
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  lockMailDiscoveryAdmission,
  mailDiscoveryAdmission,
} from "~/domains/purchase-import/server/repo/gmail/discovery-admission";
import { setHistoricalMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { account, user } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run, runControlEvent, runStep } from "~/server/db/schema";
import { WorkDeferredError } from "~/server/errors/work-errors";
import {
  captureBackgroundQueue,
  withTestRunExecution,
} from "~/server/testing/background-queue";

import { controlWorkflowRun, promoteMailDiscovery } from "./control";
import {
  launchWorkflowRun,
  recordRunProgress,
  resumeClaimedWorkflowRun,
  claimWorkflowRun,
} from "./lifecycle";

describe("Run admission and lifecycle", () => {
  const ctx = withTestDb();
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
          reason: "provider_capacity",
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
        // Keep `targeted` automatic (tier 2) while keeping `broad` and `new_mail`
        // admission-ready even during household quiet hours (23:00-07:00 Pacific).
        trigger: index === 0 ? "scheduled" : "manual",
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
      owners.push({ id, scope });
    }
    const daytime = new Date("2026-12-09T20:00:00Z");
    const [targeted, broad, newMail] = owners;
    if (!targeted || !broad || !newMail)
      throw new Error("Synthetic owners missing");
    const admission = (owner: { id: RunId; scope: (typeof scopes)[number] }) =>
      withTransactionDatabase(ctx.db, async (tx) => {
        await lockMailDiscoveryAdmission(tx, identity);
        return mailDiscoveryAdmission(tx, {
          ...identity,
          runId: owner.id,
          scope: owner.scope,
          recovery: false,
          now: daytime,
        });
      });
    await expect(admission(targeted)).resolves.toBe("capacity");
    await expect(admission(broad)).resolves.toBe("capacity");
    await expect(admission(newMail)).resolves.toBe("available");
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed" })
      .where(eq(run.id, newMail.id));
    await expect(admission(targeted)).resolves.toBe("capacity");
    await expect(admission(broad)).resolves.toBe("available");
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
    const queue = captureBackgroundQueue();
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
    expect(launches).toEqual([
      { attempt: 1, instanceId: `run:${id}` },
      { attempt: 1, instanceId: `run:${id}` },
    ]);
    expect(queue.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "run_step",
          runId: id,
          purpose: "maintenance",
        }),
      ]),
    );
    const [owner] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, id));
    if (!owner) throw new Error("Missing Run");
    expect(owner.progress).toMatchObject({ attempt: 1 });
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
          status: "cancelled",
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

  it("promotes a waiting discovery for any member, as its mailbox's owner", async () => {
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
    const promote = (actor: typeof ctx.actor) =>
      promoteMailDiscovery(ctx.db, actor, { runPublicId: shortcode });

    await expect(promote({ ...ctx.actor, runId: id })).rejects.toMatchObject({
      reason: "HOUSEHOLD_MEMBER_REQUIRED",
    });
    const foreignUserId = userId.parse("synthetic-foreign-promoter");
    await getDb(ctx.db).insert(user).values({
      id: foreignUserId,
      name: "Synthetic other member",
      email: "foreign-promoter@example.test",
    });
    const other = { ...ctx.actor, userId: foreignUserId };
    const refused = { reason: "RUN_CONTROL_REFUSED" };
    // A login no member holds, then an agent acting for the other member.
    await expect(promote(other)).rejects.toMatchObject(refused);
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
      userId: foreignUserId,
    });
    await expect(
      promote({ ...other, agentId: "member-pi:synthetic" }),
    ).rejects.toMatchObject(refused);
    // The same mailbox connected to the caller does not stand in for the owner's.
    const connectTo = (userId: typeof foreignUserId) =>
      getDb(ctx.db)
        .update(account)
        .set({ userId })
        .where(eq(account.accountId, mailboxId));
    await connectTo(foreignUserId);
    await expect(promote(other)).rejects.toThrow(/no longer connected/);
    await connectTo(ctx.actor.userId);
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

    await expect(promote(other)).resolves.toEqual({
      status: "running",
      failureCode: null,
    });
    const promoted = (
      await getDb(ctx.db).select().from(run).where(eq(run.id, id))
    )[0]!;
    expect(promoted).toMatchObject({
      actorUserId: ctx.actor.userId,
      ledgerPartyId: party.id,
    });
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
    await expect(promote(ctx.actor)).rejects.toMatchObject({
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
});
