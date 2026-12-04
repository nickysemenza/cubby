import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { readResearchBasis } from "~/server/ai/fields/research-record";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { runOperation, run } from "~/server/db/schema";
import { expireStaleRuns } from "~/server/domains/purchase-import/operations/run-review";
import {
  assertPiRecordLeases,
  completeMemberSessionAssignment,
  heartbeatMemberSession,
  readMemberSession,
  startMemberSession,
} from "~/server/domains/run/repo/member-session";
import { insertOperation } from "~/server/domains/run/repo/run-operation";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import {
  householdWrite,
  resolveForRead,
  type Claim,
} from "~/server/kernel/api";
import { createMcpServer } from "~/server/mcp/server";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { callMcpTool, listMcpTools } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("Member session assignments", () => {
  const ctx = withTestDb();
  async function cohortCaller(runCode: string) {
    const grant = await (
      await import("~/server/domains/run/repo/agent-auth")
    ).findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId);
    const [parent] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.shortcode, runCode));
    if (!parent?.dispatchEventId || !grant)
      throw new Error("Missing synthetic cohort");
    const passToken = crypto.randomUUID();
    await getDb(ctx.db).execute(
      sql`UPDATE "Pass" SET "claimToken"=${passToken}::uuid, "claimDeadline"=now()+interval '5 minutes' WHERE name='run.execute' AND key=${parent.id}`,
    );
    const auth = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const generation = parent.dispatchEventId;
    const call = (
      tool: string,
      action: string,
      input: AgentToolArguments,
      operationId: string,
    ) =>
      callMcpTool(
        createMcpServer(),
        tool,
        { action, input, _runExecution: { runId: parent.id, operationId } },
        {
          ...auth,
          actorContext: {
            ...auth.actorContext,
            runId: parent.id,
            agentId: "pi:synthetic",
          },
        },
        {
          purchaseAgent: {
            runId: parent.id,
            grantId: grant.id,
            generation,
            passToken,
          },
        },
      );
    return {
      call,
      parent,
      delegation: {
        runId: parent.id,
        grantId: grant.id,
        generation,
        passToken,
      },
    };
  }
  it("serializes competing sessions, recovers an expired assignment, and requires a matching receipt for completion", async () => {
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic session vendor",
    });
    const id = vendor.output.id;
    const now = Date.now();
    const start = () =>
      startMemberSession(
        ctx.db,
        ctx.actor,
        [id],
        async (source) => {
          expect(source).toBe(ctx.db);
          // An independent writer can enter while this eligibility read is open.
          await householdWrite(ctx.db, async (tx) => {
            await getDb(tx).execute(sql`SELECT 1`);
          });
          return true;
        },
        now,
      );
    const attempts = await Promise.allSettled([start(), start()]);
    const winner = attempts.find((item) => item.status === "fulfilled");
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(attempts.filter((item) => item.status === "rejected")).toHaveLength(
      1,
    );
    if (!winner || winner.status !== "fulfilled")
      throw new Error("No session acquired the record");
    await expect(
      startMemberSession(ctx.db, ctx.actor, [id], async () => true, now, {
        cause: "Synthetic vendor identity",
        basis: "synthetic",
      }),
    ).rejects.toThrow("already claimed");
    expect(
      (await readMemberSession(ctx.db, ctx.actor, winner.value.run))
        .assignments,
    ).toMatchObject([{ record: id, state: "claimed" }]);
    await expect(
      heartbeatMemberSession(
        ctx.db,
        ctx.actor,
        winner.value.run,
        now + 31 * 60_000,
      ),
    ).rejects.toThrow(/expired/);
    const sweep = await expireStaleRuns(ctx.db, new Date(now + 31 * 60_000));
    expect(sweep.expired).toBeGreaterThanOrEqual(1);
    await expect(
      heartbeatMemberSession(ctx.db, ctx.actor, winner.value.run),
    ).rejects.toThrow(/not running/);
    const replacement = await startMemberSession(
      ctx.db,
      ctx.actor,
      [id],
      async () => true,
      now + 31 * 60_000,
    );
    const [session] = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.shortcode, replacement.run));
    const record = await resolveForRead(ctx.db, id);
    if (!session || !record)
      throw new Error("Synthetic session target missing");
    const readWork = vi.fn(async () => false);
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        winner.value.run,
        id,
        readWork,
      ),
    ).rejects.toThrow(/assignment is not active/);
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        readWork,
      ),
    ).rejects.toThrow(/receipt/);
    expect(readWork).toHaveBeenCalledExactlyOnceWith(ctx.db, id, false);
    await insertOperation(getDb(ctx.db), {
      runId: session.id,
      operationId: "synthetic-outcome",
      kind: "target_outcome",
      inputFingerprint: "synthetic",
      state: "completed",
      result: {
        target: {
          entityId: record.id,
          entityKind: record.entity,
          state: "completed",
        },
      },
    });
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async () => true,
      ),
    ).rejects.toThrow(/remaining Agent work/);
    await setDataException(
      ctx.db,
      {
        entityId: id,
        check: "vendor_website",
        reason: "not_applicable",
        note: "The synthetic supplier trades offline.",
        run: replacement.run,
      },
      ctx.actor,
    );
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async () => true,
      ),
    ).rejects.toThrow(/remaining Agent work/);
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async (_db, _record, researchReceipt) => {
          expect(researchReceipt).toBe(true);
          return false;
        },
      ),
    ).toEqual({ completed: true, runCompleted: true });
    expect(
      (await readMemberSession(ctx.db, ctx.actor, replacement.run)).assignments,
    ).toMatchObject([{ record: id, state: "completed" }]);
  });
  it("admits a prepared file through the routine producer once and keeps a concurrent Member session out", async () => {
    const { authorizePurchaseAgent } =
      await import("~/server/domains/purchase-import/repo/purchase-agent-workerd.fixtures");
    const { insertFieldsFixture } =
      await import("~/server/ai/fields/fields.fixtures");
    const { admitAgentWork } =
      await import("~/server/domains/purchase-import/operations/agent-work");
    const clock = await import("~/lib/household-date");
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic cohort owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const file = await insertFieldsFixture(ctx.db, "run", {
      actorEmail: "member@example.invalid",
      actorName: "Synthetic member",
      actorUserId: ctx.actor.userId,
      ledgerPartyId: party.id,
      purpose: "file_import",
      trigger: "manual",
      status: "running",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic supplier",
      website: "https://supplier.example",
    });
    const { preparePurchaseImport } =
      await import("~/server/domains/purchase-import/operations/import-orders");
    const prep = await preparePurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: file.id,
          operationId: "prepare:synthetic",
          itemOperationIds: ["prepare-item:synthetic"],
        },
        orders: [
          {
            stableOrderId: "synthetic",
            itemOperationId: "prepare-item:synthetic",
            vendorId: vendor.shortcode,
            source: {
              kind: "vendor_export",
              externalKey: "synthetic:file",
              checksum: "a".repeat(64),
            },
            evidenceChecksum: "a".repeat(64),
            extractionRevision: "synthetic@1",
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYN",
                orderedAt: "2026-09-10",
                merchant: "Synthetic supplier",
                currency: "USD",
                printedGrandTotal: 3,
                lines: [
                  {
                    title: "Synthetic pen",
                    lineKind: "principal",
                    sku: "SYN-PEN",
                    costType: "materials",
                    amount: 3,
                  },
                ],
                payments: [],
                allShipmentsDelivered: false,
              },
            },
            lineIds: ["synthetic-line"],
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      },
      ctx.actor,
    );
    expect(prep.orders[0]?.lines[0]?.requiresProductResolution).toBe(false);
    const daylight = vi.spyOn(clock, "quietHoursEnd").mockReturnValue(null);
    try {
      // The diagnostic snapshot has never been published; independent prepared work is still eligible.
      const gaps = await import("~/server/domains/work/service/record-gaps");
      const read = gaps.readRecordGaps;
      const partial = vi
        .spyOn(gaps, "readRecordGaps")
        .mockImplementation(async (...args) => {
          const page = await read(...args);
          return { ...page, partialReason: "incomplete_sources" };
        });
      try {
        expect(await admitAgentWork(ctx.db)).toMatchObject({
          reason: "Admitted a cohort",
        });
      } finally {
        partial.mockRestore();
      }
      expect((await admitAgentWork(ctx.db)).reason).toContain(
        "already running",
      );
      const owners = await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.purpose, "agent_work"));
      expect(owners).toHaveLength(1);
      expect(owners[0]?.agentSessionId).toBe(`agent-work:${owners[0]?.id}`);
      expect(
        (await readMemberSession(ctx.db, ctx.actor, owners[0]!.shortcode))
          .assignments,
      ).toMatchObject([{ record: file.shortcode, state: "claimed" }]);
      await expect(
        startMemberSession(
          ctx.db,
          ctx.actor,
          [file.shortcode],
          async () => true,
        ),
      ).rejects.toThrow("already claimed");
      await expect(
        startMemberSession(
          ctx.db,
          ctx.actor,
          [file.shortcode],
          async () => true,
          Date.now(),
          { cause: "Another cohort", basis: "another" },
        ),
      ).rejects.toThrow("already claimed");
      const { controlRun } =
        await import("~/server/domains/run/repo/run-control");
      await controlRun(ctx.db, ctx.actor, {
        runPublicId: owners[0]!.shortcode,
        action: "cancel",
      });
      // Even a fresh member decision after the lease would have expired
      // cannot make the cancelled cause eligible again.
      await getDb(ctx.db)
        .update(run)
        .set({ endedAt: new Date(Date.now() - 60 * 60_000) })
        .where(eq(run.id, owners[0]!.id));
      const { decide } = await import("~/server/kernel/api");
      await decide(ctx.db, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: `run:${file.id}`,
          field: "notes",
          value: "Synthetic retained information",
        },
      ]);
      await admitAgentWork(ctx.db);
      expect(
        await getDb(ctx.db)
          .select()
          .from(run)
          .where(eq(run.purpose, "agent_work")),
      ).toHaveLength(1);
      // A member clears the cancelled cohort's stop before admission resumes it.
      await getDb(ctx.db).execute(
        sql`UPDATE "RunOperation" SET result = result - 'memberStopped' WHERE kind = 'agent_work_cohort'`,
      );
      await admitAgentWork(ctx.db);
      const [continued] = await getDb(ctx.db)
        .select()
        .from(run)
        .where(and(eq(run.purpose, "agent_work"), eq(run.status, "running")));
      const { readCohortBrief } =
        await import("~/server/domains/run/repo/member-session");
      const brief = await readCohortBrief(ctx.db, continued!.id);
      expect(brief).toMatchObject({
        work: [
          {
            record: file.shortcode,
            action: "run.commit_prepared",
            input: {
              prepareOperationId: prep.operationId,
              runId: file.shortcode,
              resolutions: [],
            },
          },
        ],
      });
      const { call, delegation } = await cohortCaller(continued!.shortcode);
      const { assertPiWriteScope } =
        await import("~/server/mcp/pi-write-scope");
      for (const [action, args] of [
        ["machinery.decide", { entity: "financialTransaction", id: "outside" }],
        [
          "entity.merge",
          {
            entity: "product",
            data: { keepId: "outside", mergeIds: ["also-outside"] },
          },
        ],
        ["finance.converge", { transactionId: "outside" }],
        [
          "run.commit_prepared",
          {
            runId: "outside",
            prepareOperationId: "preparation",
            resolutions: [],
          },
        ],
      ] satisfies [string, AgentToolArguments][]) {
        await expect(
          assertPiWriteScope(ctx.db, delegation, action, args),
        ).rejects.toThrow("not assigned");
      }
      const { recordRunProgress } =
        await import("~/server/domains/run/repo/run-progress");
      await recordRunProgress(ctx.db, {
        runId: continued!.id,
        generation: continued!.dispatchEventId!,
        sequence: 1,
        eventId: "synthetic-refusal",
        phase: "tool_error",
        currentItem: "machinery",
        detail: "This write is outside the lease.",
      });
      expect(
        (
          await (
            await import("~/server/domains/run/repo/run-detail")
          ).loadRunLog(ctx.db, continued!.shortcode)
        ).entries,
      ).toContainEqual(
        expect.objectContaining({
          state: "failed",
          event: "tool.refusal:machinery",
          error: "This write is outside the lease.",
        }),
      );
      const { HouseholdWriteBusyError } = await import("~/server/kernel/gate");
      const completion = vi
        .spyOn(
          await import("~/server/domains/purchase-import/operations/agent-work"),
          "settleCohortReceipts",
        )
        .mockRejectedValueOnce(new HouseholdWriteBusyError());
      const commit = (operationId = "delegated-commit") =>
        call(
          "run",
          "commit_prepared",
          z.looseObject({}).parse(brief?.work[0]?.input),
          operationId,
        );
      const operations =
        await import("~/server/domains/run/repo/run-operation");
      const { completeOperation } = operations;
      const finish = vi
        .spyOn(operations, "completeOperation")
        .mockImplementation(async (q, key, result) => {
          if (
            key.runId === continued!.id &&
            key.operationId === "delegated-commit"
          )
            throw new Error(
              "Synthetic interruption before the MCP receipt completes",
            );
          return completeOperation(q, key, result);
        });
      try {
        const first = await commit();
        const interrupted =
          first.isError &&
          JSON.stringify(first.content).includes("DATABASE_WRITE_BUSY")
            ? await commit()
            : first;
        expect(interrupted.isError).toBe(true);
        expect(JSON.stringify(interrupted.content)).toContain(
          "Synthetic interruption",
        );
      } finally {
        finish.mockRestore();
      }
      expect(
        await operations.readOperation(getDb(ctx.db), {
          runId: continued!.id,
          operationId: "delegated-commit",
        }),
      ).toMatchObject({ state: "started" });
      const unrelated = await commit("different-transport-operation");
      expect(unrelated.isError).toBe(true);
      const committed = await commit();
      expect(committed.structuredContent ?? committed.content).toMatchObject({
        items: [{ outcome: "created" }],
      });
      expect(completion).toHaveBeenCalledOnce();
      completion.mockRestore();
      expect(
        (await readMemberSession(ctx.db, ctx.actor, continued!.shortcode))
          .assignments,
      ).toMatchObject([{ state: "claimed" }]);
      const { reconcileSettledRun } =
        await import("~/server/domains/purchase-import/operations/run-review");
      await reconcileSettledRun(ctx.db, {
        runId: continued!.id,
        generation: continued!.dispatchEventId,
        operationId: "finish-committed",
      });
      expect(
        (await readMemberSession(ctx.db, ctx.actor, continued!.shortcode))
          .assignments,
      ).toMatchObject([{ record: file.shortcode, state: "completed" }]);
      const crash = await startMemberSession(
        ctx.db,
        ctx.actor,
        [file.shortcode],
        async () => true,
        Date.now(),
        { cause: "Synthetic crash", basis: "crash" },
      );
      const [orphan] = await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.shortcode, crash.run));

      const stale = new Date(Date.now() - 3 * 60 * 60_000);
      await getDb(ctx.db)
        .update(run)
        .set({ updatedAt: stale })
        .where(eq(run.id, orphan!.id));
      await getDb(ctx.db)
        .update(runOperation)
        .set({ startedAt: stale, updatedAt: stale })
        .where(eq(runOperation.runId, orphan!.id));
      const { activeCoordinatorRuns } =
        await import("~/server/domains/run/repo/coordinator-dispatch");
      const exempt = await activeCoordinatorRuns(ctx.db);
      expect(exempt).not.toContain(orphan!.id);
      expect(
        (await expireStaleRuns(ctx.db, new Date(), { exempt })).expired,
      ).toBeGreaterThan(0);
      expect(
        (
          await getDb(ctx.db)
            .select({ status: run.status })
            .from(run)
            .where(eq(run.id, orphan!.id))
        )[0]?.status,
      ).toBe("needs_review");
      const log = await (
        await import("~/server/domains/run/repo/run-detail")
      ).loadRunLog(ctx.db, crash.run);
      expect(
        log.entries.find(
          (entry) => entry.event === "tool.member_session_assignment",
        )?.state,
      ).toBe("failed");
      const [stop] = await getDb(ctx.db)
        .select({ detail: run.dispatchError })
        .from(run)
        .where(eq(run.id, orphan!.id));
      expect(stop?.detail).toContain("waiting on evidence");
    } finally {
      daylight.mockRestore();
    }
  });
  it("resumes a 35-minute parked cohort while a member holds the write gate", async () => {
    const { runCoordinatorPage } =
      await import("~/server/workflows/runs/coordinator-page");
    const env = await import("~/server/cf-env");
    const services =
      await import("~/server/domains/purchase-import/operations/agent-services");
    const { renewClaim, fenceClaim } = await import("~/server/kernel/claim");
    const { repositoryQueries } =
      await import("~/server/db/repository-access.boundary");
    const { onTestFinished } = await import("vitest");
    const { ask, askScope } = await import("~/server/db/kernel-schema");
    const { readBackgroundWork } =
      await import("~/server/domains/work/repo/background-work-read");
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic leased vendor",
    });
    const cohort = await startMemberSession(
      ctx.db,
      ctx.actor,
      [vendor.output.id],
      async () => true,
      Date.now(),
      { cause: "synthetic cohort", basis: "synthetic producer wait" },
    );
    const [parent] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.shortcode, cohort.run));
    if (!parent) throw new Error("Missing synthetic cohort");
    const startedAt = new Date(Date.now() - 35 * 60_000);
    await getDb(ctx.db)
      .update(run)
      .set({ startedAt })
      .where(eq(run.id, parent.id));
    await getDb(ctx.db)
      .update(runOperation)
      .set({ updatedAt: startedAt })
      .where(
        and(
          eq(runOperation.runId, parent.id),
          eq(runOperation.kind, "member_session_assignment"),
        ),
      );
    const retryAt = new Date(Date.now() + 120_000);
    await getDb(ctx.db).execute(sql`
      UPDATE "Pass" SET "availableAt"=${retryAt.toISOString()}::timestamp, "admittedAt"=now()
      WHERE name='run.execute' AND key=${parent.id}
    `);
    const { queueAsk } = await import("~/server/kernel/ask");
    const { agentTurnAsk } =
      await import("~/server/domains/purchase-import/operations/agent-turn-ask");
    if (!parent.dispatchEventId) throw new Error("Missing synthetic dispatch");
    const input = {
      runId: parent.id,
      generation: parent.dispatchEventId,
      request: {},
    };
    const waiters = {
      runId: parent.id,
      pass: { name: "run.execute", key: parent.id },
    };
    const turnId = await queueAsk(ctx.db, agentTurnAsk, input, waiters);

    const token = crypto.randomUUID();
    const target = {
      table: "Pass" as const,
      name: "run.execute",
      key: parent.id,
    };
    await getDb(ctx.db).execute(sql`
      UPDATE "Pass" SET "claimToken"=${token}::uuid, "claimDeadline"=now()+interval '90 seconds'
      WHERE name='run.execute' AND key=${parent.id}
    `);
    const claim: Claim = {
      token,
      workClass: "immediate",
      deadline: new Date(Date.now() + 90_000),
      signal: new AbortController().signal,
      renew: () => renewClaim(repositoryQueries(ctx.db), target, token),
      fence: (db) => fenceClaim(repositoryQueries(db), target, token),
      fenced: (write) => withTransactionDatabase(ctx.db, write),
    };
    const coordinatorWork = vi.fn(async () => {
      await assertPiRecordLeases(ctx.db, parent.id, ctx.actor.userId, [
        { entity: "vendor", id: vendor.output.id },
      ]);
      return { state: "waiting" as const, at: retryAt.getTime() };
    });
    const binding = vi
      .spyOn(env, "getCoordinatorHostEnv")
      .mockReturnValue(fromPartial<Env>({}));
    const host = vi.spyOn(services, "coordinatorEnvironment").mockReturnValue(
      fromPartial({
        claim: { token },
        run: () =>
          fromPartial({
            loadScope: async () => ({
              purpose: "agent_work",
              agentId: "synthetic-agent",
              generation: parent.dispatchEventId,
              cohortExpiresAt: startedAt.getTime() + 60 * 60_000,
            }),
          }),
        coordinator: () => fromPartial({ work: coordinatorWork }),
      }),
    );
    onTestFinished(() => {
      binding.mockRestore();
      host.mockRestore();
    });
    await getDb(ctx.db).transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended('cubby:household-write', 0))`,
      );
      const page = await runCoordinatorPage(
        ctx.db,
        { runId: parent.id, coordinator: true, drainAdmitted: true },
        claim,
      );
      expect(page).toMatchObject({ done: false, availableAt: retryAt });
      expect(coordinatorWork).toHaveBeenCalledOnce();
    });
    await getDb(ctx.db).execute(sql`
      UPDATE "Pass" SET "claimToken"=NULL, "claimDeadline"=NULL WHERE name='run.execute' AND key=${parent.id}
    `);
    const { retireHostedTurnPage } =
      await import("~/server/workflows/runs/hosted-turn-retirement-pass");
    expect(
      await retireHostedTurnPage(ctx.db, { after: null, retryAt: null }),
    ).toMatchObject({ done: true });
    const work = await readBackgroundWork(ctx.db, ctx.actor, { summary: true });
    expect(work.groups).toContainEqual(
      expect.objectContaining({
        kind: "ask",
        reason: "Waiting for its Run to resume the model turn",
        nextEligibleAt: retryAt.toISOString(),
      }),
    );
    await getDb(ctx.db).execute(sql`
      UPDATE "Pass" SET "doneAt" = now() WHERE name = 'run.execute' AND key = ${parent.id}
    `);
    const { retireEndedRunPasses } =
      await import("~/server/domains/run/repo/run-work-retirement");
    await retireEndedRunPasses(ctx.db);
    const [retired] = await getDb(ctx.db)
      .select({ cancelledAt: ask.cancelledAt })
      .from(ask)
      .where(eq(ask.id, turnId));
    expect(retired?.cancelledAt).toBeNull();
    const retiredWaiters = await getDb(ctx.db)
      .select({ cancelledAt: askScope.cancelledAt })
      .from(askScope)
      .where(eq(askScope.askId, turnId));
    expect(retiredWaiters).toEqual([
      { cancelledAt: expect.any(Date) },
      { cancelledAt: expect.any(Date) },
    ]);
    expect(await queueAsk(ctx.db, agentTurnAsk, input, waiters)).toBe(turnId);
    const [restored] = await getDb(ctx.db)
      .select({ cancelledAt: askScope.cancelledAt })
      .from(askScope)
      .where(and(eq(askScope.askId, turnId), eq(askScope.scopeKind, "pass")));
    expect(restored?.cancelledAt).toBeNull();
  });

  it("names attempted waits and allows one retry for an unreported assignment", async () => {
    const { reconcileSettledRun } =
      await import("~/server/domains/purchase-import/operations/run-review");
    const { insertFieldsFixture } =
      await import("~/server/ai/fields/fields.fixtures");
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic cohort member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic unresolved vendor",
    });
    const untouched = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic untouched vendor",
    });
    const next = await startMemberSession(
      ctx.db,
      ctx.actor,
      [vendor.output.id, untouched.output.id],
      async () => true,
      Date.now(),
      {
        cause: "research:vendor///agent_work",
        basis: "synthetic",
        work: [
          {
            record: vendor.output.id,
            action: "suggestions.research",
            fields: ["notes"],
            shared: true,
          },
          {
            record: untouched.output.id,
            action: "suggestions.research",
            fields: ["notes"],
            shared: true,
          },
        ],
      },
    );
    const [parent] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.shortcode, next.run));
    if (!parent) throw new Error("Missing synthetic Run");
    const { recordRunProgress } =
      await import("~/server/domains/run/repo/run-progress");
    const detail =
      "A manufacturer page confirming the identity. Reopens when: new source evidence.";
    await recordRunProgress(ctx.db, {
      runId: parent.id,
      generation: parent.dispatchEventId!,
      sequence: 1,
      eventId: `wait:${vendor.output.id}`,
      currentItem: vendor.output.id,
      phase: "record_wait",
      detail,
    });
    expect(
      await reconcileSettledRun(ctx.db, {
        runId: parent.id,
        generation: parent.dispatchEventId,
        operationId: "finish-with-wait",
      }),
    ).toMatchObject({ status: "needs_review" });
    const { currentCohortWaits } =
      await import("~/server/domains/run/repo/cohort-input");
    const waits = async (record: string) =>
      (
        await getDb(ctx.db).execute<{
          attempted: boolean;
          unreported: boolean;
          retryAt: string | null;
        }>(sql`
        SELECT attempted, unreported, "retryAt"::text FROM (${currentCohortWaits(sql`${record}`)}) owed
      `)
      ).rows;
    expect(await waits(vendor.output.id)).toEqual([
      { attempted: true, unreported: false, retryAt: null },
    ]);
    expect(await waits(untouched.output.id)).toEqual([
      { attempted: false, unreported: true, retryAt: expect.any(String) },
    ]);
    await getDb(ctx.db)
      .update(run)
      .set({ endedAt: new Date(Date.now() - 2 * 60 * 60_000) })
      .where(eq(run.id, parent.id));
    const retry = await startMemberSession(
      ctx.db,
      ctx.actor,
      [untouched.output.id],
      async () => true,
      Date.now(),
      {
        cause: "research:vendor///agent_work",
        basis: "synthetic-second-cohort",
        work: [
          {
            record: untouched.output.id,
            action: "suggestions.research",
            fields: ["notes"],
            shared: true,
          },
        ],
      },
    );
    const [retryRun] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.shortcode, retry.run));
    if (!retryRun) throw new Error("Missing synthetic retry Run");
    await reconcileSettledRun(ctx.db, {
      runId: retryRun.id,
      generation: retryRun.dispatchEventId,
      operationId: "finish-unreported-retry",
    });
    expect(await waits(untouched.output.id)).toEqual([
      { attempted: false, unreported: true, retryAt: null },
    ]);
    const { readRecordWorkQueue } =
      await import("~/server/domains/work/service/work-queue-read");
    const read = (id: string) =>
      readRecordWorkQueue(ctx.db, {
        id,
        memberPartyId: party.id,
        memberOnly: true,
      });
    expect((await read(vendor.output.id)).items).toContainEqual(
      expect.objectContaining({
        executor: "external",
        reason:
          "Waiting for new evidence. The agent found no proof in this revision.",
      }),
    );
    expect((await read(untouched.output.id)).items).toContainEqual(
      expect.objectContaining({
        executor: "external",
        reason:
          "Waiting for new evidence. The agent could not verify an outcome after two attempts.",
      }),
    );
    const { decide } = await import("~/server/kernel/api");
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `vendor:${vendor.entityId}`,
        field: "notes",
        value: "Synthetic manufacturer evidence",
      },
    ]);
    expect(await waits(vendor.output.id)).toEqual([]);
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `vendor:${untouched.entityId}`,
        field: "notes",
        value: "Synthetic replacement evidence",
      },
    ]);
    expect(await waits(untouched.output.id)).toEqual([]);
  });
  it("hands competing postings and duplicate Purchases to the member with a decision", async () => {
    const { importWriterInput } =
      await import("@cubby/schemas/purchase-import");
    const { insertFieldsFixture } =
      await import("~/server/ai/fields/fields.fixtures");
    const { seedBankTransaction } =
      await import("~/server/domains/financial-transaction/repo/bank.fixtures");
    const { startImportRunFixture } =
      await import("~/server/domains/purchase-import/service/import-run.fixtures");
    const { appendOrderEvidence, paymentAmountKey } =
      await import("~/server/domains/purchase-import/repo/order-evidence");
    const { reconcileSettledRun } =
      await import("~/server/domains/purchase-import/operations/run-review");
    const { readRecordWorkQueue } =
      await import("~/server/domains/work/service/work-queue-read");
    const { decide, machinery, reconcileNow, recordSubject } =
      await import("~/server/kernel/api");
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic payment reviewer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic payment card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Baskets",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const sourceRun = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
    });
    const charge = (amount: bigint) =>
      seedBankTransaction(ctx.db, {
        accountId: card.id,
        amount,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-09-02",
        merchant: vendor.name,
      });
    const posting = await charge(2700n);
    await charge(2700n);
    const duplicate = await charge(4250n);
    const cohort = await startMemberSession(
      ctx.db,
      ctx.actor,
      [posting.shortcode, duplicate.shortcode],
      async () => true,
      Date.now(),
      {
        cause: "kernel:financialTransaction/purchaseEvent/evidence/agent_work",
        basis: "synthetic-payment-review",
        work: [posting, duplicate].map(({ shortcode }) => ({
          record: shortcode,
          action: "finance.allocate_settlement",
        })),
      },
    );
    const [parent] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.shortcode, cohort.run));
    if (!parent) throw new Error("Missing synthetic cohort");

    await appendOrderEvidence(ctx.db, [
      {
        orderKey: `${vendor.id}/order/SYNTHETIC-PAYMENT`,
        input: importWriterInput.parse({
          runId: sourceRun.id,
          ledgerPartyId: party.id,
          vendorId: vendor.id,
          vendorAccountId: account.id,
          source: {
            kind: "vendor_export",
            externalKey: "synthetic:payment",
            checksum: "c".repeat(64),
          },
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYNTHETIC-PAYMENT",
              merchant: vendor.name,
              orderedAt: "2026-09-01T12:00:00Z",
              currency: "USD",
              printedGrandTotal: 27,
              lines: [
                {
                  title: "Synthetic service",
                  amount: 27,
                  lineKind: "principal",
                },
              ],
              payments: [
                {
                  amount: 27,
                  chargedAt: "2026-09-02T12:00:00Z",
                  tender: "card",
                },
              ],
            },
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
        }),
      },
    ]);
    for (const orderId of ["SYNTHETIC-ORDER-A", "SYNTHETIC-ORDER-B"]) {
      const purchase = await createRepoIdentity(ctx, "purchase", {
        vendorId: vendor.shortcode,
        date: "2026-09-02",
        orderId,
      });
      await createRepoIdentity(ctx, "expense", {
        name: "Synthetic duplicate candidate",
        purchaseId: purchase.output.id,
        date: "2026-09-02",
        cost: 42.5,
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
      await decide(ctx.db, ctx.actor, [
        {
          channel: "identity",
          kind: "same",
          subject: recordSubject("financialTransaction", duplicate.id),
          field: recordSubject("purchase", purchase.entityId),
        },
      ]);
    }
    await reconcileNow(
      ctx.db,
      [
        { kind: "purchaseEvent", key: paymentAmountKey(2700n) },
        { kind: "purchaseEvent", key: duplicate.id },
      ],
      { sweep: true },
    );
    expect(
      await reconcileSettledRun(ctx.db, {
        runId: parent.id,
        generation: parent.dispatchEventId,
        operationId: "finish-with-member-choices",
      }),
    ).toMatchObject({ status: "completed" });
    const [closed] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, parent.id));
    expect(closed?.dispatchError).toContain("2 waiting for a member decision");

    for (const [record, holdKind] of [
      [posting, "settlement_conflict"],
      [duplicate, "duplicate"],
    ] as const) {
      const detail = await machinery(ctx.db, ctx.actor, {
        entity: "financialTransaction",
        id: record.id,
      });
      expect(detail.gaps.items).toContainEqual(
        expect.objectContaining({
          workClass: "member_hold",
          holdKind,
          actions: expect.arrayContaining([
            expect.objectContaining({ kind: "same" }),
          ]),
        }),
      );
      const work = await readRecordWorkQueue(ctx.db, {
        id: record.shortcode,
        memberPartyId: party.id,
        memberOnly: true,
      });
      expect(work.items).not.toContainEqual(
        expect.objectContaining({
          cause: expect.objectContaining({
            reconciler: "cohort",
            workClass: "evidence_wait",
          }),
        }),
      );
    }
  });

  it("fences Email decisions and record waits to the live cohort offer", async () => {
    const { authorizePurchaseAgent } =
      await import("~/server/domains/purchase-import/repo/purchase-agent-workerd.fixtures");
    const { insertFieldsFixture } =
      await import("~/server/ai/fields/fields.fixtures");
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic owner",
      userId: ctx.actor.userId,
    });
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const mail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic",
      messageId: "synthetic",
      checksum: "synthetic",
      status: "excluded",
      classification: "unrelated",
      classificationVersion: "synthetic",
    });
    const subject = `email:${mail.id}`;
    const offer = (field: string, workClass: string) => ({
      entity: "email",
      record: mail.shortcode,
      action: "machinery.decide",
      workClass,
      basis: {
        input: field,
        since: "synthetic",
        actions: [
          {
            channel: "assignment",
            kind: "set",
            subject,
            field,
            value: "sample",
            label: "Synthetic choice",
          },
        ],
      },
    });
    const work = [
      offer("notes", "agent_work"),
      offer("emailPurchaseLink", "agent_work"),
      offer("description", "member_hold"),
    ];
    const start = () =>
      startMemberSession(
        ctx.db,
        ctx.actor,
        [mail.shortcode],
        async () => true,
        Date.now(),
        { cause: "Synthetic mail decision", basis: "synthetic", work },
      );
    const session = await start();
    const { parent, delegation } = await cohortCaller(session.run);
    const { assertPiWriteScope } = await import("~/server/mcp/pi-write-scope");
    const check = (index: number, value = "sample") => {
      const basis = work[index]!.basis;
      return assertPiWriteScope(ctx.db, delegation, "machinery.decide", {
        entity: "email",
        id: mail.shortcode,
        basis,
        decisions: [
          {
            subject,
            field: basis.input,
            channel: "assignment",
            kind: "set",
            value,
          },
        ],
      });
    };
    await check(0);
    await expect(check(0, "other")).rejects.toThrow("member");
    await expect(check(1)).rejects.toThrow("member");
    await expect(check(2)).rejects.toThrow("member");
    await expect(
      assertPiWriteScope(ctx.db, delegation, "run.lifecycle", {
        runId: session.run,
        controlAction: "cancel",
      }),
    ).rejects.toThrow("not assigned");
    const { recordRunProgress } =
      await import("~/server/domains/run/repo/run-progress");
    const wait = (code: string, sequence: number) =>
      recordRunProgress(ctx.db, {
        runId: parent.id,
        generation: parent.dispatchEventId!,
        sequence,
        eventId: `wait:${code}`,
        phase: "record_wait",
        currentItem: code,
        detail: "Waiting for a new source.",
      });
    await expect(wait(party.shortcode, 1)).rejects.toThrow("lease");
    expect(await wait(mail.shortcode, 2)).toEqual({ recorded: true });
    expect(await wait(mail.shortcode, 3)).toEqual({ recorded: false });
    await getDb(ctx.db)
      .update(runOperation)
      .set({ updatedAt: new Date(Date.now() - 31 * 60_000) })
      .where(
        and(
          eq(runOperation.runId, parent.id),
          eq(runOperation.kind, "member_session_assignment"),
        ),
      );
    await check(0);
    await (
      await import("~/server/domains/run/repo/run-control")
    ).controlRun(ctx.db, ctx.actor, {
      runPublicId: session.run,
      action: "cancel",
    });
    await expect(check(0)).rejects.toThrow(/assigned|claim/i);
    const replacement = await start();
    const next = await cohortCaller(replacement.run);
    await getDb(ctx.db)
      .update(run)
      .set({ startedAt: new Date(Date.now() - 61 * 60_000) })
      .where(eq(run.id, next.parent.id));
    await expect(
      assertPiRecordLeases(ctx.db, next.parent.id, ctx.actor.userId, [
        { entity: "email", id: mail.shortcode },
      ]),
    ).rejects.toThrow("lease");
    await expireStaleRuns(ctx.db, new Date(), { exempt: [next.parent.id] });
    expect(
      (
        await getDb(ctx.db)
          .select({ status: run.status, summary: run.dispatchError })
          .from(run)
          .where(eq(run.id, next.parent.id))
      )[0],
    ).toMatchObject({
      status: "needs_review",
      summary: expect.stringContaining("one-hour lifetime"),
    });
  });
  it("retains one named wait for a leased calendar write when its feed is unavailable", async () => {
    const { authorizePurchaseAgent } =
      await import("~/server/domains/purchase-import/repo/purchase-agent-workerd.fixtures");
    const { insertFieldsFixture } =
      await import("~/server/ai/fields/fields.fixtures");
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic calendar owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const task = await createRepoIdentity(ctx, "task", {
      name: "Synthetic calendar task",
      trade: "other",
    });
    const code = task.output.id;
    const cohort = await startMemberSession(
      ctx.db,
      ctx.actor,
      [code],
      async () => true,
      Date.now(),
      { cause: "Uncertain calendar write", basis: "synthetic-calendar" },
    );
    const { call, parent } = await cohortCaller(cohort.run);
    for (const operationId of ["verify-first", "verify-second"]) {
      const response = await call(
        "maintenance",
        "clear_uncertain_write",
        { record: code, collection: "tasks", filename: "synthetic-event.ics" },
        operationId,
      );
      expect(response.isError).toBe(true);
      expect(JSON.stringify(response.content)).toContain(
        "Calendar feed availability",
      );
    }
    const { reconcileSettledRun } =
      await import("~/server/domains/purchase-import/operations/run-review");
    await reconcileSettledRun(ctx.db, {
      runId: parent.id,
      generation: parent.dispatchEventId,
      operationId: "finish-calendar-wait",
    });
    const { readRecordWorkQueue } =
      await import("~/server/domains/work/service/work-queue-read");
    const work = await readRecordWorkQueue(ctx.db, {
      id: code,
      memberPartyId: parent.ledgerPartyId,
      memberOnly: true,
    });
    expect(work.items.filter((item) => item.executor === "external")).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("CalDAV uncertain-write marker"),
      }),
    ]);
  });
  it("fences a Pi reconciliation to its current cohort at start and again on publication", async () => {
    const vendor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic cohort vendor",
    });
    const other = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic outside vendor",
    });
    const selected = { entity: "vendor", id: vendor.output.id };
    const opened = await startMemberSession(
      ctx.db,
      ctx.actor,
      [selected.id],
      async () => true,
      Date.now(),
      { cause: "Synthetic vendor identity", basis: "synthetic" },
    );
    const [parent] = await getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(eq(run.shortcode, opened.run));
    if (!parent) throw new Error("Synthetic cohort was not admitted");
    const actor = { ...ctx.actor, runId: parent.id, agentId: "pi:synthetic" };
    const { startSweep } = await import("~/server/domains/run/service/sweep");
    const start = (records: (typeof selected)[]) =>
      startSweep(ctx.db, actor, {
        trigger: "scheduled",
        parentRunId: parent.id,
        families: [{ family: "reconciliation", scope: { records } }],
      });
    await expect(
      startMemberSession(ctx.db, ctx.actor, [selected.id], async () => true),
    ).rejects.toThrow("already claimed");
    await expect(
      start([selected, { entity: "vendor", id: other.output.id }]),
    ).rejects.toThrow("lease");
    const child = await start([selected]);
    expect(child).not.toBe(parent.id);
    const [row] = await getDb(ctx.db)
      .select({ parent: run.parentRunId })
      .from(run)
      .where(eq(run.id, child));
    expect(row?.parent).toBe(parent.id);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "paused" })
      .where(eq(run.id, parent.id));
    await expect(
      assertPiRecordLeases(ctx.db, parent.id, ctx.actor.userId, [selected]),
    ).rejects.toThrow("lease");
  });
  it.each(["api", "mcp"] as const)(
    "records %s field research under its active assignment",
    async (channel) => {
      const vendor = await createRepoIdentity(ctx, "vendor", {
        name: "Synthetic research vendor",
        website: null,
      });
      const id = vendor.output.id;
      const started = await startMemberSession(
        ctx.db,
        ctx.actor,
        [id],
        async () => true,
      );
      const target = {
        entity: "vendor" as const,
        id,
        field: "itemizationExpectation",
      };
      const basis = await readResearchBasis(ctx.db, target);
      const context = requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const session = {
        ...context,
        headers: new Headers({
          "idempotency-key": "synthetic-research-operation",
        }),
        actorContext: {
          ...ctx.actor,
          channel,
          agentId: "member-session:synthetic-session",
          oauthClientId: channel === "mcp" ? "synthetic-session" : null,
        },
      };
      const http = createOperationDispatch({
        authenticate: async () =>
          systemPrincipal(session, { channel: "cli", credential: "api-key" }),
      }).handleOperationRequest;
      const callHttp = async (operation: string, input: unknown) => {
        const response = await http(
          new Request(`https://cubby.example/api/operations/${operation}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ operation, input }),
          }),
        );
        const body: unknown = await response.json();
        expect(response.status).toBe(200);
        return body;
      };
      const input = {
        ...target,
        run: started.run,
        basis: basis.basis,
        value: "required",
        confidence: 0.9,
        sources: [
          {
            url: "https://synthetic.example.test",
            note: "Synthetic official site",
          },
        ],
        model: "synthetic",
      };
      const { tools } = await listMcpTools(createMcpServer(), session, {});
      expect(await callHttp("mcp.listTools", null)).toMatchObject({
        ok: true,
        data: { tools: JSON.parse(JSON.stringify(tools)) },
      });
      const writeHttp = async () =>
        z
          .object({ ok: z.literal(true), data: z.unknown() })
          .parse(await callHttp("suggestion.research", input)).data;
      const writeMcp = async () => {
        const result = await callMcpTool(
          createMcpServer(),
          "suggestions",
          { action: "research", input },
          session,
        );
        if (result.isError) throw new Error(JSON.stringify(result.content));
        return result.structuredContent;
      };
      const [first, replay] =
        channel === "api" ? [writeHttp, writeMcp] : [writeMcp, writeHttp];
      const recorded = await first();
      expect(recorded).toMatchObject({ status: "recorded" });
      expect(await replay()).toEqual(recorded);
      expect(
        (await readMemberSession(ctx.db, ctx.actor, started.run)).assignments,
      ).toMatchObject([{ record: id, state: "claimed" }]);
      expect(
        await completeMemberSessionAssignment(
          ctx.db,
          ctx.actor,
          started.run,
          id,
          async () => false,
        ),
      ).toEqual({ completed: true, runCompleted: true });
    },
  );
});
