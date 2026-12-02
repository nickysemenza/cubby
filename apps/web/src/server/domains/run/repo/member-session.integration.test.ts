import { eq } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { readResearchBasis } from "~/server/ai/fields/research-record";
import { getDb } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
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
import { insertOperation } from "./run-operation";

describe("Member session assignments", () => {
  const ctx = withTestDb();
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
    await insertOperation(getDb(ctx.db), {
      runId: file.id,
      operationId: "synthetic-prepare",
      kind: "prepare_purchase_import",
      state: "completed",
      inputFingerprint: "synthetic-file",
    });
    const daylight = vi.spyOn(clock, "quietHoursEnd").mockReturnValue(null);
    try {
      // The diagnostic snapshot has never been published; independent prepared work is still eligible.
      await expect(admitAgentWork(ctx.db)).rejects.toThrow(
        "complete work read",
      );
      await admitAgentWork(ctx.db);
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
    } finally {
      daylight.mockRestore();
    }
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
