import type { AgentToolArguments } from "@cubby/schemas/import-run-agent";
import { scriptOperationId } from "@cubby/schemas/import-run-agent";
import { and, eq, sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { readResearchBasis } from "~/server/ai/fields/research-record";
import { getDb } from "~/server/db/helpers/core";
import { email, run, runFinding, vendorAccount } from "~/server/db/schema";
import { expireStaleRuns } from "~/server/domains/purchase-import/operations/run-review";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { resolveForRead } from "~/server/kernel/api";
import { createMcpServer } from "~/server/mcp/server";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { callMcpTool, listMcpTools } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  assertPiRecordLeases,
  completeMemberSessionAssignment,
  heartbeatMemberSession,
  readMemberSession,
  startMemberSession,
} from "./member-session";
import { insertOperation, latestWorkClaim } from "./run-operation";

describe("Member session assignments", () => {
  const ctx = withTestDb();
  async function cohortCaller(runCode: string, code: string) {
    const grant = await (
      await import("./agent-auth")
    ).findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId);
    const [parent] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.shortcode, runCode));
    if (!parent?.dispatchEventId || !grant)
      throw new Error("Missing synthetic cohort");
    const passToken = crypto.randomUUID();
    await getDb(ctx.db).execute(
      sql`UPDATE "Pass" SET "claimToken"=${passToken}::uuid, "claimDeadline"=now()+interval '5 minutes' WHERE name='purchase.dispatch' AND key=${parent.id}`,
    );
    await insertOperation(getDb(ctx.db), {
      runId: parent.id,
      operationId: `claim-synthetic:${passToken}`,
      kind: "claim_next_work",
      state: "completed",
      inputFingerprint: "synthetic",
      result: { kind: "agent_work", records: [code] },
    });
    const auth = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const generation = parent.dispatchEventId;
    const call = (
      tool: string,
      action: string,
      input: AgentToolArguments,
      operationId: string,
      script?: { invocation: string; claim: string; deadline: number },
    ) =>
      callMcpTool(
        createMcpServer(),
        tool,
        {
          action,
          ...(tool === "entity" ? input : { input }),
          _runExecution: {
            runId: parent.id,
            operationId: script
              ? scriptOperationId(
                  script.invocation,
                  script.claim,
                  script.deadline,
                  "b".repeat(64),
                )
              : operationId,
          },
        },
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
      startMemberSession(ctx.db, ctx.actor, [id], async () => true, now);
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
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async () => false,
      ),
    ).rejects.toThrow(/receipt/);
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
    expect(
      await completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        replacement.run,
        id,
        async () => false,
      ),
    ).toEqual({ completed: true, runCompleted: true });
    expect(
      (await readMemberSession(ctx.db, ctx.actor, replacement.run)).assignments,
    ).toMatchObject([{ record: id, state: "completed" }]);
  });
  it("requires the seller and a current purchaser answer before a leased Email can create a Vendor Account", async () => {
    const { memberImportWorld, retainedMailFixture } =
      await import("~/server/domains/purchase-import/operations/order-import.fixtures");
    const { authorizePurchaseAgent } =
      await import("~/server/domains/purchase-import/repo/purchase-agent-workerd.fixtures");
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const message = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      checksum: "a".repeat(64),
      messageId: "synthetic-account",
      bodyText: "Order for Synthetic import member.",
    });
    const [source] = await getDb(ctx.db)
      .select()
      .from(email)
      .where(eq(email.orderMailId, message.id));
    if (!source) throw new Error("Expected retained Email");
    const session = await startMemberSession(
      ctx.db,
      ctx.actor,
      [source.shortcode],
      async () => true,
      Date.now(),
      { cause: "Synthetic seller account", basis: "synthetic-account" },
    );
    const { call } = await cohortCaller(session.run, source.shortcode);
    const create = (key: string) =>
      call(
        "entity",
        "create",
        {
          entity: "vendorAccount",
          data: { vendorId: vendor.shortcode, ledgerPartyId: party.shortcode },
        },
        key,
      );
    const denied = await create("custody-only");
    expect(JSON.stringify(denied)).toContain("MACHINERY_DECISION_NOT_OFFERED");
    expect(await getDb(ctx.db).select().from(vendorAccount)).toHaveLength(0);
    const { decide } = await import("~/server/kernel/api");
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `email:${source.id}`,
        field: "purchaser",
        value: { partyId: party.id, checksum: message.rawChecksum },
      },
    ]);
    // A new claim captures the member's new evidence.
    const refreshed = await cohortCaller(session.run, source.shortcode);
    const accepted = await refreshed.call(
      "entity",
      "create",
      {
        entity: "vendorAccount",
        data: { vendorId: vendor.shortcode, ledgerPartyId: party.shortcode },
      },
      "supported-account",
    );
    expect(accepted.isError).not.toBe(true);
    expect(await getDb(ctx.db).select().from(vendorAccount)).toMatchObject([
      {
        vendorId: vendor.id,
        ledgerPartyId: party.id,
        standingMailPurchaser: false,
      },
    ]);
  });

  it("admits a prepared file through the routine producer once and keeps a concurrent Member session out", async () => {
    const { authorizePurchaseAgent } =
      await import("~/server/domains/purchase-import/repo/purchase-agent-workerd.fixtures");
    const { insertFieldsFixture } =
      await import("~/server/ai/fields/fields.fixtures");
    const { admitAgentWork } =
      await import("~/server/domains/run/operations/agent-work");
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
      const { controlRun } = await import("./run-control");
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
      const { resumeAutomaticAi } = await import("./automatic-ai-stop");
      await resumeAutomaticAi(ctx.db);
      await admitAgentWork(ctx.db);
      const [continued] = await getDb(ctx.db)
        .select()
        .from(run)
        .where(and(eq(run.purpose, "agent_work"), eq(run.status, "running")));
      const { call, delegation } = await cohortCaller(
        continued!.shortcode,
        file.shortcode,
      );
      const { assertPiWriteScope } =
        await import("~/server/mcp/pi-write-scope");
      for (const [action, args] of [
        ["maintenance.rebuild_derived", {}],
        ["maintenance.run", {}],
        ["maintenance.repair_image_dimensions", {}],
        ["maintenance.backfill_image_search", {}],
        ["maintenance.classify_image_provenance", {}],
        ["ai.stop_automatic_work", {}],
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
      const claim = await latestWorkClaim(getDb(ctx.db), delegation.runId);
      if (!claim) throw new Error("Expected a claimed cohort");
      const script = {
        invocation: "a".repeat(64),
        claim: claim.id,
        deadline: Date.now() + 20_000,
      };
      // These are real catalog invocations with the envelope sent by QuickJS.
      for (const [tool, action, input] of [
        ["ai", "resume_automatic_work", {}],
        ["ai_funding", "set_budget", { paidLimitUsd: 50, planLimitUsd: 50 }],
        ["entity", "delete", { entity: "vendor", ids: [vendor.shortcode] }],
        [
          "entity",
          "update",
          {
            entity: "vendor",
            id: vendor.shortcode,
            data: { name: "Synthetic change" },
          },
        ],
      ] satisfies [string, string, AgentToolArguments][]) {
        const refusal = await call(
          tool,
          action,
          input,
          `script-refusal:${action}`,
          script,
        );
        expect(refusal.isError).toBe(true);
        expect(JSON.stringify(refusal)).toMatch(/RUN_CONTROL_REFUSED/);
      }
      const denied = await call(
        "maintenance",
        "rebuild_derived",
        {},
        "outside:rebuild",
      );
      expect(denied.isError).toBe(true);
      const committed = await call(
        "run",
        "commit_prepared",
        {
          runId: file.shortcode,
          prepareOperationId: prep.operationId,
          resolutions: [],
          operationId: "commit:synthetic",
        },
        "delegated-commit",
      );
      expect(committed.structuredContent ?? committed.content).toMatchObject({
        items: [{ outcome: "created" }],
      });
      const done = await call(
        "run",
        "member_session_complete",
        { run: continued!.shortcode, record: file.shortcode },
        "complete:synthetic",
      );
      expect(done.structuredContent ?? done.content).toMatchObject({
        completed: true,
        runCompleted: true,
      });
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
      const { runOperation } = await import("~/server/db/schema");
      const stale = new Date(Date.now() - 3 * 60 * 60_000);
      await getDb(ctx.db)
        .update(run)
        .set({ updatedAt: stale })
        .where(eq(run.id, orphan!.id));
      await getDb(ctx.db)
        .update(runOperation)
        .set({ startedAt: stale, updatedAt: stale })
        .where(eq(runOperation.runId, orphan!.id));
      const { activeCoordinatorRuns } = await import("./coordinator-dispatch");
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
    } finally {
      daylight.mockRestore();
    }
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
    const { call, parent } = await cohortCaller(cohort.run, code);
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
    expect(
      await getDb(ctx.db)
        .select({ summary: runFinding.summary })
        .from(runFinding)
        .where(eq(runFinding.runId, parent.id)),
    ).toEqual([
      { summary: expect.stringContaining("CalDAV uncertain-write marker") },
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
